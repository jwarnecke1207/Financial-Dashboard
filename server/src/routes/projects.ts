import { Router, Request } from "express";
import { db } from "../db";
import { whoIs, can, jobAllowed, deniedMessage, seesMoney, unlimited, requestCompanyName, Who } from "../access";
import { logAccess } from "../accessLog";
import { timeHeld, centralNow } from "../entryWindow";
import { RULES } from "../rules";
import { HttpError, addDays, centralToday } from "../shared";
import { bidJobFor, hiddenBidJobs, myBidJobIds } from "../bidBooks";

/*
  Projects (the owner, 2026-11-17: Pipeline is "more of a project based entity ... much larger scale projects over several miles and several
  months"; first piece agreed: footage by step + schedule + money, foremen enter daily on their phone, inside only, no default step list,
  overall % weighed by money).
  A project is a job (one per job) with a start date, a target finish, the route's length, its steps (typed per project: name, planned feet,
  and a dollar amount that only Money sees) and milestones (target date, done date). Foremen add the feet they did on each step each day;
  the % done per step and overall, how far along it should be by today (a straight line from start to target finish) and the milestones
  come from that. Money (seesMoney): each step's amount, change orders (pending / approved / rejected), cost and billed to date from the
  NetSuite report (job_costs), earned = overall % x (contract + approved change orders).
  Who: the Projects page. View = see the projects of the jobs they can see (jobAllowed: company and job codes). Change = set projects up,
  fix anyone's footage. The "Enter project footage" tag (projfeet) = add their own feet (foremen). Foremen and own-time logins are held to the
  Time Entry window (the rulebook's entryWindow) for the days they enter or change. Nothing is erased: removed rows keep removed_at, and every
  change is in project_log (before/after).
*/
export const projectsRouter = Router();

db.exec(`
  CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL UNIQUE REFERENCES jobs(id),
    start TEXT NOT NULL DEFAULT '', finish TEXT NOT NULL DEFAULT '', -- YYYY-MM-DD: the start and the target finish
    length_ft REAL NOT NULL DEFAULT 0,                                -- the route's length
    notes TEXT NOT NULL DEFAULT '',
    created_by TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_by TEXT, updated_at TEXT,
    removed_at TEXT, removed_by TEXT
  );
  CREATE TABLE IF NOT EXISTS project_steps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL, planned_ft REAL NOT NULL DEFAULT 0,
    amount REAL,                                                      -- dollars (Money only); every step with one = overall % by money
    sort INTEGER NOT NULL DEFAULT 0, removed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_project_steps ON project_steps(project_id);
  CREATE TABLE IF NOT EXISTS project_milestones (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL, target TEXT NOT NULL DEFAULT '', done TEXT NOT NULL DEFAULT '',
    sort INTEGER NOT NULL DEFAULT 0, removed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_project_milestones ON project_milestones(project_id);
  CREATE TABLE IF NOT EXISTS project_feet (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    step_id INTEGER NOT NULL REFERENCES project_steps(id),
    date TEXT NOT NULL, feet REAL NOT NULL,
    user_id INTEGER, by_name TEXT, at TEXT NOT NULL DEFAULT (datetime('now')),
    changed_by TEXT, changed_at TEXT, removed_at TEXT, removed_by TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_project_feet ON project_feet(project_id, date);
  CREATE TABLE IF NOT EXISTS project_day_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    date TEXT NOT NULL, user_id INTEGER, by_name TEXT, note TEXT NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')), removed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_project_day_notes ON project_day_notes(project_id, date);
  CREATE TABLE IF NOT EXISTS project_cos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    number TEXT NOT NULL DEFAULT '', date TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
    amount REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', -- pending, approved, rejected
    by_name TEXT, at TEXT NOT NULL DEFAULT (datetime('now')), changed_by TEXT, changed_at TEXT, removed_at TEXT, removed_by TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_project_cos ON project_cos(project_id);
  CREATE TABLE IF NOT EXISTS project_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL, by_id INTEGER, by_name TEXT, at TEXT NOT NULL DEFAULT (datetime('now')),
    what TEXT NOT NULL, before TEXT, after TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_project_log ON project_log(project_id);
`);

/* one time: superintendents set projects up and foremen enter their footage (the plan the owner agreed, 2026-11-17), logged on each role */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'projects_access_2026'").get()) {
  const give = (like: string, pages: Record<string, "view" | "edit">, why: string) => {
    const rows = db.prepare("SELECT id, name, access FROM access_positions WHERE name LIKE ? COLLATE NOCASE").all(like) as { id: number; name: string; access: string }[];
    for (const r of rows) {
      try {
        const a = JSON.parse(r.access || "{}"); a.pages = a.pages || {}; const added: string[] = [];
        for (const [k, v] of Object.entries(pages)) if (a.pages[k] !== "edit" && a.pages[k] !== v) { a.pages[k] = v; added.push(k); }
        if (!added.length) continue;
        db.prepare("UPDATE access_positions SET access = ? WHERE id = ?").run(JSON.stringify(a), r.id);
        logAccess({ id: null, name: "Dashboard update" } as never, null, `Position ${r.name}`, why);
      } catch (e) { console.error("projects access", e); }
    }
  };
  give("Superintendent%", { projects: "edit" }, "Projects: added (change) — set up Pipeline projects (steps, footage, milestones) on their jobs");
  give("Foreman%", { projects: "view", projfeet: "edit" }, "Projects: added (view) + Enter project footage — foremen enter the feet they did each day");
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('projects_access_2026', datetime('now'))").run();
}

const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const me = (req: Request, level: "view" | "edit" = "view"): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "projects", level)) throw new HttpError(403, deniedMessage("projects", level));
  return w;
};
const mayFeet = (w: Who) => can(w, "projects", "edit") || (can(w, "projects") && can(w, "projfeet"));
const str = (v: unknown, n = 200) => (v == null ? "" : String(v)).replace(/[ \t]+/g, " ").trim().slice(0, n);
const isDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v + "T00:00:00Z"));
const dateOr = (v: unknown) => (isDate(v) ? String(v) : "");
const feetOf = (v: unknown, hi = 5e6) => { if (v === "" || v == null) return null; const n = Number(String(v).replace(/,/g, "")); if (!Number.isFinite(n) || n < 0 || n > hi) throw new HttpError(400, `Feet must be a number from 0 to ${hi.toLocaleString()}`); return Math.round(n * 100) / 100; };
const moneyOf = (v: unknown) => { if (v === "" || v == null) return null; const n = Number(String(v).replace(/[$,\s]/g, "")); if (!Number.isFinite(n) || Math.abs(n) > 1e10) throw new HttpError(400, "That dollar amount isn't a number"); return Math.round(n * 100) / 100; };
const md = (d: string) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;
const us = (d: string) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}/${d.slice(0, 4)}`;
const dayDiff = (a: string, b: string) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 864e5);
const log = (pid: number, w: Who, what: string, before: unknown, after: unknown) =>
  db.prepare("INSERT INTO project_log (project_id, by_id, by_name, what, before, after) VALUES (?, ?, ?, ?, ?, ?)").run(pid, w.id, w.name, what, before == null ? null : JSON.stringify(before), after == null ? null : JSON.stringify(after));

type Proj = { id: number; job_id: number; start: string; finish: string; length_ft: number; notes: string; removed_at: string | null; n: string; desc: string; closed: number };
export const projOf = (jobId: number, withRemoved = false) => db.prepare(`SELECT p.id, p.job_id, p.start, p.finish, p.length_ft, p.notes, p.removed_at, j.job_number AS n, j.description AS "desc", CASE WHEN j.active = 0 OR j.closed_at IS NOT NULL THEN 1 ELSE 0 END AS closed
  FROM projects p JOIN jobs j ON j.id = p.job_id WHERE p.job_id = ?${withRemoved ? "" : " AND p.removed_at IS NULL"}`).get(jobId) as Proj | undefined;
/** may this login see the project on this job? A bid job (bidBooks.ts): only the Architect and the people on its bid list, whatever their job
    codes (the owner, 2026-11-18: "he is the only person who should see them"); any other job: its company and job codes (jobAllowed) */
function mayJob(w: Who, jobId: number) {
  if (!Number.isInteger(jobId)) throw new HttpError(403, "That job is outside your company or job codes");
  const n = (db.prepare("SELECT job_number AS n FROM jobs WHERE id = ?").get(jobId) as { n: string } | undefined)?.n;
  const bid = n ? bidJobFor(w, n) : null;
  if (bid ? !bid.mine : !jobAllowed(w, jobId)) throw new HttpError(403, bid ? "This bid job is only for the people its bid list is given to" : "That job is outside your company or job codes");
  return !!bid;
}
/** the project on a job this login may see (404 / 403 otherwise) */
function seeProject(w: Who, jobId: number, withRemoved = false) {
  mayJob(w, jobId);
  const p = projOf(jobId, withRemoved); if (!p) throw new HttpError(404, "That job isn't set up as a project");
  return p;
}
/** the request's company (the page's), or the login's own when it's held to one; null = every company */
function coId(w: Who): number | null {
  const name = requestCompanyName();
  if (name) { const r = db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(name) as { id: number } | undefined; if (r) return r.id; }
  return unlimited(w) ? null : w.company;
}

/* ---- the numbers: % done per step and overall, where it should be by today, the milestones, and (Money) the dollars ---- */
type Step = { id: number; name: string; planned_ft: number; amount: number | null; sort: number };
type Ms = { id: number; name: string; target: string; done: string; sort: number };
export function summary(p: Proj, money: boolean, today = centralToday()) {
  const steps = db.prepare("SELECT id, name, planned_ft, amount, sort FROM project_steps WHERE project_id = ? AND removed_at IS NULL ORDER BY sort, id").all(p.id) as unknown as Step[];
  const done = new Map<number, number>(), wk = new Map<number, number>(), from7 = addDays(today, -6);
  let lastDay = "";
  for (const r of db.prepare("SELECT step_id AS s, date AS d, feet AS f FROM project_feet WHERE project_id = ? AND removed_at IS NULL").all(p.id) as { s: number; d: string; f: number }[]) {
    done.set(r.s, (done.get(r.s) || 0) + r.f); if (r.d >= from7 && r.d <= today) wk.set(r.s, (wk.get(r.s) || 0) + r.f); if (r.d > lastDay) lastDay = r.d;
  }
  const pctOf = (s: Step) => (s.planned_ft > 0 ? Math.min(1, (done.get(s.id) || 0) / s.planned_ft) : 0);
  const byMoney = steps.length > 0 && steps.every((s) => (s.amount ?? 0) > 0), contract = steps.reduce((a, s) => a + (s.amount ?? 0), 0);
  const wsum = byMoney ? contract : steps.length;
  const overall = steps.length ? steps.reduce((a, s) => a + pctOf(s) * (byMoney ? s.amount! : 1), 0) / wsum : 0;
  // where it should be today: a straight line from the start to the target finish
  let expected: number | null = null, schedule = "no dates";
  if (isDate(p.start) && isDate(p.finish) && p.finish > p.start) {
    expected = Math.max(0, Math.min(1, dayDiff(p.start, today) / dayDiff(p.start, p.finish)));
    schedule = overall >= 0.9999 ? "done" : today < p.start ? "not started" : today > p.finish ? "past target" : overall + 0.02 < expected ? "behind" : overall > expected + 0.02 ? "ahead" : "on pace";
  } else if (overall >= 0.9999 && steps.length) schedule = "done";
  const ms = (db.prepare("SELECT id, name, target, done, sort FROM project_milestones WHERE project_id = ? AND removed_at IS NULL ORDER BY sort, id").all(p.id) as unknown as Ms[])
    .map((m) => ({ ...m, late: !m.done && !!m.target && m.target < today, doneLate: !!m.done && !!m.target && m.done > m.target }));
  const next = ms.filter((m) => !m.done).sort((a, b) => (a.target || "9999").localeCompare(b.target || "9999"))[0] ?? null;
  const out: Record<string, unknown> = {
    jobId: p.job_id, jobNumber: p.n, desc: p.desc, closed: !!p.closed, removed: !!p.removed_at, start: p.start, finish: p.finish, lengthFt: p.length_ft, notes: p.notes,
    weighed: byMoney ? "money" : "equal", overall, expected, schedule, lastDay,
    feet7: [...wk.values()].reduce((a, b) => a + b, 0),
    steps: steps.map((s) => ({ id: s.id, name: s.name, plannedFt: s.planned_ft, doneFt: done.get(s.id) || 0, pct: pctOf(s), feet7: wk.get(s.id) || 0, ...(money ? { amount: s.amount } : {}) })),
    milestones: ms, late: ms.filter((m) => m.late).length, next,
  };
  if (money) {
    const cos = db.prepare("SELECT id, number, date, description, amount, status, by_name AS byName, at FROM project_cos WHERE project_id = ? AND removed_at IS NULL ORDER BY date, id").all(p.id) as { amount: number; status: string }[];
    const approved = cos.filter((c) => c.status === "approved").reduce((a, c) => a + c.amount, 0), pending = cos.filter((c) => c.status === "pending").reduce((a, c) => a + c.amount, 0);
    const jc = db.prepare("SELECT costs, revenue, last_update AS at FROM job_costs WHERE project_number = ?").get(p.n) as { costs: number; revenue: number; at: string | null } | undefined;
    const revised = contract + approved;
    out.money = { contract, approved, pending, revised, earned: overall * revised, cost: jc ? jc.costs : null, billed: jc ? jc.revenue : null, costAsOf: jc?.at ?? null, cos };
  }
  return out;
}

/* ---- the list: every project in the company this login may see ---- */
projectsRouter.get("/", handle((req) => {
  const w = me(req), co = coId(w), money = seesMoney(w), today = centralToday(), all = req.query.removed === "1" && can(w, "projects", "edit");
  const rows = db.prepare(`SELECT p.job_id AS j, j.job_number AS n FROM projects p JOIN jobs j ON j.id = p.job_id WHERE ${all ? "1" : "p.removed_at IS NULL"}${co != null ? " AND j.subsidiary_id = ?" : ""} ORDER BY j.job_number`)
    .all(...(co != null ? [co] : [])) as { j: number; n: string }[];
  // bid jobs: only the ones on this login's bid lists (whatever its job codes); other jobs as before. bid = it's a bid job (the page shows it with its bid)
  const hid = hiddenBidJobs(w), mine = myBidJobIds(w);
  const projects = rows.filter((r) => mine.has(r.j) || (!hid(r.n) && jobAllowed(w, r.j))).map((r) => ({ ...summary(projOf(r.j, true)!, money, today), bid: mine.has(r.j) }));
  return { projects, canSetup: can(w, "projects", "edit"), canFeet: mayFeet(w), money, today, window: timeHeld(w) ? RULES.entryWindow(centralNow().today, centralNow().hour) : null };
}));

/* ---- jobs that can be made a project (Change): the bid jobs on this login's bid lists that aren't projects yet (the owner, 2026-11-18:
   project management is "only for Bid jobs") ---- */
projectsRouter.get("/jobs", handle((req) => {
  const w = me(req, "edit"), co = coId(w), q = str(req.query.q, 60).toLowerCase(), mine = myBidJobIds(w);
  const rows = db.prepare(`SELECT j.id, j.job_number AS n, j.description AS "desc" FROM jobs j WHERE j.active = 1 AND j.closed_at IS NULL${co != null ? " AND j.subsidiary_id = ?" : ""}
    AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.job_id = j.id AND p.removed_at IS NULL) ORDER BY j.job_number DESC`).all(...(co != null ? [co] : [])) as { id: number; n: string; desc: string }[];
  return { jobs: rows.filter((r) => (!q || `${r.n} ${r.desc}`.toLowerCase().includes(q)) && mine.has(r.id)).slice(0, 50) };
}));

/* ---- one project: the numbers, every day's footage and notes, and what changed ---- */
projectsRouter.get("/:jobId", handle((req) => {
  const w = me(req), p = seeProject(w, Number(req.params.jobId), can(w, "projects", "edit")), money = seesMoney(w);
  const feet = db.prepare(`SELECT f.id, f.step_id AS stepId, f.date, f.feet, f.user_id AS uid, f.by_name AS byName, f.at, f.changed_by AS changedBy FROM project_feet f
    WHERE f.project_id = ? AND f.removed_at IS NULL ORDER BY f.date DESC, f.id`).all(p.id);
  const notes = db.prepare("SELECT id, date, user_id AS uid, by_name AS byName, note, at FROM project_day_notes WHERE project_id = ? AND removed_at IS NULL ORDER BY date DESC, id").all(p.id);
  const changes = can(w, "projects", "edit") ? db.prepare("SELECT by_name AS byName, at, what FROM project_log WHERE project_id = ? ORDER BY id DESC LIMIT 60").all(p.id) : [];
  const now = centralNow();
  return { project: summary(p, money), feet, notes, changes, canSetup: can(w, "projects", "edit"), canFeet: mayFeet(w), money, me: w.id, held: timeHeld(w), window: timeHeld(w) ? RULES.entryWindow(now.today, now.hour) : null, today: centralToday() };
}));

/* ---- set a project up, or change it (Change): dates, length, steps, milestones. Step amounts only from a Money login (others keep them) ---- */
projectsRouter.put("/:jobId", handle((req) => {
  const w = me(req, "edit"), jobId = Number(req.params.jobId), money = seesMoney(w), b = req.body ?? {};
  if (!Number.isInteger(jobId) || !db.prepare("SELECT 1 AS x FROM jobs WHERE id = ?").get(jobId)) throw new HttpError(404, "Job not found");
  const isBid = mayJob(w, jobId);
  // a new project only on a bid job (a project already on another job can still be changed or put back)
  if (!isBid && !projOf(jobId, true)) throw new HttpError(400, "Projects are for bid jobs only: put the job on a bid list first (its Bid Projects workbook, or a won bid on the Bids page)");
  const start = dateOr(b.start), finish = dateOr(b.finish);
  if (start && finish && finish <= start) throw new HttpError(400, "The target finish has to be after the start");
  const length = feetOf(b.lengthFt) ?? 0, notes = str(b.notes, 2000);
  const steps = (Array.isArray(b.steps) ? b.steps : []).slice(0, 60).map((s: any, i: number) => ({ id: Number(s?.id) || 0, name: str(s?.name, 80), planned: feetOf(s?.plannedFt) ?? 0, amount: money ? moneyOf(s?.amount) : undefined, sort: i }));
  if (steps.some((s: { name: string }) => !s.name)) throw new HttpError(400, "Every step needs a name");
  const ms = (Array.isArray(b.milestones) ? b.milestones : []).slice(0, 60).map((m: any, i: number) => ({ id: Number(m?.id) || 0, name: str(m?.name, 120), target: dateOr(m?.target), done: dateOr(m?.done), sort: i }));
  if (ms.some((m: { name: string }) => !m.name)) throw new HttpError(400, "Every milestone needs a name");
  db.exec("BEGIN");
  try {
    let p = projOf(jobId, true);
    const before = p ? summary(p, true) : null;
    if (!p) db.prepare("INSERT INTO projects (job_id, start, finish, length_ft, notes, created_by) VALUES (?, ?, ?, ?, ?, ?)").run(jobId, start, finish, length, notes, w.name);
    else db.prepare("UPDATE projects SET start = ?, finish = ?, length_ft = ?, notes = ?, updated_by = ?, updated_at = datetime('now'), removed_at = NULL, removed_by = NULL WHERE id = ?").run(start, finish, length, notes, w.name, p.id);
    p = projOf(jobId)!;
    const keepS = new Set<number>();
    for (const s of steps) {
      const old = s.id ? db.prepare("SELECT id, amount FROM project_steps WHERE id = ? AND project_id = ?").get(s.id, p.id) as { id: number; amount: number | null } | undefined : undefined;
      const amount = s.amount === undefined ? old?.amount ?? null : s.amount;
      if (old) { db.prepare("UPDATE project_steps SET name = ?, planned_ft = ?, amount = ?, sort = ?, removed_at = NULL WHERE id = ?").run(s.name, s.planned, amount, s.sort, old.id); keepS.add(old.id); }
      else keepS.add(Number(db.prepare("INSERT INTO project_steps (project_id, name, planned_ft, amount, sort) VALUES (?, ?, ?, ?, ?)").run(p.id, s.name, s.planned, amount, s.sort).lastInsertRowid));
    }
    for (const r of db.prepare("SELECT id FROM project_steps WHERE project_id = ? AND removed_at IS NULL").all(p.id) as { id: number }[])
      if (!keepS.has(r.id)) db.prepare("UPDATE project_steps SET removed_at = datetime('now') WHERE id = ?").run(r.id); // its footage stays, put back by adding it again
    const keepM = new Set<number>();
    for (const m of ms) {
      const old = m.id ? db.prepare("SELECT id FROM project_milestones WHERE id = ? AND project_id = ?").get(m.id, p.id) as { id: number } | undefined : undefined;
      if (old) { db.prepare("UPDATE project_milestones SET name = ?, target = ?, done = ?, sort = ?, removed_at = NULL WHERE id = ?").run(m.name, m.target, m.done, m.sort, old.id); keepM.add(old.id); }
      else keepM.add(Number(db.prepare("INSERT INTO project_milestones (project_id, name, target, done, sort) VALUES (?, ?, ?, ?, ?)").run(p.id, m.name, m.target, m.done, m.sort).lastInsertRowid));
    }
    for (const r of db.prepare("SELECT id FROM project_milestones WHERE project_id = ? AND removed_at IS NULL").all(p.id) as { id: number }[])
      if (!keepM.has(r.id)) db.prepare("UPDATE project_milestones SET removed_at = datetime('now') WHERE id = ?").run(r.id);
    log(p.id, w, before ? (before.removed ? "Put back and changed the setup" : "Changed the setup") : "Set up the project", before && { ...before, money: undefined }, { start, finish, length, notes, steps, milestones: ms });
    db.exec("COMMIT");
    return { ok: true, project: summary(p, money) };
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}));

/* ---- stop tracking a job as a project (Change): kept, put back by setting it up again ---- */
projectsRouter.delete("/:jobId", handle((req) => {
  const w = me(req, "edit"), p = seeProject(w, Number(req.params.jobId));
  db.prepare("UPDATE projects SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(w.name, p.id);
  log(p.id, w, "Stopped tracking it as a project", null, null);
  return { ok: true };
}));

/* ---- a day's footage: the feet this login did on each step that day (replacing what they entered for that day), and a note ---- */
function checkDay(w: Who, date: string) {
  if (!isDate(date)) throw new HttpError(400, "Pick the day");
  if (date > centralToday()) throw new HttpError(400, "Footage can't be entered for a day that hasn't happened yet");
  if (timeHeld(w)) {
    const now = centralNow(), win = RULES.entryWindow(now.today, now.hour);
    if (!RULES.entryOpen(date, win)) throw new HttpError(403, `Footage for that day is closed: like time, it can be entered from ${md(win.from)} to ${md(win.to)}. Ask your superintendent to enter or fix it.`);
  }
}
projectsRouter.put("/:jobId/day", handle((req) => {
  const w = me(req); if (!mayFeet(w)) throw new HttpError(403, "Your login can't enter project footage");
  const p = seeProject(w, Number(req.params.jobId)), b = req.body ?? {}, date = String(b.date || "");
  checkDay(w, date);
  const steps = new Set((db.prepare("SELECT id FROM project_steps WHERE project_id = ? AND removed_at IS NULL").all(p.id) as { id: number }[]).map((r) => r.id));
  const lines = (Array.isArray(b.lines) ? b.lines : []).map((l: any) => ({ step: Number(l?.stepId), feet: feetOf(l?.feet, 200000) }));
  if (lines.some((l: { step: number }) => !steps.has(l.step))) throw new HttpError(400, "One of those steps isn't on this project any more. Refresh the page.");
  const note = str(b.note, 1000);
  db.exec("BEGIN");
  try {
    const before: Record<number, number> = {}, after: Record<number, number> = {};
    for (const l of lines as { step: number; feet: number | null }[]) {
      const old = db.prepare("SELECT id, feet FROM project_feet WHERE project_id = ? AND step_id = ? AND date = ? AND user_id = ? AND removed_at IS NULL").get(p.id, l.step, date, w.id) as { id: number; feet: number } | undefined;
      if (old) before[l.step] = old.feet;
      if (!l.feet) { if (old) db.prepare("UPDATE project_feet SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(w.name, old.id); continue; }
      after[l.step] = l.feet;
      if (old) { if (old.feet !== l.feet) db.prepare("UPDATE project_feet SET feet = ?, changed_by = ?, changed_at = datetime('now') WHERE id = ?").run(l.feet, w.name, old.id); }
      else db.prepare("INSERT INTO project_feet (project_id, step_id, date, feet, user_id, by_name) VALUES (?, ?, ?, ?, ?, ?)").run(p.id, l.step, date, l.feet, w.id, w.name);
    }
    const oldNote = db.prepare("SELECT id, note FROM project_day_notes WHERE project_id = ? AND date = ? AND user_id = ? AND removed_at IS NULL").get(p.id, date, w.id) as { id: number; note: string } | undefined;
    if (oldNote && oldNote.note !== note) db.prepare("UPDATE project_day_notes SET removed_at = datetime('now') WHERE id = ?").run(oldNote.id);
    if (note && (!oldNote || oldNote.note !== note)) db.prepare("INSERT INTO project_day_notes (project_id, date, user_id, by_name, note) VALUES (?, ?, ?, ?, ?)").run(p.id, date, w.id, w.name, note);
    if (JSON.stringify(before) !== JSON.stringify(after) || (oldNote?.note ?? "") !== note) log(p.id, w, `Footage for ${us(date)}`, { feet: before, note: oldNote?.note ?? "" }, { feet: after, note });
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, project: summary(p, seesMoney(w)) };
}));

/* ---- fix one footage line (Change: anyone's; the person who entered it: their own, inside their window). 0 or blank takes it off ---- */
projectsRouter.put("/:jobId/feet/:id", handle((req) => {
  const w = me(req), p = seeProject(w, Number(req.params.jobId));
  const r = db.prepare("SELECT id, step_id, date, feet, user_id FROM project_feet WHERE id = ? AND project_id = ? AND removed_at IS NULL").get(Number(req.params.id), p.id) as { id: number; step_id: number; date: string; feet: number; user_id: number } | undefined;
  if (!r) throw new HttpError(404, "That footage line isn't there any more");
  const edit = can(w, "projects", "edit");
  if (!edit && !(mayFeet(w) && r.user_id === w.id)) throw new HttpError(403, "Only your own footage, or with Change on Projects");
  if (!edit) checkDay(w, r.date);
  const feet = feetOf(req.body?.feet, 200000);
  if (!feet) db.prepare("UPDATE project_feet SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(w.name, r.id);
  else db.prepare("UPDATE project_feet SET feet = ?, changed_by = ?, changed_at = datetime('now') WHERE id = ?").run(feet, w.name, r.id);
  log(p.id, w, feet ? `Changed footage for ${us(r.date)}` : `Took off footage for ${us(r.date)}`, { id: r.id, step: r.step_id, feet: r.feet }, { id: r.id, step: r.step_id, feet: feet ?? 0 });
  return { ok: true };
}));

/* ---- change orders (Money + Change): added, changed (status pending / approved / rejected) and taken off (kept) ---- */
const CO_STATUS = ["pending", "approved", "rejected"];
const coWho = (req: Request) => { const w = me(req, "edit"); if (!seesMoney(w)) throw new HttpError(403, "Change orders are money: only full access and roles with the Money tag"); return w; };
const coBody = (b: any) => {
  const status = CO_STATUS.includes(b?.status) ? b.status : "pending", amount = moneyOf(b?.amount);
  if (amount == null) throw new HttpError(400, "Enter the change order's amount");
  return { number: str(b?.number, 40), date: dateOr(b?.date) || centralToday(), description: str(b?.description, 1000), amount, status };
};
projectsRouter.post("/:jobId/cos", handle((req) => {
  const w = coWho(req), p = seeProject(w, Number(req.params.jobId)), c = coBody(req.body);
  const id = db.prepare("INSERT INTO project_cos (project_id, number, date, description, amount, status, by_name) VALUES (?, ?, ?, ?, ?, ?, ?)").run(p.id, c.number, c.date, c.description, c.amount, c.status, w.name).lastInsertRowid;
  log(p.id, w, `Added change order ${c.number || "#" + id}`, null, c);
  return { ok: true };
}));
projectsRouter.put("/:jobId/cos/:id", handle((req) => {
  const w = coWho(req), p = seeProject(w, Number(req.params.jobId));
  const old = db.prepare("SELECT id, number, date, description, amount, status FROM project_cos WHERE id = ? AND project_id = ? AND removed_at IS NULL").get(Number(req.params.id), p.id) as { id: number; number: string; date: string; description: string; amount: number; status: string } | undefined;
  if (!old) throw new HttpError(404, "That change order isn't there any more");
  if (req.body?.remove) {
    db.prepare("UPDATE project_cos SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(w.name, old.id);
    log(p.id, w, `Took off change order ${old.number || "#" + old.id}`, old, null); return { ok: true };
  }
  const c = coBody(req.body);
  db.prepare("UPDATE project_cos SET number = ?, date = ?, description = ?, amount = ?, status = ?, changed_by = ?, changed_at = datetime('now') WHERE id = ?").run(c.number, c.date, c.description, c.amount, c.status, w.name, old.id);
  log(p.id, w, `Changed change order ${c.number || "#" + old.id}`, old, c);
  return { ok: true };
}));
