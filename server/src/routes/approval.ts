import express, { Router, Request } from "express";
import crypto from "crypto";
import { db, jobArea, liveRev, histRev, POLY_AREAS } from "../db";
import { whoIs, can, unlimited, deniedMessage, Who, splitAreas, seesMoney, requestCompanyName } from "../access";
import { lineupAreas } from "./lineup";
import { payFor } from "./payroll";
import { HttpError, addDays, centralToday, mondayOf } from "../shared";
import { RULES } from "../rules";
import { checkEntryDays } from "../entryWindow";
import { weekChecks } from "../payrollCheck";
import { payTabber, ATM, PAY_TAB_FROM, OWN_CO_FROM, CUST_FROM, PL, PL_POLY, customerWeek } from "../payTab";

/*
  Payroll approval. Every weekday, everyone expected in an area has either time or a 0 ("didn't work", with a reason) that their
  foreman entered. At the end of the week the area's superintendent checks the week and ticks Approved; that can't be done while
  anyone is missing a weekday. Changing any time or 0 in the area that week afterwards undoes the approval (it has to be approved
  again). Payroll's exports to the payroll system only take approved weeks unless the office chooses to include the rest.
  Who is expected in an area for a week: active people assigned to the area (Employees), anyone with time on the area's jobs that
  week, and people with no assigned area whose time in the 4 weeks before was mostly in the area. Dismissed people and office
  (full-access) logins without time there that week are not expected. Salaried people (Employees checkbox) aren't on it at all:
  not listed, never missing, and their time isn't part of the area's hours or what undoes an approval.
  An area is the code inside the job number (D04 in 01-D04-01173).
  Pipeline goes by customer instead (the owner, 2026-11-18; payTab.ts): PL-MAG, PL-ATM..., PL-POLY for their days on Poly's jobs.
  Page access: "approval" (view to look, change to enter 0s and approve). A login limited to areas sees its own areas (job codes,
  assigned areas, Lineup); a login that sees every company sees them all. A login held to Pipeline also sees the customers of its job codes and
  assigned areas (MAG -> PL-MAG), and one held to all of Pipeline (no job codes) every Pipeline customer (the owner's answer, 2026-11-18).
*/
export const approvalRouter = Router();
const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const who = (req: Request, edit = false): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "approval", edit ? "edit" : "view")) throw new HttpError(403, deniedMessage("approval", edit ? "edit" : "view"));
  return w;
};
const isIso = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
export const monday = mondayOf;
const today = () => centralToday();
export const REASONS = ["Off", "Rain day", "Sick", "No show", "Vacation", "Holiday", "Other"];

const pipeId = () => (db.prepare("SELECT id FROM subsidiaries WHERE name = 'Pipeline' COLLATE NOCASE").get() as { id: number } | undefined)?.id ?? -1;
/** A Pipeline job code or area as its customer button (Poly's areas: PL-POLY) */
const plKey = (c: string) => (POLY_AREAS.has(c) ? PL_POLY : PL + c);
type Reach = { set: Set<string>; allPl: boolean } | null;
/** The areas a login can approve (null: all). allPl: every Pipeline customer. */
const areasFor = (w: Who): Reach => {
  if (unlimited(w)) return null;
  const set = lineupAreas(w);
  const pipe = w.limit === "company" && w.company === pipeId();
  if (pipe) for (const c of [...w.codes, ...w.areas]) if (c) set.add(plKey(c.toUpperCase()));
  return { set, allPl: pipe && !w.codes.length };
};
const inReach = (R: Reach, a: string) => !R || R.set.has(a) || (R.allPl && a.startsWith(PL));
/** The areas to list for a week: the login's own, plus (all of Pipeline) every customer with time or an approval that week */
const reachList = (R: Reach, week: string, extra: string[] = []) => { const s = new Set(R!.set); if (R!.allPl) for (const a of [...areasWithTime(week), ...extra]) if (a.startsWith(PL)) s.add(a); return [...s].sort(); };
/* The buttons for the company the page is in (the owner, 2026-11-18, of Poly's areas showing inside Pipeline: "why are these still here?"):
   in a week that goes by customer, inside Pipeline only Pipeline's customers, inside any other company none of them. No company picked
   (phone notifications): all. Weeks before keep showing every area, as they were approved. */
const forPage = (list: string[], week: string) => {
  const co = requestCompanyName().trim().toLowerCase();
  if (!co || !customerWeek(week)) return list;
  return co === "pipeline" ? list.filter((a) => a.startsWith(PL)) : list.filter((a) => !a.startsWith(PL));
};
const custNames = () => new Map((db.prepare("SELECT code, name FROM customers").all() as unknown as { code: string; name: string }[]).filter((c) => c.name && c.name.trim() && c.name.trim().toLowerCase() !== "nan").map((c) => [c.code.toUpperCase(), c.name.trim()]));
/** The name on a button: Pipeline's customers by their name on Customers (else the code; the owner's answer), Poly jobs, or the area */
export function areaLabel(area: string, names?: Map<string, string>) {
  if (area === PL_POLY) return "Poly jobs";
  if (!area.startsWith(PL)) return area;
  const c = area.slice(PL.length), n = (names ?? custNames()).get(c);
  return n || c;
}

type Ent = { id: number; uid: number; date: string; s: string; f: string; h: number; jn: string };
type Person = { id: number; name: string; ext: string | null; rank: string | null; areas: string; active: number; role: string; salaried: number };
/** A week's time, people, 0s and home areas, read once and shared by every area of that week. */
export function weekData(week: string, tb = payTabber()) {
  const days = Array.from({ length: 7 }, (_, i) => addDays(week, i)), end = days[6];
  const all = db.prepare("SELECT te.id, te.user_id AS uid, te.date, te.start_time AS s, te.end_time AS f, te.hours AS h, j.job_number AS jn FROM time_entries te JOIN jobs j ON j.id = te.job_id WHERE te.date BETWEEN ? AND ?").all(addDays(week, -28), end) as unknown as (Ent & { area?: string })[];
  for (const e of all) e.area = tb.forId(e.uid, jobArea(e.jn), e.date, e.jn); // the pay area: ATM is Poly Distribution's people only (payTab.ts), as on Payroll
  const inWeek = all.filter((e) => e.date >= week);
  const people = new Map((db.prepare("SELECT id, name, external_id AS ext, rank, areas, active, role, salaried FROM users WHERE merged_into IS NULL").all() as unknown as Person[]).map((p) => [p.id, p]));
  // home area from the 4 weeks before, for people with no assigned area (someone who hasn't worked in a month isn't expected)
  const byArea = new Map<number, Map<string, number>>(), since = addDays(week, -28);
  // (the 4 weeks' time sorted by this week's rule, so someone from another company who worked a Poly job isn't expected on Poly's review: payTab.ts)
  for (const e of all) if (e.date < week && e.date >= since) { const m = byArea.get(e.uid) ?? byArea.set(e.uid, new Map()).get(e.uid)!, a = week >= OWN_CO_FROM ? tb.forId(e.uid, jobArea(e.jn), week, e.jn) : e.area!; m.set(a, (m.get(a) ?? 0) + e.h); }
  const homes = new Map<number, string>(); for (const [uid, m] of byArea) homes.set(uid, [...m].sort((a, b) => b[1] - a[1])[0][0]);
  const marks = new Map((db.prepare("SELECT user_id AS uid, date, reason, created_by AS by FROM day_marks WHERE date BETWEEN ? AND ?").all(week, end) as unknown as { uid: number; date: string; reason: string; by: string }[]).map((m) => [m.uid + "|" + m.date, m]));
  // worked out once for the week, not again for every area (efficiency audit, 2026-11-10)
  const byUser = new Map<number, typeof inWeek>(); for (const e of inWeek) (byUser.get(e.uid) ?? byUser.set(e.uid, []).get(e.uid)!).push(e);
  // (Pipeline by customer: their assigned areas read as customers, MAG -> PL-MAG, as their 0s are on Payroll)
  const areasOf = new Map([...people.values()].map((p) => [p.id, tb.byCustomer(p.id, week) ? [...new Set(splitAreas(p.areas).map((a) => tb.forId(p.id, a, week)))] : splitAreas(p.areas)]));
  // usual weekly hours, every area: the 4 weeks before, averaged (payroll week checker, payrollCheck.ts)
  // Pipeline's customers someone is expected under (their assigned area as a customer, else where they worked most), so a customer whose
  // people have no time in yet still gets its button with them missing (2026-11-18: most of PIPELINE's missing people had no button)
  const plExpected = new Set<string>();
  for (const p of people.values()) { if (!p.active || p.role === "admin" || p.salaried) continue; const as = areasOf.get(p.id) ?? []; for (const a of as.length ? as : [homes.get(p.id) ?? ""]) if (a.startsWith(PL)) plExpected.add(a); }
  const usual = new Map<number, number>(); for (const e of all) if (e.date < week && e.date >= since) usual.set(e.uid, (usual.get(e.uid) ?? 0) + e.h / 4);
  return { week, days, inWeek, people, homes, marks, byUser, areasOf, usual, isPoly: tb.isPoly, plExpected: [...plExpected] };
}
/** Everything about one area's week: who's expected, each day's hours or 0, what's missing, and a fingerprint of it all. */
export function areaWeek(area: string, week: string, wd = weekData(week)) {
  const { days, inWeek, people, homes, marks, byUser, areasOf } = wd, t = today();
  const here = inWeek.filter((e) => e.area === area && !people.get(e.uid)?.salaried);
  const home = (uid: number) => homes.get(uid) ?? "";
  const ids = new Set<number>(here.map((e) => e.uid));
  for (const p of people.values()) {
    if (!p.active || p.role === "admin" || p.salaried) continue; // office logins are only expected where they put time in; salaried people never
    const as = areasOf.get(p.id) ?? [];
    if (area === ATM && week >= PAY_TAB_FROM && !wd.isPoly(p.id)) continue; // ATM: Poly Distribution's people only (payTab.ts)
    if (as.includes(area) || (!as.length && home(p.id) === area)) ids.add(p.id);
  }
  const rows = [...ids].map((uid) => people.get(uid)).filter((p): p is Person => !!p).map((p) => {
    const cells = days.map((d, i) => {
      const mine = (byUser.get(p.id) ?? []).filter((e) => e.date === d), inArea = mine.filter((e) => e.area === area);
      const h = Math.round(inArea.reduce((a, e) => a + e.h, 0) * 100) / 100, other = Math.round((mine.reduce((a, e) => a + e.h, 0) - h) * 100) / 100;
      const m = marks.get(p.id + "|" + d);
      const st = h > 0 ? "worked" : other > 0 ? "elsewhere" : m ? "zero" : i >= 5 || d > t || !p.active || RULES.paidHoliday(d) ? "none" : "missing"; // nobody is missing on a paid holiday
      return { date: d, hours: h, other, otherAreas: [...new Set(mine.filter((e) => e.area !== area).map((e) => e.area!))], reason: m?.reason ?? "", by: m?.by ?? "", st, entries: inArea.map((e) => ({ id: e.id, s: e.s, f: e.f, h: e.h, jn: e.jn })) };
    });
    return { id: p.id, name: p.name, ext: p.ext || "", rank: p.rank || "", active: !!p.active, cells, total: Math.round(cells.reduce((a, c) => a + c.hours, 0) * 100) / 100, missing: cells.filter((c) => c.st === "missing").length };
  }).sort((a, b) => b.missing - a.missing || a.name.localeCompare(b.name));
  const fp = crypto.createHash("sha1").update(JSON.stringify([here.map((e) => [e.id, e.uid, e.date, e.s, e.f, e.h]).sort(), rows.map((r) => [r.id, r.cells.map((c) => c.reason)])])).digest("hex");
  return { area, week, days, rows, missing: rows.reduce((a, r) => a + r.missing, 0), hours: Math.round(here.reduce((a, e) => a + e.h, 0) * 100) / 100, fp };
}
/** The approval of an area's week, and whether it still holds (nothing changed since). */
export function approvalOf(area: string, week: string, fp?: string, wd?: ReturnType<typeof weekData>) {
  const a = db.prepare("SELECT approved_by AS by, approved_at AS at, fingerprint AS fp FROM payroll_approvals WHERE area = ? AND week = ?").get(area, week) as { by: string; at: string; fp: string } | undefined;
  if (!a) return null;
  const current = fp ?? areaWeek(area, week, wd ?? weekData(week)).fp;
  return { by: a.by, at: a.at, valid: a.fp === current };
}
/** The approved (and unchanged) area-weeks between two dates, as "AREA|monday" keys. */
export function approvedKeys(from: string, to: string) {
  const out = new Set<string>(), wds = new Map<string, ReturnType<typeof weekData>>();
  for (const a of db.prepare("SELECT area, week FROM payroll_approvals WHERE week BETWEEN ? AND ?").all(monday(from), to) as unknown as { area: string; week: string }[]) {
    const wd = wds.get(a.week) ?? wds.set(a.week, weekData(a.week)).get(a.week)!;
    if (approvalOf(a.area, a.week, undefined, wd)?.valid) out.add(a.area + "|" + a.week);
  }
  return out;
}
/** The areas with time in a week (for the office's list). */
/** Each person's time lines for the week (every area, not just this one) and their 0s, for the drop-down under their row. */
/** money: false = no dollar amounts (per diem, rig, pay line amounts) for a login without the Money tag; hours, double time and overtime stay */
function withLines(cur: ReturnType<typeof areaWeek>, wd: ReturnType<typeof weekData>, money = true) {
  const ids = new Set(cur.rows.map((r) => r.id)), mine = wd.inWeek.filter((e) => ids.has(e.uid));
  const info = new Map<number, { job: string; notes: string; by: string; equip: string; review: string; reviewedBy: string }>();
  if (mine.length) {
    const q = mine.map(() => "?").join(",");
    for (const d of db.prepare(`SELECT te.id, j.description AS job, te.notes, u.name AS by, te.edit_review AS er, te.edit_review_by AS rby, (SELECT group_concat(eq.name, ', ') FROM time_entry_equipment x JOIN equipment eq ON eq.id = x.equipment_id WHERE x.time_entry_id = te.id) AS equip
      FROM time_entries te JOIN jobs j ON j.id = te.job_id LEFT JOIN users u ON u.id = te.created_by WHERE te.id IN (${q})`).all(...mine.map((e) => e.id)) as unknown as { id: number; job: string; notes: string | null; by: string | null; equip: string | null; er: string | null; rby: string | null }[])
      info.set(d.id, { job: d.job, notes: d.notes ?? "", by: d.by ?? "", equip: d.equip ?? "", review: d.er ?? "", reviewedBy: d.rby ?? "" });
  }
  // pay worked out the same way as on Payroll: Grade 1 double time, weekly overtime, per diem and rig
  const pay = payFor(cur.week, cur.days[6]), area = cur.area;
  const payBy = new Map<string, typeof pay.lines>(); for (const l of pay.lines) { const k = l.empNo + "|" + l.employee; (payBy.get(k) ?? payBy.set(k, []).get(k)!).push(l); }
  const otBy = new Map<string, { ot: number; dt: number }>();
  const tb = payTabber();
  for (const [no, nm, job, date, ot, dt] of pay.overtime) { if (tb.forKey(no + "|" + nm, jobArea(job), date, job) !== area) continue; const k = no + "|" + nm + "|" + date, v = otBy.get(k) ?? otBy.set(k, { ot: 0, dt: 0 }).get(k)!; v.ot += ot; v.dt += dt; }
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return { ...cur, fp: undefined, rows: cur.rows.map((r0) => {
    const pk = (r0.ext || String(r0.id)) + "|" + r0.name, pl = (payBy.get(pk) ?? []).sort((a, b) => a.date.localeCompare(b.date) || a.job.localeCompare(b.job) || a.payId.localeCompare(b.payId));
    const tot = { dbl: 0, hol: 0, pd: 0, rig: 0, ot: 0, dt: 0, pdDays: 0, rigH: 0 };
    // each day, for this area: Grade 1 double time, per diem, rig, and overtime (1.5x past 40 in the week; no double time for long weeks)
    const cells = r0.cells.map((c) => {
      const here = pl.filter((l) => l.date === c.date && String(l.tab ?? l.area).toUpperCase() === area), o = otBy.get(pk + "|" + c.date);
      const dbl = r2(here.reduce((a, l) => a + (l.payId === "Double Time" ? l.units ?? 0 : 0), 0)), pd = r2(here.reduce((a, l) => a + (l.payId === "Per Diem" ? l.amount ?? 0 : 0), 0));
      const rig = r2(here.reduce((a, l) => a + (l.payId === "Welders Rig Reimbursement" ? l.amount ?? 0 : 0), 0)), ot = r2(o?.ot ?? 0), dt = r2(o?.dt ?? 0);
      // the same without money (supers, the owner 2026-11-11: "days of per diem and hours of Rig pay instead of the monetary numbers")
      const pdDay = here.some((l) => l.payId === "Per Diem" && (l.amount ?? 0) > 0) ? 1 : 0, rigH = r2(here.reduce((a, l) => a + (l.payId === "Welders Rig Reimbursement" ? l.rigHours ?? 0 : 0), 0));
      const hol = r2(here.reduce((a, l) => a + (l.payId === "Holiday Pay" ? l.units ?? 0 : 0), 0)); // a paid holiday's 8 hours (payroll.ts), paid instead of the day's typed hours
      tot.dbl += dbl; tot.hol += hol; tot.pd += pd; tot.rig += rig; tot.ot += ot; tot.dt += dt; tot.pdDays += pdDay; tot.rigH += rigH;
      return { ...c, dbl, hol, holiday: RULES.paidHoliday(c.date), pd: money ? pd : null, rig: money ? rig : null, pdDay, rigH, ot, dt };
    });
    const r = { ...r0, cells, pay: { dbl: r2(tot.dbl), hol: r2(tot.hol), pd: money ? r2(tot.pd) : null, rig: money ? r2(tot.rig) : null, pdDays: tot.pdDays, rigH: r2(tot.rigH), ot: r2(tot.ot), dt: r2(tot.dt) },
      payLines: pl.filter((l, i) => money || l.payId !== "Per Diem" || !pl.slice(0, i).some((x) => x.payId === "Per Diem" && x.date === l.date)).map((l) => ({ date: l.date, jn: l.job, job: l.jobDesc.replace(l.job, "").trim(), area: String(l.tab ?? l.area).toUpperCase(), payId: l.payId,
        units: money ? l.units : l.payId === "Welders Rig Reimbursement" ? l.rigHours ?? null : l.units, amount: money ? l.amount : null, ...(money ? {} : { days: l.payId === "Per Diem" ? 1 : undefined }) })) };
    const lines = mine.filter((e) => e.uid === r.id).sort((a, b) => a.date.localeCompare(b.date) || a.s.localeCompare(b.s))
      .map((e) => ({ id: e.id, date: e.date, jn: e.jn, area: e.area!, s: e.s, f: e.f, h: e.h, ...(info.get(e.id) ?? { job: "", notes: "", by: "", equip: "", review: "", reviewedBy: "" }) }));
    const zeros = wd.days.flatMap((d) => { const m = wd.marks.get(r.id + "|" + d); return m ? [{ date: d, reason: m.reason, by: m.by ?? "" }] : []; });
    return { ...r, lines, zeros };
  }) };
}
export const areasWithTime = (week: string) => { const tb = payTabber(); return [...new Set((db.prepare("SELECT DISTINCT te.user_id AS uid, j.job_number AS jn FROM time_entries te JOIN jobs j ON j.id = te.job_id WHERE te.date BETWEEN ? AND ?").all(week, addDays(week, 6)) as unknown as { uid: number; jn: string }[]).map((r) => tb.forId(r.uid, jobArea(r.jn), week, r.jn)))].sort(); };

/* The same week read again and again by Needs your attention (every Home load, and every approver in turn for phone notifications):
   reused for 20 seconds while no time, 0 or person changed, and forgotten on every save (index.ts), like Payroll (the check-up, 2026-11-17). */
const weekCache = new Map<string, { at: number; wd: ReturnType<typeof weekData> }>();
export const forgetWeeks = () => weekCache.clear();
const weekDataSoon = (week: string) => {
  const k = `${week}|${liveRev()}|${histRev()}`, hit = weekCache.get(k);
  if (hit && Date.now() - hit.at < 20e3) return hit.wd;
  if (weekCache.size > 20) weekCache.clear();
  const wd = weekData(week); weekCache.set(k, { at: Date.now(), wd }); return wd;
};
/** Last week's areas for this login (its own areas, or every area with time): which aren't approved yet and how many days are missing.
    For Home's "Needs your attention" (2026-11-11). */
export function approvalNeeds(w: Who) {
  const week = monday(addDays(today(), -7)), A = areasFor(w), wd = weekDataSoon(week);
  const list = forPage(A ? reachList(A, week, wd.plExpected) : [...new Set([...areasWithTime(week), ...wd.plExpected])], week).sort().map((a) => { const x = areaWeek(a, week, wd), ap = approvalOf(a, week, x.fp, wd); return { area: a, people: x.rows.length, hours: x.hours, missing: x.missing, approved: !!ap?.valid, changed: !!ap && !ap.valid }; })
    .filter((x) => x.people || x.hours);
  const open = list.filter((x) => !x.approved);
  const checks = open.reduce((a, x) => a + weekChecks(x.area, week, wd).length, 0);
  const names = custNames();
  return { week, open: open.map((x) => areaLabel(x.area, names)), changed: open.filter((x) => x.changed).length, missing: open.reduce((a, x) => a + x.missing, 0), checks };
}
approvalRouter.get("/", handle((req) => {
  const w = who(req), A = areasFor(w), week = monday(isIso(req.query.week) ? req.query.week : addDays(today(), -7));
  const approvedThen = (db.prepare("SELECT DISTINCT area FROM payroll_approvals WHERE week = ?").all(week) as unknown as { area: string }[]).map((x) => x.area);
  const wd = weekData(week), names = custNames();
  const list = forPage(A ? reachList(A, week, [...approvedThen, ...wd.plExpected]) : [...new Set([...areasWithTime(week), ...approvedThen, ...wd.plExpected])].sort(), week);
  const all = list.map((a) => { const x = areaWeek(a, week, wd), ap = approvalOf(a, week, x.fp); return { area: a, label: areaLabel(a, names), pipeline: a.startsWith(PL), people: x.rows.length, missing: x.missing, hours: x.hours, approved: ap ? (ap.valid ? "yes" : "changed") : "no", by: ap?.by ?? "" }; });
  // an area with nobody on it (e.g. only salaried people's time) isn't listed, unless that week was approved
  const summary = all.filter((x) => x.people || x.hours || x.approved !== "no");
  const qa = String(req.query.area ?? "").toUpperCase(), area = (qa && forPage([qa], week).length ? qa : "") || summary[0]?.area || ""; // (an area from another company the page was in opens this one's first)
  if (area && !inReach(A, area)) throw new HttpError(403, "That isn't one of your areas");
  const cur = area ? areaWeek(area, week, wd) : null, ap = cur ? approvalOf(area, week, cur.fp) : null;
  const friday = addDays(week, 4);
  return { week, area, label: area ? areaLabel(area, names) : "", pipeline: area.startsWith(PL), areas: summary, data: cur ? withLines(cur, wd, seesMoney(w)) : null, money: seesMoney(w), approval: ap, reasons: REASONS, canEdit: can(w, "approval", "edit"),
    checks: cur ? weekChecks(area, week, wd, cur) : [], // things to look at before approving (payrollCheck.ts)
    canApprove: !!cur && can(w, "approval", "edit") && cur.missing === 0 && today() >= friday, waitFriday: today() < friday };
}));

/** Approve (or take back) an area's week. Not while anyone is missing a weekday. */
approvalRouter.post("/approve", express.json(), handle((req) => {
  const w = who(req, true), A = areasFor(w), area = String(req.body?.area ?? "").toUpperCase(), week = monday(String(req.body?.week ?? ""));
  if (!area || !isIso(week)) throw new HttpError(400, "Pick the area and week");
  if (!inReach(A, area)) throw new HttpError(403, "That isn't one of your areas");
  if (req.body?.approve === false) { db.prepare("DELETE FROM payroll_approvals WHERE area = ? AND week = ?").run(area, week); return { ok: true }; }
  if (today() < addDays(week, 4)) throw new HttpError(400, "A week can be approved from its Friday on");
  const x = areaWeek(area, week);
  if (x.missing) throw new HttpError(400, `${x.missing} day${x.missing === 1 ? " is" : "s are"} still missing. Every weekday needs time or a 0.`);
  db.prepare("INSERT INTO payroll_approvals (area, week, approved_by, approved_by_id, approved_at, fingerprint) VALUES (?, ?, ?, ?, datetime('now'), ?) ON CONFLICT(area, week) DO UPDATE SET approved_by = excluded.approved_by, approved_by_id = excluded.approved_by_id, approved_at = excluded.approved_at, fingerprint = excluded.fingerprint")
    .run(area, week, w.name, w.id, x.fp);
  return { ok: true };
}));

/** Enter 0 for people on days they didn't work (with the reason); or take a 0 back off. Needs Time Entry or Payroll Approval change access. */
export const marksRouter = Router();
const markWho = (req: Request) => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "entry", "edit") && !can(w, "approval", "edit")) throw new HttpError(403, "Entering a 0 needs change access to Time Entry or Payroll Approval");
  return w;
};
marksRouter.post("/", express.json(), handle((req) => {
  const w = markWho(req), b = req.body ?? {};
  const dates = (Array.isArray(b.dates) ? b.dates : [b.date]).filter(isIso).slice(0, 31), ids = (Array.isArray(b.userIds) ? b.userIds : []).map(Number).filter(Number.isInteger).slice(0, 200);
  const reason = REASONS.includes(String(b.reason)) ? String(b.reason) : "Off";
  if (!dates.length || !ids.length) throw new HttpError(400, "Pick the people and the day");
  if (dates.some((d: string) => d > addDays(today(), 7))) throw new HttpError(400, "That day is too far ahead");
  checkEntryDays(w, dates); // foremen: this week, and last week until 9 AM Monday
  const ppl = db.prepare(`SELECT id, name, active, subsidiary_id AS sub FROM users WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) as unknown as { id: number; name: string; active: number; sub: number | null }[];
  const off = ppl.filter((p) => !p.active); if (off.length) throw new HttpError(400, `${off.map((p) => p.name).join(", ")} ${off.length === 1 ? "is" : "are"} dismissed`);
  if (!unlimited(w) && w.company != null && ppl.some((p) => p.sub !== w.company)) throw new HttpError(403, "You can only enter 0s for people in your company");
  const has = db.prepare("SELECT 1 AS x FROM time_entries WHERE user_id = ? AND date = ? AND hours > 0 LIMIT 1");
  const ins = db.prepare("INSERT INTO day_marks (user_id, date, reason, created_by) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, date) DO UPDATE SET reason = excluded.reason, created_by = excluded.created_by, created_at = datetime('now')");
  let n = 0; const skipped: string[] = [];
  db.exec("BEGIN");
  try {
    for (const p of ppl) for (const d of dates) { if (has.get(p.id, d)) { skipped.push(`${p.name} ${d}`); continue; } ins.run(p.id, d, reason, w.name); n++; }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, added: n, skipped };
}));
marksRouter.delete("/", express.json(), handle((req) => {
  const w = markWho(req), uid = Number(req.body?.userId), date = String(req.body?.date ?? "");
  if (!Number.isInteger(uid) || !isIso(date)) throw new HttpError(400, "Pick the person and day");
  checkEntryDays(w, [date]);
  // the same company check as adding a 0 (the check-up, 2026-11-17)
  const p = db.prepare("SELECT subsidiary_id AS sub FROM users WHERE id = ?").get(uid) as { sub: number | null } | undefined;
  if (!p) throw new HttpError(404, "That person isn't here");
  if (!unlimited(w) && w.company != null && p.sub !== w.company) throw new HttpError(403, "You can only take back 0s for people in your company");
  db.prepare("DELETE FROM day_marks WHERE user_id = ? AND date = ?").run(uid, date);
  return { ok: true };
}));
/** The 0s entered for a day (shown on Time Entry under the day's entries). */
marksRouter.get("/", handle((req) => {
  const w = markWho(req), date = String(req.query.date ?? ""); if (!isIso(date)) throw new HttpError(400, "Pick a day");
  return (db.prepare("SELECT m.user_id AS id, u.name, u.external_id AS ext, u.subsidiary_id AS sub, m.reason, m.created_by AS by FROM day_marks m JOIN users u ON u.id = m.user_id WHERE m.date = ? ORDER BY u.name").all(date) as unknown as { id: number; name: string; ext: string | null; sub: number | null; reason: string; by: string }[])
    .filter((m) => unlimited(w) || w.company == null || m.sub === w.company).map(({ sub, ...m }) => m);
}));

/* Pipeline by customer, once (the owner, 2026-11-18; payTab.ts): before the new buttons are used, every week from CUST_FROM on that someone
   already approved is checked. If the new buttons would take an approval off (an approved PIPELINE week, say), that week keeps the old buttons
   (meta pl_customer_keep_weeks), so nothing approved is lost or quietly un-approved. Logged in meta pl_customer_tabs and the server log. */
export function plTabsOnce() {
  if (db.prepare("SELECT 1 AS x FROM meta WHERE key = 'pl_customer_tabs'").get()) return;
  const rows = db.prepare("SELECT area, week, fingerprint AS fp FROM payroll_approvals WHERE week >= ? ORDER BY week, area").all(CUST_FROM) as unknown as { area: string; week: string; fp: string }[];
  const keep = new Set<string>(), checked: string[] = [];
  db.prepare("INSERT INTO meta (key, value) VALUES ('pl_customer_keep_weeks', '[]') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  for (const week of [...new Set(rows.map((r) => r.week))]) {
    const oldWd = weekData(week, payTabber({ old: true })), newWd = weekData(week);
    for (const r of rows.filter((x) => x.week === week)) {
      const was = areaWeek(r.area, week, oldWd).fp === r.fp, now = areaWeek(r.area, week, newWd).fp === r.fp;
      checked.push(`${r.area} ${week}: ${was ? "approved" : "changed since"}${was && !now ? " (week kept on the old buttons)" : ""}`);
      if (was && !now) keep.add(week);
    }
  }
  db.prepare("UPDATE meta SET value = ? WHERE key = 'pl_customer_keep_weeks'").run(JSON.stringify([...keep].sort()));
  db.prepare("INSERT INTO meta (key, value) VALUES ('pl_customer_tabs', ?)").run(JSON.stringify({ at: new Date().toISOString(), from: CUST_FROM, kept: [...keep].sort(), checked }));
  console.log(`Pipeline by customer on Payroll Approval from ${CUST_FROM}: ${checked.length} approval(s) checked; weeks kept on the old buttons: ${[...keep].join(", ") || "none"}`);
}
