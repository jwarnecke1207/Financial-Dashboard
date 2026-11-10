import express, { Request, Response } from "express";
import { db } from "../db";
import { whoIs, can, unlimited, deniedMessage, Who } from "../access";

/*
  Find duplicates (Payroll and Time History): time that would be paid twice.
    same     one person, one day, two or more entries whose times overlap: the exact same time on two jobs, or
             overlapping times (often the same shift entered twice, once by the import and once in the app)
    names    the same entry (job, day, start and end) on two people whose names look alike: usually an import that put
             someone's time on a namesake. Crews share times all the time, so only look-alike names count.
  Each can be marked "not a duplicate" (time_dupe_ok), so it stops showing. Deleting uses /dash/entries/delete, which keeps a
  copy in deleted_entries; POST /restore puts deleted entries back.
  Every company only (no data limit), with Time History or Payroll; deleting and putting back need change access to Time History.
*/
export const timeDupesRouter = express.Router();

class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }
const wrap = (fn: (req: Request) => unknown) => (req: Request, res: Response) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
function who(req: Request, edit = false): Who {
  const w = whoIs(req.user!.id);
  if (!w) throw new HttpError(401, "Account is inactive");
  if (!unlimited(w)) throw new HttpError(403, "Finding duplicates needs access to every company");
  if (edit ? !can(w, "history", "edit") : !can(w, "history") && !can(w, "payroll")) throw new HttpError(403, deniedMessage("history", edit ? "edit" : "view"));
  return w;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const mins = (hm: string) => { const [h, m] = String(hm).split(":").map(Number); const v = h * 60 + (m || 0); return v >= 1440 ? 0 : v; };
const r2 = (n: number) => Math.round(n * 100) / 100;

/** "Elder F. Pérez Torres" → ["elder", "perez", "torres"] (single letters dropped) */
const tokens = (n: string) => String(n || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z ]/g, " ").split(/\s+/).filter((t) => t.length > 1);
function lev(a: string, b: string) {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; }
  }
  return d[b.length];
}
/** How alike two names are, 0 to 1. Two names count when they're the same, one's words are all in the other (2+ words), or they're spelled almost the same. */
export function nameAlike(a: string, b: string): number {
  const ta = tokens(a), tb = tokens(b); if (!ta.length || !tb.length) return 0;
  const ja = ta.join(" "), jb = tb.join(" ");
  if (ja === jb) return 1;
  const [short, long] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  if (short.length >= 2 && short.every((t) => long.includes(t))) return 0.9;
  const sa = [...ta].sort().join(" "), sb = [...tb].sort().join(" "); // same words, another order
  if (sa === sb) return 0.95;
  const ratio = 1 - lev(ja, jb) / Math.max(ja.length, jb.length);
  return ratio >= 0.85 ? r2(ratio) : 0;
}

type Row = { id: number; uid: number; name: string; ext: string | null; jid: number; jn: string; jd: string | null; date: string; s: string; f: string; h: number;
  notes: string | null; source: string | null; created_at: string; by: string | null; rank: string | null };
const entryOut = (r: Row) => ({
  id: r.id, job: r.jn, jobDesc: `${r.jn} ${(r.jd || "").replace(r.jn, "").trim()}`.trim(), start: r.s, end: r.f, hours: r2(r.h), notes: r.notes || "",
  how: r.source === "import" ? "Imported" : "Entered in the app", by: r.by || "", at: r.created_at, rank: r.rank || "",
});

timeDupesRouter.get("/", wrap((req) => {
  who(req);
  const from = String(req.query.from || ""), to = String(req.query.to || "");
  if (!DAY.test(from) || !DAY.test(to) || from > to) throw new HttpError(400, "Pick a from and to date");
  if ((Date.parse(to) - Date.parse(from)) / 864e5 > 93) throw new HttpError(400, "Look at 3 months or less at a time");
  const showAll = req.query.all === "1";
  const ok = new Set((db.prepare("SELECT key FROM time_dupe_ok").all() as { key: string }[]).map((x) => x.key));
  const rows = db.prepare(`
    SELECT te.id, te.user_id AS uid, u.name, u.external_id AS ext, te.job_id AS jid, j.job_number AS jn, j.description AS jd, te.date, te.start_time AS s, te.end_time AS f,
           te.hours AS h, te.notes, te.source, te.created_at, COALESCE(NULLIF(te.entered_by, ''), cb.name) AS by, te.rank
    FROM time_entries te JOIN users u ON u.id = te.user_id JOIN jobs j ON j.id = te.job_id LEFT JOIN users cb ON cb.id = te.created_by
    WHERE te.date BETWEEN ? AND ? ORDER BY te.user_id, te.date, te.start_time`).all(from, to) as unknown as Row[];

  // 1. one person, one day: entries whose times overlap, joined into groups
  const same: unknown[] = []; let sameHidden = 0;
  const byDay = new Map<string, Row[]>();
  for (const r of rows) { const k = r.uid + "|" + r.date; (byDay.get(k) || byDay.set(k, []).get(k)!).push(r); }
  for (const list of byDay.values()) {
    if (list.length < 2) continue;
    const iv = list.map((r) => ({ r, s: mins(r.s), f: mins(r.f) })).filter((x) => x.f > x.s).sort((a, b) => a.s - b.s || a.f - b.f);
    let grp: typeof iv = [], end = -1;
    const flush = () => {
      if (grp.length >= 2) {
        const ids = grp.map((x) => x.r.id).sort((a, b) => a - b), key = "s:" + ids.join(",");
        // hours paid twice: what the entries add up to, less the clock time they cover
        let cover = 0, cs = -1, ce = -1;
        for (const x of grp) { if (x.s > ce) { cover += ce - cs; cs = x.s; ce = x.f; } else ce = Math.max(ce, x.f); }
        cover += ce - cs;
        const exact = grp.every((x) => x.s === grp[0].s && x.f === grp[0].f);
        const r0 = grp[0].r, sum = grp.reduce((a, x) => a + x.r.h, 0);
        const extra = r2(exact ? sum - Math.max(...grp.map((x) => x.r.h)) : Math.max(0, sum - cover / 60)); // exact: all but one; overlap: past the clock time
        if (ok.has(key)) sameHidden++;
        if (!ok.has(key) || showAll) same.push({ key, kind: exact ? "exact" : "overlap", uid: r0.uid, name: r0.name, ext: r0.ext || "", date: r0.date, extraHours: extra, dismissed: ok.has(key), entries: grp.map((x) => entryOut(x.r)) });
      }
      grp = []; end = -1;
    };
    for (const x of iv) { if (grp.length && x.s >= end) flush(); grp.push(x); end = Math.max(end, x.f); }
    flush();
  }

  // 2. the same entry on two people with look-alike names
  const byEntry = new Map<string, Row[]>();
  for (const r of rows) { const k = `${r.jid}|${r.date}|${r.s}|${r.f}`; (byEntry.get(k) || byEntry.set(k, []).get(k)!).push(r); }
  const pairs = new Map<string, { a: Row; b: Row; alike: number; items: { a: Row; b: Row }[] }>(); const alikeCache = new Map<string, number>();
  for (const list of byEntry.values()) {
    if (list.length < 2) continue;
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      let [a, b] = [list[i], list[j]]; if (a.uid === b.uid) continue; if (a.uid > b.uid) [a, b] = [b, a];
      const pk = a.uid + "-" + b.uid;
      let alike = alikeCache.get(pk); if (alike == null) alikeCache.set(pk, (alike = nameAlike(a.name, b.name)));
      if (!alike) continue;
      const p = pairs.get(pk) || pairs.set(pk, { a, b, alike, items: [] }).get(pk)!; p.items.push({ a, b });
    }
  }
  const perUser = new Map<number, number>(); for (const r of rows) perUser.set(r.uid, (perUser.get(r.uid) || 0) + 1);
  const entriesOf = (uid: number) => perUser.get(uid) || 0;
  const names: unknown[] = []; let namesHidden = 0;
  for (const [pk, p] of pairs) {
    const key = "n:" + pk; if (ok.has(key)) namesHidden++;
    if (ok.has(key) && !showAll) continue;
    const person = (r: Row) => ({ uid: r.uid, name: r.name, ext: r.ext || "", entriesInRange: entriesOf(r.uid), hours: r2(p.items.reduce((a, x) => a + (x.a.uid === r.uid ? x.a.h : x.b.h), 0)) });
    names.push({ key, alike: p.alike, dismissed: ok.has(key), a: person(p.a), b: person(p.b),
      items: p.items.sort((x, y) => x.a.date.localeCompare(y.a.date) || x.a.s.localeCompare(y.a.s)).map((x) => ({ date: x.a.date, a: entryOut(x.a), b: entryOut(x.b) })) });
  }
  
  (same as { extraHours: number }[]).sort((x, y) => y.extraHours - x.extraHours);
  (names as { items: unknown[]; alike: number }[]).sort((x, y) => y.alike - x.alike || y.items.length - x.items.length);
  return { from, to, same, names, hidden: { same: sameHidden, names: namesHidden }, extraHours: r2((same as { extraHours: number; dismissed: boolean }[]).filter((g) => !g.dismissed).reduce((a, g) => a + g.extraHours, 0)) };
}));

/** "Not a duplicate" (or undo that with undo: true) */
timeDupesRouter.post("/ok", wrap((req) => {
  const w = who(req, true); const key = String(req.body?.key || "");
  if (!/^(s:\d+(,\d+)+|n:\d+-\d+)$/.test(key)) throw new HttpError(400, "Unknown group");
  if (req.body?.undo) db.prepare("DELETE FROM time_dupe_ok WHERE key = ?").run(key);
  else db.prepare("INSERT OR REPLACE INTO time_dupe_ok (key, by_name) VALUES (?, ?)").run(key, w.name);
  return { ok: true };
}));

/** Put deleted entries back, from the copies kept when they were deleted (their equipment links aren't kept, so those don't come back). */
timeDupesRouter.post("/restore", wrap((req) => {
  const w = who(req, true);
  const ids = Array.isArray(req.body?.ids) ? (req.body.ids as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  if (!ids.length) throw new HttpError(400, "ids are required");
  const cols = new Set((db.prepare("PRAGMA table_info(time_entries)").all() as { name: string }[]).map((c) => c.name));
  const snapOf = db.prepare("SELECT id, snapshot FROM deleted_entries WHERE entry_id = ? AND restored_at IS NULL ORDER BY id DESC LIMIT 1");
  let restored = 0; const failed: number[] = [];
  db.exec("BEGIN");
  try {
    for (const id of ids) {
      const d = snapOf.get(id) as { id: number; snapshot: string } | undefined; if (!d) { failed.push(id); continue; }
      const o = JSON.parse(d.snapshot) as Record<string, unknown>; const keys = Object.keys(o).filter((k) => cols.has(k));
      try {
        db.prepare(`INSERT INTO time_entries (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...(keys.map((k) => o[k]) as (string | number | null)[]));
        db.prepare("UPDATE deleted_entries SET restored_at = datetime('now'), restored_by = ? WHERE id = ?").run(w.name, d.id); restored++;
      } catch { failed.push(id); } // e.g. the same entry was entered again since
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { restored, failed };
}));
