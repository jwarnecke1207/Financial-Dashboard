import { unzipSync } from "fflate";
import { centralToday } from "./shared";

/*
  A county's soil file from its USDA Web Soil Survey download (SSURGO; the owner, 2026-11-30: "incorporate soil types into the map used by
  the bore superintendent and the Bid team"; then "is there an easier way that I can upload these zip files?" -> the Counties panel on the
  soil box takes the zip as it comes, routes/soils.ts POST /load).
  Reads the soil areas (spatial/soilmu_a_*.shp + .dbf, simplified to about 4 m) and, for each map unit, what matters for digging and boring:
  name, the major soils with their share, what they formed from, depth to rock and how hard, the layers (texture, Unified soil class),
  rock fragments, flooding, water table, drainage, and the USDA "Shallow Excavations" rating with its reasons. src/soils.ts grades it.
  Also run by hand: npx tsx scripts/soils-build.ts "<the zip or the unzipped folder>".
*/

/** the files a download holds that are read (by name, wherever they sit in the zip) */
export const SOIL_FILES = /^(legend|sacatlog|mapunit|muaggatt|comp|chorizon|chtexgrp|chunifie|cpmatgrp|crstrcts|cinterp)\.txt$|^soilmu_a_.*\.(shp|dbf|prj)$/i;
type Get = (re: RegExp) => Uint8Array | null;

/** the download's files from the zip, by name (refuses anything that isn't a USDA soil download, or too big to be one) */
export function soilZipFiles(zip: Uint8Array): Get {
  let total = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(zip, { filter: (f) => { const base = f.name.split("/").pop() || ""; if (!SOIL_FILES.test(base)) return false; total += f.originalSize; if (total > 900e6) throw new Error("big"); return true; } });
  } catch (e) { throw new Error((e as Error).message === "big" ? "That zip is too big to be a county's soil download" : "That isn't a zip file the dashboard can open"); }
  const byBase = new Map(Object.entries(files).map(([k, v]) => [(k.split("/").pop() || "").toLowerCase(), v]));
  return (re) => { for (const [k, v] of byBase) if (re.test(k)) return v; return null; };
}

const num = (v: string | undefined) => (v === "" || v == null ? null : Number(v));
const yes = (v: string | undefined) => /^yes/i.test(String(v ?? "").trim());
const inch = (cm: number | null) => (cm == null ? null : Math.round(cm / 2.54));
const latin1 = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("latin1");

/** a tabular file: pipe-delimited, quoted text, no header */
function rowsOf(get: Get, name: string, need = true): string[][] {
  const b = get(new RegExp(`^${name}\\.txt$`, "i"));
  if (!b) { if (need) throw new Error(`This doesn't look like a USDA soil survey download (${name}.txt is missing). Download the county from Web Soil Survey and add the zip as it comes.`); return []; }
  const t = latin1(b), out: string[][] = []; let row: string[] = [], cur = "", q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; continue; }
    if (c === '"') q = true; else if (c === "|") { row.push(cur); cur = ""; }
    else if (c === "\n") { row.push(cur.replace(/\r$/, "")); if (row.length > 1) out.push(row); row = []; cur = ""; }
    else cur += c;
  }
  if (cur || row.length) { row.push(cur); if (row.length > 1) out.push(row); }
  return out;
}

/** Douglas-Peucker in degrees (eps ~ 4 m: the USDA maps are drawn to about 10 acres, finer adds nothing) */
const EPS = 0.00004;
function simplify(pts: number[][]) {
  if (pts.length < 5) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const st: [number, number][] = [[0, pts.length - 1]];
  while (st.length) {
    const [a, b] = st.pop()!; let md = 0, mi = -1;
    const [ax, ay] = pts[a], [bx, by] = pts[b], dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy);
    for (let i = a + 1; i < b; i++) { const d = L ? Math.abs(dy * (pts[i][0] - ax) - dx * (pts[i][1] - ay)) / L : Math.hypot(pts[i][0] - ax, pts[i][1] - ay); if (d > md) { md = d; mi = i; } } // a closed ring: from the point itself
    if (md > EPS && mi > 0) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
  }
  const out = pts.filter((_, i) => keep[i]); return out.length >= 4 ? out : pts;
}

/** the soil file for one county: { area, name, version, source, built, units, polys } (as src/soils.ts reads it) */
export function buildSoilArea(get: Get) {
  const legend = rowsOf(get, "legend")[0]; // areatypename|areasymbol|areaname|...
  if (!legend) throw new Error("The download has no survey area in it");
  const AREA = String(legend[1] || "").toUpperCase(), AREANAME = legend[2] || AREA;
  if (!/^[A-Z]{2}\d{3}$/.test(AREA)) throw new Error("This download covers a drawn area, not a whole county. On Web Soil Survey use Download Soils Data > Soil Survey Area (SSURGO) and pick the county.");
  const cat = rowsOf(get, "sacatlog", false)[0]; // areasymbol|areaname|saversion|saverest|...
  const mapunits = new Map(rowsOf(get, "mapunit").map((r) => [r[r.length - 1], { sym: r[0], name: r[1] }]));
  const agg = new Map(rowsOf(get, "muaggatt").map((r) => [r[39], { rock: num(r[5]), wt: num(r[6]), flood: r[8] || r[9] || "", drain: r[15] || r[16] || "", hyd: r[17] || "" }]));
  const comps = rowsOf(get, "comp").map((r) => ({ pct: num(r[1]), name: r[3], kind: r[4], major: yes(r[5]), mukey: r[107], cokey: r[108] }));
  const hzBy = new Map<string, { top: number | null; bot: number | null; frag10: number | null; frag3: number | null; clay: number | null; chkey: string }[]>();
  for (const r of rowsOf(get, "chorizon")) { const h = { top: num(r[6]), bot: num(r[9]), frag10: num(r[15]), frag3: num(r[18]), clay: num(r[60]), chkey: r[170] }; const l = hzBy.get(r[169]); if (l) l.push(h); else hzBy.set(r[169], [h]); }
  const tex = new Map<string, string>(); rowsOf(get, "chtexgrp").forEach((r) => { if (yes(r[2]) || !tex.has(r[4])) tex.set(r[4], r[3] || r[0]); });
  const uscs = new Map<string, string>(); rowsOf(get, "chunifie", false).forEach((r) => { if (yes(r[1]) || !uscs.has(r[2])) uscs.set(r[2], r[0]); });
  const pm = new Map<string, string>(); rowsOf(get, "cpmatgrp", false).forEach((r) => { if (yes(r[1]) || !pm.has(r[2])) pm.set(r[2], r[0]); }); // what the soil formed from
  const restr = new Map<string, { kind: string; hard: string; top: number | null; topL: number | null; topH: number | null }>();
  rowsOf(get, "crstrcts", false).forEach((r) => {
    const x = { kind: r[0], hard: r[1], top: num(r[3]), topL: num(r[2]), topH: num(r[4]) };
    const old = restr.get(r[11]); if (!old || (x.top ?? 999) < (old.top ?? 999)) restr.set(r[11], x); // the shallowest one
  });
  // USDA's "Shallow Excavations" rating (ENG - Shallow Excavations) and the reasons under it, per soil
  const exc = new Map<string, { rating: string; why: string[] }>();
  const ci = get(/^cinterp\.txt$/i);
  if (ci) {
    const t = latin1(ci); let at = 0;
    while ((at = t.indexOf('"ENG - Shallow Excavations"', at)) >= 0) {
      const s = t.lastIndexOf("\n", at) + 1, e = t.indexOf("\n", at), line = t.slice(s, e < 0 ? t.length : e); at = e < 0 ? t.length : e;
      const r = line.split("|").map((x) => x.replace(/^"|"$/g, "").trim());
      const ck = r[0], depth = Number(r[6]), cls = r[10] || r[8];
      const x = exc.get(ck) || { rating: "", why: [] as string[] };
      if (depth === 0) x.rating = cls;
      else if (depth === 1 && cls && Number(r[9]) > 0 && !/dust/i.test(cls) && !x.why.includes(cls)) x.why.push(cls);
      exc.set(ck, x);
    }
  }
  const units: Record<string, unknown> = {};
  for (const [mukey, mu] of mapunits) {
    const a = agg.get(mukey) || { rock: null, wt: null, flood: "", drain: "", hyd: "" };
    const cs = comps.filter((c) => c.mukey === mukey && (c.major || (c.pct ?? 0) >= 10)).sort((x, y) => (y.pct ?? 0) - (x.pct ?? 0));
    units[mukey] = {
      sym: mu.sym, name: mu.name, rockIn: inch(a.rock), wtIn: inch(a.wt), flood: a.flood, drain: a.drain, hyd: a.hyd,
      comps: cs.map((c) => {
        const hz = (hzBy.get(c.cokey) || []).sort((x, y) => (x.top ?? 0) - (y.top ?? 0)), r = restr.get(c.cokey), e = exc.get(c.cokey);
        return {
          name: c.name, pct: c.pct, kind: c.kind, from: pm.get(c.cokey) || "",
          rock: r ? { kind: r.kind, hard: r.hard, in: inch(r.top), inLo: inch(r.topL), inHi: inch(r.topH) } : null,
          layers: hz.map((h) => ({ top: inch(h.top), bot: inch(h.bot), tex: tex.get(h.chkey) || "", uscs: uscs.get(h.chkey) || "", frags: Math.round((h.frag10 ?? 0) + (h.frag3 ?? 0)), clay: h.clay })),
          dig: e ? { rating: e.rating, why: e.why.slice(0, 4) } : null,
        };
      }),
    };
  }

  /* ---- the soil areas: the shapefile (polygons) and its .dbf (MUKEY per shape) ---- */
  const shpB = get(/^soilmu_a_.*\.shp$/i), dbfB = get(/^soilmu_a_.*\.dbf$/i), prj = get(/^soilmu_a_.*\.prj$/i);
  if (!shpB || !dbfB) throw new Error("The download has no soil map in it (spatial/soilmu_a_*.shp). On Web Soil Survey pick the ESRI Shapefile format.");
  if (prj && !/WGS_1984|WGS 84/i.test(latin1(prj))) throw new Error("The soil map isn't in latitude / longitude (WGS 84). On Web Soil Survey keep the coordinate system as Geographic WGS84.");
  const dbf = Buffer.from(dbfB.buffer, dbfB.byteOffset, dbfB.byteLength), shp = Buffer.from(shpB.buffer, shpB.byteOffset, shpB.byteLength);
  const keys: string[] = [];
  {
    const n = dbf.readUInt32LE(4), hlen = dbf.readUInt16LE(8), rlen = dbf.readUInt16LE(10), fields: { name: string; len: number }[] = [];
    for (let o = 32; dbf[o] !== 0x0d && o < hlen; o += 32) fields.push({ name: dbf.toString("latin1", o, o + 11).replace(/\0.*$/, ""), len: dbf[o + 16] });
    let at = 0; const offs = fields.map((f) => { const s = at + 1; at += f.len; return s; });
    const k = fields.findIndex((f) => f.name.toUpperCase() === "MUKEY"); if (k < 0) throw new Error("The soil map has no map unit keys (MUKEY)");
    for (let i = 0; i < n; i++) { const r = hlen + i * rlen; keys.push(dbf.toString("latin1", r + offs[k], r + offs[k] + fields[k].len).trim()); }
  }
  const polys: [string, number[], number[][]][] = [];
  for (let o = 100, i = 0; o + 8 <= shp.length; i++) {
    const len = shp.readInt32BE(o + 4) * 2, rec = o + 8; o = rec + len;
    if (shp.readInt32LE(rec) !== 5) continue; // polygons only
    const nParts = shp.readInt32LE(rec + 36), nPts = shp.readInt32LE(rec + 40), partsAt = rec + 44, ptsAt = partsAt + nParts * 4;
    const box = [shp.readDoubleLE(rec + 4), shp.readDoubleLE(rec + 12), shp.readDoubleLE(rec + 20), shp.readDoubleLE(rec + 28)].map((v) => +v.toFixed(5));
    if (box[0] < -180 || box[2] > 180 || box[1] < -90 || box[3] > 90) throw new Error("The soil map isn't in latitude / longitude (WGS 84)");
    const rings: number[][] = [];
    for (let p = 0; p < nParts; p++) {
      const s = shp.readInt32LE(partsAt + p * 4), e = p + 1 < nParts ? shp.readInt32LE(partsAt + (p + 1) * 4) : nPts, pts: number[][] = [];
      for (let j = s; j < e; j++) pts.push([shp.readDoubleLE(ptsAt + j * 16), shp.readDoubleLE(ptsAt + j * 16 + 8)]);
      // stored as whole numbers of 0.00001 degree (about a meter), each point after the first as the step from the one before
      const flat: number[] = []; let px = 0, py = 0;
      simplify(pts).forEach(([x, y], q) => { const X = Math.round(x * 1e5), Y = Math.round(y * 1e5); flat.push(q ? X - px : X, q ? Y - py : Y); px = X; py = Y; });
      rings.push(flat);
    }
    polys.push([keys[i], box, rings]);
  }
  if (!polys.length) throw new Error("The soil map in this download is empty");
  return { area: AREA, name: AREANAME, version: cat ? `${cat[2]} (${String(cat[3]).slice(0, 10)})` : "", source: "USDA NRCS Web Soil Survey (SSURGO)", built: centralToday(), units, polys };
}
