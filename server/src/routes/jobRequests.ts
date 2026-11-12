import express, { Router, Request } from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { db, dataDir } from "../db";
import { whoIs, can, unlimited, deniedMessage, Who } from "../access";
import { addDocRoutes, DocError } from "../docFiles";
import { lineupAreas } from "./lineup";
import { logAccess } from "../accessLog";
import { HttpError } from "../shared";
import { addrKey, splitAddr, cityName } from "../addr";

/*
  Job requests (the owner, 2026-11-10: "a job request form that has a drag and drop upload function and gives the admin entering jobs the
  ability to enter it but also potentially mark the job as 'Missing Info' which would then stay as a chart at the top of the superintendent
  who requested it's page").
  - A superintendent (page "jobrequests", change) sends a request: company, job type, address and city, area, FCC, Atmos work order /
    project #, what the work is, and files (construction orders, maps, pictures...).
  - The office (full access in the company + Change on Jobs) either enters the job (a new job, or an existing job number, with the
    request's files copied into the job's Files) or marks it Missing Info with what's missing.
  - A Missing Info request stays at the top of the requester's Home and Job Requests page until they fix it and resend it; it then goes
    back to the office, marked as updated. Either side can cancel a request (kept, never erased).
  Requests belong to a company like permits do (in_co / cur_co, permitCo.ts mounts the router).
*/
export const jobRequestsRouter = Router();

db.exec(`
  CREATE TABLE IF NOT EXISTS job_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subsidiary_id INTEGER,
    kind TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '', city TEXT NOT NULL DEFAULT '', area TEXT NOT NULL DEFAULT '',
    fcc TEXT NOT NULL DEFAULT '', wo TEXT NOT NULL DEFAULT '', work TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'new',           -- new (with the office), missing (back with the requester), entered, cancelled
    missing TEXT, missing_by TEXT, missing_at TEXT, -- what the office said is missing (the last time)
    resent_at TEXT, reply TEXT,                    -- the requester fixed it and sent it back
    job_id INTEGER, job_number TEXT, entered_by TEXT, entered_at TEXT,
    cancel_why TEXT, cancelled_by TEXT, cancelled_at TEXT,
    req_by TEXT, req_by_id INTEGER, req_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_by TEXT, updated_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_job_requests_by ON job_requests(req_by_id, status);
  CREATE TABLE IF NOT EXISTS job_request_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, request_id INTEGER NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')), by TEXT, what TEXT NOT NULL, note TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_job_request_events ON job_request_events(request_id);
  CREATE TABLE IF NOT EXISTS job_request_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT, request_id INTEGER NOT NULL REFERENCES job_requests(id),
    name TEXT NOT NULL, stored TEXT NOT NULL, size INTEGER NOT NULL, uploaded_by TEXT, uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
    removed_at TEXT, removed_by TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_job_request_files ON job_request_files(request_id);
`);

/* one time: everyone who can send permit requests (positions and single logins with Change on Permit Requests) can send job requests, logged */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'jobrequests_access_2026'").get()) {
  const give = (table: "access_positions" | "users", r: { id: number; name: string; access: string | null }) => {
    try {
      const a = JSON.parse(r.access || "{}"); if (a?.pages?.requests !== "edit" || a.pages.jobrequests === "edit") return;
      a.pages.jobrequests = "edit"; db.prepare(`UPDATE ${table} SET access = ? WHERE id = ?`).run(JSON.stringify(a), r.id);
      logAccess({ id: null, name: "Dashboard update" } as never, table === "users" ? r.id : null, table === "users" ? "Access" : `Position ${r.name}`, "Job Requests: added (change), like Permit Requests — send in new jobs for the office to enter");
    } catch (e) { console.error("jobrequests access", e); }
  };
  for (const r of db.prepare("SELECT id, name, access FROM access_positions").all() as { id: number; name: string; access: string }[]) give("access_positions", r);
  for (const r of db.prepare("SELECT id, name, access FROM users WHERE access IS NOT NULL").all() as { id: number; name: string; access: string | null }[]) give("users", r);
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('jobrequests_access_2026', datetime('now'))").run();
}

/* Missing Info is its own mark (the owner, 2026-11-10: "the jobs that are waiting on info will still get job numbers but they should not leave
   their chart until the info is received"): needs_info = 1 while the office waits on the requester, whether the job is entered yet or not.
   The requester's Fix and send clears it; on an entered job, info_back = 1 tells the office the info came in (until they tap Got it).
   Requests marked the old way (status 'missing') become new + needs_info. Each request file copied to the job keeps job_file_id. */
for (const [c, d] of [["needs_info", "INTEGER NOT NULL DEFAULT 0"], ["info_back", "INTEGER NOT NULL DEFAULT 0"]] as const) { try { db.exec(`ALTER TABLE job_requests ADD COLUMN ${c} ${d}`); } catch { /* there */ } }
try { db.exec("ALTER TABLE job_request_files ADD COLUMN job_file_id INTEGER"); } catch { /* there */ }
try { db.exec("ALTER TABLE job_requests ADD COLUMN permit_id INTEGER"); } catch { /* there */ } // sent to Permits: the permit it became (or was noted on)
db.exec("UPDATE job_requests SET status = 'new', needs_info = 1 WHERE status = 'missing'");
db.exec("UPDATE job_request_files SET job_file_id = 0 WHERE job_file_id IS NULL AND request_id IN (SELECT id FROM job_requests WHERE status = 'entered')"); // copied before job_file_id was kept

const handle = (fn: (req: Request) => unknown) => async (req: Request, res: any) => {
  try { res.json(await fn(req)); } catch (e) {
    const err = e as { status?: number; message?: string };
    if (typeof err?.status === "number") return res.status(err.status).json({ error: err.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const who = (req: Request, edit = false): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "jobrequests", edit ? "edit" : "view")) throw new HttpError(403, deniedMessage("jobrequests", edit ? "edit" : "view"));
  return w;
};
/** the office: sees every request in the company, enters the jobs and sends them to Permits. Full access in this company with Change on
    Jobs, or the "Enter job requests" tag (the owner, 2026-11-12: "I need the payroll admin position to be able to see and add all job
    requests to job files and potentially send those to permits as well"). */
const office = (w: Who) => (unlimited(w) && can(w, "jobs", "edit")) || can(w, "jobenter");
const str = (v: unknown, n = 200) => (v == null ? "" : String(v)).replace(/\s+/g, " ").trim().slice(0, n);
const text = (v: unknown, n = 3000) => (v == null ? "" : String(v)).replace(/\r/g, "").trim().slice(0, n);
export const JOB_REQUEST_KINDS = ["Per Foot", "Bid", "Hourly", "Man Hour", "Vac", "Call Out", "Copper Service", "Welder Only", "Restoration"];

type Row = { id: number; subsidiary_id: number | null; status: string; needs_info: number; info_back: number; req_by_id: number | null; req_by: string | null; job_id: number | null; permit_id: number | null; address: string; city: string; kind: string };
const COLS = `r.id, r.subsidiary_id, s.name AS company, r.kind, r.address, r.city, r.area, r.fcc, r.wo, r.work, r.status, r.needs_info, r.info_back, r.missing, r.missing_by, r.missing_at,
  r.resent_at, r.reply, r.job_id, r.job_number, r.permit_id, r.entered_by, r.entered_at, r.cancel_why, r.cancelled_by, r.cancelled_at, r.req_by, r.req_by_id, r.req_at, r.updated_by, r.updated_at,
  (SELECT COUNT(*) FROM job_request_files f WHERE f.request_id = r.id AND f.removed_at IS NULL) AS nfiles`;
const FROM = "FROM job_requests r LEFT JOIN subsidiaries s ON s.id = r.subsidiary_id";
const getRow = (id: number) => db.prepare(`SELECT ${COLS} ${FROM} WHERE r.id = ? AND in_co(r.subsidiary_id)`).get(id) as unknown as (Row & Record<string, unknown>) | undefined;
/** a request this login may see: the office every one in the company, anyone else their own */
function mine(w: Who, id: number) {
  const r = getRow(id); if (!r) throw new HttpError(404, "That job request isn't here (another company?)");
  if (!office(w) && r.req_by_id !== w.id) throw new HttpError(403, "That's someone else's job request");
  return r;
}
const event = (id: number, by: string, what: string, note?: string | null) =>
  db.prepare("INSERT INTO job_request_events (request_id, by, what, note) VALUES (?, ?, ?, ?)").run(id, by, what, note || null);
const touch = (id: number, by: string) => db.prepare("UPDATE job_requests SET updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(by, id);
/** the requester can still change it: not entered yet, or the office is waiting on info */
const open = (r: { status: string; needs_info: number }) => r.status === "new" || (r.status === "entered" && !!r.needs_info);

/** the fields of a request, cleaned (company: a name; a login held to a company always gets its own) */
function fields(w: Who, b: Record<string, unknown>) {
  const o = { kind: str(b.kind, 40), address: str(b.address, 200), city: str(b.city, 80), area: str(b.area, 20).toUpperCase(), fcc: str(b.fcc, 80), wo: str(b.wo, 80), work: b.work === undefined ? "" : text(b.work) };
  if (!JOB_REQUEST_KINDS.includes(o.kind)) throw new HttpError(400, "Pick the job type");
  if (!o.address) throw new HttpError(400, "Enter the address");
  // no "What's the work?" box (the owner, 2026-11-10: "i do not need this box"); older requests keep theirs
  let sid: number | null = null;
  if (!unlimited(w)) sid = w.company ?? w.subsidiaryId ?? null;
  else if (str(b.company)) { const s = db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(str(b.company)) as { id: number } | undefined; if (!s) throw new HttpError(400, "Unknown company"); sid = s.id; }
  else sid = (db.prepare("SELECT cur_co() AS c").get() as { c: number | null }).c;
  return { ...o, sid };
}

/** The page: the office sees every request in the company (open ones, and the last 120 days of the rest); anyone else their own */
jobRequestsRouter.get("/", handle((req) => {
  const w = who(req), off = office(w), since = new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 19).replace("T", " ");
  const rows = off
    ? db.prepare(`SELECT ${COLS} ${FROM} WHERE in_co(r.subsidiary_id) AND (r.status = 'new' OR r.needs_info = 1 OR r.info_back = 1 OR r.req_at >= ?) ORDER BY r.id DESC`).all(since)
    : db.prepare(`SELECT ${COLS} ${FROM} WHERE in_co(r.subsidiary_id) AND r.req_by_id = ? ORDER BY r.id DESC LIMIT 300`).all(w.id);
  const areas = off
    ? (db.prepare("SELECT DISTINCT area FROM permits WHERE area <> '' UNION SELECT DISTINCT area FROM job_requests WHERE area <> '' ORDER BY 1").all() as { area: string }[]).map((r) => r.area)
    : [...lineupAreas(w)].sort();
  const fcc = (db.prepare("SELECT DISTINCT fcc FROM permits WHERE fcc <> '' AND req_date >= ? UNION SELECT DISTINCT fcc FROM job_requests WHERE fcc <> '' ORDER BY 1").all(new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10)) as { fcc: string }[]).map((r) => r.fcc);
  return { rows, office: off, edit: can(w, "jobrequests", "edit"), limited: !unlimited(w), areas, fcc, kinds: JOB_REQUEST_KINDS, me: w.id };
}));

/** For Home: the Job Requests chart of the person who sent them (waiting on info until they send it, with the office, and the jobs
    entered in the last 14 days with their numbers), and for the office how many are waiting to be entered or have info back */
const RECENT_DAYS = 14;
jobRequestsRouter.get("/home", handle((req) => {
  const w = whoIs(req.user!.id); if (!w || !can(w, "jobrequests")) return { mine: [], waiting: 0, updated: 0, infoBack: 0 };
  const mineRows = db.prepare(`SELECT ${COLS} ${FROM} WHERE in_co(r.subsidiary_id) AND r.req_by_id = ? AND r.status <> 'cancelled'
    AND (r.needs_info = 1 OR r.status = 'new' OR r.entered_at >= datetime('now', '-${RECENT_DAYS} day')) ORDER BY r.needs_info DESC, r.status = 'entered', r.id DESC`).all(w.id);
  if (!office(w)) return { mine: mineRows, days: RECENT_DAYS, waiting: 0, updated: 0, infoBack: 0 };
  const n = db.prepare(`SELECT SUM(status = 'new' AND needs_info = 0) AS n, SUM(status = 'new' AND needs_info = 0 AND resent_at IS NOT NULL) AS u, SUM(info_back = 1) AS b
    FROM job_requests WHERE in_co(subsidiary_id) AND status <> 'cancelled'`).get() as { n: number | null; u: number | null; b: number | null };
  return { mine: mineRows, days: RECENT_DAYS, waiting: n.n ?? 0, updated: n.u ?? 0, infoBack: n.b ?? 0 };
}));

/** One request: its details, files and history */
jobRequestsRouter.get("/:id(\\d+)", handle((req) => {
  const w = who(req), r = mine(w, Number(req.params.id)), off = office(w);
  const files = db.prepare("SELECT id, name, size, uploaded_by, uploaded_at, job_file_id FROM job_request_files WHERE request_id = ? AND removed_at IS NULL ORDER BY id").all(r.id);
  const events = db.prepare("SELECT at, by, what, note FROM job_request_events WHERE request_id = ? ORDER BY id").all(r.id);
  const ed = can(w, "jobrequests", "edit") && open(r) && (off || r.req_by_id === w.id);
  return { ...r, files, events, office: off, canEdit: ed, canFiles: ed, mineReq: r.req_by_id === w.id };
}));

/** Send a new request (its files are uploaded right after, to /:id/files) */
jobRequestsRouter.post("/", express.json(), handle((req) => {
  const w = who(req, true), f = fields(w, req.body ?? {});
  const id = Number(db.prepare("INSERT INTO job_requests (subsidiary_id, kind, address, city, area, fcc, wo, work, req_by, req_by_id, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))")
    .run(f.sid, f.kind, f.address, f.city, f.area, f.fcc, f.wo, f.work, w.name, w.id, w.name).lastInsertRowid);
  event(id, w.name, "Sent");
  return { ok: true, id };
}));

/** Change a request's details (the requester or the office: before it's entered, or while the office waits on info) */
jobRequestsRouter.put("/:id(\\d+)", express.json(), handle((req) => {
  const w = who(req, true), r = mine(w, Number(req.params.id));
  if (!open(r)) throw new HttpError(400, r.status === "entered" ? "This job was already entered; change it on the job" : "This request was cancelled");
  const f = fields(w, req.body ?? {}), keepCo = unlimited(w) && !str(req.body?.company);
  db.prepare("UPDATE job_requests SET subsidiary_id = COALESCE(?, subsidiary_id), kind = ?, address = ?, city = ?, area = ?, fcc = ?, wo = ?, work = ? WHERE id = ?").run(keepCo || r.status === "entered" ? null : f.sid, f.kind, f.address, f.city, f.area, f.fcc, f.wo, f.work, r.id);
  touch(r.id, w.name); event(r.id, w.name, "Details changed");
  return { ok: true };
}));

/** The office: Missing Info, with what's missing (before or after the job is entered). It stays on the requester's Home chart until they
    send the info. { clear: true }: not needed after all. */
jobRequestsRouter.post("/:id(\\d+)/missing", express.json(), handle((req) => {
  const w = who(req, true), r = mine(w, Number(req.params.id));
  if (!office(w)) throw new HttpError(403, "Only the office marks a request Missing Info");
  if (r.status === "cancelled") throw new HttpError(400, "This request was cancelled");
  if (req.body?.clear === true) {
    if (!r.needs_info) throw new HttpError(400, "It isn't waiting on info");
    db.prepare("UPDATE job_requests SET needs_info = 0 WHERE id = ?").run(r.id);
    touch(r.id, w.name); event(r.id, w.name, "Missing Info taken off (not needed)");
    return { ok: true };
  }
  const note = text(req.body?.note, 1500); if (!note) throw new HttpError(400, "Say what's missing, so they know what to add");
  db.prepare("UPDATE job_requests SET needs_info = 1, info_back = 0, missing = ?, missing_by = ?, missing_at = datetime('now') WHERE id = ?").run(note, w.name, r.id);
  touch(r.id, w.name); event(r.id, w.name, "Missing Info", note);
  return { ok: true };
}));

/** The requester: here's the info. A job not entered yet goes back to the office's list; an entered one is marked "info received". */
jobRequestsRouter.post("/:id(\\d+)/resend", express.json(), handle((req) => {
  const w = who(req, true), r = mine(w, Number(req.params.id));
  if (!r.needs_info) throw new HttpError(400, "This request isn't waiting on missing info");
  if (r.req_by_id !== w.id && !office(w)) throw new HttpError(403, "Only the person who sent it can resend it");
  const reply = text(req.body?.reply, 1500);
  db.prepare("UPDATE job_requests SET needs_info = 0, info_back = ?, resent_at = datetime('now'), reply = ? WHERE id = ?").run(r.status === "entered" ? 1 : 0, reply || null, r.id);
  touch(r.id, w.name); event(r.id, w.name, "Info sent", reply);
  return { ok: true };
}));

/** The office: seen the info that came back on an entered job */
jobRequestsRouter.post("/:id(\\d+)/seen", express.json(), handle((req) => {
  const w = who(req, true), r = mine(w, Number(req.params.id));
  if (!office(w)) throw new HttpError(403, "Only the office");
  db.prepare("UPDATE job_requests SET info_back = 0 WHERE id = ?").run(r.id);
  touch(r.id, w.name); event(r.id, w.name, "Info looked at");
  return { ok: true };
}));

/** Cancel a request (the requester or the office) before the job is entered; it's kept */
jobRequestsRouter.post("/:id(\\d+)/cancel", express.json(), handle((req) => {
  const w = who(req, true), r = mine(w, Number(req.params.id));
  if (r.status !== "new") throw new HttpError(400, r.status === "entered" ? "The job was already entered" : "This request isn't open");
  const why = text(req.body?.why, 500);
  db.prepare("UPDATE job_requests SET status = 'cancelled', needs_info = 0, cancel_why = ?, cancelled_by = ?, cancelled_at = datetime('now') WHERE id = ?").run(why || null, w.name, r.id);
  touch(r.id, w.name); event(r.id, w.name, "Cancelled", why);
  return { ok: true };
}));

/* the Files category a request's file goes in on the job */
const categoryOf = (name: string) => /construction\s*order|\bC\.?O\.?\b/i.test(name) ? "Construction order" : /as[\s-]?built/i.test(name) ? "As-built"
  : /permit/i.test(name) ? "Permit" : /\.(jpe?g|png|gif|webp|heic)$/i.test(name) ? "Photo" : "Other";
/** copy the request's files that aren't on its job yet into the job's Files; returns how many (made: the copies, to undo) */
function copyFiles(r: { id: number; req_by: string | null }, jobId: number, by: string, made: string[] = []) {
  const files = db.prepare("SELECT id, name, stored, size FROM job_request_files WHERE request_id = ? AND removed_at IS NULL AND job_file_id IS NULL ORDER BY id").all(r.id) as { id: number; name: string; stored: string; size: number }[];
  const to = path.join(dataDir, "job-files", String(jobId)); let n = 0;
  for (const f of files) {
    const src = path.join(dataDir, "job-request-files", String(r.id), f.stored); if (!fs.existsSync(src)) continue;
    fs.mkdirSync(to, { recursive: true });
    const stored = crypto.randomUUID(); fs.copyFileSync(src, path.join(to, stored)); made.push(path.join(to, stored));
    const jf = Number(db.prepare("INSERT INTO job_files (job_id, name, stored, category, description, size, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(jobId, f.name, stored, categoryOf(f.name), `From job request #${r.id}, sent by ${r.req_by || "?"}`, f.size, `${by} (job request #${r.id})`).lastInsertRowid);
    db.prepare("UPDATE job_request_files SET job_file_id = ? WHERE id = ?").run(jf, f.id);
    n++;
  }
  return n;
}

/** The office: enter the job. A new job number makes the job (in the request's company); an existing one (link: true) is used as it is.
    The request's files are copied into the job's Files. missing: what's still missing (the job gets its number, the request stays on the
    requester's chart until they send it). */
jobRequestsRouter.post("/:id(\\d+)/enter", express.json(), handle((req) => {
  const w = who(req, true), r = mine(w, Number(req.params.id)), b = req.body ?? {};
  if (!office(w)) throw new HttpError(403, "Only the office enters jobs");
  if (r.status !== "new") throw new HttpError(400, r.status === "entered" ? "The job was already entered" : "This request isn't open");
  const num = str(b.job_number, 40).toUpperCase(); if (!num) throw new HttpError(400, "Enter the job number");
  const missing = text(b.missing, 1500);
  let job = db.prepare("SELECT id, subsidiary_id FROM jobs WHERE job_number = ? COLLATE NOCASE").get(num) as { id: number; subsidiary_id: number | null } | undefined;
  if (job && b.link !== true) throw new HttpError(409, `Job ${num} already exists. Tick "Use the existing job" to put this request on it.`);
  if (!job && r.subsidiary_id == null) throw new HttpError(400, "The request has no company; set it first");
  db.exec("BEGIN IMMEDIATE");
  let copied = 0;
  const made: string[] = [];
  try {
    if (!job) {
      const id = Number(db.prepare("INSERT INTO jobs (job_number, description, active, subsidiary_id, contract, contact, afe, status, opened) VALUES (?, ?, 1, ?, ?, ?, ?, 'open', ?)")
        .run(num, str(b.desc, 300) || `${r.address}${r.city ? ` - ${r.city}` : ""}`, r.subsidiary_id, str(b.contract, 80) || null, str(b.contact, 80) || null, str(b.afe, 80) || null, new Date().toISOString().slice(0, 10)).lastInsertRowid);
      job = { id, subsidiary_id: r.subsidiary_id };
    }
    copied = copyFiles(r, job.id, w.name, made);
    db.prepare("UPDATE job_requests SET status = 'entered', job_id = ?, job_number = ?, entered_by = ?, entered_at = datetime('now') WHERE id = ?").run(job.id, num, w.name, r.id);
    // already sent to Permits: its permit gets the job number now (if it has none)
    if (r.permit_id) db.prepare("UPDATE permits SET job_no = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ? AND COALESCE(job_no, '') = ''").run(num, w.name, r.permit_id);
    if (missing) db.prepare("UPDATE job_requests SET needs_info = 1, info_back = 0, missing = ?, missing_by = ?, missing_at = datetime('now') WHERE id = ?").run(missing, w.name, r.id);
    touch(r.id, w.name); event(r.id, w.name, b.link === true ? `Put on existing job ${num}` : `Entered as job ${num}`, copied ? `${copied} file${copied === 1 ? "" : "s"} copied to the job's Files` : null);
    if (missing) event(r.id, w.name, "Missing Info", missing);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK"); for (const p of made) fs.rmSync(p, { force: true });
    if (String((e as Error).message).includes("UNIQUE")) throw new HttpError(409, `Job ${num} already exists`);
    throw e;
  }
  return { ok: true, job_number: num, files: copied };
}));

/** The office: send the request to Permits. It becomes a permit request on the Permits page (new, for the permits team to look at), in
    the request's company, with its address, area, FCC, job number and files; the superintendent who sent the job request follows it on
    their Permit Requests page like one they sent. An address that already has an open permit isn't added twice: it's noted on that one. */
jobRequestsRouter.post("/:id(\\d+)/permit", express.json(), handle((req) => {
  const w = who(req, true), r = mine(w, Number(req.params.id)), b = req.body ?? {};
  if (!office(w)) throw new HttpError(403, "Only the office sends a job request to Permits");
  if (r.status === "cancelled") throw new HttpError(400, "This request was cancelled");
  const f = db.prepare("SELECT * FROM job_requests WHERE id = ?").get(r.id) as Record<string, any>;
  if (f.permit_id) throw new HttpError(409, `It was already sent to Permits (permit #${f.permit_id})`);
  const sp = splitAddr(String(f.address || "")), street = sp.street, city = f.city ? cityName(String(f.city)) : sp.city, key = addrKey(street);
  if (!street) throw new HttpError(400, "The request has no address");
  const need = /^\d{4}-\d{2}-\d{2}$/.test(String(b.need_by ?? "")) ? String(b.need_by) : "", rush = b.rush === true ? 1 : 0;
  const note = [`From job request #${r.id}${f.kind ? ` (${f.kind})` : ""}${f.wo ? `, Atmos ${f.wo}` : ""}`, text(b.notes, 500)].filter(Boolean).join("; ");
  const asker = f.req_by_id ? db.prepare("SELECT name, external_id AS ext FROM users WHERE id = ?").get(f.req_by_id) as { name: string; ext: string | null } | undefined : undefined;
  const reqName = asker?.name ?? f.req_by ?? w.name, now = new Date().toISOString(), today = now.slice(0, 10);
  const made: string[] = []; let pid = 0, again = false, n = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    const old = key && /\d/.test(key) ? db.prepare("SELECT id, notes, rush FROM permits WHERE in_co(subsidiary_id) AND key = ? AND status = 'open' ORDER BY id DESC LIMIT 1").get(key) as { id: number; notes: string | null } | undefined : undefined;
    if (old) {
      pid = old.id; again = true;
      db.prepare(`UPDATE permits SET notes = ?, rush = MAX(rush, ?), need_by = CASE WHEN need_by = '' THEN ? ELSE need_by END, job_no = CASE WHEN COALESCE(job_no, '') = '' THEN ? ELSE job_no END,
        reviewed = 0, updated_by = ?, updated_at = datetime('now'), req_by = COALESCE(req_by, ?), req_by_id = COALESCE(req_by_id, ?), req_emp = COALESCE(req_emp, ?), req_at = COALESCE(req_at, ?) WHERE id = ?`)
        .run([old.notes, `Sent again from job request #${r.id} by ${w.name} ${today}${text(b.notes, 500) ? ": " + text(b.notes, 500) : ""}`].filter(Boolean).join("; ").slice(0, 2000), rush, need, f.job_number || "", w.name, reqName, f.req_by_id ?? null, asker?.ext ?? null, now, pid);
    } else {
      pid = Number(db.prepare(`INSERT INTO permits (key, area, list, kind, address, city, fcc, job_no, leak_no, req_date, need_by, rush, contact, notes, status, sources, entered_by, updated_by,
        req_by, req_by_id, req_emp, req_at, reviewed, subsidiary_id) VALUES (?, ?, '', ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, 'open', 'Job request', ?, ?, ?, ?, ?, ?, 0, COALESCE(?, cur_co()))`)
        .run(key, String(f.area || "").toUpperCase(), f.kind === "Copper Service" ? "Copper Service" : "", street, city, f.fcc || "", f.job_number || "", today, need, rush, reqName, note, w.name, w.name, reqName, f.req_by_id ?? null, asker?.ext ?? null, now, f.subsidiary_id ?? null).lastInsertRowid);
    }
    // the request's files go with it (copies: the request and the job keep theirs)
    const files = db.prepare("SELECT name, stored, size FROM job_request_files WHERE request_id = ? AND removed_at IS NULL ORDER BY id").all(r.id) as { name: string; stored: string; size: number }[];
    const to = path.join(dataDir, "permit-files", String(pid));
    for (const x of files) {
      const src = path.join(dataDir, "job-request-files", String(r.id), x.stored); if (!fs.existsSync(src)) continue;
      fs.mkdirSync(to, { recursive: true }); const stored = crypto.randomUUID(); fs.copyFileSync(src, path.join(to, stored)); made.push(path.join(to, stored));
      db.prepare("INSERT INTO permit_files (permit_id, name, stored, size, uploaded_by) VALUES (?, ?, ?, ?, ?)").run(pid, x.name, stored, x.size, `${w.name} (job request #${r.id})`); n++;
    }
    db.prepare("UPDATE job_requests SET permit_id = ? WHERE id = ?").run(pid, r.id);
    touch(r.id, w.name);
    event(r.id, w.name, "Sent to Permits", `${again ? `Already an open permit at this address (#${pid}): noted on it` : `Permit request #${pid}`}${n ? ` · ${n} file${n === 1 ? "" : "s"} sent with it` : ""}${need ? ` · needed by ${need}` : ""}${rush ? " · expedite" : ""}`);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); for (const p of made) fs.rmSync(p, { force: true }); throw e; }
  return { ok: true, permit_id: pid, again, files: n };
}));

/* files: the requester and the office, while the request can still change (adding), and anyone who can see it (opening). A file added
   after the job was entered goes into the job's Files too. */
addDocRoutes(jobRequestsRouter, {
  table: "job_request_files", fk: "request_id", parent: "job_requests", folder: "job-request-files",
  who: (req, edit, parentId, act) => {
    const w = who(req, !!edit), r = mine(w, Number(parentId));
    if (act && !open(r)) throw new DocError(400, r.status === "entered" ? "The job was entered: add files on the job's Files" : "This request was cancelled");
    if (act === "remove" && r.status === "entered") throw new DocError(400, "It's in the job's Files now: remove it there");
    return { name: w.name };
  },
  after: (id, by) => {
    touch(id, by);
    const r = db.prepare("SELECT id, req_by, status, job_id FROM job_requests WHERE id = ?").get(id) as { id: number; req_by: string | null; status: string; job_id: number | null } | undefined;
    if (r?.status === "entered" && r.job_id) { try { const n = copyFiles(r, r.job_id, by); if (n) event(id, by, `${n} file${n === 1 ? "" : "s"} added to the job's Files`); } catch (e) { console.error("job request file to job", e); } }
  },
});
