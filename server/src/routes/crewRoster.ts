import express, { Router, Request } from "express";
import * as XLSX from "xlsx";
import { db, jobArea } from "../db";
import { isForemanRole } from "../oqDue";
import { whoIs, can, unlimited, deniedMessage, Who } from "../access";
import { HttpError, addDays, centralToday } from "../shared";
import { matchName, matchPool, weekLineupCrews } from "./crewLineup";
import { lineupAreas } from "./lineup";
import { logAccess } from "../accessLog";

/*
  The crew board (the owner, 2026-11-13: "a crew workbook that should have all of the accurate crews as of right now ... on the names of the
  employees, id almost like them to be like bars that you can move around"; "my moves should be the final say"; "the only people that
  should be able to adjust crews is the superintendents and office people").

  Who is on which crew NOW, kept by hand: crew_roster_crews (one row per crew: area, label, foreman) and crew_roster_people (one row per
  person: their crew, or none, with their position, equipment and notes from the workbook). It is the final word on crews: it is not
  worked out again from time entries (the Crews page's "Who worked together" tab still shows that, for checking).
  Seeing it needs the Crews page; a login held to areas sees only the crews in its areas. Moving people needs Change on Crews; a login held
  to areas moves only within its areas. Loading a workbook (replacing the whole board) needs Change on Crews and every company. Every
  move is kept (crew_roster_moves) and can be put back; every workbook load first keeps the whole board as it was (crew_roster_copies).
*/
export const crewRosterRouter = Router();

db.exec(`
  CREATE TABLE IF NOT EXISTS crew_roster_crews (
    id INTEGER PRIMARY KEY AUTOINCREMENT, area TEXT NOT NULL DEFAULT '', label TEXT NOT NULL DEFAULT '', foreman_id INTEGER,
    sort INTEGER NOT NULL DEFAULT 0, removed_at TEXT, created_by TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS crew_roster_people (
    user_id INTEGER PRIMARY KEY, crew_id INTEGER,             -- crew_id NULL: taken off the board's crews (shown in "Not on a crew")
    area TEXT NOT NULL DEFAULT '',                            -- their crew's area (kept when they're taken off, so their area still sees them)
    position TEXT NOT NULL DEFAULT '', equip TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', sort INTEGER NOT NULL DEFAULT 0,
    updated_by TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS crew_roster_moves (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL DEFAULT (datetime('now')), by_id INTEGER, by_name TEXT,
    user_id INTEGER NOT NULL, from_crew INTEGER, to_crew INTEGER, what TEXT NOT NULL DEFAULT 'move', undone_at TEXT
  );
  CREATE TABLE IF NOT EXISTS crew_roster_copies (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL DEFAULT (datetime('now')), by_name TEXT, why TEXT, data TEXT NOT NULL
  );
`);

const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const who = (req: Request, edit = false) => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "crews", edit ? "edit" : "view")) throw new HttpError(403, deniedMessage("crews", edit ? "edit" : "view"));
  return w;
};
/** the areas a login works in (null: every area) */
const areasOf = (w: Who): Set<string> | null => (unlimited(w) ? null : new Set([...lineupAreas(w)].map((a) => a.toUpperCase())));
const inAreas = (A: Set<string> | null, area: string) => !A || A.has(String(area || "").toUpperCase());

type CrewRow = { id: number; area: string; label: string; foreman_id: number | null; sort: number };
type PersonRow = { user_id: number; crew_id: number | null; area: string; position: string; equip: string; notes: string; sort: number };
const crewById = (id: number) => db.prepare("SELECT id, area, label, foreman_id, sort FROM crew_roster_crews WHERE id = ? AND removed_at IS NULL").get(id) as CrewRow | undefined;
const crewName = (c: CrewRow | undefined) => (c ? `${c.area} ${c.label}`.trim() : "Not on a crew");
const AREA_ORDER = (a: string) => { const m = /^D(\d+)$/i.exec(a); return m ? `0${m[1].padStart(3, "0")}` : `1${a}`; };

/** the current Monday (Central time is close enough for picking the week) */
const monday = () => { const t = centralToday(), k = (new Date(t + "T00:00:00Z").getUTCDay() + 6) % 7; return addDays(t, -k); }; // (Central, daylight time too: the check-up, 2026-11-17)

/* People let go come off the board by themselves (the owner, 2026-11-13: "drop fired people automatically"): someone dismissed on Employees
   (users.active = 0) is taken off their crew, kept as a move that can be put back if they come back. */
function dropDismissed() {
  const gone = db.prepare("SELECT p.user_id AS u, p.crew_id AS c FROM crew_roster_people p JOIN users u ON u.id = p.user_id WHERE p.crew_id IS NOT NULL AND (u.active = 0 OR u.merged_into IS NOT NULL)").all() as { u: number; c: number }[];
  for (const g of gone) {
    db.prepare("UPDATE crew_roster_people SET crew_id = NULL, updated_by = 'Dashboard (let go)', updated_at = datetime('now') WHERE user_id = ?").run(g.u);
    db.prepare("UPDATE crew_roster_crews SET foreman_id = NULL WHERE id = ? AND foreman_id = ?").run(g.c, g.u);
    db.prepare("INSERT INTO crew_roster_moves (by_name, user_id, from_crew, to_crew, what) VALUES ('Dashboard (let go)', ?, ?, NULL, 'dismissed')").run(g.u, g.c);
  }
}
/** the crews a person is on (a foreman's own crew) */
const ownCrews = (uid: number) => new Set((db.prepare("SELECT id FROM crew_roster_crews WHERE removed_at IS NULL AND (foreman_id = ? OR id IN (SELECT crew_id FROM crew_roster_people WHERE user_id = ?))").all(uid, uid) as { id: number }[]).map((r) => r.id));

/** the board: crews by area with their people (only the areas this login sees), the people not on a crew, and what this login may do */
crewRosterRouter.get("/", handle((req) => {
  dropDismissed();
  const w = who(req), A = areasOf(w), edit = can(w, "crews", "edit");
  // a foreman sees just their own crew (the owner, 2026-11-13: "just their own crew"); the office and superintendents their areas
  const own = !edit && isForemanRole(w) ? ownCrews(w.id) : null;
  const crews = (db.prepare("SELECT id, area, label, foreman_id, sort FROM crew_roster_crews WHERE removed_at IS NULL").all() as unknown as CrewRow[]).filter((c) => (own ? own.has(c.id) : inAreas(A, c.area)));
  const people = db.prepare(`SELECT p.user_id, p.crew_id, p.area, p.position, p.equip, p.notes, p.sort, u.name, u.external_id AS ext, u.rank, u.active
    FROM crew_roster_people p JOIN users u ON u.id = p.user_id WHERE u.merged_into IS NULL AND u.active = 1`).all() as unknown as (PersonRow & { name: string; ext: string | null; rank: string | null; active: number })[];
  const recOf = new Map<number, { id: number; uid: number; status: string; by: string }>();
  // each crew's latest one: waiting, or denied in the last 7 days while the crew still has the foreman Deny put back
  for (const r of db.prepare(`SELECT r.id, r.crew_id AS c, r.user_id AS uid, r.status, CASE WHEN r.status = 'pending' THEN r.by_name ELSE r.decided_by END AS by
      FROM crew_foreman_recs r JOIN crew_roster_crews k ON k.id = r.crew_id
      WHERE r.id = (SELECT MAX(id) FROM crew_foreman_recs x WHERE x.crew_id = r.crew_id)
        AND (r.status = 'pending' OR (r.status = 'denied' AND r.decided_at >= datetime('now', '-7 day') AND k.foreman_id IS r.prev_foreman_id))`).all() as { id: number; c: number; uid: number; status: string; by: string }[])
    recOf.set(r.c, { id: r.id, uid: r.uid, status: r.status, by: r.by });
  // the BC number each foreman runs on this week's Lineup (else last week's)
  const bc = new Map<number, string>(); for (const wk of [addDays(monday(), -7), monday()]) for (const c of weekLineupCrews(wk) ?? []) if (c.userId != null) bc.set(c.userId, c.code);
  const movedIn = new Map((db.prepare("SELECT user_id AS uid, rec_from_area AS area FROM crew_roster_moves WHERE rec = 'pending'").all() as { uid: number; area: string }[]).map((r) => [r.uid, r.area]));
  const out = (p: (typeof people)[number]) => ({ uid: p.user_id, name: p.name, ext: p.ext || "", rank: p.rank || "", position: p.position, equip: p.equip, notes: p.notes, off: !p.active, ...(movedIn.has(p.user_id) ? { movedFrom: movedIn.get(p.user_id) } : {}) });
  const byCrew = new Map<number, (typeof people)[number][]>(); for (const p of people) if (p.crew_id != null) (byCrew.get(p.crew_id) ?? byCrew.set(p.crew_id, []).get(p.crew_id)!).push(p);
  const list = crews.sort((a, b) => AREA_ORDER(a.area).localeCompare(AREA_ORDER(b.area)) || a.sort - b.sort || a.id - b.id).map((c) => {
    const ps = (byCrew.get(c.id) ?? []).sort((a, b) => (a.user_id === c.foreman_id ? 0 : 1) - (b.user_id === c.foreman_id ? 0 : 1) || a.sort - b.sort || a.name.localeCompare(b.name));
    const rec = recOf.get(c.id); // the foreman recommendation waiting (or denied in the last 7 days) for this crew
    return { id: c.id, area: c.area, label: c.label, foremanId: c.foreman_id, bc: c.foreman_id != null ? bc.get(c.foreman_id) ?? "" : "", edit: edit && inAreas(A, c.area), people: ps.map(out), ...(rec ? { rec } : {}) };
  });
  const live = new Set((db.prepare("SELECT id FROM crew_roster_crews WHERE removed_at IS NULL").all() as { id: number }[]).map((r) => r.id));
  const tray = own ? [] : people.filter((p) => (p.crew_id == null || !live.has(p.crew_id)) && inAreas(A, p.area)).sort((a, b) => a.name.localeCompare(b.name)).map(out);
  const last = db.prepare("SELECT at, by_name AS by, why FROM crew_roster_copies ORDER BY id DESC LIMIT 1").get() ?? null;
  const areas = A ? [...A].sort() : [...new Set(list.map((c) => c.area))];
  return { crews: list, tray, areas, edit, canLoad: edit && unlimited(w), loaded: last, own: !!own };
}));

/** move one person to a crew (crewId), or off every crew (crewId null). Someone not on the board yet is added. */
function movePerson(w: Who, uid: number, to: CrewRow | undefined, what = "move") {
  const A = areasOf(w), was = db.prepare("SELECT user_id, crew_id, area, position, equip, notes, sort FROM crew_roster_people WHERE user_id = ?").get(uid) as PersonRow | undefined;
  const from = was?.crew_id != null ? crewById(was.crew_id) : undefined;
  if (!inAreas(A, to?.area ?? was?.area ?? "")) throw new HttpError(403, "You can only move people into crews in your own areas");
  /* someone from another area's crew (or another area's "not on a crew") put on one of my crews (the owner, 2026-11-16: "If they are saying that a
     guy is working on one of their crews, they are working on one of their crews ... don't hold them up because a guy has been working in a different
     area"): the move happens, and a login without full access leaves a recommendation (crew_roster_moves.rec) for full access to accept or deny */
  const fromArea = from?.area ?? was?.area ?? "", cross = !!was && !!fromArea && !inAreas(A, fromArea);
  if (cross && !to) throw new HttpError(403, `${from ? crewName(from) : fromArea} isn't one of your areas`);
  if ((was?.crew_id ?? null) === (to?.id ?? null) && was) return null;
  const sort = to ? ((db.prepare("SELECT MAX(sort) AS m FROM crew_roster_people WHERE crew_id = ?").get(to.id) as { m: number | null }).m ?? 0) + 1 : 0;
  db.prepare(`INSERT INTO crew_roster_people (user_id, crew_id, area, sort, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id) DO UPDATE SET crew_id = excluded.crew_id, area = CASE WHEN excluded.crew_id IS NULL THEN crew_roster_people.area ELSE excluded.area END,
    sort = excluded.sort, updated_by = excluded.updated_by, updated_at = excluded.updated_at`).run(uid, to?.id ?? null, to?.area ?? was?.area ?? "", sort, w.name);
  if (from && from.foreman_id === uid) { // the foreman left: no foreman until one is picked (and a recommendation for them there is dropped)
    db.prepare("UPDATE crew_roster_crews SET foreman_id = NULL WHERE id = ?").run(from.id);
    db.prepare("UPDATE crew_foreman_recs SET status = 'dropped', decided_by = ?, decided_at = datetime('now') WHERE crew_id = ? AND user_id = ? AND status = 'pending'").run(`${w.name} (moved them off the crew)`, from.id, uid);
  }
  // a recommendation waiting for this person ends when full access moves them, or they go back to the area they came from
  if (w.full || (to && db.prepare("SELECT 1 AS x FROM crew_roster_moves WHERE user_id = ? AND rec = 'pending' AND rec_from_area = ?").get(uid, to.area)))
    db.prepare("UPDATE crew_roster_moves SET rec = 'dropped', rec_by = ?, rec_at = datetime('now') WHERE user_id = ? AND rec = 'pending'").run(`${w.name} (moved them again)`, uid);
  const rec = cross && !w.full && !db.prepare("SELECT 1 AS x FROM crew_roster_moves WHERE user_id = ? AND rec = 'pending'").get(uid); // (one waiting at a time: Deny goes back to where they first were)
  return Number(db.prepare("INSERT INTO crew_roster_moves (by_id, by_name, user_id, from_crew, to_crew, what, rec, rec_from_area) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(w.id, w.name, uid, was ? was.crew_id : -1, to?.id ?? null, was ? what : "add", rec ? "pending" : null, rec ? fromArea : null).lastInsertRowid);
}
crewRosterRouter.put("/move", express.json(), handle((req) => {
  const w = who(req, true), uid = Number(req.body?.userId), crewId = req.body?.crewId == null ? null : Number(req.body.crewId);
  const u = Number.isInteger(uid) ? db.prepare("SELECT id, name FROM users WHERE id = ? AND merged_into IS NULL").get(uid) as { id: number; name: string } | undefined : undefined;
  if (!u) throw new HttpError(400, "Pick a person");
  const to = crewId == null ? undefined : crewById(crewId); if (crewId != null && !to) throw new HttpError(404, "That crew isn't there any more. Refresh the page.");
  const move = movePerson(w, u.id, to);
  return { ok: true, move, text: `${u.name} → ${crewName(to)}` };
}));
/* Save (the owner, 2026-11-13: "I also want a save button"): the board collects moves and foreman picks on the page and sends them together
   here; all of them are saved, or none (one is refused: nothing changes). */
crewRosterRouter.put("/save", express.json(), handle((req) => {
  const w = who(req, true);
  const moves = (Array.isArray(req.body?.moves) ? req.body.moves : []) as { userId?: unknown; crewId?: unknown }[], foremen = (Array.isArray(req.body?.foremen) ? req.body.foremen : []) as { crewId?: unknown; userId?: unknown }[];
  if (!moves.length && !foremen.length) throw new HttpError(400, "Nothing to save");
  const ids: number[] = [];
  db.exec("BEGIN");
  try {
    for (const m of moves) {
      const uid = Number(m.userId), crewId = m.crewId == null ? null : Number(m.crewId);
      if (!Number.isInteger(uid) || !db.prepare("SELECT 1 AS x FROM users WHERE id = ? AND merged_into IS NULL").get(uid)) throw new HttpError(400, "Someone in the changes isn't an employee any more. Press Cancel and try again.");
      const to = crewId == null ? undefined : crewById(crewId); if (crewId != null && !to) throw new HttpError(404, "A crew in the changes isn't there any more. Press Cancel and try again.");
      const id = movePerson(w, uid, to); if (id) ids.push(id);
    }
    for (const f of foremen) {
      const c = crewById(Number(f.crewId)), uid = f.userId == null ? null : Number(f.userId); if (!c) throw new HttpError(404, "A crew in the changes isn't there any more. Press Cancel and try again.");
      if (!inAreas(areasOf(w), c.area)) throw new HttpError(403, `${crewName(c)} isn't one of your areas`);
      if (uid != null && !db.prepare("SELECT 1 AS x FROM crew_roster_people WHERE user_id = ? AND crew_id = ?").get(uid, c.id)) throw new HttpError(400, `The foreman of ${crewName(c)} has to be on the crew`);
      setForeman(w, c, uid); // (a superintendent's new foreman without the rank: a recommendation for full access)
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, moves: ids };
}));
/** put a move back (the person goes back where they were, if they haven't been moved again since) */
crewRosterRouter.post("/undo/:id(\\d+)", handle((req) => {
  const w = who(req, true), m = db.prepare("SELECT id, user_id, from_crew, to_crew, what, undone_at FROM crew_roster_moves WHERE id = ?").get(Number(req.params.id)) as { id: number; user_id: number; from_crew: number | null; to_crew: number | null; what: string; undone_at: string | null } | undefined;
  if (!m || m.undone_at) throw new HttpError(404, "That move was already put back");
  const now = db.prepare("SELECT crew_id FROM crew_roster_people WHERE user_id = ?").get(m.user_id) as { crew_id: number | null } | undefined;
  if (!now || (now.crew_id ?? null) !== (m.to_crew ?? null)) throw new HttpError(409, "They've been moved again since; move them by hand");
  const back = m.from_crew == null || m.from_crew === -1 ? undefined : crewById(m.from_crew);
  if (m.from_crew != null && m.from_crew !== -1 && !back) throw new HttpError(409, "The crew they came from isn't there any more");
  if (m.what === "add" || m.from_crew === -1) { // they weren't on the board before: take them off it again
    const c = now.crew_id != null ? crewById(now.crew_id) : undefined; if (c && !inAreas(areasOf(w), c.area)) throw new HttpError(403, `${crewName(c)} isn't one of your areas`);
    db.prepare("DELETE FROM crew_roster_people WHERE user_id = ?").run(m.user_id);
  } else movePerson(w, m.user_id, back, "undo");
  db.prepare("UPDATE crew_roster_moves SET undone_at = datetime('now') WHERE id = ?").run(m.id);
  db.prepare("UPDATE crew_roster_moves SET rec = 'dropped', rec_by = ?, rec_at = datetime('now') WHERE id = ? AND rec = 'pending'").run(`${w.name} (put the move back)`, m.id);
  return { ok: true };
}));
/** the last moves (the ones this login can see) */
crewRosterRouter.get("/moves", handle((req) => {
  const w = who(req), A = areasOf(w);
  const rows = db.prepare(`SELECT m.id, m.at, m.by_name AS by, m.what, m.undone_at AS undone, u.name, m.user_id AS uid, m.from_crew AS f, m.to_crew AS t,
      fc.area AS fa, fc.label AS fl, tc.area AS ta, tc.label AS tl
    FROM crew_roster_moves m JOIN users u ON u.id = m.user_id LEFT JOIN crew_roster_crews fc ON fc.id = m.from_crew LEFT JOIN crew_roster_crews tc ON tc.id = m.to_crew
    ORDER BY m.id DESC LIMIT 300`).all() as unknown as { id: number; at: string; by: string; what: string; undone: string | null; name: string; uid: number; f: number | null; t: number | null; fa: string | null; fl: string | null; ta: string | null; tl: string | null }[];
  const nm = (a: string | null, l: string | null, id: number | null) => (id === -1 ? "not on the board" : a != null ? `${a} ${l}`.trim() : "Not on a crew");
  return { moves: rows.filter((r) => inAreas(A, r.fa ?? "") || inAreas(A, r.ta ?? "")).slice(0, 100).map((r) => ({ id: r.id, at: r.at, by: r.by, what: r.what, undone: !!r.undone, name: r.name, from: nm(r.fa, r.fl, r.f), to: nm(r.ta, r.tl, r.t) })),
    copies: unlimited(w) ? db.prepare("SELECT id, at, by_name AS by, why FROM crew_roster_copies ORDER BY id DESC LIMIT 20").all() : [] };
}));

/** a crew: rename it or pick its foreman (someone on it) */
crewRosterRouter.put("/crew/:id(\\d+)", express.json(), handle((req) => {
  const w = who(req, true), c = crewById(Number(req.params.id)); if (!c) throw new HttpError(404, "That crew isn't there any more. Refresh the page.");
  if (!inAreas(areasOf(w), c.area)) throw new HttpError(403, `${crewName(c)} isn't one of your areas`);
  if (typeof req.body?.label === "string") db.prepare("UPDATE crew_roster_crews SET label = ? WHERE id = ?").run(req.body.label.replace(/\s+/g, " ").trim().slice(0, 60), c.id);
  if (req.body && "foremanId" in req.body) {
    const f = req.body.foremanId == null ? null : Number(req.body.foremanId);
    if (f != null && !db.prepare("SELECT 1 AS x FROM crew_roster_people WHERE user_id = ? AND crew_id = ?").get(f, c.id)) throw new HttpError(400, "The foreman has to be on the crew");
    setForeman(w, c, f); // (a superintendent's new foreman without the rank: a recommendation for full access)
  }
  return { ok: true };
}));
/** a new, empty crew in an area */
crewRosterRouter.post("/crew", express.json(), handle((req) => {
  const w = who(req, true), area = String(req.body?.area ?? "").trim().toUpperCase().slice(0, 12), label = String(req.body?.label ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
  if (!area) throw new HttpError(400, "Pick the area");
  if (!inAreas(areasOf(w), area)) throw new HttpError(403, "You can only add crews in your own areas");
  const sort = ((db.prepare("SELECT MAX(sort) AS m FROM crew_roster_crews WHERE area = ? AND removed_at IS NULL").get(area) as { m: number | null }).m ?? 0) + 1;
  const n = (db.prepare("SELECT COUNT(*) AS n FROM crew_roster_crews WHERE area = ? AND removed_at IS NULL").get(area) as { n: number }).n;
  const id = Number(db.prepare("INSERT INTO crew_roster_crews (area, label, sort, created_by) VALUES (?, ?, ?, ?)").run(area, label || `Crew ${n + 1}`, sort, w.name).lastInsertRowid);
  return { ok: true, id };
}));
/** take an empty crew off the board (kept, restorable) */
crewRosterRouter.delete("/crew/:id(\\d+)", handle((req) => {
  const w = who(req, true), c = crewById(Number(req.params.id)); if (!c) throw new HttpError(404, "That crew isn't there any more.");
  if (!inAreas(areasOf(w), c.area)) throw new HttpError(403, `${crewName(c)} isn't one of your areas`);
  if (db.prepare("SELECT 1 AS x FROM crew_roster_people WHERE crew_id = ?").get(c.id)) throw new HttpError(400, "Move everyone off the crew first");
  db.prepare("UPDATE crew_roster_crews SET removed_at = datetime('now') WHERE id = ?").run(c.id);
  return { ok: true };
}));

/* ---- loading the crew workbook (the "Crew Master Tracking Sheet": a sheet per area, crews numbered 1, 2, 3... with a Position and a Name
   per person, then trucks and equipment; headings like "Dump Truck Drivers" or "Extras" start a group of their own) ---- */
const text = (v: unknown) => (v == null ? "" : String(v).replace(/\s+/g, " ").trim());
const POS = /fore?m[ae]n|labor|driver|operator|\bsl\b|skill|cdl|op\b|helper|welder|locator|safety|saftey/i;
const SKIP_COLS = /shirt|size/i;
const EQUIP_NAME: [RegExp, string][] = [[/truck/i, "Truck"], [/trailer/i, "Trailer"], [/mini/i, "Mini ex"], [/backhoe/i, "Backhoe"], [/315/i, "315"], [/vac/i, "Vactron"], [/rig/i, "Rig"], [/locat|loacter/i, "Locator"], [/compress/i, "Air compressor"], [/dump/i, "Dump trailer"]];
/* Names the workbook gives short or as a nickname, with who they are (the owner, 2026-11-13). Area "*" = any sheet. */
const ALIASES: [string, string, string][] = [["D02", "daniel", "Daniel De Leon"], ["D03", "alexander", "Alexander Pavia"], ["*", "zancudo", "Carlos Ruiz Islas"], ["D06", "juan carlos", "Juan Moreno"], ["D06", "carlos", "Juan Jaime Munoz"]];
const aliasOf = (area: string, name: string) => { const n = name.toLowerCase().replace(/\s+/g, " ").trim(); return ALIASES.find(([a, k]) => (a === "*" || a === area) && k === n)?.[2] ?? null; };
type PlanPerson = { name: string; position: string; equip: string; notes: string; foreman: boolean; uid: number | null; match: string; sure: boolean; skip?: string };
type PlanCrew = { area: string; label: string; people: PlanPerson[] };
function readWorkbook(buf: Buffer) {
  let wb: XLSX.WorkBook; try { wb = XLSX.read(buf, { type: "buffer" }); } catch { throw new HttpError(400, "That file could not be read as Excel"); }
  const pool = matchPool(true), crews: PlanCrew[] = [], leftOut: string[] = [];
  for (const sn of wb.SheetNames) {
    const area = sn.trim().toUpperCase();
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sn], { header: 1, blankrows: true, defval: null });
    if (/^(MASTER|SAFETY)$/.test(area)) { const n = rows.slice(1).filter((r) => r.some((v) => text(v))).length; if (n) leftOut.push(`${sn.trim()} sheet (${n} row${n === 1 ? "" : "s"}: not a crew)`); continue; }
    const hi = rows.findIndex((r) => r.some((v) => /^name$/i.test(text(v)))); if (hi < 0) continue;
    const head = rows[hi].map(text), nameCol = head.findIndex((h) => /^name$/i.test(h)), posCol = head.findIndex((h) => /^position$/i.test(h)), notesCol = head.findIndex((h) => /^notes?$/i.test(h));
    const equipCols = head.map((h, i) => ({ h, i })).filter(({ h, i }) => h && i !== nameCol && i !== posCol && i !== notesCol && !SKIP_COLS.test(h));
    let cur: PlanCrew | null = null, section = "", open = false;
    const start = (label: string): PlanCrew => { const same = crews.filter((c) => c.area === area && (c.label === label || c.label.startsWith(label + " "))).length;
      const c: PlanCrew = { area, label: same ? `${label} ${same + 1}` : label, people: [] }; crews.push(c); open = true; return c; };
    for (const r of rows.slice(hi + 1)) {
      const a = text(r[0]), filled = r.map(text).filter(Boolean);
      if (!filled.length) { open = false; continue; } // a blank row ends a crew
      if (/^\d{1,3}$/.test(a) && filled.length <= 2) { section = ""; cur = start(`Crew ${a}`); const lab = text(r[1]); if (lab) cur.label = lab; continue; } // "3" starts crew 3 (a name beside it is the crew's own label)
      if (filled.length === 1 && (/^(extras?|spares?)$/i.test(filled[0]) || /\b(drivers|extras|spares|helpers|crews|trucks)\b/i.test(filled[0])) && !/\d/.test(filled[0])) { section = filled[0]; open = false; continue; } // "Dump Truck Drivers", "Extras"
      let name = nameCol >= 0 ? text(r[nameCol]) : "", position = posCol >= 0 ? text(r[posCol]) : "";
      if (POS.test(name) && !POS.test(position)) [name, position] = [position, name]; // the two columns are swapped on some sheets
      else if (!name && position && !POS.test(position)) [name, position] = [position, ""]; // a name in the position column ("Dump Truck Drivers" lists)
      const foreman = /fore?m[ae]n/i.test(position);
      if (!open || !cur || (foreman && cur.people.length)) cur = start(section || `Crew ${crews.filter((c) => c.area === area).length + 1}`);
      if (!name) continue; // a role with nobody in it yet
      const equip = equipCols.map(({ h, i }) => { const v = text(r[i]); if (!v || (/^no\b/i.test(v) && !/\d/.test(v))) return ""; const lab = EQUIP_NAME.find(([re]) => re.test(h))?.[1] ?? h; return /[a-z]{3,}/i.test(v.replace(/#/g, "")) ? v : `${lab} ${v.replace(/^#\s*/, "#")}`; }).filter(Boolean).join(" · ");
      const placeholder = /\b(crew|truck|old)\b/i.test(name) ? "looks like a placeholder, not a person" : undefined;
      const alias = aliasOf(area, name), oneWord = !alias && name.split(/\s+/).filter((t) => t.length > 1).length < 2; // a first name alone ("Carlos") is never matched by itself
      const m = placeholder || oneWord ? null : matchName(alias ?? name, pool);
      cur.people.push({ name, position: position || (section ? section.replace(/s$/i, "") : ""), equip, notes: notesCol >= 0 ? text(r[notesCol]) : "", foreman, uid: m?.id ?? null, match: m?.name ?? "", sure: !!m?.exact, ...(placeholder ? { skip: placeholder } : {}) });
    }
  }
  // the same person twice: kept where they're foreman, else where they first are
  const seen = new Map<number, { c: PlanCrew; p: PlanPerson }>(), dupes: string[] = [];
  for (const c of crews) for (const p of c.people) {
    if (p.uid == null) continue; const o = seen.get(p.uid);
    if (!o) { seen.set(p.uid, { c, p }); continue; }
    const keepNew = p.foreman && !o.p.foreman, [k, d] = keepNew ? [{ c, p }, o] : [o, { c, p }];
    d.p.skip = `also in ${k.c.area} ${k.c.label}`; dupes.push(`${p.match}: kept in ${k.c.area} ${k.c.label}, left out of ${d.c.area} ${d.c.label}`); seen.set(p.uid, k);
  }
  return { crews: crews.filter((c) => c.people.some((p) => !p.skip)), empty: crews.filter((c) => !c.people.some((p) => !p.skip)).map((c) => `${c.area} ${c.label}`), leftOut, dupes };
}
const rawBody = express.raw({ type: "application/octet-stream", limit: "15mb" });
/** read a workbook and say what the board would be (nothing saved) */
crewRosterRouter.post("/import", rawBody, handle((req) => {
  const w = who(req, true); if (!unlimited(w)) throw new HttpError(403, "Loading the crew workbook needs a login that sees every company");
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, "Pick the crew workbook");
  return readWorkbook(req.body);
}));
/** save the board from a checked plan (the preview, with the matches the person picked): the old board is kept first */
crewRosterRouter.post("/import/apply", express.json({ limit: "2mb" }), handle((req) => {
  const w = who(req, true); if (!unlimited(w)) throw new HttpError(403, "Loading the crew workbook needs a login that sees every company");
  const plan = (Array.isArray(req.body?.crews) ? req.body.crews : []) as { area?: unknown; label?: unknown; people?: { uid?: unknown; position?: unknown; equip?: unknown; notes?: unknown; foreman?: unknown }[] }[];
  const ok = db.prepare("SELECT 1 AS x FROM users WHERE id = ? AND merged_into IS NULL"), placed = new Set<number>();
  const crews = plan.map((c) => ({ area: text(c.area).toUpperCase().slice(0, 12), label: text(c.label).slice(0, 60),
    people: (Array.isArray(c.people) ? c.people : []).map((p) => ({ uid: Number(p.uid), position: text(p.position).slice(0, 80), equip: text(p.equip).slice(0, 300), notes: text(p.notes).slice(0, 300), foreman: p.foreman === true }))
      .filter((p) => Number.isInteger(p.uid) && !placed.has(p.uid) && ok.get(p.uid) && placed.add(p.uid)) })).filter((c) => c.area && c.people.length);
  if (!crews.length) throw new HttpError(400, "Nothing to load: no crew has anyone matched to an employee");
  const why = `Before loading ${text(req.body?.file).slice(0, 120) || "a crew workbook"}`;
  /* names on the sheet that match someone dismissed on Employees, marked "Extras for now" in the preview (the owner, 2026-11-13: bring
     them back): back on as employees (logged on their History, undone on Employees), so the board keeps them */
  const back = (Array.isArray(req.body?.bringBack) ? req.body.bringBack : []).map(Number).filter((u: number) => placed.has(u));
  db.exec("BEGIN");
  try {
    for (const u of back) if (db.prepare("UPDATE users SET active = 1, dismissed_at = NULL WHERE id = ? AND active = 0 AND merged_into IS NULL").run(u).changes)
      logAccess(w as never, u, "Back on as an employee (crew workbook: Extras for now)", "");
    db.prepare("INSERT INTO crew_roster_copies (by_name, why, data) VALUES (?, ?, ?)").run(w.name, why, JSON.stringify(snapshot()));
    db.exec("UPDATE crew_roster_crews SET removed_at = datetime('now') WHERE removed_at IS NULL; DELETE FROM crew_roster_people;");
    const addC = db.prepare("INSERT INTO crew_roster_crews (area, label, sort, created_by) VALUES (?, ?, ?, ?)"), addP = db.prepare("INSERT INTO crew_roster_people (user_id, crew_id, area, position, equip, notes, sort, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    crews.forEach((c, i) => {
      const id = Number(addC.run(c.area, c.label, i, w.name).lastInsertRowid);
      c.people.forEach((p, k) => addP.run(p.uid, id, c.area, p.position, p.equip, p.notes, k, w.name));
      const f = c.people.find((p) => p.foreman); if (f) db.prepare("UPDATE crew_roster_crews SET foreman_id = ? WHERE id = ?").run(f.uid, id);
    });
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  console.log(`Crew board: ${w.name} loaded ${crews.length} crews, ${placed.size} people`);
  return { ok: true, crews: crews.length, people: placed.size, back: back.length };
}));
function snapshot() {
  return { crews: db.prepare("SELECT id, area, label, foreman_id, sort FROM crew_roster_crews WHERE removed_at IS NULL").all(), people: db.prepare("SELECT user_id, crew_id, area, position, equip, notes, sort FROM crew_roster_people").all() };
}
/** put an earlier board back (the one kept before a workbook load); the board as it is now is kept first */
crewRosterRouter.post("/restore/:id(\\d+)", handle((req) => {
  const w = who(req, true); if (!unlimited(w)) throw new HttpError(403, "Putting a whole board back needs a login that sees every company");
  const r = db.prepare("SELECT at, data FROM crew_roster_copies WHERE id = ?").get(Number(req.params.id)) as { at: string; data: string } | undefined; if (!r) throw new HttpError(404, "That copy isn't there");
  const d = JSON.parse(r.data) as { crews: CrewRow[]; people: PersonRow[] };
  db.exec("BEGIN");
  try {
    db.prepare("INSERT INTO crew_roster_copies (by_name, why, data) VALUES (?, ?, ?)").run(w.name, `Before putting back the board from ${r.at}`, JSON.stringify(snapshot()));
    db.exec("UPDATE crew_roster_crews SET removed_at = datetime('now') WHERE removed_at IS NULL; DELETE FROM crew_roster_people;");
    const map = new Map<number, number>(), addC = db.prepare("INSERT INTO crew_roster_crews (area, label, foreman_id, sort, created_by) VALUES (?, ?, ?, ?, ?)");
    for (const c of d.crews) map.set(c.id, Number(addC.run(c.area, c.label, c.foreman_id, c.sort, w.name).lastInsertRowid));
    const addP = db.prepare("INSERT INTO crew_roster_people (user_id, crew_id, area, position, equip, notes, sort, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    for (const p of d.people) addP.run(p.user_id, p.crew_id != null ? map.get(p.crew_id) ?? null : null, p.area, p.position, p.equip, p.notes, p.sort, w.name);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true };
}));

/* People on the dashboard who aren't on the board (the owner, 2026-11-13: "if theyre on the dashboard and not in the sheet, make them extras"):
   active field employees (not office: no admin, salaried or superintendent) with time in the last 30 days on jobs in an area the board has,
   who aren't on it (taken off a crew on purpose counts as on it). Each goes to their area's Extras crew (the area with most of their hours).
   GET /extras lists them (nothing saved); POST /extras/apply adds the ones ticked. Office only (every company), like loading the workbook. */
const EXTRAS = "Extras (not on the crew sheet)";
function notOnBoard() {
  const areas = new Set((db.prepare("SELECT DISTINCT area FROM crew_roster_crews WHERE removed_at IS NULL").all() as { area: string }[]).map((r) => r.area.toUpperCase()));
  const rows = db.prepare(`SELECT te.user_id AS u, u.name, u.external_id AS ext, u.rank, j.job_number AS jn, SUM(te.hours) AS h FROM time_entries te JOIN jobs j ON j.id = te.job_id JOIN users u ON u.id = te.user_id
    WHERE te.date >= date('now', '-30 day') AND u.active = 1 AND u.merged_into IS NULL AND u.role <> 'admin' AND COALESCE(u.salaried, 0) = 0
      AND COALESCE(u.rank, '') NOT IN ('SUPERINTENDENT', 'SUPT', 'PM') AND te.user_id NOT IN (SELECT user_id FROM crew_roster_people)
    GROUP BY te.user_id, j.job_number`).all() as { u: number; name: string; ext: string | null; rank: string | null; jn: string; h: number }[];
  const by = new Map<number, { uid: number; name: string; ext: string; rank: string; hours: number; at: Map<string, number> }>();
  for (const r of rows) {
    const a = jobArea(r.jn); const p = by.get(r.u) ?? by.set(r.u, { uid: r.u, name: r.name, ext: r.ext || "", rank: r.rank || "", hours: 0, at: new Map() }).get(r.u)!;
    p.hours += r.h || 0; if (areas.has(a)) p.at.set(a, (p.at.get(a) ?? 0) + (r.h || 0));
  }
  return [...by.values()].filter((p) => p.at.size).map((p) => ({ uid: p.uid, name: p.name, ext: p.ext, rank: p.rank, hours: Math.round(p.hours * 10) / 10, area: [...p.at].sort((a, b) => b[1] - a[1])[0][0] }))
    .sort((a, b) => AREA_ORDER(a.area).localeCompare(AREA_ORDER(b.area)) || a.name.localeCompare(b.name));
}
crewRosterRouter.get("/extras", handle((req) => {
  const w = who(req, true); if (!unlimited(w)) throw new HttpError(403, "This is for a login that sees every company");
  return { people: notOnBoard(), label: EXTRAS };
}));
crewRosterRouter.post("/extras/apply", express.json(), handle((req) => {
  const w = who(req, true); if (!unlimited(w)) throw new HttpError(403, "This is for a login that sees every company");
  const want = new Set((Array.isArray(req.body?.uids) ? req.body.uids : []).map(Number)), list = notOnBoard().filter((p) => want.has(p.uid));
  for (const p of list) {
    let c = db.prepare("SELECT id, area, label, foreman_id, sort FROM crew_roster_crews WHERE area = ? AND label = ? AND removed_at IS NULL").get(p.area, EXTRAS) as CrewRow | undefined;
    if (!c) { const sort = ((db.prepare("SELECT MAX(sort) AS m FROM crew_roster_crews WHERE area = ? AND removed_at IS NULL").get(p.area) as { m: number | null }).m ?? 0) + 1;
      c = crewById(Number(db.prepare("INSERT INTO crew_roster_crews (area, label, sort, created_by) VALUES (?, ?, ?, ?)").run(p.area, EXTRAS, sort, w.name).lastInsertRowid)); }
    movePerson(w, p.uid, c);
  }
  return { ok: true, added: list.length };
}));

/** a foreman's crew on the board (for "OQs running out for my people"): null when they don't lead a crew there */
export function rosterCrewOf(uid: number): number[] | null {
  dropDismissed();
  const c = db.prepare("SELECT id FROM crew_roster_crews WHERE foreman_id = ? AND removed_at IS NULL LIMIT 1").get(uid) as { id: number } | undefined; if (!c) return null;
  return (db.prepare("SELECT user_id AS u FROM crew_roster_people WHERE crew_id = ? AND user_id <> ?").all(c.id, uid) as { u: number }[]).map((r) => r.u);
}

/* ---- Foreman recommendations (the owner, 2026-11-16: "i need the superintendents to be able to make a guy a foreman ... just like the
   recommendation thing for the payroll. Let them see the change, but show it to the admin as a recommendation"). A superintendent (not full
   access) who makes someone a crew's foreman, when that person's rank isn't Foreman yet, changes the board at once and leaves a recommendation
   (crew_foreman_recs, pending). Full access sees them on the Crews board and in Needs your attention: Accept gives the person the Foreman rank
   on Employees (FOR, the code Payroll goes by; logged on their History); Deny puts the crew's foreman back to who it was (if they're still on
   the crew). A newer pick for that crew, or the person leaving it, drops the recommendation. ---- */
db.exec(`CREATE TABLE IF NOT EXISTS crew_foreman_recs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, crew_id INTEGER NOT NULL, prev_foreman_id INTEGER, rank_before TEXT,
  by_id INTEGER, by_name TEXT, at TEXT NOT NULL DEFAULT (datetime('now')),
  status TEXT NOT NULL DEFAULT 'pending',          -- pending, accepted, denied, dropped (a newer pick, or they left the crew)
  decided_by TEXT, decided_at TEXT
)`);
db.exec("CREATE INDEX IF NOT EXISTS idx_crew_foreman_recs ON crew_foreman_recs(status, crew_id)");
const isForemanRank = (rank: string | null | undefined) => String(rank || "").toUpperCase() === "FOR";
/** set a crew's foreman (the board's Save and the Crew panel): a superintendent's new foreman without the rank becomes a recommendation */
function setForeman(w: Who, c: CrewRow, uid: number | null) {
  if ((c.foreman_id ?? null) === uid) return;
  db.prepare("UPDATE crew_roster_crews SET foreman_id = ? WHERE id = ?").run(uid, c.id);
  if (uid != null) db.prepare("INSERT INTO crew_roster_moves (by_id, by_name, user_id, from_crew, to_crew, what, undone_at) VALUES (?, ?, ?, ?, ?, 'foreman', datetime('now'))").run(w.id, w.name, uid, c.id, c.id);
  // a recommendation still waiting for this crew is replaced; the foreman before it stays the one Deny goes back to
  const pend = db.prepare("SELECT prev_foreman_id AS p FROM crew_foreman_recs WHERE crew_id = ? AND status = 'pending' ORDER BY id LIMIT 1").get(c.id) as { p: number | null } | undefined;
  db.prepare("UPDATE crew_foreman_recs SET status = 'dropped', decided_by = ?, decided_at = datetime('now') WHERE crew_id = ? AND status = 'pending'").run(`${w.name} (picked another foreman)`, c.id);
  if (uid == null || w.full) return;
  const rank = (db.prepare("SELECT rank FROM users WHERE id = ?").get(uid) as { rank: string | null } | undefined)?.rank ?? null;
  if (isForemanRank(rank)) return;
  db.prepare("INSERT INTO crew_foreman_recs (user_id, crew_id, prev_foreman_id, rank_before, by_id, by_name) VALUES (?, ?, ?, ?, ?, ?)").run(uid, c.id, pend ? pend.p : c.foreman_id, rank, w.id, w.name);
}
/** the pending recommendations' count (Needs your attention) */
export const pendingForemanRecs = () => (db.prepare("SELECT COUNT(*) AS n FROM crew_foreman_recs r JOIN crew_roster_crews c ON c.id = r.crew_id WHERE r.status = 'pending' AND c.removed_at IS NULL").get() as { n: number }).n;
/** the recommendations: pending, and the last 14 days' decisions (full access) */
crewRosterRouter.get("/foreman-recs", handle((req) => {
  const w = who(req); if (!w.full) throw new HttpError(403, "Foreman recommendations are for full-access logins");
  return { recs: db.prepare(`SELECT r.id, r.status, r.at, r.by_name AS by, r.decided_by AS decidedBy, r.decided_at AS decidedAt, r.rank_before AS rankBefore,
      u.id AS uid, u.name, u.external_id AS ext, c.area, c.label, pf.name AS prev
    FROM crew_foreman_recs r JOIN users u ON u.id = r.user_id JOIN crew_roster_crews c ON c.id = r.crew_id LEFT JOIN users pf ON pf.id = r.prev_foreman_id
    WHERE c.removed_at IS NULL AND (r.status = 'pending' OR (r.status IN ('accepted', 'denied') AND r.decided_at >= datetime('now', '-14 day')))
    ORDER BY r.status <> 'pending', r.id DESC LIMIT 200`).all() };
}));
/** Accept (the Foreman rank on Employees) or Deny (the crew's foreman goes back) */
crewRosterRouter.post("/foreman-recs/:id(\\d+)/:act(accept|deny)", handle((req) => {
  const w = who(req); if (!w.full) throw new HttpError(403, "Only full access accepts or denies a foreman recommendation");
  const r = db.prepare("SELECT * FROM crew_foreman_recs WHERE id = ?").get(Number(req.params.id)) as { id: number; user_id: number; crew_id: number; prev_foreman_id: number | null; status: string; by_name: string } | undefined;
  if (!r) throw new HttpError(404, "That recommendation isn't there any more");
  if (r.status !== "pending") throw new HttpError(409, "That recommendation was already decided. Refresh the page.");
  const name = (db.prepare("SELECT name FROM users WHERE id = ?").get(r.user_id) as { name: string } | undefined)?.name ?? "them";
  db.exec("BEGIN");
  try {
    if (req.params.act === "accept") {
      const before = (db.prepare("SELECT rank FROM users WHERE id = ?").get(r.user_id) as { rank: string | null } | undefined)?.rank ?? null;
      db.prepare("UPDATE users SET rank = 'FOR' WHERE id = ?").run(r.user_id);
      logAccess(w, r.user_id, "Rank", `Foreman (was ${before || "no rank"}): ${r.by_name}'s recommendation from the crew board, accepted`);
    } else {
      const c = crewById(r.crew_id);
      if (c && c.foreman_id === r.user_id) {
        const back = r.prev_foreman_id != null && db.prepare("SELECT 1 AS x FROM crew_roster_people WHERE user_id = ? AND crew_id = ?").get(r.prev_foreman_id, c.id) ? r.prev_foreman_id : null;
        db.prepare("UPDATE crew_roster_crews SET foreman_id = ? WHERE id = ?").run(back, c.id);
      }
    }
    db.prepare("UPDATE crew_foreman_recs SET status = ?, decided_by = ?, decided_at = datetime('now') WHERE id = ?").run(req.params.act === "accept" ? "accepted" : "denied", w.name, r.id);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, text: req.params.act === "accept" ? `${name} is a Foreman now (rank on Employees)` : `Denied: ${name}'s crew has its old foreman back` };
}));

/* ---- Crew moves from another area (the owner, 2026-11-16): crew_roster_moves.rec = 'pending' for a move by a login without full access that
   brought someone in from another area. Full access accepts (it stays) or denies (they go back to the crew they came from, or that area's
   "not on a crew"; someone who wasn't on the board comes off it again). ---- */
for (const c of ["rec TEXT", "rec_from_area TEXT", "rec_by TEXT", "rec_at TEXT"]) { try { db.exec(`ALTER TABLE crew_roster_moves ADD COLUMN ${c}`); } catch { /* there */ } }
db.exec("CREATE INDEX IF NOT EXISTS idx_crew_roster_moves_rec ON crew_roster_moves(rec)");
/** everything waiting on full access from the crew board: foreman picks and moves from another area (Needs your attention) */
export const pendingCrewRecs = () => pendingForemanRecs() + (db.prepare("SELECT COUNT(*) AS n FROM crew_roster_moves WHERE rec = 'pending'").get() as { n: number }).n;
crewRosterRouter.get("/move-recs", handle((req) => {
  const w = who(req); if (!w.full) throw new HttpError(403, "Crew recommendations are for full-access logins");
  return { recs: db.prepare(`SELECT m.id, m.rec AS status, m.at, m.by_name AS by, m.rec_by AS decidedBy, m.rec_at AS decidedAt, m.rec_from_area AS fromArea,
      u.id AS uid, u.name, u.external_id AS ext, fc.area AS fa, fc.label AS fl, tc.area AS ta, tc.label AS tl
    FROM crew_roster_moves m JOIN users u ON u.id = m.user_id LEFT JOIN crew_roster_crews fc ON fc.id = m.from_crew LEFT JOIN crew_roster_crews tc ON tc.id = m.to_crew
    WHERE m.rec = 'pending' OR (m.rec IN ('accepted', 'denied') AND m.rec_at >= datetime('now', '-14 day'))
    ORDER BY m.rec <> 'pending', m.id DESC LIMIT 300`).all() };
}));
crewRosterRouter.post("/move-recs/:id(\\d+)/:act(accept|deny)", handle((req) => {
  const w = who(req); if (!w.full) throw new HttpError(403, "Only full access accepts or denies a crew recommendation");
  const m = db.prepare("SELECT id, user_id, from_crew, to_crew, rec, rec_from_area FROM crew_roster_moves WHERE id = ?").get(Number(req.params.id)) as { id: number; user_id: number; from_crew: number | null; to_crew: number | null; rec: string | null; rec_from_area: string | null } | undefined;
  if (!m || !m.rec) throw new HttpError(404, "That recommendation isn't there any more");
  if (m.rec !== "pending") throw new HttpError(409, "That recommendation was already decided. Refresh the page.");
  const name = (db.prepare("SELECT name FROM users WHERE id = ?").get(m.user_id) as { name: string } | undefined)?.name ?? "them";
  let text = `${name} stays on the crew`;
  db.exec("BEGIN");
  try {
    if (req.params.act === "deny") {
      const back = m.from_crew != null && m.from_crew > 0 ? crewById(m.from_crew) : undefined;
      if (back) { movePerson(w, m.user_id, back, "undo"); text = `${name} is back on ${crewName(back)}`; }
      else if (m.from_crew === -1) { db.prepare("DELETE FROM crew_roster_people WHERE user_id = ?").run(m.user_id); text = `${name} is off the board again`; }
      else { // from another area's "not on a crew" (or a crew that's gone): back there
        movePerson(w, m.user_id, undefined, "undo"); db.prepare("UPDATE crew_roster_people SET area = ? WHERE user_id = ?").run(m.rec_from_area || "", m.user_id);
        text = `${name} is back in ${m.rec_from_area || "their area"}, not on a crew`;
      }
    }
    db.prepare("UPDATE crew_roster_moves SET rec = ?, rec_by = ?, rec_at = datetime('now') WHERE id = ?").run(req.params.act === "accept" ? "accepted" : "denied", w.name, m.id);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, text };
}));
