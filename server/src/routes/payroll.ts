import { Router, Request } from "express";
import { markEdited, baseOf, reviewsPay, editList, decideEdit, pendingEditCount } from "../editReview";
import { entrySnap, logEntryChanges } from "../entryChanges";
import { areaPdf, AreaSection } from "../payrollPdf";
import * as XLSX from "xlsx";
import { db, jobArea } from "../db";
import { approvedKeys, monday, weekData } from "./approval";
import { payTabber } from "../payTab";
import { whoIs, can, unlimited, deniedMessage, splitAreas, allAreas, seesMoney } from "../access";
import { lineupAreas } from "./lineup";
import { HttpError, mondayOf, addDays, centralToday } from "../shared";
import { RULES } from "../rules";
/** An employee search that names one person by number: "4865", or a name with the number after it ("Juan Garcia #4865"). */
const exactNo = (q: string) => (q.match(/^\s*(\d+)\s*$/) || q.match(/#\s*([a-z0-9-]+)\s*$/i) || [])[1] ?? "";

/*
  Payroll report (logins with Payroll access), laid out like the payroll workbook: one line per employee, day and job with a Pay ID.
    Regular Hourly Pay        Units = hours
    Double Time               Units = hours
    Per Diem                  Amount (once per person per day, shown on one of the jobs worked that day)
    Welders Rig Reimbursement Amount: welders get a rate per hour (default $20) on every hour they work, shown per job

  Hours: every entry is split at 7:00 AM and 7:00 PM. On jobs named "CO - Grade 1" (also "CO Grade 1", "CO-Grade-1"...) the
  12-7 AM and 7 PM-12 AM time is Double Time; everything else is Regular. Breaks are optional, so hours follow the clock times:
  on Grade 1 jobs nothing is taken out, and elsewhere, where an entry's hours are less than its clock span (a break already
  taken out), the break comes out of the 7 AM-7 PM block first. This matched the payroll workbook on 873 of 881 lines.

  Per diem: the highest rule that matches a job worked that day (job area code such as ATM, or words in the job name). Welders
  get the welder amount every day they work, as its own line, on top of any town rule. The employee's standing daily amount,
  if one is set, and one-off amounts are added on top.

  The company filter is the EMPLOYEE's company (payroll is by employee), while each line shows the job where they worked.

  Paid holidays (the owner, 2026-12-02; the days are the rulebook's paidHoliday: Thanksgiving, Christmas Eve, Christmas, New Year's Day, from
  Thanksgiving 2026, not on a weekend): someone hourly (not salaried) with time anywhere in the holiday's week gets one "Holiday Pay" line of 8
  hours that day, whatever was typed: the day's typed hours, per diem, rig pay and a 0 aren't paid (one-off amounts added by hand still are).
  The typed time stays saved and the line says how much was typed. The 8 hours go on the overhead job (-00000) of the area they worked most
  that week (else the job they worked most), under the pay area they worked most that week (so that area's approval covers it), don't count
  toward the 40 for overtime, and go to the payroll company as earning code HOL.
*/
export const payrollRouter = Router();

/** Payroll settings and fixes (per diem rules, amounts, special areas, editing entries) need change access to Payroll and no data limit. */
function needAdmin(req: Request) {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "payroll", "edit")) throw new HttpError(403, deniedMessage("payroll", "edit"));
  if (!unlimited(w)) throw new HttpError(403, "Payroll changes need a login that sees every company");
  if (!seesMoney(w)) throw new HttpError(403, "Payroll shows money (pay, per diem and rig amounts). Only full access and roles with the Money tag see it.");
}
/** Per-employee and per-job totals for a set of pay lines (the pivot tables on the workbook). */
export function summarize(keep: Line[]) {
  const emp = new Map<string, { empNo: string; employee: string; company: string; reg: number; dbl: number; hol: number; pd: number; rig: number; jobs: Map<string, number>; areas: Map<string, number> }>();
  const job = new Map<string, { job: string; jobDesc: string; reg: number; dbl: number; hol: number; pd: number; rig: number; people: Set<string> }>();
  for (const l of keep) {
    const ek = l.empNo + "|" + l.employee; const e = emp.get(ek) ?? { empNo: l.empNo, employee: l.employee, company: l.company, reg: 0, dbl: 0, hol: 0, pd: 0, rig: 0, jobs: new Map(), areas: new Map() }; emp.set(ek, e);
    const jk = l.job || (l.zero ? "(didn't work)" : "(no job)"); const j = job.get(jk) ?? { job: l.job, jobDesc: l.zero ? "Days marked didn't work (0 hrs)" : l.jobDesc || "(one-off, no time that day)", reg: 0, dbl: 0, hol: 0, pd: 0, rig: 0, people: new Set<string>() }; job.set(jk, j);
    if (l.payId === "Regular Hourly Pay") { e.reg += l.units!; j.reg += l.units!; } else if (l.payId === "Double Time") { e.dbl += l.units!; j.dbl += l.units!; }
    else if (l.payId === HOLIDAY_PAY) { e.hol += l.units!; j.hol += l.units!; }
    else if (l.payId === "Per Diem") { e.pd += l.amount!; j.pd += l.amount!; } else { e.rig += l.amount!; j.rig += l.amount!; }
    if (l.units) { e.jobs.set(l.job, (e.jobs.get(l.job) ?? 0) + l.units); if (l.area) e.areas.set(l.area, (e.areas.get(l.area) ?? 0) + l.units); }
    j.people.add(ek);
  }
  const top = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]);
  const byEmployee = [...emp.values()].map((e) => {
    const jobsTop = top(e.jobs);
    return { empNo: e.empNo, employee: e.employee, company: e.company, regular: r2(e.reg), double: r2(e.dbl), holiday: r2(e.hol), total: r2(e.reg + e.dbl + e.hol), perDiem: r2(e.pd), rig: r2(e.rig), jobCount: e.jobs.size,
      jobsWorked: jobsTop.map(([jn, h]) => `${jn} (${r2(h)} hrs)`).join("; "), homeArea: top(e.areas)[0]?.[0] ?? "" };
  }).sort((a, b) => a.employee.localeCompare(b.employee));
  const byJob = [...job.values()].map((j) => ({ job: j.job, jobDesc: j.jobDesc, regular: r2(j.reg), double: r2(j.dbl), holiday: r2(j.hol), total: r2(j.reg + j.dbl + j.hol), perDiem: r2(j.pd), rig: r2(j.rig), people: j.people.size, hrsPerMan: j.people.size ? r2((j.reg + j.dbl + j.hol) / j.people.size) : 0 }))
    .sort((a, b) => a.jobDesc.localeCompare(b.jobDesc));
  return { byEmployee, byJob };
}

/** Who is asking, and what part of payroll they see: everything (no data limit), their company's crew (a login limited to a
 *  company and job codes sees the employees whose most-worked area, in the period, is one of their codes), or only themselves. */
/** money: false only for the hours-only answers (the approvals list, the hours export); everything else here has pay amounts (Money tag) */
function who(req: Request, money = true): { admin: boolean; company: number | null; codes: string[]; own: number | null } {
  const w = whoIs(req.user!.id);
  if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "payroll")) throw new HttpError(403, deniedMessage("payroll", "view"));
  if (money && !seesMoney(w)) throw new HttpError(403, "Payroll shows money (pay, per diem and rig amounts). Only full access and roles with the Money tag see it.");
  if (unlimited(w)) return { admin: true, company: null, codes: [], own: null };
  // a DRL login (Bore Superintendent): its job codes and assigned areas, so it never falls back to the whole company
  const codes = w.limit !== "company" ? [] : allAreas(w) ? [...new Set([...w.codes, ...w.areas].map((x) => x.toUpperCase()))] : w.codes;
  return { admin: false, company: w.company, codes, own: w.limit === "own" ? w.id : null };
}
const fail = (res: any, e: unknown) => {
  if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
  console.error(e); res.status(500).json({ error: "Server error" });
};

const t12 = (m: number) => (m >= 1440 ? "12:00 AM" : `${(Math.floor(m / 60) % 12) || 12}:${String(m % 60).padStart(2, "0")} ${m < 720 ? "AM" : "PM"}`);

/** Entries that look wrong, with the reason in plain words. s and f are "HH:MM" as stored. */
interface Flag { issues: string[]; suggest?: { s: number; f: number } }
function flagsFor(r: { id: number; s: string; f: string; h: number; jn: string }, sibs: { id: number; s: string; f: string; jn: string }[]): Flag {
  const issues: string[] = []; let suggest: Flag["suggest"];
  const sRaw = mins(r.s), f = mins(r.f), h = Number(r.h), s = sRaw >= 1440 ? 0 : sRaw;
  if (sRaw >= 1440) { issues.push(`Start time is stored as ${r.s}; it should be 12:00 AM`); if (f > 0) suggest = { s: 0, f }; }
  if (!(f > s)) {
    issues.push(`End time (${t12(f)}) is not after the start time (${t12(s)})`);
    if (Math.abs((s - f) / 60 - h) <= 1 && s > f) suggest = { s: f, f: s }; // looks swapped
  } else {
    const span = (f - s) / 60;
    if (h > span + 0.01) issues.push(`Hours (${r2(h)}) are more than the clock time (${r2(span)})`);
    else if (span - h > 2) issues.push(`Hours (${r2(h)}) are ${r2(span - h)} less than the clock time (${r2(span)})`);
  }
  if (!(h > 0 && h <= 24)) issues.push(`Hours are ${r2(h)}`);
  if (f > s) for (const o of sibs) {
    if (o.id === r.id) continue; const s2 = mins(o.s) >= 1440 ? 0 : mins(o.s), f2 = mins(o.f);
    if (f2 > s2 && s < f2 && s2 < f) { issues.push(`Overlaps another entry on ${o.jn} (${t12(s2)} to ${t12(f2)})`); break; }
  }
  return { issues, suggest };
}

const GRADE1 = /\bCO\b[\s-]*GRADE[\s-]*1\b/i;
const mins = (hm: string) => { const [h, m] = hm.split(":").map(Number); return h * 60 + m; };
const blockOf = (s: number) => (s >= 1140 ? 2 : s >= 420 ? 1 : 3);
const r2 = (n: number) => Math.round(n * 100) / 100;
const escRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface Seg { block: number; min: number }
function splitEntry(s: number, f: number, paidMin: number): Seg[] {
  const pts = [s, ...[420, 1140].filter((c) => c > s && c < f), f];
  const segs: Seg[] = pts.slice(0, -1).map((a, i) => ({ block: blockOf(a), min: pts[i + 1] - a }));
  let unpaid = Math.max(0, f - s - paidMin);
  if (unpaid > 0) {
    const order = [...segs].sort((a, b) => (a.block === 1 ? -1 : b.block === 1 ? 1 : b.min - a.min));
    for (const sg of order) { const take = Math.min(unpaid, sg.min); sg.min -= take; unpaid -= take; if (unpaid <= 0) break; }
  }
  return segs;
}

export interface Line { holTab?: string; date: string; empNo: string; employee: string; company: string; job: string; jobDesc: string; area: string; tab?: string; payId: string; units: number | null; amount: number | null; rigHours?: number; sections?: string[]; why?: string; always?: boolean; zero?: boolean }

type RowT = { id: number; date: string; s: string; f: string; h: number; rank: string | null; er: string | null; uid: number; name: string; ext: string | null; urank: string | null; comp: string; jn: string; jd: string };
const ROWS_SQL = `SELECT te.id AS id, te.date, te.start_time AS s, te.end_time AS f, te.hours AS h, te.rank AS rank, te.edit_review AS er, u.id AS uid, u.name AS name, u.external_id AS ext, u.rank AS urank,
            COALESCE(sb.name, '') AS comp, j.job_number AS jn, j.description AS jd
     FROM time_entries te JOIN users u ON u.id = te.user_id JOIN jobs j ON j.id = te.job_id
     LEFT JOIN subsidiaries sb ON sb.id = u.subsidiary_id
     WHERE te.date BETWEEN ? AND ? AND (? IS NULL OR u.subsidiary_id = ?)
     ORDER BY te.date, u.name, te.start_time`;

/*
  Weekly overtime, for job costing. Each person's week (Monday to Sunday) is taken in the order worked: the first 40 hours are regular and every
  hour past 40 is time-and-a-half (there is no double time for long weeks). Grade 1 night hours are already double time, and still count toward the 40.
  dt (double time past 50) is kept in the data but is always 0.
  The overtime is charged to the job each hour was worked on.
  Only hours that pass the report's filters are shown, but the whole week is used to decide which hours are overtime.
*/
const MONDAY = mondayOf;
const ADD_DAYS = addDays;
function overtimeCalc(all: RowT[], keepKeys: Set<string>) {
  interface Sg { date: string; k: number; empNo: string; employee: string; job: string; jobDesc: string; area: string; min: number; g1: boolean; reg: number; ot: number; dt: number; g: number }
  const weeks = new Map<string, Sg[]>();
  for (const r of all) {
    const s0 = mins(r.s) >= 1440 ? 0 : mins(r.s), f0 = mins(r.f); if (!(f0 > s0)) continue;
    const g1 = GRADE1.test(r.jd || "");
    const segs = splitEntry(s0, f0, g1 ? f0 - s0 : Math.round(Number(r.h) * 60));
    const wk = r.uid + "|" + MONDAY(r.date);
    segs.forEach((sg, i) => {
      if (sg.min <= 0) return;
      (weeks.get(wk) ?? weeks.set(wk, []).get(wk)!).push({ date: r.date, k: s0 * 10 + i, empNo: r.ext || String(r.uid), employee: r.name, job: r.jn, jobDesc: `${r.jn} ${(r.jd || "").replace(r.jn, "").trim()}`.trim(), area: jobArea(r.jn),
        min: sg.min, g1: g1 && sg.block !== 1, reg: 0, ot: 0, dt: 0, g: 0 });
    });
  }
  const jobs = new Map<string, { job: string; jobDesc: string; area: string; reg: number; ot: number; dt: number; g1: number; people: Set<string> }>();
  const cells = new Map<string, { empNo: string; employee: string; job: string; date: string; ot: number; dt: number }>(); // overtime hours by person, job and day
  const emps = new Map<string, { empNo: string; employee: string; reg: number; ot: number; dt: number; g1: number; weeks: Set<string> }>();
  for (const [wk, list] of weeks) {
    list.sort((a, b) => a.date.localeCompare(b.date) || a.k - b.k);
    let cum = 0;
    for (const sg of list) {
      const part = (lo: number, hi: number) => Math.max(0, Math.min(cum + sg.min, hi) - Math.max(cum, lo));
      if (sg.g1) sg.g = sg.min; else { sg.reg = part(0, 2400); sg.ot = part(2400, Infinity); sg.dt = 0; } // past 40: 1.5x, however long the week
      cum += sg.min;
    }
    for (const sg of list) {
      if (!keepKeys.has(`${sg.empNo}|${sg.date}|${sg.job}`)) continue;
      const j = jobs.get(sg.job) ?? { job: sg.job, jobDesc: sg.jobDesc, area: sg.area, reg: 0, ot: 0, dt: 0, g1: 0, people: new Set<string>() }; jobs.set(sg.job, j);
      if (sg.ot + sg.dt > 0) { const ck = `${sg.empNo}|${sg.employee}|${sg.job}|${sg.date}`, c = cells.get(ck) ?? { empNo: sg.empNo, employee: sg.employee, job: sg.job, date: sg.date, ot: 0, dt: 0 }; cells.set(ck, c); c.ot += sg.ot / 60; c.dt += sg.dt / 60; }
      j.reg += sg.reg / 60; j.ot += sg.ot / 60; j.dt += sg.dt / 60; j.g1 += sg.g / 60; j.people.add(sg.empNo + "|" + sg.employee);
      const ek = sg.empNo + "|" + sg.employee, e = emps.get(ek) ?? { empNo: sg.empNo, employee: sg.employee, reg: 0, ot: 0, dt: 0, g1: 0, weeks: new Set<string>() }; emps.set(ek, e);
      e.reg += sg.reg / 60; e.ot += sg.ot / 60; e.dt += sg.dt / 60; e.g1 += sg.g / 60; if (sg.ot + sg.dt > 0) e.weeks.add(wk.split("|")[1]);
    }
  }
  const fin = <T extends { reg: number; ot: number; dt: number; g1: number }>(o: T) => {
    const total = o.reg + o.ot + o.dt + o.g1, over = o.ot + o.dt, weighted = o.reg + 1.5 * o.ot + 2 * (o.dt + o.g1);
    return { regular: r2(o.reg), ot15: r2(o.ot), dt50: r2(o.dt), g1: r2(o.g1), total: r2(total), over40: r2(over), pctOver: total ? r2(over / total * 100) : 0, weighted: r2(weighted), premium: r2(weighted - total) };
  };
  const byJob = [...jobs.values()].map((j) => ({ job: j.job, jobDesc: j.jobDesc, area: j.area, people: j.people.size, ...fin(j) })).sort((a, b) => b.premium - a.premium || a.job.localeCompare(b.job));
  const byEmployee = [...emps.values()].map((e) => ({ empNo: e.empNo, employee: e.employee, weeksOver: e.weeks.size, ...fin(e) })).sort((a, b) => b.premium - a.premium || a.employee.localeCompare(b.employee));
  const areas = new Map<string, { area: string; jobs: number; reg: number; ot: number; dt: number; g1: number }>();
  for (const j of jobs.values()) { const a = areas.get(j.area) ?? { area: j.area || "(none)", jobs: 0, reg: 0, ot: 0, dt: 0, g1: 0 }; areas.set(j.area, a); a.jobs++; a.reg += j.reg; a.ot += j.ot; a.dt += j.dt; a.g1 += j.g1; }
  const byArea = [...areas.values()].map((a) => ({ area: a.area, jobs: a.jobs, ...fin(a) })).sort((a, b) => b.premium - a.premium);
  const sum = { reg: 0, ot: 0, dt: 0, g1: 0 }; for (const j of jobs.values()) { sum.reg += j.reg; sum.ot += j.ot; sum.dt += j.dt; sum.g1 += j.g1; }
  return { byJob, byEmployee, byArea, totals: fin(sum), cells: [...cells.values()].map((c) => [c.empNo, c.employee, c.job, c.date, r2(c.ot), r2(c.dt)] as [string, string, string, string, number, number]) };
}

export const HOLIDAY_PAY = "Holiday Pay", HOLIDAY_CODE = "HOL";
type Hol = { uid: number; date: string; name: string; emp: string; no: string; comp: string; jn: string; jd: string; tab: string; typed: number };
/** Who gets a paid holiday between from and to (each holiday's whole week is read), as "uid|date" -> the holiday line's facts. cid: the employees' company. */
function holidaysIn(from: string, to: string, cid: number | null): Map<string, Hol> {
  const out = new Map<string, Hol>();
  let tb: ReturnType<typeof payTabber> | null = null;
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const name = RULES.paidHoliday(d); if (!name) continue;
    tb ??= payTabber();
    const wk = mondayOf(d);
    const rs = db.prepare(
      `SELECT te.user_id AS uid, te.date, te.hours AS h, j.job_number AS jn, u.name, u.external_id AS ext, u.dismissed_at AS dis, COALESCE(sb.name, '') AS comp
       FROM time_entries te JOIN users u ON u.id = te.user_id JOIN jobs j ON j.id = te.job_id LEFT JOIN subsidiaries sb ON sb.id = u.subsidiary_id
       WHERE te.date BETWEEN ? AND ? AND COALESCE(u.salaried, 0) = 0 AND u.merged_into IS NULL AND (? IS NULL OR u.subsidiary_id = ?)`
    ).all(wk, addDays(wk, 6), cid, cid) as unknown as { uid: number; date: string; h: number; jn: string; name: string; ext: string | null; dis: string | null; comp: string }[];
    const per = new Map<number, { r: (typeof rs)[number]; area: Map<string, number>; tab: Map<string, number>; job: Map<string, number>; typed: number }>();
    for (const r of rs) {
      if (!(Number(r.h) > 0)) continue;
      if (r.dis && String(r.dis).slice(0, 10) <= d) continue; // let go on or before the holiday
      const p = per.get(r.uid) ?? per.set(r.uid, { r, area: new Map(), tab: new Map(), job: new Map(), typed: 0 }).get(r.uid)!;
      const a = jobArea(r.jn), t = tb.forId(r.uid, a, r.date, r.jn), h = Number(r.h);
      p.area.set(a, (p.area.get(a) ?? 0) + h); p.tab.set(t, (p.tab.get(t) ?? 0) + h); p.job.set(r.jn, (p.job.get(r.jn) ?? 0) + h);
      if (r.date === d) p.typed += h;
    }
    const top = (m: Map<string, number>) => [...m].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0]?.[0] ?? "";
    const job = (jn: string) => db.prepare("SELECT job_number AS jn, description AS jd FROM jobs WHERE upper(job_number) = upper(?)").get(jn) as { jn: string; jd: string | null } | undefined;
    for (const [uid, p] of per) {
      const area = top(p.area), most = top(p.job), pre = most.split("-")[0];
      // the area's overhead account (01-D04-00000), the same company number first; else the job they worked most
      const ovh = (area ? job(`${pre}-${area}-00000`) ?? db.prepare("SELECT job_number AS jn, description AS jd FROM jobs WHERE upper(job_number) LIKE upper(?) ORDER BY job_number LIMIT 1").get(`%-${area}-00000`) as { jn: string; jd: string | null } | undefined : undefined) ?? job(most);
      out.set(uid + "|" + d, { uid, date: d, name, emp: p.r.name, no: p.r.ext || String(uid), comp: p.r.comp, jn: ovh?.jn ?? most, jd: ovh?.jd ?? "", tab: top(p.tab), typed: r2(p.typed) });
    }
  }
  return out;
}
function build(req: Request, money = true) { return buildWith(who(req, money), req.query as Record<string, unknown>); }
/** The pay lines and overtime for everyone (no filters) in a period: what Payroll Approval shows beside each person's hours. */
export function payFor(from: string, to: string) {
  const b = buildWith({ admin: true, company: null, codes: [], own: null }, { from, to });
  return { lines: b.lines, overtime: b.overtime.cells };
}
/* The Payroll page asks for the pay lines and the approvals at the same moment, Payroll Approval asks for every person's pay, and each
   tile drawer and export asks again: each of those used to work the whole payroll out from scratch. A build is now reused for 20 seconds
   for the same login and filters, and thrown away the moment anything changes anywhere (index.ts calls forgetPayroll on every request
   that isn't a read). Builds are only read, never changed, by everything that uses them. (Efficiency audit, 2026-11-10.) */
const BUILT = new Map<string, { at: number; v: ReturnType<typeof buildFresh> }>();
const BUILD_KEYS = ["from", "to", "company", "area", "jarea", "job", "employee"]; // every q.* that buildFresh reads
export const forgetPayroll = () => BUILT.clear();
function buildWith(w: ReturnType<typeof who>, q: Record<string, unknown>) {
  const key = JSON.stringify([w, BUILD_KEYS.map((k) => String(q[k] ?? ""))]); // only what changes a build (a tile's kind or an export's format doesn't)
  const hit = BUILT.get(key); if (hit && Date.now() - hit.at < 20000) return hit.v;
  const v = buildFresh(w, q); if (BUILT.size >= 40) BUILT.clear(); BUILT.set(key, { at: Date.now(), v }); return v;
}
function buildFresh(w: ReturnType<typeof who>, q: Record<string, unknown>) {
  const from = String(q.from ?? ""), to = String(q.to ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) throw new HttpError(400, "Choose a from date and a to date");
  let cid: number | null = null;
  if (typeof q.company === "string" && q.company) {
    const c = db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(q.company) as { id: number } | undefined;
    if (!c) throw new HttpError(400, "Unknown company"); cid = c.id;
  }
  if (!w.admin) cid = w.company; // superintendents are always held to their own company
  const areaQ = String(q.area ?? "").trim().toUpperCase();
  const areaSet: Set<string> | null = !w.admin ? (w.codes.length ? new Set(w.codes) : null) : areaQ ? new Set(areaQ.split(",").map((x) => x.trim()).filter(Boolean)) : null;
  const jaQ = String(q.jarea ?? "").trim().toUpperCase(), jaSet: Set<string> | null = jaQ ? new Set(jaQ.split(",").map((x) => x.trim()).filter(Boolean)) : null; // the code in the JOB number (D01 in 01-D01-00019)
  const jobQ = String(q.job ?? "").trim().toLowerCase(), empQ = String(q.employee ?? "").trim().toLowerCase(), empNoQ = exactNo(empQ);

  const rows = (db.prepare(ROWS_SQL).all(from, to, cid, cid) as unknown as RowT[]).filter((r) => w.own == null || r.uid === w.own); // a login limited to its own time sees only its own pay
  // paid holidays (rulebook paidHoliday): who gets one, over the whole weeks so overtime can leave the day out too
  const hol = new Map([...holidaysIn(MONDAY(from), ADD_DAYS(MONDAY(to), 6), cid)].filter(([, h]) => w.own == null || h.uid === w.own));
  const isHol = (uid: number, date: string) => hol.has(uid + "|" + date);

  // ---- entries that look wrong (shown to the admin, who can fix them) ----
  const sibsBy = new Map<string, { id: number; s: string; f: string; jn: string }[]>();
  for (const r of rows) { const k = r.uid + "|" + r.date; (sibsBy.get(k) ?? sibsBy.set(k, []).get(k)!).push({ id: r.id, s: r.s, f: r.f, jn: r.jn }); }
  const flagged: { id: number; date: string; empNo: string; employee: string; job: string; jobDesc: string; start: string; end: string; hours: number; issues: string[]; suggest?: { s: number; f: number } }[] = [];
  for (const r of rows) {
    const fl = flagsFor({ id: r.id, s: r.s, f: r.f, h: r.h, jn: r.jn }, sibsBy.get(r.uid + "|" + r.date) ?? []);
    if (fl.issues.length) flagged.push({ id: r.id, date: r.date, empNo: r.ext || String(r.uid), employee: r.name, job: r.jn, jobDesc: `${r.jn} ${(r.jd || "").replace(r.jn, "").trim()}`.trim(), start: r.s, end: r.f, hours: r.h, issues: fl.issues, suggest: fl.suggest });
  }

  // ---- hours ----
  const hours = new Map<string, Line & { reg: number; dbl: number }>();
  let entries = 0, split = 0, skipped = 0; const g1Jobs = new Set<string>();
  for (const r of rows) {
    const s = mins(r.s) >= 1440 ? 0 : mins(r.s), f = mins(r.f); // a start stored as 24:00 means midnight
    if (!(f > s)) { skipped++; continue; }
    entries++;
    if (isHol(r.uid, r.date)) continue; // a paid holiday: 8 holiday hours instead (below)
    const isG1 = GRADE1.test(r.jd || ""); if (isG1) g1Jobs.add(r.jn);
    const segs = splitEntry(s, f, isG1 ? f - s : Math.round(Number(r.h) * 60)); if (segs.length > 1) split++;
    const k = `${r.uid}|${r.date}|${r.jn}`;
    const l = hours.get(k) ?? { date: r.date, empNo: r.ext || String(r.uid), employee: r.name, company: r.comp, job: r.jn, jobDesc: `${r.jn} ${(r.jd || "").replace(r.jn, "").trim()}`.trim(), area: jobArea(r.jn), payId: "", units: null, amount: null, reg: 0, dbl: 0 };
    for (const sg of segs) { if (isG1 && sg.block !== 1) l.dbl += sg.min / 60; else l.reg += sg.min / 60; }
    if (r.er === "pending") (l as { edited?: number }).edited = ((l as { edited?: number }).edited ?? 0) + 1; // an edit waiting for payroll: the Edited tag
    hours.set(k, l);
  }
  const lines: Line[] = [];
  for (const l of hours.values()) {
    if (l.reg > 0.004) lines.push({ ...l, payId: "Regular Hourly Pay", units: r2(l.reg), amount: null });
    if (l.dbl > 0.004) lines.push({ ...l, payId: "Double Time", units: r2(l.dbl), amount: null });
  }
  for (const h of hol.values()) if (h.date >= from && h.date <= to)
    lines.push({ date: h.date, empNo: h.no, employee: h.emp, company: h.comp, job: h.jn, jobDesc: `${h.jn} ${(h.jd || "").replace(h.jn, "").trim()}`.trim(), area: jobArea(h.jn), holTab: h.tab, payId: HOLIDAY_PAY,
      units: RULES.HOLIDAY_HOURS, amount: null, why: `Paid holiday: ${h.name}. ${RULES.HOLIDAY_HOURS} hours whatever was entered${h.typed ? ` (${h.typed} hrs typed that day, not paid)` : ""}` });

  // ---- per diem ----
  const rules = (db.prepare("SELECT kind, pattern, amount FROM per_diem_rules ORDER BY id").all() as unknown as { kind: "area" | "text"; pattern: string; amount: number }[])
    .map((r) => ({ ...r, re: r.kind === "text" ? new RegExp("\\b" + escRe(r.pattern) + "\\b", "i") : null }));
  const wm = db.prepare("SELECT value FROM meta WHERE key = 'per_diem_welder'").get() as { value: string } | undefined;
  const welder = wm ? (JSON.parse(wm.value) as { amount: number; ranks: string[] }) : { amount: 0, ranks: [] as string[] };
  const welderRanks = new Set(welder.ranks.map((x) => x.toUpperCase()));
  const standingRows = db.prepare(
    `SELECT st.user_id AS uid, st.amount, st.always, st.job_number AS jn, u.name, u.external_id AS ext, u.active, u.dismissed_at AS dis, COALESCE(s.name, '') AS comp, COALESCE(j.description, '') AS jd
     FROM per_diem_standing st JOIN users u ON u.id = st.user_id LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id LEFT JOIN jobs j ON j.job_number = st.job_number
     WHERE (? IS NULL OR u.subsidiary_id = ?)`
  ).all(cid, cid) as unknown as { uid: number; amount: number; always: number; jn: string | null; name: string; ext: string | null; active: number; dis: string | null; comp: string; jd: string }[];
  const standing = new Map(standingRows.map((x) => [x.uid, x]));
  const days = new Map<string, { uid: number; emp: string; no: string; comp: string; date: string; jobs: { jn: string; jd: string }[]; welder: boolean }>();
  for (const r of rows) {
    if (!(mins(r.f) > (mins(r.s) >= 1440 ? 0 : mins(r.s)))) continue;
    if (isHol(r.uid, r.date)) continue; // no per diem or rig on a paid holiday
    const k = r.uid + "|" + r.date;
    const g = days.get(k) ?? { uid: r.uid, emp: r.name, no: r.ext || String(r.uid), comp: r.comp, date: r.date, jobs: [], welder: false };
    g.jobs.push({ jn: r.jn, jd: r.jd });
    if (welderRanks.has(String(r.rank || r.urank || "").trim().toUpperCase())) g.welder = true;
    days.set(k, g);
  }
  // Welders Rig Reimbursement: rate per hour (regular + double) on each job a welder worked that day
  const rigRateRow = db.prepare("SELECT value FROM meta WHERE key = 'rig_rate'").get() as { value: string } | undefined;
  const rigRate = rigRateRow ? Number(rigRateRow.value) : 20;
  if (rigRate > 0) {
    for (const [k, l] of hours) {
      const uid = k.split("|")[0];
      if (!days.get(uid + "|" + l.date)?.welder) continue;
      const amount = r2((l.reg + l.dbl) * rigRate);
      if (amount > 0) lines.push({ ...l, payId: "Welders Rig Reimbursement", units: null, amount, rigHours: r2(l.reg + l.dbl), why: `${r2(l.reg + l.dbl)} hrs × $${rigRate} an hour` });
    }
  }
  const firstJob = new Map<string, { jn: string; jd: string }>();
  const pdLine = (g: { emp: string; no: string; comp: string; date: string }, job: { jn: string; jd: string } | null, payId: string, amount: number, why: string) =>
    lines.push({ date: g.date, empNo: g.no, employee: g.emp, company: g.comp, job: job?.jn ?? "", jobDesc: job ? `${job.jn} ${(job.jd || "").replace(job.jn, "").trim()}`.trim() : "", area: job ? jobArea(job.jn) : "", payId, units: null, amount, why });
  for (const g of days.values()) {
    firstJob.set(g.uid + "|" + g.date, g.jobs[0]);
    let best = 0, bj = g.jobs[0], why = "";
    for (const j of g.jobs) for (const r of rules) {
      const hit = r.kind === "area" ? jobArea(j.jn) === r.pattern.toUpperCase() : r.re!.test(j.jd || "");
      if (hit && r.amount > best) { best = r.amount; bj = j; why = r.kind === "area" ? `Area ${r.pattern.toUpperCase()} rule` : `Job name has "${r.pattern}"`; }
    }
    if (best > 0) pdLine(g, bj, "Per Diem", best, why);
    if (g.welder && welder.amount > 0) pdLine(g, g.jobs[0], "Per Diem", welder.amount, best > 0 ? "Welder per diem, on top of the town rule" : "Welder per diem"); // every day a welder works
    const st = standing.get(g.uid); if (st && st.amount > 0) pdLine(g, g.jobs[0], "Per Diem", st.amount, "Standing amount, on top"); // standing amount, on top
  }
  // standing amounts paid every weekday even when no time was entered
  for (const st of standingRows) {
    if (!st.always || !(st.amount > 0)) continue;
    for (let d = new Date(from + "T00:00:00Z"); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) {
      const date = d.toISOString().slice(0, 10), dow = d.getUTCDay();
      if (dow === 0 || dow === 6 || days.has(st.uid + "|" + date) || isHol(st.uid, date)) continue;
      if (!st.active && (!st.dis || date >= st.dis)) continue; // dismissed: no standing per diem from that day on
      pdLine({ emp: st.name, no: st.ext || String(st.uid), comp: st.comp, date }, st.jn ? { jn: st.jn, jd: st.jd } : null, "Per Diem", st.amount, "Standing amount, weekday with no time");
      lines[lines.length - 1].always = true;
    }
  }
  const extras = db.prepare(
    `SELECT x.date, x.amount, x.pay_type AS pay, x.note, x.created_by AS by, u.id AS uid, u.name, u.external_id AS ext, COALESCE(s.name, '') AS comp FROM per_diem_extra x JOIN users u ON u.id = x.user_id
     LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id WHERE x.date BETWEEN ? AND ? AND (? IS NULL OR u.subsidiary_id = ?)`
  ).all(from, to, cid, cid) as unknown as { date: string; amount: number; pay: string; note: string; by: string; uid: number; name: string; ext: string | null; comp: string }[];
  for (const h of hol.values()) firstJob.set(h.uid + "|" + h.date, { jn: h.jn, jd: h.jd }); // a one-off amount on a holiday goes with the holiday line
  for (const x of extras) pdLine({ emp: x.name, no: x.ext || String(x.uid), comp: x.comp, date: x.date }, firstJob.get(x.uid + "|" + x.date) ?? null, x.pay === "Welders Rig Reimbursement" ? "Welders Rig Reimbursement" : "Per Diem", x.amount,
    `Added by hand${x.by ? " by " + x.by : ""}${x.note ? ": " + x.note : ""}`);
  // ---- 0s: days someone was marked as not working (Payroll Approval or Time Entry), as a 0-hour line with the reason. It goes in the
  // area they're expected in on Payroll Approval (their assigned area, or where they mostly worked the 4 weeks before), so it shows
  // with that area here and in the exports, and goes out with that area's approved week. A day that has time after all keeps only its time.
  const zeros = db.prepare(
    `SELECT m.user_id AS uid, m.date, m.reason, m.created_by AS by, u.name, u.external_id AS ext, u.areas, COALESCE(s.name, '') AS comp FROM day_marks m JOIN users u ON u.id = m.user_id
     LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id WHERE m.date BETWEEN ? AND ? AND (? IS NULL OR u.subsidiary_id = ?)`
  ).all(from, to, cid, cid) as unknown as { uid: number; date: string; reason: string; by: string | null; name: string; ext: string | null; areas: string | null; comp: string }[];
  const homesOf = new Map<string, Map<number, string>>(); // a week's home areas, worked out only when someone with no assigned area has a 0
  for (const z of zeros) {
    if ((w.own != null && z.uid !== w.own) || days.has(z.uid + "|" + z.date) || isHol(z.uid, z.date)) continue;
    const wk = monday(z.date), area = splitAreas(z.areas)[0] ?? (homesOf.get(wk) ?? homesOf.set(wk, weekData(wk).homes).get(wk)!).get(z.uid) ?? "";
    lines.push({ date: z.date, empNo: z.ext || String(z.uid), employee: z.name, company: z.comp, job: "", jobDesc: `Didn't work (0 hrs): ${z.reason}`, area, payId: "Regular Hourly Pay", units: 0, amount: null,
      why: `0 entered${z.by ? " by " + z.by : ""}: ${z.reason}`, zero: true });
  }

  // ---- each employee's home area (where they worked most this period), for the area filter and the area tabs ----
  const empArea = new Map<string, Map<string, number>>();
  for (const l of lines) { if (!l.units || !l.area) continue; const k = l.empNo + "|" + l.employee; const m = empArea.get(k) ?? empArea.set(k, new Map()).get(k)!; m.set(l.area, (m.get(l.area) ?? 0) + l.units); }
  const homeOf = new Map<string, string>(); for (const [k, m] of empArea) homeOf.set(k, [...m].sort((a, b) => b[1] - a[1])[0][0]);
  // someone with no hours here (a standing per diem on weekdays with no time, a 0, a hand-added amount) has no area to be placed in by hours:
  // their assigned area (Employees), or else the area of the job the line is on. Without this, picking any Area left them out of every
  // export (Diego Cerritos Arroyo's standing per diem, 2026-11-04).
  const assigned = new Map<string, string>();
  for (const u of db.prepare("SELECT id, name, external_id AS ext, areas FROM users WHERE areas IS NOT NULL AND areas <> ''").all() as unknown as { id: number; name: string; ext: string | null; areas: string }[]) {
    const a = splitAreas(u.areas)[0]; if (a) assigned.set((u.ext || String(u.id)) + "|" + u.name, a);
  }
  // ---- special areas (Drilling, Welders): their time shows in the area of each job AND under their own area ----
  const groupDefs = db.prepare("SELECT code, name, rank FROM pay_groups ORDER BY code").all() as unknown as { code: string; name: string; rank: string | null }[];
  const groupsOfKey = new Map<string, Set<string>>();
  const addGroup = (key: string, code: string) => (groupsOfKey.get(key) ?? groupsOfKey.set(key, new Set()).get(key)!).add(code);
  for (const m of db.prepare("SELECT m.code, u.id AS uid, u.name, u.external_id AS ext FROM pay_group_members m JOIN users u ON u.id = m.user_id").all() as unknown as { code: string; uid: number; name: string; ext: string | null }[])
    addGroup((m.ext || String(m.uid)) + "|" + m.name, m.code);
  for (const g of groupDefs) {
    if (!g.rank) continue; const rk = g.rank.trim().toUpperCase();
    for (const r of rows) if (String(r.rank || r.urank || "").trim().toUpperCase() === rk) addGroup((r.ext || String(r.uid)) + "|" + r.name, g.code);
    for (const u of db.prepare("SELECT id, name, external_id AS ext FROM users WHERE upper(rank) = ?").all(rk) as unknown as { id: number; name: string; ext: string | null }[]) addGroup((u.ext || String(u.id)) + "|" + u.name, g.code);
  }
  // A special area holds only its own members: a job whose area code matches (like 01-DRL-...) does not pull anyone else into it.
  const special = new Set(groupDefs.map((g) => g.code));
  for (const l of lines) {
    const key = l.empNo + "|" + l.employee, g = groupsOfKey.get(key);
    const ok = (c: string) => !!c && (!special.has(c) || !!g?.has(c));
    if (!g) { const h = l.zero ? l.area : homeOf.get(key) ?? assigned.get(key) ?? String(l.area || "").toUpperCase(); l.sections = [ok(h) ? h : ""]; continue; } // a 0 stays in the area it was entered for
    const set = new Set(g); if (ok(l.area)) set.add(l.area); l.sections = [...set];
  }
  // the pay area each line goes under: the job's area, except ATM is Poly Distribution's people only and their other-company hours (payTab.ts)
  const tb = payTabber(); for (const l of lines) l.tab = l.holTab || tb.forKey(l.empNo + "|" + l.employee, l.area, l.date, l.job); // the job: its customer, for Pipeline; a holiday: where they worked most that week
  const nameOfCode = new Map(groupDefs.map((g) => [g.code, g.name]));
  const areaPeople = new Map<string, Set<string>>();
  for (const l of lines) for (const c of l.sections!) { if (!c) continue; (areaPeople.get(c) ?? areaPeople.set(c, new Set()).get(c)!).add(l.empNo + "|" + l.employee); }
  const areas = [...areaPeople].sort((x, y) => x[0].localeCompare(y[0])).map(([area, p]) => ({ area, employees: p.size, name: nameOfCode.get(area) ?? "" }));
  const scoped = areaSet ? lines.filter((l) => l.sections!.some((c) => areaSet.has(c))) : lines;

  // ---- filters (job and employee) ----
  // The Area filter: a code in a job number (D01) shows pay lines on those jobs; a special area (Welders, Drilling) shows its members on every job.
  const jobAreaCount = new Map<string, Set<string>>();
  for (const l of scoped) { const t = l.tab ?? l.area; if (t && l.job && !special.has(t.toUpperCase())) (jobAreaCount.get(t) ?? jobAreaCount.set(t, new Set()).get(t)!).add(l.job); }
  const jobAreas = [...jobAreaCount].sort((a, b) => a[0].localeCompare(b[0])).map(([area, js]) => ({ area, jobs: js.size }));
  const jobAreaGroups = groupDefs.map((g) => ({ area: g.code, name: g.name, people: new Set(scoped.filter((l) => groupsOfKey.get(l.empNo + "|" + l.employee)?.has(g.code)).map((l) => l.empNo + "|" + l.employee)).size })).filter((g) => g.people);
  const jaGroups = jaSet ? [...jaSet].filter((c) => special.has(c)) : [], jaJobs = jaSet ? new Set([...jaSet].filter((c) => !special.has(c))) : null;
  const jaPass = (l: Line) => !jaSet || jaJobs!.has(String(l.tab ?? l.area).toUpperCase()) || jaGroups.some((c) => !!groupsOfKey.get(l.empNo + "|" + l.employee)?.has(c));
  const ownNo = w.own == null ? null : (() => { const u = db.prepare("SELECT external_id AS ext FROM users WHERE id = ?").get(w.own) as { ext: string | null } | undefined; return u?.ext || String(w.own); })();
  const keep = scoped.filter((l) => (ownNo == null || l.empNo === ownNo) && jaPass(l) && (!jobQ || l.jobDesc.toLowerCase().includes(jobQ)) && (!empQ || (empNoQ ? String(l.empNo).toLowerCase() === empNoQ : l.employee.toLowerCase().includes(empQ) || String(l.empNo).toLowerCase().includes(empQ))));
  keep.sort((a, b) => (a.job || "￿").localeCompare(b.job || "￿") || a.date.localeCompare(b.date) || a.employee.localeCompare(b.employee) || a.payId.localeCompare(b.payId));

  const { byEmployee, byJob } = summarize(keep);
  const near = db.prepare("SELECT DISTINCT j.job_number AS jn, j.description AS jd FROM time_entries te JOIN jobs j ON j.id = te.job_id WHERE te.date BETWEEN ? AND ? AND j.description LIKE '%grade%1%'").all(from, to) as unknown as { jn: string; jd: string }[];
  const review = near.filter((n) => !GRADE1.test(n.jd || "")).map((n) => ({ job: n.jn, name: n.jd }));
  const keepKeys = new Set(keep.filter((l) => l.units).map((l) => `${l.empNo}|${l.date}|${l.job}`));
  const wkFrom = MONDAY(from), wkTo = ADD_DAYS(MONDAY(to), 6);
  const otRows = (wkFrom === from && wkTo === to ? rows : (db.prepare(ROWS_SQL).all(wkFrom, wkTo, cid, cid) as unknown as RowT[])).filter((r) => !isHol(r.uid, r.date)); // a paid holiday's hours aren't toward the 40
  const overtime = overtimeCalc(otRows, keepKeys);
  const visible = new Set(keep.map((l) => l.empNo + "|" + l.employee)), paid = new Set(lines.map((l) => l.empNo + "|" + l.employee));
  // someone whose only entries this period are broken has no pay lines at all; they're still listed, if they fit the area and employee filters
  const lineless = (x: (typeof flagged)[number]) => !paid.has(x.empNo + "|" + x.employee) && (!areaSet || areaSet.has(jobArea(x.job))) && (!jaSet || jaSet.has(jobArea(x.job)))
    && (!empQ || (empNoQ ? String(x.empNo).toLowerCase() === empNoQ : x.employee.toLowerCase().includes(empQ) || String(x.empNo).toLowerCase().includes(empQ)));
  const issues = flagged.filter((x) => (visible.has(x.empNo + "|" + x.employee) || lineless(x)) && (!jobQ || x.jobDesc.toLowerCase().includes(jobQ)));
  const sum = (f: (l: Line) => number) => r2(keep.reduce((a, l) => a + f(l), 0));
  return {
    from, to, lines: keep, byEmployee, byJob, overtime, otRows, review, issues, areas, jobAreas, jobAreaGroups, jobAreaCodes: jaSet ? [...jaSet] : null, areaCodes: areaSet ? [...areaSet] : null, groups: groupDefs, forcedAreas: w.admin ? [] : w.codes, admin: w.admin,
    totals: { employees: byEmployee.length, regular: sum((l) => (l.payId === "Regular Hourly Pay" ? l.units! : 0)), double: sum((l) => (l.payId === "Double Time" ? l.units! : 0)), holiday: sum((l) => (l.payId === HOLIDAY_PAY ? l.units! : 0)), perDiem: sum((l) => (l.payId === "Per Diem" ? l.amount! : 0)), rig: sum((l) => (l.payId === "Welders Rig Reimbursement" ? l.amount! : 0)) },
    stats: { entries, split, skipped, grade1Jobs: g1Jobs.size },
  };
}

/** PDF and Excel sections, always by job area: one section per area code (every pay line on jobs with that code), then Welders and Drilling (their
 *  members on every job), then "Other" for anything that fits none of those (like one-off amounts with no job). If areas are ticked, only those. */
function byJobArea(b: { lines: Line[]; jobAreaCodes: string[] | null; groups: { code: string }[] }) {
  const out = new Map<string, Line[]>(), gset = new Set(b.groups.map((g) => g.code)), placed = new Set<Line>();
  const codes = b.jobAreaCodes ? [...b.jobAreaCodes].sort() : [...new Set(b.lines.map((l) => String(l.tab ?? l.area).toUpperCase()).filter((a) => a && !gset.has(a)))].sort().concat([...gset].sort());
  for (const code of codes) {
    const ls = b.lines.filter((l) => (gset.has(code) ? (l.sections ?? []).includes(code) : String(l.tab ?? l.area).toUpperCase() === code));
    if (ls.length) { out.set(code, ls); ls.forEach((l) => placed.add(l)); }
  }
  if (!b.jobAreaCodes) { const rest = b.lines.filter((l) => !placed.has(l)); if (rest.length) out.set("Other", rest); }
  return out;
}

const MAX_LINES = 20000;
/** The lines behind each Payroll tile, with the page's filters, so the list adds up to the tile:
    emp every pay line (per person), reg / dbl the hour lines, pd / rig the per diem and rig lines, ot the hours past 40 by person, job and day. */
const TILE_PAY: Record<string, string> = { reg: "Regular Hourly Pay", dbl: "Double Time", hol: HOLIDAY_PAY, pd: "Per Diem", rig: "Welders Rig Reimbursement" };
payrollRouter.get("/tile", (req, res) => {
  try {
    const b = build(req), kind = String(req.query.kind || "");
    const out = (l: Line, why: string) => ({ date: l.date, empNo: l.empNo, employee: l.employee, job: l.job, jobDesc: l.jobDesc, area: l.area, payId: l.payId, units: l.units, amount: l.amount, why });
    let lines: ReturnType<typeof out>[];
    if (kind === "ot") {
      const jobOf = new Map(b.lines.map((l) => [l.job, l]));
      lines = b.overtime.cells.map(([empNo, employee, job, date, ot, dt]) => {
        const j = jobOf.get(job);
        return { date, empNo, employee, job, jobDesc: j?.jobDesc ?? job, area: j?.area ?? "", payId: "Overtime", units: r2(ot + dt), amount: null,
          why: `${r2(ot + dt)} hrs at 1.5× (past 40 in the week)` };
      });
    } else if (kind === "emp") lines = b.lines.map((l) => out(l, l.why || ""));
    else if (TILE_PAY[kind]) lines = b.lines.filter((l) => l.payId === TILE_PAY[kind]).map((l) => out(l, kind === "dbl" ? "CO - Grade 1 job, 7 PM to 7 AM" : l.why || ""));
    else throw new HttpError(400, "Unknown tile");
    lines.sort((a, x) => a.employee.localeCompare(x.employee) || a.date.localeCompare(x.date) || a.job.localeCompare(x.job));
    res.json({ from: b.from, to: b.to, kind, lines, hours: r2(lines.reduce((t, l) => t + (l.units || 0), 0)), money: r2(lines.reduce((t, l) => t + (l.amount || 0), 0)) });
  } catch (e) { fail(res, e); }
});

/** The page's period next to the same number of days just before it (same filters): totals, and each person and job area. */
payrollRouter.get("/compare", (req, res) => {
  try {
    const w = who(req), q = req.query as Record<string, unknown>, cur = buildWith(w, q);
    const days = Math.round((Date.parse(cur.to) - Date.parse(cur.from)) / 864e5) + 1;
    const shift = (iso: string, n: number) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
    const prev = buildWith(w, { ...q, from: shift(cur.from, -days), to: shift(cur.from, -1) });
    const sum = (b: typeof cur) => ({ employees: b.totals.employees, regular: b.totals.regular, double: b.totals.double, hours: r2(b.totals.regular + b.totals.double), over40: b.overtime.totals.over40, perDiem: b.totals.perDiem, rig: b.totals.rig });
    // each person: hours (regular + double), hours over 40, per diem, rig; [before, now]
    type P = { empNo: string; employee: string; h: number[]; ot: number[]; pd: number[]; rig: number[] };
    const people = new Map<string, P>(), areas = new Map<string, { area: string; h: number[]; pd: number[]; rig: number[]; people: Set<string>[] }>();
    [prev, cur].forEach((b, i) => {
      for (const e of b.byEmployee) {
        const k = e.empNo + "|" + e.employee, p = people.get(k) ?? people.set(k, { empNo: e.empNo, employee: e.employee, h: [0, 0], ot: [0, 0], pd: [0, 0], rig: [0, 0] }).get(k)!;
        p.h[i] = e.total; p.pd[i] = e.perDiem; p.rig[i] = e.rig;
      }
      for (const o of b.overtime.byEmployee) { const p = people.get(o.empNo + "|" + o.employee); if (p) p.ot[i] = o.over40; }
      for (const l of b.lines) {
        const k = l.area || "(no job)", a = areas.get(k) ?? areas.set(k, { area: k, h: [0, 0], pd: [0, 0], rig: [0, 0], people: [new Set(), new Set()] }).get(k)!;
        if (l.units) a.h[i] += l.units; if (l.payId === "Per Diem") a.pd[i] += l.amount ?? 0; if (l.payId === "Welders Rig Reimbursement") a.rig[i] += l.amount ?? 0;
        a.people[i].add(l.empNo + "|" + l.employee);
      }
    });
    res.json({
      cur: { from: cur.from, to: cur.to, ...sum(cur) }, prev: { from: prev.from, to: prev.to, ...sum(prev) },
      people: [...people.values()],
      areas: [...areas.values()].map((a) => ({ area: a.area, h: a.h.map(r2), pd: a.pd.map(r2), rig: a.rig.map(r2), people: a.people.map((x) => x.size) })),
    });
  } catch (e) { fail(res, e); }
});

payrollRouter.get("/", (req, res) => {
  try {
    const b = build(req);
    res.json({ from: b.from, to: b.to, admin: b.admin, issueCount: b.admin ? b.issues.length : 0, issues: b.admin ? b.issues.slice(0, 300) : [], areas: b.areas, jobAreas: b.jobAreas, jobAreaGroups: b.jobAreaGroups, forcedAreas: b.forcedAreas, totals: b.totals, overtime: b.overtime, stats: b.stats, review: b.review.slice(0, 50), byEmployee: b.byEmployee, byJob: b.byJob, lineCount: b.lines.length, linesTruncated: b.lines.length > MAX_LINES, lines: b.lines.slice(0, MAX_LINES).map((l) => [l.date, l.empNo, l.employee, l.company, l.job, l.jobDesc, l.payId, l.units, l.amount, (l as { edited?: number }).edited ?? 0]), editsWaiting: pendingEditCount() });
  } catch (e) { fail(res, e); }
});

const masterRow = (l: Line) => ({ Date: l.date, "Employee number": l.empNo, "Employee Name": l.employee, Job: l.job, "Job Description": l.jobDesc, "Pay ID Description": l.payId, Units: l.units ?? "", Amount: l.amount ?? "" });
const cols = (w: number[]) => w.map((wch) => ({ wch }));
payrollRouter.get("/export", (req, res) => {
  try {
    const b = build(req), csv = req.query.fmt === "csv", name = `payroll-${b.from}-to-${b.to}`;
    const master = b.lines.map(masterRow);
    if (csv) {
      res.setHeader("Content-Type", "text/csv; charset=utf-8"); res.setHeader("Content-Disposition", `attachment; filename=${name}.csv`);
      return res.send("﻿" + XLSX.utils.sheet_to_csv(XLSX.utils.json_to_sheet(master)));
    }
    const wb = XLSX.utils.book_new();
    const add = (title: string, rows: Record<string, unknown>[], widths: number[]) => { const ws = XLSX.utils.json_to_sheet(rows); ws["!cols"] = cols(widths); XLSX.utils.book_append_sheet(wb, ws, title.slice(0, 31)); };
    add("Master", master, [11, 15, 30, 14, 52, 26, 9, 11]);
    add("By job", b.byJob.map((j) => ({ Job: j.job, "Job Description": j.jobDesc, "Regular hrs": j.regular, "Double time hrs": j.double, "Holiday hrs": j.holiday, "Total hrs": j.total, "Per diem $": j.perDiem, "Rig reimbursement $": j.rig, "PD/RIG $": r2(j.perDiem + j.rig), "Unique employees": j.people, "Hrs/Man": j.hrsPerMan })), [14, 52, 11, 14, 11, 10, 11, 18, 11, 16, 9]);
    add("By employee", b.byEmployee.map((e) => ({ "Employee number": e.empNo, "Employee Name": e.employee, Company: e.company, "Regular hrs": e.regular, "Double time hrs": e.double, "Holiday hrs": e.holiday, "Total hrs": e.total, "Per diem $": e.perDiem, "Rig reimbursement $": e.rig, "PD/RIG $": r2(e.perDiem + e.rig), "Jobs worked": e.jobCount, "Where they worked": e.jobsWorked })), [15, 30, 26, 11, 14, 11, 10, 11, 18, 11, 11, 90]);
    add("Overtime by job", b.overtime.byJob.map((j) => ({ Job: j.job, "Job Description": j.jobDesc, Area: j.area, Men: j.people, "Total hrs": j.total, "Regular (to 40)": j.regular, "1.5x (over 40)": j.ot15, "2x Grade 1": j.g1, "Hrs over 40": j.over40, "% over 40": j.pctOver, "Pay-weighted hrs": j.weighted, "Premium hrs": j.premium })), [14, 52, 8, 7, 10, 15, 13, 11, 12, 10, 16, 12]);
    // one tab per area, holding every line of the employees whose most-worked area it is (like the D01, D02... tabs)
    const tabs = byJobArea(b);
    for (const [a, ls] of [...tabs].sort((x, y) => x[0].localeCompare(y[0]))) add(a, ls.map(masterRow), [11, 15, 30, 14, 52, 26, 9, 11]);
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"); res.setHeader("Content-Disposition", `attachment; filename=${name}.xlsx`);
    res.send(buf);
  } catch (e) { fail(res, e); }
});

/** Per diem and rig pay only, laid out for the accounting import: Date, Employee ID number, Job code, Activity, Reimbursement type, Vendor, Amount.
 *  The column names and values match the import screen, so its columns map by themselves. Per diem rows first, then rig rows, each by employee and date. */
const PDRIG_HEAD = ["Date", "Employee ID number", "Job code", "Activity", "Reimbursement type", "Vendor", "Amount"];
function pdRigRows(lines: Line[]) {
  const rig = (l: Line) => l.payId === "Welders Rig Reimbursement";
  // salaried standing per diem (paid every weekday) is included too: the office pays it through this import as well
  return lines.filter((l) => l.payId === "Per Diem" || rig(l)).sort((a, b) => +rig(a) - +rig(b) || a.employee.localeCompare(b.employee) || a.date.localeCompare(b.date) || a.job.localeCompare(b.job))
    .map((l) => [l.date, /^\d+$/.test(l.empNo) ? Number(l.empNo) : l.empNo, l.job, rig(l) ? "25000 Equipment Rental" : "40000 Per Diem and Travel", "Out of pocket", rig(l) ? "Welder Rig Reimbursement" : "Per Diem", l.amount ?? 0] as (string | number)[]);
}
payrollRouter.get("/export-pdrig", (req, res) => {
  try {
    // approved area-weeks, plus salaried standing per diem on weekdays with no time (no time, so nothing for a superintendent to approve)
    const b = build(req), appr = approvedOnly(req, b.lines), inAppr = new Set(appr);
    const rows = pdRigRows([...appr, ...b.lines.filter((l) => l.always && !inAppr.has(l))]), name = `pd-rig-${b.from}-to-${b.to}`;
    if (req.query.fmt === "csv") {
      const q = (v: string | number) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
      res.setHeader("Content-Type", "text/csv; charset=utf-8"); res.setHeader("Content-Disposition", `attachment; filename=${name}.csv`);
      return res.send("﻿" + [PDRIG_HEAD, ...rows].map((r) => r.map(q).join(",")).join("\r\n") + "\r\n");
    }
    const ws = XLSX.utils.aoa_to_sheet([PDRIG_HEAD, ...rows]); ws["!cols"] = cols([12, 18, 15, 28, 19, 26, 10]);
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "PD RIG");
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"); res.setHeader("Content-Disposition", `attachment; filename=${name}.xlsx`);
    res.send(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer);
  } catch (e) { fail(res, e); }
});

/* Hours only, in the payroll system's timesheet import layout (Date, Employee ID number, Job code, Cost code, Earning code, Hours).
   Straight time is REG, double time is DOT and a paid holiday's 8 hours HOL (the owner, 2026-12-02); the payroll system works out the 1.5x itself, so weekly overtime hours stay REG. */
const TIME_HEAD = ["Date", "Employee ID number", "Job code", "Cost code", "Earning code", "Hours"];
/** Salaried people (Employees checkbox), as pay lines name them: "<employee # or user id>|<name>" */
const salariedKeys = () => new Set((db.prepare("SELECT id, external_id AS ext, name FROM users WHERE salaried = 1").all() as unknown as { id: number; ext: string | null; name: string }[]).map((u) => (u.ext || String(u.id)) + "|" + u.name));
/** Pay lines in area-weeks a superintendent approved (the rest are left out unless ?unapproved=1). Salaried people aren't on
    Payroll Approval, so their lines don't wait for it. */
function approvedOnly<T extends { date: string; area: string; tab?: string; empNo?: string; employee?: string }>(req: Request, lines: T[]): T[] {
  // only the office (payroll change, every company) can take time that isn't approved
  const w = whoIs(req.user!.id);
  if (req.query.unapproved === "1" && w && can(w, "payroll", "edit") && unlimited(w)) return lines;
  const from = String(req.query.from ?? ""), to = String(req.query.to ?? ""), ok = approvedKeys(from, to), sal = salariedKeys();
  return lines.filter((l) => ok.has(String(l.tab ?? l.area).toUpperCase() + "|" + monday(l.date)) || sal.has(l.empNo + "|" + l.employee)); // the area it's approved under (payTab.ts)
}
payrollRouter.get("/export-time", (req, res) => {
  try {
    const b = build(req, false), acc = new Map<string, (string | number)[]>(), sal = salariedKeys(); // hours only
    for (const l of approvedOnly(req, b.lines)) {
      if (sal.has(l.empNo + "|" + l.employee)) continue; // salaried: paid their salary, not these hours
      const code = l.payId === "Regular Hourly Pay" ? "REG" : l.payId === "Double Time" ? "DOT" : l.payId === HOLIDAY_PAY ? HOLIDAY_CODE : "";
      if (!code || !l.units) continue;
      const k = [l.date, l.empNo, l.job, code].join("|"), r = acc.get(k);
      if (r) r[5] = r2(Number(r[5]) + l.units);
      else acc.set(k, [l.date, /^\d+$/.test(l.empNo) ? Number(l.empNo) : l.empNo, l.job, "10000 Direct Labor", code, r2(l.units)]);
    }
    const rows = [...acc.values()].sort((a, c) => String(a[0]).localeCompare(String(c[0])) || String(a[1]).localeCompare(String(c[1]), undefined, { numeric: true }) || String(a[2]).localeCompare(String(c[2])) || String(a[4]).localeCompare(String(c[4])));
    const q = (v: string | number) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    res.setHeader("Content-Type", "text/csv; charset=utf-8"); res.setHeader("Content-Disposition", `attachment; filename=time-${b.from}-to-${b.to}.csv`);
    res.send([TIME_HEAD, ...rows].map((r) => r.map(q).join(",")).join("\r\n") + "\r\n");
  } catch (e) { fail(res, e); }
});

/** One PDF with a section per area: each employee's lines go to the area where they worked most (like the workbook's area tabs). */
payrollRouter.get("/export-pdf", (req, res) => {
  try {
    const b = build(req);
    const groups = byJobArea(b), special = new Map(b.groups.map((g) => [g.code, g]));
    const sections: AreaSection[] = [...groups].map(([area, ls]) => {
      const { byEmployee, byJob } = summarize(ls);
      const sum = (f: (l: Line) => number) => r2(ls.reduce((a, l) => a + f(l), 0));
      const g = special.get(area);
      const overtime = overtimeCalc(b.otRows, new Set(ls.filter((l) => l.units).map((l) => `${l.empNo}|${l.date}|${l.job}`)));
      return { area, overtime, name: g?.name, note: g ? (g.rank ? `Everyone ranked ${g.rank}. ` : "Only the employees listed for this area, on every job they worked. ") + "Their time is also counted in the area of each job they worked." : undefined, lines: ls, byEmployee, byJob, totals: { employees: byEmployee.length,
        regular: sum((l) => (l.payId === "Regular Hourly Pay" ? l.units! : 0)), double: sum((l) => (l.payId === "Double Time" ? l.units! : 0)), holiday: sum((l) => (l.payId === HOLIDAY_PAY ? l.units! : 0)),
        perDiem: sum((l) => (l.payId === "Per Diem" ? l.amount! : 0)), rig: sum((l) => (l.payId === "Welders Rig Reimbursement" ? l.amount! : 0)) } };
    });
    if (!sections.length) throw new HttpError(404, "There is no payroll in this period for those filters");
    const co = String(req.query.company ?? "").trim();
    const doc = areaPdf(sections, b.from, b.to, co || "All companies");
    res.setHeader("Content-Type", "application/pdf"); res.setHeader("Content-Disposition", `attachment; filename=payroll-${sections.length === 1 ? sections[0].area : "by-area"}-${b.from}-to-${b.to}.pdf`);
    doc.pipe(res); doc.end();
  } catch (e) { fail(res, e); }
});

// ---------- per diem rules, welder rate, standing amounts and one-off amounts (admins) ----------
const guard = (fn: (req: Request) => unknown) => (req: Request, res: any) => { try { needAdmin(req); res.json(fn(req)); } catch (e) { fail(res, e); } };
payrollRouter.get("/rules", guard(() => {
  const w = db.prepare("SELECT value FROM meta WHERE key = 'per_diem_welder'").get() as { value: string } | undefined;
  return {
    rules: db.prepare("SELECT id, kind, pattern, amount FROM per_diem_rules ORDER BY amount DESC, id").all(), welder: w ? JSON.parse(w.value) : { amount: 0, ranks: ["WR"] },
    rigRate: (() => { const r = db.prepare("SELECT value FROM meta WHERE key = 'rig_rate'").get() as { value: string } | undefined; return r ? Number(r.value) : 20; })(),
    standing: db.prepare("SELECT s.user_id AS userId, u.name AS employee, s.amount, s.always, s.job_number AS job FROM per_diem_standing s JOIN users u ON u.id = s.user_id ORDER BY u.name").all(),
  };
}));
payrollRouter.post("/rules", guard((req) => {
  const { kind, pattern, amount } = req.body ?? {};
  if ((kind !== "area" && kind !== "text") || typeof pattern !== "string" || !pattern.trim() || !(Number(amount) >= 0)) throw new HttpError(400, "A type, a word or code, and an amount are required");
  const r = db.prepare("INSERT INTO per_diem_rules (kind, pattern, amount) VALUES (?, ?, ?)").run(kind, pattern.trim(), Number(amount));
  return { id: Number(r.lastInsertRowid) };
}));
payrollRouter.patch("/rules/:id", guard((req) => {
  const amount = Number(req.body?.amount); if (!(amount >= 0)) throw new HttpError(400, "An amount is required");
  db.prepare("UPDATE per_diem_rules SET amount = ? WHERE id = ?").run(amount, Number(req.params.id)); return { ok: true };
}));
payrollRouter.delete("/rules/:id", guard((req) => { db.prepare("DELETE FROM per_diem_rules WHERE id = ?").run(Number(req.params.id)); return { ok: true }; }));
payrollRouter.put("/welder", guard((req) => {
  const amount = Number(req.body?.amount);
  const ranks = Array.isArray(req.body?.ranks) ? (req.body.ranks as unknown[]).map((x) => String(x).trim().toUpperCase()).filter(Boolean) : ["WR"];
  if (!(amount >= 0)) throw new HttpError(400, "An amount is required");
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('per_diem_welder', ?)").run(JSON.stringify({ amount, ranks }));
  if (req.body?.rigRate !== undefined) { const rr = Number(req.body.rigRate); if (!(rr >= 0)) throw new HttpError(400, "A rig rate is required"); db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('rig_rate', ?)").run(String(rr)); }
  return { ok: true };
}));
payrollRouter.put("/standing/:userId", guard((req) => {
  const amount = Number(req.body?.amount); const uid = Number(req.params.userId); const always = req.body?.always ? 1 : 0;
  const job = typeof req.body?.job === "string" && req.body.job.trim() ? req.body.job.trim() : null;
  if (!(amount >= 0) || !db.prepare("SELECT 1 AS x FROM users WHERE id = ?").get(uid)) throw new HttpError(400, "An employee and an amount are required");
  if (job && !db.prepare("SELECT 1 AS x FROM jobs WHERE job_number = ?").get(job)) throw new HttpError(400, "That job number isn't in the app");
  if (amount === 0) db.prepare("DELETE FROM per_diem_standing WHERE user_id = ?").run(uid);
  else db.prepare("INSERT INTO per_diem_standing (user_id, amount, always, job_number) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET amount = excluded.amount, always = excluded.always, job_number = excluded.job_number").run(uid, amount, always, job);
  return { ok: true };
}));
payrollRouter.get("/extras", guard((req) => {
  const from = String(req.query.from ?? ""), to = String(req.query.to ?? "");
  return db.prepare("SELECT x.id, x.date, x.amount, x.note, x.pay_type AS payType, x.created_by AS by, u.name AS employee FROM per_diem_extra x JOIN users u ON u.id = x.user_id WHERE x.date BETWEEN ? AND ? ORDER BY x.date DESC, u.name").all(from, to);
}));
payrollRouter.post("/extras", guard((req) => {
  const { userId, date, amount, note, payType } = req.body ?? {};
  if (typeof userId !== "number" || typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !(Number(amount) > 0)) throw new HttpError(400, "An employee, a date and an amount are required");
  if (!db.prepare("SELECT 1 AS x FROM users WHERE id = ?").get(userId)) throw new HttpError(404, "Employee not found");
  const pay = payType === "Welders Rig Reimbursement" ? "Welders Rig Reimbursement" : "Per Diem";
  const r = db.prepare("INSERT INTO per_diem_extra (user_id, date, amount, note, pay_type, created_by) VALUES (?, ?, ?, ?, ?, ?)").run(userId, date, Number(amount), String(note ?? "").trim().slice(0, 200), pay, req.user!.name);
  return { id: Number(r.lastInsertRowid) };
}));
payrollRouter.delete("/extras/:id", guard((req) => { db.prepare("DELETE FROM per_diem_extra WHERE id = ?").run(Number(req.params.id)); return { ok: true }; }));

// ---------- special areas: Drilling (a list of employees) and Welders (everyone with the rank) ----------
payrollRouter.get("/groups", guard(() => {
  const gs = db.prepare("SELECT code, name, rank FROM pay_groups ORDER BY code").all() as unknown as { code: string; name: string; rank: string | null }[];
  return gs.map((g) => ({ ...g, members: g.rank ? [] : db.prepare("SELECT u.id, u.name, u.external_id AS empNo, u.rank, u.active FROM pay_group_members m JOIN users u ON u.id = m.user_id WHERE m.code = ? ORDER BY u.name").all(g.code) }));
}));
payrollRouter.post("/groups/:code/members", guard((req) => {
  const g = db.prepare("SELECT code, rank FROM pay_groups WHERE code = ?").get(String(req.params.code)) as { code: string; rank: string | null } | undefined;
  if (!g) throw new HttpError(404, "Unknown area");
  if (g.rank) throw new HttpError(400, `This area is everyone ranked ${g.rank}. Change a person's rank to move them in or out.`);
  const uid = Number(req.body?.userId);
  if (!db.prepare("SELECT 1 AS x FROM users WHERE id = ?").get(uid)) throw new HttpError(404, "Employee not found");
  db.prepare("INSERT OR IGNORE INTO pay_group_members (code, user_id) VALUES (?, ?)").run(g.code, uid);
  return { ok: true };
}));
payrollRouter.delete("/groups/:code/members/:userId", guard((req) => {
  db.prepare("DELETE FROM pay_group_members WHERE code = ? AND user_id = ?").run(String(req.params.code), Number(req.params.userId));
  return { ok: true };
}));

// ---------- an employee's time entries, with problems flagged, and corrections to start and end times ----------
/** Who can fix the time behind pay lines: the office (Payroll change, every company) any entry; a superintendent held to a company with
    change access to Payroll Approval (or Payroll) only entries on their own areas' jobs in their company (their areas as on Payroll
    Approval: job codes, assigned areas, Lineup). Changing an entry takes that area-week's approval off until it's approved again. */
type Fixer = { areas: Set<string> | null; company: number | null };
function fixer(req: Request): Fixer {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if ((can(w, "payroll", "edit") || can(w, "approval", "edit")) && unlimited(w)) return { areas: null, company: null };
  /* superintendents edit their areas' time from the drop-down on Payroll Approval (the user, 2026-11-09: "the superintendents need to be
     able to edit the pay lines. so when the click into a certain employee, they should be able to edit the time") */
  if (can(w, "payroll", "edit") || can(w, "approval", "edit")) { const areas = lineupAreas(w); if (areas.size) return { areas, company: w.limit === "company" ? w.company : null }; }
  throw new HttpError(403, "Fixing pay lines needs change access to Payroll Approval for your areas, or to Payroll with every company");
}
const fixable = (fx: Fixer, jn: string, sid: number | null) => !fx.areas || (fx.areas.has(jobArea(jn)) && (fx.company == null || sid === fx.company));
const fixGuard = (fn: (req: Request, fx: Fixer) => unknown) => (req: Request, res: any) => { try { res.json(fn(req, fixer(req))); } catch (e) { fail(res, e); } };
payrollRouter.get("/entries", fixGuard((req, fx) => {
  const from = String(req.query.from ?? ""), to = String(req.query.to ?? ""), q = String(req.query.employee ?? "").trim().toLowerCase(), qn = exactNo(q);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || !q) throw new HttpError(400, "A period and an employee are required");
  const rows = db.prepare(
    `SELECT te.id, te.date, te.start_time AS s, te.end_time AS f, te.hours AS h, te.notes, te.source, te.edited_by AS eby, te.edited_at AS eat, te.edit_review AS er, te.edit_review_by AS rby, te.orig_start AS os, te.orig_end AS oe, te.orig_hours AS oh, te.orig_date AS od, oj.job_number AS ojn,
            u.id AS uid, u.name, u.external_id AS ext, j.job_number AS jn, j.description AS jd, j.subsidiary_id AS jsid
     FROM time_entries te JOIN users u ON u.id = te.user_id JOIN jobs j ON j.id = te.job_id LEFT JOIN jobs oj ON oj.id = te.orig_job_id
     WHERE te.date BETWEEN ? AND ? AND (${qn ? "lower(u.external_id) = ? OR (COALESCE(u.external_id, '') = '' AND CAST(u.id AS TEXT) = ?)" : "lower(u.name) LIKE ? OR lower(COALESCE(u.external_id, '')) LIKE ?"}) ORDER BY u.name, te.date, te.start_time LIMIT 800`
  ).all(from, to, ...(qn ? [qn, qn] : [`%${q}%`, `%${q}%`])) as unknown as { id: number; date: string; s: string; f: string; h: number; notes: string | null; source: string | null; eby: string | null; eat: string | null; er: string | null; rby: string | null; os: string | null; oe: string | null; oh: number | null; od: string | null; ojn: string | null; uid: number; name: string; ext: string | null; jn: string; jd: string; jsid: number | null }[];
  const mine = rows.filter((r) => fixable(fx, r.jn, r.jsid)); // a superintendent: only entries on their own areas' jobs
  const sibs = new Map<string, { id: number; s: string; f: string; jn: string }[]>();
  for (const r of rows) { const k = r.uid + "|" + r.date; (sibs.get(k) ?? sibs.set(k, []).get(k)!).push({ id: r.id, s: r.s, f: r.f, jn: r.jn }); }
  return mine.map((r) => {
    const fl = flagsFor(r, sibs.get(r.uid + "|" + r.date) ?? []);
    return { id: r.id, date: r.date, empNo: r.ext || String(r.uid), employee: r.name, job: r.jn, jobDesc: (r.jd || "").replace(r.jn, "").trim(), s: mins(r.s), f: mins(r.f), hours: r.h, notes: r.notes || "", imported: r.source === "import",
      issues: fl.issues, suggest: fl.suggest ?? null, editedBy: r.eby, editedAt: r.eat, review: r.er || "", reviewedBy: r.rby || "", original: r.os ? { s: mins(r.os), f: mins(r.oe!), hours: r.oh, job: r.ojn, date: r.od } : null };
  });
}));
payrollRouter.patch("/entries/:id", fixGuard((req, fx) => {
  const id = Number(req.params.id); const { start, end } = req.body ?? {};
  const row = db.prepare("SELECT te.id, te.job_id AS jid, te.date, te.start_time AS s, te.end_time AS f, te.hours AS h, te.source, j.job_number AS jn, j.subsidiary_id AS jsid FROM time_entries te JOIN jobs j ON j.id = te.job_id WHERE te.id = ?").get(id) as { id: number; jid: number; date: string; s: string; f: string; h: number; source: string | null; jn: string; jsid: number | null } | undefined;
  if (!row) throw new HttpError(404, "Entry not found");
  if (!fixable(fx, row.jn, row.jsid)) throw new HttpError(403, "That entry is on a job outside your areas");
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > 1440 || !(end > start)) throw new HttpError(400, "Enter a start and an end time, with the end after the start (use 12:00 AM for midnight at the end of the day)");
  let hours = Number(req.body?.hours); if (!Number.isFinite(hours)) hours = (end - start) / 60;
  hours = r2(hours); if (!(hours > 0 && hours <= 24)) throw new HttpError(400, "Hours must be between 0 and 24");
  // the date can be changed too (the user, 2026-11-09: "should be able to change the date too"); the first date is kept in orig_date
  let date = row.date;
  if (req.body?.date != null && req.body.date !== "") {
    const d = String(req.body.date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d + "T00:00:00Z"))) throw new HttpError(400, "Pick a date");
    const todayCT = centralToday();
    if (d > todayCT) throw new HttpError(400, "The date can't be in the future");
    date = d;
  }
  let jobId = row.jid;
  const jobIn = typeof req.body?.job === "string" ? req.body.job.trim() : "";
  if (jobIn) {
    const j = db.prepare("SELECT id, job_number AS jn, subsidiary_id AS sid FROM jobs WHERE upper(job_number) = upper(?)").get(jobIn) as { id: number; jn: string; sid: number | null } | undefined;
    if (!j) throw new HttpError(400, `There is no job ${jobIn}. Use a job number that exists on the Jobs tab.`);
    if (!fixable(fx, j.jn, j.sid)) throw new HttpError(403, `${j.jn} isn't in your areas. Ask the office to move time to another area's job.`);
    jobId = j.id;
  }
  const hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const before = baseOf([id]), snap = entrySnap([id]); // what payroll's Deny goes back to; what the Time changes report compares
  try {
    db.prepare(`UPDATE time_entries SET job_id = ?, orig_job_id = COALESCE(orig_job_id, ?), date = ?, orig_date = CASE WHEN ? <> date THEN COALESCE(orig_date, date) ELSE orig_date END,
                start_time = ?, end_time = ?, hours = ?, block = CASE WHEN source IS NULL THEN ? ELSE block END,
                orig_start = COALESCE(orig_start, ?), orig_end = COALESCE(orig_end, ?), orig_hours = COALESCE(orig_hours, ?), edited_by = ?, edited_at = datetime('now') WHERE id = ?`)
      .run(jobId, row.jid, date, date, hm(start), hm(end), hours, blockOf(start), row.s, row.f, row.h, req.user!.name || whoIs(req.user!.id)?.name || req.user!.username || "", id);
  } catch (e) { if (String((e as Error).message).includes("UNIQUE")) throw new HttpError(409, "Another entry for this person, job and date already has those times"); throw e; }
  markEdited([id], whoIs(req.user!.id), before); // payroll reviews it (editReview.ts)
  logEntryChanges(snap, { id: req.user!.id, name: req.user!.name || whoIs(req.user!.id)?.name || req.user!.username || "" }, "Fixed (Payroll)"); // the Time changes report (entryChanges.ts)
  return { ok: true };
}));

/* Time edits for payroll to accept or deny (editReview.ts): the list, and the two decisions */
payrollRouter.get("/edits", (req, res) => {
  try { const w = whoIs(req.user!.id); if (!reviewsPay(w)) throw new HttpError(403, "Only payroll reviews time edits"); res.json(editList()); } catch (e) { fail(res, e); }
});
payrollRouter.post("/edits/:id(\\d+)/:act(accept|deny)", (req, res) => {
  try { const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive"); res.json(decideEdit(Number(req.params.id), req.params.act === "accept", w)); } catch (e) { fail(res, e); }
});

/** Which area-weeks in the period are approved, for the Payroll page: area, week, hours and approved / changed / not yet. */
payrollRouter.get("/approvals", (req, res) => {
  try {
    const b = build(req, false), ok = approvedKeys(b.from, b.to), seen = new Map<string, { area: string; week: string; hours: number }>();
    for (const l of b.lines) { if (!l.units || !/Hourly|Double|Holiday/.test(l.payId)) continue; const k = String(l.tab ?? l.area).toUpperCase() + "|" + monday(l.date); const x = seen.get(k) ?? seen.set(k, { area: String(l.tab ?? l.area).toUpperCase(), week: monday(l.date), hours: 0 }).get(k)!; x.hours += l.units; }
    const rows = [...seen.values()].map((x) => { const a = db.prepare("SELECT approved_by AS by FROM payroll_approvals WHERE area = ? AND week = ?").get(x.area, x.week) as { by: string } | undefined; return { ...x, hours: Math.round(x.hours * 100) / 100, status: ok.has(x.area + "|" + x.week) ? "approved" : a ? "changed" : "no", by: a?.by ?? "" }; })
      .sort((a, c) => a.week.localeCompare(c.week) || a.area.localeCompare(c.area));
    res.json({ rows });
  } catch (e) { fail(res, e); }
});
