import express, { Router, Request, Response } from "express";
import { db } from "../db";
import { whoIs, can } from "../access";
import { canModels } from "./models";
import { soilKeyAt, soilUnit, soilShapes, soilAlong, soilAreas, saveSoilArea } from "../soils";
import { buildSoilArea, soilZipFiles } from "../soilsBuild";

/*
  The soil layer on the job map and the RoboBid builder (src/soils.ts; the owner, 2026-11-30). USDA soil survey data is public, so
  the only check is that the login has a page with one of these maps: Jobs (job maps), Bore Logs, Bids, Project Management or RoboBid.
  Read only: nothing is saved.
*/
export const soilsRouter = Router();

const mayUse = (req: Request) => { const uid = req.user!.id, w = whoIs(uid); return (!!w && ["jobs", "jobmap", "borelogs", "bids", "projects"].some((p) => can(w, p))) || canModels(uid); };
const num = (v: unknown, lo: number, hi: number) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
const guard = (fn: (req: Request) => unknown) => (req: Request, res: Response) => {
  if (!mayUse(req)) return res.status(403).json({ error: "The soil map comes with the job maps, Bore Logs, Bids or RoboBid" });
  try { res.json(fn(req)); } catch (e) { res.status(400).json({ error: (e as Error).message }); }
};

/* Counties loaded on the dashboard (the owner, 2026-11-30: "is there an easier way that I can upload these zip files?"): full access drops a
   county's USDA Web Soil Survey zip on the soil box's Counties panel; it's read here (src/soilsBuild.ts), kept in the data folder and on the
   map at once. The same county again replaces it (USDA updates them once a year). Every load is kept in soil_loads. */
db.exec(`CREATE TABLE IF NOT EXISTS soil_loads (id INTEGER PRIMARY KEY AUTOINCREMENT, area TEXT NOT NULL, name TEXT NOT NULL, version TEXT, units INTEGER, shapes INTEGER,
  file_name TEXT, by_name TEXT, at TEXT NOT NULL DEFAULT (datetime('now')))`);

/** which counties are loaded (and who loaded each on the dashboard); canLoad: full access */
soilsRouter.get("/", guard((req) => {
  const w = whoIs(req.user!.id), last = new Map((db.prepare("SELECT area, by_name, at FROM soil_loads ORDER BY id").all() as { area: string; by_name: string; at: string }[]).map((r) => [r.area, r]));
  return { areas: soilAreas().map((a) => ({ ...a, by: a.loaded ? last.get(a.area)?.by_name || "" : "", at: a.loaded ? last.get(a.area)?.at || "" : "" })), canLoad: !!w?.full };
}));
/** a county's zip, as it comes from Web Soil Survey (?name= its file name, for the record) */
soilsRouter.post("/load", express.raw({ type: "*/*", limit: "150mb" }), (req, res) => {
  const w = whoIs(req.user!.id);
  if (!w?.full) return res.status(403).json({ error: "Loading a county's soil map is for full access" });
  const buf = req.body as Buffer; if (!Buffer.isBuffer(buf) || buf.length < 100) return res.status(400).json({ error: "Pick the county's zip file" });
  try {
    const a = buildSoilArea(soilZipFiles(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)));
    const had = soilAreas().find((x) => x.area === a.area);
    saveSoilArea(a);
    db.prepare("INSERT INTO soil_loads (area, name, version, units, shapes, file_name, by_name) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(a.area, a.name, a.version, Object.keys(a.units).length, a.polys.length, String(req.query.name || "").slice(0, 200), w.name);
    res.json({ ok: true, area: a.area, name: a.name, version: a.version, units: Object.keys(a.units).length, shapes: a.polys.length, replaced: !!had });
  } catch (e) { res.status(400).json({ error: (e as Error).message }); }
});

/** the soil at one spot */
soilsRouter.get("/at", guard((req) => {
  const lat = num(req.query.lat, -90, 90), lng = num(req.query.lng, -180, 180);
  if (lat == null || lng == null) return { where: "none", unit: null, areas: soilAreas() };
  const k = soilKeyAt(lat, lng);
  return { where: k === null ? "outside" : k ? "in" : "gap", unit: k ? soilUnit(k) : null, areas: soilAreas() };
}));

/** the soil areas in the map's view (?s=&w=&n=&e=&z=) */
soilsRouter.get("/area", guard((req) => {
  const s = num(req.query.s, -90, 90), w = num(req.query.w, -180, 180), n = num(req.query.n, -90, 90), e = num(req.query.e, -180, 180);
  if (s == null || w == null || n == null || e == null || n < s || e < w) return { zoomIn: true, shapes: [], units: {}, areas: soilAreas() };
  return { ...soilShapes(s, w, n, e, num(req.query.z, 0, 22) ?? 14, req.query.f === "2"), areas: soilAreas() }; // (z: the map's zoom: fewer points zoomed out; f=2: the compact form)
}));

/** the soils along the lines sent ({lines: [[[lat, lng], ...], ...]}; up to 20 lines, 5000 points, 60 miles) */
soilsRouter.post("/along", guard((req) => {
  const raw = Array.isArray(req.body?.lines) ? req.body.lines.slice(0, 20) : [];
  const lines = raw.map((l: unknown) => (Array.isArray(l) ? l : []).slice(0, 5000).map((p: unknown) => Array.isArray(p) ? [num(p[0], -90, 90), num(p[1], -180, 180)] : [null, null]).filter((p: (number | null)[]) => p[0] != null && p[1] != null) as number[][])
    .filter((l: number[][]) => l.length >= 2);
  const ft = (a: number[], b: number[]) => Math.hypot((b[1] - a[1]) * 364567 * Math.cos((a[0] * Math.PI) / 180), (b[0] - a[0]) * 364567);
  const total = lines.reduce((t: number, l: number[][]) => t + l.reduce((s, p, i) => (i ? s + ft(l[i - 1], p) : 0), 0), 0);
  if (total > 60 * 5280) throw new Error("That's more than 60 miles of route"); // checked first: it's walked every 10 ft
  return soilAlong(lines);
}));
