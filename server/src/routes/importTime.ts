import express, { Router, Request } from "express";
import crypto from "crypto";
import * as XLSX from "xlsx";
import { db, POLY_AREAS, jobArea } from "../db";
import { whoIs, can, unlimited, deniedMessage, PAGE_LABEL, Level, splitAreas, seesMoney, moneyText } from "../access";
import { hashPassword } from "../auth";
import { uniqueUsername } from "../usernames";
import { fuzzy } from "../fuzzy";
import { HttpError, centralToday } from "../shared";

/*
  Admin-only import of a time export (Excel or CSV). Expected columns, any order, names not case sensitive:
    TDate, _fkEmpListID, EmpName, _fkJobsID, _fkEmpRank (optional), TStart, TEnd, TTotalHours, and optionally WeekOf, Notes, zzCreatedby
  A row with a job and notes but no employee is the notes for that job: they are stored and shown on the time entered on that job the same day (or else the same week).
  Step 1 (?dry=1) reads the file and reports what would happen without changing anything.
  Step 2 (no dry flag) adds the entries. Anything already in the app (same person, job, date and times) is skipped,
  so the same file can be imported twice safely. Imported rows are history: read-only in the app.
  The newest upload wins: time already in the app for the same person and day whose hours overlap a row in the file (and isn't that
  same entry, as it was imported, even if it was fixed since) is replaced by the file's. A copy of each is kept, and reverting the import
  puts them back.
*/
export const importTimeRouter = Router();

const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
function needAdmin(req: Request, page: string, level: Level = "view") {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, page, level)) throw new HttpError(403, deniedMessage(page, level));
  if (!unlimited(w)) throw new HttpError(403, `${PAGE_LABEL[page]} needs a login that sees every company`);
  return w;
}
/* Upload time files (the owner, 2026-11-19: Hannah Perkins couldn't load the FileMaker time files: the Import page opens only for full access;
   "add an upload time files tick"): a login ticked on Logins > Given just to them (gifts.ts, meta time_upload_users) checks, loads and reverts
   time files on Import, whatever its own access (company, areas). Jobs and team member loads stay Change on Import + every company. */
export const timeUploaders = (): number[] => {
  try { const v = JSON.parse((db.prepare("SELECT value FROM meta WHERE key = 'time_upload_users'").get() as { value: string } | undefined)?.value || "[]"); return Array.isArray(v) ? v.map(Number) : []; } catch { return []; }
};
export const canTimeUpload = (uid: number) => timeUploaders().includes(uid);
function needTimeUp(req: Request) {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  return canTimeUpload(w.id) ? w : needAdmin(req, "import", "edit");
}

/* Import log (the owner, 2026-11-19: "put a log of imports on the import page ... in the same way the failed sign on panel looks"): every load
   (time, jobs, team members), every check or load that failed (the file couldn't be read, wrong columns...), and every undo, with who and when.
   Checking a file that works changes nothing and isn't logged. Loads from before the log come from time_imports / team_imports. */
db.exec(`CREATE TABLE IF NOT EXISTS import_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL DEFAULT (datetime('now')),
  kind TEXT NOT NULL,                 -- time, jobs, team
  act TEXT NOT NULL DEFAULT 'load',   -- load, check (a failed check), undo
  ok INTEGER NOT NULL DEFAULT 1, by_id INTEGER, by_name TEXT, file TEXT, what TEXT NOT NULL DEFAULT '',
  ref TEXT                            -- time:<time_imports.id> / team:<team_imports.id> for a load that can be undone
)`);
type Kind = "time" | "jobs" | "team";
const fileOf = (req: Request) => { try { return decodeURIComponent(String(req.headers["x-file-name"] || "")).slice(0, 200); } catch { return ""; } };
const num = (v: unknown) => (Array.isArray(v) ? v.length : Number(v) || 0);
const plural = (n: number, one: string, many = one + "s") => `${n.toLocaleString()} ${n === 1 ? one : many}`;
/** what a load did, in words (also for the loads from before the log, from their saved summary) */
function didText(kind: Kind, s: Record<string, unknown>) {
  const emps = num(s.newEmployees ?? s.newEmployeesCreated), jobs = num(s.newJobs ?? s.newJobsCreated);
  const parts = kind === "time"
    ? [num(s.added) && plural(num(s.added), "time entry", "time entries") + " added", num(s.replaced) && `${num(s.replaced).toLocaleString()} replaced`, num(s.moved) && `${num(s.moved)} moved from a namesake`,
       num(s.notesAdded) && plural(num(s.notesAdded), "job note") + " added", emps && plural(emps, "new employee"), jobs && plural(jobs, "new job")]
    : kind === "jobs" ? [num(s.added) && plural(num(s.added), "job") + " added", num(s.updated) && plural(num(s.updated), "job") + " updated", num(s.datesFilled) && plural(num(s.datesFilled), "Created date") + " filled in"]
    : [num(s.updated) && plural(num(s.updated), "person", "people") + " updated", num(s.added) && plural(num(s.added), "person", "people") + " added", num(s.turnedOff) && plural(num(s.turnedOff), "person", "people") + " turned off"];
  return parts.filter(Boolean).join(", ") || "Nothing new (everything in the file was already in the app)";
}
const lastRef = (kind: Kind) => kind === "jobs" ? 0 : Number((db.prepare(`SELECT MAX(id) AS m FROM ${kind === "time" ? "time_imports" : "team_imports"}`).get() as { m: number | null }).m ?? 0);
export function logImport(req: Request, kind: Kind, act: "load" | "check" | "undo", ok: boolean, what: string, ref: string | null = null) {
  try { db.prepare("INSERT INTO import_log (kind, act, ok, by_id, by_name, file, what, ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(kind, act, ok ? 1 : 0, req.user!.id, req.user!.name ?? "", act === "undo" ? "" : fileOf(req), what.slice(0, 500), ref); }
  catch (e) { console.error("import log", e); }
}
/** a loader with its log line: a load that worked, or a check/load that failed (not a refusal: that login can't import at all) */
function logged(kind: Kind, fn: (req: Request) => any) {
  return (req: Request) => {
    const dry = req.query.dry === "1", before = lastRef(kind);
    let out: any;
    try { out = fn(req); } catch (e) {
      const st = e instanceof HttpError ? e.status : 500;
      if (st !== 401 && st !== 403) logImport(req, kind, dry ? "check" : "load", false, e instanceof HttpError ? e.message : "Server error");
      throw e;
    }
    if (!dry) { const after = lastRef(kind); logImport(req, kind, "load", true, didText(kind, out ?? {}), after > before ? `${kind}:${after}` : null); }
    return out;
  };
}

const pad = (n: number) => String(n).padStart(2, "0");
const text = (v: unknown) => (v == null ? "" : String(v).trim());
const hm = (m: number) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;

function parseDate(v: unknown): string | null {
  let y: number, m: number, d: number;
  if (typeof v === "number" && v > 20000 && v < 80000) { const dt = new Date(Math.round((v - 25569) * 86400000)); y = dt.getUTCFullYear(); m = dt.getUTCMonth() + 1; d = dt.getUTCDate(); }
  else if (v instanceof Date && !isNaN(+v)) { y = v.getFullYear(); m = v.getMonth() + 1; d = v.getDate(); }
  else {
    const s = text(v); let r: RegExpMatchArray | null;
    if ((r = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) { y = +r[1]; m = +r[2]; d = +r[3]; }
    else if ((r = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/))) { m = +r[1]; d = +r[2]; y = +r[3] < 100 ? 2000 + +r[3] : +r[3]; }
    else return null;
  }
  if (y < 2000 || y > new Date().getFullYear() + 1 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

function parseTime(v: unknown): number | null {
  if (typeof v === "number") { if (v >= 0 && v <= 1.0001) return Math.round(v * 1440); if (v > 1 && v < 80000) return Math.round((v % 1) * 1440); return null; }
  if (v instanceof Date && !isNaN(+v)) return v.getHours() * 60 + v.getMinutes();
  const s = text(v).toLowerCase(); if (!s) return null;
  const r = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap])?m?$/); if (!r) return null;
  let h = +r[1]; const mi = +r[2];
  if (r[3]) { if (h < 1 || h > 12) return null; if (h === 12) h = 0; if (r[3] === "p") h += 12; }
  return h > 24 || mi > 59 ? null : h * 60 + mi;
}

const PREFIX_COMPANY: Record<string, string> = { "03": "Electrical & Instrumentation", "04": "Crane", "05": "US HydroX" };
const companyOf = (jobNumber: string) => {
  const pfx = jobNumber.split("-")[0];
  return PREFIX_COMPANY[pfx] ?? (pfx === "01" ? (POLY_AREAS.has(jobArea(jobNumber)) ? "Poly Distribution" : "Pipeline") : "");
};

/** Everyone in the app (every company), for picking who an unmatched employee in a time file is. */
importTimeRouter.get("/people", handle((req) => {
  needTimeUp(req);
  return (db.prepare(`SELECT u.id, u.name, COALESCE(u.external_id, '') AS ext, COALESCE(s.name, '') AS comp, CASE WHEN u.active = 1 AND u.dismissed_at IS NULL THEN 0 ELSE 1 END AS term,
      (SELECT MAX(date) FROM time_entries te WHERE te.user_id = u.id) AS last
    FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id WHERE u.merged_into IS NULL ORDER BY u.name`).all() as unknown as { id: number; name: string; ext: string; comp: string; term: number; last: string | null }[]);
}));

importTimeRouter.post("/time", express.raw({ type: () => true, limit: "40mb" }), handle(logged("time", (req) => {
  needTimeUp(req);
  const dry = req.query.dry === "1", addJobs = req.query.addJobs === "1", addEmps = req.query.addEmployees === "1";
  const buf = req.body as Buffer;
  if (!Buffer.isBuffer(buf) || !buf.length) throw new HttpError(400, "No file received");
  let rows: Record<string, unknown>[];
  try {
    const wb = XLSX.read(buf, { type: "buffer" });
    rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]], { defval: null, raw: true });
  } catch { throw new HttpError(400, "That file could not be read. Use .xlsx or .csv."); }
  if (!rows.length) throw new HttpError(400, "The file has no rows");
  const col = (r: Record<string, unknown>, name: string) => { const k = Object.keys(r).find((x) => x.trim().toLowerCase() === name); return k ? r[k] : undefined; };
  const need = ["tdate", "_fkjobsid", "tstart", "tend"];
  const first = rows[0];
  const missingCols = need.filter((c) => col(first, c) === undefined && !Object.keys(first).some((k) => k.trim().toLowerCase() === c));
  if (missingCols.length || (col(first, "_fkemplistid") === undefined && col(first, "empname") === undefined))
    throw new HttpError(400, "This doesn't look like a time export. It needs the columns TDate, _fkEmpListID (or EmpName), _fkJobsID, TStart and TEnd (and TTotalHours).");

  // lookups
  const users = db.prepare("SELECT id, name, external_id, subsidiary_id, merged_into AS m FROM users").all() as unknown as { id: number; name: string; external_id: string | null; subsidiary_id: number | null; m: number | null }[];
  const byExt = new Map<string, number>(), byName = new Map<string, number[]>();
  // a record merged into another still answers to its name and number, but the time goes to the record it was merged into
  const via = new Map(users.map((u) => [u.id, u.m])), fin = (id: number) => { let x = id; for (let n = 0; n < 10 && via.get(x); n++) x = via.get(x)!; return x; };
  for (const u of users) { const id = fin(u.id); if (u.external_id && (!byExt.has(u.external_id) || !u.m)) byExt.set(u.external_id, id); const k = u.name.trim().toLowerCase(), l = byName.get(k) ?? byName.set(k, []).get(k)!; if (!l.includes(id)) l.push(id); }
  // each person's own employee number (merged-away records left out)
  const extById = new Map<number, string>(); for (const u of users) if (!u.m && u.external_id) extById.set(u.id, u.external_id);
  const jobsDb = new Map<string, number>();
  for (const j of db.prepare("SELECT id, job_number FROM jobs").all() as unknown as { id: number; job_number: string }[]) jobsDb.set(j.job_number, j.id);
  const subs = new Map<string, number>();
  for (const s of db.prepare("SELECT id, name FROM subsidiaries").all() as unknown as { id: number; name: string }[]) subs.set(s.name, s.id);

  interface Row { date: string; ext: string; name: string; job: string; rank: string; s: number; f: number; h: number; note: string; by: string }
  interface NoteRow { date: string; week: string; job: string; s: number | null; f: number | null; h: number | null; text: string; by: string; created: string }
  const good: Row[] = [], notesGood: NoteRow[] = [], bad = new Map<string, number>(); const bump = (k: string) => bad.set(k, (bad.get(k) ?? 0) + 1);
  const weekOf = (iso: string) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
  for (const r of rows) {
    const date = parseDate(col(r, "tdate")), job = text(col(r, "_fkjobsid")), ext = text(col(r, "_fkemplistid")), name = text(col(r, "empname"));
    const s = parseTime(col(r, "tstart")), f0 = parseTime(col(r, "tend"));
    const note = text(col(r, "notes")).replace(/\s+/g, " "), by = text(col(r, "zzcreatedby"));
    if (!date) { bump("Missing or impossible date"); continue; }
    if (!job) { bump("No job number"); continue; }
    if (!ext && !name) {
      // a row with no employee is the job's notes for that day: they get attached to the time entered on that job
      if (!note) { bump("No employee and no notes"); continue; }
      const hRaw = Number(String(col(r, "ttotalhours") ?? "").replace(/,/g, ""));
      notesGood.push({ date, week: parseDate(col(r, "weekof")) ?? weekOf(date), job, s, f: s != null && f0 != null ? (f0 === 0 && s > 0 ? 1440 : f0) : f0, h: Number.isFinite(hRaw) && hRaw > 0 ? hRaw : null, text: note, by, created: text(col(r, "zzdatecreated")) });
      continue;
    }
    if (s == null || f0 == null) { bump("Missing start or end time"); continue; }
    const f = f0 === 0 && s > 0 ? 1440 : f0;
    let h = Number(String(col(r, "ttotalhours") ?? "").replace(/,/g, ""));
    if (!Number.isFinite(h)) h = Math.round(((f > s ? f - s : f + 1440 - s) / 60) * 100) / 100;
    if (!(h > 0 && h <= 24)) { bump("Hours missing, zero, negative or over 24"); continue; }
    good.push({ date, ext, name, job, rank: text(col(r, "_fkempRank".toLowerCase())).replace(/\s+/g, " ").toUpperCase(), s, f, h, note, by });
  }
  if (!good.length && !notesGood.length) throw new HttpError(400, "No usable rows were found in the file");

  const dates = [...good.map((g) => g.date), ...notesGood.map((n) => n.date)].sort(), dMin = dates[0], dMax = dates[dates.length - 1];
  /* Matches made by hand: an employee in the file (by number, or by name when the row has no number) who goes to someone already in
     the app. ?matches={"#4464": 123, "n:juan garcia": "skip", "#5000": "new"} from the preview; a match is saved when the import runs
     and used on every later file ("new" forgets a saved one). They come before the number and name matching. */
  const keyOf = (g: { ext: string; name: string }) => (g.ext ? "#" + g.ext : "n:" + g.name.trim().toLowerCase().replace(/\s+/g, " "));
  const live = new Set(users.filter((u) => !u.m).map((u) => u.id));
  const saved = new Map<string, number>();
  for (const m of db.prepare("SELECT file_key AS k, user_id AS id FROM import_matches").all() as unknown as { k: string; id: number }[]) { const id = fin(m.id); if (live.has(id)) saved.set(m.k, id); }
  let asked: Record<string, unknown> = {};
  try { asked = JSON.parse(String(req.query.matches ?? "{}")) ?? {}; } catch { throw new HttpError(400, "The matches couldn't be read. Check the file again."); }
  const chosen = new Map<string, number>(), skipKeys = new Set<string>(), forget = new Set<string>();
  for (const [k, v] of Object.entries(asked)) {
    if (v === "skip") skipKeys.add(k);
    else if (v === "new") forget.add(k);
    else { const id = fin(Number(v)); if (!live.has(id)) throw new HttpError(400, "Someone you matched isn't in the app any more. Check the file again."); chosen.set(k, id); }
  }
  const matchOf = (g: { ext: string; name: string }) => { const k = keyOf(g); return chosen.get(k) ?? (forget.has(k) ? undefined : saved.get(k)); };
  /* People are matched by employee number. A number nobody has yet goes to the one person with that name who has no number
     (someone added without one); a person with the same name and a different number is someone else, so a new employee is added
     for the number. Only rows with no number at all are matched by name. */
  const claims = new Map<string, number>(); // new number → the numberless namesake who gets it
  {
    const want = new Map<number, Set<string>>();
    for (const g of good) {
      if (!g.ext || byExt.has(g.ext) || matchOf(g) != null || skipKeys.has(keyOf(g))) continue;
      const free = (byName.get(g.name.trim().toLowerCase()) ?? []).filter((id) => !extById.get(id));
      if (free.length === 1) (want.get(free[0]) ?? want.set(free[0], new Set()).get(free[0])!).add(g.ext);
    }
    for (const [id, exts] of want) if (exts.size === 1) claims.set([...exts][0], id); // two new numbers for one name: neither is guessed
  }
  const empFor = (g: Row): number | undefined => {
    const mm = matchOf(g); if (mm != null) return mm;
    if (g.ext) return byExt.get(g.ext) ?? claims.get(g.ext);
    const same = byName.get(g.name.trim().toLowerCase()); return same && same.length === 1 ? same[0] : undefined;
  };
  /* Time an earlier import put on the wrong person: an imported entry on someone with the same name but another number, that the
     file doesn't have for them. It moves to the person with the row's number instead of being added again. */
  const expected = new Set<string>();
  const ekey = (uid: number, jid: number, g: { date: string; h: number; s: number }) => `${uid}|${jid}|${g.date}|${g.h.toFixed(2)}|${g.s}`;
  for (const g of good) { const uid = empFor(g), jid = jobsDb.get(g.job); if (uid != null && jid != null) expected.add(ekey(uid, jid, g)); }
  const candidates = db.prepare("SELECT id, user_id, start_time, end_time FROM time_entries WHERE job_id = ? AND date = ? AND ABS(hours - ?) < 0.01 AND source = 'import'");
  const targetHas = db.prepare("SELECT 1 AS x FROM time_entries WHERE user_id = ? AND job_id = ? AND date = ? AND start_time = ? AND end_time = ? LIMIT 1");
  const taken = new Set<number>();
  // a namesake's entry that the right person already has exactly: it can't be moved (it would be the same entry twice), so it's listed to check
  const wrongCopies = new Map<number, { id: number; name: string; date: string; job: string; hours: number; right: string }>();
  const misfiled = (g: Row, uid: number | undefined, jid: number) => {
    if (!g.ext) return null;
    const namesakes = new Set((byName.get(g.name.trim().toLowerCase()) ?? []).filter((id) => id !== uid && extById.get(id) !== g.ext));
    if (!namesakes.size) return null;
    for (const e of candidates.all(jid, g.date, g.h) as unknown as { id: number; user_id: number; start_time: string; end_time: string }[]) {
      const [h0, m0] = e.start_time.split(":").map(Number);
      if (taken.has(e.id) || !namesakes.has(e.user_id) || Math.abs(h0 * 60 + m0 - g.s) > 2 || expected.has(ekey(e.user_id, jid, g))) continue;
      if (uid != null && targetHas.get(uid, jid, g.date, e.start_time, e.end_time)) {
        if (!wrongCopies.has(e.id)) wrongCopies.set(e.id, { id: e.id, name: users.find((u) => u.id === e.user_id)?.name ?? "", date: g.date, job: g.job, hours: g.h, right: `${users.find((u) => u.id === uid)?.name ?? ""}${g.ext ? " #" + g.ext : ""}` });
        continue;
      }
      taken.add(e.id); return e.id;
    }
    return null;
  };
  // already in the app? Same person, job, date and hours with a start time within 2 minutes counts as the same entry
  // (different export formats round seconds differently).
  const buildSeen = () => {
    const m = new Map<string, number[]>();
    for (const e of db.prepare("SELECT user_id, job_id, date, start_time, hours FROM time_entries WHERE date BETWEEN ? AND ?").all(dMin, dMax) as unknown as { user_id: number; job_id: number; date: string; start_time: string; hours: number }[]) {
      const k = `${e.user_id}|${e.job_id}|${e.date}|${Number(e.hours).toFixed(2)}`; const [h0, m0] = e.start_time.split(":").map(Number);
      (m.get(k) ?? m.set(k, []).get(k)!).push(h0 * 60 + m0);
    }
    return m;
  };
  const seenBefore = (m: Map<string, number[]>, uid: number, jid: number, g: Row) => {
    const k = `${uid}|${jid}|${g.date}|${g.h.toFixed(2)}`, list = m.get(k);
    if (list && list.some((x) => Math.abs(x - g.s) <= 2)) return true;
    (list ?? m.set(k, []).get(k)!).push(g.s); return false;
  };
  const seenMap = buildSeen();

  // ---- the time already here for each person and day (overlaps, and entries fixed since they were imported) ----
  const toMin = (t: string | null) => { if (!t) return 0; const [h0, m0] = t.split(":").map(Number); return h0 * 60 + m0; };
  type Have = { id: number; job_id: number; s: number; f: number; hours: number; oj: number; os: number; oh: number; source: string | null; job: string; start: string; end: string };
  const haveByDay = new Map<string, Have[]>();
  for (const e of db.prepare(`SELECT te.id, te.user_id, te.job_id, te.date, te.start_time, te.end_time, te.hours, te.source, te.orig_job_id, te.orig_start, te.orig_hours, j.job_number AS job
      FROM time_entries te JOIN jobs j ON j.id = te.job_id WHERE te.date BETWEEN ? AND ?`).all(dMin, dMax) as unknown as { id: number; user_id: number; job_id: number; date: string; start_time: string; end_time: string; hours: number; source: string | null; orig_job_id: number | null; orig_start: string | null; orig_hours: number | null; job: string }[]) {
    const s0 = toMin(e.start_time) % 1440, f0 = toMin(e.end_time);
    const k = e.user_id + "|" + e.date; (haveByDay.get(k) ?? haveByDay.set(k, []).get(k)!).push({ id: e.id, job_id: e.job_id, s: s0, f: f0 <= s0 ? f0 + 1440 : f0, hours: Number(e.hours), oj: e.orig_job_id ?? e.job_id, os: e.orig_start ? toMin(e.orig_start) : toMin(e.start_time), oh: e.orig_hours ?? Number(e.hours), source: e.source, job: e.job, start: e.start_time, end: e.end_time });
  }
  // the same entry as a row in the file (as first imported, so one fixed on Payroll since isn't an overlap of itself)
  const same = (e: Have, jid: number | undefined, g: Row) => jid != null && ((e.job_id === jid && Math.abs(e.hours - g.h) < 0.01 && Math.abs(e.s - g.s) <= 2) || (e.oj === jid && Math.abs(e.oh - g.h) < 0.01 && Math.abs(e.os - g.s) <= 2));
  /** an entry here that is this row as it was first imported, fixed on Payroll since: already in the app, not added again */
  const movedFrom = new Map<string, Have[]>(); // entries moved to another date since (Payroll / Payroll Approval), by their first date
  for (const e of db.prepare(`SELECT te.id, te.user_id, te.job_id, te.orig_date, te.start_time, te.end_time, te.hours, te.source, te.orig_job_id, te.orig_start, te.orig_hours, j.job_number AS job
      FROM time_entries te JOIN jobs j ON j.id = te.job_id WHERE te.orig_date BETWEEN ? AND ? AND te.orig_date <> te.date`).all(dMin, dMax) as unknown as { id: number; user_id: number; job_id: number; orig_date: string; start_time: string; end_time: string; hours: number; source: string | null; orig_job_id: number | null; orig_start: string | null; orig_hours: number | null; job: string }[]) {
    const s0 = toMin(e.start_time) % 1440, f0 = toMin(e.end_time), k = e.user_id + "|" + e.orig_date;
    (movedFrom.get(k) ?? movedFrom.set(k, []).get(k)!).push({ id: e.id, job_id: e.job_id, s: s0, f: f0 <= s0 ? f0 + 1440 : f0, hours: Number(e.hours), oj: e.orig_job_id ?? e.job_id, os: e.orig_start ? toMin(e.orig_start) : toMin(e.start_time), oh: e.orig_hours ?? Number(e.hours), source: e.source, job: e.job, start: e.start_time, end: e.end_time });
  }
  const fixedHere = (uid: number, jid: number, g: Row) => [...(haveByDay.get(uid + "|" + g.date) ?? []), ...(movedFrom.get(uid + "|" + g.date) ?? [])].some((e) => e.oj === jid && Math.abs(e.oh - g.h) < 0.01 && Math.abs(e.os - g.s) <= 2);
  const missJobs = new Map<string, number>(), missEmps = new Map<string, { name: string; ext: string; n: number }>();
  let willAdd = 0, dupes = 0, skippedMissing = 0, willBackfill = 0, willMove = 0, skippedByYou = 0; const seenNew = new Set<string>();
  const skippedRows = new Map<string, { name: string; ext: string; n: number }>(); // the ones you chose to skip, so the choice can be changed back
  const missFrom = new Map<string, { from: string; to: string; jobs: Set<string> }>(), matchedRows = new Map<string, { name: string; ext: string; n: number; id: number }>();
  const needsBy = db.prepare("SELECT 1 AS x FROM time_entries WHERE user_id = ? AND job_id = ? AND date = ? AND ABS(hours - ?) < 0.01 AND source = 'import' AND entered_by IS NULL LIMIT 1");
  const needsNote = db.prepare("SELECT 1 AS x FROM time_entries WHERE user_id = ? AND job_id = ? AND date = ? AND ABS(hours - ?) < 0.01 AND source = 'import' AND (notes IS NULL OR notes = '') LIMIT 1");
  for (const g of good) {
    if (skipKeys.has(keyOf(g))) { skippedByYou++; const k = keyOf(g), x = skippedRows.get(k) ?? skippedRows.set(k, { name: g.name, ext: g.ext, n: 0 }).get(k)!; x.n++; continue; }
    const uid = empFor(g), jid = jobsDb.get(g.job);
    if (jid == null) missJobs.set(g.job, (missJobs.get(g.job) ?? 0) + 1);
    if (uid == null) { const k = keyOf(g); const m = missEmps.get(k) ?? { name: g.name, ext: g.ext, n: 0 }; m.n++; missEmps.set(k, m);
      const r = missFrom.get(k) ?? missFrom.set(k, { from: g.date, to: g.date, jobs: new Set() }).get(k)!; if (g.date < r.from) r.from = g.date; if (g.date > r.to) r.to = g.date; r.jobs.add(g.job); }
    else if (matchOf(g) != null) { const k = keyOf(g), m = matchedRows.get(k) ?? matchedRows.set(k, { name: g.name, ext: g.ext, n: 0, id: uid }).get(k)!; m.n++; }
    if ((jid == null && !addJobs) || (uid == null && !addEmps)) { skippedMissing++; continue; }
    if (jid != null && misfiled(g, uid, jid) != null) { willMove++; continue; }
    if (uid != null && jid != null) {
      if (seenBefore(seenMap, uid, jid, g) || fixedHere(uid, jid, g)) { dupes++; if ((g.by && needsBy.get(uid, jid, g.date, g.h)) || (g.note && needsNote.get(uid, jid, g.date, g.h))) willBackfill++; continue; }
    } else { const key = `${g.ext || g.name}|${g.job}|${g.date}|${g.s}|${g.f}`; if (seenNew.has(key)) { dupes++; continue; } seenNew.add(key); }
    willAdd++;
  }

  // ---- overlaps: the newest upload wins ----
  const kept = new Set<number>();
  for (const g of good) { if (skipKeys.has(keyOf(g))) continue; const uid = empFor(g); if (uid == null) continue; for (const e of haveByDay.get(uid + "|" + g.date) ?? []) if (same(e, jobsDb.get(g.job), g)) kept.add(e.id); }
  const replace = new Map<number, { id: number; name: string; date: string; job: string; start: string; end: string; hours: number; typed: boolean; byJob: string; byStart: string; byEnd: string }>();
  for (const g of good) {
    if (skipKeys.has(keyOf(g))) continue; const uid = empFor(g); if (uid == null) continue;
    const gf = g.f <= g.s ? g.f + 1440 : g.f;
    for (const e of haveByDay.get(uid + "|" + g.date) ?? []) {
      if (kept.has(e.id) || replace.has(e.id) || !(e.s < gf && e.f > g.s)) continue;
      replace.set(e.id, { id: e.id, name: users.find((u) => u.id === uid)?.name ?? g.name, date: g.date, job: e.job, start: e.start, end: e.end, hours: e.hours, typed: e.source !== "import", byJob: g.job, byStart: hm(g.s), byEnd: hm(g.f % 1440) });
    }
  }

  // ---- notes rows (no employee): kept with the job and day, and shown on that job's time entries for the same day, or else the same week ----
  const noteKey = (jid: number | string, n: { date: string; s: number | null; f: number | null; text: string }) => `${jid}|${n.date}|${n.s ?? ""}|${n.f ?? ""}|${n.text}`;
  const hmOrNull = (m: number | null) => (m == null ? null : hm(m));
  const haveNotes = new Set((db.prepare("SELECT job_id, date, start_time, end_time, notes FROM entry_notes WHERE date BETWEEN ? AND ?").all(dMin, dMax) as unknown as { job_id: number; date: string; start_time: string | null; end_time: string | null; notes: string }[])
    .map((n) => { const p = (t: string | null) => (t ? Number(t.split(":")[0]) * 60 + Number(t.split(":")[1]) : null); return noteKey(n.job_id, { date: n.date, s: p(n.start_time), f: p(n.end_time), text: n.notes }); }));
  const weekHasTime = new Set<string>();
  for (const e of db.prepare("SELECT DISTINCT job_id, date FROM time_entries WHERE date BETWEEN ? AND ?").all(weekOf(dMin), dMax) as unknown as { job_id: number; date: string }[]) weekHasTime.add(`${e.job_id}|${weekOf(e.date)}`);
  for (const g of good) { const jid = jobsDb.get(g.job); if (jid != null) weekHasTime.add(`${jid}|${weekOf(g.date)}`); else weekHasTime.add(`${g.job}|${weekOf(g.date)}`); }
  let notesNew = 0, notesAlready = 0, notesSkipped = 0, notesWithTime = 0, notesWaiting = 0; const seenNotes = new Set<string>(); const notesByBy = new Map<string, number>();
  for (const n of notesGood) {
    const jid = jobsDb.get(n.job);
    if (jid == null) { missJobs.set(n.job, (missJobs.get(n.job) ?? 0) + 1); if (!addJobs) { notesSkipped++; continue; } }
    const k = noteKey(jid ?? n.job, n);
    if (haveNotes.has(k) || seenNotes.has(k)) { notesAlready++; continue; }
    seenNotes.add(k); notesNew++; notesByBy.set(n.by || "(unknown)", (notesByBy.get(n.by || "(unknown)") ?? 0) + 1);
    if (weekHasTime.has(`${jid ?? n.job}|${n.week}`)) notesWithTime++; else notesWaiting++;
  }
  /* employees the file has that the app doesn't, with the closest names already in the app to pick from */
  function missingList() {
    const people = users.filter((u) => !u.m), lastBy = new Map((db.prepare("SELECT user_id AS id, MAX(date) AS last, SUM(hours) AS h FROM time_entries GROUP BY user_id").all() as unknown as { id: number; last: string; h: number }[]).map((x) => [x.id, x]));
    const info = new Map((db.prepare("SELECT u.id, u.active, u.dismissed_at AS dis, COALESCE(s.name, '') AS comp FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id").all() as unknown as { id: number; active: number; dis: string | null; comp: string }[]).map((x) => [x.id, x]));
    return [...missEmps].sort((a, b) => b[1].n - a[1].n).slice(0, 150).map(([key, m], i) => {
      const r = missFrom.get(key);
      const candidates = i >= 60 || !m.name ? [] : people.map((u) => ({ u, score: Math.max(fuzzy(m.name, u.name), fuzzy(u.name, m.name)) })).filter((x) => x.score >= 50).sort((a, b) => b.score - a.score).slice(0, 4)
        .map(({ u, score }) => { const x = info.get(u.id), l = lastBy.get(u.id); return { id: u.id, name: u.name, ext: u.external_id ?? "", company: x?.comp ?? "", active: !!x?.active && !x?.dis, last: l?.last ?? "", hours: l ? Math.round(l.h) : 0, score }; });
      return { key, name: m.name, ext: m.ext, n: m.n, from: r?.from ?? "", to: r?.to ?? "", jobs: r ? [...r.jobs].slice(0, 4) : [], candidates };
    });
  }
  const summary = {
    rowsInFile: rows.length, usableRows: good.length + notesGood.length, from: dMin, to: dMax,
    willAdd, alreadyInApp: dupes, willBackfill, willMove,
    willReplace: replace.size, replaceTyped: [...replace.values()].filter((x) => x.typed).length, replaceList: [...replace.values()].sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name)).slice(0, 60),
    wrongCopies: [...wrongCopies.values()].slice(0, 40), wrongCopyCount: wrongCopies.size,
    nameDiffers: (() => { // the number belongs to someone whose name shares no word with the name in the file: worth a look
      const toks = (n: string) => new Set(n.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").split(/[^a-z]+/).filter((t) => t.length > 1));
      const out = new Map<string, { ext: string; file: string; app: string }>();
      for (const g of good) { const id = g.ext ? byExt.get(g.ext) : undefined, app = id != null ? users.find((u) => u.id === id)?.name ?? "" : ""; if (!id || !g.name || !app) continue;
        const a = toks(g.name), b = toks(app); if (![...a].some((t) => b.has(t))) out.set(g.ext, { ext: g.ext, file: g.name, app }); }
      return [...out.values()].slice(0, 25);
    })(),
    numbersGiven: [...claims].map(([ext, id]) => ({ ext, name: users.find((u) => u.id === id)?.name ?? "" })).slice(0, 25), numbersGivenCount: claims.size, skippedBecauseMissing: skippedMissing, unusable: [...bad].map(([reason, count]) => ({ reason, count })),
    missingJobs: [...missJobs].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([job, count]) => ({ job, count })), missingJobCount: missJobs.size,
    missingEmployees: missingList(), missingEmployeeCount: missEmps.size,
    matchedByYou: [...matchedRows].map(([key, m]) => { const u = users.find((x) => x.id === m.id); return { key, name: m.name, ext: m.ext, n: m.n, saved: !chosen.has(key), to: { id: m.id, name: u?.name ?? "", ext: u?.external_id ?? "" } }; }),
    skippedByYou, skippedList: [...skippedRows].map(([key, x]) => ({ key, ...x })),
    notes: { inFile: notesGood.length, willAdd: notesNew, alreadyInApp: notesAlready, skippedMissingJob: notesSkipped, withTime: notesWithTime, waitingForTime: notesWaiting,
      byPerson: [...notesByBy].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([by, count]) => ({ by, count })) },
  };
  if (dry) return { dry: true, ...summary };

  // ---- do the import ----
  let added = 0, newJobs = 0, newEmps = 0, ignored = 0, notesAdded = 0, backfilled = 0, moved = 0, replaced = 0;
  const snap = { added: [] as number[], moved: [] as [number, number][], notes: [] as number[], users: [] as number[], replaced: [] as number[] }; // for "Revert to last update"
  const placeholder = hashPassword(crypto.randomBytes(24).toString("base64url"));
  db.exec("BEGIN IMMEDIATE");
  try {
    const insJob = db.prepare("INSERT INTO jobs (job_number, description, active, subsidiary_id) VALUES (?, '', 1, ?)");
    const insUser = db.prepare("INSERT INTO users (name, username, password_hash, role, active, subsidiary_id, external_id) VALUES (?, ?, ?, 'employee', 1, ?, ?)");
    const insTe = db.prepare("INSERT OR IGNORE INTO time_entries (user_id, job_id, date, start_time, end_time, hours, rank, created_by, source, notes, entered_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'import', ?, ?)");
    const insNote = db.prepare("INSERT OR IGNORE INTO entry_notes (job_id, date, week_of, start_time, end_time, hours, notes, created_by, created_src) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const usernames = new Set((db.prepare("SELECT username FROM users").all() as unknown as { username: string }[]).map((u) => u.username));
    const setExt = db.prepare("UPDATE users SET external_id = ? WHERE id = ? AND (external_id IS NULL OR external_id = '')");
    for (const [ext, id] of claims) { setExt.run(ext, id); byExt.set(ext, id); extById.set(id, ext); }
    const inFile = new Set(good.map(keyOf)), nameOf = new Map(good.map((g) => [keyOf(g), g.name]));
    const saveMatch = db.prepare("INSERT INTO import_matches (file_key, user_id, file_name, created_by) VALUES (?, ?, ?, ?) ON CONFLICT(file_key) DO UPDATE SET user_id = excluded.user_id, file_name = excluded.file_name, created_by = excluded.created_by, created_at = datetime('now')");
    for (const [k, id] of chosen) if (inFile.has(k)) saveMatch.run(k, id, nameOf.get(k) ?? "", req.user!.name);
    const forgetMatch = db.prepare("DELETE FROM import_matches WHERE file_key = ?");
    for (const k of forget) if (inFile.has(k)) forgetMatch.run(k);
    taken.clear();
    const moveTo = db.prepare("UPDATE time_entries SET user_id = ? WHERE id = ?");
    // the newest upload wins: overlapping time already here is replaced (a copy kept in deleted_entries; reverting the import puts it back)
    const getTe = db.prepare("SELECT te.*, u.name AS employee, j.job_number AS job FROM time_entries te JOIN users u ON u.id = te.user_id JOIN jobs j ON j.id = te.job_id WHERE te.id = ?");
    const keepTe = db.prepare("INSERT INTO deleted_entries (entry_id, snapshot, deleted_by) VALUES (?, ?, ?)");
    for (const x of replace.values()) {
      const row = getTe.get(x.id); if (!row) continue;
      keepTe.run(x.id, JSON.stringify(row), `${req.user!.name} (replaced by a newer time import)`);
      db.prepare("DELETE FROM time_entry_equipment WHERE time_entry_id = ?").run(x.id);
      if (Number(db.prepare("DELETE FROM time_entries WHERE id = ?").run(x.id).changes)) { replaced++; snap.replaced.push(x.id); }
    }
    const created = new Map<string, number>(), seen2 = buildSeen();
    for (const g of good) {
      if (skipKeys.has(keyOf(g))) continue;
      let jid = jobsDb.get(g.job);
      if (jid == null) { if (!addJobs) continue; const comp = companyOf(g.job); jid = Number(insJob.run(g.job, comp ? subs.get(comp) ?? null : null).lastInsertRowid); jobsDb.set(g.job, jid); newJobs++; }
      let uid = empFor(g);
      if (uid == null) {
        const ck = g.ext || g.name.toLowerCase();
        uid = created.get(ck);
        if (uid == null) {
          if (!addEmps || !g.name) continue;
          const username = uniqueUsername(g.name, usernames);
          const comp = companyOf(g.job);
          uid = Number(insUser.run(g.name, username, placeholder, comp ? subs.get(comp) ?? null : null, g.ext || null).lastInsertRowid);
          created.set(ck, uid); if (g.ext) { byExt.set(g.ext, uid); extById.set(uid, g.ext); } newEmps++; snap.users.push(uid);
        }
      }
      const wrong = misfiled(g, uid, jid);
      if (wrong != null) { const before = db.prepare("SELECT user_id AS u FROM time_entries WHERE id = ?").get(wrong) as { u: number }; moveTo.run(uid, wrong); snap.moved.push([wrong, before.u]); moved++; seenBefore(seen2, uid, jid, g); continue; }
      if (seenBefore(seen2, uid, jid, g) || fixedHere(uid, jid, g)) { ignored++; continue; }
      const r = insTe.run(uid, jid, g.date, hm(g.s), hm(g.f), g.h, g.rank || null, req.user!.id, g.note || null, g.by || null);
      if (Number(r.changes) > 0) { added++; snap.added.push(Number(r.lastInsertRowid)); } else ignored++;
    }
    const fillBy = db.prepare("UPDATE time_entries SET entered_by = ? WHERE user_id = ? AND job_id = ? AND date = ? AND ABS(hours - ?) < 0.01 AND source = 'import' AND entered_by IS NULL");
    const fillNote = db.prepare("UPDATE time_entries SET notes = ? WHERE user_id = ? AND job_id = ? AND date = ? AND ABS(hours - ?) < 0.01 AND source = 'import' AND (notes IS NULL OR notes = '')");
    for (const g of good) {
      if (skipKeys.has(keyOf(g))) continue;
      const uid = empFor(g), jid = jobsDb.get(g.job); if (uid == null || jid == null) continue;
      if (g.by) backfilled += Number(fillBy.run(g.by, uid, jid, g.date, g.h).changes);
      if (g.note) fillNote.run(g.note, uid, jid, g.date, g.h);
    }
    for (const n of notesGood) {
      let jid = jobsDb.get(n.job);
      if (jid == null) { if (!addJobs) continue; const comp = companyOf(n.job); jid = Number(insJob.run(n.job, comp ? subs.get(comp) ?? null : null).lastInsertRowid); jobsDb.set(n.job, jid); newJobs++; }
      const r = insNote.run(jid, n.date, n.week, hmOrNull(n.s), hmOrNull(n.f), n.h, n.text, n.by || null, n.created || null);
      if (Number(r.changes) > 0) { notesAdded++; snap.notes.push(Number(r.lastInsertRowid)); }
    }
    if (added || moved || notesAdded || replaced) db.prepare("INSERT INTO time_imports (by, file, date_from, date_to, summary, snapshot) VALUES (?, ?, ?, ?, ?, ?)").run(req.user!.name,
      (() => { try { return decodeURIComponent(String(req.headers["x-file-name"] || "")).slice(0, 200); } catch { return ""; } })(), dMin || null, dMax || null,
      JSON.stringify({ added, moved, notesAdded, newJobs, newEmployees: newEmps, backfilled, replaced }), JSON.stringify(snap));
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_time_import', ?)").run(JSON.stringify({ at: new Date().toISOString(), by: req.user!.name, added, notesAdded, from: dMin, to: dMax }));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { dry: false, ...summary, added, alreadyInApp: summary.alreadyInApp, newJobsCreated: newJobs, newEmployeesCreated: newEmps, notesAdded, backfilled, moved, replaced };
})));

/*
  Job import. Columns (any order, not case sensitive), using the same names as your Jobs-ALL file or the NetSuite report:
    job number: __pkJobsID, Project Number or Job Number
    description (optional): jobdesc, Project Description or Description
    Contract, Contact, AFE (optional)
    created date (optional): zzDateCreated, Date Created, Created... -> jobs.opened; fills a job's blank created date (with ?update=1 it replaces it)
  ?dry=1 only reports. New jobs get a company from their number (03 E&I, 04 Crane, 05 US HydroX, 01 Poly in its areas else Pipeline).
  ?update=1 also refreshes description, contract, contact and AFE on jobs already in the app (only with values the file has).
*/
importTimeRouter.post("/jobs", express.raw({ type: () => true, limit: "40mb" }), handle(logged("jobs", (req) => {
  needAdmin(req, "import", "edit");
  const dry = req.query.dry === "1", update = req.query.update === "1";
  const buf = req.body as Buffer;
  if (!Buffer.isBuffer(buf) || !buf.length) throw new HttpError(400, "No file received");
  let rows: Record<string, unknown>[];
  try {
    const wb = XLSX.read(buf, { type: "buffer" });
    rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]], { defval: null, raw: true });
  } catch { throw new HttpError(400, "That file could not be read. Use .xlsx or .csv."); }
  if (!rows.length) throw new HttpError(400, "The file has no rows");
  const pick = (r: Record<string, unknown>, names: string[]) => { for (const n of names) { const k = Object.keys(r).find((x) => x.trim().toLowerCase() === n); if (k && r[k] != null && text(r[k]) !== "") return text(r[k]); } return ""; };
  const hasCol = (names: string[]) => Object.keys(rows[0]).some((k) => names.includes(k.trim().toLowerCase()));
  const NUM = ["__pkjobsid", "project number", "job number", "jobnumber", "job #", "_fkjobsid"];
  if (!hasCol(NUM)) throw new HttpError(400, "This doesn't look like a jobs file. It needs a job number column: __pkJobsID, Project Number or Job Number.");

  const existing = new Map<string, { id: number; description: string; contract: string | null; contact: string | null; afe: string | null; opened: string | null }>();
  for (const j of db.prepare("SELECT id, job_number, description, contract, contact, afe, opened FROM jobs").all() as unknown as { id: number; job_number: string; description: string; contract: string | null; contact: string | null; afe: string | null; opened: string | null }[])
    existing.set(j.job_number, j);
  const subs = new Map<string, number>();
  for (const s of db.prepare("SELECT id, name FROM subsidiaries").all() as unknown as { id: number; name: string }[]) subs.set(s.name, s.id);

  interface JRow { n: string; desc: string; contract: string; contact: string; afe: string; opened: string }
  const CREATED = ["zzdatecreated", "date created", "datecreated", "created date", "created", "creation date", "date opened", "opened", "job created"];
  const pickDate = (r: Record<string, unknown>) => { for (const n of CREATED) { const k = Object.keys(r).find((x) => x.trim().toLowerCase() === n); if (k && r[k] != null) { const d = parseDate(r[k]); if (d) return d; } } return ""; };
  const byNum = new Map<string, JRow>(); const bad = new Map<string, number>(); let dupInFile = 0;
  const bump = (k: string) => bad.set(k, (bad.get(k) ?? 0) + 1);
  for (const r of rows) {
    const n = pick(r, NUM);
    if (!n) { bump("No job number"); continue; }
    if (/^total/i.test(n) || /\btotal\b/i.test(n)) { bump("Total line"); continue; }
    let desc = pick(r, ["jobdesc", "project description", "description", "job description"]);
    if (desc.startsWith(n)) desc = desc.slice(n.length).trim();
    const rec: JRow = { n, desc, contract: pick(r, ["contract"]), contact: pick(r, ["contact"]), afe: pick(r, ["afe"]), opened: pickDate(r) };
    const prev = byNum.get(n);
    if (prev) { dupInFile++; if (rec.opened && (!prev.opened || rec.opened < prev.opened)) prev.opened = rec.opened; for (const k of ["desc", "contract", "contact", "afe"] as const) if (!prev[k] && rec[k]) prev[k] = rec[k]; } else byNum.set(n, rec);
  }
  if (!byNum.size) throw new HttpError(400, "No usable rows were found in the file");

  const newJobs: (JRow & { comp: string })[] = []; const changed: JRow[] = []; const dated: JRow[] = []; let same = 0;
  // a contract written as a price is money: a login without the Money tag never saw it, so its file can't replace it (2026-11-11)
  const money = seesMoney(whoIs(req.user!.id)), hidden = (e: { contract?: string | null }) => !money && moneyText(e.contract);
  for (const r of byNum.values()) {
    const e = existing.get(r.n);
    if (!e) { newJobs.push({ ...r, comp: companyOf(r.n) }); continue; }
    if (r.opened && (!e.opened || (update && r.opened !== e.opened))) dated.push(r); // a created date to fill in (or, updating, to correct)
    if (hidden(e)) r.contract = "";
    const diff = (r.desc && r.desc !== e.description) || (r.contract && r.contract !== (e.contract ?? "")) || (r.contact && r.contact !== (e.contact ?? "")) || (r.afe && r.afe !== (e.afe ?? ""));
    if (diff) changed.push(r); else same++;
  }
  const byComp = new Map<string, number>(); for (const j of newJobs) byComp.set(j.comp || "No company", (byComp.get(j.comp || "No company") ?? 0) + 1);
  const summary = {
    rowsInFile: rows.length, usableJobs: byNum.size, duplicatesInFile: dupInFile,
    newJobs: newJobs.length, newByCompany: [...byComp].map(([company, count]) => ({ company, count })).sort((a, b) => b.count - a.count),
    alreadyInApp: byNum.size - newJobs.length, changedInFile: changed.length, unchanged: same,
    createdCol: [...byNum.values()].some((r) => r.opened), createdToFill: dated.length,
    unusable: [...bad].map(([reason, count]) => ({ reason, count })),
    sampleNew: newJobs.slice(0, 20).map((j) => ({ job: j.n, description: j.desc, company: j.comp })),
    sampleChanged: changed.slice(0, 10).map((j) => ({ job: j.n, description: j.desc })),
  };
  if (dry) return { dry: true, update, ...summary };

  let added = 0, updated = 0, datesFilled = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    const ins = db.prepare("INSERT OR IGNORE INTO jobs (job_number, description, active, subsidiary_id, contract, contact, afe, opened) VALUES (?, ?, 1, ?, ?, ?, ?, ?)");
    for (const j of newJobs) { const r = ins.run(j.n, j.desc, j.comp ? subs.get(j.comp) ?? null : null, j.contract || null, j.contact || null, j.afe || null, j.opened || null); if (Number(r.changes) > 0) added++; }
    const setOpened = db.prepare("UPDATE jobs SET opened = ? WHERE job_number = ?");
    for (const j of dated) { setOpened.run(j.opened, j.n); datesFilled++; }
    if (update) {
      const upd = db.prepare("UPDATE jobs SET description = COALESCE(NULLIF(?, ''), description), contract = COALESCE(NULLIF(?, ''), contract), contact = COALESCE(NULLIF(?, ''), contact), afe = COALESCE(NULLIF(?, ''), afe) WHERE job_number = ?");
      for (const j of changed) { upd.run(j.desc, j.contract, j.contact, j.afe, j.n); updated++; }
    }
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_job_import', ?)").run(JSON.stringify({ at: new Date().toISOString(), by: req.user!.name, added, updated, datesFilled }));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { dry: false, update, ...summary, added, updated, datesFilled };
})));


/*
  Team member import (update the employee list from Excel or CSV). Columns, any order, names not case sensitive:
    employee number (matches the person): __pkEmplistID, Employee ID number, Employee number, _fkEmpListID, Emp #
    name: EmpName, Employee Name or Name
    company (optional): EmpComp (01-BC, 01-P, 03-E&I, 04-BCR, 05-HYX...) or the company name
    rank (optional): Rank or _fkEmpRank
    status (optional): Termed (Yes/No), Status or Employment status (Active/Terminated), or Active (Yes/No)
    title (optional): Title. It fills in a rank (Foreman FOR, General Labor LAB, Skilled Labor SL, Operator OP, Welder WR, Truck Driver TD) only for
      new people and for people who have no rank yet. It never replaces a rank that is already set.
  Only the columns that are in the file, and only the cells that have a value, are changed. A person is matched by employee number
  (or by exact name when the file has no number). Admin and superintendent logins keep their company and stay on.
  ?dry=1 only reports. ?addNew=1 also adds people who are not in the app yet (without a login); ?newCompany=<name> is the company they get when
  the file has none. ?pmAdmin=1 makes people whose Title is Project Manager "project manager" logins (full access, like an admin). ?names=0 leaves names alone. ?turnOffMissing=1 turns off active people (with an employee number) who are not in the file.
*/
const TITLE_RANK: Record<string, string> = { "foreman": "FOR", "general labor": "LAB", "general laborer": "LAB", "skilled labor": "SL", "operator": "OP", "bore operator": "OP", "welder": "WR", "truck driver": "TD" };
const EMP_COMP: Record<string, string> = { "05-hyx": "US HydroX", "01-p": "Poly Distribution", "03-e&i": "Electrical & Instrumentation", "03-9-oh/ug": "Electrical & Instrumentation", "01-bc": "Pipeline", "04-bcr": "Crane" };
const ID_COLS = ["id", "__pkemplistid", "_fkemplistid", "employee id number", "employee number", "employee id", "emp #", "emp no", "empno", "emp id", "id number"];
const NAME_COLS = ["empname", "employee name", "name", "team member", "full name"];
const COMP_COLS = ["empcomp", "company", "subsidiary"];
const RANK_COLS = ["rank", "_fkemprank", "emprank"];
const TITLE_COLS = ["title", "job title", "position"];
const START_COLS = ["start date", "hire date", "date hired", "startdate"];
const AREA_COLS = ["area", "areas", "work area"];

function readSheet(buf: unknown) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new HttpError(400, "No file received");
  try {
    const wb = XLSX.read(buf, { type: "buffer" });
    return XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]], { defval: null, raw: true });
  } catch { throw new HttpError(400, "That file could not be read. Use .xlsx or .csv."); }
}

importTimeRouter.post("/team", express.raw({ type: () => true, limit: "40mb" }), handle(logged("team", (req) => {
  const w = needAdmin(req, "import", "edit");
  const dry = req.query.dry === "1", addNew = req.query.addNew === "1", updateNames = req.query.names !== "0", pmAdmin = req.query.pmAdmin === "1", turnOffMissing = req.query.turnOffMissing === "1";
  if (pmAdmin && !w.full) throw new HttpError(403, "Only a full-access login can give project managers full access");
  let file: unknown = req.body, matches: Record<string, unknown> = {}, skip: Record<string, unknown> = {}, skipFields: unknown = [];
  // the Employees page sends the file with your choices as application/vnd.bobcat-team+json (its own type, so the app-wide JSON reader leaves it to this one, which allows big files)
  if (/json/i.test(String(req.headers["content-type"] || "")) && Buffer.isBuffer(req.body)) {
    try { const j = JSON.parse((req.body as Buffer).toString("utf8")); file = Buffer.from(String(j.file || ""), "base64"); matches = j.matches && typeof j.matches === "object" ? j.matches : {}; skip = j.skip && typeof j.skip === "object" ? j.skip : {}; skipFields = j.skipFields; }
    catch { throw new HttpError(400, "That upload couldn't be read"); }
  }
  const rows = readSheet(file);
  if (!rows.length) throw new HttpError(400, "The file has no rows");
  const keys = Object.keys(rows[0]).map((k) => k.trim().toLowerCase());
  const has = (names: string[]) => names.some((n) => keys.includes(n));
  const pick = (r: Record<string, unknown>, names: string[]) => { for (const n of names) { const k = Object.keys(r).find((x) => x.trim().toLowerCase() === n); if (k && r[k] != null && text(r[k]) !== "") return text(r[k]); } return ""; };
  if (!has(ID_COLS) && !has(NAME_COLS)) throw new HttpError(400, "This doesn't look like a team member file. It needs an employee number column (Employee ID number, __pkEmplistID...) or a name column (EmpName, Name).");
  const statusCol = (() => {
    for (const k of keys) {
      if (["termed", "status", "employment status", "active"].includes(k)) return "";
      const vals = rows.slice(0, 300).map((r) => { const kk = Object.keys(r).find((x) => x.trim().toLowerCase() === k); return kk ? text(r[kk]) : ""; }).filter(Boolean);
      if (vals.length >= 3 && vals.filter((v) => /^(active|dismissed)$/i.test(v)).length >= vals.length * 0.9) return k;
    }
    return "";
  })();
  const cols = { id: has(ID_COLS), name: has(NAME_COLS), company: has(COMP_COLS), rank: has(RANK_COLS), status: has(["termed", "status", "employment status", "active"]) || !!statusCol, title: has(TITLE_COLS), start: has(START_COLS), area: has(AREA_COLS) };
  const newCo = typeof req.query.newCompany === "string" && req.query.newCompany ? db.prepare("SELECT id, name FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(req.query.newCompany) as { id: number; name: string } | undefined : undefined;

  const subs = new Map<string, { id: number; name: string }>();
  for (const sb of db.prepare("SELECT id, name FROM subsidiaries").all() as unknown as { id: number; name: string }[]) subs.set(sb.name.toLowerCase(), sb);
  const compOf = (t: string) => { const k = t.trim().toLowerCase(); const nm = EMP_COMP[k]; return subs.get((nm ?? k).toLowerCase()) ?? null; };
  const statusOf = (r: Record<string, unknown>): 0 | 1 | null => {
    const t = pick(r, ["termed"]); if (t) return /^(y|yes|true|1|termed|terminated|dismissed)$/i.test(t) ? 0 : /^(n|no|false|0)$/i.test(t) ? 1 : null;
    const st = pick(r, ["employment status", "status", ...(statusCol ? [statusCol] : [])]); if (st) return /^(active|current|employed)$/i.test(st) ? 1 : /^(term|termed|terminated|inactive|former|separated|dismiss)/i.test(st) ? 0 : null;
    const a = pick(r, ["active"]); if (a) return /^(y|yes|true|1|active)$/i.test(a) ? 1 : /^(n|no|false|0|inactive|dismissed)$/i.test(a) ? 0 : null;
    return null;
  };

  interface U { id: number; name: string; ext: string | null; rank: string | null; sub: number | null; active: number; start: string | null; role: string; position: string | null; areas: string; protectedLogin: boolean; merged: number | null }
  const all = (db.prepare(
    "SELECT u.id, u.name, u.external_id AS ext, u.rank, u.subsidiary_id AS sub, u.active, u.start_date AS start, u.role, u.position, u.areas, u.merged_into AS merged, (u.role = 'admin' OR EXISTS (SELECT 1 FROM scopes sc WHERE sc.user_id = u.id)) AS prot FROM users u"
  ).all() as unknown as (Omit<U, "protectedLogin"> & { prot: number })[]).map((u) => ({ ...u, protectedLogin: !!u.prot }));
  const byExt = new Map<string, U>(), byName = new Map<string, U[]>();
  // a record merged into another answers to its name and number, but the changes go to the record it was merged into
  const byId = new Map(all.map((u) => [u.id, u])), tgt = (u: U) => { let x = u; for (let n = 0; n < 10 && x.merged && byId.get(x.merged); n++) x = byId.get(x.merged)!; return x; };
  for (const u of all) { const t = tgt(u); if (u.ext && (!byExt.has(u.ext) || !u.merged)) byExt.set(u.ext, t); const k = u.name.replace(/\s+/g, " ").trim().toLowerCase(), l = byName.get(k) ?? byName.set(k, []).get(k)!; if (!l.includes(t)) l.push(t); }

  interface Plan { u: U | null; ext: string; name: string; sub: number | null; subName: string; rank: string; active: 0 | 1 | null; pm: boolean; start: string; areas: string | null; giveExt: boolean; what: string[]; proposed: string[] }
  /* Each suggested change has a kind; you can leave out a kind for everyone (skipFields) or any change for one person (skip[rowKey], "*" = all of theirs). */
  const kindOf = (w: string) => (w.startsWith("employee #") ? "ext" : w.startsWith("areas") ? "areas" : w.startsWith("made a project") ? "pm" : w.startsWith("start date") ? "start" : w.startsWith("name") ? "name" : w.startsWith("rank") ? "rank" : w.startsWith("company") ? "company" : "status");
  const offAll = new Set(Array.isArray(skipFields) ? skipFields.map(String) : []);
  let heldBack = 0;
  const claimed = new Set<number>();
  const plans: Plan[] = [], bad = new Map<string, number>(), seenIds = new Set<string>(); const bump = (k: string) => bad.set(k, (bad.get(k) ?? 0) + 1);
  /** A row's key for the duplicate choices: its employee number, or its name when it has none. */
  const rowKey = (ext: string, name: string) => (ext ? "#" + ext : "n:" + name.toLowerCase());
  const chosen = new Set<number>(); let chosenSame = 0, chosenSkip = 0;
  const badComp = new Map<string, number>(); let dupInFile = 0, protectedSkipped = 0;
  for (const r of rows) {
    const ext = pick(r, ID_COLS), name = pick(r, NAME_COLS).replace(/\s+/g, " ");
    if (!ext && !name) { bump("No employee number or name"); continue; }
    if (ext) { if (seenIds.has(ext)) { dupInFile++; continue; } seenIds.add(ext); }
    let u: U | null = ext ? byExt.get(ext) ?? null : null, giveExt = false;
    // a number nobody has yet: the one person with this name and no number is them (added without one); anyone else with the name is someone else
    if (!u && ext && name) { const free = (byName.get(name.toLowerCase()) ?? []).filter((x) => !x.ext && !x.merged && !claimed.has(x.id)); if (free.length === 1) { u = free[0]; claimed.add(u.id); giveExt = true; } }
    if (!u && !ext && name) { const m = byName.get(name.toLowerCase()); if (m && m.length === 1) u = m[0]; else if (m && m.length > 1 && matches[rowKey(ext, name)] == null) { bump("Name matches more than one person and has no employee number"); continue; } }
    // your choice for a person the file has that isn't matched by number: the same as someone already here, or skip them
    const pickd = matches[rowKey(ext, name)];
    if (!u && pickd === "skip") { chosenSkip++; continue; }
    if (!u && pickd != null && pickd !== "new" && byId.get(Number(pickd))) { u = tgt(byId.get(Number(pickd))!); chosen.add(u.id); chosenSame++; if (ext && u.ext !== ext) giveExt = true; }
    const compText = cols.company ? pick(r, COMP_COLS) : ""; let sub: number | null = null, subName = "";
    if (compText) { const c = compOf(compText); if (c) { sub = c.id; subName = c.name; } else badComp.set(compText, (badComp.get(compText) ?? 0) + 1); }
    let rank = cols.rank ? pick(r, RANK_COLS).replace(/\s+/g, " ").toUpperCase() : "";
    if (!rank && cols.title && (!u || !u.rank)) rank = TITLE_RANK[pick(r, TITLE_COLS).toLowerCase()] ?? ""; // a title only fills a rank that is empty
    if (!u && !sub && newCo) { sub = newCo.id; subName = newCo.name; }
    const active = cols.status ? statusOf(r) : null;
    const rawStart = (() => { for (const n of START_COLS) { const k = Object.keys(r).find((x) => x.trim().toLowerCase() === n); if (k && r[k] != null && text(r[k]) !== "") return r[k]; } return null; })();
    const start = rawStart != null ? parseDate(rawStart) ?? "" : "";
    const what: string[] = [], isPm = cols.title && pick(r, TITLE_COLS).toLowerCase() === "project manager";
    const areas = cols.area ? splitAreas(pick(r, AREA_COLS)).join(",") : null;
    if (u) {
      if (giveExt) what.push(u.ext ? `employee # ${u.ext} → ${ext}` : `employee # → ${ext}`);
      if (areas != null && areas && areas !== splitAreas(u.areas).join(",")) what.push(`areas: ${splitAreas(u.areas).join(", ") || "none"} → ${areas.replace(/,/g, ", ")}`);
      if (pmAdmin && isPm && !(u.role === "admin" && u.position === "PM")) what.push("made a project manager (full access)");
      if (start && start !== (u.start ?? "")) what.push(`start date: ${u.start || "none"} → ${start}`);
      if (updateNames && name && name !== u.name.replace(/\s+/g, " ").trim()) what.push(`name: ${u.name} → ${name}`);
      if (rank && rank !== (u.rank ?? "")) what.push(`rank: ${u.rank || "none"} → ${rank}`);
      if (sub != null && sub !== u.sub) { if (u.protectedLogin) protectedSkipped++; else what.push(`company → ${subName}`); }
      if (active != null && active !== u.active) { if (u.protectedLogin) protectedSkipped++; else what.push(active ? "turned back on (active)" : "dismissed (turned off)"); }
    } else if (!name) { bump("Not in the app and no name to add them with"); continue; }
    const off = Array.isArray(skip[rowKey(ext, name)]) ? (skip[rowKey(ext, name)] as unknown[]).map(String) : [];
    const kept = what.filter((x) => !offAll.has(kindOf(x)) && !off.includes("*") && !off.includes(kindOf(x))); heldBack += what.length - kept.length;
    plans.push({ u, ext, name, sub, subName, rank, active, pm: !!isPm, start, areas, giveExt, what: kept, proposed: what });
  }
  if (!plans.length) throw new HttpError(400, "No usable rows were found in the file");

  // optionally turn off active people (with an employee number) who are not in the file; admin and superintendent logins are never turned off
  const missing: { u: U; last: string | null }[] = [];
  if (turnOffMissing && cols.id) {
    const last = new Map((db.prepare("SELECT user_id AS uid, MAX(date) AS d FROM time_entries GROUP BY user_id").all() as unknown as { uid: number; d: string }[]).map((x) => [x.uid, x.d]));
    const seenTargets = new Set<number | undefined>([...[...seenIds].map((x) => byExt.get(x)?.id), ...chosen, ...[...claimed]]); // someone in the file under a merged record's number, or matched by you, is not missing
    for (const u of all) if (u.active && u.ext && !u.merged && !u.protectedLogin && !seenIds.has(u.ext) && !seenTargets.has(u.id)) missing.push({ u, last: last.get(u.id) ?? null });
  }
  const cutoff = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const missingRecent = missing.filter((m) => m.last && m.last >= cutoff);

  const changed = plans.filter((p) => p.u && p.what.length), fresh = plans.filter((p) => !p.u), unchanged = plans.filter((p) => p.u && !p.proposed.length).length; // (people whose changes you left out all count as held back, not as matching)
  const lastWorked = new Map((db.prepare("SELECT user_id AS uid, MAX(date) AS d, ROUND(SUM(hours), 1) AS h FROM time_entries GROUP BY user_id").all() as unknown as { uid: number; d: string; h: number }[]).map((x) => [x.uid, x]));
  const subName = new Map([...subs.values()].map((x) => [x.id, x.name]));
  const inFile = new Set(plans.filter((p) => p.u).map((p) => p.u!.id));
  const pool = all.filter((u) => !u.merged && !inFile.has(u.id) && !(u.ext && seenIds.has(u.ext)));
  const possibleAll = fresh.slice(0, 400).map((p) => { // (a first-time load of everyone is too many to compare; it checks the first 400)
    const cands = pool.map((u) => ({ u, s: Math.max(fuzzy(p.name, u.name), fuzzy(u.name, p.name)) })).filter((x) => x.s >= 55).sort((a, b) => b.s - a.s).slice(0, 4);
    return { key: rowKey(p.ext, p.name), ext: p.ext, name: p.name, company: p.subName, choice: matches[rowKey(p.ext, p.name)] ?? null,
      candidates: cands.map(({ u, s }) => ({ id: u.id, name: u.name, ext: u.ext || "", company: subName.get(u.sub ?? -1) ?? "", active: !!u.active, last: lastWorked.get(u.id)?.d ?? null, hours: lastWorked.get(u.id)?.h ?? 0, score: s })) };
  });
  const possible = possibleAll.filter((x) => x.candidates.length);
  // new people with no close name in the app: the Import page lists them too, to match by searching or to skip
  const notMatched = possibleAll.filter((x) => !x.candidates.length).slice(0, 150).map(({ key, ext, name, company }) => ({ key, ext, name, company }));
  // one person in the app can't be two people in the file
  const twice = new Map<number, string[]>();
  for (const p of plans) if (p.u) (twice.get(p.u.id) ?? twice.set(p.u.id, []).get(p.u.id)!).push(p.ext ? "#" + p.ext : p.name);
  for (const [id, ks] of twice) if (ks.length > 1 && chosen.has(id)) throw new HttpError(400, `${byId.get(id)?.name ?? "Someone"} is matched to more than one person in the file (${ks.join(", ")}). Pick someone else for one of them.`);
  // and the ones you already matched, so they can be changed back
  const matchedByYou = plans.filter((p) => p.u && chosen.has(p.u.id)).map((p) => ({ key: rowKey(p.ext, p.name), ext: p.ext, name: p.name, to: { id: p.u!.id, name: p.u!.name, ext: p.u!.ext || "" } }));
  const count = (needle: (w: string) => boolean) => changed.filter((p) => p.what.some(needle)).length;
  const summary = {
    rowsInFile: rows.length, usablePeople: plans.length, duplicatesInFile: dupInFile, columnsFound: Object.entries(cols).filter(([, v]) => v).map(([k]) => k),
    matched: plans.length - fresh.length, unchanged, willUpdate: changed.length,
    changes: { numbers: count((w) => w.startsWith("employee #")), areas: count((w) => w.startsWith("areas")), name: count((w) => w.startsWith("name")), rank: count((w) => w.startsWith("rank")), company: count((w) => w.startsWith("company")), terminated: count((w) => w.startsWith("dismissed")), reactivated: count((w) => w.startsWith("turned back")), projectManagers: count((w) => w.startsWith("made a project")), startDates: count((w) => w.startsWith("start date")) },
    pmAdmin, newProjectManagers: pmAdmin ? fresh.filter((p) => p.pm).length : 0,
    turnOffMissing, willTurnOff: missing.length, turnOffRecent: missingRecent.length,
    sampleTurnOff: missing.slice(0, 15).map((m) => ({ id: m.u.ext || "", name: m.u.name, last: m.last })),
    sampleTurnOffRecent: missingRecent.slice(0, 15).map((m) => ({ id: m.u.ext || "", name: m.u.name, last: m.last })),
    possibleDuplicates: possible.slice(0, 300), possibleCount: possible.length, notMatched, matchedByYou, chosenSame, chosenSkip,
    newPeople: fresh.length, willAddNew: addNew ? fresh.length : 0, protectedSkipped, unusable: [...bad].map(([reason, count]) => ({ reason, count })),
    unknownCompanies: [...badComp].map(([company, count]) => ({ company, count })),
    sampleChanged: changed.slice(0, 20).map((p) => ({ id: p.u!.ext || "", name: p.u!.name, what: p.what })),
    review: plans.filter((p) => p.u && p.proposed.length).slice(0, 3000).map((p) => ({ key: rowKey(p.ext, p.name), id: p.u!.ext || p.ext || "", name: p.u!.name, changes: p.proposed.map((t) => ({ kind: kindOf(t), text: t, on: p.what.includes(t) })) })),
    heldBack, skipFields: [...offAll],
    sampleNew: fresh.slice(0, 15).map((p) => ({ id: p.ext, name: p.name, company: p.subName, rank: p.rank, pm: pmAdmin && p.pm })),
  };
  if (dry) return { dry: true, addNew, ...summary };

  let updated = 0, added = 0, turnedOff = 0;
  const placeholder = hashPassword(crypto.randomBytes(24).toString("base64url"));
  const before = db.prepare("SELECT name, rank, subsidiary_id, active, start_date, external_id, areas, role, position, dismissed_at FROM users WHERE id = ?");
  const dismissDate = db.prepare("UPDATE users SET dismissed_at = CASE WHEN active = 0 THEN COALESCE(dismissed_at, ?) ELSE NULL END WHERE id = ?");
  const snap: { changed: { id: number; before: unknown; scope: unknown }[]; turnedOff: number[]; added: number[] } = { changed: [], turnedOff: [], added: [] };
  db.exec("BEGIN IMMEDIATE");
  try {
    const upd = db.prepare("UPDATE users SET name = ?, rank = ?, subsidiary_id = ?, active = ?, start_date = ?, areas = ?, external_id = ? WHERE id = ?");
    for (const p of changed) {
      const u = p.u!;
      snap.changed.push({ id: u.id, before: before.get(u.id), scope: db.prepare("SELECT subsidiary_id, codes FROM scopes WHERE user_id = ?").get(u.id) ?? null });
      const has = (k: string) => p.what.some((x) => kindOf(x) === k);
      upd.run(has("name") ? p.name || u.name : u.name, has("rank") ? p.rank || u.rank : u.rank, has("company") && !u.protectedLogin && p.sub != null ? p.sub : u.sub, has("status") && !u.protectedLogin && p.active != null ? p.active : u.active,
        has("start") ? p.start || u.start : u.start, has("areas") ? p.areas || u.areas || "" : u.areas || "", has("ext") && p.giveExt ? p.ext : u.ext, u.id); updated++;
      dismissDate.run(centralToday(), u.id);
      if (p.what.some((w) => w.startsWith("made a project"))) { db.prepare("DELETE FROM scopes WHERE user_id = ?").run(u.id); db.prepare("UPDATE users SET role = 'admin', position = 'PM' WHERE id = ?").run(u.id); }
    }
    if (missing.length) { const off = db.prepare("UPDATE users SET active = 0 WHERE id = ?"); for (const m of missing) { off.run(m.u.id); dismissDate.run(centralToday(), m.u.id); snap.turnedOff.push(m.u.id); turnedOff++; } }
    if (addNew) {
      const ins = db.prepare("INSERT INTO users (name, username, password_hash, role, position, active, subsidiary_id, external_id, rank, start_date, areas) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      const usernames = new Set<string>(); for (const u of db.prepare("SELECT username FROM users").all() as unknown as { username: string }[]) usernames.add(u.username);
      for (const p of fresh) {
        const username = uniqueUsername(p.name, usernames);
        const nid = Number(ins.run(p.name, username, placeholder, pmAdmin && p.pm ? "admin" : "employee", pmAdmin && p.pm ? "PM" : null, p.active === 0 ? 0 : 1, p.sub, p.ext || null, p.rank || null, p.start || null, p.areas || "").lastInsertRowid);
        snap.added.push(nid); dismissDate.run(centralToday(), nid); added++;
      }
    }
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_team_import', ?)").run(JSON.stringify({ at: new Date().toISOString(), by: req.user!.name, updated, added, turnedOff }));
    if (updated || added || turnedOff) db.prepare("INSERT INTO team_imports (by, file, summary, snapshot) VALUES (?, ?, ?, ?)").run(req.user!.name, (() => { try { return decodeURIComponent(String(req.headers["x-file-name"] || "")).slice(0, 200); } catch { return ""; } })(), JSON.stringify({ updated, added, turnedOff }), JSON.stringify(snap));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { dry: false, addNew, ...summary, updated, added, turnedOff };
})));

/** The updates made from a file, newest first; the newest one not yet reverted can be reverted. */
importTimeRouter.get("/team-history", handle((req) => {
  needAdmin(req, "import", "view");
  const rows = db.prepare("SELECT id, at, by, file, summary, reverted_at, reverted_by FROM team_imports ORDER BY id DESC LIMIT 15").all() as unknown as { id: number; at: string; by: string; file: string; summary: string; reverted_at: string | null; reverted_by: string | null }[];
  const next = rows.find((r) => !r.reverted_at)?.id ?? null;
  return rows.map((r) => ({ ...r, summary: JSON.parse(r.summary), canRevert: r.id === next }));
}));

/** Revert the last update from a file: everyone it changed gets back what they had (name, number, company, rank, status, start date, areas,
 *  login type), people it turned off are turned back on, and people it added are turned off (their records stay, with any time on them).
 *  Updates are reverted newest first, one at a time. */
importTimeRouter.post("/team-revert/:id", handle((req) => {
  needAdmin(req, "import", "edit");
  const id = Number(req.params.id), t = db.prepare("SELECT * FROM team_imports WHERE id = ?").get(id) as { id: number; snapshot: string; reverted_at: string | null } | undefined;
  if (!t) throw new HttpError(404, "That update isn't here");
  if (t.reverted_at) throw new HttpError(409, "That update was already reverted");
  const newer = db.prepare("SELECT 1 AS x FROM team_imports WHERE id > ? AND reverted_at IS NULL").get(id);
  if (newer) throw new HttpError(409, "Revert the newer update first (updates are reverted newest first)");
  const s = JSON.parse(t.snapshot) as { changed: { id: number; before: Record<string, unknown> | null; scope: { subsidiary_id: number; codes: string } | null }[]; turnedOff: number[]; added: number[] };
  const back = db.prepare("UPDATE users SET name = ?, rank = ?, subsidiary_id = ?, active = ?, start_date = ?, external_id = ?, areas = ?, role = ?, position = ?, dismissed_at = ? WHERE id = ?");
  let restored = 0, on = 0, off = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const c of s.changed) {
      const b = c.before; if (!b) continue;
      // the number goes back only if nobody else has taken it since
      const ext = b.external_id && db.prepare("SELECT 1 AS x FROM users WHERE external_id = ? AND id <> ? AND merged_into IS NULL").get(b.external_id as string, c.id) ? null : (b.external_id as string | null);
      back.run(b.name as string, (b.rank as string | null) ?? null, (b.subsidiary_id as number | null) ?? null, b.active as number, (b.start_date as string | null) ?? null, ext ?? null, (b.areas as string) ?? "", b.role as string, (b.position as string | null) ?? null, (b.dismissed_at as string | null) ?? null, c.id);
      if (c.scope && !db.prepare("SELECT 1 AS x FROM scopes WHERE user_id = ?").get(c.id)) db.prepare("INSERT INTO scopes (user_id, subsidiary_id, codes) VALUES (?, ?, ?)").run(c.id, c.scope.subsidiary_id, c.scope.codes);
      restored++;
    }
    for (const uid of s.turnedOff) on += Number(db.prepare("UPDATE users SET active = 1, dismissed_at = NULL WHERE id = ?").run(uid).changes);
    for (const uid of s.added) off += Number(db.prepare("UPDATE users SET active = 0 WHERE id = ?").run(uid).changes);
    db.prepare("UPDATE team_imports SET reverted_at = datetime('now'), reverted_by = ? WHERE id = ?").run(req.user!.name, id);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  logImport(req, "team", "undo", true, `Undid the team members load ${id}: ${plural(restored, "person", "people")} back as they were${on ? `, ${on} turned back on` : ""}${off ? `, ${off} added people turned off` : ""}`, `team:${id}`);
  return { ok: true, restored, turnedBackOn: on, addedTurnedOff: off };
}));

/** The latest time file imports (Payroll and Import show the last one). Before this log existed, only the last one's summary was kept. */
importTimeRouter.get("/time-history", handle((req) => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  const up = canTimeUpload(w.id);
  if (!up && (!unlimited(w) || (!can(w, "payroll") && !can(w, "import")))) throw new HttpError(403, "Needs Payroll or Import, every company");
  const rows = db.prepare("SELECT id, at, by, file, date_from AS dateFrom, date_to AS dateTo, summary, reverted_at, reverted_by FROM time_imports ORDER BY id DESC LIMIT 15").all() as unknown as { id: number; summary: string; reverted_at: string | null }[];
  const next = rows.find((r) => !r.reverted_at)?.id ?? null;
  const list = rows.map((r) => ({ ...r, summary: JSON.parse(r.summary), canRevert: r.id === next && (up || (unlimited(w) && can(w, "import", "edit"))) }));
  const meta = db.prepare("SELECT value FROM meta WHERE key = 'last_time_import'").get() as { value: string } | undefined;
  return { list, older: !list.length && meta ? JSON.parse(meta.value) : null };
}));

/** The import log: full reach + Import sees every kind; a login given only Upload time files sees the time files. Newest 500. */
importTimeRouter.get("/log", handle((req) => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  const all = unlimited(w) && can(w, "import"), up = canTimeUpload(w.id);
  if (!all && !up) throw new HttpError(403, deniedMessage("import", "view"));
  const kinds: Kind[] = all ? ["time", "jobs", "team"] : ["time"];
  type Row = { id: string; at: string; kind: Kind; act: string; ok: number; by: string; file: string; what: string; ref: string | null; undoneAt?: string | null; undoneBy?: string | null };
  const rows = (db.prepare(`SELECT id, at, kind, act, ok, by_name AS by, file, what, ref FROM import_log WHERE kind IN (${kinds.map(() => "?").join(",")}) ORDER BY id DESC LIMIT 500`).all(...kinds) as unknown as Row[])
    .map((r) => ({ ...r, id: "l" + r.id, file: r.file || "", by: r.by || "" }));
  for (const k of kinds.filter((x): x is "time" | "team" => x !== "jobs")) {
    const t = k === "time" ? "time_imports" : "team_imports";
    for (const r of db.prepare(`SELECT id, at, by, file, summary, reverted_at, reverted_by FROM ${t} ORDER BY id DESC LIMIT 300`).all() as { id: number; at: string; by: string | null; file: string | null; summary: string; reverted_at: string | null; reverted_by: string | null }[]) {
      const ref = `${k}:${r.id}`, hit = rows.find((x) => x.ref === ref && x.act === "load");
      if (hit) { hit.undoneAt = r.reverted_at; hit.undoneBy = r.reverted_by; continue; }
      let s: Record<string, unknown> = {}; try { s = JSON.parse(r.summary); } catch { /* blank */ }
      rows.push({ id: k + r.id, at: r.at, kind: k, act: "load", ok: 1, by: r.by || "", file: r.file || "", what: didText(k, s), ref, undoneAt: r.reverted_at, undoneBy: r.reverted_by });
    }
  }
  rows.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return { kinds, rows: rows.slice(0, 500) };
}));

/** Revert the last time import: the entries it added are deleted (a copy of each is kept, like any delete), the entries it replaced come
 *  back, entries it moved from
 *  a namesake go back to them, the job notes it added are removed, and people it created who have no time left are turned off.
 *  Imports are reverted newest first. */
importTimeRouter.post("/time-revert/:id", handle((req) => {
  const w = needTimeUp(req);
  const id = Number(req.params.id), t = db.prepare("SELECT * FROM time_imports WHERE id = ?").get(id) as { id: number; snapshot: string; reverted_at: string | null } | undefined;
  if (!t) throw new HttpError(404, "That import isn't here");
  if (t.reverted_at) throw new HttpError(409, "That import was already reverted");
  if (db.prepare("SELECT 1 AS x FROM time_imports WHERE id > ? AND reverted_at IS NULL").get(id)) throw new HttpError(409, "Revert the newer import first (imports are reverted newest first)");
  const s = JSON.parse(t.snapshot) as { added: number[]; moved: [number, number][]; notes: number[]; users: number[]; replaced?: number[] };
  let deleted = 0, movedBack = 0, notes = 0, off = 0, putBack = 0, already = 0; const notBack: string[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    const get = db.prepare("SELECT te.*, u.name AS employee, j.job_number AS job FROM time_entries te JOIN users u ON u.id = te.user_id JOIN jobs j ON j.id = te.job_id WHERE te.id = ?");
    const keep = db.prepare("INSERT INTO deleted_entries (entry_id, snapshot, deleted_by) VALUES (?, ?, ?)");
    for (const eid of s.added) {
      const row = get.get(eid) as { id: number } | undefined; if (!row) continue; // already deleted since
      keep.run(eid, JSON.stringify(row), `${w.name} (revert import)`);
      db.prepare("DELETE FROM time_entry_equipment WHERE time_entry_id = ?").run(eid);
      deleted += Number(db.prepare("DELETE FROM time_entries WHERE id = ?").run(eid).changes);
    }
    // the time it replaced, from the copies kept
    const teCols = new Set((db.prepare("PRAGMA table_info(time_entries)").all() as { name: string }[]).map((c) => c.name));
    const snapOf = db.prepare("SELECT id, snapshot FROM deleted_entries WHERE entry_id = ? AND restored_at IS NULL ORDER BY id DESC LIMIT 1");
    for (const eid of s.replaced ?? []) {
      const d = snapOf.get(eid) as { id: number; snapshot: string } | undefined; if (!d) continue;
      const o = JSON.parse(d.snapshot) as Record<string, unknown>, keys = Object.keys(o).filter((k) => teCols.has(k));
      try { db.prepare(`INSERT INTO time_entries (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...(keys.map((k) => o[k]) as (string | number | null)[])); db.prepare("UPDATE deleted_entries SET restored_at = datetime('now'), restored_by = ? WHERE id = ?").run(`${w.name} (revert import)`, d.id); putBack++; }
      catch (e) { // the same line entered again since (the dedupe index): fine; anything else is said, not hidden (the check-up, 2026-11-17)
        if (/UNIQUE constraint/i.test((e as Error).message)) already++; else { notBack.push(`${o.date ?? "?"} entry ${eid}`); console.error("Undoing an import: couldn't put back entry", eid, (e as Error).message); }
      }
    }
    for (const [eid, from] of s.moved) { try { movedBack += Number(db.prepare("UPDATE time_entries SET user_id = ? WHERE id = ?").run(from, eid).changes); } catch { /* the namesake has that entry again */ } }
    for (const nid of s.notes) notes += Number(db.prepare("DELETE FROM entry_notes WHERE id = ?").run(nid).changes);
    for (const uid of s.users) if (!db.prepare("SELECT 1 AS x FROM time_entries WHERE user_id = ? LIMIT 1").get(uid)) off += Number(db.prepare("UPDATE users SET active = 0 WHERE id = ?").run(uid).changes);
    db.prepare("UPDATE time_imports SET reverted_at = datetime('now'), reverted_by = ? WHERE id = ?").run(w.name, id);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  logImport(req, "time", "undo", true, `Undid the time load ${id}: ${plural(deleted, "time entry", "time entries")} taken out${movedBack ? `, ${movedBack} moved back` : ""}${putBack ? `, ${putBack} replaced entries put back` : ""}${notes ? `, ${plural(notes, "job note")} removed` : ""}`, `time:${id}`);
  return { ok: true, deleted, movedBack, notes, turnedOff: off, putBack, already, notBack };
}));

/** The current team as a file in the same layout the importer reads: change what you need and import it back. */
importTimeRouter.get("/team-export", (req, res) => {
  try {
    needAdmin(req, "import", "view");
    const rows = db.prepare(
      "SELECT u.external_id AS id, u.name, COALESCE(s.name, '') AS company, COALESCE(u.rank, '') AS rank, u.active FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id WHERE u.external_id IS NOT NULL AND u.merged_into IS NULL ORDER BY u.active DESC, u.name"
    ).all() as unknown as { id: string; name: string; company: string; rank: string; active: number }[];
    const ws = XLSX.utils.aoa_to_sheet([["Employee ID number", "Name", "Company", "Rank", "Termed"], ...rows.map((r) => [/^\d+$/.test(r.id) ? Number(r.id) : r.id, r.name, r.company, r.rank, r.active ? "No" : "Yes"])]);
    ws["!cols"] = [{ wch: 18 }, { wch: 32 }, { wch: 30 }, { wch: 10 }, { wch: 9 }];
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "Team");
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"); res.setHeader("Content-Disposition", "attachment; filename=team-members.xlsx");
    res.send(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer);
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
});
