import express, { Router, Request, Response } from "express";
import * as XLSX from "xlsx";
import { db } from "../db";
import { whoIs, isArchitect, canLegal, legalUsers, setLegalUsers, Who, can } from "../access";
import { logAccess } from "../accessLog";
import { HttpError, centralToday } from "../shared";
import { addDocRoutes, DocError } from "../docFiles";
import { RULES } from "../rules";

/*
  Legal (the owner, 2026-11-16: "a new subsidiary called legal that has all of the stuff that safety currently has plus this stuff"): a
  company on Choose a company with Safety's pages (Incident Reports, Daily Safety Audits, JSAs: the same records) plus:
    - Injury rates (OSHA 300): every injury case, put in its OSHA 300 column, with the treatment ticked; the rulebook (oshaRule, 29 CFR
      1904.7) says what the rule makes it, and a case the rule says is recordable but is marked otherwise is flagged to settle. Rates
      (TRIR, DART, lost time, severity) per OSHA log from the hours worked: time in the dashboard by the employee's company, unless the
      official OSHA hours were typed in for that company and month (legal_hours).
    - Corrective actions: what was promised after an incident or finding, who owns it, the due date, when it was done and the proof
      (files on it), with on-time and overdue counts.
  WHO: only the logins it is given to ("only people that it is specifically given to. Like right now, Glen is the only person"), plus the
  Architect, who gives and takes it (meta legal_users, access.ts canLegal). Not every full-access login. Every change is logged with the
  value before and after (legal_changes); nothing is erased (removed_at).
  The safety workbook (Bobcat_Executive_SRC_Dashboard...xlsx) loads its injury cases and corrective actions by an upload (facts only: the
  analyst notes are left in the workbook).
*/
export const legalRouter = Router();
db.exec(`
  CREATE TABLE IF NOT EXISTS legal_injuries (
    id INTEGER PRIMARY KEY AUTOINCREMENT, subsidiary_id INTEGER, case_date TEXT, user_id INTEGER, emp_name TEXT, emp_ext TEXT, job_title TEXT,
    incident_id INTEGER, place TEXT, what TEXT, treatments TEXT NOT NULL DEFAULT '[]', died INTEGER NOT NULL DEFAULT 0,
    days_away INTEGER NOT NULL DEFAULT 0, days_restricted INTEGER NOT NULL DEFAULT 0, classification TEXT, privacy INTEGER NOT NULL DEFAULT 0,
    decided_by TEXT, decided_note TEXT, source_ref TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), created_by TEXT, updated_at TEXT, updated_by TEXT, removed_at TEXT, removed_by TEXT
  );
  CREATE TABLE IF NOT EXISTS legal_hours (
    log TEXT NOT NULL, month TEXT NOT NULL, hours REAL NOT NULL, source TEXT, set_by TEXT, set_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (log, month)
  );
  CREATE TABLE IF NOT EXISTS legal_cas (
    id INTEGER PRIMARY KEY AUTOINCREMENT, source_type TEXT, source_ref TEXT, event_date TEXT, subsidiary_id INTEGER, who TEXT, emp_ext TEXT,
    action_type TEXT, action TEXT, owner TEXT, due_date TEXT, done_date TEXT, evidence TEXT, verified TEXT NOT NULL DEFAULT 'asserted', notes TEXT, wb_ref TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), created_by TEXT, updated_at TEXT, updated_by TEXT, removed_at TEXT, removed_by TEXT
  );
  CREATE TABLE IF NOT EXISTS legal_ca_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ca_id INTEGER NOT NULL REFERENCES legal_cas(id), name TEXT NOT NULL, stored TEXT NOT NULL, size INTEGER NOT NULL,
    uploaded_by TEXT, uploaded_at TEXT NOT NULL DEFAULT (datetime('now')), removed_at TEXT, removed_by TEXT
  );
  CREATE TABLE IF NOT EXISTS legal_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, rec_id INTEGER NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')), by_name TEXT, changes TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_legal_changes ON legal_changes(kind, rec_id);
`);
try { db.exec("ALTER TABLE legal_cas ADD COLUMN incident_id INTEGER"); } catch { /* there already */ }

const handle = (fn: (req: Request, res: Response) => unknown) => (req: Request, res: Response) => {
  try { const out = fn(req, res); if (!res.headersSent) res.json(out ?? { ok: true }); }
  catch (e) {
    const err = e as { status?: number; message?: string };
    if (typeof err?.status === "number") return res.status(err.status).json({ error: err.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
/** a login Legal was given to (or the Architect) */
const who = (req: Request): Who => {
  const w = whoIs(req.user!.id);
  if (!w || !canLegal(w.id)) throw new HttpError(403, "Legal is only for the people the owner gives it to.");
  return w;
};
const architect = (req: Request) => { const w = who(req); if (!isArchitect(w.id)) throw new HttpError(403, "Only the Architect can change who opens Legal."); return w; };
const str = (v: unknown, n = 400) => { const s = String(v ?? "").trim(); return s ? s.slice(0, n) : null; };
const ymd = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? "")) ? String(v) : null);
const int = (v: unknown) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n > 0 ? Math.min(n, 9999) : 0; };
const today = centralToday; // (Central, daylight time too: the check-up, 2026-11-17)

/* ---- companies and OSHA logs: each legal entity keeps its own 300 log. Bobcat Contracting, LLC is Pipeline + Poly Distribution. ---- */
const SPECIAL = /^(fleet|safety|oqs|legal)$/i;
const LOG_OF: [RegExp, string, string][] = [
  [/^(pipeline|poly distribution)$/i, "contracting", "Bobcat Contracting, LLC"], [/^crane$/i, "crane", "Bobcat Crane LLC"],
  [/^us ?hydro ?x$/i, "hydrox", "US Hydro X LLC"], [/electrical/i, "ei", "Bobcat Electrical & Instrumentation LLC"],
];
type Co = { id: number; name: string; log: string; logName: string };
const companies = (): Co[] => (db.prepare("SELECT id, name FROM subsidiaries WHERE active = 1 ORDER BY name").all() as { id: number; name: string }[])
  .filter((c) => !SPECIAL.test(c.name)).map((c) => { const l = LOG_OF.find(([re]) => re.test(c.name)); return { ...c, log: l ? l[1] : `co${c.id}`, logName: l ? l[2] : c.name }; });
const coOk = (v: unknown) => { const id = Number(v); return companies().some((c) => c.id === id) ? id : null; };

/* ---- who can open Legal: the Architect gives it or takes it away; each change goes on the person's History ---- */
const LOGINS = "active = 1 AND merged_into IS NULL AND COALESCE(login_off, 0) = 0 AND (COALESCE(mfa_on, 0) = 1 OR COALESCE(ms_email, '') <> '')";
legalRouter.get("/people", handle((req) => {
  architect(req);
  const given = new Set(legalUsers());
  const all = db.prepare(`SELECT id, name FROM users WHERE ${LOGINS} ORDER BY name`).all() as { id: number; name: string }[];
  return { given: all.filter((u) => given.has(u.id)), logins: all.filter((u) => !given.has(u.id) && !isArchitect(u.id)) };
}));
legalRouter.put("/people", handle((req) => {
  const w = architect(req), id = Number(req.body?.id), give = req.body?.give === true;
  const u = db.prepare(`SELECT id, name FROM users WHERE id = ? AND ${LOGINS}`).get(id) as { id: number; name: string } | undefined;
  if (!u) throw new HttpError(404, "That login isn't here (or is turned off).");
  const now = legalUsers(), has = now.includes(u.id);
  if (give === has) return { ok: true };
  setLegalUsers(give ? [...now, u.id] : now.filter((x) => x !== u.id));
  logAccess({ id: w.id, name: w.name }, u.id, "Legal", give ? "Can open Legal (given by the Architect)" : "Legal taken away (by the Architect)");
  return { ok: true };
}));

/* ---- pickers: employees (every company) and the dashboard's incident reports ---- */
legalRouter.get("/employees", handle((req) => {
  who(req); const q = String(req.query.q ?? "").trim(); if (q.length < 2) return [];
  return /^\d+$/.test(q)
    ? db.prepare("SELECT u.id, u.name, u.external_id AS ext, u.subsidiary_id AS c, s.name AS comp, u.active FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id WHERE u.merged_into IS NULL AND u.external_id LIKE ? ORDER BY u.external_id = ? DESC, u.active DESC LIMIT 12").all(q + "%", q)
    : db.prepare("SELECT u.id, u.name, u.external_id AS ext, u.subsidiary_id AS c, s.name AS comp, u.active FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id WHERE u.merged_into IS NULL AND u.name LIKE ? ORDER BY u.active DESC, u.name LIMIT 12").all(`%${q}%`);
}));
legalRouter.get("/incidents", handle((req) => {
  who(req); const q = String(req.query.q ?? "").trim();
  return db.prepare(`SELECT id, incident_date AS date, emp_name AS emp, substr(COALESCE(description, ''), 1, 140) AS what FROM incidents
    WHERE (? = '' OR emp_name LIKE ? OR description LIKE ? OR incident_date LIKE ?) ORDER BY incident_date DESC, id DESC LIMIT 15`).all(q, `%${q}%`, `%${q}%`, `${q}%`);
}));

/* ---- the change log: [[field, before, after]] for every save ---- */
const logChange = (kind: string, id: number, by: string, ch: [string, unknown, unknown][]) => {
  if (ch.length) db.prepare("INSERT INTO legal_changes (kind, rec_id, by_name, changes) VALUES (?, ?, ?, ?)").run(kind, id, by, JSON.stringify(ch.map(([f, a, b]) => [f, a ?? "", b ?? ""])));
};
/** a saved value in words for the History (company names, the OSHA column, the treatment ticked, Yes/No) */
const words = (k: string, v: unknown): unknown => {
  if (v == null || v === "") return "";
  if (k === "subsidiary_id") return (db.prepare("SELECT name FROM subsidiaries WHERE id = ?").get(Number(v)) as { name: string } | undefined)?.name ?? v;
  if (k === "classification") return RULES.oshaClass(v)?.l ?? v;
  if (k === "treatments") { let t: string[] = []; try { t = JSON.parse(String(v)); } catch { /* none */ } return t.map((x) => RULES.OSHA_TREATMENTS.find((o) => o.k === x)?.l ?? x).join("; "); }
  if (k === "died" || k === "privacy" || k === "closed") return Number(v) ? "Yes" : "No";
  if (k === "incident_id") return `Incident report #${v}`;
  if (k === "user_id") return (db.prepare("SELECT name FROM users WHERE id = ?").get(Number(v)) as { name: string } | undefined)?.name ?? v;
  if (k === "verified") return ({ asserted: "Said to be done (no proof yet)", evidenced: "Proof on file", verified: "Checked that it worked" } as Record<string, string>)[String(v)] ?? v;
  return v;
};
const diff = (labels: Record<string, string>, a: Record<string, unknown> | null, b: Record<string, unknown>) =>
  Object.keys(labels).filter((k) => String(a?.[k] ?? "") !== String(b[k] ?? "") && !(a == null && (b[k] === 0 || b[k] === "[]")))
    .map((k) => [labels[k], words(k, a?.[k]), words(k, b[k])] as [string, unknown, unknown]);
const history = (kind: string, id: number) => (db.prepare("SELECT at, by_name AS by, changes FROM legal_changes WHERE kind = ? AND rec_id = ? ORDER BY id DESC").all(kind, id) as { at: string; by: string; changes: string }[])
  .map((r) => ({ ...r, changes: JSON.parse(r.changes || "[]") }));

/* ---- injury cases ---- */
const TREAT = new Set(RULES.OSHA_TREATMENTS.map((t) => t.k)), CLASS = new Set(RULES.OSHA_CLASSES.map((c) => c.k));
const INJ_LABEL: Record<string, string> = { subsidiary_id: "Company", case_date: "Date", user_id: "Employee (login)", emp_name: "Employee", emp_ext: "Employee #",
  job_title: "Job title", incident_id: "Incident report", place: "Where", what: "What happened and the treatment", treatments: "Treatment ticked", died: "Died",
  days_away: "Days away", days_restricted: "Days restricted or transferred", classification: "OSHA 300 column", privacy: "Privacy case", decided_by: "Decided by", decided_note: "Why" };
const injFields = (b: Record<string, unknown>) => {
  const t = Array.isArray(b.treatments) ? [...new Set((b.treatments as unknown[]).map(String).filter((k) => TREAT.has(k)))] : [];
  const cls = String(b.classification ?? ""), uid = Number(b.user_id) || null;
  const o = {
    subsidiary_id: coOk(b.subsidiary_id), case_date: ymd(b.case_date), user_id: uid && db.prepare("SELECT 1 AS x FROM users WHERE id = ?").get(uid) ? uid : null,
    emp_name: str(b.emp_name, 120), emp_ext: str(b.emp_ext, 20), job_title: str(b.job_title, 120),
    incident_id: Number(b.incident_id) && db.prepare("SELECT 1 AS x FROM incidents WHERE id = ?").get(Number(b.incident_id)) ? Number(b.incident_id) : null,
    place: str(b.place, 300), what: str(b.what, 4000), treatments: JSON.stringify(t), died: b.died === true || b.died === 1 ? 1 : 0,
    days_away: Math.min(int(b.days_away), 180), days_restricted: Math.min(int(b.days_restricted), 180), // (OSHA caps the count at 180 days)
    classification: CLASS.has(cls) ? cls : null, privacy: b.privacy === true || b.privacy === 1 ? 1 : 0, decided_by: str(b.decided_by, 120), decided_note: str(b.decided_note, 2000),
  };
  if (!o.case_date) throw new HttpError(400, "Enter the date of the injury");
  if (!o.emp_name) throw new HttpError(400, "Enter the employee");
  if (!o.subsidiary_id) throw new HttpError(400, "Pick the company (its OSHA log)");
  return o;
};
const injRow = (r: Record<string, any>): Record<string, any> => ({ ...r, treatments: (() => { try { return JSON.parse(r.treatments || "[]"); } catch { return []; } })() });
legalRouter.get("/injuries", handle((req) => {
  who(req);
  const rows = (db.prepare(`SELECT l.*, s.name AS company, i.incident_date AS inc_date FROM legal_injuries l LEFT JOIN subsidiaries s ON s.id = l.subsidiary_id
    LEFT JOIN incidents i ON i.id = l.incident_id WHERE l.removed_at IS NULL ORDER BY l.case_date DESC, l.id DESC`).all() as Record<string, any>[]).map(injRow);
  return { injuries: rows, companies: companies() };
}));
legalRouter.get("/injuries/:id(\\d+)/history", handle((req) => { who(req); return history("injury", Number(req.params.id)); }));
legalRouter.post("/injuries", handle((req) => {
  const w = who(req), o = injFields(req.body ?? {});
  const id = Number(db.prepare(`INSERT INTO legal_injuries (${Object.keys(o).join(", ")}, created_by) VALUES (${Object.keys(o).map(() => "?").join(", ")}, ?)`).run(...Object.values(o), w.name).lastInsertRowid);
  logChange("injury", id, w.name, diff(INJ_LABEL, null, o));
  return { id };
}));
legalRouter.put("/injuries/:id(\\d+)", handle((req) => {
  const w = who(req), id = Number(req.params.id);
  const before = db.prepare("SELECT * FROM legal_injuries WHERE id = ? AND removed_at IS NULL").get(id) as Record<string, unknown> | undefined;
  if (!before) throw new HttpError(404, "That injury case isn't here any more.");
  const o = injFields(req.body ?? {}), ch = diff(INJ_LABEL, before, o);
  if (!ch.length) return { ok: true };
  db.prepare(`UPDATE legal_injuries SET ${Object.keys(o).map((k) => `${k} = ?`).join(", ")}, updated_at = datetime('now'), updated_by = ? WHERE id = ?`).run(...Object.values(o), w.name, id);
  logChange("injury", id, w.name, ch);
  return { ok: true };
}));
legalRouter.post("/injuries/:id(\\d+)/remove", handle((req) => {
  const w = who(req), id = Number(req.params.id);
  const r = db.prepare("UPDATE legal_injuries SET removed_at = datetime('now'), removed_by = ? WHERE id = ? AND removed_at IS NULL").run(w.name, id);
  if (!r.changes) throw new HttpError(404, "That injury case isn't here any more.");
  logChange("injury", id, w.name, [["Removed", "", "Removed (kept, can be put back)"]]);
  return { ok: true };
}));
legalRouter.get("/injuries/removed", handle((req) => { who(req); return db.prepare("SELECT id, case_date, emp_name, removed_at, removed_by FROM legal_injuries WHERE removed_at IS NOT NULL ORDER BY removed_at DESC").all(); }));
legalRouter.post("/injuries/:id(\\d+)/restore", handle((req) => {
  const w = who(req), id = Number(req.params.id);
  if (!db.prepare("UPDATE legal_injuries SET removed_at = NULL, removed_by = NULL WHERE id = ? AND removed_at IS NOT NULL").run(id).changes) throw new HttpError(404, "Nothing to put back.");
  logChange("injury", id, w.name, [["Removed", "Removed", "Put back"]]);
  return { ok: true };
}));

/* ---- incident reports -> Legal (the owner, 2026-11-16, step 1: "tie it to incident reports"): an incident report with an injury
   (First aid by a physician, Beyond first aid, or Medical attention needed = Yes) gets an injury case in Legal by itself, "to classify",
   when it's saved; a case already there for the same person within 3 days (typed in, or loaded from the workbook) is linked instead of
   doubled. A case once made is never changed by the report afterwards (Legal's decisions stand). Corrective actions can point at a report. ---- */
const INJ_CLASSES = ["FA Only by Physician", "Beyond FA Only"];
const normName = (s: unknown) => String(s ?? "").toLowerCase().replace(/\(.*?\)/g, " ").replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
const dayGap = (a: string, b: string) => Math.abs(new Date(a + "T00:00:00Z").getTime() - new Date(b + "T00:00:00Z").getTime()) / 864e5;
/** a case for the same person within 3 days (not removed): by login, or by name */
const sameCase = (p: { user_id?: number | null; emp_name?: string | null; case_date: string }, not?: (r: Record<string, any>) => boolean) =>
  (db.prepare("SELECT * FROM legal_injuries WHERE removed_at IS NULL AND case_date BETWEEN date(?, '-3 days') AND date(?, '+3 days')").all(p.case_date, p.case_date) as Record<string, any>[])
    .filter((r) => (!not || !not(r)) && ((p.user_id && r.user_id === p.user_id) || (normName(p.emp_name) && normName(r.emp_name) === normName(p.emp_name))))
    .sort((a, b) => dayGap(a.case_date, p.case_date) - dayGap(b.case_date, p.case_date))[0] ?? null;
/** called after an incident report is saved (incidents.ts); never throws (the report's save comes first) */
export function injuryFromIncident(incId: number, by: string) {
  try {
    const r = db.prepare("SELECT id, incident_date, emp_no, emp_name, emp_position, location, description, medical_needed, medical_where, classes, status FROM incidents WHERE id = ?").get(incId) as Record<string, any> | undefined;
    if (!r || r.status === "void" || !r.incident_date) return;
    let cls: string[] = []; try { cls = JSON.parse(r.classes || "[]"); } catch { /* none */ }
    if (!cls.some((c) => INJ_CLASSES.includes(c)) && r.medical_needed !== "yes") return;
    if (db.prepare("SELECT 1 AS x FROM legal_injuries WHERE incident_id = ?").get(incId)) return; // (already made or linked, even if removed since)
    const u = (r.emp_no ? db.prepare("SELECT id, name, subsidiary_id AS c FROM users WHERE external_id = ? AND merged_into IS NULL ORDER BY active DESC").get(String(r.emp_no)) : null) as { id: number; name: string; c: number } | null;
    const p = { user_id: u?.id ?? null, emp_name: r.emp_name || u?.name || "", case_date: r.incident_date as string };
    const had = sameCase(p, (x) => !!x.incident_id);
    if (had) {
      db.prepare("UPDATE legal_injuries SET incident_id = ?, updated_at = datetime('now'), updated_by = ? WHERE id = ?").run(incId, by, had.id);
      logChange("injury", had.id, by, [["Incident report", "", `Linked to incident report #${incId} (same person, ${had.case_date === r.incident_date ? "same day" : "within 3 days"})`]]);
      return;
    }
    const what = [r.description, r.medical_where ? `Medical: ${r.medical_where}` : "", cls.length ? `Ticked on the report: ${cls.join(", ")}` : ""].filter(Boolean).join("\n").slice(0, 4000);
    const id = Number(db.prepare(`INSERT INTO legal_injuries (subsidiary_id, case_date, user_id, emp_name, emp_ext, job_title, incident_id, place, what, treatments, classification, source_ref, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`).run(coOk(u?.c) ?? null, r.incident_date, u?.id ?? null, p.emp_name || "(no name on the report)", r.emp_no || null, r.emp_position || null, incId,
      r.location || null, what || null, JSON.stringify(cls.includes("Beyond FA Only") ? ["otherTreat"] : []), `Incident report #${incId}`, `${by} (from the incident report)`).lastInsertRowid);
    logChange("injury", id, by, [["Made from the incident report", "", `#${incId}: to classify`]]);
  } catch (e) { console.log(`Legal: couldn't make the injury case for incident report #${incId}: ${(e as Error).message}`); }
}
/* once: the 2026 incident reports already in (meta legal_incidents_2026; later ones are made as they're saved) */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'legal_incidents_2026'").get()) {
  const ids = (db.prepare("SELECT id FROM incidents WHERE incident_date >= '2026-01-01' ORDER BY incident_date, id").all() as { id: number }[]).map((r) => r.id);
  for (const id of ids) injuryFromIncident(id, "Dashboard");
  const n = (db.prepare("SELECT COUNT(*) AS n FROM legal_injuries WHERE source_ref LIKE 'Incident report #%'").get() as { n: number }).n;
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('legal_incidents_2026', ?)").run(JSON.stringify({ at: new Date().toISOString(), reports: ids.length, cases: n }));
  console.log(`Legal: ${n} injury case(s) made from the 2026 incident reports (${ids.length} reports looked at)`);
}
/** an incident report's Legal side: its injury case and corrective actions (only for Legal's people) */
legalRouter.get("/for-incident/:id(\\d+)", handle((req) => {
  who(req); const id = Number(req.params.id);
  const inj = db.prepare("SELECT id, case_date, emp_name, classification, treatments, died, days_away, days_restricted FROM legal_injuries WHERE incident_id = ? AND removed_at IS NULL").get(id) as Record<string, any> | undefined;
  const cas = db.prepare("SELECT id, action, action_type, owner, due_date, done_date, verified, evidence, (SELECT COUNT(*) FROM legal_ca_files f WHERE f.ca_id = a.id AND f.removed_at IS NULL) AS files FROM legal_cas a WHERE incident_id = ? AND removed_at IS NULL ORDER BY id").all(id);
  const claims = db.prepare("SELECT id, dol, claimant, status, next_date, closed FROM legal_claims WHERE incident_id = ? AND removed_at IS NULL ORDER BY id").all(id);
  return { injury: inj ? injRow(inj) : null, cas, claims, today: today() };
}));

/* ---- hours (the owner, 2026-11-16: the dashboard doesn't have a full year of time for every company yet, "we should be updating that soon"):
   each OSHA log's official hours for a month (the OSHA records: typed in, or loaded from the safety workbook's Input-Lagging tab) come
   first; a month without them uses the time in the dashboard for that log's companies (by the employee's company); a month with
   neither has no hours and is called out on the page. The Pipeline / Poly lines under Bobcat Contracting can only use dashboard time. ---- */
const mAdd = (m: string, n: number) => { const d = new Date(m + "-01T00:00:00Z"); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 7); };
const timeHours = (from: string, to: string) => {
  const out = new Map<string, number>(); // "<company id>|<YYYY-MM>" -> hours
  for (const r of db.prepare(`SELECT u.subsidiary_id AS c, substr(te.date, 1, 7) AS m, SUM(te.hours) AS h FROM time_entries te JOIN users u ON u.id = te.user_id
      WHERE te.date BETWEEN ? AND ? GROUP BY 1, 2`).all(from + "-01", to + "-31") as { c: number; m: string; h: number }[]) out.set(`${r.c}|${r.m}`, r.h || 0);
  return out;
};
const oshaHours = (from: string, to: string) => new Map((db.prepare("SELECT log, month AS m, hours AS h, source, set_by AS by FROM legal_hours WHERE month BETWEEN ? AND ?").all(from, to) as { log: string; m: string; h: number; source: string; by: string }[])
  .map((r) => [`${r.log}|${r.m}`, r]));
const LOG_ORDER = ["contracting", "crane", "hydrox", "ei"], logPos = (l: string) => (LOG_ORDER.indexOf(l) + 1 || 99);
/** the OSHA logs, each with its dashboard companies */
const logsOf = () => { const cos = companies(); return [...new Set(cos.map((c) => c.log))].sort((a, b) => logPos(a) - logPos(b)).map((log) => ({ log, name: cos.find((c) => c.log === log)!.logName, cos: cos.filter((c) => c.log === log) })); };
const logTime = (t: Map<string, number>, cos: Co[], m: string) => cos.reduce((a, c) => a + (t.get(`${c.id}|${m}`) || 0), 0);
legalRouter.get("/hours", handle((req) => {
  who(req); const y = /^\d{4}$/.test(String(req.query.year)) ? String(req.query.year) : today().slice(0, 4);
  const t = timeHours(`${y}-01`, `${y}-12`), o = oshaHours(`${y}-01`, `${y}-12`), months = Array.from({ length: 12 }, (_, i) => `${y}-${String(i + 1).padStart(2, "0")}`);
  return { year: y, months, logs: logsOf().map((l) => ({ log: l.log, name: l.name, cells: months.map((m) => { const x = o.get(`${l.log}|${m}`); return { m, time: Math.round(logTime(t, l.cos, m)), osha: x?.h ?? null, source: x?.source ?? "" }; }) })) };
}));
/** set (or clear) a log's OSHA hours for a month; logged. Returns whether it changed. */
const setOsha = (log: string, m: string, h: number | null, by: string, source: string) => {
  const before = db.prepare("SELECT hours FROM legal_hours WHERE log = ? AND month = ?").get(log, m) as { hours: number } | undefined;
  if ((before?.hours ?? null) === h) return false;
  if (h == null) db.prepare("DELETE FROM legal_hours WHERE log = ? AND month = ?").run(log, m); // (the dashboard's time is used again; the change is logged)
  else db.prepare("INSERT OR REPLACE INTO legal_hours (log, month, hours, source, set_by) VALUES (?, ?, ?, ?, ?)").run(log, m, h, source, by);
  const name = logsOf().find((l) => l.log === log)?.name ?? log;
  logChange("hours", logPos(log), by, [[`OSHA hours, ${name}, ${m}`, before?.hours ?? "(none: dashboard time)", h ?? "(none: dashboard time)"]]);
  return true;
};
legalRouter.put("/hours", handle((req) => {
  const w = who(req), list = Array.isArray(req.body?.cells) ? req.body.cells : [], logs = new Set(logsOf().map((l) => l.log));
  let n = 0;
  for (const x of list.slice(0, 600)) {
    const log = String(x?.log ?? ""), m = /^\d{4}-\d{2}$/.test(String(x?.m)) ? String(x.m) : null; if (!logs.has(log) || !m) continue;
    const h = x.hours === null || x.hours === "" ? null : Number(x.hours);
    if (h != null && (!Number.isFinite(h) || h < 0 || h > 5e6)) throw new HttpError(400, `${m}: hours must be a number`);
    if (setOsha(log, m, h, w.name, "typed")) n++;
  }
  return { ok: true, changed: n };
}));

/* ---- rates per OSHA log, for the year to date and the 12 months ending with the month picked ---- */
type Tot = { hours: number; osha: number; timeM: number; missing: string[]; rec: number; dart: number; lost: number; days: number; rule: number; deaths: number };
const zero = (): Tot => ({ hours: 0, osha: 0, timeM: 0, missing: [], rec: 0, dart: 0, lost: 0, days: 0, rule: 0, deaths: 0 });
const rate = (n: number, h: number) => (h > 0 ? Math.round((n * 200000 / h) * 100) / 100 : null);
const rates = (t: Tot) => ({ ...t, hours: Math.round(t.hours), trir: rate(t.rec, t.hours), dartRate: rate(t.dart, t.hours), ltir: rate(t.lost, t.hours), severity: rate(t.days, t.hours), ruleTrir: rate(t.rule, t.hours), perOne: rate(1, t.hours) });
legalRouter.get("/rates", handle((req) => { who(req); return ratesFor(/^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : today().slice(0, 7)); }));
function ratesFor(month: string) {
  const win = { ytd: [month.slice(0, 4) + "-01", month], r12: [mAdd(month, -11), month] } as Record<string, [string, string]>;
  const from = win.r12[0] < win.ytd[0] ? win.r12[0] : win.ytd[0], t = timeHours(from, month), o = oshaHours(from, month);
  const cases = (db.prepare("SELECT subsidiary_id AS c, case_date AS d, treatments, died, days_away, days_restricted, classification FROM legal_injuries WHERE removed_at IS NULL AND case_date IS NOT NULL").all() as Record<string, any>[]).map(injRow);
  const count = (x: Tot, ids: number[], f: string, to: string) => {
    for (const r of cases.filter((r) => ids.includes(r.c) && r.d.slice(0, 7) >= f && r.d.slice(0, 7) <= to)) {
      const cl = RULES.oshaClass(r.classification);
      if (cl?.rec) { x.rec++; if (cl.dart) x.dart++; if (cl.k === "days_away" || cl.k === "death") x.lost++; if (cl.k === "death") x.deaths++; x.days += (r.days_away || 0) + (r.days_restricted || 0); }
      if (cl?.rec || RULES.oshaGap(r)) x.rule++;
    }
    return x;
  };
  /** a log: OSHA hours where there are some, else its companies' dashboard time, else a missing month */
  const logTot = (log: string, cos: Co[], f: string, to: string) => {
    const x = zero();
    for (let m = f; m <= to; m = mAdd(m, 1)) { const h = o.get(`${log}|${m}`); const tt = logTime(t, cos, m); if (h) { x.hours += h.h; x.osha++; } else if (tt > 0) { x.hours += tt; x.timeM++; } else x.missing.push(m); }
    return count(x, cos.map((c) => c.id), f, to);
  };
  /** one dashboard company (the Pipeline / Poly lines): its dashboard time only */
  const coTot = (c: Co, f: string, to: string) => { const x = zero(); for (let m = f; m <= to; m = mAdd(m, 1)) { const tt = t.get(`${c.id}|${m}`) || 0; if (tt > 0) { x.hours += tt; x.timeM++; } else x.missing.push(m); } return count(x, [c.id], f, to); };
  const logs = logsOf().map((l) => ({ log: l.log, name: l.name,
    ytd: rates(logTot(l.log, l.cos, ...win.ytd)), r12: rates(logTot(l.log, l.cos, ...win.r12)),
    companies: l.cos.length > 1 ? l.cos.map((c) => ({ id: c.id, name: c.name, ytd: rates(coTot(c, ...win.ytd)), r12: rates(coTot(c, ...win.r12)) })) : [] }));
  const all = (k: "ytd" | "r12") => logs.reduce((a, l) => { const x = l[k]; a.hours += x.hours; a.osha += x.osha; a.timeM += x.timeM; // (no missing months on the total: E&I stopping is not a gap)
    for (const f of ["rec", "dart", "lost", "days", "rule", "deaths"] as const) a[f] += x[f]; return a; }, zero());
  return { month, windows: win, logs, all: { ytd: rates(all("ytd")), r12: rates(all("r12")) } };
}

/* ---- Legal Home (the owner, 2026-11-16: "add some charts and graphs and make a Legal Home page"): the counts to act on, the rates, and
   the incident reports' last 12 months by month, cause, division and fault (the Safety review), injury cases by month, corrective
   actions by status. Counts only. ---- */
legalRouter.get("/home", handle((req) => {
  who(req);
  const t = today(), from = mAdd(t.slice(0, 7), -11) + "-01", year = t.slice(0, 4);
  const inc = db.prepare("SELECT incident_date AS d, status, classes, division, cause, fault FROM incidents WHERE status <> 'void' AND incident_date >= ?").all(from) as Record<string, any>[];
  const tally = (rows: Record<string, any>[], k: string, blank: string) => { const m = new Map<string, number>(); for (const r of rows) { const v = String(r[k] || "").trim() || blank; m.set(v, (m.get(v) || 0) + 1); } return [...m].map(([l, v]) => ({ l, v })); };
  const ytd = inc.filter((r) => String(r.d).startsWith(year)), byMonth = (rows: Record<string, any>[]) => { const m: Record<string, number> = {}; for (const r of rows) { const k = String(r.d).slice(0, 7); m[k] = (m[k] || 0) + 1; } return m; };
  const kindOf = (c: string) => { let x: string[] = []; try { x = JSON.parse(c || "[]"); } catch { /* none */ } return x.includes("MVA") ? "Vehicle accidents" : x.some((k) => ["FA Only by Physician", "Beyond FA Only", "NMT"].includes(k)) ? "Injuries" : x.some((k) => ["PD", "3rd Party", "ED"].includes(k)) ? "Property / utility damage" : "Other"; };
  const cases = (db.prepare("SELECT case_date AS d, classification, treatments, died, days_away, days_restricted FROM legal_injuries WHERE removed_at IS NULL AND case_date >= ?").all(from) as Record<string, any>[]).map(injRow);
  const cas = db.prepare(`SELECT due_date, done_date, verified, evidence, (SELECT COUNT(*) FROM legal_ca_files f WHERE f.ca_id = a.id AND f.removed_at IS NULL) AS files FROM legal_cas a WHERE removed_at IS NULL`).all() as Record<string, any>[];
  const caStat = (a: Record<string, any>) => a.done_date ? (a.verified === "verified" ? "Checked: it worked" : a.files || a.evidence || a.verified === "evidenced" ? "Done, proof on file" : "Done, no proof") : a.due_date && a.due_date < t ? "Overdue" : "Not done yet";
  const r = ratesFor(t.slice(0, 7));
  return {
    today: t, att: legalAttention(),
    incidents: { year: ytd.length, open: inc.filter((x) => x.status === "open").length, byMonth: byMonth(inc), kinds: tally(ytd.map((x) => ({ k: kindOf(x.classes) })), "k", "Other"),
      cause: tally(ytd, "cause", "Not filled in yet"), division: tally(ytd, "division", "Not filled in yet"), fault: tally(ytd, "fault", "Not filled in yet") },
    injuries: { byMonth: byMonth(cases), recordableByMonth: byMonth(cases.filter((c) => RULES.oshaClass(c.classification)?.rec)) },
    cas: { total: cas.length, status: tally(cas.map((a) => ({ s: caStat(a) })), "s", "") },
    claims: (db.prepare("SELECT COUNT(*) AS open, SUM(CASE WHEN status LIKE '%suit%' THEN 1 ELSE 0 END) AS suit FROM legal_claims WHERE removed_at IS NULL AND closed = 0").get() as { open: number; suit: number | null }),
    rates: { r12: r.all.r12, logs: r.logs.map((l) => ({ name: l.name, trir: l.r12.trir, rec: l.r12.rec, hours: l.r12.hours, shaky: !!(l.r12.timeM || l.r12.missing.length) })) },
  };
}));

/* ---- corrective actions ---- */
const casRouter = Router();
legalRouter.use("/cas", casRouter);
const VERIFIED = new Set(["asserted", "evidenced", "verified"]);
const CA_LABEL: Record<string, string> = { source_type: "From", source_ref: "Reference", event_date: "Event date", subsidiary_id: "Company", who: "Employee or crew",
  emp_ext: "Employee #", incident_id: "Incident report", action_type: "Kind of action", action: "Action", owner: "Owner", due_date: "Due", done_date: "Done", evidence: "Proof held", verified: "Checked", notes: "Notes" };
const caFields = (b: Record<string, unknown>) => {
  const o = {
    source_type: str(b.source_type, 60), source_ref: str(b.source_ref, 120), event_date: ymd(b.event_date), subsidiary_id: coOk(b.subsidiary_id), who: str(b.who, 300),
    emp_ext: str(b.emp_ext, 60), incident_id: Number(b.incident_id) && db.prepare("SELECT 1 AS x FROM incidents WHERE id = ?").get(Number(b.incident_id)) ? Number(b.incident_id) : null,
    action_type: str(b.action_type, 60), action: str(b.action, 4000), owner: str(b.owner, 120), due_date: ymd(b.due_date), done_date: ymd(b.done_date),
    evidence: str(b.evidence, 1000), verified: VERIFIED.has(String(b.verified)) ? String(b.verified) : "asserted", notes: str(b.notes, 4000),
  };
  if (!o.action) throw new HttpError(400, "Say what the corrective action is");
  return o;
};
legalRouter.get("/cas", handle((req) => {
  who(req);
  const files = new Map((db.prepare("SELECT ca_id AS c, COUNT(*) AS n FROM legal_ca_files WHERE removed_at IS NULL GROUP BY ca_id").all() as { c: number; n: number }[]).map((r) => [r.c, r.n]));
  const rows = (db.prepare("SELECT a.*, s.name AS company FROM legal_cas a LEFT JOIN subsidiaries s ON s.id = a.subsidiary_id WHERE a.removed_at IS NULL ORDER BY COALESCE(a.done_date, '9999') DESC, a.due_date, a.id DESC").all() as Record<string, any>[])
    .map((r) => ({ ...r, files: files.get(r.id) || 0 }));
  return { cas: rows, companies: companies(), today: today() };
}));
casRouter.get("/:id(\\d+)/history", handle((req) => { who(req); return history("ca", Number(req.params.id)); }));
casRouter.get("/:id(\\d+)/files", handle((req) => { who(req); return db.prepare("SELECT id, name, size, uploaded_by AS by, uploaded_at AS at FROM legal_ca_files WHERE ca_id = ? AND removed_at IS NULL ORDER BY id").all(Number(req.params.id)); }));
addDocRoutes(casRouter, { table: "legal_ca_files", fk: "ca_id", parent: "legal_cas", folder: "legal-ca-files",
  who: (req, _edit, id, act) => {
    const w = whoIs(req.user!.id); if (!w || !canLegal(w.id)) throw new DocError(403, "Legal is only for the people the owner gives it to.");
    if (act && id) logChange("ca", id, w.name, [[act === "upload" ? "Proof added" : "Proof removed", "", String(req.query.name ?? "a file")]]);
    return w;
  } });
legalRouter.post("/cas", handle((req) => {
  const w = who(req), o = caFields(req.body ?? {});
  const id = Number(db.prepare(`INSERT INTO legal_cas (${Object.keys(o).join(", ")}, created_by) VALUES (${Object.keys(o).map(() => "?").join(", ")}, ?)`).run(...Object.values(o), w.name).lastInsertRowid);
  logChange("ca", id, w.name, diff(CA_LABEL, null, o));
  return { id };
}));
legalRouter.put("/cas/:id(\\d+)", handle((req) => {
  const w = who(req), id = Number(req.params.id);
  const before = db.prepare("SELECT * FROM legal_cas WHERE id = ? AND removed_at IS NULL").get(id) as Record<string, unknown> | undefined;
  if (!before) throw new HttpError(404, "That corrective action isn't here any more.");
  const o = caFields(req.body ?? {}), ch = diff(CA_LABEL, before, o);
  if (!ch.length) return { ok: true };
  db.prepare(`UPDATE legal_cas SET ${Object.keys(o).map((k) => `${k} = ?`).join(", ")}, updated_at = datetime('now'), updated_by = ? WHERE id = ?`).run(...Object.values(o), w.name, id);
  logChange("ca", id, w.name, ch);
  return { ok: true };
}));
legalRouter.post("/cas/:id(\\d+)/remove", handle((req) => {
  const w = who(req), id = Number(req.params.id);
  if (!db.prepare("UPDATE legal_cas SET removed_at = datetime('now'), removed_by = ? WHERE id = ? AND removed_at IS NULL").run(w.name, id).changes) throw new HttpError(404, "That corrective action isn't here any more.");
  logChange("ca", id, w.name, [["Removed", "", "Removed (kept, can be put back)"]]);
  return { ok: true };
}));
legalRouter.get("/cas/removed", handle((req) => { who(req); return db.prepare("SELECT id, action, removed_at, removed_by FROM legal_cas WHERE removed_at IS NOT NULL ORDER BY removed_at DESC").all(); }));
legalRouter.post("/cas/:id(\\d+)/restore", handle((req) => {
  const w = who(req), id = Number(req.params.id);
  if (!db.prepare("UPDATE legal_cas SET removed_at = NULL, removed_by = NULL WHERE id = ? AND removed_at IS NOT NULL").run(id).changes) throw new HttpError(404, "Nothing to put back.");
  logChange("ca", id, w.name, [["Removed", "Removed", "Put back"]]);
  return { ok: true };
}));

/* ---- claims (the owner, 2026-11-24: Glen's "Bobcat Claims Tracker" workbook, "added in a way that can be updated by our legal team"; who opens
   Legal is unchanged). One row per matter: carrier claims, suits, demands against Bobcat, settlements and recoveries owed to Bobcat; open or
   closed (the workbook's Active and Closed tabs). The dollars (reserve or incurred, paid) show to everyone with Legal, Money tag or not (owner).
   Every save is logged (kind 'claim'); removes are soft. A claim can be linked to its incident report (shown on the report's Legal box).
   The workbook loads by the page's Upload (preview, then Load the ticked ones): read by heading, matched by date of loss + the claimant's
   first word (wb_key; a second claim with the same key in the file gets "|2"), new ones added, changed boxes shown before/after. ---- */
db.exec(`CREATE TABLE IF NOT EXISTS legal_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT, dol TEXT, claimant TEXT NOT NULL, division TEXT, employee TEXT, description TEXT, carrier TEXT, attorneys TEXT,
  reserve REAL, paid REAL, status TEXT, handled_by TEXT, next_action TEXT, next_date TEXT, closed INTEGER NOT NULL DEFAULT 0, incident_id INTEGER, notes TEXT, wb_key TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), created_by TEXT, updated_at TEXT, updated_by TEXT, removed_at TEXT, removed_by TEXT
)`);
const CLAIM_LABEL: Record<string, string> = { dol: "Date of loss", claimant: "Claimant", division: "Division", employee: "Bobcat employee / driver", description: "Description",
  carrier: "Carrier / programme - claim no.", attorneys: "Attorneys (plaintiff / defense)", reserve: "Reserve or incurred ($)", paid: "Paid ($)", status: "Status", handled_by: "Handled by",
  next_action: "Next action", next_date: "Next date", closed: "Closed", incident_id: "Incident report", notes: "Notes" };
/** the boxes the workbook has (a load never touches the incident link or the notes) */
const WB_CLAIM = ["dol", "claimant", "division", "employee", "description", "carrier", "attorneys", "reserve", "paid", "status", "handled_by", "next_action", "next_date", "closed"];
const dollars = (v: unknown) => { if (v == null || v === "") return null; const n = Number(String(v).replace(/[$,\s]/g, "")); return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null; };
const claimFields = (b: Record<string, unknown>) => {
  const o = {
    dol: ymd(b.dol), claimant: str(b.claimant, 300), division: str(b.division, 120), employee: str(b.employee, 300), description: str(b.description, 4000),
    carrier: str(b.carrier, 300), attorneys: str(b.attorneys, 600), reserve: dollars(b.reserve), paid: dollars(b.paid), status: str(b.status, 120),
    handled_by: str(b.handled_by, 120), next_action: str(b.next_action, 1000), next_date: ymd(b.next_date), closed: b.closed && b.closed !== "0" ? 1 : 0,
    incident_id: Number(b.incident_id) && db.prepare("SELECT 1 AS x FROM incidents WHERE id = ?").get(Number(b.incident_id)) ? Number(b.incident_id) : null, notes: str(b.notes, 4000),
  };
  if (!o.claimant) throw new HttpError(400, "Say who the claimant is");
  return o;
};
const claimRows = (where: string, ...args: (string | number)[]) => db.prepare(`SELECT c.*, i.incident_date AS inc_date, i.emp_name AS inc_emp FROM legal_claims c LEFT JOIN incidents i ON i.id = c.incident_id
  WHERE ${where} ORDER BY c.closed, COALESCE(c.next_date, '9999'), c.dol DESC, c.id DESC`).all(...args) as Record<string, any>[];
const noteNow = () => (db.prepare("SELECT value FROM meta WHERE key = 'legal_claims_note'").get() as { value: string } | undefined)?.value ?? "";
legalRouter.get("/claims", handle((req) => { who(req); return { claims: claimRows("c.removed_at IS NULL"), note: noteNow(), today: today() }; }));
legalRouter.get("/claims/:id(\\d+)/history", handle((req) => { who(req); return history("claim", Number(req.params.id)); }));
legalRouter.post("/claims", handle((req) => {
  const w = who(req), o = claimFields(req.body ?? {});
  const id = Number(db.prepare(`INSERT INTO legal_claims (${Object.keys(o).join(", ")}, created_by) VALUES (${Object.keys(o).map(() => "?").join(", ")}, ?)`).run(...Object.values(o), w.name).lastInsertRowid);
  logChange("claim", id, w.name, diff(CLAIM_LABEL, null, o));
  return { id };
}));
legalRouter.put("/claims/:id(\\d+)", handle((req) => {
  const w = who(req), id = Number(req.params.id);
  const before = db.prepare("SELECT * FROM legal_claims WHERE id = ? AND removed_at IS NULL").get(id) as Record<string, unknown> | undefined;
  if (!before) throw new HttpError(404, "That claim isn't here any more.");
  const o = claimFields(req.body ?? {}), ch = diff(CLAIM_LABEL, before, o);
  if (!ch.length) return { ok: true };
  db.prepare(`UPDATE legal_claims SET ${Object.keys(o).map((k) => `${k} = ?`).join(", ")}, updated_at = datetime('now'), updated_by = ? WHERE id = ?`).run(...Object.values(o), w.name, id);
  logChange("claim", id, w.name, ch);
  return { ok: true };
}));
legalRouter.post("/claims/:id(\\d+)/remove", handle((req) => {
  const w = who(req), id = Number(req.params.id);
  if (!db.prepare("UPDATE legal_claims SET removed_at = datetime('now'), removed_by = ? WHERE id = ? AND removed_at IS NULL").run(w.name, id).changes) throw new HttpError(404, "That claim isn't here any more.");
  logChange("claim", id, w.name, [["Removed", "", "Removed (kept, can be put back)"]]);
  return { ok: true };
}));
legalRouter.get("/claims/removed", handle((req) => { who(req); return db.prepare("SELECT id, dol, claimant, removed_at, removed_by FROM legal_claims WHERE removed_at IS NOT NULL ORDER BY removed_at DESC").all(); }));
legalRouter.post("/claims/:id(\\d+)/restore", handle((req) => {
  const w = who(req), id = Number(req.params.id);
  if (!db.prepare("UPDATE legal_claims SET removed_at = NULL, removed_by = NULL WHERE id = ? AND removed_at IS NOT NULL").run(id).changes) throw new HttpError(404, "Nothing to put back.");
  logChange("claim", id, w.name, [["Removed", "Removed", "Put back"]]);
  return { ok: true };
}));
/* the note at the top of the list (the workbook's line 2: who keeps it, the carriers' retentions...) */
legalRouter.put("/claims-note", handle((req) => {
  const w = who(req), note = String(req.body?.note ?? "").trim().slice(0, 2000), was = noteNow();
  if (note === was) return { ok: true };
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('legal_claims_note', ?)").run(note);
  logChange("claimsnote", 0, w.name, [["Note at the top of Claims", was, note]]);
  return { ok: true };
}));
legalRouter.get("/claims-note/history", handle((req) => { who(req); return history("claimsnote", 0); }));

/* ---- the safety workbook: its injury cases ("Recordable vs Non-Recordable") and corrective actions ("Register Corrective Actions").
   Upload = a preview (nothing saved); Load = add the ones not loaded before (matched by the workbook's Ref). Facts only. ---- */
const rawBody = express.raw({ type: "application/octet-stream", limit: "30mb" });
const cell = (v: unknown) => (v == null ? "" : String(v).trim());
/* Columns by heading (the check-up, 2026-11-17: the safety workbook was read by column position, so one inserted column put values in the wrong
   boxes, and "fill blanks only" made them stick). The first load remembers each tab's headings at the columns read (meta legal_wb_heads);
   later loads follow a heading that moved (said in the preview) and refuse a tab whose heading is gone, instead of reading the wrong column. */
const colLetter = (i: number) => (i >= 26 ? String.fromCharCode(64 + Math.floor(i / 26)) : "") + String.fromCharCode(65 + (i % 26));
function layout(tab: string, head: unknown[], used: number[], moved: string[]) {
  const all = (() => { try { return JSON.parse((db.prepare("SELECT value FROM meta WHERE key = 'legal_wb_heads'").get() as { value: string } | undefined)?.value || "{}"); } catch { return {}; } })() as Record<string, Record<string, string>>;
  const norm = (v: unknown) => cell(v).replace(/\s+/g, " ").toLowerCase(), have = (head ?? []).map(norm), at = new Map<number, number>(); // (compared without case; kept as written)
  const known = all[tab];
  if (!known) { // first time: these positions are the ones the reader was built on; remember their headings
    all[tab] = Object.fromEntries(used.map((i) => [i, cell(head?.[i])]));
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('legal_wb_heads', ?)").run(JSON.stringify(all));
  } else for (const i of used) {
    const want = norm(known[i]); if (!want || have[i] === want) continue;
    const js = have.flatMap((h, j) => (h === want ? [j] : []));
    if (js.length !== 1) throw new HttpError(400, `The "${tab}" tab has no "${known[i]}" column any more (it was column ${colLetter(i)})${js.length > 1 ? ", or has it twice" : ""}. Put the heading back as it was, or ask for the reader to be updated.`);
    at.set(i, js[0]); moved.push(`${tab}: "${known[i]}" is now column ${colLetter(js[0])} (was ${colLetter(i)})`);
  }
  return (i: number) => at.get(i) ?? i;
}
const dateOf = (v: unknown): string | null => {
  if (typeof v === "number" && v > 20000 && v < 80000) { const d = XLSX.SSF.parse_date_code(v); return d ? `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}` : null; }
  const s = cell(v); if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(s); return m ? `${m[3].length === 2 ? "20" + m[3] : m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : null;
};
/** the workbook's entity / operating group -> a dashboard company (Bobcat Contracting: the employee's own company when it's Pipeline or Poly) */
const coFor = (entity: string, group: string, empCo: number | null) => {
  const cos = companies(), by = (re: RegExp) => cos.find((c) => re.test(c.name))?.id ?? null, e = `${entity} ${group}`.toLowerCase();
  if (/crane/.test(e)) return by(/^crane$/i);
  if (/hydro/.test(e)) return by(/hydro/i);
  if (/electrical|e&i|oncor/.test(e)) return by(/electrical/i);
  if (/\bpoly\b/.test(group.toLowerCase())) return cos.find((c) => c.name.toLowerCase() === "poly distribution")?.id ?? null;
  const own = cos.find((c) => c.id === empCo && c.log === "contracting"); return own ? own.id : by(/^pipeline$/i);
};
const findEmp = (text: string) => {
  const ext = /\b(\d{3,5})\b/.exec(text)?.[1], name = text.replace(/\(.*?\)/g, "").replace(/\b\d{3,5}\b.*$/, "").replace(/\s+/g, " ").trim();
  type U = { id: number; name: string; ext: string | null; c: number | null };
  const u = ((ext ? db.prepare("SELECT id, name, external_id AS ext, subsidiary_id AS c FROM users WHERE external_id = ? AND merged_into IS NULL").get(ext) : null)
    ?? (name ? db.prepare("SELECT id, name, external_id AS ext, subsidiary_id AS c FROM users WHERE name = ? COLLATE NOCASE AND merged_into IS NULL").get(name) : null)) as U | null;
  return { name: name || text, ext: ext ?? u?.ext ?? null, user: u ?? null };
};
const treatOf = (t: string) => {
  const s = t.toLowerCase().replace(/\b(no|not a|without|negative for|ruled out|rule out)\s+(\w+\s+)?(fracture\w*|break\w*|broken)/g, " "), out: string[] = []; // ("X-ray no fracture" is not a fracture)
  const add = (k: string, re: RegExp) => { if (re.test(s)) out.push(k); };
  add("sutures", /sutur|stitch|staple|skin glue/); add("rx", /prescri/); add("tetanus", /tetanus/); add("tests", /x-?ray|\bct\b|imaging|mri/);
  add("diagnosed", /fractur|broken|amputat|\bbka\b/); add("splint", /splint|\bcast\b/); add("therapy", /physical therapy|chiropract/); add("bandage", /bandage|steri/);
  add("otherTreat", /surger|amputat|\bbka\b|admitted|in-patient|inpatient/);
  return out;
};
const classOf = (t: string) => {
  const s = t.toLowerCase();
  if (/fatal|death|died/.test(s)) return "death";
  if (/^recordable/.test(s) && /dafw|days away/.test(s)) return "days_away";
  if (/^recordable/.test(s) && /restrict|transfer/.test(s)) return "restricted";
  if (/^recordable/.test(s)) return "other";
  if (/first aid|non-recordable/.test(s)) return "first_aid";
  return "review";
};
const sheetRows = (wb: XLSX.WorkBook, name: string) => { const sn = wb.SheetNames.find((n) => n.trim().toLowerCase() === name.toLowerCase()); return sn ? XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sn], { header: 1, blankrows: true, defval: null, raw: true }) : null; };
/* ---- the safety workbook's Incident Register (the owner, 2026-11-16, Legal step 3: "load the 192-event register"): each event is matched to the
   dashboard's incident report for the same person within a day (or the same job #, or employee #), and fills that report's blank boxes only
   (the Safety review: division, event type, cause, fault, DOT, police #, evidence; and the drug test, other people involved, product release
   when the report left them blank). An event with no report can be added as a closed report "from the register". The register's analyst
   notes (Open Items & Exposure Notes) are never loaded. ---- */
type RegRow = { ref: string; date: string; emp: string; ext: string | null; job: string; client: string; location: string; division: string | null; eventType: string;
  cause: string; fault: string | null; faultNote: string | null; third: string | null; test: string | null; testWhy: string | null; dot: string | null; police: string | null; release: string | null; evidence: string | null };
const lastName = (s: string) => normName(s).split(" ").filter((x) => x.length > 1).pop() ?? "";
const jobKey = (s: unknown) => String(s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
function regRows(rows: unknown[][], moved: string[] = []): RegRow[] {
  const h = rows.findIndex((r) => cell(r?.[0]) === "Ref" && (r ?? []).some((v) => /incident date/i.test(cell(v)))); if (h < 0) return [];
  const C = layout("Incident Register", rows[h], [1, 2, 5, 6, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 19, 22, 23, 25], moved);
  const yn = (v: string) => (/^yes/i.test(v) ? "yes" : /^no\b/i.test(v) ? "no" : /^n\/?a$/i.test(v) ? "na" : null);
  const out: RegRow[] = [];
  for (const r of rows.slice(h + 1)) {
    const ref = cell(r?.[C(0)]), date = dateOf(r?.[C(1)]); if (!ref || !date || /void/i.test(cell(r[C(2)]) + cell(r[C(11)]))) continue;
    const f = cell(r[C(13)]), fault = /^at-fault/i.test(f) ? "At-fault" : /^non-fault/i.test(f) ? "Non-fault" : /^contributory/i.test(f) ? "Contributory" : /undetermined|not established/i.test(f) ? "Not established" : /^n\/a/i.test(f) ? "Not applicable" : null;
    const dv = cell(r[C(25)]), division = /distribution/i.test(dv) ? "Distribution (Poly)" : /pipeline/i.test(dv) ? "Pipeline" : /west/i.test(dv) ? "West Texas" : /crane/i.test(dv) ? "Crane" : /hydro/i.test(dv) ? "Hydro X" : /e&i/i.test(dv) ? "E&I" : /facilit/i.test(dv) ? "Facilities" : null;
    const d = cell(r[C(18)]), t = cell(r[C(15)]), ev = cell(r[C(23)]), pol = cell(r[C(19)]), rel = cell(r[C(22)]);
    out.push({ ref, date, emp: cell(r[C(5)]).replace(/\s+\d{3,5}$/, ""), ext: /\b(\d{3,5})\b/.exec(cell(r[C(6)]))?.[1] ?? null, job: cell(r[C(9)]), client: cell(r[C(8)]), location: cell(r[C(10)]), division,
      eventType: cell(r[C(11)]), cause: cell(r[C(12)]), fault, faultNote: fault && f.toLowerCase() !== fault.toLowerCase() ? f.slice(0, 1000) : null, third: yn(cell(r[C(14)])),
      test: /^yes/i.test(t) ? "yes" : /^no$/i.test(t) ? "no" : /^n\/a$/i.test(t) ? "na" : null, testWhy: cell(r[C(16)]) || null,
      dot: /^yes/i.test(d) ? "Yes" : /potential/i.test(d) ? "Potential" : /^no$/i.test(d) ? "No" : null, police: pol && !/^(none|n\/a|not recorded)/i.test(pol) ? pol.slice(0, 200) : null,
      release: /^yes/i.test(rel) ? "yes" : /^no\b/i.test(rel) ? "no" : null, evidence: ev && !/^(none|to confirm)/i.test(ev) ? ev.slice(0, 1000) : null });
  }
  return out;
}
/** the dashboard's report for a register event: within a day, scored on employee #, last name and job # (each report used once) */
function regMatch(list: RegRow[]) {
  const used = new Set<number>(), out: { row: RegRow; match: { id: number; date: string; emp: string; what: string } | null; loaded: boolean }[] = [];
  const cands = (r: RegRow) => (db.prepare("SELECT id, incident_date AS d, emp_no, emp_name, job_no, substr(COALESCE(description, ''), 1, 120) AS what, register_ref FROM incidents WHERE status <> 'void' AND incident_date BETWEEN date(?, '-1 day') AND date(?, '+1 day')").all(r.date, r.date) as Record<string, any>[]);
  const scored = list.map((row) => ({ row, best: cands(row).map((c) => ({ c, s: (row.ext && c.emp_no === row.ext ? 3 : 0) + (lastName(row.emp) && lastName(row.emp) === lastName(c.emp_name) ? 2 : 0)
    + (jobKey(row.job) && jobKey(c.job_no) && (jobKey(row.job).includes(jobKey(c.job_no)) || jobKey(c.job_no).includes(jobKey(row.job))) ? 2 : 0) + (c.d === row.date ? 1 : 0) })).filter((x) => x.s >= 3).sort((a, b) => b.s - a.s) }));
  const already = (ref: string) => db.prepare("SELECT id FROM incidents WHERE register_ref = ?").get(`Register Ref ${ref}`) as { id: number } | undefined;
  for (const x of scored) {
    const had = already(x.row.ref); if (had) { used.add(had.id); out.push({ row: x.row, match: null, loaded: true }); continue; }
    const m = x.best.find((b) => !used.has(b.c.id) && !b.c.register_ref); if (m) used.add(m.c.id);
    out.push({ row: x.row, match: m ? { id: m.c.id, date: m.c.d, emp: m.c.emp_name || "", what: m.c.what } : null, loaded: false });
  }
  return out;
}
/** fill a report's blank boxes from a register event (nothing on the report is overwritten); returns the boxes filled */
function regFill(id: number, r: RegRow, by: string) {
  const cur = db.prepare("SELECT * FROM incidents WHERE id = ?").get(id) as Record<string, any>;
  const want: Record<string, string | null> = { division: r.division, event_type: r.eventType || null, cause: r.cause || null, fault: r.fault, fault_note: r.faultNote, dot_recordable: r.dot,
    police_no: r.police, evidence_hold: r.evidence, ua_collected: r.test, ua_why_not: r.test === "no" ? r.testWhy : null, other_involved: r.third, product_release: r.release };
  const set = Object.entries(want).filter(([k, v]) => v && (cur[k] == null || cur[k] === ""));
  db.prepare(`UPDATE incidents SET ${[...set.map(([k]) => `${k} = ?`), "register_ref = ?"].join(", ")}, updated_by = ?, updated_at = datetime('now') WHERE id = ?`).run(...set.map(([, v]) => v), `Register Ref ${r.ref}`, by, id);
  return set.length;
}
/** a register event with no report: a closed report from the register (its injury, if any, makes its Legal case like any report) */
function regNew(r: RegRow, by: string) {
  const cls = /^mva/i.test(r.eventType) ? ["MVA"] : /damage|equipment/i.test(r.eventType) ? ["PD"] : /beyond first aid/i.test(r.eventType) ? ["Beyond FA Only"] : [];
  const id = Number(db.prepare(`INSERT INTO incidents (incident_date, emp_name, emp_no, job_no, customer, location, description, classes, status, closed_by, closed_at, created_by, updated_by, updated_at,
      division, event_type, cause, fault, fault_note, dot_recordable, police_no, evidence_hold, ua_collected, ua_why_not, other_involved, product_release, register_ref)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'closed', ?, datetime('now'), ?, ?, datetime('now'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    r.date, r.emp || null, r.ext, r.job || null, r.client || null, r.location || null,
    `${[r.eventType, r.cause].filter(Boolean).join(": ")} (from the safety workbook's incident register, Ref ${r.ref}; there was no incident report for it in the dashboard)`,
    JSON.stringify(cls), by, `${by} (safety workbook register)`, by, r.division, r.eventType || null, r.cause || null, r.fault, r.faultNote, r.dot, r.police, r.evidence,
    r.test, r.test === "no" ? r.testWhy : null, r.third, r.release, `Register Ref ${r.ref}`).lastInsertRowid);
  injuryFromIncident(id, by);
  return id;
}


/* ---- the claims workbook (Glen's tracker): each tab with a "DOL" and a "Claimant" heading; a tab named Closed... holds closed matters ---- */
const CLAIM_HEADS: [string, RegExp][] = [["dol", /^dol$|date of loss/i], ["claimant", /^claimant/i], ["division", /^division/i], ["employee", /employee|driver/i],
  ["description", /^description/i], ["carrier", /carrier|claim no/i], ["attorneys", /attorney/i], ["reserve", /reserve|incurred/i], ["paid", /^paid/i], ["status", /^status/i],
  ["handled_by", /handled/i], ["next_action", /next action/i], ["next_date", /next date/i]];
const claimKey = (dol: string | null, claimant: string) => `${dol ?? ""}|${normName(claimant).split(" ")[0] ?? ""}`;
function claimsPreview(wb: XLSX.WorkBook) {
  const tabs = wb.SheetNames.map((n) => ({ n, rows: XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[n], { header: 1, blankrows: true, defval: null, raw: true }) }))
    .map((t) => ({ ...t, h: t.rows.findIndex((row) => (row ?? []).some((v) => /^claimant/i.test(cell(v))) && (row ?? []).some((v) => /^dol$|date of loss/i.test(cell(v)))) }))
    .filter((t) => t.h >= 0);
  if (!tabs.length) return null;
  const have = (db.prepare("SELECT * FROM legal_claims WHERE removed_at IS NULL").all() as Record<string, any>[]);
  const byKey = new Map<string, Record<string, any>>(); for (const c of have) { if (c.wb_key) byKey.set(c.wb_key, c); }
  const byGuess = new Map<string, Record<string, any>>(); for (const c of have) { const k = claimKey(c.dol, c.claimant); if (!c.wb_key && !byGuess.has(k)) byGuess.set(k, c); }
  const seen = new Map<string, number>(), claims: Record<string, unknown>[] = [], missing: string[] = [];
  let note = "";
  for (const t of tabs) {
    const head = t.rows[t.h] ?? [], col: Record<string, number> = {};
    for (const [k, re] of CLAIM_HEADS) { const i = head.findIndex((v) => re.test(cell(v))); if (i >= 0) col[k] = i; else missing.push(`${t.n}: no "${k.replace("_", " ")}" column`); }
    const closed = /closed/i.test(t.n) ? 1 : 0;
    if (!closed && !note) note = t.rows.slice(0, t.h).map((row) => (row ?? []).map(cell).filter(Boolean).join(" ")).filter(Boolean).slice(1).join("\n"); // (the lines under the title)
    for (const row of t.rows.slice(t.h + 1)) {
      const g = (k: string) => (col[k] == null ? null : row?.[col[k]]);
      const claimant = cell(g("claimant")); if (!claimant) continue;
      const raw: Record<string, unknown> = { closed };
      for (const [k] of CLAIM_HEADS) raw[k] = k === "dol" || k === "next_date" ? dateOf(g(k)) : k === "reserve" || k === "paid" ? g(k) : cell(g(k));
      const o = claimFields(raw), base = claimKey(o.dol, o.claimant!), n = (seen.get(base) ?? 0) + 1; seen.set(base, n);
      const key = n > 1 ? `${base}|${n}` : base, now = byKey.get(key) ?? (n === 1 ? byGuess.get(base) : undefined);
      const row1 = Object.fromEntries(WB_CLAIM.map((k) => [k, (o as Record<string, unknown>)[k]]));
      const changes = now ? diff(Object.fromEntries(WB_CLAIM.map((k) => [k, CLAIM_LABEL[k]])), now, row1) : [];
      claims.push({ key, tab: t.n, row: row1, id: now?.id ?? null, changes });
    }
  }
  const keys = new Set(claims.map((c) => c.key));
  const gone = have.filter((c) => c.wb_key && !keys.has(c.wb_key)).map((c) => ({ id: c.id, dol: c.dol, claimant: c.claimant, closed: c.closed }));
  return { kind: "claims", claims, note, noteNow: noteNow(), gone, missing };
}
legalRouter.post("/claims/import/apply", handle((req) => {
  const w = who(req), list = Array.isArray(req.body?.claims) ? (req.body.claims as Record<string, any>[]).slice(0, 2000) : [];
  let added = 0, changed = 0;
  db.exec("BEGIN");
  try {
    for (const x of list) {
      const key = str(x?.key, 400), row = (x?.row && typeof x.row === "object" ? x.row : {}) as Record<string, unknown>; if (!key) continue;
      const pick = Object.fromEntries(WB_CLAIM.map((k) => [k, row[k]]));
      const now = (Number(x.id) ? db.prepare("SELECT * FROM legal_claims WHERE id = ? AND removed_at IS NULL").get(Number(x.id)) : db.prepare("SELECT * FROM legal_claims WHERE wb_key = ? AND removed_at IS NULL").get(key)) as Record<string, unknown> | undefined;
      if (now) {
        const o = claimFields({ ...now, ...pick }), ch = diff(CLAIM_LABEL, now, o);
        db.prepare("UPDATE legal_claims SET wb_key = ? WHERE id = ?").run(key, now.id as number);
        if (!ch.length) continue;
        db.prepare(`UPDATE legal_claims SET ${Object.keys(o).map((k) => `${k} = ?`).join(", ")}, updated_at = datetime('now'), updated_by = ? WHERE id = ?`).run(...Object.values(o), w.name, now.id as number);
        logChange("claim", now.id as number, `${w.name} (from the workbook)`, ch); changed++;
      } else {
        const o = claimFields(pick);
        const id = Number(db.prepare(`INSERT INTO legal_claims (${Object.keys(o).join(", ")}, wb_key, created_by) VALUES (${Object.keys(o).map(() => "?").join(", ")}, ?, ?)`).run(...Object.values(o), key, w.name).lastInsertRowid);
        logChange("claim", id, `${w.name} (from the workbook)`, diff(CLAIM_LABEL, null, o)); added++;
      }
    }
    if (typeof req.body?.note === "string") {
      const note = req.body.note.trim().slice(0, 2000), was = noteNow();
      if (note !== was) { db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('legal_claims_note', ?)").run(note); logChange("claimsnote", 0, `${w.name} (from the workbook)`, [["Note at the top of Claims", was, note]]); }
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { added, changed };
}));
legalRouter.post("/import", rawBody, handle((req) => {
  who(req);
  const buf = req.body as Buffer; if (!Buffer.isBuffer(buf) || !buf.length) throw new HttpError(400, "No file received");
  let wb: XLSX.WorkBook; try { wb = XLSX.read(buf, { type: "buffer" }); } catch { throw new HttpError(400, "That file could not be read as Excel"); }
  const ir = sheetRows(wb, "Recordable vs Non-Recordable"), cr = sheetRows(wb, "Register Corrective Actions"), hr = sheetRows(wb, "Input-Lagging"), rr = sheetRows(wb, "Incident Register");
  if (!ir && !cr && !hr && !rr) { const cl = claimsPreview(wb); if (cl) return cl; } // (the claims tracker: the same Upload tells them apart)
  if (!ir && !cr && !hr && !rr) throw new HttpError(400, "This doesn't look like the safety workbook or the claims tracker: it has no \"Recordable vs Non-Recordable\" or \"Register Corrective Actions\" tab, and no tab with DOL and Claimant columns.");
  const coName = new Map(companies().map((c) => [c.id, c.name]));
  const injuries: Record<string, unknown>[] = [], cas: Record<string, unknown>[] = [], moved: string[] = [];
  if (ir) {
    const h = ir.findIndex((r) => cell(r?.[0]) === "Ref" && (r ?? []).some((v) => /injury/i.test(cell(v)))), C = h < 0 ? (i: number) => i : layout("Recordable vs Non-Recordable", ir[h], [1, 2, 3, 4, 5, 7], moved);
    for (const r of h < 0 ? [] : ir.slice(h + 1)) {
      const ref = cell(r?.[C(0)]); if (!ref || /^totals?$/i.test(ref)) { if (!ref) continue; break; }
      const d = dateOf(r[C(1)]); if (!d) continue;
      const e = findEmp(cell(r[C(3)])), what = cell(r[C(4)]), src = `Workbook Ref ${ref}`, c = coFor(cell(r[C(2)]), "", e.user?.c ?? null);
      const join = sameCase({ user_id: e.user?.id ?? null, emp_name: e.user ? e.user.name : e.name, case_date: d }, (x) => /^Workbook /.test(String(x.source_ref || "")));
      injuries.push({ join: join ? { id: join.id, from: join.source_ref, decided: !!join.classification } : null, ref: src, case_date: d, subsidiary_id: c, company: c ? coName.get(c) : null, emp_name: e.user ? e.user.name : e.name, emp_ext: e.ext, user_id: e.user?.id ?? null,
        what, treatments: treatOf(what), classification: classOf(cell(r[C(5)])), reportedAs: cell(r[C(5)]), decided_note: [cell(r[C(5)]) && `Reported as: ${cell(r[C(5)])}`, cell(r[C(7)]) && `Rule basis (workbook): ${cell(r[C(7)])}`].filter(Boolean).join("\n"),
        loaded: !!db.prepare("SELECT 1 AS x FROM legal_injuries WHERE source_ref = ?").get(src) });
    }
  }
  if (cr) {
    const h = cr.findIndex((r) => cell(r?.[0]) === "CA Ref"), C = h < 0 ? (i: number) => i : layout("Register Corrective Actions", cr[h], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14], moved);
    for (const r of h < 0 ? [] : cr.slice(h + 1)) {
      const ref = cell(r?.[C(0)]); if (!/^\d+$/.test(ref) || !cell(r[C(9)])) continue;
      const e = findEmp(cell(r[C(6)])), src = `Workbook CA ${ref}`, c = coFor(cell(r[C(4)]), cell(r[C(5)]), e.user?.c ?? null), v = cell(r[C(14)]).toLowerCase(), ev = cell(r[C(13)]);
      cas.push({ ref: src, source_type: cell(r[C(1)]) || null, source_ref: cell(r[C(2)]) || null, event_date: dateOf(r[C(3)]), subsidiary_id: c, company: c ? coName.get(c) : null,
        who: cell(r[C(6)]) || null, emp_ext: cell(r[C(7)]).split("/")[0].trim() || null, action_type: cell(r[C(8)]) || null, action: cell(r[C(9)]), owner: /not assigned/i.test(cell(r[C(10)])) ? null : cell(r[C(10)]) || null,
        due_date: dateOf(r[C(11)]), done_date: dateOf(r[C(12)]), evidence: /^none/i.test(ev) ? null : ev || null, verified: /verified/.test(v) ? "verified" : /evidenced/.test(v) ? "evidenced" : "asserted",
        loaded: !!db.prepare("SELECT 1 AS x FROM legal_cas WHERE wb_ref = ?").get(src) });
    }
  }
  // the official monthly hours by OSHA log (Input-Lagging: Month Ending, Operating Group, Man-Hours Worked)
  const hours: { log: string; name: string; m: string; hours: number; now: number | null }[] = [];
  if (hr) {
    const h = hr.findIndex((r) => /month ending/i.test(cell(r?.[0])) && (r ?? []).some((v) => /man-hours/i.test(cell(v)))), names = new Map(logsOf().map((l) => [l.log, l.name])), C = h < 0 ? (i: number) => i : layout("Input-Lagging", hr[h], [2, 6], moved);
    const logOf = (g: string) => (/crane/i.test(g) ? "crane" : /hydro/i.test(g) ? "hydrox" : /electrical|e&i/i.test(g) ? "ei" : /bobcat contracting/i.test(g) ? "contracting" : "");
    for (const r of h < 0 ? [] : hr.slice(h + 1)) {
      const d = dateOf(r?.[C(0)]), log = logOf(cell(r?.[C(2)])), v6 = r?.[C(6)], n = typeof v6 === "number" ? v6 : Number(cell(v6).replace(/,/g, ""));
      if (!d || !log || !names.has(log) || !(n > 0)) continue;
      const m = d.slice(0, 7), now = (db.prepare("SELECT hours FROM legal_hours WHERE log = ? AND month = ?").get(log, m) as { hours: number } | undefined)?.hours ?? null;
      hours.push({ log, name: names.get(log)!, m, hours: Math.round(n), now });
    }
  }
  const register = rr ? regMatch(regRows(rr, moved)) : [];
  return { injuries, cas, hours, register, moved };
}));
legalRouter.post("/import/apply", handle((req) => {
  const w = who(req);
  const inj = Array.isArray(req.body?.injuries) ? req.body.injuries.slice(0, 500) : [], ca = Array.isArray(req.body?.cas) ? req.body.cas.slice(0, 2000) : [];
  const hrs = Array.isArray(req.body?.hours) ? req.body.hours.slice(0, 2000) : [], logs = new Set(logsOf().map((l) => l.log));
  let ni = 0, nc = 0, nh = 0, kept = 0, rf = 0, rn = 0;
  const reg = Array.isArray(req.body?.register) ? req.body.register.slice(0, 1000) : [];
  if (reg.length && !can(w, "incidents", "edit")) throw new HttpError(403, "Loading the incident register changes incident reports: that needs Change on Incident Reports.");
  db.exec("BEGIN");
  try {
    for (const x of inj) {
      const src = str(x?.ref, 60); if (!src || !/^Workbook Ref /.test(src) || db.prepare("SELECT 1 AS x FROM legal_injuries WHERE source_ref = ?").get(src)) continue;
      const o = injFields({ ...x, decided_by: null });
      const join = sameCase({ user_id: o.user_id, emp_name: o.emp_name, case_date: o.case_date! }, (r) => /^Workbook /.test(String(r.source_ref || "")));
      if (join) { // the case from the incident report: the workbook fills what isn't decided yet; Legal's own decisions stay
        const fill: Record<string, unknown> = { source_ref: src };
        if (!join.classification) { fill.classification = o.classification; fill.treatments = o.treatments; fill.decided_note = [join.decided_note, o.decided_note].filter(Boolean).join("\n"); }
        if (!join.subsidiary_id) fill.subsidiary_id = o.subsidiary_id;
        db.prepare(`UPDATE legal_injuries SET ${Object.keys(fill).map((k) => `${k} = ?`).join(", ")}, updated_at = datetime('now'), updated_by = ? WHERE id = ?`).run(...(Object.values(fill) as (string | number | null)[]), w.name, join.id);
        logChange("injury", join.id, w.name, [["Joined with the safety workbook's case", "", src + (join.classification ? " (the OSHA column already decided here was kept)" : "")]]); ni++;
        continue;
      }
      const id = Number(db.prepare(`INSERT INTO legal_injuries (${Object.keys(o).join(", ")}, source_ref, created_by) VALUES (${Object.keys(o).map(() => "?").join(", ")}, ?, ?)`).run(...Object.values(o), src, w.name).lastInsertRowid);
      logChange("injury", id, w.name, [["Loaded from the safety workbook", "", src]]); ni++;
    }
    for (const x of ca) {
      const src = str(x?.ref, 60); if (!src || !/^Workbook CA /.test(src) || db.prepare("SELECT 1 AS x FROM legal_cas WHERE wb_ref = ?").get(src)) continue;
      const o = caFields(x), id = Number(db.prepare(`INSERT INTO legal_cas (${Object.keys(o).join(", ")}, wb_ref, created_by) VALUES (${Object.keys(o).map(() => "?").join(", ")}, ?, ?)`).run(...Object.values(o), src, w.name).lastInsertRowid);
      logChange("ca", id, w.name, [["Loaded from the safety workbook", "", src]]); nc++;
    }
    // hours: only months with no OSHA hours yet (a month already set, typed or loaded, is left as it is)
    for (const x of hrs) {
      const log = String(x?.log ?? ""), m = /^\d{4}-\d{2}$/.test(String(x?.m)) ? String(x.m) : "", n = Number(x?.hours);
      if (!logs.has(log) || !m || !(n > 0) || n > 5e6) continue;
      if (db.prepare("SELECT 1 AS x FROM legal_hours WHERE log = ? AND month = ?").get(log, m)) { kept++; continue; }
      if (setOsha(log, m, Math.round(n), w.name, "workbook")) nh++;
    }
    // the incident register: fill the matched reports' blank boxes, or add the event as a closed report (each register Ref once)
    for (const x of reg) {
      const v = (k: string, n = 300) => str(x?.row?.[k], n), pick = (k: string, list: string[]) => { const t = v(k); return t && list.includes(t) ? t : null; }, ynv = (k: string) => { const t = v(k); return t === "yes" || t === "no" || t === "na" ? t : null; };
      const row: RegRow = { ref: v("ref", 20) ?? "", date: ymd(x?.row?.date) ?? "", emp: v("emp", 100) ?? "", ext: v("ext", 20), job: v("job", 60) ?? "", client: v("client", 100) ?? "", location: v("location", 300) ?? "",
        division: pick("division", RULES.INC_REVIEW.division), eventType: v("eventType", 100) ?? "", cause: v("cause", 120) ?? "", fault: pick("fault", RULES.INC_REVIEW.fault), faultNote: v("faultNote", 1000),
        third: ynv("third"), test: ynv("test"), testWhy: v("testWhy", 300), dot: pick("dot", RULES.INC_REVIEW.dot), police: v("police", 200), release: ynv("release"), evidence: v("evidence", 1000) };
      if (!/^\d+$/.test(row.ref) || !row.date || db.prepare("SELECT 1 AS x FROM incidents WHERE register_ref = ?").get(`Register Ref ${row.ref}`)) continue;
      const mid = Number(x?.matchId);
      if (mid) { if (!db.prepare("SELECT 1 AS x FROM incidents WHERE id = ? AND register_ref IS NULL").get(mid)) continue; regFill(mid, row, w.name); rf++; }
      else if (x?.addNew === true) { regNew(row, w.name); rn++; }
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { injuries: ni, cas: nc, hours: nh, kept, regFilled: rf, regNew: rn };
}));

/* ---- Needs your attention (the owner, 2026-11-16, step 2: reminders for Glen): what Legal's people should look at. attention.ts shows
   these lines only to canLegal logins (never given or ticked for a role: Legal is given on its own page). ---- */
export function legalAttention() {
  const t = today();
  const cases = (db.prepare("SELECT id, classification, treatments, died, days_away, days_restricted FROM legal_injuries WHERE removed_at IS NULL").all() as Record<string, any>[]).map(injRow);
  const toClassify = cases.filter((c) => !c.classification || c.classification === "review").length, gaps = cases.filter((c) => c.classification && c.classification !== "review" && RULES.oshaGap(c)).length; // (one not classified yet counts once, as to classify)
  const cas = db.prepare(`SELECT due_date, done_date, verified, evidence, (SELECT COUNT(*) FROM legal_ca_files f WHERE f.ca_id = a.id AND f.removed_at IS NULL) AS files
    FROM legal_cas a WHERE removed_at IS NULL`).all() as { due_date: string | null; done_date: string | null; verified: string; evidence: string | null; files: number }[];
  const overdue = cas.filter((a) => !a.done_date && a.due_date && a.due_date < t).length;
  const noProof = cas.filter((a) => a.done_date && !a.files && !a.evidence && a.verified === "asserted").length;
  // last month's official hours, from the 5th of the month on, for each log whose hours came in the month before (the series goes on)
  const last = mAdd(t.slice(0, 7), -1), before = mAdd(last, -1), o = oshaHours(before, last);
  const hoursMissing = t.slice(8, 10) >= "05" ? logsOf().filter((l) => o.has(`${l.log}|${before}`) && !o.has(`${l.log}|${last}`)).map((l) => l.name) : [];
  // claims whose next date is within a week or past (the owner, 2026-11-24: next-date reminders)
  const soon = new Date(t + "T00:00:00Z"); soon.setUTCDate(soon.getUTCDate() + 7);
  const cl = db.prepare("SELECT next_date AS d FROM legal_claims WHERE removed_at IS NULL AND closed = 0 AND next_date IS NOT NULL AND next_date <= ?").all(soon.toISOString().slice(0, 10)) as { d: string }[];
  return { toClassify, gaps, overdue, noProof, hoursMonth: last, hoursMissing, claimsDue: cl.length, claimsLate: cl.filter((x) => x.d < t).length };
}
