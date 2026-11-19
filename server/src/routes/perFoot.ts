import express, { Router, Request } from "express";
import * as XLSX from "xlsx";
import { db } from "../db";
import { whoIs, can, jobAllowed, deniedMessage, seesMoney, unlimited, isArchitect, requestCompanyName, Who } from "../access";
import { timeHeld, centralNow } from "../entryWindow";
import { RULES, PfPrices, PfQty } from "../rules";
import { HttpError, addDays, mondayOf, centralToday } from "../shared";
import { bidCosOf, bidJobFor, jobKey } from "../bidBooks";
import { pendingInvoices } from "./jobCosts";

/*
  Per Foot and Neighborhood Replacement on Poly's Project Management (the owner, 2026-11-19: "make tabs on the Poly Project Management page called
  Per Foot and Neighborhood Replacement. For the per foot jobs, they have a footage on the scope and we charge by foot of pipe laid. They have this
  weekly update template"). The owner's answers: the field fills the weekly update on the dashboard (it replaces the form they used); the form's
  past updates are loaded once from its Submissions sheet (newest revision only); the footage on an update is the feet laid THAT week (the page adds
  the weeks up against the scope footage); jobs with NR in the name are Neighborhood Replacement, priced like Per Foot.
  Which tab: the rulebook's perFootTab (web/rules.js). An update's dollars: the rulebook's pfAmount with the price list (meta pf_prices; the form's
  prices on 2026-11-19 to start), kept on the update as billed when it was saved (amount + detail), so a later price change doesn't rewrite a week.
  Who:
    see: the Projects page, held to the jobs they can see (jobAllowed), or a Poly bid list given to them / the Architect (every job of that company).
    dollars: the Money tag, or a bid list in that company (the Poly list is the Poly Project Management access: gifts.ts).
    weekly update: Change on Projects, or View + "Enter project footage" (projfeet: foremen), or a list / the Architect. Foremen and own-time logins
      are held to the Time Entry window (the rulebook's entryWindow: this week, last week until 9 AM Monday) for the week and for fixing their own.
    scope footage, mark complete, fix or take off anyone's update: Change on Projects, a list, the Architect.
    price list and loading the form's sheet: the Architect, a list in that company, or full reach + Money + Change on Projects.
  Nothing is erased: a taken-off update keeps removed_at; every change is in pf_log (before / after).
*/
export const perFootRouter = Router();

db.exec(`
  CREATE TABLE IF NOT EXISTS pf_jobs (
    job_id INTEGER PRIMARY KEY REFERENCES jobs(id),
    scope_ft REAL, done_at TEXT, done_by TEXT, updated_by TEXT, updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS pf_updates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL REFERENCES jobs(id),
    week TEXT NOT NULL,                                   -- the Monday of the week (YYYY-MM-DD)
    sup TEXT NOT NULL DEFAULT '', foreman TEXT NOT NULL DEFAULT '', fcc TEXT NOT NULL DEFAULT '',
    change_order INTEGER NOT NULL DEFAULT 0, traffic INTEGER NOT NULL DEFAULT 0,
    description TEXT NOT NULL DEFAULT '', pct REAL, finish TEXT NOT NULL DEFAULT '',
    qty TEXT NOT NULL DEFAULT '{}',                       -- soil, pipe [{size, ft}], slShort, slLong, sl, slIns, plates [7 days], plateDays, tr
    feet REAL NOT NULL DEFAULT 0,                         -- pipe laid that week
    amount REAL, detail TEXT,                             -- dollars and billed items as priced when saved (Money only)
    source TEXT NOT NULL DEFAULT 'dash', sheet_id TEXT UNIQUE, revision_of TEXT,
    by_id INTEGER, by_name TEXT, at TEXT NOT NULL DEFAULT (datetime('now')),
    changed_by TEXT, changed_at TEXT, removed_at TEXT, removed_by TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_pf_updates ON pf_updates(job_id, week);
  CREATE TABLE IF NOT EXISTS pf_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER, update_id INTEGER, by_id INTEGER, by_name TEXT, at TEXT NOT NULL DEFAULT (datetime('now')),
    what TEXT NOT NULL, before TEXT, after TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_pf_log ON pf_log(job_id);
`);

/* the price list on the form the field used (its Per-Foot Detail lines, 2026-11-19); 8" in dirt, 12" in rock and T&R had no price there yet */
const START_PRICES: PfPrices = {
  pipe: { "2": { Dirt: 62.46, Rock: 86.53 }, "4": { Dirt: 91.39, Rock: 115.46 }, "6": { Dirt: 115.46, Rock: 139.52 }, "8": { Dirt: null, Rock: 144.39 }, "12": { Dirt: 150.34, Rock: null } },
  sl: { Dirt: 2195.87, Rock: 2774.78 }, slIns: { Dirt: 1986.31, Rock: 2347.29 }, plate: 10, tr: null,
};
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'pf_prices'").get()) db.prepare("INSERT INTO meta (key, value) VALUES ('pf_prices', ?)").run(JSON.stringify(START_PRICES));
const prices = (): PfPrices => { try { return JSON.parse((db.prepare("SELECT value FROM meta WHERE key = 'pf_prices'").get() as { value: string }).value); } catch { return START_PRICES; } };

const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
/* ---- who ---- */
const listCos = (w: Who) => new Set(bidCosOf(w.id));
const listIn = (w: Who, co: string | null) => { const L = listCos(w); return L.has("*") || (!!co && L.has(co)); };
const me = (req: Request): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "projects") && !isArchitect(w.id) && !listCos(w).size) throw new HttpError(403, deniedMessage("projects", "view"));
  return w;
};
const pageCo = () => requestCompanyName() || null;
type Job = { id: number; n: string; desc: string; sub: number | null; co: string | null; open: number };
const jobOf = (id: number) => db.prepare(`SELECT j.id, j.job_number AS n, j.description AS "desc", j.subsidiary_id AS sub, s.name AS co, CASE WHEN j.active = 1 AND j.closed_at IS NULL THEN 1 ELSE 0 END AS open
  FROM jobs j LEFT JOIN subsidiaries s ON s.id = j.subsidiary_id WHERE j.id = ?`).get(id) as Job | undefined;
const seesJob = (w: Who, j: Job) => isArchitect(w.id) || listIn(w, j.co) || (can(w, "projects") && jobAllowed(w, j.id) && bidJobFor(w, j.n)?.mine !== false);
const moneyOn = (w: Who, co: string | null) => seesMoney(w) || listIn(w, co);
const mayEnter = (w: Who, co: string | null) => isArchitect(w.id) || listIn(w, co) || can(w, "projects", "edit") || (can(w, "projects") && can(w, "projfeet"));
const maySetup = (w: Who, co: string | null) => isArchitect(w.id) || listIn(w, co) || can(w, "projects", "edit");
const mayOffice = (w: Who, co: string | null) => isArchitect(w.id) || listIn(w, co) || (unlimited(w) && seesMoney(w) && can(w, "projects", "edit"));
/** a per-foot job this login may see (404 / 403 otherwise) */
function theJob(w: Who, id: number) {
  const j = Number.isInteger(id) ? jobOf(id) : undefined; if (!j) throw new HttpError(404, "That job isn't there");
  if (!RULES.perFootTab(j.n, j.desc)) throw new HttpError(400, `${j.n} isn't a Per Foot or Neighborhood Replacement job (its description starts with PER FOOT, or has NR in it)`);
  if (!seesJob(w, j)) throw new HttpError(403, "That job is outside your company or job codes");
  return j;
}
const win = () => { const { today, hour } = centralNow(); return RULES.entryWindow(today, hour); };
const us = (d: string) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}/${d.slice(0, 4)}`;
const str = (v: unknown, n = 120) => (v == null ? "" : String(v)).replace(/\s+/g, " ").trim().slice(0, n);
const text = (v: unknown, n = 4000) => (v == null ? "" : String(v)).replace(/\r/g, "").replace(/[ \t]+/g, " ").trim().slice(0, n);
const isDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v + "T00:00:00Z"));
const num = (v: unknown, what: string, hi: number, whole = false) => {
  if (v === "" || v == null) return 0; const n = Number(String(v).replace(/,/g, ""));
  if (!Number.isFinite(n) || n < 0 || n > hi || (whole && !Number.isInteger(n))) throw new HttpError(400, `${what} must be a ${whole ? "whole " : ""}number from 0 to ${hi.toLocaleString()}`);
  return Math.round(n * 100) / 100;
};
const log = (w: Who | null, job: number | null, upd: number | null, what: string, before: unknown, after: unknown) =>
  db.prepare("INSERT INTO pf_log (job_id, update_id, by_id, by_name, what, before, after) VALUES (?, ?, ?, ?, ?, ?, ?)").run(job, upd, w?.id ?? null, w?.name ?? "Dashboard", what, before == null ? null : JSON.stringify(before), after == null ? null : JSON.stringify(after));

/* ---- a weekly update from the page ---- */
type Upd = { week: string; sup: string; foreman: string; fcc: string; change_order: number; traffic: number; description: string; pct: number | null; finish: string; qty: PfQty & { plates?: number[] | null }; feet: number };
function readUpdate(b: Record<string, unknown>): Upd {
  const week = String(b.week ?? "");
  if (!isDate(week) || mondayOf(week) !== week) throw new HttpError(400, "Pick the week (its Monday)");
  if (week > mondayOf(centralToday())) throw new HttpError(400, "That week hasn't started yet");
  const soil = b.soil === "Rock" ? "Rock" : "Dirt";
  const pipe = (Array.isArray(b.pipe) ? b.pipe : []).slice(0, 8).map((l: any) => {
    const size = String(l?.size ?? ""); if (!RULES.PF_SIZES.includes(size)) throw new HttpError(400, `Pipe size must be one of ${RULES.PF_SIZES.map((s) => s + '"').join(", ")}`);
    return { size, ft: num(l?.ft, "Feet of pipe", 100000) };
  });
  // steel plates by day; an update from the old form keeps its plate-days in all when no day is filled in
  const raw = Array.isArray(b.plates) ? (b.plates as unknown[]) : [], byDay = raw.some((x) => x !== "" && x != null);
  const plates = byDay ? Array.from({ length: 7 }, (_, i) => num(raw[i], "Steel plates on a day", 500, true)) : null;
  const pct = b.pct === "" || b.pct == null ? null : num(b.pct, "Est. completion %", 100);
  const finish = b.finish ? String(b.finish) : ""; if (finish && !isDate(finish)) throw new HttpError(400, "Est. completion date isn't a date");
  const qty = { soil, pipe, slShort: num(b.slShort, "Repl SL (Short)", 1000, true), slLong: num(b.slLong, "Repl SL (Long)", 1000, true), slIns: num(b.slIns, "Repl SL Insertion", 1000, true),
    sl: num(b.sl, "Repl SL", 1000, true), plates, plateDays: plates ? plates.reduce((a, x) => a + x, 0) : num(b.plateDays, "Steel plate days", 5000), tr: num(b.tr, "T&R", 1000, true) };
  return { week, sup: str(b.sup, 80), foreman: str(b.foreman, 80), fcc: str(b.fcc, 80), change_order: b.changeOrder ? 1 : 0, traffic: b.traffic ? 1 : 0, description: text(b.description), pct, finish, qty, feet: pipe.reduce((a, l) => a + l.ft, 0) };
}
const priced = (q: PfQty) => { const a = RULES.pfAmount(q, prices()); return { amount: a.total, detail: JSON.stringify(a) }; };

/* ---- the numbers ---- */
type URow = { id: number; job_id: number; week: string; sup: string; foreman: string; fcc: string; change_order: number; traffic: number; description: string; pct: number | null; finish: string; qty: string; feet: number; amount: number | null; detail: string | null; source: string; by_id: number | null; by_name: string | null; at: string; changed_by: string | null; changed_at: string | null; removed_at: string | null; removed_by: string | null };
const area = (n: string) => { const p = n.split("-"); return p.length >= 3 ? p[1] : ""; };
function costsByKey() {
  const out = new Map<string, { costs: number; revenue: number; at: string | null }>();
  for (const r of db.prepare("SELECT project_number AS n, costs, revenue, last_update AS at FROM job_costs ORDER BY CASE WHEN project_number LIKE '01-%' THEN 1 ELSE 0 END").all() as { n: string; costs: number; revenue: number; at: string | null }[]) { const k = jobKey(r.n); if (k) out.set(k, r); }
  return out;
}
function jobLine(w: Who, j: Job, ups: URow[], pf: { scope_ft: number | null; done_at: string | null; done_by: string | null } | undefined, money: boolean, jc: ReturnType<typeof costsByKey>, P: ReturnType<typeof pendingInvoices>, lastMon: string) {
  const live = ups.filter((u) => !u.removed_at).sort((a, b) => a.week.localeCompare(b.week) || a.id - b.id), last = live[live.length - 1];
  const feet = Math.round(live.reduce((a, u) => a + u.feet, 0) * 100) / 100, scope = pf?.scope_ft ?? null;
  const x: Record<string, unknown> = {
    jobId: j.id, jobNumber: j.n, name: RULES.jobKindLess(j.n, j.desc) || j.desc, area: area(j.n), tab: RULES.perFootTab(j.n, j.desc), open: !!j.open,
    done: pf?.done_at ?? null, doneBy: pf?.done_by ?? null, scopeFt: scope, feet, pctScope: scope ? feet / scope : null, weeks: new Set(live.map((u) => u.week)).size,
    last: last ? { week: last.week, pct: last.pct, finish: last.finish, sup: last.sup, foreman: last.foreman, fcc: last.fcc } : null,
    feetLast: Math.round(live.filter((u) => u.week === lastMon).reduce((a, u) => a + u.feet, 0) * 100) / 100,
    // (being worked = an update in the 4 weeks before last week; a job that stopped months ago isn't nagged about)
    missing: !!j.open && !pf?.done_at && live.some((u) => u.week < lastMon && u.week >= addDays(lastMon, -28)) && !live.some((u) => u.week === lastMon),
  };
  if (money) {
    const k = jobKey(j.n), c = k ? jc.get(k) : undefined, inv = P.get(j.n);
    const revenue = c || inv ? (c?.revenue ?? 0) + (inv?.amount ?? 0) : null, cost = c ? c.costs : null;
    Object.assign(x, { earned: Math.round(live.reduce((a, u) => a + (u.amount ?? 0), 0) * 100) / 100, earnedLast: Math.round(live.filter((u) => u.week === lastMon).reduce((a, u) => a + (u.amount ?? 0), 0) * 100) / 100,
      revenue, cost, costAsOf: c?.at ?? null, profitPct: revenue && cost != null ? (revenue - cost) / revenue : null });
  }
  return x;
}
const shapeUpd = (w: Who, u: URow, money: boolean, setup: boolean, enter: boolean, held: boolean, W: { from: string; to: string }) => {
  let q: Record<string, unknown> = {}; try { q = JSON.parse(u.qty || "{}"); } catch { /* blank */ }
  const own = u.by_id === w.id, inWin = !held || (u.week >= W.from && u.week <= W.to);
  const x: Record<string, unknown> = { id: u.id, week: u.week, sup: u.sup, foreman: u.foreman, fcc: u.fcc, changeOrder: !!u.change_order, traffic: !!u.traffic, description: u.description, pct: u.pct, finish: u.finish,
    qty: q, feet: u.feet, source: u.source, byName: u.by_name, at: u.at, changedBy: u.changed_by, changedAt: u.changed_at, removed: u.removed_at, removedBy: u.removed_by,
    mayFix: !u.removed_at && (setup || (enter && own && inWin)) };
  if (money) { let d = null; try { d = u.detail ? JSON.parse(u.detail) : null; } catch { /* blank */ } Object.assign(x, { amount: u.amount, items: d?.items ?? [], missing: d?.missing ?? [] }); }
  return x;
};
const jobsInCo = () => {
  const co = pageCo();
  return (db.prepare(`SELECT j.id, j.job_number AS n, j.description AS "desc", j.subsidiary_id AS sub, s.name AS co, CASE WHEN j.active = 1 AND j.closed_at IS NULL THEN 1 ELSE 0 END AS open
    FROM jobs j LEFT JOIN subsidiaries s ON s.id = j.subsidiary_id WHERE j.job_number NOT LIKE '%-00000'${co ? " AND s.name = ? COLLATE NOCASE" : ""}`).all(...(co ? [co] : [])) as Job[])
    .filter((j) => RULES.perFootTab(j.n, j.desc));
};

perFootRouter.get("/", handle((req) => {
  const w = me(req), co = pageCo(), today = centralToday(), thisMon = mondayOf(today), lastMon = addDays(thisMon, -7);
  const pfBy = new Map((db.prepare("SELECT job_id, scope_ft, done_at, done_by FROM pf_jobs").all() as { job_id: number; scope_ft: number | null; done_at: string | null; done_by: string | null }[]).map((r) => [r.job_id, r]));
  const upBy = new Map<number, URow[]>();
  for (const u of db.prepare("SELECT * FROM pf_updates WHERE removed_at IS NULL").all() as unknown as URow[]) (upBy.get(u.job_id) ?? upBy.set(u.job_id, []).get(u.job_id)!).push(u);
  const jc = costsByKey(), P = pendingInvoices(), money = moneyOn(w, co);
  // open jobs, and closed ones that were worked here (they sit in Completed)
  const jobs = jobsInCo().filter((j) => (j.open || upBy.has(j.id) || pfBy.has(j.id)) && seesJob(w, j));
  const held = timeHeld(w), W = win();
  return {
    jobs: jobs.map((j) => jobLine(w, j, upBy.get(j.id) ?? [], pfBy.get(j.id), moneyOn(w, j.co), jc, P, lastMon)), money,
    canEnter: mayEnter(w, co), canSetup: maySetup(w, co), canOffice: mayOffice(w, co), prices: money ? prices() : null,
    today, thisWeek: thisMon, lastWeek: lastMon, window: held ? W : null, me: w.name,
  };
}));

perFootRouter.get("/:job(\\d+)", handle((req) => {
  const w = me(req), j = theJob(w, Number(req.params.job)), money = moneyOn(w, j.co), setup = maySetup(w, j.co), enter = mayEnter(w, j.co), held = timeHeld(w), W = win();
  const today = centralToday(), lastMon = addDays(mondayOf(today), -7);
  const all = db.prepare("SELECT * FROM pf_updates WHERE job_id = ? ORDER BY week DESC, id DESC").all(j.id) as unknown as URow[];
  const pf = db.prepare("SELECT scope_ft, done_at, done_by FROM pf_jobs WHERE job_id = ?").get(j.id) as { scope_ft: number | null; done_at: string | null; done_by: string | null } | undefined;
  const changes = (db.prepare("SELECT at, by_name AS byName, what FROM pf_log WHERE job_id = ? ORDER BY id DESC LIMIT 60").all(j.id) as { at: string; byName: string; what: string }[]);
  return {
    job: jobLine(w, j, all, pf, money, costsByKey(), pendingInvoices(), lastMon), updates: all.filter((u) => setup || !u.removed_at).map((u) => shapeUpd(w, u, money, setup, enter, held, W)), changes,
    money, canEnter: enter, canSetup: setup, prices: money ? prices() : null, today, thisWeek: mondayOf(today), lastWeek: lastMon, window: held ? W : null, me: w.name,
  };
}));

perFootRouter.put("/:job(\\d+)/scope", handle((req) => {
  const w = me(req), j = theJob(w, Number(req.params.job)); if (!maySetup(w, j.co)) throw new HttpError(403, "Setting the scope footage: Change on Project Management");
  const ft = req.body?.ft === "" || req.body?.ft == null ? null : num(req.body.ft, "Scope footage", 5e6);
  const was = (db.prepare("SELECT scope_ft FROM pf_jobs WHERE job_id = ?").get(j.id) as { scope_ft: number | null } | undefined)?.scope_ft ?? null;
  if (was === ft) return { ok: true };
  db.prepare("INSERT INTO pf_jobs (job_id, scope_ft, updated_by, updated_at) VALUES (?, ?, ?, datetime('now')) ON CONFLICT(job_id) DO UPDATE SET scope_ft = excluded.scope_ft, updated_by = excluded.updated_by, updated_at = excluded.updated_at").run(j.id, ft, w.name);
  log(w, j.id, null, ft == null ? "Took the scope footage off" : `Scope footage ${was == null ? "set to" : `${was.toLocaleString()} ft ->`} ${ft.toLocaleString()} ft`, { scopeFt: was }, { scopeFt: ft });
  return { ok: true };
}));

perFootRouter.put("/:job(\\d+)/done", handle((req) => {
  const w = me(req), j = theJob(w, Number(req.params.job)); if (!maySetup(w, j.co)) throw new HttpError(403, "Marking a job complete: Change on Project Management");
  const on = !!req.body?.done, date = on ? String(req.body?.date || centralToday()) : null;
  if (date && (!isDate(date) || date > centralToday())) throw new HttpError(400, "The day it was finished can't be a day still to come");
  const was = (db.prepare("SELECT done_at FROM pf_jobs WHERE job_id = ?").get(j.id) as { done_at: string | null } | undefined)?.done_at ?? null;
  db.prepare("INSERT INTO pf_jobs (job_id, done_at, done_by, updated_by, updated_at) VALUES (?, ?, ?, ?, datetime('now')) ON CONFLICT(job_id) DO UPDATE SET done_at = excluded.done_at, done_by = excluded.done_by, updated_by = excluded.updated_by, updated_at = excluded.updated_at")
    .run(j.id, date, on ? w.name : null, w.name);
  log(w, j.id, null, on ? `Marked ${j.n} complete (${us(date!)})` : "Took the complete mark off", { done: was }, { done: date });
  return { ok: true };
}));

/** the week checks for a held login (foremen): the Time Entry window */
function checkWeek(w: Who, week: string) {
  if (!timeHeld(w)) return;
  const W = win(); if (week < W.from || week > W.to) throw new HttpError(403, `Weekly updates can be entered or changed for this week${W.from < mondayOf(centralToday()) ? " and last week" : ""} only (each week closes at 9:00 AM Central on the Monday after). Ask your superintendent.`);
}
perFootRouter.post("/:job(\\d+)/updates", handle((req) => {
  const w = me(req), j = theJob(w, Number(req.params.job)); if (!mayEnter(w, j.co)) throw new HttpError(403, "Weekly updates: Change on Project Management or Enter project footage");
  const u = readUpdate(req.body ?? {}); checkWeek(w, u.week);
  const { amount, detail } = priced(u.qty);
  const r = db.prepare(`INSERT INTO pf_updates (job_id, week, sup, foreman, fcc, change_order, traffic, description, pct, finish, qty, feet, amount, detail, by_id, by_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(j.id, u.week, u.sup, u.foreman, u.fcc, u.change_order, u.traffic, u.description, u.pct, u.finish, JSON.stringify(u.qty), u.feet, amount, detail, w.id, w.name);
  const id = Number(r.lastInsertRowid);
  log(w, j.id, id, `Weekly update for the week of ${us(u.week)}: ${u.feet.toLocaleString()} ft`, null, { ...u, amount });
  return { ok: true, id };
}));
const updOf = (id: number) => db.prepare("SELECT * FROM pf_updates WHERE id = ?").get(id) as unknown as URow | undefined;
function mayFixUpd(w: Who, u: URow, j: Job) {
  if (u.removed_at) throw new HttpError(400, "That update was taken off");
  if (maySetup(w, j.co)) return;
  if (!mayEnter(w, j.co) || u.by_id !== w.id) throw new HttpError(403, "Only the person who entered it, superintendents and the office change a weekly update");
  checkWeek(w, u.week);
}
perFootRouter.put("/updates/:id(\\d+)", handle((req) => {
  const w = me(req), o = updOf(Number(req.params.id)); if (!o) throw new HttpError(404, "That update isn't there");
  const j = theJob(w, o.job_id); mayFixUpd(w, o, j);
  const u = readUpdate(req.body ?? {}); if (!maySetup(w, j.co)) checkWeek(w, u.week);
  const { amount, detail } = priced(u.qty);
  db.prepare(`UPDATE pf_updates SET week = ?, sup = ?, foreman = ?, fcc = ?, change_order = ?, traffic = ?, description = ?, pct = ?, finish = ?, qty = ?, feet = ?, amount = ?, detail = ?, changed_by = ?, changed_at = datetime('now') WHERE id = ?`)
    .run(u.week, u.sup, u.foreman, u.fcc, u.change_order, u.traffic, u.description, u.pct, u.finish, JSON.stringify(u.qty), u.feet, amount, detail, w.name, o.id);
  const before = { week: o.week, sup: o.sup, foreman: o.foreman, fcc: o.fcc, change_order: o.change_order, traffic: o.traffic, description: o.description, pct: o.pct, finish: o.finish, qty: JSON.parse(o.qty || "{}"), feet: o.feet, amount: o.amount };
  log(w, j.id, o.id, `Changed the weekly update for the week of ${us(o.week)}${o.week !== u.week ? ` (now ${us(u.week)})` : ""}${o.feet !== u.feet ? `: ${o.feet.toLocaleString()} -> ${u.feet.toLocaleString()} ft` : ""}`, before, { ...u, amount });
  return { ok: true };
}));
perFootRouter.delete("/updates/:id(\\d+)", handle((req) => {
  const w = me(req), o = updOf(Number(req.params.id)); if (!o) throw new HttpError(404, "That update isn't there");
  const j = theJob(w, o.job_id); mayFixUpd(w, o, j);
  db.prepare("UPDATE pf_updates SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(w.name, o.id);
  log(w, j.id, o.id, `Took off the weekly update for the week of ${us(o.week)} (${o.feet.toLocaleString()} ft; kept)`, { removed: null }, { removed: w.name });
  return { ok: true };
}));
perFootRouter.post("/updates/:id(\\d+)/back", handle((req) => {
  const w = me(req), o = updOf(Number(req.params.id)); if (!o) throw new HttpError(404, "That update isn't there");
  const j = theJob(w, o.job_id); if (!maySetup(w, j.co)) throw new HttpError(403, "Putting an update back: Change on Project Management");
  if (!o.removed_at) return { ok: true };
  db.prepare("UPDATE pf_updates SET removed_at = NULL, removed_by = NULL WHERE id = ?").run(o.id);
  log(w, j.id, o.id, `Put back the weekly update for the week of ${us(o.week)}`, { removed: o.removed_by }, { removed: null });
  return { ok: true };
}));

/* ---- the price list (money) ---- */
perFootRouter.put("/prices", handle((req) => {
  const w = me(req), co = pageCo(); if (!mayOffice(w, co) || !moneyOn(w, co)) throw new HttpError(403, "The price list is money: the Architect, the people on the company's bid list, or full access with the Money tag");
  const b = req.body?.prices ?? {}, p = (v: unknown, what: string) => (v === "" || v == null ? null : num(v, what, 100000));
  const next: PfPrices = { pipe: {}, sl: { Dirt: p(b.sl?.Dirt, "Repl SL (dirt)"), Rock: p(b.sl?.Rock, "Repl SL (rock)") }, slIns: { Dirt: p(b.slIns?.Dirt, "Repl SL Insertion (dirt)"), Rock: p(b.slIns?.Rock, "Repl SL Insertion (rock)") }, plate: p(b.plate, "Steel plate a day"), tr: p(b.tr, "T&R") };
  for (const s of RULES.PF_SIZES) next.pipe[s] = { Dirt: p(b.pipe?.[s]?.Dirt, `${s}" pipe (dirt)`), Rock: p(b.pipe?.[s]?.Rock, `${s}" pipe (rock)`) };
  const was = prices();
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('pf_prices', ?)").run(JSON.stringify(next));
  log(w, null, null, "Changed the Per Foot price list (new weekly updates use it; saved ones keep the prices they were billed at)", was, next);
  return { ok: true };
}));
perFootRouter.get("/prices/log", handle((req) => {
  const w = me(req); if (!moneyOn(w, pageCo())) throw new HttpError(403, "The price list is money");
  return { log: db.prepare("SELECT at, by_name AS byName, what FROM pf_log WHERE job_id IS NULL ORDER BY id DESC LIMIT 30").all() };
}));

/* ---- the form's past updates (the Weekly Project Update sheet, its Submissions tab): preview, then load. Matched by Submission ID, so a second load
   adds only new rows. Only Per Foot / NR jobs on the dashboard load; a revised update loads only its newest revision; the form's test entries are left
   out; the old form's 1 ft (its way of saying "none laid") loads as 0 ft. ---- */
const HEADS: Record<string, string> = { ts: "timestamp", job: "job #", week: "week of", sup: "superintendent", foreman: "foreman", fcc: "fcc", co: "change order", desc: "description of work", pct: "est. completion %", finish: "est. completion date", tc: "traffic control", total: "per-foot total", id: "submission id", rev: "revision of", payload: "payload", name: "project / job" };
const dateStr = (v: unknown) => { if (v instanceof Date && !isNaN(+v)) return v.toISOString().slice(0, 10); const s = String(v ?? "").trim(); return isDate(s.slice(0, 10)) ? s.slice(0, 10) : ""; };
const isTest = (s: unknown) => /^(test\d*( foreman)?|description of work\.?)$/i.test(String(s ?? "").trim());
perFootRouter.post("/load", express.raw({ type: () => true, limit: "30mb" }), handle((req) => {
  const w = me(req), co = pageCo(); if (!mayOffice(w, co)) throw new HttpError(403, "Loading the weekly update sheet: the Architect, the people on the company's bid list, or full access with Change on Project Management");
  let wb: XLSX.WorkBook; try { wb = XLSX.read(req.body as Buffer, { type: "buffer", cellDates: true }); } catch { throw new HttpError(400, "That file isn't a workbook Excel can open"); }
  const ws = wb.Sheets[wb.SheetNames.find((n) => /submission/i.test(n)) ?? ""] ?? wb.Sheets[wb.SheetNames.find((n) => { const r = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[n], { header: 1 })[0] as unknown[] | undefined; return !!r?.some((c) => /submission id/i.test(String(c))); }) ?? ""];
  if (!ws) throw new HttpError(400, "No Submissions tab (with a Submission ID column) in that file");
  const rows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, defval: null });
  const head = (rows[0] ?? []).map((c) => String(c ?? "").trim().toLowerCase()), col: Record<string, number> = {};
  for (const [k, h] of Object.entries(HEADS)) col[k] = head.indexOf(h);
  const need = ["job", "week", "id"].filter((k) => col[k] < 0); if (need.length) throw new HttpError(400, `That sheet has no ${need.map((k) => `"${HEADS[k]}"`).join(", ")} column`);
  const v = (r: unknown[], k: string) => (col[k] >= 0 ? r[col[k]] : null);
  const body = rows.slice(1).filter((r) => r.some((c) => c != null && c !== ""));
  const revised = new Set(body.map((r) => String(v(r, "rev") ?? "").trim()).filter(Boolean));
  const have = new Set((db.prepare("SELECT sheet_id FROM pf_updates WHERE sheet_id IS NOT NULL").all() as { sheet_id: string }[]).map((r) => r.sheet_id));
  const byNum = new Map((db.prepare(`SELECT j.id, j.job_number AS n, j.description AS "desc", j.subsidiary_id AS sub, s.name AS co, CASE WHEN j.active = 1 AND j.closed_at IS NULL THEN 1 ELSE 0 END AS open FROM jobs j LEFT JOIN subsidiaries s ON s.id = j.subsidiary_id`).all() as Job[]).map((j) => [j.n.toUpperCase(), j]));
  const take: { job: Job; sid: string; rev: string; at: string; u: Upd; one: boolean }[] = [];
  const skip = { other: 0, notOnDash: [] as string[], test: 0, older: 0, already: 0, noId: 0, notYours: [] as string[] };
  let ones = 0;
  for (const r of body) {
    const sid = String(v(r, "id") ?? "").trim(); if (!sid) { skip.noId++; continue; }
    if (have.has(sid)) { skip.already++; continue; }
    if (revised.has(sid)) { skip.older++; continue; }
    const n = String(v(r, "job") ?? "").trim().toUpperCase(), job = byNum.get(n);
    if (!job) { if (!skip.notOnDash.includes(n)) skip.notOnDash.push(n || "(blank)"); continue; }
    if (!RULES.perFootTab(job.n, job.desc)) { skip.other++; continue; }
    if (co && job.co?.toLowerCase() !== co.toLowerCase()) { skip.other++; continue; }
    if (!seesJob(w, job)) { if (!skip.notYours.includes(job.n)) skip.notYours.push(job.n); continue; }
    if (isTest(v(r, "sup")) || isTest(v(r, "foreman")) || isTest(v(r, "desc"))) { skip.test++; continue; }
    let pl: Record<string, any> = {}; try { pl = JSON.parse(String(v(r, "payload") ?? "{}")) || {}; } catch { /* the columns only */ }
    const f = pl.perFoot || {}, wk = dateStr(pl.weekOf) || dateStr(v(r, "week")); if (!wk) { skip.noId++; continue; }
    const ft0 = Number(f.footage) || 0, one = ft0 === 1;
    if (one) ones++;
    const byDay = Array.isArray(f.steelPlatesByDay) ? f.steelPlatesByDay.slice(0, 7).map((x: unknown) => Math.max(0, Number(x) || 0)) : null;
    const plateDays = byDay ? byDay.reduce((a: number, x: number) => a + x, 0) : (Number(f.steelPlatesQty) || 0) * (Number(f.steelPlatesDays) || 0);
    const size = RULES.PF_SIZES.includes(String(f.pipeSize ?? "")) ? String(f.pipeSize) : null, ft = one ? 0 : Math.max(0, ft0);
    const qty = { soil: f.soil === "Rock" ? "Rock" : "Dirt", pipe: size ? [{ size, ft }] : [], slShort: Number(f.replSlShort) || 0, slLong: Number(f.replSlLong) || 0, sl: Number(f.replSl) || 0, slIns: Number(f.replSlInsertion) || 0, plates: byDay, plateDays, tr: Number(f.tAndR) || 0 };
    const pctRaw = pl.completionPct ?? v(r, "pct"), pct = pctRaw === "" || pctRaw == null || !Number.isFinite(Number(pctRaw)) ? null : Math.min(100, Math.max(0, Number(pctRaw)));
    const yes = (x: unknown) => /^y/i.test(String(x ?? ""));
    take.push({ job, sid, rev: String(v(r, "rev") ?? "").trim(), one, at: (() => { const t = v(r, "ts"); return t instanceof Date ? t.toISOString().replace("T", " ").slice(0, 19) : ""; })(),
      u: { week: mondayOf(wk), sup: str(pl.superintendent ?? v(r, "sup"), 80), foreman: str(pl.foreman ?? v(r, "foreman"), 80), fcc: str(pl.fcc ?? v(r, "fcc"), 80), change_order: yes(pl.changeOrder ?? v(r, "co")) ? 1 : 0,
        traffic: yes(f.trafficControl ?? v(r, "tc")) ? 1 : 0, description: text(pl.description ?? v(r, "desc")), pct, finish: dateStr(pl.completionDate ?? v(r, "finish")), qty, feet: ft } });
  }
  const jobsHit = new Map<number, { n: string; name: string; tab: string; count: number; feet: number }>();
  for (const t of take) { const x = jobsHit.get(t.job.id) ?? jobsHit.set(t.job.id, { n: t.job.n, name: RULES.jobKindLess(t.job.n, t.job.desc), tab: RULES.perFootTab(t.job.n, t.job.desc)!, count: 0, feet: 0 }).get(t.job.id)!; x.count++; x.feet += t.u.feet; }
  const out = { rows: body.length, load: take.length, jobs: [...jobsHit.values()].sort((a, b) => a.n.localeCompare(b.n)), ones, skip };
  if (req.query.dry === "1") return out;
  db.exec("BEGIN");
  try {
    for (const t of take) {
      const { amount, detail } = priced(t.u.qty);
      db.prepare(`INSERT INTO pf_updates (job_id, week, sup, foreman, fcc, change_order, traffic, description, pct, finish, qty, feet, amount, detail, source, sheet_id, revision_of, by_id, by_name, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sheet', ?, ?, NULL, 'Weekly update form', COALESCE(NULLIF(?, ''), datetime('now')))`)
        .run(t.job.id, t.u.week, t.u.sup, t.u.foreman, t.u.fcc, t.u.change_order, t.u.traffic, t.u.description, t.u.pct, t.u.finish, JSON.stringify(t.u.qty), t.u.feet, amount, detail, t.sid, t.rev || null, t.at);
    }
    for (const [id, x] of jobsHit) log(w, id, null, `Loaded ${x.count} weekly update${x.count === 1 ? "" : "s"} from the form's sheet (${Math.round(x.feet).toLocaleString()} ft)`, null, { count: x.count, feet: x.feet });
    log(w, null, null, `Loaded the weekly update sheet: ${take.length} updates on ${jobsHit.size} jobs`, null, { load: take.length, skip });
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ...out, done: true };
}));
