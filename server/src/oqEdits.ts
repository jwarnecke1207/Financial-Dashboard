import { db } from "./db";
import { HttpError } from "./shared";

/*
  OQ dates typed on the dashboard (the owner, 2026-11-20: "on the OQs page, i need the user to be able to edit the dates"; answers: every kind of
  date: each person's expiration by customer, each task's date, Orientations, Evaluations and the Testing Schedule; whoever has Change on the OQ
  pages; the next upload: the newer date wins).
  An edit writes the date where the uploads put theirs (oq_people, oq_tasks, oq_lists), so every page and Needs your attention read it as before,
  and keeps a row here with the uploaded date it replaced (base). Each upload passes its dates through `incoming()` first: a typed date stays
  unless the upload brings a different date that is LATER than the typed one (a real renewal), which wins and closes the edit. So the upload's
  preview and its change log already show what stays. Kinds:
    person: ref = oq_people.pkey, field = atmos | enterprise | etc | oneok | fusion
    task:   ref = source|client|ext_id (ISN, Atmos, ISN-0274...), field = the task (M14)
    list:   ref = kind|emp_no (or n:<name>), field = a list's date (Evaluations: test, evalDate; Orientations: expires, date; Schedule: test)
*/
db.exec(`
  CREATE TABLE IF NOT EXISTS oq_date_edits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL, ref TEXT NOT NULL, field TEXT NOT NULL,
    value TEXT NOT NULL DEFAULT '', base TEXT NOT NULL DEFAULT '',   -- the typed date ('' = blank) and the uploaded date it replaced
    label TEXT, by TEXT, at TEXT NOT NULL DEFAULT (datetime('now')),
    closed_at TEXT, closed_why TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_oq_date_edits ON oq_date_edits(kind, ref, field) WHERE closed_at IS NULL;
`);

export const PERSON_DATES = ["atmos", "enterprise", "etc", "oneok", "fusion"] as const;
export const LIST_DATES: Record<string, string[]> = { evals: ["test", "evalDate"], orient: ["expires", "date"], sched: ["test"] };
type Edit = { id: number; kind: string; ref: string; field: string; value: string; base: string; label: string | null; by: string | null; at: string };
const key = (kind: string, ref: string, field: string) => `${kind}\u0001${ref}\u0001${field}`;
export const listRef = (kind: string, emp: string | null, name: string) => `${kind}|${emp || "n:" + String(name || "").trim().toLowerCase()}`;
export const isDay = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v + "T00:00:00Z"));

/** the dates typed and still standing */
export const openEdits = (kind?: string) => db.prepare(`SELECT id, kind, ref, field, value, base, label, by, at FROM oq_date_edits WHERE closed_at IS NULL${kind ? " AND kind = ?" : ""} ORDER BY id`).all(...(kind ? [kind] : [])) as unknown as Edit[];

/** for an upload: what each typed date does to the uploaded one. take(kind, ref, field, uploaded) gives the date to store; done(by) closes the edits
    the upload won (call it after the upload is saved; a dry run doesn't). */
export function incoming() {
  const edits = new Map(openEdits().map((e) => [key(e.kind, e.ref, e.field), e])), won: { e: Edit; to: string }[] = [];
  const take = (kind: string, ref: string, field: string, uploaded: string | null | undefined) => {
    const e = edits.get(key(kind, ref, field)), up = uploaded ?? "";
    if (!e) return uploaded ?? null;
    if (up !== e.base && up && (!e.value || up > e.value)) { won.push({ e, to: up }); edits.delete(key(kind, ref, field)); return up; } // a renewal on the upload
    return e.value || null; // the typed date stays
  };
  const done = (by: string) => { const c = db.prepare("UPDATE oq_date_edits SET closed_at = datetime('now'), closed_why = ? WHERE id = ?"); for (const { e, to } of won) c.run(`${by}: the upload has a later date (${to})`, e.id); return won.length; };
  return { take, done, has: (kind: string) => [...edits.values()].some((e) => e.kind === kind), won };
}

/** type a date: stores it where the uploads keep theirs, keeps the edit (base = the uploaded date it replaces), logs it with the other changes */
export function setDate(by: string, kind: string, ref: string, field: string, value: string, label: string) {
  if (value && !isDay(value)) throw new HttpError(400, "That isn't a date");
  const prev = db.prepare("SELECT id, base FROM oq_date_edits WHERE closed_at IS NULL AND kind = ? AND ref = ? AND field = ?").get(kind, ref, field) as { id: number; base: string } | undefined;
  let now = "";
  db.exec("BEGIN");
  try {
    if (kind === "person") {
      if (!(PERSON_DATES as readonly string[]).includes(field)) throw new HttpError(400, "Not an OQ expiration");
      const p = db.prepare(`SELECT id, ${field} AS v FROM oq_people WHERE pkey = ?`).get(ref) as { id: number; v: string | null } | undefined; if (!p) throw new HttpError(404, "That person isn't on the OQ tracker");
      now = p.v ?? ""; if (now === value) { db.exec("ROLLBACK"); return { same: true }; }
      db.prepare(`UPDATE oq_people SET ${field} = ?, updated_at = datetime('now') WHERE id = ?`).run(value || null, p.id);
      db.prepare("INSERT INTO oq_changes (person_id, field, before, after, by) VALUES (?, ?, ?, ?, ?)").run(p.id, field, now || null, value || null, `${by} (typed)`);
    } else if (kind === "task") {
      const [source, client, ext] = ref.split("|");
      const t = db.prepare("SELECT expires FROM oq_tasks WHERE source = ? AND client = ? AND ext_id = ? AND task = ?").get(source, client, ext, field) as { expires: string } | undefined;
      if (!t) throw new HttpError(404, "That task isn't on their ISN export");
      if (!value) throw new HttpError(400, "A task needs a date (it's on their ISN export)");
      now = t.expires; if (now === value) { db.exec("ROLLBACK"); return { same: true }; }
      db.prepare("UPDATE oq_tasks SET expires = ? WHERE source = ? AND client = ? AND ext_id = ? AND task = ?").run(value, source, client, ext, field);
      const nm = (db.prepare("SELECT name FROM oq_task_people WHERE source = ? AND client = ? AND ext_id = ?").get(source, client, ext) as { name: string } | undefined)?.name ?? label;
      db.prepare("INSERT INTO oq_task_log (source, client, ext_id, name, task, before, after, by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(source, client, ext, nm, field, now, value, `${by} (typed)`);
    } else if (kind === "list") {
      const [lk, who] = ref.split("|"); if (!LIST_DATES[lk]?.includes(field)) throw new HttpError(400, "Not a date on that list");
      const rows = (db.prepare("SELECT id, emp_no, name, data FROM oq_lists WHERE kind = ?").all(lk) as { id: number; emp_no: string | null; name: string; data: string }[]).filter((r) => listRef(lk, r.emp_no, r.name) === ref);
      if (!rows.length) throw new HttpError(404, "They aren't on that list any more");
      const d0 = JSON.parse(rows[0].data || "{}"); now = String(d0[field] ?? ""); if (now === value) { db.exec("ROLLBACK"); return { same: true }; }
      for (const r of rows) { const d = JSON.parse(r.data || "{}"); if (value) d[field] = value; else delete d[field]; db.prepare("UPDATE oq_lists SET data = ? WHERE id = ?").run(JSON.stringify(d), r.id); }
      const pid = (db.prepare("SELECT id FROM oq_people WHERE emp_no = ? AND emp_no <> ''").get(who) as { id: number } | undefined)?.id;
      if (pid) db.prepare("INSERT INTO oq_changes (person_id, field, before, after, by) VALUES (?, ?, ?, ?, ?)").run(pid, `${lk}:${field}`, now || null, value || null, `${by} (typed)`);
    } else throw new HttpError(400, "Unknown kind of OQ date");
    if (prev) db.prepare("UPDATE oq_date_edits SET closed_at = datetime('now'), closed_why = 'typed again' WHERE id = ?").run(prev.id);
    db.prepare("INSERT INTO oq_date_edits (kind, ref, field, value, base, label, by) VALUES (?, ?, ?, ?, ?, ?, ?)").run(kind, ref, field, value, prev ? prev.base : now, label, by);
    db.exec("COMMIT");
  } catch (e) { try { db.exec("ROLLBACK"); } catch { /* already */ } throw e; }
  return { ok: true, before: now, after: value };
}
