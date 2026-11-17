import { Router } from "express";
import { db } from "./db";
import { whoIs } from "./access";
import { HttpError } from "./shared";

/*
  Time changes (the owner, 2026-11-16: "a way to easily see the time entries that have been changed. So for every time entry line that gets
  changed, id like a report to show who, when, and what is was changed from/to").
  - Edits: every way of changing a line takes entrySnap() of the lines first and calls logEntryChanges() after (Time History's edit
    /dash/entries/update, Payroll's fix PATCH /dash/payroll/entries/:id, payroll's Deny in editReview.ts): one row per changed line in
    time_entry_changes with each field that changed, from -> to. A new way of changing time must do the same.
  - Deletes: every delete keeps a copy in deleted_entries (who, when, the whole line); the report reads them from there, so deletes,
    imports that replaced time, reverted imports and merges all show.
  - Edits made before this started: once (meta time_changes_2026), each edited line's first values (orig_*) -> now, by edited_by at edited_at.
  GET /dash/time-changes?from&to: full access (the page is in Admin).
*/
db.exec(`
  CREATE TABLE IF NOT EXISTS time_entry_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_id INTEGER NOT NULL,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    by_id INTEGER, by_name TEXT, how TEXT NOT NULL,
    emp_id INTEGER, emp TEXT, date TEXT, job TEXT,   -- the line as it is after the change
    changes TEXT NOT NULL                             -- JSON [[field, from, to], ...]
  );
  CREATE INDEX IF NOT EXISTS idx_time_entry_changes_at ON time_entry_changes(at);
  CREATE INDEX IF NOT EXISTS idx_time_entry_changes_entry ON time_entry_changes(entry_id);
`);

type Snap = { emp_id: number | null; emp: string | null; date: string | null; job: string | null; start: string | null; end: string | null; hours: number | null; notes: string | null; equip: string | null };
const FIELDS: [keyof Snap, string][] = [["emp", "Person"], ["date", "Date"], ["job", "Job"], ["start", "Start"], ["end", "End"], ["hours", "Hours"], ["notes", "Notes"], ["equip", "Equipment"]];
const same = (k: keyof Snap, a: unknown, b: unknown) => (k === "hours" ? Number(a ?? 0) === Number(b ?? 0) : String(a ?? "").trim() === String(b ?? "").trim());

/** the lines as they are now (take it before changing them) */
export function entrySnap(ids: number[]): Map<number, Snap> {
  if (!ids.length) return new Map();
  const rows = db.prepare(`SELECT te.id, te.user_id AS emp_id, u.name AS emp, te.date, j.job_number AS job, te.start_time AS start, te.end_time AS end, te.hours, te.notes,
      (SELECT group_concat(e.name, ', ') FROM time_entry_equipment x JOIN equipment e ON e.id = x.equipment_id WHERE x.time_entry_id = te.id) AS equip
    FROM time_entries te LEFT JOIN users u ON u.id = te.user_id LEFT JOIN jobs j ON j.id = te.job_id WHERE te.id IN (${ids.map(() => "?").join(",")})`).all(...ids) as unknown as (Snap & { id: number })[];
  return new Map(rows.map(({ id, ...s }) => [id, s]));
}
/** after a change: one row for each line that changed, with what changed (from -> to) */
export function logEntryChanges(before: Map<number, Snap>, by: { id: number | null; name: string }, how: string) {
  const after = entrySnap([...before.keys()]);
  const ins = db.prepare("INSERT INTO time_entry_changes (entry_id, by_id, by_name, how, emp_id, emp, date, job, changes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const [id, b] of before) {
    const a = after.get(id); if (!a) continue; // deleted: deleted_entries has it
    const diff = FIELDS.filter(([k]) => !same(k, b[k], a[k])).map(([k, l]) => [l, b[k] ?? "", a[k] ?? ""]);
    if (diff.length) ins.run(id, by.id, by.name, how, a.emp_id, a.emp, a.date, a.job, JSON.stringify(diff));
  }
}

/* once: the edits made before this log started (first values -> now), so the report isn't empty for them */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'time_changes_2026'").get()) {
  const rows = db.prepare(`SELECT te.id, te.user_id AS emp_id, u.name AS emp, te.date, j.job_number AS job, te.start_time AS start, te.end_time AS end, te.hours,
      te.orig_date, oj.job_number AS orig_job, te.orig_start, te.orig_end, te.orig_hours, te.edited_by, te.edited_at
    FROM time_entries te LEFT JOIN users u ON u.id = te.user_id LEFT JOIN jobs j ON j.id = te.job_id LEFT JOIN jobs oj ON oj.id = te.orig_job_id
    WHERE te.edited_at IS NOT NULL`).all() as Record<string, any>[];
  const ins = db.prepare("INSERT INTO time_entry_changes (entry_id, at, by_name, how, emp_id, emp, date, job, changes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  let n = 0;
  for (const r of rows) {
    const diff = ([["Date", r.orig_date, r.date], ["Job", r.orig_job, r.job], ["Start", r.orig_start, r.start], ["End", r.orig_end, r.end], ["Hours", r.orig_hours, r.hours]] as [string, unknown, unknown][])
      .filter(([l, f, t]) => f != null && f !== "" && (l === "Hours" ? Number(f) !== Number(t) : String(f) !== String(t)));
    if (diff.length) { ins.run(r.id, r.edited_at, r.edited_by || "", "Edited before this report started (first values, then now)", r.emp_id, r.emp, r.date, r.job, JSON.stringify(diff)); n++; }
  }
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('time_changes_2026', ?)").run(`${n} earlier edits added ${new Date().toISOString()}`);
  if (n) console.log(`Time changes: ${n} earlier edits added to the report`);
}

export const timeChangesRouter = Router();
const TZ = "America/Chicago"; // (the day a change was made, where the company works)
const ymd = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? "")) ? String(v) : "");
/** the changes made in the dates (Central time): edits and deletes, newest first */
timeChangesRouter.get("/", (req, res) => {
  try {
    const w = whoIs(req.user!.id); if (!w?.full) throw new HttpError(403, "Time changes are for full-access logins");
    const from = ymd(req.query.from), to = ymd(req.query.to); if (!from || !to) throw new HttpError(400, "Pick the from and to dates");
    // the day in Central time, daylight time too (2026-11-17: a fixed -6 hours put late-night changes on the wrong day): a day either side, then filtered
    const ct = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }), inDays = (at: unknown) => { const t = new Date(String(at).replace(" ", "T") + "Z"), d = isNaN(+t) ? String(at).slice(0, 10) : ct.format(t); return d >= from && d <= to; };
    const edits = (db.prepare(`SELECT id, entry_id AS entry, at, by_name AS by, how, emp_id AS empId, emp, date, job, changes FROM time_entry_changes WHERE substr(at, 1, 10) BETWEEN date(?, '-1 day') AND date(?, '+1 day') ORDER BY at DESC, id DESC LIMIT 5000`).all(from, to) as Record<string, any>[])
      .filter((r) => inDays(r.at)).map((r) => ({ ...r, kind: "edit", changes: JSON.parse(r.changes || "[]") }));
    const dels = (db.prepare(`SELECT id, entry_id AS entry, deleted_at AS at, deleted_by AS by, snapshot FROM deleted_entries WHERE substr(deleted_at, 1, 10) BETWEEN date(?, '-1 day') AND date(?, '+1 day') ORDER BY deleted_at DESC LIMIT 5000`).all(from, to) as Record<string, any>[])
      .filter((r) => inDays(r.at)).map((r) => {
        let s: Record<string, any> = {}; try { s = JSON.parse(r.snapshot || "{}"); } catch { /* none */ }
        const by = String(r.by || ""), how = /\(([^)]+)\)\s*$/.exec(by)?.[1];
        return { id: r.id, entry: r.entry, at: r.at, by: by.replace(/\s*\([^)]*\)\s*$/, ""), how: how ? `Deleted: ${how}` : "Deleted", empId: s.user_id ?? null, emp: s.employee ?? null, date: s.date ?? null, job: s.job ?? null, kind: "delete",
          changes: [["Start", s.start_time ?? "", ""], ["End", s.end_time ?? "", ""], ["Hours", s.hours ?? "", ""], ...(s.notes ? [["Notes", s.notes, ""]] : [])] };
      });
    const rows: Record<string, any>[] = [...edits, ...dels];
    res.json({ rows: rows.sort((a, b) => String(b.at).localeCompare(String(a.at))), from, to });
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
});
