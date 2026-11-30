import fs from "fs";
import path from "path";
import { dataDir } from "./db";

/*
  Soil map (the owner, 2026-11-30: "incorporate soil types into the map used by the bore superintendent and the Bid team"; answer: start with
  the Tarrant County USDA download, then the nationwide USDA service).
  One file per county, made from its USDA SSURGO download by src/soilsBuild.ts (public data): server/soils/<AREA>.json shipped with the code
  (Tarrant, Dallas), and <data>/soils/<AREA>.json for a county loaded on the dashboard (the Counties panel, routes/soils.ts POST /load; the
  owner, 2026-11-30: "an easier way that I can upload these zip files"), which wins over a shipped one. Read once, again after a load.
  Each map unit gets a grade for boring and digging (soilGrade below) and plain notes; the page only shows them.
  It is a general map (USDA maps areas of about 10 acres, about 6 1/2 ft deep): a heads-up for planning and bidding, not a site test.
*/

type Layer = { top: number | null; bot: number | null; tex: string; uscs: string; frags: number; clay: number | null };
type Comp = { name: string; pct: number | null; kind: string; from?: string; rock: { kind: string; hard: string; in: number | null; inLo: number | null; inHi: number | null } | null; layers: Layer[]; dig: { rating: string; why: string[] } | null };
export type SoilUnit = { sym: string; name: string; rockIn: number | null; wtIn: number | null; flood: string; drain: string; hyd: string; comps: Comp[] };
type Area = { area: string; name: string; version: string; source: string; built: string; units: Record<string, SoilUnit>; polys: [string, number[], number[][]][] };
type Poly = { key: string; area: string; box: number[]; rings: Float64Array[] };

const CELL = 0.01; // the lookup grid, in degrees (about 0.6 mile)
type Loaded = { areas: { area: string; name: string; version: string; source: string; built: string; loaded: boolean; box: number[] }[]; units: Map<string, SoilUnit & { area: string }>; polys: Poly[]; grid: Map<string, number[]> };
let loaded: Loaded | null = null;

function load(): Loaded {
  if (loaded) return loaded;
  const areas: Loaded["areas"] = [], units = new Map<string, SoilUnit & { area: string }>(), polys: Poly[] = [], grid = new Map<string, number[]>();
  const files = new Map<string, { file: string; up: boolean }>(); // by file name: a county loaded on the dashboard wins over the shipped copy
  for (const [dir, up] of [[path.join(__dirname, "..", "soils"), false], [soilUpDir(), true]] as [string, boolean][])
    if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) if (/^[A-Z]{2}\d{3}\.json$/i.test(f)) files.set(f.toUpperCase(), { file: path.join(dir, f), up });
  for (const [f, { file, up }] of files) {
    let a: Area; try { a = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { console.error(`soil file ${f} could not be read: ${(e as Error).message}`); continue; }
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [k, u] of Object.entries(a.units)) units.set(k, { ...u, area: a.area });
    for (const [key, b, rs] of a.polys) {
      const rings = rs.map((flat) => { const r = new Float64Array(flat.length); let x = 0, y = 0; for (let i = 0; i < flat.length; i += 2) { x = i ? x + flat[i] : flat[i]; y = i ? y + flat[i + 1] : flat[i + 1]; r[i] = x / 1e5; r[i + 1] = y / 1e5; } return r; });
      const idx = polys.push({ key, area: a.area, box: b, rings }) - 1;
      box[0] = Math.min(box[0], b[0]); box[1] = Math.min(box[1], b[1]); box[2] = Math.max(box[2], b[2]); box[3] = Math.max(box[3], b[3]);
      for (let gx = Math.floor(b[0] / CELL); gx <= Math.floor(b[2] / CELL); gx++) for (let gy = Math.floor(b[1] / CELL); gy <= Math.floor(b[3] / CELL); gy++) {
        const c = `${gx},${gy}`; const l = grid.get(c); if (l) l.push(idx); else grid.set(c, [idx]);
      }
    }
    areas.push({ area: a.area, name: a.name, version: a.version, source: a.source, built: a.built, loaded: up, box });
  }
  areas.sort((x, y) => x.name.localeCompare(y.name));
  return (loaded = { areas, units, polys, grid });
}
/** where a county loaded on the dashboard is kept (the data folder: backed up, kept across deploys) */
export const soilUpDir = () => path.join(dataDir, "soils");
/** a county's soil file (from src/soilsBuild.ts) kept and put on the map now */
export function saveSoilArea(a: { area: string }) {
  const dir = soilUpDir(); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${a.area}.json`), tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(a)); fs.renameSync(tmp, file);
  loaded = null; tierCache.clear();
}

const inRings = (rings: Float64Array[], x: number, y: number) => { // even-odd over every ring: holes count
  let inside = false;
  for (const r of rings) for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    const xi = r[i], yi = r[i + 1], xj = r[j], yj = r[j + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
/** the map unit at a spot: its key, '' when no soil area covers it inside a loaded county, null outside every loaded county */
export function soilKeyAt(lat: number, lng: number): string | null {
  const L = load(), x = lng, y = lat;
  const l = L.grid.get(`${Math.floor(x / CELL)},${Math.floor(y / CELL)}`) || [];
  for (const i of l) { const p = L.polys[i]; if (x < p.box[0] || x > p.box[2] || y < p.box[1] || y > p.box[3]) continue; if (inRings(p.rings, x, y)) return p.key; }
  return L.areas.some((a) => x >= a.box[0] && x <= a.box[2] && y >= a.box[1] && y <= a.box[3]) ? "" : null;
}

/* ---- the grade for boring and digging, and the notes, in plain words ---- */
const HARD = /indurated|strongly coherent|moderately coherent/i;
const ft = (inches: number | null) => inches == null ? "" : inches < 24 ? `${inches} in` : `${Math.round((inches / 12) * 10) / 10} ft`;
const rockWord = (r: NonNullable<Comp["rock"]>) => /lithic/i.test(r.kind) && HARD.test(r.hard) ? "Hard rock" : /lithic|paralithic/i.test(r.kind) ? "Soft rock" : /densic/i.test(r.kind) ? "A dense, packed layer" : r.kind;
const unmapped = (c: Comp) => /miscellaneous area/i.test(c.kind) || /urban land|water|pits|dams|arents/i.test(c.name);
export type Grade = "hard" | "watch" | "ok" | "none"; // the page has the words and colors (SOIL_W / SOIL_C in index.html)

/** what each soil in the unit holds within 6 ft: hard / soft rock, fat clay, gravel or cobbles, loose sand */
function flags(c: Comp) {
  const deep = 72, r = c.rock && c.rock.in != null && c.rock.in <= deep ? c.rock : null, upto = Math.min(r?.in ?? 80, 80);
  const ls = c.layers.filter((l) => (l.top ?? 0) < upto && !/bedrock|unweathered|weathered bedrock/i.test(l.tex));
  return {
    hard: !!r && /lithic/i.test(r.kind) && HARD.test(r.hard),
    soft: !!r && !(/lithic/i.test(r.kind) && HARD.test(r.hard)),
    clay: ls.some((l) => /\bCH\b/.test(l.uscs) || (l.clay ?? 0) >= 50),
    gravel: ls.some((l) => /gravel|cobbl|ston|channer|flag/i.test(l.tex) || l.frags >= 15 || /^G/.test(l.uscs)),
    sand: ls.some((l) => /^(SP|SW|SM|SP-SM)$/.test(l.uscs) || /^(loamy )?(very |coarse |fine )?sand$/i.test(l.tex)),
  };
}
/** the owner's map key: red = hard rock within 6 ft in 40% or more of the area; yellow = some hard rock, or soft rock, fat clay, gravel,
    loose sand, flooding or a high water table in 30% or more; gray = mostly city fill, water or pits; green otherwise */
export function soilGrade(u: SoilUnit): { grade: Grade; notes: string[] } {
  const cs = u.comps, tot = cs.reduce((t, c) => t + (c.pct ?? 0), 0) || 100, share = (f: (c: Comp) => boolean) => cs.filter(f).reduce((t, c) => t + (c.pct ?? 0), 0) / tot;
  const F = new Map(cs.map((c) => [c, flags(c)]));
  const hard = share((c) => F.get(c)!.hard), none = share(unmapped);
  const watch = ["soft", "clay", "gravel", "sand"].some((k) => share((c) => (F.get(c) as Record<string, boolean>)[k]) >= 0.3) || /frequent|occasional/i.test(u.flood) || (u.wtIn != null && u.wtIn <= 36);
  const grade: Grade = hard >= 0.4 ? "hard" : none >= 0.6 ? "none" : hard >= 0.15 || watch ? "watch" : "ok";
  const notes: string[] = [];
  const said = new Set<string>();
  for (const c of cs) {
    if (unmapped(c)) { if (said.has(c.name)) continue; said.add(c.name); const pct = cs.filter((x) => x.name === c.name).reduce((t, x) => t + (x.pct ?? 0), 0); notes.push(`${c.name} (${pct}%): ${/urban/i.test(c.name) ? "paved or built over, fill of any kind" : "not described"}`); continue; }
    if (!c.layers.length && !c.rock) continue; // a minor, unnamed soil with nothing described
    const f = F.get(c)!, bits: string[] = [];
    if (c.rock && c.rock.in != null) bits.push(`${rockWord(c.rock)} at about ${ft(c.rock.in)}${c.rock.inLo != null && c.rock.inHi != null && c.rock.inLo !== c.rock.inHi ? ` (${ft(c.rock.inLo)} to ${ft(c.rock.inHi)})` : ""}${c.rock.in > 72 ? ", below 6 ft" : ""}`);
    if (f.clay) bits.push("fat clay (sticky, swells when wet)");
    if (f.gravel) bits.push("gravel or cobbles");
    if (f.sand) bits.push("loose sand (walls cave, watch for frac-out)");
    const top = c.layers.filter((l) => l.tex && !/bedrock/i.test(l.tex)).map((l) => l.tex.toLowerCase()), tex = [...new Set(top)].slice(0, 3).join(", then ");
    notes.push(`${c.name} (${c.pct ?? "?"}%): ${[tex, ...bits].filter(Boolean).join("; ") || "no layers described"}`);
  }
  if (/frequent|occasional/i.test(u.flood)) notes.push(`Floods: ${u.flood.toLowerCase()}`);
  if (u.wtIn != null && u.wtIn <= 72) notes.push(`Water table as high as about ${ft(u.wtIn)} in the wet season`);
  const main = cs.find((c) => c.dig && c.dig.rating && !/not rated/i.test(c.dig.rating));
  if (main?.dig) notes.push(`USDA rating for digging (shallow excavations): ${main.dig.rating}${main.dig.why.length ? ` (${main.dig.why.join(", ").toLowerCase()})` : ""}`);
  return { grade, notes };
}
/* The kind of soil (the owner, 2026-11-30: "on the legend, please put what kind of soil it is, not just how hard its going to be to drill"):
   the texture that fills most of the top 5 ft of the area's main soil, in plain words (the page has the words and colors, SOIL_KIND):
   clay, clayloam (clay loam, silty or sandy clay loam), loam (loam, silt), sandyloam, sand, gravel (gravelly, cobbly, stony), rock (hard
   or soft rock within 20 in: a thin soil over rock), fill (mostly city fill, water or pits). */
export type Kind = "clay" | "clayloam" | "loam" | "sandyloam" | "sand" | "gravel" | "rock" | "fill";
const texKind = (t: string): Kind | "" => /bedrock|variable|unweathered/i.test(t) ? "" : /gravel|cobbl|ston|channer|flag/i.test(t) ? "gravel" : /^(silty |sandy )?clay$/i.test(t) ? "clay"
  : /clay loam/i.test(t) ? "clayloam" : /sand$/i.test(t) ? "sand" : /sandy loam/i.test(t) ? "sandyloam" : /loam|silt/i.test(t) ? "loam" : "";
const mainComp = (u: SoilUnit) => u.comps.find((c) => !unmapped(c) && c.layers.some((l) => texKind(l.tex)));
export function soilKind(u: SoilUnit): Kind {
  const tot = u.comps.reduce((t, c) => t + (c.pct ?? 0), 0) || 100, fill = u.comps.filter(unmapped).reduce((t, c) => t + (c.pct ?? 0), 0) / tot;
  const m = mainComp(u); if (!m || fill >= 0.6) return "fill";
  if (m.rock?.in != null && m.rock.in <= 20) return "rock";
  const by = new Map<Kind, number>();
  for (const l of m.layers) { const k = texKind(l.tex), top = Math.min(l.top ?? 0, 60), bot = Math.min(l.bot ?? top, 60); if (k && bot > top) by.set(k, (by.get(k) || 0) + bot - top); }
  return [...by.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || "fill";
}
/** what the main soil formed from, in plain words ("" when not known) */
const fromWords = (f = "") => { const w = /weathered from (.+)/i.exec(f)?.[1]; if (w) return `formed from ${w.replace(/ and\/or /gi, " or ").replace(/ formation| of .*/gi, "").toLowerCase()}`;
  return /alluvium/i.test(f) ? "creek and river deposits" : /eolian/i.test(f) ? "wind-blown sand" : /human-transported/i.test(f) ? "brought-in fill" : ""; };
/** a map unit as the page shows it */
export function soilUnit(key: string) {
  const u = load().units.get(key); if (!u) return null;
  const { grade, notes } = soilGrade(u);
  const m = mainComp(u);
  return { key, sym: u.sym, name: u.name, area: u.area, grade, notes, kind: soilKind(u), from: fromWords(m?.from),
    layers: (u.comps.find((c) => c.layers.length) || { layers: [] as Layer[] }).layers.map((l) => ({ top: l.top, bot: l.bot, tex: l.tex, uscs: l.uscs })),
    mainSoil: u.comps.find((c) => c.layers.length)?.name || "" };
}
export const soilAreas = () => load().areas.map(({ area, name, version, source, built, loaded: up }) => ({ area, name, version, source, built, loaded: up }));

/* The soil areas in a box (the map's view), from zoom 9 on (the owner, 2026-11-30: "is there anyway the colors can show without having to zoom
   in so far"): zoomed out, each area is drawn with fewer points (well under a screen pixel off) and areas smaller than a few pixels are left
   out (the tap still reads the real map, /at), so a whole county comes in one light answer. Worked out once per zoom level and kept.
   compact (the page's ?f=2): each ring as whole numbers, [lat, lng] then the steps from the point before, in 1 / 10^dp degrees, and each
   soil only as its kind and grade (all the page colors by); otherwise [lat, lng] pairs and the whole soil (an older page). */
const TIER = (z: number) => Math.max(9, Math.min(14, Math.round(z)));
const PX = (t: number) => 360 / (256 * 2 ** t); // one screen pixel, in degrees (across)
const TIER_EPS = (t: number) => (t >= 14 ? 0 : t === 13 ? 0.4 * PX(t) : 0.8 * PX(t)); // how far a thinned edge may stray
const TIER_MIN = (t: number) => (t >= 14 ? 0 : t === 13 ? 1.5 * PX(t) : 3 * PX(t)); // an area's (or a hole's) smallest size kept
const tierCache = new Map<number, (Float64Array[] | null)[]>();
function thin(r: Float64Array, eps: number): Float64Array {
  const n = r.length / 2; if (!eps || n < 6) return r;
  const keep = new Uint8Array(n); keep[0] = keep[n - 1] = 1; const st: [number, number][] = [[0, n - 1]];
  while (st.length) {
    const [a, b] = st.pop()!; const ax = r[a * 2], ay = r[a * 2 + 1], dx = r[b * 2] - ax, dy = r[b * 2 + 1] - ay, L = Math.hypot(dx, dy); let md = 0, mi = -1;
    for (let i = a + 1; i < b; i++) { const px = r[i * 2] - ax, py = r[i * 2 + 1] - ay, d = L ? Math.abs(dy * px - dx * py) / L : Math.hypot(px, py); if (d > md) { md = d; mi = i; } }
    if (md > eps && mi > 0) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
  }
  const cnt = keep.reduce((t, k) => t + k, 0); if (cnt < 4) return r;
  const o = new Float64Array(cnt * 2); let j = 0; for (let i = 0; i < n; i++) if (keep[i]) { o[j++] = r[i * 2]; o[j++] = r[i * 2 + 1]; } return o;
}
const ringSize = (r: Float64Array) => { let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity; for (let j = 0; j < r.length; j += 2) { x0 = Math.min(x0, r[j]); x1 = Math.max(x1, r[j]); y0 = Math.min(y0, r[j + 1]); y1 = Math.max(y1, r[j + 1]); } return Math.max(x1 - x0, y1 - y0); };
function tierRings(L: Loaded, i: number, t: number): Float64Array[] | null {
  if (t >= 14) return L.polys[i].rings;
  let c = tierCache.get(t); if (!c || c.length !== L.polys.length) { c = new Array(L.polys.length); tierCache.set(t, c); }
  if (c[i] === undefined) {
    const p = L.polys[i], size = Math.max(p.box[2] - p.box[0], p.box[3] - p.box[1]), min = TIER_MIN(t);
    c[i] = size < min ? null : p.rings.filter((r, j) => j === 0 || ringSize(r) >= min).map((r) => thin(r, TIER_EPS(t))); // (small holes drop out too)
  }
  return c[i];
}
export function soilShapes(s: number, w: number, n: number, e: number, z = 14, compact = false) {
  if (z < 9 || n - s > 4 || e - w > 7) return { zoomIn: true, shapes: [], units: {} };
  const t = TIER(z), dp = t >= 13 ? 5 : 4, f = 10 ** dp, L = load(), seen = new Set<number>(), shapes: { k: string; r: number[][] | number[][][] }[] = [], keys = new Set<string>();
  for (let gx = Math.floor(w / CELL); gx <= Math.floor(e / CELL); gx++) for (let gy = Math.floor(s / CELL); gy <= Math.floor(n / CELL); gy++) {
    for (const i of L.grid.get(`${gx},${gy}`) || []) {
      if (seen.has(i)) continue; seen.add(i);
      const p = L.polys[i]; if (p.box[2] < w || p.box[0] > e || p.box[3] < s || p.box[1] > n) continue;
      const rs = tierRings(L, i, t); if (!rs || !rs.length) continue;
      shapes.push({ k: p.key, r: rs.map((r) => {
        if (!compact) { const o: number[][] = []; for (let j = 0; j < r.length; j += 2) o.push([+r[j + 1].toFixed(dp), +r[j].toFixed(dp)]); return o; }
        const o: number[] = []; let py = 0, px = 0;
        for (let j = 0; j < r.length; j += 2) { const y = Math.round(r[j + 1] * f), x = Math.round(r[j] * f); if (j && y === py && x === px) continue; o.push(y - py, x - px); py = y; px = x; }
        return o;
      }) as number[][] | number[][][] }); keys.add(p.key);
    }
  }
  const units = Object.fromEntries([...keys].map((k) => { const u = soilUnit(k); return [k, compact ? (u && { kind: u.kind, grade: u.grade }) : u]; }));
  return compact ? { zoomIn: false, dp, shapes, units } : { zoomIn: false, shapes, units };
}

/** the soils along lines (a pipe route): runs of the same soil, in feet from each line's first point (sampled every 10 ft) */
export function soilAlong(lines: number[][][]) {
  const toFt = (a: number[], b: number[]) => { const k = 364567, c = Math.cos((a[0] * Math.PI) / 180); return Math.hypot((b[1] - a[1]) * k * c, (b[0] - a[0]) * k); };
  const keys = new Set<string>();
  const out = lines.map((pts) => {
    const runs: { from: number; to: number; k: string | null }[] = []; let at = 0;
    const put = (d: number, k: string | null) => { const last = runs[runs.length - 1]; if (last && last.k === k) last.to = d; else { if (last) last.to = d; runs.push({ from: d, to: d, k }); } if (k) keys.add(k); };
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i], len = toFt(a, b), n = Math.max(1, Math.ceil(len / 10));
      for (let s = i === 1 ? 0 : 1; s <= n; s++) { const t = s / n; put(at + len * t, soilKeyAt(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t) as string | null); }
      at += len;
    }
    return { len: Math.round(at), runs: runs.map((r) => ({ from: Math.round(r.from), to: Math.round(r.to), k: r.k })) };
  });
  return { lines: out, units: Object.fromEntries([...keys].map((k) => [k, soilUnit(k)])) };
}
