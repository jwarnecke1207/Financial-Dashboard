import express, { Router, Request } from "express";
import path from "path";
import { db, dataDir } from "../db";
import { whoIs, can, unlimited, jobAllowed, deniedMessage, requestCompanyName, Who } from "../access";
import { logAccess } from "../accessLog";
import { isForemanRole } from "../oqDue";
import { ticketPdf } from "../ticketPdf";
import { RULES } from "../rules";
import { HttpError, centralToday, mondayOf, addDays } from "../shared";
import { checkEntryDays } from "../entryWindow";
import { splitTicketPdf, readPaperTicket, turnTicket, savePaperTicket, paperFail } from "./invoices";
import fs from "fs";

/*
  Field Tickets (the owner, 2026-11-30: "i need a form like the bore logs page but it has the field tickets from the time entry page").
  The owner's answers: Poly's leak field tickets only (Pipeline's daily tickets stay on its week calendar); superintendents, foremen and the
  office; approved like bore logs; a combo of "by job" (like Bore Logs) and "by foreman".
  - Who sees which: its own page (fieldtickets). Every company login (unlimited) every ticket in the page's company; a login held to areas,
    the tickets on its jobs (jobAllowed, like the ticket panel); a foreman (rank FOR or a Foreman role, without Change here) or a login held to
    its own time, only the tickets they saved or were on (ownOnly).
  - Approve: Change on Field Tickets (superintendents in their areas, the office). Until approved, they can fix the answers (Save); after
    that only full access. Undo approval puts it back. Every fix and approval is kept in ticket_changes (before and after).
  - Tickets dated before approvals started (meta ticket_approvals_from) aren't counted as waiting; they can still be approved.
  Nothing here has dollars. Photos are the ticket's own (ticket_files, dash.ts), opened through /dash/ticket-docs (ticketAccess lets this
  page's logins in by ftSees).
*/
export const fieldTicketsRouter = Router();

try { db.exec("ALTER TABLE tickets ADD COLUMN approved_by TEXT"); } catch { /* already there */ }
try { db.exec("ALTER TABLE tickets ADD COLUMN approved_at TEXT"); } catch { /* already there */ }
db.exec(`
  CREATE TABLE IF NOT EXISTS ticket_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL,
    by_id INTEGER, by_name TEXT,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    what TEXT NOT NULL,          -- Fixed / Approved / Approval undone
    before TEXT, after TEXT      -- the answers that changed (JSON), for a fix
  );
  CREATE INDEX IF NOT EXISTS idx_ticket_changes ON ticket_changes(ticket_id);
`);

/* when approvals start: tickets dated from this Monday on wait for approval */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'ticket_approvals_from'").get())
  db.prepare("INSERT INTO meta (key, value) VALUES ('ticket_approvals_from', ?)").run(mondayOf(centralToday()));
export const approvalsFrom = () => (db.prepare("SELECT value FROM meta WHERE key = 'ticket_approvals_from'").get() as { value: string } | undefined)?.value ?? "9999-12-31";

/* one time: superintendents approve, foremen look (the owner's answer, 2026-11-30), logged on each role */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'fieldtickets_access_2026'").get()) {
  const give = (like: string, level: "view" | "edit", why: string) => {
    const rows = db.prepare("SELECT id, name, access FROM access_positions WHERE name LIKE ? COLLATE NOCASE").all(like) as { id: number; name: string; access: string }[];
    for (const r of rows) {
      try {
        const a = JSON.parse(r.access || "{}"); a.pages = a.pages || {};
        if (a.pages.fieldtickets === "edit" || a.pages.fieldtickets === level) continue;
        a.pages.fieldtickets = level;
        db.prepare("UPDATE access_positions SET access = ? WHERE id = ?").run(JSON.stringify(a), r.id);
        logAccess({ id: null, name: "Dashboard update" } as never, null, `Position ${r.name}`, why);
      } catch (e) { console.error("field tickets access", e); }
    }
  };
  give("%superintendent%", "edit", "Field Tickets: added (change) — see the field tickets in their areas, fix and approve them");
  give("%foreman%", "view", "Field Tickets: added (view) — see the field tickets they saved or were on");
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('fieldtickets_access_2026', datetime('now'))").run();
}
/* one time: the round New button's "New field ticket" (the owner, 2026-11-30: "a function that allows foreman to submit field tickets without having
   the page ... a button like the safety button"): the "New field ticket button" tag for Foreman and Superintendent roles, logged on each role */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'ftnew_access_2026'").get()) {
  for (const like of ["%foreman%", "%superintendent%"]) for (const r of db.prepare("SELECT id, name, access FROM access_positions WHERE name LIKE ? COLLATE NOCASE").all(like) as { id: number; name: string; access: string }[]) {
    try {
      const a = JSON.parse(r.access || "{}"); a.pages = a.pages || {}; if (a.pages.ftnew) continue; a.pages.ftnew = "edit";
      db.prepare("UPDATE access_positions SET access = ? WHERE id = ?").run(JSON.stringify(a), r.id);
      logAccess({ id: null, name: "Dashboard update" } as never, null, `Position ${r.name}`, "New field ticket button: added — send a field ticket (filled in, or a photo of the paper) from the round New button");
    } catch (e) { console.error("ftnew access", e); }
  }
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('ftnew_access_2026', datetime('now'))").run();
}

const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
/** any signed-in login (their own tickets: Home's My field tickets, the New button) */
const anyone = (req: Request): Who => { const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive"); return w; };
const me = (req: Request, level: "view" | "edit" = "view"): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "fieldtickets", level)) throw new HttpError(403, deniedMessage("fieldtickets", level));
  return w;
};
const coId = (name: string) => (name ? (db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(name) as { id: number } | undefined)?.id ?? null : null);
/** the company whose tickets show: the page's for every-company logins, else the one the login is held to */
const coOf = (w: Who): number | null => (unlimited(w) ? coId(requestCompanyName()) : w.company ?? w.subsidiaryId ?? -1);
const rankOf = (uid: number) => String((db.prepare("SELECT rank FROM users WHERE id = ?").get(uid) as { rank: string | null } | undefined)?.rank || "").trim().toUpperCase();
/** a foreman (or a login held to its own time) sees only the tickets they saved or were on */
export const ownOnly = (w: Who) => !unlimited(w) && (w.limit !== "company" || (!can(w, "fieldtickets", "edit") && (rankOf(w.id) === "FOR" || isForemanRole(w))));
const onTicket = (w: Who, id: number, createdBy: number | null) => createdBy === w.id || !!db.prepare("SELECT 1 AS x FROM time_entries WHERE ticket_id = ? AND user_id = ? LIMIT 1").get(id, w.id);
/** may this login see this ticket on Field Tickets (also used by the ticket panel and its photos, dash.ts ticketAccess) */
export function ftSees(w: Who, t: { id: number; job_id: number | null; created_by: number | null }): boolean {
  if (!can(w, "fieldtickets")) return false;
  if (ownOnly(w)) return onTicket(w, t.id, t.created_by);
  if (unlimited(w)) return true;
  return t.job_id != null && jobAllowed(w, t.job_id);
}

type Row = { id: number; file_id: number | null; job_id: number | null; date: string; start_min: number | null; end_min: number | null; crew: string; data: string; created_by: number | null; created_at: string;
  approved_by: string | null; approved_at: string | null; job_number: string | null; description: string | null; sid: number | null; by_name: string | null };
const SEL = `SELECT t.id, t.file_id, t.job_id, t.date, t.start_min, t.end_min, t.crew, t.data, t.created_by, t.created_at, t.approved_by, t.approved_at,
  j.job_number, j.description, j.subsidiary_id AS sid, u.name AS by_name FROM tickets t LEFT JOIN jobs j ON j.id = t.job_id LEFT JOIN users u ON u.id = t.created_by`;
const json = <T>(s: string | null, d: T): T => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
/** the tickets this login sees in the page's company (rows) */
function mine(w: Who): Row[] {
  const c = coOf(w);
  let rows = db.prepare(`${SEL} WHERE (? IS NULL OR j.subsidiary_id = ?) ORDER BY t.date DESC, t.id DESC`).all(c, c) as unknown as Row[];
  if (ownOnly(w)) {
    const on = new Set((db.prepare("SELECT DISTINCT ticket_id AS t FROM time_entries WHERE user_id = ? AND ticket_id IS NOT NULL").all(w.id) as { t: number }[]).map((r) => r.t));
    rows = rows.filter((r) => r.created_by === w.id || on.has(r.id));
  } else if (!unlimited(w)) {
    const ok = new Map<number, boolean>(); rows = rows.filter((r) => r.job_id != null && (ok.get(r.job_id) ?? ok.set(r.job_id, jobAllowed(w, r.job_id)).get(r.job_id)!));
  }
  return rows;
}
function getOne(w: Who, id: number): Row {
  const r = db.prepare(`${SEL} WHERE t.id = ?`).get(id) as unknown as Row | undefined;
  if (!r) throw new HttpError(404, "Field ticket not found");
  if (r.created_by === w.id) return r; // (their own, from any company: Home's My field tickets)
  const c = coOf(w);
  if ((c != null && r.sid !== c) || !ftSees(w, r)) throw new HttpError(404, "Field ticket not found");
  return r;
}
/** may this login approve / fix this ticket: Change here (never own-only); once approved, fixing is full access only */
const approves = (w: Who) => can(w, "fieldtickets", "edit") && !ownOnly(w);
/** may this login fix this ticket's answers: an approver until it's approved (full access after), or whoever saved it until it's approved
    (the owner, 2026-11-30: foremen fix their own from Home "until approved") */
const fixes = (w: Who, r: Row) => (approves(w) && (!r.approved_at || w.full)) || (r.created_by === w.id && !r.approved_at);
/** the round New button's New field ticket, and reading a paper ticket: the tag, or an approver here */
const mayNew = (w: Who) => can(w, "ftnew") || approves(w);

/* the list: what each line shows, the ticket's hours (its time lines), how many photos */
fieldTicketsRouter.get("/", handle((req) => {
  const w = me(req), rows = mine(w), since = approvalsFrom();
  const hours = new Map((db.prepare("SELECT ticket_id AS t, SUM(hours) AS h, COUNT(DISTINCT user_id) AS n FROM time_entries WHERE ticket_id IS NOT NULL GROUP BY ticket_id").all() as { t: number; h: number; n: number }[]).map((r) => [r.t, r]));
  const files = new Map((db.prepare("SELECT ticket_id AS t, COUNT(*) AS n FROM ticket_files WHERE removed_at IS NULL GROUP BY ticket_id").all() as { t: number; n: number }[]).map((r) => [r.t, r.n]));
  const fixed = new Map((db.prepare("SELECT ticket_id AS t, COUNT(*) AS n FROM ticket_changes WHERE what = 'Fixed' GROUP BY ticket_id").all() as { t: number; n: number }[]).map((r) => [r.t, r.n]));
  const KEEP = ["workType", "foreman", "supervisor", "address", "leakNo", "projectNo", "repairDone", "fccName"];
  const tickets = rows.map((r) => {
    const v = json<Record<string, unknown>>(r.data, {}), crew = json<string[]>(r.crew, []), h = hours.get(r.id);
    return { id: r.id, date: r.date, jn: r.job_number || "", jd: r.description || "", s: r.start_min, e: r.end_min, crew, n: h?.n ?? crew.length, h: Math.round((h?.h ?? 0) * 100) / 100,
      v: Object.fromEntries(KEEP.filter((k) => v[k] != null && v[k] !== "").map((k) => [k, String(v[k])])), files: files.get(r.id) ?? 0, by: r.by_name || "", at: r.created_at,
      ok: r.approved_by ? { by: r.approved_by, at: r.approved_at } : null, fixed: fixed.get(r.id) ?? 0 };
  });
  return { tickets, since, edit: approves(w), full: w.full, own: ownOnly(w) };
}));

/* one ticket: every answer, its photos, its approval and its change log */
fieldTicketsRouter.get("/:id(\\d+)", handle((req) => {
  const w = anyone(req), r = getOne(w, Number(req.params.id));
  const files = db.prepare("SELECT id, name, size, uploaded_by AS by, uploaded_at AS at FROM ticket_files WHERE ticket_id = ? AND removed_at IS NULL ORDER BY id").all(r.id);
  const log = db.prepare("SELECT by_name AS by, at, what, before, after FROM ticket_changes WHERE ticket_id = ? ORDER BY id DESC").all(r.id) as { before: string | null; after: string | null }[];
  const hours = db.prepare("SELECT u.name, SUM(te.hours) AS h FROM time_entries te JOIN users u ON u.id = te.user_id WHERE te.ticket_id = ? GROUP BY te.user_id ORDER BY u.name").all(r.id);
  const may = fixes(w, r), scan = r.file_id ? db.prepare("SELECT name FROM job_files WHERE id = ? AND removed_at IS NULL").get(r.file_id) as { name: string } | undefined : undefined;
  return { id: r.id, jobNumber: r.job_number, description: r.description, date: r.date, start: r.start_min, end: r.end_min, crew: json(r.crew, []), values: json(r.data, {}), files,
    by: r.by_name || "", at: r.created_at, ok: r.approved_by ? { by: r.approved_by, at: r.approved_at } : null, hours, since: approvalsFrom(),
    log: log.map((l) => ({ ...l, before: json(l.before, null), after: json(l.after, null) })), canFix: may, canApprove: approves(w) && !r.approved_at, canUndo: approves(w) && !!r.approved_at,
    staff: approves(w) || w.full, scan: scan ? scan.name : null };
}));

/* the ticket's PDF (the same one Download reports puts in its zip), with who approved it */
fieldTicketsRouter.get("/:id(\\d+)/pdf", (req, res) => {
  try {
    const w = anyone(req), r = getOne(w, Number(req.params.id));
    const files = (db.prepare("SELECT stored, name, size FROM ticket_files WHERE ticket_id = ? AND removed_at IS NULL ORDER BY id").all(r.id) as { stored: string; name: string; size: number }[])
      .map((f) => ({ name: f.name, size: f.size, path: path.join(dataDir, "ticket-files", String(r.id), f.stored) }));
    const doc = ticketPdf(r, files, w.name);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="field-ticket-${r.id}.pdf"`);
    doc.pipe(res); doc.end();
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
});

/** a fixed answer, cleaned by the form's own fields (the rulebook's TICKET_FORM): yes/no, one of the choices, a number, a time, text */
type F = { k: string; l: string; t: string; o?: [string, string][] };
const FIELDS = new Map<string, F>((RULES.TICKET_FORM as { f: F[] }[]).flatMap((g) => g.f.map((f) => [f.k, f] as [string, F])));
function clean(k: string, v: unknown): string | number | null {
  const f = FIELDS.get(k); if (!f) return null;
  const s = (v == null ? "" : String(v)).replace(/\s+/g, " ").trim().slice(0, 300);
  if (!s) return "";
  if (f.t === "yn") return s === "yes" || s === "no" ? s : null;
  if (f.t === "radio") return (f.o || []).some((o) => o[0] === s) ? s : null;
  if (f.t === "check") return s === "true" || s === "yes" ? "yes" : "";
  if (f.t === "num") return /^\d+(\.\d+)?$/.test(s) ? Number(s) : null; // (Time Entry keeps numbers as numbers)
  if (f.t === "time") return /^\d{1,2}:\d{2} (AM|PM)$/.test(s) ? s : null; // (as Time Entry writes it: 7:30 AM)
  return s;
}
/* fix the answers (Save on the panel): only the answers that changed are written and logged */
fieldTicketsRouter.put("/:id(\\d+)", express.json({ limit: "200kb" }), handle((req) => {
  const w = anyone(req), r = getOne(w, Number(req.params.id));
  if (!fixes(w, r)) throw new HttpError(r.approved_at ? 409 : 403, r.approved_at ? "This ticket is approved. Undo the approval first to fix it." : "Only a superintendent, the office or whoever saved it fixes a field ticket");
  const body = req.body?.values; if (!body || typeof body !== "object") throw new HttpError(400, "Nothing to save");
  const cur = json<Record<string, unknown>>(r.data, {}), before: Record<string, unknown> = {}, after: Record<string, unknown> = {}, bad: string[] = [];
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    const c = clean(k, v); if (c == null) { if (FIELDS.has(k)) bad.push(k); continue; }
    if (String(cur[k] ?? "") === String(c)) continue;
    before[k] = cur[k] ?? ""; after[k] = c;
    if (c === "") delete cur[k]; else cur[k] = c;
  }
  if (bad.length) throw new HttpError(400, `Check these answers: ${bad.map((k) => FIELDS.get(k)!.l).join(", ")}`);
  if (!Object.keys(after).length) return { ok: true, changed: 0 };
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE tickets SET data = ? WHERE id = ?").run(JSON.stringify(cur), r.id);
    db.prepare("INSERT INTO ticket_changes (ticket_id, by_id, by_name, what, before, after) VALUES (?, ?, ?, 'Fixed', ?, ?)").run(r.id, w.id, w.name, JSON.stringify(before), JSON.stringify(after));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, changed: Object.keys(after).length };
}));
fieldTicketsRouter.post("/:id(\\d+)/:act(approve|undo)", handle((req) => {
  const w = me(req, "edit"), r = getOne(w, Number(req.params.id)), on = req.params.act === "approve";
  if (!approves(w)) throw new HttpError(403, "Only a superintendent or the office approves field tickets");
  if (on === !!r.approved_at) throw new HttpError(409, on ? "It's already approved" : "It isn't approved");
  db.prepare("UPDATE tickets SET approved_by = ?, approved_at = ? WHERE id = ?").run(on ? w.name : null, on ? new Date().toISOString().replace("T", " ").slice(0, 19) : null, r.id);
  db.prepare("INSERT INTO ticket_changes (ticket_id, by_id, by_name, what) VALUES (?, ?, ?, ?)").run(r.id, w.id, w.name, on ? "Approved" : "Approval undone");
  return { ok: true };
}));

/** Needs your attention: field tickets waiting for this login's approval (since approvals started), within its reach */
export function ticketsWaiting(w: Who, given = false): number {
  if (!approves(w) && !given) return 0;
  const since = approvalsFrom();
  return mine(w).filter((r) => !r.approved_at && r.date >= since).length;
}

/* ---- the owner, 2026-11-30: "a drag and drop function to upload physical sheets", "a function that allows foreman to submit field tickets
   without having the page", "They should be able to see field tickets that they entered on their home screen". Answers: superintendents and the
   office drop paper tickets on the Field Tickets page and check each one beside its scan (the Invoices reader, shared: invoices.ts); foremen use the
   round New button (New field ticket: fill it in, or a photo of the paper read for them to check); Home's My field tickets, fixed until approved. ---- */
const jobFor = (w: Who, jobNumber: unknown) => {
  const j = db.prepare("SELECT j.id, j.job_number AS jn, j.active, j.status, s.name AS co FROM jobs j LEFT JOIN subsidiaries s ON s.id = j.subsidiary_id WHERE j.job_number = ? COLLATE NOCASE")
    .get(String(jobNumber ?? "").trim()) as { id: number; jn: string; active: number; status: string | null; co: string | null } | undefined;
  if (!j || !(unlimited(w) || jobAllowed(w, j.id))) throw new HttpError(400, "Type a job # from your jobs");
  if (!RULES.ticketFor(j.co ?? "")) throw new HttpError(400, "That job doesn't take the leak field ticket");
  return j;
};
const raw = express.raw({ type: () => true, limit: "40mb" });
const paperWho = (req: Request) => { const w = anyone(req); if (!mayNew(w)) throw new HttpError(403, "Your login doesn't have the New field ticket button"); return w; };
fieldTicketsRouter.post("/paper/split", raw, async (req, res) => { try { paperWho(req); res.json(await splitTicketPdf(req.body)); } catch (e) { paperFail(res, e); } });
fieldTicketsRouter.post("/paper/read", raw, async (req, res) => { try { paperWho(req); res.json(await readPaperTicket(req.body)); } catch (e) { paperFail(res, e); } });
fieldTicketsRouter.post("/paper/turn", raw, async (req, res) => { try { paperWho(req); res.json(await turnTicket(req.body, Number(req.query.deg) || 0)); } catch (e) { paperFail(res, e); } });
/* save a checked paper ticket: its scan in the job's files, tied to that day's time on the job (like Invoices' loader), in this login's reach */
fieldTicketsRouter.post("/paper", express.json({ limit: "30mb" }), handle((req) => {
  const w = paperWho(req), b = (req.body ?? {}) as Record<string, any>, j = jobFor(w, b.job);
  if (!approves(w)) checkEntryDays(w, [String(b.date || "")]);
  const r = savePaperTicket({ id: w.id, name: w.name }, { ...b, job: j.jn });
  db.prepare("INSERT INTO ticket_changes (ticket_id, by_id, by_name, what) VALUES (?, ?, ?, 'Loaded from the paper ticket')").run(r.id, w.id, w.name);
  return r;
}));
/* a ticket filled in on the New button: the Time Entry form's answers (cleaned by the rulebook's fields), tied to that day's time on the job */
fieldTicketsRouter.post("/new", express.json({ limit: "1mb" }), handle((req) => {
  const w = paperWho(req), b = (req.body ?? {}) as Record<string, any>, j = jobFor(w, b.job), date = String(b.date || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, "Pick the ticket's date");
  if (j.status === "closed" || !j.active) throw new HttpError(400, "That job is closed");
  const staff = approves(w) || w.full;
  if (!staff) checkEntryDays(w, [date]);
  const v: Record<string, unknown> = {}, bad: string[] = [];
  for (const [k, x] of Object.entries(b.values && typeof b.values === "object" ? b.values : {})) { const c = clean(k, x); if (c == null) { if (FIELDS.has(k)) bad.push(FIELDS.get(k)!.l); } else if (c !== "") v[k] = c; }
  if (bad.length) throw new HttpError(400, `Check these answers: ${bad.join(", ")}`);
  if (!staff) {
    const miss = (RULES.TICKET_FORM as { when?: string; f: (F & { req?: number; when?: string })[] }[]).flatMap((g) => g.f.filter((f) => f.req && RULES.ticketWhen(g.when, v, false) && RULES.ticketWhen(f.when, v, false) && (v[f.k] == null || v[f.k] === "")).map((f) => f.l));
    if (miss.length) throw new HttpError(400, `Finish the field ticket: ${miss.join(", ")}`);
  }
  if (!b.again) {
    const dup = db.prepare("SELECT id FROM tickets WHERE job_id = ? AND date = ? AND created_by = ? LIMIT 1").get(j.id, date, w.id) as { id: number } | undefined;
    if (dup) throw new HttpError(409, "You already saved a field ticket for this job that day. Open it from My field tickets on Home to fix it, or Save again to add another one.");
  }
  const mins = (x: unknown) => { const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(String(x ?? "").trim()); if (!m) return null; let h = +m[1] % 12; if (/pm/i.test(m[3])) h += 12; return h * 60 + +m[2]; };
  db.exec("BEGIN");
  try {
    const crew = (db.prepare("SELECT DISTINCT u.name FROM time_entries te JOIN users u ON u.id = te.user_id WHERE te.job_id = ? AND te.date = ? ORDER BY u.name").all(j.id, date) as { name: string }[]).map((r) => r.name);
    const id = Number(db.prepare("INSERT INTO tickets (job_id, date, start_min, end_min, crew, data, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)").run(j.id, date, mins(b.start), mins(b.end), JSON.stringify(crew), JSON.stringify(v), w.id).lastInsertRowid);
    const linked = db.prepare("UPDATE time_entries SET ticket_id = ? WHERE job_id = ? AND date = ? AND ticket_id IS NULL").run(id, j.id, date).changes;
    db.prepare("INSERT INTO ticket_changes (ticket_id, by_id, by_name, what) VALUES (?, ?, ?, 'Sent from the New button')").run(id, w.id, w.name);
    db.exec("COMMIT");
    return { ok: true, id, job: j.jn, linked };
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}));
/* the jobs the New button offers: open jobs in this login's reach that take the leak field ticket */
fieldTicketsRouter.get("/jobs", handle((req) => {
  const w = anyone(req); if (!mayNew(w)) return { jobs: [] };
  const q = `%${String(req.query.q ?? "").trim().slice(0, 60)}%`;
  const rows = db.prepare(`SELECT j.id, j.job_number AS jn, j.description AS jd, s.name AS co FROM jobs j LEFT JOIN subsidiaries s ON s.id = j.subsidiary_id
    WHERE j.active = 1 AND (j.status IS NULL OR j.status <> 'closed') AND (j.job_number LIKE ? OR j.description LIKE ?) ORDER BY j.id DESC LIMIT 400`).all(q, q) as { id: number; jn: string; jd: string | null; co: string | null }[];
  return { jobs: rows.filter((r) => RULES.ticketFor(r.co ?? "") && (unlimited(w) || jobAllowed(w, r.id))).slice(0, 25).map((r) => ({ jn: r.jn, jd: r.jd || "" })) };
}));
/* Home's My field tickets: the ones this login saved in the last 3 weeks */
fieldTicketsRouter.get("/mine", handle((req) => {
  const w = anyone(req), since = approvalsFrom();
  const rows = db.prepare(`${SEL} WHERE t.created_by = ? AND t.date >= ? ORDER BY t.date DESC, t.id DESC LIMIT 100`).all(w.id, addDays(centralToday(), -21)) as unknown as Row[];
  return { since, canNew: mayNew(w), tickets: rows.map((r) => { const v = json<Record<string, unknown>>(r.data, {});
    return { id: r.id, date: r.date, jn: r.job_number || "", address: String(v.address ?? ""), leakNo: String(v.leakNo ?? ""), workType: String(v.workType ?? ""), ok: r.approved_by ? { by: r.approved_by, at: r.approved_at } : null, fix: fixes(w, r), paper: !!r.file_id }; }) };
}));
/* a paper ticket's scan (kept in the job's files) */
fieldTicketsRouter.get("/:id(\\d+)/scan", (req, res) => {
  try {
    const w = anyone(req), r = getOne(w, Number(req.params.id));
    const f = r.file_id ? db.prepare("SELECT job_id, name, stored FROM job_files WHERE id = ? AND removed_at IS NULL").get(r.file_id) as { job_id: number; name: string; stored: string } | undefined : undefined;
    const p = f ? path.join(dataDir, "job-files", String(f.job_id), f.stored) : "";
    if (!f || !fs.existsSync(p)) throw new HttpError(404, "This ticket has no paper scan");
    res.setHeader("Content-Type", /\.pdf$/i.test(f.name) ? "application/pdf" : /\.png$/i.test(f.name) ? "image/png" : /\.webp$/i.test(f.name) ? "image/webp" : "image/jpeg");
    res.setHeader("Content-Disposition", `inline; filename="field-ticket-${r.id}${path.extname(f.name)}"`);
    fs.createReadStream(p).pipe(res);
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
});
