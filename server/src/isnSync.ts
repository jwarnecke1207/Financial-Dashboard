import { db } from "./db";

/*
  Each employee's ISN # (the owner, 2026-11-13: "pull the employees ISN number from the OQs page and add it to their employee file for
  automatic entry into anything they could need"). users.isn is filled from the OQ tracker (oq_people.isn, and the New Hires lists), matched
  by employee number; the tracker wins when it has one, so the Employees page box is for people who aren't on it. Run after the tracker is
  loaded, after an employee number changes, and at start. Forms that ask for it (the incident report) fill it in from users.isn.
*/
const clean = (v: unknown) => { const s = (v == null ? "" : String(v)).replace(/\s+/g, " ").trim().slice(0, 40); return /\d/.test(s) ? s : ""; };

/** fill users.isn from the OQs page; how many changed */
export function syncIsn(): number {
  const has = (t: string) => !!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  if (!has("oq_people")) return 0;
  const src = new Map<string, string>(); // employee # -> ISN #; later rows win (the tracker over New Hires, people on the latest workbook last)
  if (has("oq_lists")) for (const r of db.prepare("SELECT emp_no AS e, json_extract(data, '$.isn') AS i FROM oq_lists WHERE kind = 'hires' AND emp_no IS NOT NULL AND emp_no <> ''").all() as { e: string; i: unknown }[]) { const v = clean(r.i); if (v) src.set(String(r.e).trim(), v); }
  for (const r of db.prepare("SELECT emp_no AS e, isn AS i FROM oq_people WHERE emp_no IS NOT NULL AND emp_no <> '' AND isn IS NOT NULL AND isn <> '' ORDER BY in_sheet, id").all() as { e: string; i: unknown }[]) { const v = clean(r.i); if (v) src.set(String(r.e).trim(), v); }
  const upd = db.prepare("UPDATE users SET isn = ? WHERE id = ?"); let n = 0;
  for (const u of db.prepare("SELECT id, external_id AS e, isn FROM users WHERE merged_into IS NULL AND external_id IS NOT NULL AND external_id <> ''").all() as { id: number; e: string; isn: string | null }[]) {
    const v = src.get(String(u.e).trim()); if (v && v !== (u.isn || "")) { upd.run(v, u.id); n++; }
  }
  return n;
}
/** the same, never stopping what called it */
export function syncIsnQuiet(why: string) { try { const n = syncIsn(); if (n) console.log(`ISN #s from the OQs page (${why}): ${n} employee${n === 1 ? "" : "s"} updated`); } catch (e) { console.error("ISN # sync:", e); } }
