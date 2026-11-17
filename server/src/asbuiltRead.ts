import crypto from "crypto";
import Anthropic from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import { PDFDocument as PdfLib } from "pdf-lib";
import { lookUp, mapsOn } from "./maps";
import { HttpError } from "./shared";

/*
  Hand-drawn as-built drawings (the owner, 2026-11-17: "build option 2"): Load as-built reports reads exported WDR reports from their own
  text (wdr.ts, no cost); a PDF that isn't one (a scanned, hand-drawn Atmos As-Built Drawing) is read by Claude here: the street, the cross
  streets at each end, the stations (0+00 feet along the main), the mains, bores (start/end of bore), service tees with their house numbers,
  fittings, valves, tie-ins and the old main. It is then laid along the street the way the Major St drawing was (asbuiltMajor.ts): the two
  ends found with Azure Maps (the cross streets, else two houses with stations), every station spread in proportion between them, the new
  main a little off the middle on the side its houses are on. What it read is shown first; nothing is drawn until Draw. A read is kept
  (by the file's hash) for 2 hours so Draw doesn't pay to read it again. Each read costs a little (Claude Opus 5.5, about 10-30 cents).
*/
export type HandPoint = { st: string; kind: "service" | "tee" | "valve" | "tiein" | "elbow" | "coupling" | "cap" | "reducer" | "weld" | "other"; label: string; size: string; house: string };
export type HandRead = {
  is_asbuilt: boolean; title: string; project_no: string; co_no: string; street: string; town: string; start_cross: string; end_cross: string;
  main_side_house: string; main_size: string; main_material: string; min_cover: string; drawn_length: string;
  mains: { label: string; from: string; to: string; note: string }[]; bores: { label: string; from: string; to: string }[];
  points: HandPoint[]; old_main: { shown: boolean; note: string }; unsure: string[];
};
const S = { type: "string" } as const;
const SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["is_asbuilt", "title", "project_no", "co_no", "street", "town", "start_cross", "end_cross", "main_side_house", "main_size", "main_material", "min_cover", "drawn_length", "mains", "bores", "points", "old_main", "unsure"],
  properties: {
    is_asbuilt: { type: "boolean", description: "true when this is a gas main / service as-built (construction) drawing" },
    title: S, project_no: { type: "string", description: "Atmos project number, e.g. 080.95666" }, co_no: { type: "string", description: "Construction order number, e.g. C 0825348" },
    street: { type: "string", description: "The street the new main runs along (e.g. Major St)" }, town: { type: "string", description: "City, e.g. Fort Worth" },
    start_cross: { type: "string", description: "The cross street (or landmark street) at the low-station end, near 0+00; empty if none is written" },
    end_cross: { type: "string", description: "The cross street at the high-station end; empty if none is written" },
    main_side_house: { type: "string", description: "A house number written on the same side of the street as the new main; empty if it can't be told" },
    main_size: S, main_material: S, min_cover: S, drawn_length: { type: "string", description: "Total length of the new main written on the drawing, in feet; empty if not written" },
    mains: { type: "array", items: { type: "object", additionalProperties: false, required: ["label", "from", "to", "note"], properties: { label: S, from: { type: "string", description: "start station like 0+00" }, to: { type: "string", description: "end station like 12+28" }, note: S } } },
    bores: { type: "array", items: { type: "object", additionalProperties: false, required: ["label", "from", "to"], properties: { label: S, from: { type: "string", description: "SOB station" }, to: { type: "string", description: "EOB station" } } } },
    points: { type: "array", items: { type: "object", additionalProperties: false, required: ["st", "kind", "label", "size", "house"], properties: {
      st: { type: "string", description: "station like 1+84" }, kind: { type: "string", enum: ["service", "tee", "valve", "tiein", "elbow", "coupling", "cap", "reducer", "weld", "other"] },
      label: { type: "string", description: "what is written at that spot, in plain words" }, size: S, house: { type: "string", description: "the house number served (services), else empty" } } } },
    old_main: { type: "object", additionalProperties: false, required: ["shown", "note"], properties: { shown: { type: "boolean" }, note: S } },
    unsure: { type: "array", items: S, description: "anything hard to read or guessed, in plain words" },
  },
} as const;
const PROMPT = `This is a scanned, often hand-drawn gas utility as-built drawing (Atmos Energy style) for a gas main and its services. Read it for drawing on a map.
- Stations are written like 0+00, 1+84, 12+28 (hundreds of feet + feet) along the new main. Give every station exactly as written.
- mains: the new main line(s) with their first and last station. bores: each bore from SOB (start of bore) to EOB (end of bore) station.
- points: every service tee / SVT / service (kind "service", with the house number it serves), main taps (MT, kind "tee"), valves, tie-ins (TI, HVTT, kind "tiein"),
  elbows, couplings, caps, reducers, welds, each at its station. Only points that have a station.
- street: the street the new main runs along; start_cross / end_cross: the cross streets at the low-station and high-station ends.
- old_main: whether an old/existing main is shown (often marked with X's) and a short note.
Write only what is on the drawing; leave a field empty rather than guess, and list anything unclear in unsure. If it isn't an as-built drawing, set is_asbuilt false.`;

export const handReaderOn = () => !!process.env.ANTHROPIC_API_KEY;
const cache = new Map<string, { at: number; read: HandRead }>();
export const fileKey = (buf: Buffer) => crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);

/** Read a hand-drawn as-built (a PDF of up to 20 pages, or a photo) with Claude; a file read in the last 2 hours isn't read again */
export async function readHand(buf: Buffer): Promise<{ key: string; read: HandRead; fresh: boolean }> {
  const key = fileKey(buf), hit = cache.get(key);
  if (hit && Date.now() - hit.at < 2 * 3600e3) return { key, read: hit.read, fresh: false };
  if (!handReaderOn()) throw new HttpError(503, "Reading hand-drawn as-builts isn't turned on (the server needs its Anthropic key).");
  const pdf = buf.subarray(0, 5).toString("latin1") === "%PDF-";
  if (pdf) { let n = 0; try { n = (await PdfLib.load(buf, { ignoreEncryption: true })).getPageCount(); } catch { throw new HttpError(400, "That PDF couldn't be opened"); } if (n > 20) throw new HttpError(400, `That PDF has ${n} pages. Load an as-built of 20 pages or fewer.`); }
  const file: Anthropic.Beta.Messages.BetaContentBlockParam = pdf
    ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: buf.toString("base64") } }
    : { type: "image", source: { type: "base64", media_type: buf[0] === 0xff ? "image/jpeg" : "image/png", data: buf.toString("base64") } };
  const client = new Anthropic();
  let msg;
  try {
    msg = await client.beta.messages.parse({
      model: process.env.BORE_MODEL || "claude-opus-5-5", max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"], fallbacks: "default", // a decline is retried on the API's default fallback model
      output_config: { format: jsonSchemaOutputFormat(SCHEMA), effort: "high" }, // (drawings are hard to read: high effort)
      messages: [{ role: "user", content: [file, { type: "text", text: PROMPT }] }],
    });
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) throw new HttpError(429, "The reader is busy. Try again in a minute.");
    if (e instanceof Anthropic.APIError) { console.error("Hand as-built read:", e.status, e.message); throw new HttpError(502, "The reader couldn't be reached. Try again in a minute."); }
    throw e;
  }
  if (msg.stop_reason === "refusal") throw new HttpError(422, "That drawing couldn't be read.");
  if (msg.stop_reason === "max_tokens") throw new HttpError(422, "That drawing has too much on it to read in one go.");
  const read = msg.parsed_output as HandRead | null; if (!read) throw new HttpError(422, "That drawing couldn't be read. A clearer scan may help.");
  console.log(`Hand as-built read: ${read.points.length} points, ${read.bores.length} bores, ${msg.usage.input_tokens} in / ${msg.usage.output_tokens} out tokens (${msg.model})`);
  cache.set(key, { at: Date.now(), read });
  for (const [k, v] of cache) if (Date.now() - v.at > 2 * 3600e3 || cache.size > 60) cache.delete(k);
  return { key, read, fresh: true };
}

/* ---- laying it along the street ---- */
type LL = [number, number];
const FT_PER_DEG = 364567;
const toXY = (p: LL, o: LL): [number, number] => { const c = Math.cos(o[0] * Math.PI / 180); return [(p[1] - o[1]) * FT_PER_DEG * c, (p[0] - o[0]) * FT_PER_DEG]; };
const toLL = (x: number, y: number, o: LL): LL => { const c = Math.cos(o[0] * Math.PI / 180); return [+(o[0] + y / FT_PER_DEG).toFixed(7), +(o[1] + x / (FT_PER_DEG * c)).toFixed(7)]; };
/** "12+28" -> 1228 ft ("-0+10" -> -10); a plain number of feet is taken as it is */
export const stFt = (st: string) => { const s = String(st || "").replace(/\s+/g, ""), m = s.match(/^(-?)(\d+)\+(\d+(?:\.\d+)?)$/); if (m) return (m[1] ? -1 : 1) * (Number(m[2]) * 100 + Number(m[3])); const n = Number(s); return s && Number.isFinite(n) ? n : NaN; };
export type HandItem = { tmp: string; kind: "line" | "event"; type: string; coords: unknown; label: string; note: string; details: Record<string, string>; line?: string };
const WHAT: Record<string, string> = { service: "Tee", tee: "Tee", elbow: "Elbow", coupling: "Coupling", cap: "Cap", reducer: "Reducer" };

/** Where it goes: the two ends on the map, every station between them. Needs Azure Maps. */
export async function placeHand(r: HandRead, look = lookUp): Promise<{ items: HandItem[]; how: string; warn: string[]; skipped: string[] }> {
  const warn: string[] = [], skipped: string[] = [];
  if (!mapsOn()) throw new HttpError(503, "Placing a drawing needs the map (the Azure Maps key on the server).");
  const town = r.town.trim(), city = { locality: town, adminDistrict: "TX" }, street = r.street.trim();
  if (!street) throw new HttpError(422, "The drawing's street couldn't be read, so it can't be placed. Draw it by hand on the job map.");
  const sts = [...r.mains.flatMap((m) => [m.from, m.to]), ...r.bores.flatMap((b) => [b.from, b.to]), ...r.points.map((p) => p.st)].map(stFt).filter(Number.isFinite);
  if (sts.length < 2) throw new HttpError(422, "No stations could be read on the drawing, so it can't be placed. Draw it by hand on the job map.");
  const lo = Math.min(...sts), hi = Math.max(...sts);
  // the two ends: the cross streets (lo and hi stations), else the two houses with stations farthest apart
  type End = { at: LL; st: number; what: string };
  let A: End | null = null, B: End | null = null;
  const corner = async (cross: string) => { if (!cross.trim()) return null; const f = await look({ query: `${street} & ${cross}, ${town ? town + ", " : ""}TX` }); return f && f.exact ? f : null; };
  const [ca, cb] = [await corner(r.start_cross), await corner(r.end_cross)];
  if (ca && cb) { A = { at: [ca.lat, ca.lon] as LL, st: lo, what: `${street} & ${r.start_cross}` }; B = { at: [cb.lat, cb.lon] as LL, st: hi, what: `${street} & ${r.end_cross}` }; }
  else {
    const houses = r.points.filter((p) => /^\d+[a-z]?$/i.test(p.house.trim()) && Number.isFinite(stFt(p.st))).sort((x, y) => stFt(x.st) - stFt(y.st));
    const tryHouse = async (p: HandPoint) => { const f = await look({ addressLine: `${p.house.trim()} ${street}`, ...city }); return f && f.exact ? { at: [f.lat, f.lon] as LL, st: stFt(p.st), what: `${p.house.trim()} ${street}` } : null; };
    for (const p of houses) { A = await tryHouse(p); if (A) break; }
    for (const p of [...houses].reverse()) { if (A && stFt(p.st) - A.st < 50) break; B = await tryHouse(p); if (B) break; }
    if (ca && !A) A = { at: [ca.lat, ca.lon] as LL, st: lo, what: `${street} & ${r.start_cross}` };
    if (!A || !B || B.st - A.st < 50) throw new HttpError(422, `The map couldn't find both ends of ${street}${town ? " in " + town : ""} on this drawing (its cross streets or two houses with stations). Draw it by hand on the job map.`);
    warn.push("Placed by two houses on the drawing, not its cross streets: check it.");
  }
  if (!A || !B) throw new HttpError(422, "The map couldn't find both ends of the drawing. Draw it by hand on the job map.");
  const o = A.at, Bx = toXY(B.at, o), dist = Math.hypot(Bx[0], Bx[1]), ux = Bx[0] / dist, uy = Bx[1] / dist, scale = dist / (B.st - A.st);
  if (scale < 0.6 || scale > 1.6) warn.push(`The drawing's stations don't fit the street well (${Math.round(B.st - A.st)} ft on the drawing, ${Math.round(dist)} ft on the map): check where it landed.`);
  // which side: a house on the main's side (else the middle of the street)
  let nx = -uy, ny = ux, off = 0;
  if (r.main_side_house.trim()) { const f = await look({ addressLine: `${r.main_side_house.trim()} ${street}`, ...city }); if (f) { const p = toXY([f.lat, f.lon], o); if (p[0] * nx + p[1] * ny < 0) { nx = -nx; ny = -ny; } off = 15; } }
  const at = (ft: number): LL => { const a = (ft - A!.st) * scale; return toLL(ux * a + nx * off, uy * a + ny * off, o); };
  const src = `Read by Claude from a hand-drawn as-built${r.co_no ? ` (construction order ${r.co_no})` : ""}${r.project_no ? `, project ${r.project_no}` : ""}. Placed along ${street} from ${A.what} to ${B.what} in proportion to its stations (0+00 = feet along the main); check it and move anything that's off.`;
  const items: HandItem[] = [], size = r.main_size.trim(), mat = r.main_material.trim();
  r.mains.forEach((m, i) => { const a = stFt(m.from), b = stFt(m.to); if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) { skipped.push(`Main ${m.label || i + 1}: no stations`); return; }
    items.push({ tmp: `m${i}`, kind: "line", type: "pipe", coords: [at(a), at(b)], label: `${m.label || "New main"} (${m.from} to ${m.to})`, note: [src, m.note, r.min_cover && `Minimum cover ${r.min_cover}.`].filter(Boolean).join("\n"), details: { size, material: mat } }); });
  if (!r.mains.length) items.push({ tmp: "m0", kind: "line", type: "pipe", coords: [at(lo), at(hi)], label: `New main (${r.mains.length ? "" : "from the stations "}${Math.round(lo)} to ${Math.round(hi)} ft)`, note: src, details: { size, material: mat } });
  r.bores.forEach((b, i) => { const a = stFt(b.from), c = stFt(b.to); if (!Number.isFinite(a) || !Number.isFinite(c) || a === c) { skipped.push(`Bore ${b.label || i + 1}: no SOB/EOB stations`); return; }
    const t = `b${i}`, lab = `${b.label || `Bore ${i + 1}`} · ${b.from} to ${b.to}`;
    items.push({ tmp: t, kind: "line", type: "bore", coords: [at(a), at(c)], label: lab, note: `${src} About ${Math.abs(Math.round(c - a))} ft.`, details: { size, material: mat } });
    items.push({ tmp: `${t}A`, kind: "event", type: "bore_in", coords: at(a), label: `Start of bore · ${b.from}`, note: src, details: {}, line: t });
    items.push({ tmp: `${t}B`, kind: "event", type: "bore_out", coords: at(c), label: `End of bore · ${b.to}`, note: src, details: {}, line: t });
  });
  r.points.forEach((p, i) => { const s = stFt(p.st); if (!Number.isFinite(s)) { skipped.push(`${p.label || p.kind}: no station`); return; }
    const type = p.kind === "valve" ? "valve" : p.kind === "tiein" ? "tiein" : p.kind === "weld" ? "weld" : "fitting";
    const label = p.kind === "service" ? `Service tee${p.house ? " (" + p.house + ")" : ""} · ${p.st}` : `${p.label || p.kind} · ${p.st}`;
    items.push({ tmp: `p${i}`, kind: "event", type, coords: at(s), label: label.slice(0, 120), note: [src, p.label && p.kind === "service" ? p.label : ""].filter(Boolean).join("\n"), details: { ...(WHAT[p.kind] ? { what: WHAT[p.kind] } : {}), ...(p.size ? { size: p.size } : {}) } }); });
  if (r.old_main.shown) { const k = off || 18; /* (the other side of the street from the new main) */ items.push({ tmp: "old", kind: "line", type: "other", coords: [toLL(ux * (lo - A.st) * scale - nx * k, uy * (lo - A.st) * scale - ny * k, o), toLL(ux * (hi - A.st) * scale - nx * k, uy * (hi - A.st) * scale - ny * k, o)], label: "Old main (shown on the as-built)", note: [src, r.old_main.note].filter(Boolean).join("\n"), details: { what: "Old main" } }); }
  return { items, how: `Along ${street} from ${A.what} to ${B.what}`, warn, skipped };
}
