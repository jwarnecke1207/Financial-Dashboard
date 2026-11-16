import express, { Router, Request } from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { db, dataDir, customerName } from "../db";
import { findJobs } from "../jobSearch";
import { whoIs, can, unlimited, deniedMessage, Who } from "../access";
import { readFirstCall } from "../firstCall";
import { incidentPdf } from "../incidentPdf";
import { HttpError } from "../shared";
import { lookUp, mapsOn } from "../maps";
import { injuryFromIncident } from "./legal";
import { RULES } from "../rules";

/*
  Incident reports: the Safety department's "First Call for Incident/Accident Reporting" form, filled in on the dashboard instead of
  in Word. Each report keeps its documents (police and MVA reports, claim papers, photos, disciplinary forms). Its own access page
  (Incident Reports), since reports hold injuries, drug tests and discipline. Nothing is erased: a report is closed or voided, and a
  removed document is hidden and moved to _removed.
*/
export const incidentsRouter = Router();

const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const who = (req: Request, edit = false): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "incidents", edit ? "edit" : "view")) throw new HttpError(403, deniedMessage("incidents", edit ? "edit" : "view"));
  return w;
};
const str = (v: unknown, n = 200) => (v == null ? "" : String(v)).replace(/[ \t]+/g, " ").trim().slice(0, n);
/** A login set to "MVA only" on Logins (a Fleet Manager), or held to the Fleet company, sees only motor vehicle accidents (MVA), in any
    company; injuries, drug tests and discipline stay with Safety and the office. Checked here, not just in the page. */
const fleetId = () => (db.prepare("SELECT id FROM subsidiaries WHERE name = 'Fleet' COLLATE NOCASE").get() as { id: number } | undefined)?.id;
const mvaOnly = (w: Who) => !!w.mvaOnly || (!unlimited(w) && w.company != null && w.company === fleetId());
const isMva = (classes: unknown) => String(classes || "").includes('"MVA"');
const NOT_MVA = "Your login only opens motor vehicle accident (MVA) reports";
function mustSee(w: Who, id: number) {
  if (!mvaOnly(w)) return;
  const r = db.prepare("SELECT classes FROM incidents WHERE id = ?").get(id) as { classes: string | null } | undefined;
  if (r && !isMva(r.classes)) throw new HttpError(403, NOT_MVA);
}

/** The form's fields (both versions of the First Call form) and how long each may be; yes/no questions are "yes", "no", "na" or "" */
const TEXT: Record<string, number> = {
  job_no: 60, customer: 100, job_name: 120, location: 300, county_state: 100, highway: 200, completed_by: 100, medical_where: 200, damage_desc: 4000,
  emp_no: 20, emp_name: 100, isn_no: 30, emp_position: 100, exp_bobcat: 60, exp_industry: 60, gps: 120, other_personnel: 1000, other_name: 200, yard_location: 300,
  ticket_811: 60, dig_up_no: 60, vehicle_id: 60, trailer_id: 60, equipment_id: 60, ua_why_not: 300,
  super_notified: 100, foreman_reporting: 100, supervisor_on_duty: 100, customer_rep: 150, description: 10000, asset_ref: 120, follow_up: 10000,
  pipe_diameter: 40, pipe_depth: 40, release_duration: 100, cover_depth: 20,
  division: 40, event_type: 100, cause: 120, fault: 40, fault_note: 1000, dot_recordable: 20, police_no: 200, evidence_hold: 1000, // (the Safety review)
  tp_vehicle_plate: 80, tp_trailer_plate: 80, tp_witnesses: 1000, tc_vehicle_plate: 80, tc_trailer_plate: 80, tc_witnesses: 1000,
};
const YN = ["medical_needed", "ambulance_emp", "med_3p_vehicle", "ambulance_3p_vehicle", "med_3p_contractor", "ambulance_3p_contractor", "other_involved", "vehicle_towed",
  "foreman_present", "customer_notified", "ua_collected", "product_release", "line_marked", "located_marked", "tp_dashcam", "tp_towed", "tp_insurance", "tc_dashcam", "tc_towed", "tc_insurance"];
const DATES = ["date_reported", "incident_date"];
export const CLASSES = ["NMT", "MVA", "FA Only by Physician", "Beyond FA Only", "PD", "ED", "3rd Party", "Spill", "Personal-Non-Job Related"];
function clean(b: Record<string, unknown>) {
  const o: Record<string, string | null> = {};
  for (const [k, n] of Object.entries(TEXT)) o[k] = str(b[k], n) || null;
  for (const k of YN) o[k] = b[k] === "yes" || b[k] === "no" || b[k] === "na" ? (b[k] as string) : null;
  o.dig_method = b.dig_method === "soft" || b.dig_method === "mechanical" ? b.dig_method : null;
  for (const k of DATES) { const v = str(b[k], 10); o[k] = /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null; }
  const t = str(b.incident_time, 5); o.incident_time = /^\d{2}:\d{2}$/.test(t) ? t : null;
  const r = str(b.reported_to_safety, 16); o.reported_to_safety = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(r) ? r : null;
  o.classes = JSON.stringify(Array.isArray(b.classes) ? CLASSES.filter((c) => (b.classes as unknown[]).includes(c)) : []);
  // the Safety review's fixed choices (the rulebook's INC_REVIEW); event type and cause keep other words
  if (o.division && !RULES.INC_REVIEW.division.includes(o.division)) o.division = null;
  if (o.fault && !RULES.INC_REVIEW.fault.includes(o.fault)) o.fault = null;
  if (o.dot_recordable && !RULES.INC_REVIEW.dot.includes(o.dot_recordable)) o.dot_recordable = null;
  if (!o.incident_date) throw new HttpError(400, "Enter the date of the incident");
  if (!o.emp_name && !o.description) throw new HttpError(400, "Enter the employee and a brief description");
  return o;
}

/** Every report, its documents, and the Fleet #s to pick from */
incidentsRouter.get("/", handle((req) => {
  const w = who(req), mva = mvaOnly(w);
  const incidents = (db.prepare(`SELECT i.*, u.id AS uid, u.name AS person FROM incidents i
    LEFT JOIN users u ON u.id = (SELECT id FROM users WHERE external_id = i.emp_no AND i.emp_no <> '' AND merged_into IS NULL ORDER BY active DESC LIMIT 1)
    ORDER BY i.incident_date DESC, i.id DESC`).all() as Record<string, unknown>[]).filter((r) => !mva || isMva(r.classes)).map((r) => ({ ...r, classes: JSON.parse(String(r.classes || "[]")) }));
  const shown = new Set(incidents.map((r) => (r as Record<string, unknown>).id as number));
  const files = (db.prepare("SELECT id, incident_id AS i, name, size, category, uploaded_by AS by, uploaded_at AS at FROM incident_files WHERE removed_at IS NULL ORDER BY id").all() as { i: number }[]).filter((f) => shown.has(f.i));
  const assets = db.prepare("SELECT ref, name FROM fleet_assets WHERE designation IS NOT 'Disposed' ORDER BY ref").all();
  return { incidents, files, assets, classes: CLASSES };
}));

/** People to pick the employee from (every company): name or employee # */
incidentsRouter.get("/jobs", handle((req) => {
  who(req, true);
  return findJobs(str(req.query.q, 80));
}));

/* GPS for the place it happened (the owner, 2026-11-13: "search the GPS coordinates of the address that they place in the 'Location of
   Incident' box"): the typed address looked up on Azure Maps, the same lookup the job and permit maps use. Nothing is saved here; the form
   puts the coordinates beside the address and in the GPS box, and they save with the report. */
incidentsRouter.get("/gps", async (req, res) => {
  try {
    who(req, true);
    const q = str(req.query.q, 200).replace(/\(?\s*-?\d{1,3}\.\d+\s*,\s*-?\d{1,3}\.\d+\s*\)?/g, " ").replace(/\s+/g, " ").trim(); // (coordinates already in the box are left out)
    if (!q) throw new HttpError(400, "Type the address in Location of incident first");
    if (!mapsOn()) throw new HttpError(503, "The address lookup isn't turned on (it needs the Azure Maps key on the server)");
    const g = await lookUp({ query: q });
    res.json(g ? { lat: g.lat, lon: g.lon, exact: g.exact, found: g.found } : { none: true });
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.log(`Incident GPS lookup: ${(e as Error).message}`); res.status(502).json({ error: "The address lookup didn't answer. Try again in a minute." });
  }
});

incidentsRouter.get("/people", handle((req) => {
  who(req, true);
  const q = str(req.query.q, 60); if (!q) return [];
  const rows = /^\d+$/.test(q)
    ? db.prepare("SELECT u.id, u.name, u.external_id AS ext, u.isn, u.rank, u.start_date AS start, s.name AS comp, u.active FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id WHERE u.merged_into IS NULL AND u.external_id LIKE ? ORDER BY u.external_id = ? DESC, u.active DESC LIMIT 12").all(q + "%", q)
    : db.prepare("SELECT u.id, u.name, u.external_id AS ext, u.isn, u.rank, u.start_date AS start, s.name AS comp, u.active FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id WHERE u.merged_into IS NULL AND u.name LIKE ? ORDER BY u.active DESC, u.name LIMIT 12").all(`%${q}%`);
  return rows;
}));

/** A job's name and customer, to fill in the form from the job # */
incidentsRouter.get("/job", handle((req) => {
  who(req, true);
  const n = str(req.query.no, 60), j = db.prepare("SELECT job_number AS n, description AS d, cust FROM jobs WHERE job_number = ? COLLATE NOCASE").get(n) as { n: string; d: string; cust: string | null } | undefined;
  if (!j) return { found: false };
  const p = j.n.split("-"), code = (j.cust || (p.length >= 3 && /^\d+$/.test(p[0]) ? p[1] : p[0])).toUpperCase();
  const c = { name: customerName(code) }; // an area (D02) gives its customer (Atmos Energy)
  return { found: true, job: j.n, name: j.d, customer: c?.name || "" };
}));

/** A filled-in First Call form (.docx or .pdf) read into the report's fields, for loading incident folders */
incidentsRouter.post("/read-form", express.raw({ type: () => true, limit: "30mb" }), async (req, res) => {
  try {
    who(req, true);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, "No file received");
    res.json(await readFirstCall(req.body, String(req.query.name ?? "")));
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
});

/** A new report. source_folder (loading an incident folder) is kept so the same folder isn't loaded twice. */
incidentsRouter.post("/", express.json({ limit: "1mb" }), handle((req) => {
  const w = who(req, true), o = clean(req.body ?? {});
  if (mvaOnly(w) && !isMva(o.classes)) throw new HttpError(403, "Your login only handles motor vehicle accidents: tick MVA. Other incidents go to Safety.");
  const folder = str(req.body?.source_folder, 200);
  if (folder) {
    const had = db.prepare("SELECT id FROM incidents WHERE source_folder = ?").get(folder) as { id: number } | undefined;
    if (had) return { ok: true, id: had.id, already: true };
    o.source_folder = folder;
  }
  const cols = Object.keys(o);
  const r = db.prepare(`INSERT INTO incidents (${cols.join(", ")}, created_by, updated_by, updated_at) VALUES (${cols.map(() => "?").join(", ")}, ?, ?, datetime('now'))`).run(...cols.map((k) => o[k]), w.name, w.name);
  injuryFromIncident(Number(r.lastInsertRowid), w.name); // an injury: its case in Legal, to classify (routes/legal.ts)
  return { ok: true, id: Number(r.lastInsertRowid) };
}));

incidentsRouter.put("/:id(\\d+)", express.json({ limit: "1mb" }), handle((req) => {
  const w = who(req, true), id = Number(req.params.id), o = clean(req.body ?? {}), cols = Object.keys(o);
  mustSee(w, id); if (mvaOnly(w) && !isMva(o.classes)) throw new HttpError(403, "Your login only handles motor vehicle accidents: the report has to stay ticked MVA");
  const r = db.prepare(`UPDATE incidents SET ${cols.map((k) => `${k} = ?`).join(", ")}, updated_by = ?, updated_at = datetime('now') WHERE id = ?`).run(...cols.map((k) => o[k]), w.name, id);
  if (!r.changes) throw new HttpError(404, "Report not found");
  injuryFromIncident(id, w.name); // (an injury ticked later makes its Legal case now; a case already made isn't touched)
  return { ok: true };
}));

/** Close, void or reopen a report */
incidentsRouter.post("/:id(\\d+)/status", express.json(), handle((req) => {
  const w = who(req, true), s = String(req.body?.status); mustSee(w, Number(req.params.id));
  if (!["open", "closed", "void"].includes(s)) throw new HttpError(400, "Unknown status");
  const r = db.prepare("UPDATE incidents SET status = ?, closed_by = ?, closed_at = CASE WHEN ? = 'open' THEN NULL ELSE datetime('now') END, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
    .run(s, s === "open" ? null : w.name, s, w.name, Number(req.params.id));
  if (!r.changes) throw new HttpError(404, "Report not found");
  return { ok: true };
}));

/* ---- the report's documents ---- */
const FILE_ROOT = path.join(dataDir, "incident-files"), MAX_BYTES = 500 * 1024 * 1024; // dash-cam videos run to a few hundred MB
const TYPES: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", jfif: "image/jpeg", gif: "image/gif", webp: "image/webp", heic: "image/heic", tif: "image/tiff", tiff: "image/tiff",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", doc: "application/msword", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", xls: "application/vnd.ms-excel",
  msg: "application/vnd.ms-outlook", eml: "message/rfc822", mp4: "video/mp4", mov: "video/quicktime", m4v: "video/mp4", avi: "video/x-msvideo", nvr: "application/octet-stream", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", txt: "text/plain", zip: "application/zip" };
const INLINE = new Set(["pdf", "png", "jpg", "jpeg", "gif", "webp", "mp4", "mov", "m4v"]);
export const FILE_KINDS = ["First Call Report", "Police / crash report", "MVA report", "Photos", "Claim papers", "Disciplinary action", "Statement", "Other"];
const extOf = (n: string) => (n.includes(".") ? n.split(".").pop()!.toLowerCase() : "");

/** a document, written to disk as it arrives (videos are too big to hold in memory) */
incidentsRouter.post("/:id(\\d+)/files", (req, res) => {
  const fail = (status: number, error: string) => { if (!res.headersSent) res.status(status).json({ error }); };
  try {
    const w = who(req, true), id = Number(req.params.id);
    if (!db.prepare("SELECT 1 AS x FROM incidents WHERE id = ?").get(id)) throw new HttpError(404, "Report not found");
    mustSee(w, id);
    const name = String(req.query.name ?? "").replace(/[\\/\u0000-\u001f]/g, " ").trim().slice(0, 150);
    if (!name) throw new HttpError(400, "The file needs a name");
    // any kind of file is kept; only photos, PDFs and videos open in the browser, everything else downloads (see GET /files/:id)
    if (Number(req.headers["content-length"] || 0) > MAX_BYTES) throw new HttpError(413, "That file is over 500 MB");
    const kind = FILE_KINDS.includes(String(req.query.category)) ? String(req.query.category) : "Other";
    const dir = path.join(FILE_ROOT, String(id)), stored = crypto.randomUUID(), dest = path.join(dir, stored);
    fs.mkdirSync(dir, { recursive: true });
    const out = fs.createWriteStream(dest); let size = 0, bad = "";
    req.on("data", (c: Buffer) => { size += c.length; if (size > MAX_BYTES && !bad) { bad = "That file is over 500 MB"; req.unpipe(out); out.destroy(); } });
    req.pipe(out);
    const drop = () => fs.rm(dest, { force: true }, () => undefined);
    out.on("error", () => { drop(); fail(500, "The file could not be saved"); });
    req.on("aborted", () => { out.destroy(); drop(); });
    out.on("close", () => {
      if (bad) { drop(); return fail(413, bad); }
      if (!size) { drop(); return fail(400, "No file received"); }
      if (res.headersSent) return;
      const r = db.prepare("INSERT INTO incident_files (incident_id, name, stored, size, category, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)").run(id, name, stored, size, kind, w.name);
      res.json({ ok: true, id: Number(r.lastInsertRowid) });
    });
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.message);
    console.error(e); fail(500, "Server error");
  }
});

/** The report as a PDF: the First Call form, the follow-up, the list of documents and the photos */
incidentsRouter.get("/:id(\\d+)/pdf", (req, res) => {
  try {
    const w = who(req), id = Number(req.params.id);
    const r = db.prepare("SELECT * FROM incidents WHERE id = ?").get(id) as Record<string, any> | undefined;
    if (!r) throw new HttpError(404, "Report not found");
    mustSee(w, id);
    r.classes = JSON.parse(String(r.classes || "[]"));
    const files = (db.prepare("SELECT name, stored, size, category, uploaded_at AS at FROM incident_files WHERE incident_id = ? AND removed_at IS NULL ORDER BY id").all(id) as { name: string; stored: string; size: number; category: string | null; at: string }[])
      .map((f) => ({ ...f, path: path.join(FILE_ROOT, String(id), f.stored) }));
    const doc = incidentPdf(r, files, w.name);
    const name = `Incident report ${r.incident_date || ""} ${r.emp_name || ""}`.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim() + ".pdf";
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    doc.pipe(res); doc.end();
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
});

type FileRow = { id: number; incident_id: number; name: string; stored: string; size: number };
const fileRow = (id: unknown) => { const f = db.prepare("SELECT * FROM incident_files WHERE id = ? AND removed_at IS NULL").get(Number(id)) as FileRow | undefined; if (!f) throw new HttpError(404, "File not found"); return f; };
incidentsRouter.get("/files/:id(\\d+)", (req, res) => {
  try {
    const w = who(req), f = fileRow(req.params.id), p = path.join(FILE_ROOT, String(f.incident_id), f.stored); mustSee(w, f.incident_id);
    if (!fs.existsSync(p)) throw new HttpError(404, "The file is missing from the server's storage");
    const ext = extOf(f.name), inline = req.query.view === "1" && INLINE.has(ext);
    res.setHeader("Content-Type", TYPES[ext] ?? "application/octet-stream");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self' data:");
    res.setHeader("Content-Length", String(f.size));
    res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`);
    fs.createReadStream(p).pipe(res);
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
});
incidentsRouter.delete("/files/:id(\\d+)", handle((req) => {
  const w = who(req, true), f = fileRow(req.params.id); mustSee(w, f.incident_id);
  const from = path.join(FILE_ROOT, String(f.incident_id), f.stored), to = path.join(FILE_ROOT, "_removed");
  try { fs.mkdirSync(to, { recursive: true }); if (fs.existsSync(from)) fs.renameSync(from, path.join(to, `${f.incident_id}-${f.stored}`)); } catch { /* the row is hidden either way */ }
  db.prepare("UPDATE incident_files SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(w.name, f.id);
  return { ok: true };
}));

/** Download reports (reportExport.ts, the owner 2026-11-16): this report's PDF and its files, for a folder of its own */
export function incidentReport(id: number, by: string) {
  const r = db.prepare("SELECT * FROM incidents WHERE id = ?").get(id) as Record<string, any> | undefined; if (!r) return null;
  r.classes = JSON.parse(String(r.classes || "[]"));
  const files = (db.prepare("SELECT name, stored, size, category, uploaded_at AS at FROM incident_files WHERE incident_id = ? AND removed_at IS NULL ORDER BY id").all(id) as { name: string; stored: string; size: number; category: string | null; at: string }[])
    .map((f) => ({ ...f, path: path.join(FILE_ROOT, String(id), f.stored) }));
  return { doc: incidentPdf(r as never, files, by), pdfName: `Incident report ${r.incident_date || ""} ${r.emp_name || ""}`.trim() + ".pdf", files }; // (the name is made safe in reportExport.ts)
}
