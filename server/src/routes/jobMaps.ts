import express, { Router, Request } from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { db, dataDir } from "../db";
import { readWdr, isoOf, Wdr, Asset, Joint, Gps } from "../wdr";
import { whoIs, can, jobAllowed, deniedMessage, Who } from "../access";
import { addDocRoutes, DocError } from "../docFiles";
import { logAccess } from "../accessLog";
import { mapsOn, jobPoints, jobPlace, lookUpJob, tilePass } from "../maps";
import { ownBoreLogsOnly } from "./boreLogs";
import { HttpError } from "../shared";
import { readHand, placeHand, HandRead, HandItem } from "../asbuiltRead";

/*
  Job maps (the user asked 2026-11-06: "We do large projects where drawing on top of a map would be very useful. Along with drawing the route
  of the Pipe, it would be awesome to be able to add events that happen at one particular spot (like a weld or a tie-in)").
  On each job's page: lines drawn on the map (the pipe route, a bore, casing...) and events at one spot (weld, tie-in, bore entry / exit,
  valve, fitting, other), each with its date, details, notes and photos.
  Who: anyone who can see the job (Jobs page, inside their company and job codes) sees its map; drawing and adding events needs Change on
  "Job maps" (supers get it, held to the jobs in their areas; full access has it everywhere). Removing hides a line or event, never erases it.
*/
export const jobMapsRouter = Router();

db.exec(`
  CREATE TABLE IF NOT EXISTS job_map_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL REFERENCES jobs(id),
    kind TEXT NOT NULL,                 -- line or event
    type TEXT NOT NULL,                 -- line: pipe, bore, casing, other; event: weld, tiein, bore_in, bore_out, valve, fitting, other
    coords TEXT NOT NULL,               -- line: [[lat, lng], ...]; event: [lat, lng]
    label TEXT, event_date TEXT, note TEXT,
    details TEXT NOT NULL DEFAULT '{}', -- weld #, welder, inspection, report #, size, material, what, bore log id...
    created_by TEXT, created_by_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_by TEXT, updated_at TEXT, removed_at TEXT, removed_by TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_job_map_items_job ON job_map_items(job_id);
  CREATE TABLE IF NOT EXISTS job_map_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id INTEGER NOT NULL REFERENCES job_map_items(id),
    name TEXT NOT NULL, stored TEXT NOT NULL, size INTEGER NOT NULL,
    uploaded_by TEXT, uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
    removed_at TEXT, removed_by TEXT
  );
`);

/* one time: supers can draw on their jobs' maps (Change on Job maps for the Superintendent position), logged */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'jobmap_access_2026'").get()) {
  const rows = db.prepare("SELECT id, name, access FROM access_positions WHERE name LIKE 'Superintendent%' COLLATE NOCASE").all() as { id: number; name: string; access: string }[];
  for (const r of rows) {
    try {
      const a = JSON.parse(r.access || "{}"); a.pages = a.pages || {}; if (a.pages.jobmap === "edit") continue;
      a.pages.jobmap = "edit"; db.prepare("UPDATE access_positions SET access = ? WHERE id = ?").run(JSON.stringify(a), r.id);
      logAccess({ id: null, name: "Dashboard update" } as never, null, `Position ${r.name}`, "Job maps: added (change) — supers draw pipe routes and add welds/tie-ins on their jobs");
    } catch (e) { console.error("jobmap access", e); }
  }
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('jobmap_access_2026', datetime('now'))").run();
}

/* An event dropped on a line belongs to it (the user, 2026-11-06: "when you add a weld to a pipe, it should be tied to that pipe's existence.
   when you delete the pipe the weld goes with it"): line_id. Deleting a line deletes its events with it (removed_with = the line), Undo brings
   them back together, and moving the line's points moves its events onto the nearest spot of the new line. */
for (const sql of ["ALTER TABLE job_map_items ADD COLUMN line_id INTEGER", "ALTER TABLE job_map_items ADD COLUMN removed_with INTEGER"]) { try { db.exec(sql); } catch { /* already there */ } }
const FT_PER_DEG = 364567;
const xy = (p: number[], o: number[]) => { const c = Math.cos(o[0] * Math.PI / 180); return [(p[1] - o[1]) * FT_PER_DEG * c, (p[0] - o[0]) * FT_PER_DEG]; };
/** the closest spot on a line to p: where, how far from p (ft) and how far along the line (ft) */
function nearOn(p: number[], cs: number[][]) {
  let best: { at: number[]; dist: number; along: number } | null = null, run = 0;
  for (let i = 1; i < cs.length; i++) {
    const a = cs[i - 1], b = cs[i], B = xy(b, a), P = xy(p, a), L2 = B[0] ** 2 + B[1] ** 2, seg = Math.sqrt(L2);
    const t = L2 ? Math.max(0, Math.min(1, (P[0] * B[0] + P[1] * B[1]) / L2)) : 0, dist = Math.hypot(P[0] - B[0] * t, P[1] - B[1] * t);
    if (!best || dist < best.dist) best = { at: [+(a[0] + (b[0] - a[0]) * t).toFixed(7), +(a[1] + (b[1] - a[1]) * t).toFixed(7)], dist, along: run + seg * t };
    run += seg;
  }
  return best;
}

const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof DocError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
/** the login, checked against the job: seeing it needs the Jobs page; changing it needs Change on Job maps (drawing a WDR report: that or the
    "Load as-built reports" tag, wdr); both inside their company and codes */
const who = (req: Request, jobId: number, edit = false, wdr = false): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new DocError(401, "Account is inactive");
  if (!can(w, "jobs", "view")) throw new DocError(403, deniedMessage("jobs", "view"));
  if (edit && !can(w, "jobmap", "edit") && !(wdr && can(w, "asbuilt"))) throw new DocError(403, deniedMessage("jobmap", "edit"));
  if (!jobAllowed(w, jobId)) throw new DocError(403, "That job is outside your company or job codes");
  return w;
};
const jobOfItem = (id: number) => {
  const r = db.prepare("SELECT job_id AS j FROM job_map_items WHERE id = ? AND removed_at IS NULL").get(id) as { j: number } | undefined;
  if (!r) throw new DocError(404, "Not found on the map"); return r.j;
};
const LINE_TYPES = ["pipe", "bore", "casing", "other"], EVENT_TYPES = ["weld", "tiein", "bore_in", "bore_out", "valve", "fitting", "other"];
const str = (v: unknown, n = 200) => (v == null ? "" : String(v)).replace(/[ \t]+/g, " ").trim().slice(0, n);
const num = (v: unknown, lo: number, hi: number) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? Math.round(n * 1e7) / 1e7 : null; };
const pt = (p: unknown) => { const a = Array.isArray(p) ? p : []; const lat = num(a[0], -90, 90), lng = num(a[1], -180, 180); return lat == null || lng == null ? null : [lat, lng]; };

function clean(b: Record<string, any>) {
  const kind = b.kind === "line" ? "line" : b.kind === "event" ? "event" : ""; if (!kind) throw new DocError(400, "A line or an event?");
  const type = str(b.type, 20); if (!(kind === "line" ? LINE_TYPES : EVENT_TYPES).includes(type)) throw new DocError(400, "Pick what it is");
  let coords: unknown;
  if (kind === "line") {
    const pts = (Array.isArray(b.coords) ? b.coords : []).slice(0, 5000).map(pt).filter(Boolean);
    if (pts.length < 2) throw new DocError(400, "A line needs at least two points"); coords = pts;
  } else { coords = pt(b.coords); if (!coords) throw new DocError(400, "Tap the map where it is"); }
  const date = str(b.event_date, 10);
  const d = b.details && typeof b.details === "object" ? b.details : {}, details: Record<string, string | number> = {};
  for (const k of ["no", "welder", "welder_emp", "insp", "report", "size", "material", "what", "foreman", "depth"]) { const v = str(d[k], 120); if (v) details[k] = v; }
  const bl = Number(d.bore_log_id); if (Number.isInteger(bl) && bl > 0) details.bore_log_id = bl;
  return { kind, type, coords: JSON.stringify(coords), label: str(b.label, 120) || null, event_date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null, note: str(b.note, 3000) || null, details: JSON.stringify(details),
    line_id: kind === "event" && Number.isInteger(Number(b.line_id)) && Number(b.line_id) > 0 ? Number(b.line_id) : null };
}
/** an event's line must be a line on the same job that's still there */
const lineOk = (jobId: number, lineId: number | null) => lineId != null && !!db.prepare("SELECT 1 AS x FROM job_map_items WHERE id = ? AND job_id = ? AND kind = 'line' AND removed_at IS NULL").get(lineId, jobId) ? lineId : null;
const out = (r: Record<string, any>) => ({ ...r, coords: JSON.parse(r.coords), details: JSON.parse(r.details || "{}") });

/** a job's map: its lines and events (with their photos), whether this login can change it, where the job is, and the map pictures' pass */
jobMapsRouter.get("/job/:jobId(\\d+)", (req, res, next) => { // an older job's address is looked up first (a few seconds at most), then the map
  const jobId = Number(req.params.jobId), job = db.prepare("SELECT job_number, description, pin_lat, pin_lon, pin_by, pin_at FROM jobs WHERE id = ?").get(jobId) as { job_number: string; description: string; pin_lat: number | null; pin_lon: number | null; pin_by: string | null; pin_at: string | null } | undefined;
  const p = job && mapsOn() ? jobPoints([job]) : null;
  if (!job || !p || !(p.old.includes(job.job_number) || p.waiting.includes(job.job_number))) return next();
  void Promise.race([lookUpJob(jobPlace(job.description)), new Promise((r) => setTimeout(r, 6000))]).then(() => next());
}, handle((req) => {
  const jobId = Number(req.params.jobId), w = who(req, jobId);
  const job = db.prepare("SELECT job_number, description, pin_lat, pin_lon, pin_by, pin_at FROM jobs WHERE id = ?").get(jobId) as { job_number: string; description: string; pin_lat: number | null; pin_lon: number | null; pin_by: string | null; pin_at: string | null } | undefined;
  if (!job) throw new DocError(404, "Job not found");
  const items = (db.prepare("SELECT id, kind, type, coords, label, event_date, note, details, line_id, src, src_ref, created_by, created_at, updated_by, updated_at FROM job_map_items WHERE job_id = ? AND removed_at IS NULL ORDER BY id").all(jobId) as Record<string, any>[]).map(out);
  const files = db.prepare("SELECT f.id, f.item_id AS item, f.name, f.size, f.uploaded_by AS by, f.uploaded_at AS at FROM job_map_files f JOIN job_map_items i ON i.id = f.item_id WHERE i.job_id = ? AND f.removed_at IS NULL AND i.removed_at IS NULL ORDER BY f.id").all(jobId);
  // bore logs on this job (for linking a bore entry / exit); only for logins that can see bore logs
  const bores = can(w, "borelogs", "view") ? db.prepare(`SELECT id, log_date, address, bore_no, footage, foreman FROM bore_logs WHERE job_no = ? COLLATE NOCASE AND status <> 'void'${ownBoreLogsOnly(w) ? ` AND created_by_id = ${Number(w.id)}` : ""} ORDER BY log_date DESC LIMIT 200`).all(job.job_number) : []; // a DRL foreman: only the ones they entered
  const edit = can(w, "jobmap", "edit");
  if (!mapsOn()) return { on: false, items, files, bores, edit };
  const p = jobPoints([job]), n = job.job_number;
  // where the job is supposed to be: the address in its description, looked up once (the owner, 2026-11-10: "put a marker on the map where
  // the job is supposed to be"); when there's no point, why: no address in the description, not found, waiting, or not looked up (old job)
  const where = job.pin_lat != null ? "set" : p.pts[n] ? "found" : p.noPlace.includes(n) ? "noPlace" : p.missing.includes(n) ? "missing" : p.far.includes(n) ? "far" : p.waiting.includes(n) ? "waiting" : "old";
  return { on: true, pass: tilePass(w.id), center: p.pts[n] ?? null, place: jobPlace(job.description), where, pinBy: job.pin_by, pinAt: job.pin_at, items, files, bores, edit };
}));

/** place the job's pin by hand ({lat, lon}), or take it off ({clear: true}) so the address lookup places it again (Change on Job maps) */
jobMapsRouter.post("/job/:jobId(\\d+)/pin", express.json(), handle((req) => {
  const jobId = Number(req.params.jobId), w = who(req, jobId, true);
  if (req.body?.clear === true) { db.prepare("UPDATE jobs SET pin_lat = NULL, pin_lon = NULL, pin_by = NULL, pin_at = NULL WHERE id = ?").run(jobId); return { ok: true }; }
  const lat = Number(req.body?.lat), lon = Number(req.body?.lon);
  if (!(lat > 24 && lat < 50 && lon > -125 && lon < -66)) throw new DocError(400, "Put the pin on the map in the United States");
  db.prepare("UPDATE jobs SET pin_lat = ?, pin_lon = ?, pin_by = ?, pin_at = datetime('now') WHERE id = ?").run(Math.round(lat * 1e6) / 1e6, Math.round(lon * 1e6) / 1e6, w.name, jobId);
  return { ok: true };
}));

jobMapsRouter.post("/job/:jobId(\\d+)", express.json({ limit: "2mb" }), handle((req) => {
  const jobId = Number(req.params.jobId), w = who(req, jobId, true);
  if (!db.prepare("SELECT 1 AS x FROM jobs WHERE id = ?").get(jobId)) throw new DocError(404, "Job not found");
  const c = clean(req.body || {});
  const r = db.prepare("INSERT INTO job_map_items (job_id, kind, type, coords, label, event_date, note, details, line_id, created_by, created_by_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(jobId, c.kind, c.type, c.coords, c.label, c.event_date, c.note, c.details, lineOk(jobId, c.line_id), w.name, w.id);
  return { ok: true, id: Number(r.lastInsertRowid) };
}));

jobMapsRouter.put("/items/:id(\\d+)", express.json({ limit: "2mb" }), handle((req) => {
  const id = Number(req.params.id), jobId = jobOfItem(id), w = who(req, jobId, true), c = clean(req.body || {});
  const was = db.prepare("SELECT kind, coords FROM job_map_items WHERE id = ?").get(id) as { kind: string; coords: string };
  if (was.kind !== c.kind) throw new DocError(400, "A line can't turn into an event");
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE job_map_items SET type = ?, coords = ?, label = ?, event_date = ?, note = ?, details = ?, line_id = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
      .run(c.type, c.coords, c.label, c.event_date, c.note, c.details, c.kind === "event" ? lineOk(jobId, c.line_id === id ? null : c.line_id) : null, w.name, id);
    let moved = 0;
    if (c.kind === "line" && was.coords !== c.coords) { // its points moved: its events go onto the nearest spot of the new line
      const cs = JSON.parse(c.coords), put = db.prepare("UPDATE job_map_items SET coords = ? WHERE id = ?");
      for (const e of db.prepare("SELECT id, coords FROM job_map_items WHERE line_id = ? AND removed_at IS NULL").all(id) as { id: number; coords: string }[]) {
        const h = nearOn(JSON.parse(e.coords), cs); if (h) { put.run(JSON.stringify(h.at), e.id); moved++; }
      }
    }
    db.exec("COMMIT");
    return { ok: true, moved };
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}));

/** remove: hidden, not erased (removed_at / removed_by), photos stay on disk */
jobMapsRouter.delete("/items/:id(\\d+)", handle((req) => {
  const id = Number(req.params.id), w = who(req, jobOfItem(id), true);
  db.prepare("UPDATE job_map_items SET removed_at = datetime('now'), removed_by = ?, removed_with = NULL WHERE id = ?").run(w.name, id);
  // a line takes its events with it
  const r = db.prepare("UPDATE job_map_items SET removed_at = datetime('now'), removed_by = ?, removed_with = ? WHERE line_id = ? AND removed_at IS NULL").run(w.name, id, id);
  return { ok: true, with: Number(r.changes) };
}));

/** undo a delete (the Undo right after Delete): it comes back as it was, photos too */
jobMapsRouter.post("/items/:id(\\d+)/restore", handle((req) => {
  const id = Number(req.params.id), r = db.prepare("SELECT job_id AS j FROM job_map_items WHERE id = ? AND removed_at IS NOT NULL").get(id) as { j: number } | undefined;
  if (!r) throw new DocError(404, "Nothing to bring back");
  const w = who(req, r.j, true);
  db.prepare("UPDATE job_map_items SET removed_at = NULL, removed_by = NULL, updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(w.name, id);
  const back = db.prepare("UPDATE job_map_items SET removed_at = NULL, removed_by = NULL, removed_with = NULL WHERE removed_with = ?").run(id); // the events deleted with this line
  return { ok: true, with: Number(back.changes) };
}));

/* ---- delete all drawings on a job's map (the owner, 2026-11-10: "id like a delete all drawings on job function"): every line and event is
   hidden like a single delete (kept, photos too), marked with one batch id so Undo brings back exactly that set ---- */
try { db.exec("ALTER TABLE job_map_items ADD COLUMN removed_batch TEXT"); } catch { /* already there */ }
// { src: "wdr" | "asbuilt" | "hand" } deletes only that source's drawings (the owner, 2026-11-10: "a delete WDR or Delete Drawing"); none = all
const SRC_SQL: Record<string, string> = { wdr: "src IS NOT NULL AND src NOT LIKE 'asbuilt%'", asbuilt: "src LIKE 'asbuilt%'", hand: "src IS NULL" };
jobMapsRouter.post("/job/:jobId(\\d+)/clear", express.json(), handle((req) => {
  const jobId = Number(req.params.jobId), w = who(req, jobId, true), batch = crypto.randomUUID(), src = String(req.body?.src || "");
  if (src && !SRC_SQL[src]) throw new DocError(400, "Pick what to delete");
  const n = Number(db.prepare(`UPDATE job_map_items SET removed_at = datetime('now'), removed_by = ?, removed_batch = ? WHERE job_id = ? AND removed_at IS NULL${src ? ` AND ${SRC_SQL[src]}` : ""}`).run(w.name, batch, jobId).changes);
  return { ok: true, n, batch };
}));
jobMapsRouter.post("/job/:jobId(\\d+)/unclear", express.json(), handle((req) => {
  const jobId = Number(req.params.jobId), w = who(req, jobId, true), batch = String(req.body?.batch || "");
  if (!/^[0-9a-f-]{36}$/.test(batch)) throw new DocError(400, "Nothing to bring back");
  const n = Number(db.prepare("UPDATE job_map_items SET removed_at = NULL, removed_by = NULL, removed_batch = NULL, updated_by = ?, updated_at = datetime('now') WHERE job_id = ? AND removed_batch = ?").run(w.name, jobId, batch).changes);
  return { ok: true, n };
}));

/* ---- As-built (WDR) reports drawn on a job's map (see wdr.ts). Read first (what it holds and which job it's for), then draw on the job
   picked. Drawing a report again (an updated export) replaces what that report drew before on that job; hand drawing stays. ---- */
for (const sql of ["ALTER TABLE job_map_items ADD COLUMN src TEXT", "ALTER TABLE job_map_items ADD COLUMN src_ref TEXT"]) { try { db.exec(sql); } catch { /* already there */ } }
type Plan = { tmp: string; kind: "line" | "event"; type: string; coords: unknown; label: string; date: string; note: string; details: Record<string, string>; line?: string; ref: string };
const inch = (s: string) => (s ? `${s}"` : "");
const sizeOf = (f: Record<string, string>) => { const a = f["Size Diameter (in)"] || f["Diameter (in)"] || "", b = f["Size Diameter 2nd (in)"] || ""; return a ? inch(a) + (b ? ` × ${inch(b)}` : "") : ""; };
const jointText = (j: Joint) => `${j.type} joint${j.name ? ` "${j.name}"` : ""} #${j.id}${j.when ? `, ${j.when}` : ""}${j.by ? `, by ${j.by}` : ""}${j.machine ? `, ${j.machine}` : ""}${j.inspector ? `, inspected by ${j.inspector}${j.result ? ` (${j.result})` : ""}` : ""}${j.comments ? ` (${j.comments})` : ""}`;
/** what a report draws: lines (bores, pipes and casing with 2+ GPS points), events (bore A/B, fittings, welds), and what it can't place */
function wdrPlan(w: Wdr) {
  const out: Plan[] = [], skipped: string[] = [], src = `From the WDR ${w.division}.${w.project}${w.co ? ` (CO ${w.co.slice(0, 10)})` : ""}`;
  const jById = new Map(w.joints.map((j) => [j.id, j])), pipeOf = new Map(w.assets.filter((a) => a.kind === "pipe").map((a) => [a.id, a]));
  const noGpsCasing = w.assets.filter((a) => a.kind === "casing" && a.gps.length < 2);
  const casingText = (a: Asset) => `Casing ${a.label ? a.label + " " : ""}#${a.id}: ${[a.f["Casing Type"], a.f["Crossing Type"] && a.f["Crossing Type"].toLowerCase() + " crossing", [a.f["Material"], inch(a.f["Diameter (in)"] || "")].filter(Boolean).join(" "), a.length && `${a.length} ft`, a.f["Vented?"] && `vented: ${a.f["Vented?"].toLowerCase()}`].filter(Boolean).join(", ")}`;
  w.bores.forEach((b, i) => {
    if (b.pts.length < 2) { skipped.push(`Bore ${b.label || "#" + b.id} has no GPS path`); return; }
    const p = pipeOf.get(b.pipe), tmp = `b${i}`;
    out.push({ tmp, kind: "line", type: "bore", coords: b.pts.map((x) => x.at), label: [b.label, b.name].filter(Boolean).join(" ") || `#${b.id}`, date: isoOf(b.f["createDate"] || ""), ref: b.id,
      details: { size: p ? sizeOf(p.f) : "", material: p?.f["Material"] || "" },
      note: [`${src}: bore #${b.id}${b.f["Install Method"] ? `, ${b.f["Install Method"].toLowerCase()}` : ""}${b.length ? `, ${b.length} ft in the report` : ""}.`,
        p ? `Bored pipe ${p.label ? p.label + " " : ""}#${p.id}: ${[p.f["Subcategory"], p.f["Material"], sizeOf(p.f), p.f["Manufacturer"], p.f["Lot Code\\Heat #\\Plant Code"] && "lot " + p.f["Lot Code\\Heat #\\Plant Code"], p.length && p.length + " ft"].filter(Boolean).join(", ")}.` : "",
        b.pts.some((x) => x.depth) ? `Depth (in) at each GPS point, A to B: ${b.pts.map((x) => x.depth || "-").join(", ")}.` : "",
        ...(i === 0 ? noGpsCasing.map((a) => `${casingText(a)} (no GPS in the report).`) : [])].filter(Boolean).join("\n") });
    const ends: [Plan["type"], number, string][] = [["bore_in", 0, "A"], ["bore_out", b.pts.length - 1, "B"]];
    for (const [type, k, l] of ends) out.push({ tmp: `${tmp}${l}`, kind: "event", type, coords: b.pts[k].at, label: l, date: isoOf(b.f["createDate"] || ""), ref: `${b.id}:${l}`, line: tmp,
      details: { depth: b.pts[k].depth ? `${b.pts[k].depth} in` : "" }, note: `${src}: point ${l} of bore ${b.label || "#" + b.id}.` });
  });
  if (!w.bores.length && noGpsCasing.length) skipped.push(...noGpsCasing.map((a) => `${casingText(a)}: no GPS`));
  for (const a of w.assets) {
    const where = `${a.label ? a.label + " " : ""}#${a.id}`, joints = a.joints.map((j) => jById.get(j.id)).filter(Boolean) as Joint[];
    if (a.kind === "pipe" || a.kind === "casing") {
      if (a.gps.length >= 2) out.push({ tmp: `a${a.id}`, kind: "line", type: a.kind === "pipe" ? "pipe" : "casing", coords: a.gps, label: where, date: isoOf(a.f["Create Date"] || a.f["Install / Create Date"] || ""), ref: a.id,
        details: { size: sizeOf(a.f), material: a.f["Material"] || "" },
        note: [`${src}: ${a.heading.toLowerCase()} ${where}${a.f["Install Method"] ? `, ${a.f["Install Method"].toLowerCase()}` : ""}${a.length ? `, ${a.length} ft` : ""}.`,
          [a.f["Subcategory"], a.f["Manufacturer"], a.f["Lot Code\\Heat #\\Plant Code"] && "lot " + a.f["Lot Code\\Heat #\\Plant Code"]].filter(Boolean).join(", "),
          ...joints.filter((j) => !/weld/i.test(j.type)).map(jointText)].filter(Boolean).join("\n") });
      else if (a.kind === "pipe" && !w.bores.some((b) => b.pipe === a.id && b.pts.length >= 2)) skipped.push(`${a.heading} ${where}: ${a.gps.length ? "only one GPS point" : "no GPS"}`);
      else if (a.kind === "casing" && w.bores.length) { /* noted on the bore */ }
      continue;
    }
    if (!a.gps.length) { skipped.push(`Fitting ${where} (${a.f["Category"] || ""}): no GPS`); continue; }
    const cat = a.f["Category"] || "Fitting", type = /tee/i.test(cat) ? "tiein" : /valve|efv/i.test(cat) ? "valve" : "fitting";
    out.push({ tmp: `f${a.id}`, kind: "event", type, coords: a.gps[0], label: where, date: isoOf(a.f["Install / Create Date"] || a.f["Create Date"] || ""), ref: a.id,
      details: { what: [cat, a.f["Subcategory"]].filter(Boolean).join(" · "), size: sizeOf(a.f), material: a.f["Material"] || "" },
      note: [`${src}: ${[cat, a.f["Subcategory"]].filter(Boolean).join(", ")}.`, [a.f["Manufacturer"], a.f["Model"] && "model " + a.f["Model"], a.f["Lot Code\\Heat #\\Plant Code"] && "lot " + a.f["Lot Code\\Heat #\\Plant Code"]].filter(Boolean).join(", "),
        ...joints.filter((j) => !/weld/i.test(j.type)).map(jointText)].filter(Boolean).join("\n") });
  }
  // welds: at the fitting that lists them (the report gives welds no GPS of their own), else the start of their pipe's line, else bore A
  for (const j of w.joints.filter((x) => /weld/i.test(x.type))) {
    const fit = w.assets.find((a) => a.kind === "fitting" && a.gps.length && a.joints.some((x) => x.id === j.id));
    const pipe = w.assets.find((a) => a.kind === "pipe" && a.joints.some((x) => x.id === j.id));
    const pl = pipe && out.find((p) => p.kind === "line" && (p.ref === pipe.id || w.bores.some((b) => b.pipe === pipe.id && p.ref === b.id)));
    const at = fit ? fit.gps[0] : pl ? (pl.coords as Gps[])[0] : null;
    if (!at) { skipped.push(`Weld "${j.name || j.id}": no spot to put it`); continue; }
    const placed = fit ? `at ${/tee/i.test(fit.f["Category"] || "") ? "the service tee" : "fitting"} ${fit.label ? fit.label + " " : ""}#${fit.id}` : `at the start of ${pl!.label}`;
    out.push({ tmp: `w${j.id}`, kind: "event", type: "weld", coords: at, label: j.name || `#${j.id}`, date: isoOf(j.when), ref: `joint:${j.id}`,
      details: { welder: j.by, insp: j.result, report: `WDR joint ${j.id}` },
      note: `${src}: ${jointText(j)}.\nPlaced ${placed} (the report has no GPS for welds).` });
  }
  return { items: out, skipped };
}
const normAddr = (s: string) => ` ${String(s || "").toLowerCase().replace(/farm[\s-]*to[\s-]*market|f\.\s*m\./g, "fm").replace(/[^a-z0-9]+/g, " ").trim()} `;
const GENERIC = new Set(["fm", "st", "street", "rd", "road", "dr", "drive", "ave", "av", "avenue", "ln", "lane", "blvd", "hwy", "highway", "old", "n", "s", "e", "w", "north", "south", "east", "west", "ct", "cir", "pkwy", "trl", "pl", "way", "tx", "cr", "county", "loop", "spur", "sh", "us", "ih", "i"]);
/** which jobs a report is for: a job whose description has a service line's house number and street (the best), or the project address;
    the same town and the same work order (contract) count a little */
function wdrMatches(w: Wdr, who: Who) {
  const addrs: { house: string; core: string[]; pts: number }[] = w.services.map((s) => ({ house: s.house.toLowerCase(), core: normAddr(s.street).trim().split(" ").filter((t) => t && !GENERIC.has(t)), pts: 3 }));
  const pm = w.address.match(/^\s*(\d+[a-z]?)\s+(.+)$/i); if (pm) addrs.push({ house: pm[1].toLowerCase(), core: normAddr(pm[2]).trim().split(" ").filter((t) => t && !GENERIC.has(t)), pts: 2 });
  const town = normAddr(w.town).trim(), wo = `${w.division}.${w.project}`;
  const jobs = db.prepare("SELECT id, job_number, description, contract, status, closed_at FROM jobs").all() as { id: number; job_number: string; description: string; contract: string | null; status: string | null; closed_at: string | null }[];
  const out: { id: number; job_number: string; description: string; score: number; why: string; closed: boolean }[] = [];
  for (const j of jobs) {
    const d = normAddr(j.description); let score = 0, why = "";
    for (const a of addrs) if (a.core.length && d.includes(` ${a.house} `) && a.core.every((t) => d.includes(` ${t} `)) && a.pts > score) { score = a.pts; why = a.pts === 3 ? "service address" : "project address"; }
    if (!score) continue;
    if (town && d.includes(` ${town} `)) score += 1;
    if (j.contract === wo) score += 1;
    if (!jobAllowed(who, j.id)) continue;
    out.push({ id: j.id, job_number: j.job_number, description: j.description, score, why, closed: !!j.closed_at || j.status === "closed" });
  }
  return out.sort((a, b) => b.score - a.score || Number(a.closed) - Number(b.closed)).slice(0, 6);
}
const wdrWho = (req: Request) => {
  const w = whoIs(req.user!.id); if (!w) throw new DocError(401, "Account is inactive");
  if (!can(w, "jobmap", "edit") && !can(w, "asbuilt")) throw new DocError(403, "Loading as-built reports needs Change on Job maps or the Load as-built reports tag"); return w;
};
const asyncHandle = (fn: (req: Request) => Promise<unknown>) => (req: Request, res: any) => {
  fn(req).then((r) => res.json(r)).catch((e) => {
    if (e instanceof DocError || e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    if (e instanceof Error && /WDR|PDF|Invalid|password/i.test(e.message)) return res.status(400).json({ error: /WDR/.test(e.message) ? e.message : "That file couldn't be read as a PDF" });
    console.error(e); res.status(500).json({ error: "Server error" });
  });
};
const pdfBody = (req: Request) => { const b = req.body as Buffer; if (!Buffer.isBuffer(b) || !b.length) throw new DocError(400, "No file received"); if (b.subarray(0, 5).toString() !== "%PDF-") throw new DocError(400, "That isn't a PDF"); return b; };

/** read a report: what it is, what it would draw, and the jobs it looks like */
jobMapsRouter.post("/wdr/read", express.raw({ type: () => true, limit: "60mb" }), asyncHandle(async (req) => {
  const who = wdrWho(req), w = await readWdr(pdfBody(req)), p = wdrPlan(w);
  const done = db.prepare("SELECT DISTINCT j.job_number AS n FROM job_map_items i JOIN jobs j ON j.id = i.job_id WHERE i.src = ? AND i.removed_at IS NULL").all(w.key) as { n: string }[];
  const n = (k: string, t?: string) => p.items.filter((x) => x.kind === k && (!t || x.type === t)).length;
  return {
    key: w.key, project: `${w.division}.${w.project}`, co: w.co, updated: w.updated, inService: w.inService, workType: w.workType, description: w.description,
    address: [w.address, w.town, w.state].filter(Boolean).join(", "), services: w.services.map((s) => [s.house, s.street, s.suffix].filter(Boolean).join(" ")),
    draws: { bores: n("line", "bore"), pipes: n("line", "pipe"), casing: n("line", "casing"), fittings: p.items.filter((x) => x.kind === "event" && ["fitting", "valve", "tiein"].includes(x.type)).length, welds: n("event", "weld"), ends: n("event", "bore_in") + n("event", "bore_out") },
    skipped: p.skipped, already: done.map((d) => d.n), matches: wdrMatches(w, who),
  };
}));

/** draw a report on a job (?job=<job id>&name=<file name>); an earlier drawing of the same report on that job is replaced */
jobMapsRouter.post("/wdr/draw", express.raw({ type: () => true, limit: "60mb" }), asyncHandle(async (req) => {
  const jobId = Number(req.query.job); if (!Number.isInteger(jobId) || jobId <= 0) throw new DocError(400, "Pick the job");
  const w0 = who(req, jobId, true, true), buf = pdfBody(req), w = await readWdr(buf), p = wdrPlan(w);
  if (!db.prepare("SELECT 1 AS x FROM jobs WHERE id = ?").get(jobId)) throw new DocError(404, "Job not found");
  if (!p.items.length) throw new DocError(400, "Nothing in that report has GPS to draw");
  const by = `${w0.name} (WDR)`, ids = new Map<string, number>();
  const lines = p.items.filter((x) => x.kind === "line");
  db.exec("BEGIN");
  try {
    const replaced = Number(db.prepare("UPDATE job_map_items SET removed_at = datetime('now'), removed_by = 'Replaced by a newer load of the same WDR', removed_with = NULL WHERE job_id = ? AND src = ? AND removed_at IS NULL").run(jobId, w.key).changes);
    const ins = db.prepare("INSERT INTO job_map_items (job_id, kind, type, coords, label, event_date, note, details, line_id, src, src_ref, created_by, created_by_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const x of [...lines, ...p.items.filter((x) => x.kind === "event")]) {
      let line: number | null = x.line ? ids.get(x.line) ?? null : null;
      if (x.kind === "event" && line == null) { // a fitting or weld belongs to the line it sits on (within 30 ft)
        let best: { tmp: string; dist: number } | null = null;
        for (const l of lines) { const h = nearOn(x.coords as number[], l.coords as number[][]); if (h && (!best || h.dist < best.dist)) best = { tmp: l.tmp, dist: h.dist }; }
        if (best && best.dist <= 30) line = ids.get(best.tmp) ?? null;
      }
      const details = Object.fromEntries(Object.entries(x.details).filter(([, v]) => v));
      const r = ins.run(jobId, x.kind, x.type, JSON.stringify(x.coords), x.label || null, x.date || null, x.note || null, JSON.stringify(details), line, w.key, x.ref, by, w0.id);
      ids.set(x.tmp, Number(r.lastInsertRowid));
    }
    // the report itself goes with the first line (or the first thing drawn)
    const holder = ids.get((lines[0] || p.items[0]).tmp)!, stored = crypto.randomUUID(), dir = path.join(dataDir, "job-map-files", String(holder));
    fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, stored), buf);
    const name = (String(req.query.name || "").replace(/[\\/\u0000-\u001f]/g, " ").trim() || `WDR ${w.division}.${w.project}.pdf`).slice(0, 150);
    db.prepare("INSERT INTO job_map_files (item_id, name, stored, size, uploaded_by) VALUES (?, ?, ?, ?, ?)").run(holder, name, stored, buf.length, by);
    db.exec("COMMIT");
    return { ok: true, lines: lines.length, events: p.items.length - lines.length, replaced, skipped: p.skipped };
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}));

/* ---- hand-drawn as-builts (the owner, 2026-11-17: "build option 2"; asbuiltRead.ts): a PDF that isn't a WDR export is read by Claude,
   shown first (what it read, where it goes, the jobs it looks like), then drawn on the job picked. Drawing the same file again on that job
   replaces what it drew before; hand drawing and WDR drawings stay. ---- */
function handMatches(r: HandRead, who: Who) {
  const core = normAddr(r.street).trim().split(" ").filter((t) => t && !GENERIC.has(t)), town = normAddr(r.town).trim(); if (!core.length) return [];
  const houses = [...new Set(r.points.map((p) => p.house.trim().toLowerCase()).filter((h) => /^\d+[a-z]?$/.test(h)))];
  const ref = (x: unknown) => String(x || "").replace(/\s+/g, "").toUpperCase(), refs = [r.co_no, r.project_no].map(ref).filter(Boolean);
  const jobs = db.prepare("SELECT id, job_number, description, contract, afe, status, closed_at FROM jobs").all() as { id: number; job_number: string; description: string; contract: string | null; afe: string | null; status: string | null; closed_at: string | null }[];
  const out: { id: number; job_number: string; description: string; score: number; why: string; closed: boolean }[] = [];
  for (const j of jobs) {
    const d = normAddr(j.description); if (!core.every((t) => d.includes(` ${t} `))) continue;
    let score = 1, why = "street";
    if (houses.some((h) => d.includes(` ${h} `))) { score = 3; why = "service address"; }
    if (town && d.includes(` ${town} `)) score += 1;
    if (refs.length && [j.contract, j.afe].map(ref).some((x) => x && refs.includes(x))) { score += 2; why += " and construction order"; }
    if (!jobAllowed(who, j.id)) continue;
    out.push({ id: j.id, job_number: j.job_number, description: j.description, score, why, closed: !!j.closed_at || j.status === "closed" });
  }
  return out.sort((a, b) => b.score - a.score || Number(a.closed) - Number(b.closed)).slice(0, 6);
}
const handSrc = (key: string) => `asbuilt:hand:${key}`;
/** read a hand-drawn as-built: what it holds, where it would go, and the jobs it looks like (nothing is drawn) */
jobMapsRouter.post("/asbuilt/read", express.raw({ type: () => true, limit: "60mb" }), asyncHandle(async (req) => {
  const who = wdrWho(req), { key, read } = await readHand(pdfBody(req));
  if (!read.is_asbuilt) throw new DocError(422, "That doesn't look like an as-built drawing.");
  let plan: Awaited<ReturnType<typeof placeHand>> | null = null, placeErr = "";
  try { plan = await placeHand(read); } catch (e) { if (e instanceof HttpError) placeErr = e.message; else throw e; }
  const done = (db.prepare("SELECT DISTINCT j.job_number AS n FROM job_map_items i JOIN jobs j ON j.id = i.job_id WHERE i.src = ? AND i.removed_at IS NULL").all(handSrc(key)) as { n: string }[]).map((d) => d.n);
  const n = (f: (x: HandItem) => boolean) => (plan ? plan.items.filter(f).length : 0);
  return { hand: true, title: read.title, street: read.street, town: read.town, co: read.co_no, project: read.project_no, ends: [read.start_cross, read.end_cross].filter(Boolean),
    draws: { pipes: n((x) => x.kind === "line" && x.type === "pipe"), bores: n((x) => x.kind === "line" && x.type === "bore"), services: n((x) => x.kind === "event" && /^Service tee/.test(x.label)),
      fittings: n((x) => x.kind === "event" && ["fitting", "valve", "tiein", "weld"].includes(x.type) && !/^Service tee/.test(x.label)), old: n((x) => x.type === "other") },
    how: plan?.how || "", warn: plan?.warn || [], placeErr, skipped: plan?.skipped || [], unsure: read.unsure, already: done, matches: handMatches(read, who) };
}));
/** draw a hand-drawn as-built on a job (?job=<job id>&name=<file name>); the read is reused (no second charge) */
jobMapsRouter.post("/asbuilt/draw", express.raw({ type: () => true, limit: "60mb" }), asyncHandle(async (req) => {
  const jobId = Number(req.query.job); if (!Number.isInteger(jobId) || jobId <= 0) throw new DocError(400, "Pick the job");
  const w0 = who(req, jobId, true, true), buf = pdfBody(req);
  if (!db.prepare("SELECT 1 AS x FROM jobs WHERE id = ?").get(jobId)) throw new DocError(404, "Job not found");
  const { key, read } = await readHand(buf), p = await placeHand(read), src = handSrc(key);
  if (!p.items.length) throw new DocError(400, "Nothing on that drawing could be placed");
  const by = `${w0.name} (as-built drawing)`, ids = new Map<string, number>(), lines = p.items.filter((x) => x.kind === "line");
  db.exec("BEGIN");
  try {
    const replaced = Number(db.prepare("UPDATE job_map_items SET removed_at = datetime('now'), removed_by = 'Replaced by a newer load of the same as-built', removed_with = NULL WHERE job_id = ? AND src = ? AND removed_at IS NULL").run(jobId, src).changes);
    const ins = db.prepare("INSERT INTO job_map_items (job_id, kind, type, coords, label, event_date, note, details, line_id, src, src_ref, created_by, created_by_id) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)");
    for (const x of [...lines, ...p.items.filter((x) => x.kind === "event")]) {
      let line: number | null = x.line ? ids.get(x.line) ?? null : null;
      if (x.kind === "event" && line == null) { // a fitting sits on the main it's on (within 30 ft)
        let best: { tmp: string; dist: number } | null = null;
        for (const l of lines) { if (l.type === "other") continue; const h = nearOn(x.coords as number[], l.coords as number[][]); if (h && (!best || h.dist < best.dist)) best = { tmp: l.tmp, dist: h.dist }; }
        if (best && best.dist <= 30) line = ids.get(best.tmp) ?? null;
      }
      const r = ins.run(jobId, x.kind, x.type, JSON.stringify(x.coords), x.label || null, x.note || null, JSON.stringify(x.details), line, src, x.tmp, by, w0.id);
      ids.set(x.tmp, Number(r.lastInsertRowid));
    }
    // the drawing itself goes with the first line
    const holder = ids.get((lines[0] || p.items[0]).tmp)!, stored = crypto.randomUUID(), dir = path.join(dataDir, "job-map-files", String(holder));
    fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, stored), buf);
    const name = (String(req.query.name || "").replace(/[\\/\u0000-\u001f]/g, " ").trim() || `As-built ${read.street || ""}.pdf`).slice(0, 150);
    db.prepare("INSERT INTO job_map_files (item_id, name, stored, size, uploaded_by) VALUES (?, ?, ?, ?, ?)").run(holder, name, stored, buf.length, by);
    db.exec("COMMIT");
    return { ok: true, lines: lines.length, events: p.items.length - lines.length, replaced, skipped: p.skipped, warn: p.warn };
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}));

/* photos and files on an event or line: POST /:id/files?name=, GET /files/:fileId (?view=1), DELETE /files/:fileId */
addDocRoutes(jobMapsRouter, {
  table: "job_map_files", fk: "item_id", parent: "job_map_items", folder: "job-map-files",
  who: (req, edit, itemId) => who(req, jobOfItem(Number(itemId)), !!edit),
});
