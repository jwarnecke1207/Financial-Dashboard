import express, { Router, Request } from "express";
import path from "path";
import { db, dataDir } from "../db";
import { whoIs, can, unlimited, jobAllowed, deniedMessage, requestCompanyName, Who } from "../access";
import { logAccess } from "../accessLog";
import { isForemanRole } from "../oqDue";
import { ticketPdf } from "../ticketPdf";
import { RULES } from "../rules";
import { HttpError, centralToday, mondayOf } from "../shared";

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

const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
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

type Row = { id: number; job_id: number | null; date: string; start_min: number | null; end_min: number | null; crew: string; data: string; created_by: number | null; created_at: string;
  approved_by: string | null; approved_at: string | null; job_number: string | null; description: string | null; sid: number | null; by_name: string | null };
const SEL = `SELECT t.id, t.job_id, t.date, t.start_min, t.end_min, t.crew, t.data, t.created_by, t.created_at, t.approved_by, t.approved_at,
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
  const c = coOf(w);
  if (!r || (c != null && r.sid !== c) || !ftSees(w, r)) throw new HttpError(404, "Field ticket not found");
  return r;
}
/** may this login approve / fix this ticket: Change here (never own-only); once approved, fixing is full access only */
const approves = (w: Who) => can(w, "fieldtickets", "edit") && !ownOnly(w);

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
  const w = me(req), r = getOne(w, Number(req.params.id));
  const files = db.prepare("SELECT id, name, size, uploaded_by AS by, uploaded_at AS at FROM ticket_files WHERE ticket_id = ? AND removed_at IS NULL ORDER BY id").all(r.id);
  const log = db.prepare("SELECT by_name AS by, at, what, before, after FROM ticket_changes WHERE ticket_id = ? ORDER BY id DESC").all(r.id) as { before: string | null; after: string | null }[];
  const hours = db.prepare("SELECT u.name, SUM(te.hours) AS h FROM time_entries te JOIN users u ON u.id = te.user_id WHERE te.ticket_id = ? GROUP BY te.user_id ORDER BY u.name").all(r.id);
  const may = approves(w) && (!r.approved_at || w.full);
  return { id: r.id, jobNumber: r.job_number, description: r.description, date: r.date, start: r.start_min, end: r.end_min, crew: json(r.crew, []), values: json(r.data, {}), files,
    by: r.by_name || "", at: r.created_at, ok: r.approved_by ? { by: r.approved_by, at: r.approved_at } : null, hours, since: approvalsFrom(),
    log: log.map((l) => ({ ...l, before: json(l.before, null), after: json(l.after, null) })), canFix: may, canApprove: approves(w) && !r.approved_at, canUndo: approves(w) && !!r.approved_at };
}));

/* the ticket's PDF (the same one Download reports puts in its zip), with who approved it */
fieldTicketsRouter.get("/:id(\\d+)/pdf", (req, res) => {
  try {
    const w = me(req), r = getOne(w, Number(req.params.id));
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
  const w = me(req, "edit"), r = getOne(w, Number(req.params.id));
  if (!approves(w)) throw new HttpError(403, "Only a superintendent or the office fixes a field ticket");
  if (r.approved_at && !w.full) throw new HttpError(409, "This ticket is approved. Undo the approval first to fix it.");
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
