import express, { Router, Request } from "express";
import * as XLSX from "xlsx";
import { db } from "../db";
import { whoIs, can, unlimited, deniedMessage } from "../access";

/*
  The crew lineup (the "Distribution Lineup" workbook). Each day's sheet (Monday ... Sunday) lists crews as rows:
  LV # (the crew name, e.g. BC37) and Foreman. Rows like "D01:" start an area and name the area's superintendent; they are not crews.
  A crew's foreman is the name it has on most days. The foreman is matched to an employee by name; an admin can fix a match.
  GET / lists the crews (admins and superintendents). POST / (admin) reads an uploaded workbook: ?dry=1 only reports, without it the
  lineup is replaced. PATCH /:code (admin) sets the employee for a crew's foreman.
*/
export const crewLineupRouter = Router();

class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }
const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
/** Seeing the lineup needs Crews access; loading one or fixing a foreman needs change access to Crews and no data limit. */
const needCrews = (req: Request, edit = false) => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "crews", edit ? "edit" : "view")) throw new HttpError(403, deniedMessage("crews", edit ? "edit" : "view"));
  if (edit && !unlimited(w)) throw new HttpError(403, "Loading the crew lineup needs a login that sees every company");
};

const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const text = (v: unknown) => (v == null ? "" : String(v).replace(/\s+/g, " ").trim());
const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
const title = (s: string) => s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
function lev(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) { let p = d[0]; d[0] = i; for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, p + (a[i - 1] === b[j - 1] ? 0 : 1)); p = t; } }
  return d[b.length];
}

type Emp = { id: number; name: string; rank: string | null; active: number; n: number };
/** Best employee for a name from the sheet: every word of the sheet's name must be close to a word of the employee's name. */
function matchName(name: string, emps: { e: Emp; toks: string[] }[]): { id: number; name: string; exact: boolean } | null {
  const toks = norm(name).split(" ").filter((t) => t.length > 1); if (!toks.length) return null;
  let best: { e: Emp; score: number } | null = null;
  for (const { e, toks: et } of emps) {
    let score = 0, ok = true;
    for (const t of toks) { const dmin = Math.min(...et.map((x) => lev(t, x))); if (dmin > (t.length > 5 ? 2 : 1)) { ok = false; break; } score += dmin; }
    if (!ok) continue;
    score += (et.length - toks.length) * 0.3 + (e.active ? 0 : 3) + (/^FOR/i.test(e.rank || "") ? 0 : 0.5) - Math.min(e.n, 500) / 5000;
    if (!best || score < best.score) best = { e, score };
  }
  return best ? { id: best.e.id, name: best.e.name, exact: norm(best.e.name) === norm(name) } : null;
}

type Crew = { code: string; area: string; foreman: string; days: number; userId: number | null; match: string; exact: boolean; others: string[] };
function readLineup(buf: Buffer) {
  let wb: XLSX.WorkBook;
  try { wb = XLSX.read(buf, { type: "buffer" }); } catch { throw new HttpError(400, "That file could not be read as Excel"); }
  const sheets = wb.SheetNames.filter((n) => DAYS.includes(n.trim().toLowerCase()));
  if (!sheets.length) throw new HttpError(400, "No Monday to Sunday sheets found in that workbook");
  const seen = new Map<string, { area: string; names: Map<string, number> }>(), unlabeled = new Set<string>();
  for (const sn of sheets) {
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sn], { header: 1, blankrows: false, defval: null });
    let area = "";
    for (const r of rows) {
      const a = text(r[0]), b = text(r[1]);
      const sec = a.toUpperCase().match(/^([A-Z]+\d*):$/); if (sec) { area = sec[1]; continue; }
      if (!b || /^foreman$/i.test(b)) continue;
      const code = a.toUpperCase().replace(/\s+/g, "");
      if (!/^[A-Z]{2,6}-?\d{1,4}$/.test(code)) { if (!a) unlabeled.add(title(b)); continue; }
      const who = title(b.split(/\s+-\s+/)[0].trim()); // "Oscar - DW AT-32" is Oscar on rig DW AT-32
      const c = seen.get(code) ?? { area, names: new Map() }; seen.set(code, c); if (!c.area) c.area = area;
      c.names.set(who, (c.names.get(who) ?? 0) + 1);
    }
  }
  // the foreman is the name the crew has on most days; when one foreman runs under two codes, keep the code with more days (BCnnn first)
  const list = [...seen].map(([code, c]) => { const n = [...c.names].sort((x, y) => y[1] - x[1]); return { code, area: c.area, foreman: n[0][0], days: n[0][1], others: n.slice(1).map((x) => x[0]) }; });
  const byForeman = new Map<string, typeof list[number]>(), dupes: string[] = [];
  for (const c of list) {
    const k = norm(c.foreman), o = byForeman.get(k);
    const better = (x: typeof c, y: typeof c) => x.days > y.days || (x.days === y.days && /^BC\d+$/.test(x.code) && !/^BC\d+$/.test(y.code));
    if (!o) byForeman.set(k, c); else if (better(c, o)) { dupes.push(`${o.code} (${o.foreman})`); byForeman.set(k, c); } else dupes.push(`${c.code} (${c.foreman})`);
  }
  const emps = (db.prepare("SELECT u.id, u.name, u.rank, u.active, (SELECT COUNT(*) FROM time_entries te WHERE te.user_id = u.id) AS n FROM users u WHERE (u.role <> 'admin' OR u.position = 'PM') AND u.merged_into IS NULL").all() as unknown as Emp[]).map((e) => ({ e, toks: norm(e.name).split(" ").filter((t) => t.length > 1) }));
  const prev = new Map((db.prepare("SELECT code, foreman_name AS f, user_id AS u FROM crew_defs").all() as unknown as { code: string; f: string; u: number | null }[]).map((r) => [r.code, r]));
  const crews: Crew[] = [...byForeman.values()].map((c) => {
    const p = prev.get(c.code), kept = p && p.u != null && norm(p.f) === norm(c.foreman) ? db.prepare("SELECT id, name FROM users WHERE id = ?").get(p.u) as { id: number; name: string } | undefined : undefined;
    const m = kept ? { id: kept.id, name: kept.name, exact: true } : matchName(c.foreman, emps);
    return { code: c.code, area: c.area, foreman: c.foreman, days: c.days, userId: m?.id ?? null, match: m?.name ?? "", exact: !!m?.exact, others: c.others };
  }).sort((x, y) => x.area.localeCompare(y.area) || x.code.localeCompare(y.code, undefined, { numeric: true }));
  return { crews, sheets, unlabeled: [...unlabeled], dupes };
}

crewLineupRouter.get("/", handle((req) => {
  needCrews(req);
  const crews = db.prepare("SELECT d.code, d.area, d.foreman_name AS foreman, d.user_id AS userId, u.name AS match FROM crew_defs d LEFT JOIN users u ON u.id = d.user_id ORDER BY d.sort").all();
  const meta = db.prepare("SELECT value FROM meta WHERE key = 'crew_lineup_loaded'").get() as { value: string } | undefined;
  return { crews, loaded: meta ? JSON.parse(meta.value) : null };
}));

crewLineupRouter.post("/", express.raw({ type: () => true, limit: "20mb" }), handle((req) => {
  needCrews(req, true);
  const buf = req.body as Buffer; if (!Buffer.isBuffer(buf) || !buf.length) throw new HttpError(400, "No file received");
  const r = readLineup(buf);
  if (!r.crews.length) throw new HttpError(400, "No crews found. Each day's sheet needs LV # and Foreman columns.");
  if (req.query.dry === "1") return { dry: true, ...r };
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("DELETE FROM crew_defs");
    const ins = db.prepare("INSERT INTO crew_defs (code, area, foreman_name, user_id, sort) VALUES (?, ?, ?, ?, ?)");
    r.crews.forEach((c, i) => ins.run(c.code, c.area, c.foreman, c.userId, i));
    db.prepare("INSERT INTO meta (key, value) VALUES ('crew_lineup_loaded', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify({ at: new Date().toISOString(), by: req.user!.name, file: String(req.headers["x-file-name"] ?? "").slice(0, 120), crews: r.crews.length }));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, ...r };
}));

crewLineupRouter.patch("/:code", express.json(), handle((req) => {
  needCrews(req, true);
  const code = String(req.params.code), uid = req.body?.userId;
  if (uid !== null && !Number.isInteger(uid)) throw new HttpError(400, "Pick an employee");
  if (uid !== null && !db.prepare("SELECT 1 AS x FROM users WHERE id = ?").get(uid)) throw new HttpError(400, "Employee not found");
  const r = db.prepare("UPDATE crew_defs SET user_id = ? WHERE code = ?").run(uid, code);
  if (!r.changes) throw new HttpError(404, "Crew not found");
  return { ok: true };
}));
