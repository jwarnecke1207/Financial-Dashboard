import { db } from "./db";
import { Who, can, unlimited } from "./access";
import { HttpError } from "./shared";
import { entrySnap, logEntryChanges } from "./entryChanges";

/*
  Time edits reviewed by payroll (the owner, 2026-11-13: "once they submit it, the superintendent can edit it, but the person doing payroll
  gets a tag that says edited and the ability to accept or deny the edit. Keep it within the process. small buttons and line dropdowns").
  Every change to a time entry already keeps the first values (orig_date, orig_job_id, orig_start, orig_end, orig_hours) and who changed it
  (edited_by). An edit by anyone but payroll marks the entry edit_review = 'pending': Payroll shows the line with an Edited tag that drops
  down the before and after, with Accept and Deny. Accept keeps the edit; Deny puts the first values back. Each decision is logged with
  the entry as it was (entry_edit_reviews). An edit made by payroll itself needs no review ('accepted').
  Deny goes back to the entry as it stood just before the edit waiting (review_base: date, job, start, end, hours), so an edit payroll
  accepted earlier stays; several edits in a row before payroll looks are one review, back to before the first of them.
*/
db.exec(`CREATE TABLE IF NOT EXISTS entry_edit_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT, entry_id INTEGER NOT NULL, action TEXT NOT NULL, by_name TEXT, at TEXT NOT NULL DEFAULT (datetime('now')),
  before TEXT, after TEXT
)`);
for (const c of ["edit_review TEXT", "edit_review_by TEXT", "edit_review_at TEXT", "review_base TEXT"]) { try { db.exec(`ALTER TABLE time_entries ADD COLUMN ${c}`); } catch { /* there already */ } }
// the lines waiting for payroll, counted on every Needs-your-attention load: only reviewed lines are in it (the check-up, 2026-11-17)
db.exec("CREATE INDEX IF NOT EXISTS idx_time_entries_review ON time_entries(edit_review, edited_at) WHERE edit_review IS NOT NULL");

/** the person doing payroll: change access to Payroll, every company */
export const reviewsPay = (w: Who | null | undefined) => !!w && can(w, "payroll", "edit") && unlimited(w);

export type Base = { date: string; job_id: number; start: string; end: string; hours: number };
/** the entries as they stand now (call before changing them): what Deny goes back to */
export function baseOf(ids: number[]): Map<number, Base> {
  if (!ids.length) return new Map();
  return new Map((db.prepare(`SELECT id, date, job_id, start_time AS start, end_time AS end, hours FROM time_entries WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) as unknown as (Base & { id: number })[]).map(({ id, ...b }) => [id, b]));
}
/** after an edit: waiting for payroll, unless payroll made it. before = baseOf() taken just before the change */
export function markEdited(ids: number[], w: Who | null | undefined, before: Map<number, Base>) {
  for (const id of ids) {
    if (reviewsPay(w)) { db.prepare("UPDATE time_entries SET edit_review = 'accepted', edit_review_by = ?, edit_review_at = datetime('now'), review_base = NULL WHERE id = ?").run(w!.name, id); continue; }
    const b = before.get(id); if (!b) continue;
    // already waiting: keep the first base (Deny goes back to before all of them)
    db.prepare("UPDATE time_entries SET review_base = CASE WHEN edit_review = 'pending' AND review_base IS NOT NULL THEN review_base ELSE ? END, edit_review = 'pending', edit_review_by = NULL, edit_review_at = NULL WHERE id = ?").run(JSON.stringify(b), id);
  }
}

const hm = (t: string | null) => (t == null ? null : (() => { const [h, m] = String(t).split(":").map(Number); return h * 60 + (m || 0); })());
type Row = { id: number; date: string; s: string; f: string; h: number; base: string | null; od: string | null; os: string | null; oe: string | null; oh: number | null; ojn: string | null;
  jn: string; jd: string; uid: number; name: string; ext: string | null; eby: string | null; eat: string | null; er: string | null; rby: string | null; rat: string | null; source: string | null };
const SQL = `SELECT te.id, te.date, te.start_time AS s, te.end_time AS f, te.hours AS h, te.review_base AS base, te.orig_date AS od, te.orig_start AS os, te.orig_end AS oe, te.orig_hours AS oh, oj.job_number AS ojn,
  j.job_number AS jn, j.description AS jd, u.id AS uid, u.name, u.external_id AS ext, te.edited_by AS eby, te.edited_at AS eat, te.edit_review AS er, te.edit_review_by AS rby, te.edit_review_at AS rat, te.source
  FROM time_entries te JOIN users u ON u.id = te.user_id JOIN jobs j ON j.id = te.job_id LEFT JOIN jobs oj ON oj.id = te.orig_job_id`;
const jobNo = db.prepare("SELECT job_number AS jn FROM jobs WHERE id = ?");
const wasOf = (r: Row) => {
  let b: Base | null = null; try { b = r.base ? JSON.parse(r.base) : null; } catch { b = null; }
  if (b) return { date: b.date, job: (jobNo.get(b.job_id) as { jn: string } | undefined)?.jn ?? r.jn, s: hm(b.start), f: hm(b.end), hours: b.hours };
  return { date: r.od || r.date, job: r.ojn || r.jn, s: hm(r.os ?? r.s), f: hm(r.oe ?? r.f), hours: r.oh ?? r.h }; // (decided ones: the first values)
};
const shape = (r: Row) => ({ id: r.id, date: r.date, empNo: r.ext || String(r.uid), employee: r.name, job: r.jn, jobDesc: (r.jd || "").replace(r.jn, "").trim(), s: hm(r.s), f: hm(r.f), hours: r.h,
  was: wasOf(r), editedBy: r.eby || "", editedAt: r.eat || "", review: r.er || "", reviewedBy: r.rby || "", reviewedAt: r.rat || "" });

/** the edits waiting for payroll, oldest first, and the ones decided in the last 14 days */
export function editList() {
  const pending = (db.prepare(`${SQL} WHERE te.edit_review = 'pending' ORDER BY te.edited_at, te.id LIMIT 500`).all() as unknown as Row[]).map(shape);
  const decided = (db.prepare(`${SQL} WHERE te.edit_review IN ('accepted', 'denied') AND te.edit_review_at >= datetime('now', '-14 days') AND te.edit_review_by IS NOT NULL ORDER BY te.edit_review_at DESC LIMIT 100`).all() as unknown as Row[]).map(shape);
  return { pending, decided };
}
export const pendingEditCount = () => (db.prepare("SELECT COUNT(*) AS n FROM time_entries WHERE edit_review = 'pending'").get() as { n: number }).n;

/** accept (keep the edit) or deny (the first values back); logged with the entry before and after */
export function decideEdit(id: number, accept: boolean, w: Who) {
  if (!reviewsPay(w)) throw new HttpError(403, "Only payroll (change access to Payroll, every company) accepts or denies time edits");
  const before = db.prepare("SELECT * FROM time_entries WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!before) throw new HttpError(404, "That entry is no longer there");
  if (before.edit_review !== "pending") throw new HttpError(409, "That edit was already decided. Refresh the page.");
  const snap = entrySnap([id]); // the Time changes report (entryChanges.ts): a Deny puts values back
  db.exec("BEGIN IMMEDIATE");
  try {
    if (accept) db.prepare("UPDATE time_entries SET edit_review = 'accepted', edit_review_by = ?, edit_review_at = datetime('now'), review_base = NULL WHERE id = ?").run(w.name, id);
    else {
      // back to the entry as it stood before the edit (review_base); with none kept (an older edit), the first values. The edit stays in the log.
      let b: Base | null = null; try { b = before.review_base ? JSON.parse(String(before.review_base)) : null; } catch { b = null; }
      if (b) db.prepare("UPDATE time_entries SET date = ?, job_id = ?, start_time = ?, end_time = ?, hours = ?, edit_review = 'denied', edit_review_by = ?, edit_review_at = datetime('now'), review_base = NULL WHERE id = ?")
        .run(b.date, b.job_id, b.start, b.end, b.hours, w.name, id);
      else db.prepare(`UPDATE time_entries SET date = COALESCE(orig_date, date), job_id = COALESCE(orig_job_id, job_id), start_time = COALESCE(orig_start, start_time), end_time = COALESCE(orig_end, end_time),
        hours = COALESCE(orig_hours, hours), edit_review = 'denied', edit_review_by = ?, edit_review_at = datetime('now') WHERE id = ?`).run(w.name, id);
      const r = db.prepare("SELECT start_time AS s, source FROM time_entries WHERE id = ?").get(id) as { s: string; source: string | null };
      if (r.source == null) { const m = hm(r.s) ?? 0; db.prepare("UPDATE time_entries SET block = ? WHERE id = ?").run(m >= 1140 ? 2 : m >= 420 ? 1 : 3, id); } // (the billing block follows the start, as when it was entered)
    }
    const after = db.prepare("SELECT * FROM time_entries WHERE id = ?").get(id);
    db.prepare("INSERT INTO entry_edit_reviews (entry_id, action, by_name, before, after) VALUES (?, ?, ?, ?, ?)").run(id, accept ? "accepted" : "denied", w.name, JSON.stringify(before), JSON.stringify(after));
    if (!accept) logEntryChanges(snap, { id: w.id, name: w.name }, "Edit denied by payroll (put back)");
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    if (String((e as Error).message).includes("UNIQUE")) throw new HttpError(409, "Putting it back would duplicate another entry with the same times. Fix it by hand instead.");
    throw e;
  }
  return { ok: true };
}
