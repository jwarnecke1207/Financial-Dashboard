/*
  Soil map for the job map and the RoboBid builder (the owner, 2026-11-30: "incorporate soil types into the map used by the bore
  superintendent and the Bid team", from a county download of the USDA Web Soil Survey, SSURGO).

  Turns one county's SSURGO export (the unzipped folder: spatial/soilmu_a_*.shp + .dbf and tabular/*.txt, or all of them in one folder)
  into server/soils/<AREA>.json: the soil areas (simplified to about a meter) and, for each map unit, what matters for digging and boring:
  name, the major soils in it with their share, depth to rock and how hard, the layers (texture, Unified soil class), rock fragments,
  flooding, water table, drainage and the USDA "Shallow Excavations" rating with its reasons. The server (src/soils.ts) grades it.

  Run:  node server/scripts/soils-build.mjs "<unzipped SSURGO folder>"
  The data is public (USDA NRCS), so the file is kept in the code.
*/
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const src = process.argv[2];
if (!src) { console.error('Usage: node server/scripts/soils-build.mjs "<unzipped SSURGO folder>"'); process.exit(1); }
const find = (re) => {
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  return walk(src).find((f) => re.test(path.basename(f)));
};

/* ---- the tabular files: pipe-delimited, quoted text, no header ---- */
function rows(name) {
  const f = find(new RegExp(`^${name}\\.txt$`, "i")); if (!f) throw new Error(`${name}.txt is missing`);
  const t = fs.readFileSync(f, "latin1"), out = []; let row = [], cur = "", q = false;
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
const num = (v) => (v === "" || v == null ? null : Number(v));
const yes = (v) => /^yes/i.test(String(v).trim());
const inch = (cm) => (cm == null ? null : Math.round(cm / 2.54));

const legend = rows("legend")[0]; // areatypename|areasymbol|areaname|...
const AREA = legend[1], AREANAME = legend[2];
const cat = rows("sacatlog")[0]; // areasymbol|areaname|saversion|saverest|...
const mapunits = new Map(rows("mapunit").map((r) => [r[r.length - 1], { sym: r[0], name: r[1], kind: r[2] }]));
const agg = new Map(rows("muaggatt").map((r) => [r[39], { rock: num(r[5]), wt: num(r[6]), flood: r[8] || r[9] || "", drain: r[15] || r[16] || "", hyd: r[17] || "" }]));
const comps = rows("comp").map((r) => ({ pct: num(r[1]), name: r[3], kind: r[4], major: yes(r[5]), drain: r[23], mukey: r[107], cokey: r[108] }));
const horizons = rows("chorizon").map((r) => ({ top: num(r[6]), bot: num(r[9]), frag10: num(r[15]), frag3: num(r[18]), clay: num(r[60]), cokey: r[169], chkey: r[170] }));
const tex = new Map(); rows("chtexgrp").forEach((r) => { if (yes(r[2]) || !tex.has(r[4])) tex.set(r[4], r[3] || r[0]); });
const uscs = new Map(); rows("chunifie").forEach((r) => { if (yes(r[1]) || !uscs.has(r[2])) uscs.set(r[2], r[0]); });
const pm = new Map(); { try { rows("cpmatgrp").forEach((r) => { if (yes(r[1]) || !pm.has(r[2])) pm.set(r[2], r[0]); }); } catch { /* an older download without it */ } } // what the soil formed from
const restr = new Map(); rows("crstrcts").forEach((r) => {
  const x = { kind: r[0], hard: r[1], top: num(r[3]), topL: num(r[2]), topH: num(r[4]) };
  const old = restr.get(r[11]); if (!old || (x.top ?? 999) < (old.top ?? 999)) restr.set(r[11], x); // the shallowest one
});
// USDA's "Shallow Excavations" rating (ENG - Shallow Excavations) and the reasons under it, per soil
const exc = new Map();
{
  const f = find(/^cinterp\.txt$/i);
  if (f) {
    const t = fs.readFileSync(f, "latin1");
    for (const line of t.split("\n")) {
      if (!line.includes('"ENG - Shallow Excavations"')) continue;
      const r = line.split("|").map((s) => s.replace(/^"|"$/g, "").trim());
      const ck = r[0], depth = Number(r[6]), cls = r[10] || r[8];
      const e = exc.get(ck) || { rating: "", why: [] };
      if (depth === 0) e.rating = cls;
      else if (depth === 1 && cls && Number(r[9]) > 0 && !/dust/i.test(cls) && !e.why.includes(cls)) e.why.push(cls);
      exc.set(ck, e);
    }
  }
}

const units = {};
for (const [mukey, mu] of mapunits) {
  const a = agg.get(mukey) || {};
  const cs = comps.filter((c) => c.mukey === mukey && (c.major || (c.pct ?? 0) >= 10)).sort((x, y) => (y.pct ?? 0) - (x.pct ?? 0));
  units[mukey] = {
    sym: mu.sym, name: mu.name,
    rockIn: inch(a.rock), wtIn: inch(a.wt), flood: a.flood, drain: a.drain, hyd: a.hyd,
    comps: cs.map((c) => {
      const hz = horizons.filter((h) => h.cokey === c.cokey).sort((x, y) => (x.top ?? 0) - (y.top ?? 0));
      const r = restr.get(c.cokey), e = exc.get(c.cokey);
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
const shpF = find(/^soilmu_a_.*\.shp$/i), dbfF = find(/^soilmu_a_.*\.dbf$/i);
if (!shpF || !dbfF) throw new Error("soilmu_a_*.shp / .dbf are missing");
function dbfKeys(buf) {
  const n = buf.readUInt32LE(4), hlen = buf.readUInt16LE(8), rlen = buf.readUInt16LE(10), fields = [];
  for (let o = 32; buf[o] !== 0x0d; o += 32) fields.push({ name: buf.toString("latin1", o, o + 11).replace(/\0.*$/, ""), len: buf[o + 16] });
  const out = []; let at = 0; const offs = fields.map((f) => { const s = at + 1; at += f.len; return s; });
  const k = fields.findIndex((f) => f.name.toUpperCase() === "MUKEY");
  for (let i = 0; i < n; i++) { const r = hlen + i * rlen; out.push(buf.toString("latin1", r + offs[k], r + offs[k] + fields[k].len).trim()); }
  return out;
}
const keys = dbfKeys(fs.readFileSync(dbfF));
const shp = fs.readFileSync(shpF);
// Douglas-Peucker in degrees (eps ~ 4 m: the USDA maps are drawn to about 10 acres, finer adds nothing)
const EPS = 0.00004;
function simplify(pts) {
  if (pts.length < 5) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const st = [[0, pts.length - 1]];
  while (st.length) {
    const [a, b] = st.pop(); let md = 0, mi = -1;
    const [ax, ay] = pts[a], [bx, by] = pts[b], dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy);
    for (let i = a + 1; i < b; i++) { const d = L ? Math.abs(dy * (pts[i][0] - ax) - dx * (pts[i][1] - ay)) / L : Math.hypot(pts[i][0] - ax, pts[i][1] - ay); if (d > md) { md = d; mi = i; } } // a closed ring: from the point itself
    if (md > EPS && mi > 0) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
  }
  const out = pts.filter((_, i) => keep[i]); return out.length >= 4 ? out : pts;
}
const polys = []; let pIn = 0, pOut = 0;
for (let o = 100, i = 0; o < shp.length; i++) {
  const len = shp.readInt32BE(o + 4) * 2, rec = o + 8; o = rec + len;
  if (shp.readInt32LE(rec) !== 5) continue; // polygons only
  const nParts = shp.readInt32LE(rec + 36), nPts = shp.readInt32LE(rec + 40), partsAt = rec + 44, ptsAt = partsAt + nParts * 4;
  const box = [shp.readDoubleLE(rec + 4), shp.readDoubleLE(rec + 12), shp.readDoubleLE(rec + 20), shp.readDoubleLE(rec + 28)].map((v) => +v.toFixed(5));
  const rings = [];
  for (let p = 0; p < nParts; p++) {
    const s = shp.readInt32LE(partsAt + p * 4), e = p + 1 < nParts ? shp.readInt32LE(partsAt + (p + 1) * 4) : nPts, pts = [];
    for (let j = s; j < e; j++) pts.push([shp.readDoubleLE(ptsAt + j * 16), shp.readDoubleLE(ptsAt + j * 16 + 8)]);
    pIn += pts.length; const sp = simplify(pts); pOut += sp.length;
    // stored as whole numbers of 0.00001 degree (about a meter), each point after the first as the step from the one before
    const flat = []; let px = 0, py = 0;
    sp.forEach(([x, y], q) => { const X = Math.round(x * 1e5), Y = Math.round(y * 1e5); flat.push(q ? X - px : X, q ? Y - py : Y); px = X; py = Y; });
    rings.push(flat);
  }
  polys.push([keys[i], box, rings]);
}
const out = { area: AREA, name: AREANAME, version: cat ? `${cat[2]} (${String(cat[3]).slice(0, 10)})` : "", source: "USDA NRCS Web Soil Survey (SSURGO)", built: new Date().toISOString().slice(0, 10), units, polys };
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "soils");
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `${AREA}.json`);
fs.writeFileSync(file, JSON.stringify(out));
console.log(`${AREA} ${AREANAME}: ${Object.keys(units).length} map units, ${polys.length} areas, ${pIn} points -> ${pOut}; ${(fs.statSync(file).size / 1e6).toFixed(1)} MB -> ${file}`);
