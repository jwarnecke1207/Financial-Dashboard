import { Router, Request } from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { db, dataDir, customerChain, liveRev, histRev } from "../db";
import { hashPassword, verifyPassword, endSignIns, signToken } from "../auth";
import { lockedFor, logAttempt } from "../mfa";
import { uniqueUsername } from "../usernames";
import { splitIntoBillingSegments } from "../hours";
import { isArchitect, allAreas, whoIs, can, cleanAccess, deniedMessage, Who, Level, employeePages, SUPER_DEFAULT, splitAreas, savedAccess, positions, positionOf, positionsOf, Position, entryRollout, setEntryRollout, oqOnly, grantsOf, combine, seesMoney, moneyText, EMPLOYEE_NEVER, PAGE_IDS, PAGE_LABEL, withRequestCompany, fullCosOf, reachKey, canLegal, reportsUnder, reportsReach } from "../access";
import { accessSnap, accessDiff, logAccess, logAccessChange, Snap } from "../accessLog";
import { toV2, checkSame, v2Words, roleStart } from "../access2";
import { mapsOn, jobPoints, geocodePermits, tilePass } from "../maps";
import { canInvoice, invoiceUsers } from "./invoices";
import { canTimeUpload } from "./importTime";
import { canModels } from "./models";
import { roleNotify, setRoleNotify } from "./attention";
import { HttpError, centralToday, addDays } from "../shared";
import { RULES } from "../rules";
import { ticketPdf } from "../ticketPdf";
import { ftSees } from "./fieldTickets";
import { entrySnap, logEntryChanges } from "../entryChanges";
import { addDocRoutes } from "../docFiles";
import { syncIsnQuiet } from "../isnSync";
import { checkEntryDays, timeHeld } from "../entryWindow";
import { markEdited, baseOf } from "../editReview";
import { forgetReach } from "../access";
import { bidCosOf } from "../bidBooks";

/*
  API behind the web dashboard. Every request is scoped on the server by the caller's data limit (see access.ts):
    admin     -> every company (full access, or no data limit)
    super     -> one company, and (if codes are set) only jobs with those codes
    employee  -> their own company's jobs and crew; only the time entries they made or that are theirs
  and each page's actions check that page's view or edit access. The browser never receives rows outside the caller's scope.
*/
export const dashRouter = Router();

/* Time older than this is the archive (the page loads it only when asked): the first of the month 15 months back, never before
   2026-01-01 (the check-up, 2026-11-17: it was fixed at 2026-01-01, so every first load would carry more years of time as they pass). */
const archiveBefore = () => { const [y, m] = centralToday().split("-").map(Number), k = y * 12 + (m - 1) - 15, d = `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, "0")}-01`; return d > "2026-01-01" ? d : "2026-01-01"; };
const ticketRequired = ["workType", "foreman", "supervisor", "address", "projectNo", "fccName", "third"];

type Kind = "admin" | "super" | "employee";
interface Ctx { id: number; name: string; kind: Kind; subsidiaryId: number | null; codes: Set<string> | null; scopeCompany: number | null; w: Who; time?: TimeScope | null }
/* A DRL login (Bore Superintendent; the user, 2026-11-06: "can see and change DRL but sees all of the jobs. Not the time but the jobs
   themselves"): every job in the company, but only the time on its own areas' jobs (DRL) and the time of the people assigned to those
   areas (the drillers, wherever they worked). Everyone else's time on those jobs stays out. */
type TimeScope = { codes: Set<string>; people: Set<number> };
function timeScopeOf(w: Who): TimeScope | null {
  if (w.limit !== "company" || !allAreas(w)) return null;
  const codes = new Set([...w.codes, ...w.areas].map((x) => x.toUpperCase()));
  const people = new Set<number>([w.id]);
  for (const u of db.prepare("SELECT id, areas FROM users WHERE subsidiary_id = ? AND areas IS NOT NULL AND areas <> ''").all(w.company) as unknown as { id: number; areas: string }[])
    if (splitAreas(u.areas).some((a) => codes.has(a))) people.add(u.id);
  // the DRL guys: the Drilling list under Payroll settings → Special areas (and anyone with a special area's rank)
  const list = [...codes], q = list.map(() => "?").join(",");
  for (const r of db.prepare(`SELECT user_id AS id FROM pay_group_members WHERE upper(code) IN (${q})`).all(...list) as unknown as { id: number }[]) people.add(r.id);
  for (const g of db.prepare(`SELECT rank FROM pay_groups WHERE upper(code) IN (${q}) AND rank IS NOT NULL AND rank <> ''`).all(...list) as unknown as { rank: string }[])
    for (const r of db.prepare("SELECT id FROM users WHERE upper(trim(rank)) = ?").all(g.rank.trim().toUpperCase()) as unknown as { id: number }[]) people.add(r.id);
  return { codes, people };
}

function ctxOf(req: Request): Ctx {
  const w = whoIs(req.user!.id);
  if (!w) throw new HttpError(401, "Account is inactive");
  if (w.full || w.limit === "none") return { id: w.id, name: w.name, kind: "admin", subsidiaryId: w.subsidiaryId, codes: null, scopeCompany: null, w };
  if (w.limit === "company") return { id: w.id, name: w.name, kind: "super", subsidiaryId: w.company, codes: w.codes.length && !allAreas(w) ? new Set(w.codes) : null, scopeCompany: w.company, w, time: timeScopeOf(w) }; // DRL: every area's jobs
  return { id: w.id, name: w.name, kind: "employee", subsidiaryId: w.subsidiaryId, codes: null, scopeCompany: w.subsidiaryId, w };
}

const wrap = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); }
  catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
/** Logins (who can do what) needs full access. */
const needFull = (c: Ctx) => { if (!c.w.full) throw new HttpError(403, "Only a full-access login can do this"); };
/** Logins (who can do what): the Architect only (access.ts isArchitect) */
const needArchitect = (c: Ctx) => { if (!isArchitect(c.id)) throw new HttpError(403, "Only the Architect can open Logins and change who can do what"); };
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'architect_2026'").get()) {
  const owner = db.prepare("SELECT id, name FROM users WHERE username = 'jwarnecke' COLLATE NOCASE AND merged_into IS NULL").get() as { id: number; name: string } | undefined;
  if (owner) { db.prepare("UPDATE users SET architect = 0").run(); db.prepare("UPDATE users SET architect = 1 WHERE id = ?").run(owner.id); logAccess({ id: null, name: "Dashboard update" } as never, owner.id, "Architect", "Made the Architect: the only login that opens Logins (full access no longer does)"); }
  if (owner) db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('architect_2026', ?)").run(JSON.stringify({ at: new Date().toISOString(), architect: owner.name })); // not found: tried again at the next start
  console.log(`Architect: ${owner ? owner.name : "the owner's login was not found"}`);
}
const needPage = (c: Ctx, page: string, level: Level = "view") => { if (!can(c.w, page, level)) throw new HttpError(403, deniedMessage(page, level)); };
/** A job the caller may change: inside their company and job codes unless they see every company. */
const inScope = (c: Ctx, subsidiaryId: number | null, jobNumber: string, cust?: string | null) =>
  c.kind === "admin" || (subsidiaryId === c.scopeCompany && (!c.codes || c.codes.has(custCode(jobNumber, cust))));

const custCode = (jobNumber: string, override?: string | null) => {
  if (override) return override.toUpperCase();
  const p = jobNumber.split("-");
  return (p.length >= 3 && /^\d+$/.test(p[0]) ? p[1] : p[0]).toUpperCase();
};
const mins = (hm: string) => { const [h, m] = hm.split(":").map(Number); return h * 60 + m; };
const hmOf = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const blockOf = (s: number) => (s >= 1140 ? 2 : s >= 420 ? 1 : 3);

interface JobRec { id: number; job_number: string; description: string; subsidiary_id: number | null; contract: string | null; contact: string | null; afe: string | null; cust: string | null; status: string | null; notes: string | null; active: number; comp: string | null; closed_at?: string | null; closed_by?: string | null; opened?: string | null; created_at?: string | null }

/** Company a request is allowed to see: null = every company (admin only). */
function companyFilter(c: Ctx, wanted: unknown): number | null {
  if (c.kind !== "admin") {
    if (c.scopeCompany == null) throw new HttpError(403, "Your account has no company assigned");
    return c.scopeCompany;
  }
  if (typeof wanted === "string" && /^oqs$/i.test(wanted)) return null; // OQs has no jobs or people of its own: its Jobs and Employees are every company's
  if (typeof wanted === "string" && wanted) {
    const row = db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(wanted) as { id: number } | undefined;
    if (!row) throw new HttpError(400, "Unknown company");
    return row.id;
  }
  return null;
}

function visibleJobs(c: Ctx, companyId: number | null): JobRec[] {
  const rows = db.prepare(
    `SELECT j.*, s.name AS comp FROM jobs j LEFT JOIN subsidiaries s ON s.id = j.subsidiary_id
     WHERE (@cid IS NULL OR j.subsidiary_id = @cid) ${c.kind === "employee" ? "AND j.active = 1 AND COALESCE(j.status, '') <> 'closed'" : ""}
     ORDER BY j.job_number`
  ).all({ cid: companyId }) as unknown as JobRec[];
  return c.codes ? rows.filter((j) => c.codes!.has(custCode(j.job_number, j.cust))) : rows;
}

const equipmentNamesFor = (ids: number[]) => {
  const m = new Map<number, string[]>();
  // in batches: one list of every entry would pass SQLite's limit of 32,766 values once there are that many entries (audit 2026-11-10)
  for (let i = 0; i < ids.length; i += 5000) {
    const chunk = ids.slice(i, i + 5000);
    const rows = db.prepare(
      `SELECT tee.time_entry_id AS id, eq.name FROM time_entry_equipment tee JOIN equipment eq ON eq.id = tee.equipment_id
       WHERE tee.time_entry_id IN (${chunk.map(() => "?").join(",")})`
    ).all(...chunk) as unknown as { id: number; name: string }[];
    for (const r of rows) (m.get(r.id) ?? m.set(r.id, []).get(r.id)!).push(r.name);
  }
  return m;
};

function liveEntries(c: Ctx, companyId: number | null, jobIds: Set<number> | null, keep: (jid: number, uid: number) => boolean = () => true, from = "") {
  const where: string[] = ["te.source IS NULL"];
  const params: Record<string, number | string> = {};
  if (from) { where.push("te.date >= @from"); params.from = from; } // only the recent weeks (the 30-second check, /live)
  if (c.kind === "employee") { where.push("(te.user_id = @me OR te.created_by = @me)"); params.me = c.id; }
  else if (companyId != null) { where.push("COALESCE(j.subsidiary_id, u.subsidiary_id) = @cid"); params.cid = companyId; }
  const rows = db.prepare(
    `SELECT te.id, te.date, te.user_id AS uid, te.job_id AS jid, te.rank, te.start_time AS s, te.end_time AS f, te.hours AS h,
            te.block, te.notes, te.ticket_id AS tk, te.created_by AS cb
     FROM time_entries te JOIN users u ON u.id = te.user_id JOIN jobs j ON j.id = te.job_id
     WHERE ${where.join(" AND ")} ORDER BY te.date, te.id`
  ).all(params) as unknown as { id: number; date: string; uid: number; jid: number; rank: string | null; s: string; f: string; h: number; block: number | null; notes: string | null; tk: number | null; cb: number }[];
  const kept = jobIds && c.kind !== "employee" ? rows.filter((r) => jobIds.has(r.jid) && keep(r.jid, r.uid)) : rows;
  const eq = equipmentNamesFor(kept.map((r) => r.id));
  return kept.map((r) => ({ id: r.id, date: r.date, uid: r.uid, jid: r.jid, rank: r.rank || "", s: mins(r.s), f: mins(r.f), h: r.h, block: r.block || 0, notes: r.notes || "", ticket: r.tk || 0, by: r.cb, equipment: eq.get(r.id) ?? [] }));
}

dashRouter.get("/me", wrap((req) => {
  const c = ctxOf(req);
  const comps = db.prepare("SELECT id, name FROM subsidiaries WHERE active = 1 ORDER BY name").all() as unknown as { id: number; name: string }[];
  // the companies to choose from come from their own access (not the pages of the company they're in now), plus any other company given to them
  let cw = c.w; if (!c.w.full && grantsOf(c.id).length) withRequestCompany("", () => { cw = whoIs(c.id) ?? c.w; });
  let own = cw.allowed ? comps.filter((x) => cw.allowed!.includes(x.id)) : c.scopeCompany != null ? comps.filter((x) => x.id === c.scopeCompany) : comps; // some companies: all of theirs
  // the OQs page: OQs is one of their companies too (inside it they see every company's Jobs and Employees, access.ts OQ_REACH);
  // a login with only OQ pages, Jobs and Employees has just OQs
  const oqCo = comps.find((x) => x.name.toLowerCase() === "oqs");
  if (oqCo && c.kind !== "admin" && can(cw, "oq")) own = oqOnly(cw) ? [oqCo] : [...own.filter((x) => x.id !== oqCo.id), oqCo];
  const equipment = (db.prepare("SELECT name FROM equipment WHERE active = 1 ORDER BY id").all() as unknown as { name: string }[]).map((e) => e.name);
  /* Choose a company shows only the companies a login can open something in (the user asked 2026-11-05: "the safety and permit guys who
     have access to multiple should only see the companies they can access"): Fleet, Safety and OQs only with one of their pages, the other
     companies only with a page that isn't just those. Full access sees them all. Held to a few companies: only those (Logins "Some companies"). */
  const OWN: Record<string, string[]> = { fleet: ["fleet", "incidents", "audits", "jsas"], safety: ["incidents", "audits", "jsas"], oqs: ["oq"] };
  const ownOnly = new Set(Object.values(OWN).flat()), general = Object.keys(cw.pages).some((p) => !ownOnly.has(p));
  const granted = new Set(grantsOf(c.id).map((g) => g.c));
  const opens = (x: { id: number; name: string }) => { if (granted.has(x.id)) return true; const need = OWN[x.name.toLowerCase()]; return need ? need.some((p) => can(cw, p)) : general; };
  let list = c.w.full ? comps : own.filter((x) => x.name.toLowerCase() !== "oqs" || can(cw, "oq"));
  if (!c.w.full) { const f = list.filter(opens); if (f.length) list = f; }
  // Legal: only the logins it was given to and the Architect (access.ts canLegal), whatever else they can open
  const legalCo = comps.find((x) => x.name.toLowerCase() === "legal"), legal = canLegal(c.id);
  if (legalCo) list = comps.filter((x) => x.id === legalCo.id ? legal : list.includes(x));
  return {
    user: { id: c.id, name: c.name, ext: c.w.ext, kind: c.kind, pwChange: !!(db.prepare("SELECT pw_change AS v FROM users WHERE id = ?").get(c.id) as { v: number } | undefined)?.v, entryHeld: timeHeld(c.w), invoices: canInvoice(c.id), timeUpload: canTimeUpload(c.id), models: canModels(c.id), architect: isArchitect(c.id), legal: canLegal(c.id), bidCos: bidCosOf(c.id),
      attOff: !!(db.prepare("SELECT home_att_off AS v FROM users WHERE id = ?").get(c.id) as { v: number | null } | undefined)?.v,
      theme: (db.prepare("SELECT theme AS v FROM users WHERE id = ?").get(c.id) as { v: string | null } | undefined)?.v || null,
      tilePrefs: ((r) => { try { const v = JSON.parse(r?.t || "{}"); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; } })(db.prepare("SELECT tile_prefs AS t FROM users WHERE id = ?").get(c.id) as { t: string | null } | undefined),
      tiles: ((r) => { try { const v = JSON.parse(r?.t || "null"); return Array.isArray(v) ? v : null; } catch { return null; } })(db.prepare("SELECT home_tiles AS t FROM users WHERE id = ?").get(c.id) as { t: string | null } | undefined),
      home: ((u) => u?.home || (c.kind === "admin" ? "" : positionsOf(c.id).find((p) => p.home)?.home) || "")(db.prepare("SELECT home FROM users WHERE id = ?").get(c.id) as { home: string } | undefined) },
    access: { full: c.w.full, pm: c.w.pm, pages: c.w.pages, limit: c.w.limit, mva: !!c.w.mvaOnly },
    companies: list.map((x) => x.name), // OQs: logins with the OQs page
    scope: c.kind === "super" ? { company: own[0]?.name ?? null, codes: c.codes ? [...c.codes] : [] } : null,
    company: c.w.full ? null : (list.find((x) => x.id === c.scopeCompany) ?? list.find((x) => x.id === c.w.subsidiaryId) ?? list[0])?.name ?? null, // (their own company before the first one alphabetically)
    multi: !c.w.full && list.length > 1, // more than one company: the Choose a company screen with just theirs (one company: straight in)
    equipment, archiveBefore: archiveBefore(),
  };
}));

/* The pages that show time or hours worked. A login that can open none of them (permits only, bids only, Fleet, Safety, OQs only) isn't
   sent the company's time at all (efficiency audit, 2026-11-10); those pages never used it. */
const TIME_PAGES = ["overview", "entry", "history", "approval", "crews", "lineup", "payroll", "jobs", "customers", "employees", "costing", "import"];
const seesTime = (c: Ctx) => c.kind === "employee" || TIME_PAGES.some((p) => can(c.w, p));

dashRouter.get("/data", wrap((req) => {
  const rev = liveRev(); // the live-time version this answer is current to (the page's 30-second check sends it back)
  const c = ctxOf(req);
  const companyId = companyFilter(c, req.query.company);
  const archive = req.query.archive === "1";
  // light=1: just the lists (jobs, people, customers) after a small save; the page keeps the time it has (efficiency audit, 2026-11-10)
  const light = req.query.light === "1" || !seesTime(c);
  const jobs = visibleJobs(c, companyId);
  const jobIds = new Set(jobs.map((j) => j.id));
  const ts = c.time, codeOf = new Map(jobs.map((j) => [j.id, custCode(j.job_number, j.cust)]));
  const timeOk = (jid: number, uid: number) => !ts || ts.codes.has(codeOf.get(jid) || "") || ts.people.has(uid); // DRL: its areas' jobs and its people
  /* the page's own copy of the time history is still right (same version, same login, same company and reach): don't send it again
     (the owner, 2026-11-13: faster on phones). Not for a login held to some people's time (ts): its notes follow the live time. */
  const tv = !light && !ts ? crypto.createHash("sha1").update([histRev(), archiveBefore(), c.id, companyId ?? "all", archive ? 1 : 0, c.kind, can(c.w, "history", "edit") ? 1 : 0, jobs.map((j) => j.id).join(",")].join("|")).digest("hex").slice(0, 20) : "";
  const keep = !!tv && req.query.tv === tv;
  const users = db.prepare(
    `SELECT u.id, u.name, u.username, u.active, u.rank, u.role, u.start_date AS start, u.external_id AS ext, u.areas, u.dismissed_at AS dis, u.salaried AS sal, u.isn, s.name AS comp FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id
     WHERE (@cid IS NULL OR u.subsidiary_id = @cid) AND u.merged_into IS NULL ORDER BY u.name`
  ).all({ cid: companyId }) as unknown as { id: number; name: string; username: string; active: number; rank: string | null; role: string; start: string | null; ext: string | null; areas: string | null; dis: string | null; sal: number; isn: string | null; comp: string | null }[];

  let time: unknown[] = [];
  if (c.kind !== "employee" && !light && !keep) {
    const rows = db.prepare(
      `SELECT te.date, te.user_id AS u, te.job_id AS j, te.rank, te.start_time AS s, te.end_time AS f, te.hours AS h, te.id AS id, te.entered_by AS eb
       FROM time_entries te JOIN users us ON us.id = te.user_id JOIN jobs jb ON jb.id = te.job_id
       WHERE te.source = 'import' AND (@arch = 1 OR te.date >= @before) AND (@cid IS NULL OR COALESCE(jb.subsidiary_id, us.subsidiary_id) = @cid)
       ORDER BY te.date`
    ).all({ arch: archive ? 1 : 0, before: archiveBefore(), cid: companyId }) as unknown as { date: string; u: number; j: number; rank: string | null; s: string; f: string; h: number; id: number; eb: string | null }[];
    // admins also get the entry id (the 8th value) so imported rows can be deleted; the 9th is who typed the time in
    time = rows.filter((r) => jobIds.has(r.j) && timeOk(r.j, r.u)).map((r) => [r.date, r.u, r.j, r.rank || "", mins(r.s), mins(r.f), r.h, c.kind === "admin" && can(c.w, "history", "edit") ? r.id : 0, r.eb || ""]);
  }

  // job notes that came with imported time files, and the first day imported notes were on record (imported entries from then on are expected to have notes)
  let notes: unknown[] = [];
  if (c.kind !== "employee" && !light && !keep) {
    const nr = db.prepare("SELECT n.id, n.job_id AS j, n.date, n.week_of AS wk, n.start_time AS s, n.end_time AS f, n.notes AS t, n.created_by AS cb FROM entry_notes n LEFT JOIN jobs jb ON jb.id = n.job_id WHERE (@arch = 1 OR n.date >= @before) AND (@cid IS NULL OR jb.subsidiary_id IS NULL OR jb.subsidiary_id = @cid)")
      .all({ arch: archive ? 1 : 0, before: archiveBefore(), cid: companyId }) as unknown as { id: number; j: number; date: string; wk: string | null; s: string | null; f: string | null; t: string; cb: string | null }[];
    notes = nr.filter((n) => jobIds.has(n.j)).map((n) => [n.id, n.j, n.date, n.wk || "", n.s != null ? mins(n.s) : null, n.f != null ? mins(n.f) : null, n.t, n.cb || ""]);
  }
  const ns = db.prepare("SELECT MIN(date) AS d FROM entry_notes").get() as { d: string | null };

  let customers: unknown[] = [];
  if (c.kind !== "employee") {
    const all = db.prepare("SELECT * FROM customers").all() as unknown as { code: string; name: string; contact: string; phone: string; email: string; address: string; notes: string; hint: string | null; parent: string | null }[];
    const mine = c.codes ? all.filter((r) => c.codes!.has(r.code.toUpperCase())) : all;
    const parents = new Set(mine.flatMap((r) => customerChain(r.code).map((x) => x.code))); // the customers their areas belong to come too
    const rows = c.codes ? all.filter((r) => mine.includes(r) || parents.has(r.code)) : all;
    customers = rows.map((r) => [r.code, r.name, r.contact, r.phone, r.email, r.address, r.notes, r.hint ? JSON.parse(r.hint) : null, r.parent || ""]);
  }

  // people on this company's jobs who belong to another company still need a name in the history
  const have = new Set(users.map((u) => u.id));
  const live = light ? [] : liveEntries(c, companyId, jobIds, timeOk);
  if (ts) { // the day's job notes only where they see time that day, or on their own areas' jobs
    const seen = new Set<string>([...(time as [string, number, number][]).map((r) => `${r[2]}|${r[0]}`), ...live.map((r) => `${r.jid}|${r.date}`)]);
    notes = (notes as [number, number, string][]).filter((n) => ts.codes.has(codeOf.get(n[1]) || "") || seen.has(`${n[1]}|${n[2]}`));
  }
  const referenced = new Set<number>();
  for (const r of time as [string, number][]) referenced.add(r[1]);
  for (const r of live) referenced.add(r.uid);
  const missing = [...referenced].filter((id) => !have.has(id));
  for (let i = 0; i < missing.length; i += 400) {
    const chunk = missing.slice(i, i + 400);
    users.push(...(db.prepare(
      `SELECT u.id, u.name, u.username, u.active, u.rank, u.role, u.start_date AS start, u.external_id AS ext, u.areas, u.dismissed_at AS dis, u.salaried AS sal, u.isn, s.name AS comp FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id
       WHERE u.id IN (${chunk.map(() => "?").join(",")})`
    ).all(...chunk) as unknown as typeof users));
  }
  // 0s entered for days people didn't work (Payroll Approval, Time Entry), for the people listed: the Home calendar shows them instead of Missing
  let marks: unknown[] = [];
  if (c.kind !== "employee" && !light && !keep) {
    const ids = ts ? new Set([...ts.people, ...referenced]) : new Set(users.map((u) => u.id)); // DRL: the 0s of its own people and of anyone whose time it sees
    marks = (db.prepare("SELECT user_id AS u, date, reason, created_by AS by FROM day_marks WHERE (@arch = 1 OR date >= @before)").all({ arch: archive ? 1 : 0, before: archiveBefore() }) as unknown as { u: number; date: string; reason: string; by: string | null }[])
      .filter((m) => ids.has(m.u)).map((m) => [m.u, m.date, m.reason, m.by || ""]);
  }

  return {
    archiveBefore: archiveBefore(), liveRev: rev,
    emps: users.map((u) => [u.id, u.name, u.comp || "", u.active ? 0 : 1, u.rank || "", c.w.full ? u.username : "", u.start || "", u.ext || "", c.w.full && u.role === "admin" ? 1 : 0, u.areas || "", u.dis || "", u.sal ? 1 : 0, u.isn || ""]),
    // created: the real date from the jobs file (opened), and the day the dashboard got the job unless it came in with a whole list at once
    // (a day 200+ jobs were added is a list load, not when those jobs were made)
    jobs: ((bulk, money) => jobs.map((j) => [j.id, j.job_number, j.description, money || !moneyText(j.contract) ? j.contract || "" : "", j.contact || "", j.afe || "", j.comp || "", custCode(j.job_number, j.cust), j.status || "", j.notes || "", j.cust || "", j.closed_at || "", j.closed_by || "",
      j.opened || "", j.created_at && !bulk.has(j.created_at.slice(0, 10)) ? j.created_at.slice(0, 10) : ""]))(new Set((db.prepare("SELECT substr(created_at, 1, 10) AS d FROM jobs GROUP BY d HAVING COUNT(*) >= 200").all() as { d: string }[]).map((r) => r.d)), seesMoney(c.w)),
    time, customers, live, notes, marks, notesSince: ns.d || "", tv, keep, // keep: use the time, notes and 0s the page already has (tv)
  };
}));

dashRouter.get("/live", wrap((req) => {
  // nothing entered, changed or deleted since the page last looked: say so instead of sending every entry again (db.ts liveRev)
  const v = liveRev(); if (req.query.v === v) return { same: true, v };
  const c = ctxOf(req); if (!seesTime(c)) return { v, live: [] };
  const companyId = companyFilter(c, req.query.company);
  const vj = visibleJobs(c, companyId), jobIds = new Set(vj.map((j) => j.id)), codeOf = new Map(vj.map((j) => [j.id, custCode(j.job_number, j.cust)]));
  const ts = c.time;
  /* win=1 (the page from 2026-11-17 on): only the last 6 weeks of typed time; the page keeps the older lines it already has (the check-up:
     every save made every open page download every typed line ever, every 30 seconds). A full reload still sends them all. */
  const from = req.query.win === "1" ? addDays(centralToday(), -42) : "";
  return { v, from: from || undefined, live: liveEntries(c, companyId, jobIds, (jid, uid) => !ts || ts.codes.has(codeOf.get(jid) || "") || ts.people.has(uid), from) };
}));

// ---------- time entries ----------
function jobForWrite(c: Ctx, jobNumber: unknown): JobRec {
  if (typeof jobNumber !== "string") throw new HttpError(400, "Pick a job");
  const j = db.prepare("SELECT j.*, s.name AS comp FROM jobs j LEFT JOIN subsidiaries s ON s.id = j.subsidiary_id WHERE j.job_number = ?").get(jobNumber) as unknown as JobRec | undefined;
  if (j && j.status === "closed") throw new HttpError(400, "That job is closed. An admin can reopen it from the Jobs tab.");
  if (!j || !j.active) throw new HttpError(400, "Job not found or inactive");
  if (c.kind !== "admin") {
    if (j.subsidiary_id !== c.scopeCompany) throw new HttpError(403, "That job is not in your company");
    if (c.codes && !c.codes.has(custCode(j.job_number, j.cust))) throw new HttpError(403, "That job is outside your job codes");
  }
  return j;
}

dashRouter.post("/entries", wrap((req) => {
  const c = ctxOf(req); needPage(c, "entry", "edit");
  const { date, jobNumber, userIds, start, end, notes, equipment, rank, ticket } = req.body ?? {};
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, "A date is required");
  if (!Array.isArray(userIds) || !userIds.length || !userIds.every((x: unknown) => typeof x === "number")) throw new HttpError(400, "Add at least one employee");
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= 1440 || end > 2880) throw new HttpError(400, "Enter a start and end time");
  if (end <= start || (end > 1440 && end - start >= 1440)) throw new HttpError(400, "The end time has to be after the start time");
  if (typeof notes !== "string" || !notes.trim()) throw new HttpError(400, "Notes are required on every entry");
  if (!Array.isArray(equipment) || !equipment.length) throw new HttpError(400, "Check at least one piece of equipment");
  // foremen (and any other employee login) must fill in the field ticket; superintendents and admins may leave it blank or partly filled
  checkEntryDays(c.w, [date]); // foremen: this week, and last week until 9 AM Monday (entryWindow.ts)
  const values = ticket?.values && typeof ticket.values === "object" ? ticket.values as Record<string, unknown> : null;
  const tkJob = typeof jobNumber === "string" ? db.prepare("SELECT s.name AS co FROM jobs j LEFT JOIN subsidiaries s ON s.id = j.subsidiary_id WHERE j.job_number = ?").get(jobNumber) as { co: string | null } | undefined : undefined;
  if (c.kind === "employee" && RULES.ticketFor(tkJob?.co ?? "")) { // (the leak ticket is Poly's: never on a Pipeline job, rulebook ticketFor)
    if (!values) throw new HttpError(400, "The field ticket is required");
    const missing = ticketRequired.filter((k) => !String(values[k] ?? "").trim());
    if (missing.length) throw new HttpError(400, `Field ticket is missing: ${missing.join(", ")}`);
  }
  const hasTicket = (!!values && Object.keys(values).length > 0) || Number(ticket?.files) > 0; // (photos alone make a ticket to keep them on)

  const off = db.prepare(`SELECT name, dismissed_at AS d FROM users WHERE id IN (${(userIds as number[]).map(() => "?").join(",")}) AND active = 0`).all(...(userIds as number[])) as unknown as { name: string; d: string | null }[];
  if (off.length) throw new HttpError(400, `${off.map((x) => x.name).join(", ")} ${off.length === 1 ? "is" : "are"} dismissed, so time can't be entered for ${off.length === 1 ? "them" : "them"}`);
  const job = jobForWrite(c, jobNumber);
  // an entry that runs past midnight is saved as two: up to midnight on the chosen date, then from midnight on the next date
  let segments: { startTime: string; endTime: string; hours: number; date: string }[];
  try {
    const nextDate = new Date(date + "T00:00:00Z"); nextDate.setUTCDate(nextDate.getUTCDate() + 1);
    segments = [...splitIntoBillingSegments(hmOf(start), hmOf(Math.min(end, 1440))).map((x) => ({ ...x, date })),
      ...(end > 1440 ? splitIntoBillingSegments("00:00", hmOf(end - 1440)).map((x) => ({ ...x, date: nextDate.toISOString().slice(0, 10) })) : [])];
  } catch (e) { throw new HttpError(400, (e as Error).message); }

  const ids = [...new Set<number>(userIds)];
  const users = db.prepare(`SELECT id, name, rank, subsidiary_id FROM users WHERE id IN (${ids.map(() => "?").join(",")}) AND active = 1`).all(...ids) as unknown as { id: number; name: string; rank: string | null; subsidiary_id: number | null }[];
  if (users.length !== ids.length) throw new HttpError(400, "One of those employees is inactive or not found");
  if (c.kind !== "admin" && users.some((u) => u.subsidiary_id !== c.scopeCompany)) throw new HttpError(403, "You can only enter time for your own company");

  const eqIds = (equipment as string[]).map((n) => (db.prepare("SELECT id FROM equipment WHERE name = ? AND active = 1").get(n) as { id: number } | undefined)?.id);
  if (eqIds.some((x) => x == null)) throw new HttpError(400, "Unknown equipment");

  db.exec("BEGIN IMMEDIATE");
  try {
    let ticketId: number | null = null;
    if (hasTicket) {
      const t = db.prepare("INSERT INTO tickets (job_id, date, start_min, end_min, crew, data, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(job.id, date, start, end, JSON.stringify(users.map((u) => u.name)), JSON.stringify(values ?? {}), c.id);
      ticketId = Number(t.lastInsertRowid);
    }
    const ins = db.prepare("INSERT INTO time_entries (user_id, job_id, date, start_time, end_time, hours, notes, created_by, rank, block, ticket_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const link = db.prepare("INSERT INTO time_entry_equipment (time_entry_id, equipment_id) VALUES (?, ?)");
    let created = 0;
    for (const u of users) for (const sg of segments) {
      const r = ins.run(u.id, job.id, sg.date, sg.startTime, sg.endTime, sg.hours, notes.trim(), c.id, (rank as string) || u.rank || null, blockOf(mins(sg.startTime)), ticketId);
      for (const e of eqIds) link.run(Number(r.lastInsertRowid), e as number);
      created++;
    }
    db.exec("COMMIT");
    return { created, ticketId };
  } catch (e) {
    db.exec("ROLLBACK");
    if (String((e as Error).message).includes("UNIQUE")) throw new HttpError(409, "One of those entries already exists (same person, job, date and times)");
    throw e;
  }
}));

function ownEditable(c: Ctx, ids: number[]) {
  const rows = db.prepare(`SELECT id, user_id, created_by, source, date FROM time_entries WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) as unknown as { id: number; user_id: number; created_by: number; source: string | null; date: string }[];
  if (rows.length !== ids.length) throw new HttpError(404, "Entry not found");
  checkEntryDays(c.w, rows.map((r) => r.date)); // foremen: a closed week can't be changed or deleted either
  if (rows.some((r) => r.source === "import")) throw new HttpError(400, "Imported history cannot be edited");
  if (c.kind !== "admin" && rows.some((r) => r.user_id !== c.id && r.created_by !== c.id)) throw new HttpError(403, "You can only change your own entries");
  return rows;
}
const idList = (v: unknown) => {
  if (!Array.isArray(v) || !v.length || !v.every((x) => typeof x === "number")) throw new HttpError(400, "ids are required");
  return [...new Set<number>(v as number[])];
};
const clearEq = (ids: number[]) => db.prepare(`DELETE FROM time_entry_equipment WHERE time_entry_id IN (${ids.map(() => "?").join(",")})`).run(...ids);

dashRouter.post("/entries/delete", wrap((req) => {
  const c = ctxOf(req); const ids = idList(req.body?.ids);
  const marks = ids.map(() => "?").join(",");
  if (!can(c.w, "history", "edit") && !can(c.w, "entry", "edit")) throw new HttpError(403, deniedMessage("history", "edit"));
  if (c.kind === "admin" && can(c.w, "history", "edit")) {
    // with change access to Time History and no data limit, any entry can be deleted, including imported history. A copy is kept so it can be put back.
    const rows = db.prepare(
      `SELECT te.*, u.name AS employee, j.job_number AS job FROM time_entries te JOIN users u ON u.id = te.user_id JOIN jobs j ON j.id = te.job_id WHERE te.id IN (${marks})`
    ).all(...ids) as unknown as { id: number }[];
    if (rows.length !== ids.length) throw new HttpError(404, "Entry not found");
    const log = db.prepare("INSERT INTO deleted_entries (entry_id, snapshot, deleted_by) VALUES (?, ?, ?)");
    db.exec("BEGIN");
    try {
      for (const row of rows) log.run(row.id, JSON.stringify(row), c.name);
      clearEq(ids);
      const r = db.prepare(`DELETE FROM time_entries WHERE id IN (${marks})`).run(...ids);
      db.exec("COMMIT");
      return { deleted: Number(r.changes) };
    } catch (e) { db.exec("ROLLBACK"); throw e; }
  }
  if (ids.length > 1) needPage(c, "history", "edit");
  ownEditable(c, ids);
  // a copy kept here too (the Time changes report reads deletes from deleted_entries; they can be put back)
  const keep = db.prepare(`SELECT te.*, u.name AS employee, j.job_number AS job FROM time_entries te JOIN users u ON u.id = te.user_id JOIN jobs j ON j.id = te.job_id WHERE te.id IN (${marks})`).all(...ids) as unknown as { id: number }[];
  db.exec("BEGIN");
  try {
    const log = db.prepare("INSERT INTO deleted_entries (entry_id, snapshot, deleted_by) VALUES (?, ?, ?)");
    for (const row of keep) log.run(row.id, JSON.stringify(row), c.name);
    clearEq(ids);
    const r = db.prepare(`DELETE FROM time_entries WHERE id IN (${marks})`).run(...ids);
    db.exec("COMMIT");
    return { deleted: Number(r.changes) };
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}));

dashRouter.post("/entries/update", wrap((req) => {
  const c = ctxOf(req); needPage(c, "history", "edit"); const ids = idList(req.body?.ids);
  ownEditable(c, ids);
  const { date, jobNumber, notes, equipment } = req.body ?? {};
  // foremen: a closed week can't be changed (the entries' own dates) or moved into (the new date) (review 2026-11-17: only the new date was checked)
  const curDates = (db.prepare(`SELECT date FROM time_entries WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) as unknown as { date: string }[]).map((r) => r.date);
  checkEntryDays(c.w, [...curDates, typeof date === "string" && date ? date : null]);
  /* Every change keeps a record, the same as a Payroll correction (efficiency audit, 2026-11-10): the first date, job, start, end and hours
     stay in the orig_ columns, and who changed it and when in edited_by / edited_at. Payroll's look-up shows "Edited by ... (was ...)". */
  const sets: string[] = []; const vals: (string | number)[] = [];
  if (typeof date === "string" && date) { sets.push("orig_date = CASE WHEN ? <> date THEN COALESCE(orig_date, date) ELSE orig_date END", "date = ?"); vals.push(date, date); }
  let newJob: number | null = null;
  if (typeof jobNumber === "string" && jobNumber) { const jid = jobForWrite(c, jobNumber).id; newJob = jid; sets.push("orig_job_id = CASE WHEN ? <> job_id THEN COALESCE(orig_job_id, job_id) ELSE orig_job_id END", "job_id = ?"); vals.push(jid, jid); }
  if (typeof notes === "string" && notes.trim()) { sets.push("notes = ?"); vals.push(notes.trim()); }
  if (sets.length || (Array.isArray(equipment) && equipment.length)) { sets.push("orig_start = COALESCE(orig_start, start_time)", "orig_end = COALESCE(orig_end, end_time)", "orig_hours = COALESCE(orig_hours, hours)", "edited_by = ?", "edited_at = datetime('now')"); vals.push(c.name || ""); }
  let eqIds: number[] | null = null;
  if (Array.isArray(equipment) && equipment.length) {
    eqIds = (equipment as string[]).map((n) => (db.prepare("SELECT id FROM equipment WHERE name = ? AND active = 1").get(n) as { id: number } | undefined)?.id as number);
    if (eqIds.some((x) => x == null)) throw new HttpError(400, "Unknown equipment");
  }
  if (!sets.length && !eqIds) throw new HttpError(400, "Nothing to change");
  db.exec("BEGIN IMMEDIATE");
  try {
    const before = baseOf(ids), snap = entrySnap(ids); // what payroll's Deny goes back to; what the Time changes report compares
    if (sets.length) db.prepare(`UPDATE time_entries SET ${sets.join(", ")} WHERE id IN (${ids.map(() => "?").join(",")})`).run(...vals, ...ids);
    if (eqIds) { clearEq(ids); const link = db.prepare("INSERT INTO time_entry_equipment (time_entry_id, equipment_id) VALUES (?, ?)"); for (const id of ids) for (const e of eqIds) link.run(id, e); }
    // a date or job that really changed: payroll reviews it (editReview.ts); the same date or job typed again isn't an edit (review 2026-11-17)
    const moved = ids.filter((id) => { const b = before.get(id); return !!b && ((typeof date === "string" && !!date && b.date !== date) || (newJob != null && b.job_id !== newJob)); });
    if (moved.length) markEdited(moved, c.w, before);
    logEntryChanges(snap, { id: c.id, name: c.name || "" }, "Edited (Time History)"); // the Time changes report (entryChanges.ts)
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); if (String((e as Error).message).includes("UNIQUE")) throw new HttpError(409, "That change would duplicate an existing entry"); throw e; }
  return { updated: ids.length };
}));

/** May this login open a field ticket? An employee their own, anyone else with Jobs, Time History, Payroll Approval or Time Entry (in
    their areas). add: putting photos on it, for whoever saved it the same day, or full access. */
function ticketAccess(c: Ctx, id: number, add = false) {
  const t = db.prepare("SELECT t.*, j.job_number, j.description FROM tickets t LEFT JOIN jobs j ON j.id = t.job_id WHERE t.id = ?").get(id) as unknown as
    | { id: number; job_id: number; date: string; start_min: number; end_min: number; crew: string; data: string; job_number: string; description: string; created_by: number | null; created_at: string } | undefined;
  /* the Field Tickets page (fieldTickets.ts, 2026-11-30) opens the ticket's photos with its own rule (areas; a foreman their own) */
  if (t && !add && c.kind !== "employee" && !["jobs", "history", "approval", "entry"].some((p) => can(c.w, p)) && ftSees(c.w, t)) return t;
  /* whoever saved it (the round New button's New field ticket, Home's My field tickets; 2026-11-30): their own ticket and its photos */
  if (t && t.created_by === c.id) {
    if (add && !c.w.full && Date.now() - Date.parse(String(t.created_at).replace(" ", "T") + "Z") >= 864e5) throw new HttpError(403, "Photos go on a field ticket the day it's saved, by whoever saved it");
    return t;
  }
  if (c.kind !== "employee" && !["jobs", "history", "approval", "entry"].some((p) => can(c.w, p))) throw new HttpError(403, "Field tickets come with Jobs or Time History");
  if (!t) throw new HttpError(404, "Ticket not found");
  const job = db.prepare("SELECT subsidiary_id, job_number, cust FROM jobs WHERE id = ?").get(t.job_id) as { subsidiary_id: number | null; job_number: string; cust: string | null };
  if (c.kind === "employee") {
    const mine = db.prepare("SELECT 1 AS x FROM time_entries WHERE ticket_id = ? AND (user_id = ? OR created_by = ?) LIMIT 1").get(id, c.id, c.id);
    if (!mine) throw new HttpError(403, "Not allowed");
  } else if (c.kind === "super") {
    if (job.subsidiary_id !== c.scopeCompany || (c.codes && !c.codes.has(custCode(job.job_number, job.cust)))) throw new HttpError(403, "Not allowed");
  }
  if (add && !c.w.full && !(t.created_by === c.id && Date.now() - Date.parse(String(t.created_at).replace(" ", "T") + "Z") < 864e5))
    throw new HttpError(403, "Photos go on a field ticket the day it's saved, by whoever saved it");
  return t;
}
dashRouter.get("/tickets/:id", wrap((req) => {
  const c = ctxOf(req); const id = Number(req.params.id), t = ticketAccess(c, id);
  const files = db.prepare("SELECT id, name, size, uploaded_by AS by, uploaded_at AS at FROM ticket_files WHERE ticket_id = ? AND removed_at IS NULL ORDER BY id").all(id);
  return { id: t.id, jobNumber: t.job_number, description: t.description, date: t.date, start: t.start_min, end: t.end_min, crew: JSON.parse(t.crew), values: JSON.parse(t.data), files };
}));
/* Photos and files on a field ticket (Time Entry uploads them right after Save time): POST /dash/ticket-docs/:ticket/files?name=,
   GET /dash/ticket-docs/files/:id (?view=1); taking one off is full access only (kept in _removed). */
const ticketDocs = Router();
const ticketDocsOf = addDocRoutes(ticketDocs, { table: "ticket_files", fk: "ticket_id", parent: "tickets", folder: "ticket-files", who: (req, edit, parentId, act) => {
  const c = ctxOf(req);
  if (act === "remove" && !c.w.full) throw new HttpError(403, "Only full access takes a photo off a field ticket");
  if (parentId != null) ticketAccess(c, parentId, !!edit && act === "upload");
  else if (edit) needPage(c, "entry", "edit");
  return { name: c.name };
}, after: (tid, by) => { try { ticketFilesToJob(tid, by); } catch (e) { console.error("Field ticket photos to the job's Files:", e); } } });
/** A field ticket's photos and files go in its job's Files too (the owner, 2026-11-13: "put the photos in the job files too"), as
    "Field ticket"; a copy each (job_files.ticket_file_id), so the job keeps it whatever happens to the ticket. One taken off the ticket
    comes off the job's Files (kept in _removed). */
function ticketFilesToJob(tid: number, by: string) {
  const t = db.prepare("SELECT job_id, date, data FROM tickets WHERE id = ?").get(tid) as { job_id: number | null; date: string; data: string } | undefined;
  if (!t?.job_id) return;
  let addr = ""; try { addr = String(JSON.parse(t.data || "{}").address || ""); } catch { /* no address */ }
  const rows = db.prepare("SELECT f.id, f.name, f.stored, f.size, f.uploaded_by AS by FROM ticket_files f WHERE f.ticket_id = ? AND f.removed_at IS NULL AND NOT EXISTS (SELECT 1 FROM job_files j WHERE j.ticket_file_id = f.id)").all(tid) as { id: number; name: string; stored: string; size: number; by: string | null }[];
  const md = `${+t.date.slice(5, 7)}/${+t.date.slice(8, 10)}/${t.date.slice(0, 4)}`;
  for (const f of rows) {
    const from = path.join(dataDir, "ticket-files", String(tid), f.stored); if (!fs.existsSync(from)) continue;
    const dir = path.join(dataDir, "job-files", String(t.job_id)), stored = crypto.randomUUID();
    fs.mkdirSync(dir, { recursive: true }); fs.copyFileSync(from, path.join(dir, stored));
    db.prepare("INSERT INTO job_files (job_id, name, stored, category, description, size, uploaded_by, ticket_file_id) VALUES (?, ?, ?, 'Field ticket', ?, ?, ?, ?)")
      .run(t.job_id, f.name, stored, `Field ticket ${md}${addr ? " · " + addr : ""}`.slice(0, 300), f.size, f.by || by, f.id);
  }
  db.prepare("UPDATE job_files SET removed_at = datetime('now'), removed_by = ? WHERE removed_at IS NULL AND ticket_file_id IN (SELECT id FROM ticket_files WHERE ticket_id = ? AND removed_at IS NOT NULL)").run(by, tid);
}
// the photos put on field tickets before they went to the job's Files too
for (const r of db.prepare("SELECT DISTINCT ticket_id AS t FROM ticket_files WHERE removed_at IS NULL").all() as { t: number }[]) { try { ticketFilesToJob(r.t, "Dashboard update"); } catch (e) { console.error(e); } }
dashRouter.use("/ticket-docs", ticketDocs);
/** Download reports (reportExport.ts, the owner 2026-11-16): this field ticket's PDF (ticketPdf.ts) and its files, for a folder of its own */
export function ticketReport(id: number, by: string) {
  const t = db.prepare("SELECT t.id, t.date, t.start_min, t.end_min, t.crew, t.data, t.approved_by, t.approved_at, j.job_number, j.description FROM tickets t LEFT JOIN jobs j ON j.id = t.job_id WHERE t.id = ?").get(id) as Parameters<typeof ticketPdf>[0] | undefined;
  if (!t) return null;
  const files = ticketDocsOf(id);
  return { doc: ticketPdf(t, files, by), pdfName: `Field ticket ${t.date || ""} ${t.job_number || ""}`.trim() + ".pdf", files }; // (the name is made safe in reportExport.ts)
}

// ---------- jobs, customers, employees ----------
dashRouter.put("/jobs/:jobNumber", wrap((req) => {
  const c = ctxOf(req); needPage(c, "jobs", "edit");
  const jobNumber = String(req.params.jobNumber).trim();
  if (!jobNumber) throw new HttpError(400, "Job number is required");
  const b = req.body ?? {};
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  let sid: number | null | undefined;
  if (typeof b.company === "string") {
    if (!b.company) sid = null;
    else { const s = db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(b.company) as { id: number } | undefined; if (!s) throw new HttpError(400, "Unknown company"); sid = s.id; }
  }
  const existing = db.prepare("SELECT id, subsidiary_id, cust FROM jobs WHERE job_number = ?").get(jobNumber) as { id: number; subsidiary_id: number | null; cust: string | null } | undefined;
  if (existing && !inScope(c, existing.subsidiary_id, jobNumber, existing.cust)) throw new HttpError(403, "That job is outside your company or job codes");
  if (sid !== undefined && !inScope(c, sid, jobNumber, typeof b.cust === "string" ? b.cust.trim() : existing?.cust)) throw new HttpError(403, "You can only use your own company and job codes");
  if (!existing) {
    if (sid == null) throw new HttpError(400, "Pick a company for the new job");
    db.prepare("INSERT INTO jobs (job_number, description, active, subsidiary_id, contract, contact, afe, cust, status, notes) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)")
      .run(jobNumber, str(b.desc), sid, str(b.contract) || null, str(b.contact) || null, str(b.afe) || null, str(b.cust) || null, str(b.status) || null, str(b.notes) || null);
  } else {
    const was = db.prepare("SELECT status, contract FROM jobs WHERE job_number = ?").get(jobNumber) as { status: string | null; contract: string | null };
    const contract = !seesMoney(c.w) && moneyText(was.contract) ? was.contract : str(b.contract) || null; // they never saw it, so they can't change it
    db.prepare("UPDATE jobs SET description = ?, contract = ?, contact = ?, afe = ?, cust = ?, status = ?, notes = ?, subsidiary_id = ? WHERE job_number = ?")
      .run(str(b.desc), contract, str(b.contact) || null, str(b.afe) || null, str(b.cust) || null, str(b.status) || null, str(b.notes) || null,
        sid === undefined ? (db.prepare("SELECT subsidiary_id FROM jobs WHERE job_number = ?").get(jobNumber) as { subsidiary_id: number | null }).subsidiary_id : sid, jobNumber);
    // choosing Closed or Open in the edit form closes or reopens the job just like the Close job button
    if (str(b.status) === "closed" && was.status !== "closed") db.prepare("UPDATE jobs SET active = 0, closed_at = datetime('now'), closed_by = ? WHERE job_number = ?").run(c.name, jobNumber);
    else if (str(b.status) !== "closed" && was.status === "closed") db.prepare("UPDATE jobs SET active = 1, closed_at = NULL, closed_by = NULL WHERE job_number = ?").run(jobNumber);
  }
  return { ok: true };
}));

/* Close (archive) or reopen jobs. A closed job keeps all its time and files, but it no longer shows in Time Entry or in employees' lists. */
function setClosed(nums: string[], close: boolean, who: string): number {
  const upd = close
    ? db.prepare("UPDATE jobs SET status = 'closed', active = 0, closed_at = datetime('now'), closed_by = ? WHERE job_number = ? AND COALESCE(status, '') <> 'closed'")
    : db.prepare("UPDATE jobs SET status = 'open', active = 1, closed_at = NULL, closed_by = NULL WHERE job_number = ? AND COALESCE(status, '') = 'closed'");
  let n = 0;
  for (const num of nums) n += Number((close ? upd.run(who, num) : upd.run(num)).changes);
  return n;
}
/** The Jobs map: a point for each job this login can see (from the address in its description), today's lineup crews, and a pass for
    the map pictures (see maps.ts). The page filters the jobs itself. */
dashRouter.get("/jobs-map", wrap((req) => {
  const c = ctxOf(req); needPage(c, "jobs");
  if (!mapsOn()) return { on: false };
  const jobs = visibleJobs(c, companyFilter(c, req.query.company));
  const p = jobPoints(jobs);
  if (p.waiting.length || p.lineup.crews.some((x) => x.waiting)) void geocodePermits(); // look the new ones up now
  if (!can(c.w, "lineup")) p.lineup.crews = []; // today's crews are Lineup's
  return { on: true, pass: tilePass(c.id), ...p };
}));

/* Delete jobs for good (the office, while leak-sheet jobs are being worked out; the user asked 2026-11-04). A job with time, tickets,
   invoices or billing marks is left alone (deleting it would change payroll and billing). Gone with the job: its time-entry notes and
   its Job files (the files too). Permits made from its leak sheet go too when asked (to Deleted permits, like any deleted permit);
   other permits, the Document Inbox and standing per diem just lose the link. deleted_jobs keeps a record of each. */
dashRouter.post("/jobs-delete", wrap((req) => {
  const c = ctxOf(req); needPage(c, "jobs", "edit");
  if (c.kind !== "admin") throw new HttpError(403, "Deleting jobs is for the office (every company)");
  const nums = Array.isArray(req.body?.jobNumbers) ? [...new Set((req.body.jobNumbers as unknown[]).map((x) => String(x).trim()).filter(Boolean))].slice(0, 2000) : [];
  if (!nums.length) throw new HttpError(400, "Pick the jobs first");
  const withPermits = req.body?.permits === true, deleted: string[] = [], refused: { job: string; why: string }[] = [], dirs: string[] = [];
  const count = (sql: string, ...v: (string | number)[]) => (db.prepare(sql).get(...v) as { n: number }).n;
  db.exec("BEGIN");
  try {
    for (const n of nums) {
      const j = db.prepare("SELECT * FROM jobs WHERE job_number = ?").get(n) as { id: number; job_number: string } | undefined;
      if (!j) continue;
      const why = [[count("SELECT COUNT(*) AS n FROM time_entries WHERE job_id = ? OR orig_job_id = ?", j.id, j.id), "time entries"],
        [count("SELECT COUNT(*) AS n FROM tickets WHERE job_id = ?", j.id), "tickets"], [count("SELECT COUNT(*) AS n FROM invoices WHERE job_number = ?", n), "invoices"],
        [count("SELECT COUNT(*) AS n FROM billing_marks WHERE job_number = ?", n), "billing marks"]].filter(([k]) => Number(k) > 0).map(([k, t]) => `${k} ${t}`);
      if (why.length) { refused.push({ job: n, why: `has ${why.join(", ")}` }); continue; }
      const files = db.prepare("SELECT * FROM job_files WHERE job_id = ?").all(j.id), notes = db.prepare("SELECT * FROM entry_notes WHERE job_id = ?").all(j.id);
      const permits = withPermits ? db.prepare("SELECT * FROM permits WHERE job_no = ? AND sources = 'Leak sheet'").all(n) as unknown as { id: number }[] : [];
      for (const p of permits) {
        db.prepare("INSERT INTO deleted_permits (permit_id, snapshot, deleted_by) VALUES (?, ?, ?)").run(p.id, JSON.stringify({ permit: p, files: db.prepare("SELECT * FROM permit_files WHERE permit_id = ?").all(p.id) }), c.name);
        db.prepare("DELETE FROM permit_files WHERE permit_id = ?").run(p.id); db.prepare("DELETE FROM permits WHERE id = ?").run(p.id);
      }
      db.prepare("INSERT INTO deleted_jobs (job_number, snapshot, deleted_by) VALUES (?, ?, ?)").run(n, JSON.stringify({ job: j, files: files.length, notes: notes.length, permits: permits.map((p) => p.id) }), c.name);
      db.prepare("UPDATE permits SET job_no = '' WHERE job_no = ?").run(n);
      db.prepare("UPDATE inbox_docs SET job_id = NULL WHERE job_id = ?").run(j.id);
      db.prepare("UPDATE per_diem_standing SET job_number = NULL WHERE job_number = ?").run(n);
      db.prepare("DELETE FROM entry_notes WHERE job_id = ?").run(j.id);
      db.prepare("DELETE FROM job_files WHERE job_id = ?").run(j.id);
      db.prepare("DELETE FROM jobs WHERE id = ?").run(j.id);
      dirs.push(path.join(dataDir, "job-files", String(j.id))); deleted.push(n);
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); // the files go once the database no longer has them
  if (deleted.length) console.log(`Jobs deleted by ${c.name}: ${deleted.join(", ")}`);
  return { ok: true, deleted, refused };
}));

dashRouter.post("/jobs-close", wrap((req) => {
  const c = ctxOf(req); needPage(c, "jobs", "edit");
  const nums = req.body?.jobNumbers, close = req.body?.reopen !== true;
  if (!Array.isArray(nums) || !nums.length || nums.length > 5000 || !nums.every((x: unknown) => typeof x === "string" && x.length < 60)) throw new HttpError(400, "Pick the jobs first");
  if (c.kind !== "admin") for (const n of nums as string[]) { const j = db.prepare("SELECT subsidiary_id, cust FROM jobs WHERE job_number = ?").get(n) as { subsidiary_id: number | null; cust: string | null } | undefined; if (j && !inScope(c, j.subsidiary_id, n, j.cust)) throw new HttpError(403, `${n} is outside your company or job codes`); }
  db.exec("BEGIN IMMEDIATE");
  try { const changed = setClosed([...new Set<string>(nums)], close, c.name); db.exec("COMMIT"); return { ok: true, changed }; }
  catch (e) { db.exec("ROLLBACK"); throw e; }
}));

dashRouter.put("/customers/:code", wrap((req) => {
  const c = ctxOf(req); needPage(c, "customers", "edit");
  const code = String(req.params.code); const b = req.body ?? {};
  const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  if (typeof b.parent === "string") { // an area of another customer (or "" for its own customer)
    const p = b.parent.trim();
    if (p && !db.prepare("SELECT 1 AS x FROM customers WHERE code = ?").get(p)) throw new HttpError(400, "Pick the customer or area it belongs under");
    if (p && (p === code || customerChain(p).some((x) => x.code === code))) throw new HttpError(400, `${p} is inside ${code}, so ${code} can't go under it`);
    db.prepare("INSERT INTO customers (code) VALUES (?) ON CONFLICT(code) DO NOTHING").run(code);
    db.prepare("UPDATE customers SET parent = ? WHERE code = ?").run(p || null, code);
  }
  db.prepare("INSERT INTO customers (code, name, contact, phone, email, address, notes) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(code) DO UPDATE SET name = excluded.name, contact = excluded.contact, phone = excluded.phone, email = excluded.email, address = excluded.address, notes = excluded.notes")
    .run(code, s(b.name), s(b.contact), s(b.phone), s(b.email), s(b.address), s(b.notes));
  return { ok: true };
}));

/** Their trucks and equipment on the Employee page: the Fleet assets Tenna has assigned to their employee number now, and the ones they had
    before (the assignment history from the Tenna reports, newest first). Anyone who can open that employee's page sees it. */
dashRouter.get("/employees/:id/fleet", wrap((req) => {
  const c = ctxOf(req); needPage(c, "employees"); needPage(c, "fleet"); // the trucks card is Fleet's (the owner, 2026-11-11: "people only can see what they have access to")
  const u = db.prepare("SELECT id, external_id AS ext, subsidiary_id AS sub FROM users WHERE id = ?").get(Number(req.params.id)) as { id: number; ext: string | null; sub: number | null } | undefined;
  if (!u) throw new HttpError(404, "Employee not found");
  if (c.kind === "employee" ? u.id !== c.id : c.kind === "super" ? u.sub !== c.scopeCompany : false) throw new HttpError(403, "That employee is outside your company");
  const no = String(u.ext ?? "").trim(); if (!no) return { now: [], before: [], noNumber: true };
  const now = db.prepare(`SELECT id, ref, name, category, sub1, plate, COALESCE(office_status, status) AS status, COALESCE(office_assign_at, assigned_at) AS since FROM fleet_assets WHERE (CASE WHEN office_emp_no IS NOT NULL THEN NULLIF(office_emp_no, '-') ELSE emp_no END) = ? AND COALESCE(office_status, status, '') NOT IN ('Totaled', 'Stolen', 'Sold', 'Disposed', 'Lease Returned') ORDER BY ref`).all(no);
  const before = db.prepare(`SELECT a.id, a.ref, a.name, a.category, a.plate, f.start_at AS start, f.end_at AS end FROM fleet_assignments f JOIN fleet_assets a ON a.id = f.asset_id
    WHERE f.emp_no = ? AND f.end_at IS NOT NULL ORDER BY f.end_at DESC LIMIT 15`).all(no);
  return { now, before };
}));

/** Change an employee: name, employee number, company, rank, start date, and whether they are active (a terminated person's login is off too).
 *  A login limited to one company can change its own people but not move them to another company. */
dashRouter.put("/employees/:id", wrap((req) => {
  const c = ctxOf(req); needPage(c, "employees", "edit");
  const uid = Number(req.params.id), b = req.body ?? {};
  const u = db.prepare("SELECT id, subsidiary_id AS sub, merged_into AS merged, role, architect, active FROM users WHERE id = ?").get(uid) as { id: number; sub: number | null; merged: number | null; role: string; architect: number; active: number } | undefined;
  if (!u || u.merged) throw new HttpError(404, "Employee not found");
  /* the check-up (2026-11-17): only the Architect changes the Architect's record, or dismisses / moves a full-access login (anyone else
     could otherwise switch the owner off, or take a full-access login away from its company) */
  const arch = isArchitect(c.id);
  if (u.architect && !arch && uid !== c.id) throw new HttpError(403, "Only the Architect changes the Architect's record");
  const name = typeof b.name === "string" ? b.name.replace(/\s+/g, " ").trim().slice(0, 80) : "";
  if (!name) throw new HttpError(400, "A name is required");
  const sub = db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(String(b.company ?? "")) as { id: number } | undefined;
  if (!sub) throw new HttpError(400, "Pick a company");
  if (c.kind !== "admin" && (u.sub !== c.scopeCompany || sub.id !== c.scopeCompany)) throw new HttpError(403, "You can only change people in your own company, and only an office login can move someone to another company");
  const ext = typeof b.ext === "string" ? b.ext.trim().slice(0, 20) : "";
  if (ext && db.prepare("SELECT 1 AS x FROM users WHERE external_id = ? AND id <> ? AND merged_into IS NULL").get(ext, uid)) throw new HttpError(409, `Someone else already has employee #${ext}`);
  const start = typeof b.start === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.start) ? b.start : null;
  const active = b.active === false ? 0 : 1;
  if (!active && uid === c.id) throw new HttpError(400, "You cannot mark yourself dismissed");
  if (u.role === "admin" && !arch && uid !== c.id && (active !== u.active || sub.id !== u.sub))
    throw new HttpError(403, "This is a full-access login: only the Architect dismisses it or moves it to another company");
  const rank = typeof b.rank === "string" ? b.rank.trim().toUpperCase().slice(0, 30) || null : null;
  const was = db.prepare("SELECT active, areas FROM users WHERE id = ?").get(uid) as { active: number; areas: string | null };
  db.prepare("UPDATE users SET name = ?, external_id = ?, subsidiary_id = ?, rank = ?, start_date = ?, active = ? WHERE id = ?").run(name, ext || null, sub.id, rank, start, active, uid);
  if (typeof b.isn === "string") db.prepare("UPDATE users SET isn = ? WHERE id = ?").run(b.isn.replace(/\s+/g, " ").trim().slice(0, 40) || null, uid); // the OQs page's wins when it has one
  syncIsnQuiet("employee changed");
  if (!!was.active !== !!active) logAccess(c, uid, active ? "Back on as an employee (Employees page)" : "Dismissed (Employees page)", active ? "" : "their login is off too");
  db.prepare("UPDATE users SET dismissed_at = CASE WHEN active = 0 THEN COALESCE(dismissed_at, ?) ELSE NULL END WHERE id = ?").run(centralToday(), uid);
  // areas decide what a superintendent sees on the Lineup and Permits, so only an office login (every company) changes them
  if (b.areas !== undefined && c.kind === "admin") {
    const areas = splitAreas(Array.isArray(b.areas) ? b.areas.join(",") : b.areas).join(",");
    db.prepare("UPDATE users SET areas = ? WHERE id = ?").run(areas, uid);
    if ((was.areas || "") !== areas) logAccess(c, uid, "Areas changed (Employees page)", `${was.areas || "none"} → ${areas || "none"}`);
  }
  // salaried takes them off Payroll Approval, so it's the office's (every company) to change
  if (typeof b.salaried === "boolean" && c.kind === "admin") db.prepare("UPDATE users SET salaried = ? WHERE id = ?").run(b.salaried ? 1 : 0, uid);
  return { ok: true };
}));

/** The areas in use: from the Lineup, permits, the crew list and people's areas, for the area pickers. */
dashRouter.get("/areas", wrap((req) => {
  ctxOf(req);
  const out = new Set<string>(["D01", "D02", "D03", "D04", "D05", "D06", "DRL"]);
  for (const r of db.prepare("SELECT DISTINCT area FROM lineup_sections WHERE area <> '' AND date >= date('now', '-120 day') UNION SELECT DISTINCT area FROM permits WHERE area <> '' UNION SELECT DISTINCT area FROM crew_defs WHERE area IS NOT NULL AND area <> ''").all() as unknown as { area: string }[]) out.add(r.area.toUpperCase());
  for (const r of db.prepare("SELECT areas FROM users WHERE areas <> ''").all() as unknown as { areas: string }[]) splitAreas(r.areas).forEach((a) => out.add(a));
  return [...out].filter((a) => /^[A-Z0-9-]{2,12}$/.test(a)).sort();
}));

/** Mark several people salaried (or not). Office logins only. */
dashRouter.post("/employees-salaried", wrap((req) => {
  const c = ctxOf(req); needPage(c, "employees", "edit");
  if (c.kind !== "admin") throw new HttpError(403, "Only an office login (every company) can mark people salaried");
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger).slice(0, 2000);
  if (!ids.length) throw new HttpError(400, "Pick people");
  const on = req.body?.salaried === false ? 0 : 1, set = db.prepare("UPDATE users SET salaried = ? WHERE id = ? AND merged_into IS NULL AND salaried <> ?");
  let n = 0;
  db.exec("BEGIN");
  try { for (const id of ids) n += Number(set.run(on, id, on).changes); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, changed: n };
}));

/** Give several people a rank (Employees, the user asked 2026-11-05). The rank is kept as its code (FOR, SL, OP, LAB, WR...) because Payroll
    goes by the codes (the welder per diem and the Welders area). A login held to a company changes only its own company's people. */
dashRouter.post("/employees-rank", wrap((req) => {
  const c = ctxOf(req); needPage(c, "employees", "edit");
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger).slice(0, 2000);
  if (!ids.length) throw new HttpError(400, "Pick people");
  const raw = req.body?.rank, rank = raw == null || String(raw).trim() === "" ? null : String(raw).trim().toUpperCase().replace(/[^A-Z0-9 &/-]/g, "").slice(0, 30) || null;
  const own = c.kind === "admin" ? null : c.scopeCompany; if (c.kind !== "admin" && own == null) throw new HttpError(403, "Your login has no company");
  const set = db.prepare(`UPDATE users SET rank = ? WHERE id = ? AND merged_into IS NULL AND COALESCE(rank, '') <> COALESCE(?, '')${own != null ? " AND subsidiary_id = ?" : ""}`);
  let n = 0;
  db.exec("BEGIN");
  try { for (const id of ids) n += Number((own != null ? set.run(rank, id, rank, own) : set.run(rank, id, rank)).changes); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, changed: n, rank };
}));

/** Give several people an area: add it to theirs, take it off, or make it their only area. Office logins only. */
dashRouter.post("/employees-areas", wrap((req) => {
  const c = ctxOf(req); needPage(c, "employees", "edit");
  if (c.kind !== "admin") throw new HttpError(403, "Only an office login (every company) can assign areas");
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger).slice(0, 2000);
  const area = splitAreas(req.body?.area)[0] ?? "", mode = ["add", "remove", "set", "clear"].includes(req.body?.mode) ? req.body.mode : "add";
  if (!ids.length || (!area && mode !== "clear")) throw new HttpError(400, "Pick people and an area");
  const get = db.prepare("SELECT areas FROM users WHERE id = ? AND merged_into IS NULL"), set = db.prepare("UPDATE users SET areas = ? WHERE id = ?");
  let n = 0;
  db.exec("BEGIN");
  try {
    for (const id of ids) {
      const r = get.get(id) as { areas: string } | undefined; if (!r) continue;
      const cur = splitAreas(r.areas), next = mode === "clear" ? [] : mode === "set" ? [area] : mode === "remove" ? cur.filter((a) => a !== area) : [...new Set([...cur, area])];
      if (next.join(",") !== cur.join(",")) { set.run(next.join(","), id); n++; }
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, changed: n };
}));

dashRouter.post("/employees", wrap((req) => {
  const c = ctxOf(req); needPage(c, "employees", "edit");
  const { name, company, rank } = req.body ?? {};
  if (typeof name !== "string" || !name.trim()) throw new HttpError(400, "Name is required");
  const sub = db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(String(company ?? "")) as { id: number } | undefined;
  if (!sub) throw new HttpError(400, "Pick a company");
  if (c.kind !== "admin" && sub.id !== c.scopeCompany) throw new HttpError(403, "You can only add people to your own company");
  const username = uniqueUsername(name, new Set((db.prepare("SELECT username FROM users").all() as unknown as { username: string }[]).map((x) => x.username)));
  const password = crypto.randomBytes(5).toString("base64url");
  const r = db.prepare("INSERT INTO users (name, username, password_hash, role, active, subsidiary_id, rank) VALUES (?, ?, ?, 'employee', 1, ?, ?)")
    .run(name.trim(), username, hashPassword(password), sub.id, typeof rank === "string" ? rank.trim().toUpperCase() || null : null);
  return { id: Number(r.lastInsertRowid), username, password };
}));

/* Merge two employee records that are the same person: everything on the removed record moves to the kept one (time, per diem,
   special areas, crews...). An entry that is already on the kept record (same job, day and times) is dropped, with a copy kept in
   deleted_entries. The removed record stays in the database turned off, marked merged_into, so imports that still use its
   name or employee number land on the kept record. ?dry=1 only counts. */
dashRouter.post("/employees/merge", wrap((req) => {
  const c = ctxOf(req); needPage(c, "employees", "edit");
  if (c.kind !== "admin") throw new HttpError(403, "Merging needs a login that sees every company");
  const keep = Number(req.body?.keep), drop = Number(req.body?.remove), useName = req.body?.name === "remove" ? "remove" : "keep", useLogin = req.body?.login === "remove" ? "remove" : "keep";
  if (!Number.isInteger(keep) || !Number.isInteger(drop) || keep === drop) throw new HttpError(400, "Pick the two records");
  type U = { id: number; name: string; ext: string | null; rank: string | null; start: string | null; sub: number | null; role: string; merged: number | null; username: string; active: number; architect: number };
  const get = (id: number) => db.prepare("SELECT id, name, external_id AS ext, rank, start_date AS start, subsidiary_id AS sub, role, merged_into AS merged, username, active, architect FROM users WHERE id = ?").get(id) as U | undefined;
  const K = get(keep), R = get(drop);
  if (!K || !R) throw new HttpError(404, "Employee not found");
  if (K.merged || R.merged) throw new HttpError(400, "One of these was already merged");
  if (R.role === "admin") throw new HttpError(400, `${R.name} has a full-access login. Keep that record instead, or change its access on the Logins page first.`);
  if (drop === c.id) throw new HttpError(400, "You cannot merge away your own login");
  /* the check-up (2026-11-17): a merge that moves a username and password changes how someone signs in, and merging into a full-access
     record touches a login only the Architect manages, so both are the Architect's (anyone else could give a known password to an admin) */
  if (!isArchitect(c.id)) {
    if (K.role === "admin" || K.architect) throw new HttpError(403, `${K.name} has a full-access login. Only the Architect merges records into it.`);
    if (useLogin === "remove") throw new HttpError(403, `Taking ${R.name}'s login (username and password) is the Architect's to do. Keep ${K.name}'s login, or ask the Architect to merge.`);
  }
  /* Taking the removed record's login also takes its role and pages: that is an access change, so only the Architect (the owner,
     like on Logins); anyone else can merge only when it leaves the kept record's access as it is. */
  const before = accessSnap(keep), theirs = accessSnap(drop), keptCopy = accessCopy(keep); // (the home screen doesn't move over)
  const gains = useLogin === "remove" && K.role !== "admin" && theirs ? accessDiff(before, { ...theirs, home: before?.home ?? "" }) : [];
  if (gains.length && !isArchitect(c.id)) throw new HttpError(403, `Taking ${R.name}'s login would change ${K.name}'s access (${gains.join("; ")}). Only the Architect changes access: keep ${K.name}'s login, or ask the Architect to merge.`);
  const mine =db.prepare("SELECT * FROM time_entries WHERE user_id = ?").all(drop) as unknown as { id: number; job_id: number; date: string; start_time: string; end_time: string }[];
  const same = db.prepare("SELECT 1 AS x FROM time_entries WHERE user_id = ? AND job_id = ? AND date = ? AND start_time = ? AND end_time = ?");
  const dupes = mine.filter((e) => same.get(keep, e.job_id, e.date, e.start_time, e.end_time));
  const counts = {
    move: mine.length - dupes.length, dropSame: dupes.length,
    extras: (db.prepare("SELECT COUNT(*) AS n FROM per_diem_extra WHERE user_id = ?").get(drop) as { n: number }).n,
    standing: !!db.prepare("SELECT 1 AS x FROM per_diem_standing WHERE user_id = ?").get(drop),
  };
  if (req.query.dry === "1") return { dry: true, ...counts };
  db.exec("BEGIN IMMEDIATE");
  try {
    const snap = db.prepare("INSERT INTO deleted_entries (entry_id, snapshot, deleted_by) VALUES (?, ?, ?)");
    for (const e of dupes) { snap.run(e.id, JSON.stringify(e), `${c.name} (merge)`); db.prepare("DELETE FROM time_entry_equipment WHERE time_entry_id = ?").run(e.id); db.prepare("DELETE FROM time_entries WHERE id = ?").run(e.id); }
    db.prepare("UPDATE time_entries SET user_id = ? WHERE user_id = ?").run(keep, drop);
    db.prepare("UPDATE time_entries SET created_by = ? WHERE created_by = ?").run(keep, drop);
    db.prepare("UPDATE tickets SET created_by = ? WHERE created_by = ?").run(keep, drop);
    db.prepare("INSERT OR IGNORE INTO favorites (user_id, favorite_user_id) SELECT ?, favorite_user_id FROM favorites WHERE user_id = ?").run(keep, drop);
    db.prepare("INSERT OR IGNORE INTO favorites (user_id, favorite_user_id) SELECT user_id, ? FROM favorites WHERE favorite_user_id = ?").run(keep, drop);
    db.prepare("DELETE FROM favorites WHERE user_id = ? OR favorite_user_id = ? OR (user_id = ? AND favorite_user_id = ?)").run(drop, drop, keep, keep);
    if (db.prepare("SELECT 1 AS x FROM per_diem_standing WHERE user_id = ?").get(keep)) db.prepare("DELETE FROM per_diem_standing WHERE user_id = ?").run(drop);
    else db.prepare("UPDATE per_diem_standing SET user_id = ? WHERE user_id = ?").run(keep, drop);
    db.prepare("UPDATE per_diem_extra SET user_id = ? WHERE user_id = ?").run(keep, drop);
    db.prepare("INSERT OR IGNORE INTO pay_group_members (code, user_id) SELECT code, ? FROM pay_group_members WHERE user_id = ?").run(keep, drop);
    db.prepare("DELETE FROM pay_group_members WHERE user_id = ?").run(drop);
    db.prepare("UPDATE OR IGNORE crew_moves SET user_id = ? WHERE user_id = ?").run(keep, drop);
    db.prepare("DELETE FROM crew_moves WHERE user_id = ?").run(drop);
    db.prepare("UPDATE crew_defs SET user_id = ? WHERE user_id = ?").run(keep, drop);
    db.prepare("DELETE FROM dup_dismissed WHERE a = ? OR b = ?").run(drop, drop);
    // the login: the kept record keeps its own, or takes the other record's username, password and page access
    if (useLogin === "remove") {
      const r = db.prepare("SELECT username, password_hash AS h, access FROM users WHERE id = ?").get(drop) as { username: string; h: string; access: string | null };
      db.prepare("UPDATE users SET username = ? WHERE id = ?").run(`${r.username}-merged-${drop}`, drop);
      db.prepare("UPDATE users SET username = ?, password_hash = ? WHERE id = ?").run(r.username, r.h, keep);
      if (K.role !== "admin") {
        db.prepare("UPDATE users SET access = ? WHERE id = ?").run(r.access, keep);
        db.prepare("DELETE FROM user_positions WHERE user_id = ?").run(keep);
        db.prepare("UPDATE user_positions SET user_id = ? WHERE user_id = ?").run(keep, drop);
        if (!db.prepare("SELECT 1 AS x FROM scopes WHERE user_id = ?").get(keep)) db.prepare("UPDATE scopes SET user_id = ? WHERE user_id = ?").run(keep, drop);
      }
    }
    db.prepare("DELETE FROM scopes WHERE user_id = ?").run(drop);
    // the kept record fills its blanks from the removed one; an employee number moves over only if the kept record has none
    const moveExt = !K.ext && !!R.ext;
    db.prepare("UPDATE users SET name = ?, external_id = ?, rank = ?, start_date = ?, subsidiary_id = ?, active = ? WHERE id = ?") // on if either was on
      .run(useName === "remove" ? R.name : K.name, K.ext || R.ext, K.rank || R.rank, K.start || R.start, K.sub ?? R.sub, K.active || R.active ? 1 : 0, keep);
    db.prepare("UPDATE users SET active = 0, role = 'employee', position = NULL, access = NULL, merged_into = ?, external_id = ? WHERE id = ?").run(keep, moveExt ? null : R.ext, drop);
    db.prepare("DELETE FROM user_positions WHERE user_id = ?").run(drop);
    db.prepare("INSERT INTO employee_merges (kept, removed, removed_name, removed_ext, moved, dropped, by) VALUES (?, ?, ?, ?, ?, ?, ?)").run(keep, drop, R.name, R.ext, counts.move, counts.dropSame, c.name);
    if (useLogin === "remove") { keepCopy(c, keep, keptCopy, "Before taking a merged record's login"); logAccess(c, keep, "Login taken from a merged record (Employees page)", `${R.name}'s username and password`); logAccessChange(c, keep, before, "Access taken from a merged record (Employees page)"); }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, ...counts };
}));

/* The login worth keeping: a plain username (aramirez) over one with a number added (aramirez2) over a made-up one (emp4865). */
const loginRank = (u: string | null) => (!u || /^emp[0-9a-f]+x*$/.test(u) || u.includes("-merged-") ? 2 : /\d$/.test(u) ? 1 : 0);
/** Merges done before the login rule: the kept record has aramirez2 while the merged record still holds aramirez. ?dry=1 lists them; otherwise the kept
 *  record takes the original username and its password (and its page access, if the kept record has none set). */
dashRouter.post("/employees/merge-login-fix", wrap((req) => {
  const c = ctxOf(req); needPage(c, "employees", "edit");
  if (c.kind !== "admin") throw new HttpError(403, "This needs a login that sees every company");
  if (!isArchitect(c.id)) throw new HttpError(403, "Moving usernames and passwords between records is the Architect's to do"); // (the check-up, 2026-11-17)
  const rows = db.prepare(
    `SELECT m.kept, m.removed, k.name, k.username AS ku, k.role AS kr, k.access AS ka, r.username AS ru, r.password_hash AS rh, r.access AS ra
     FROM employee_merges m JOIN users k ON k.id = m.kept JOIN users r ON r.id = m.removed WHERE k.merged_into IS NULL AND r.merged_into = m.kept`
  ).all() as unknown as { kept: number; removed: number; name: string; ku: string; kr: string; ka: string | null; ru: string; rh: string; ra: string | null }[];
  const todo = rows.filter((x) => x.kr !== "admin" && loginRank(x.ru) < loginRank(x.ku));
  if (req.query.dry !== "1") {
    db.exec("BEGIN");
    try {
      const arch = isArchitect(c.id); // page access moves over only for the Architect (an access change); the username and password always
      for (const x of todo) {
        const before = accessSnap(x.kept);
        db.prepare("UPDATE users SET username = ? WHERE id = ?").run(`${x.ru}-merged-${x.removed}`, x.removed);
        db.prepare("UPDATE users SET username = ?, password_hash = ?, access = COALESCE(access, ?) WHERE id = ?").run(x.ru, x.rh, arch ? x.ra : null, x.kept);
        logAccess(c, x.kept, "Login taken from a merged record (Employees page)", `username ${x.ru}`); logAccessChange(c, x.kept, before, "Access taken from a merged record (Employees page)");
      }
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
  }
  return { dry: req.query.dry === "1", count: todo.length, list: todo.map((x) => ({ name: x.name, from: x.ku, to: x.ru })) };
}));

// ---------- superintendent access ----------
/* Names for the crews on the Crews page. A crew is found fresh each week, so its name is kept against its foreman's id. */
dashRouter.get("/crew-names", wrap((req) => {
  const c = ctxOf(req); needPage(c, "crews");
  const rows = db.prepare("SELECT key, name FROM crew_names").all() as unknown as { key: string; name: string }[];
  return { names: Object.fromEntries(rows.map((r) => [r.key, r.name])) };
}));
/* People moved by hand between crews, kept per week (a crew is found fresh each week). crewKey null puts the person back where the automatic grouping had them. */
dashRouter.get("/crew-moves", wrap((req) => {
  const c = ctxOf(req); needPage(c, "crews");
  const week = String(req.query.week ?? ""); if (!/^\d{4}-\d{2}-\d{2}$/.test(week)) throw new HttpError(400, "Pick a week");
  const rows = db.prepare("SELECT user_id AS u, crew_key AS k FROM crew_moves WHERE week = ?").all(week) as unknown as { u: number; k: string }[];
  return { moves: Object.fromEntries(rows.map((r) => [String(r.u), r.k])) };
}));
dashRouter.put("/crew-moves", wrap((req) => {
  const c = ctxOf(req); needPage(c, "crews", "edit");
  const { week, userId, crewKey } = req.body ?? {};
  if (typeof week !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(week) || !Number.isInteger(userId)) throw new HttpError(400, "Pick a week and a person");
  if (crewKey === null) db.prepare("DELETE FROM crew_moves WHERE week = ? AND user_id = ?").run(week, userId);
  else {
    if (typeof crewKey !== "string" || !(crewKey === "none" || /^[A-Za-z0-9-]{1,20}$/.test(crewKey))) throw new HttpError(400, "Unknown crew");
    db.prepare("INSERT INTO crew_moves (week, user_id, crew_key, updated_by, updated_at) VALUES (?, ?, ?, ?, datetime('now')) ON CONFLICT(week, user_id) DO UPDATE SET crew_key = excluded.crew_key, updated_by = excluded.updated_by, updated_at = excluded.updated_at").run(week, userId, crewKey, c.name);
  }
  return { ok: true };
}));
dashRouter.put("/crew-names/:key", wrap((req) => {
  const c = ctxOf(req); needPage(c, "crews", "edit");
  const key = String(req.params.key), name = typeof req.body?.name === "string" ? req.body.name.trim().slice(0, 60) : "";
  if (!/^[A-Za-z0-9-]{1,20}$/.test(key)) throw new HttpError(400, "Unknown crew");
  if (!name) db.prepare("DELETE FROM crew_names WHERE key = ?").run(key);
  else db.prepare("INSERT INTO crew_names (key, name, updated_by, updated_at) VALUES (?, ?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET name = excluded.name, updated_by = excluded.updated_by, updated_at = excluded.updated_at").run(key, name, c.name);
  return { ok: true };
}));

/* Possible duplicate employees (worked out in the browser): pairs someone marked as two different people. */
dashRouter.get("/dup-dismissed", wrap((req) => {
  const c = ctxOf(req); needPage(c, "employees");
  return { pairs: (db.prepare("SELECT a, b FROM dup_dismissed").all() as unknown as { a: number; b: number }[]).map((r) => `${r.a}|${r.b}`) };
}));
dashRouter.post("/dup-dismissed", wrap((req) => {
  const c = ctxOf(req); needPage(c, "employees", "edit");
  const x = Number(req.body?.a), y = Number(req.body?.b);
  if (!Number.isInteger(x) || !Number.isInteger(y) || x === y) throw new HttpError(400, "Pick two people");
  const [a, b] = x < y ? [x, y] : [y, x];
  if (req.body?.undo === true) db.prepare("DELETE FROM dup_dismissed WHERE a = ? AND b = ?").run(a, b);
  else db.prepare("INSERT OR IGNORE INTO dup_dismissed (a, b, by) VALUES (?, ?, ?)").run(a, b, c.name);
  return { ok: true };
}));

/* (The Access page and its /access routes were folded into Logins, 2026-11-10: Logins sets the same company + job codes.) */

// ---------- logins: who is an admin, a superintendent or a regular employee (admins only) ----------
type LoginRow = { id: number; name: string; username: string; empNo: string | null; rank: string | null; role: string; position: string | null; active: number; company: string | null; scopeCompany: string | null; codes: string | null; access: string | null; subsidiary_id: number | null };
/** The same rules as access.ts whoIs, for any login (turned off ones too). */
const grantsView = (uid: number) => grantsOf(uid).map((g) => ({ company: (db.prepare("SELECT name FROM subsidiaries WHERE id = ?").get(g.c) as { name: string } | undefined)?.name ?? "", pages: g.pages }));
function accessOfRow(r: LoginRow) { return { ...accessOfRow0(r), grants: grantsView(r.id) }; }
function accessOfRow0(r: LoginRow) {
  if (r.role === "admin") { // full access; fullCos = only in those companies
    const fc = fullCosOf({ full_cos: (r as { fullCos?: string | null }).fullCos, own_co: (r as { ownCo?: number | null }).ownCo, subsidiary_id: r.subsidiary_id });
    return { full: true, pm: r.position === "PM", fullCos: fc.map((id) => (db.prepare("SELECT name FROM subsidiaries WHERE id = ?").get(id) as { name: string } | undefined)?.name ?? "").filter(Boolean), pages: {}, limit: "none" as const };
  }
  const saved = savedAccess(r), pos = saved?.positions?.length ? saved.positions.map((p) => ({ id: p.id, name: p.name })) : null;
  const pages = saved ? saved.pages : r.codes != null ? SUPER_DEFAULT : employeePages();
  if (saved?.limit === "companies") return { full: false, pm: r.position === "PM", pages, limit: "companies" as const, saved: true, mva: !!saved.mva, pos, companies: (saved.companies ?? []).map((id) => (db.prepare("SELECT name FROM subsidiaries WHERE id = ?").get(id) as { name: string } | undefined)?.name).filter(Boolean) };
  let limit = saved ? saved.limit : r.codes != null ? "company" : "own"; if (limit === "company" && r.codes == null && !(pos && r.company)) limit = "own";
  return { full: false, pm: r.position === "PM", pages, limit, saved: !!saved, mva: !!saved?.mva, pos };
}
const kindOf = (r: LoginRow) => (r.role === "admin" ? (r.position === "PM" ? "pm" : "admin") : r.codes != null ? "super" : "employee");
dashRouter.get("/logins", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const rows = db.prepare(
    `SELECT u.id, u.architect, u.name, u.username, u.external_id AS empNo, u.rank, u.areas, u.home, u.role, u.position, u.own_co AS ownCo, u.full_cos AS fullCos, u.active, u.access, u.subsidiary_id, u.mfa_on, u.mfa_at, u.locked_until, u.ms_email, u.ms_only, u.login_off, u.login_off_by, u.login_off_at, s.name AS company, ss.name AS scopeCompany, sc.codes
     FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id LEFT JOIN scopes sc ON sc.user_id = u.id LEFT JOIN subsidiaries ss ON ss.id = sc.subsidiary_id
     WHERE u.merged_into IS NULL ORDER BY u.active DESC, u.name`
  ).all() as unknown as LoginRow[];
  // the drillers (Payroll's Drilling list), for "Tick the drillers" (the user asked 2026-11-09 to set their access together)
  const drl = new Set((db.prepare("SELECT user_id AS u FROM pay_group_members WHERE upper(code) = 'DRL'").all() as { u: number }[]).map((x) => x.u));
  return rows.map((r) => ({ id: r.id, architect: !!(r as unknown as { architect: number }).architect, name: r.name, username: r.username, empNo: r.empNo, rank: r.rank || "", drl: drl.has(r.id), areas: splitAreas((r as unknown as { areas: string }).areas), home: (r as unknown as { home: string }).home || "", company: r.company, active: !!r.active, kind: kindOf(r), self: r.id === c.id,
    scopeCompany: r.scopeCompany, codes: r.codes ? JSON.parse(r.codes) : [], access: accessOfRow(r),
    mfa: !!(r as unknown as { mfa_on: number }).mfa_on, mfaAt: (r as unknown as { mfa_at: string | null }).mfa_at, locked: lockedFor(r as unknown as { locked_until: string | null }),
    msEmail: (r as unknown as { ms_email: string | null }).ms_email || "", msOnly: !!(r as unknown as { ms_only: number }).ms_only,
    loginOff: !!(r as unknown as { login_off: number }).login_off, loginOffBy: (r as unknown as { login_off_by: string | null }).login_off_by || "", loginOffAt: (r as unknown as { login_off_at: string | null }).login_off_at || "" }));
}));
/* ---- Access clean-up (the owner, 2026-11-11: "How could we clean up the access/login problem? ... start"; then "I want to make it as
   simple as possible while still being able to give proper access"). The plan: every login has ONE role (a position: the pages it opens
   and changes, and whose data) plus its own company and areas when the role is held to a company. Full access stays its own choice.
   cleanupPlan() is shared by the before-and-after (GET) and the switch-over (POST /apply): people are grouped by exactly what they can
   open and whose data they see; a group that matches a position keeps it; any other group would be a new role. The switch-over puts each
   person who has pages ticked by hand, is in two or more positions, or still has the old superintendent default into one role, checks that
   what they can open and whose data they see is exactly the same afterwards (anyone who isn't is left as they were), and keeps what they
   had so it can be put back (POST /undo). ---- */
type CuCfg = { pages: Record<string, Level>; limit: string; companies: number[]; mva: boolean; wholeCo: boolean };
const cuSig = (pages: Record<string, Level>) => PAGE_IDS.filter((p) => pages[p]).map((p) => `${p}:${pages[p]}`).join(",");
const cuKey = (c: CuCfg) => JSON.stringify([cuSig(c.pages), c.limit, [...c.companies].sort((a, b) => a - b), c.mva, c.wholeCo]);
const cuPosCfg = (p: Position): CuCfg => { const x = combine([p], null) as { pages: Record<string, Level>; limit: string; companies?: number[]; mva?: boolean; wholeCo?: boolean }; return { pages: x.pages, limit: x.limit, companies: x.companies ?? [], mva: !!x.mva, wholeCo: !!x.wholeCo }; };
/** what a (non full access) login can open and whose data it sees, as saved: its positions, its own boxes, or the old defaults */
function cuPersonCfg(u: { id: number; access: string | null; subsidiary_id: number | null }): CuCfg {
  const saved = savedAccess(u) as (ReturnType<typeof savedAccess> & { wholeCo?: boolean; ownCo?: boolean }) | null;
  if (saved) { // as whoIs reads it: "only their own company" ticked by hand is their whole company; a company limit with no company is their own time
    const byHand = !saved.positions, wholeCo = !!saved.wholeCo || (byHand && !!saved.ownCo);
    let limit: string = wholeCo ? "company" : saved.limit;
    if (limit === "company") {
      const scope = !!db.prepare("SELECT 1 AS x FROM scopes WHERE user_id = ?").get(u.id);
      const hasCo = wholeCo ? u.subsidiary_id != null : byHand ? scope : scope || u.subsidiary_id != null; // (whoIsSaved)
      if (!hasCo) limit = "own";
    }
    return { pages: saved.pages, limit, companies: saved.companies ?? [], mva: !!saved.mva, wholeCo: limit === "company" && wholeCo };
  }
  const sc = db.prepare("SELECT 1 AS x FROM scopes WHERE user_id = ?").get(u.id);
  return sc ? { pages: { ...SUPER_DEFAULT }, limit: "company", companies: [], mva: false, wholeCo: false } : { pages: employeePages(), limit: "own", companies: [], mva: false, wholeCo: false };
}
const cuEmployee = () => cuKey({ pages: employeePages(), limit: "own", companies: [], mva: false, wholeCo: false });
function cleanupPlan() {
  const coName = new Map((db.prepare("SELECT id, name FROM subsidiaries").all() as { id: number; name: string }[]).map((s) => [s.id, s.name]));
  const inv = new Set(invoiceUsers()), pos = positions(), posKey = new Map(pos.map((p) => [p.id, cuKey(cuPosCfg(p))]));
  const FULL = Object.fromEntries(PAGE_IDS.map((p) => [p, "edit"])) as Record<string, Level>;
  type Row = { id: number; name: string; ext: string | null; role: string; position: string | null; subsidiary_id: number | null; access: string | null; areas: string | null; own_co: number | null; full_cos: string | null; architect: number; scCo: number | null; scCodes: string | null; rank: string | null };
  const rows = db.prepare(`SELECT u.id, u.name, u.external_id AS ext, u.role, u.position, u.subsidiary_id, u.access, u.areas, u.own_co, u.full_cos, u.architect, u.rank, sc.subsidiary_id AS scCo, sc.codes AS scCodes
     FROM users u LEFT JOIN scopes sc ON sc.user_id = u.id WHERE u.active = 1 AND COALESCE(u.login_off, 0) = 0 AND u.merged_into IS NULL ORDER BY u.name`).all() as unknown as Row[];
  let plainEmployees = 0;
  const reachText = (cfg: CuCfg, u: Row) => cfg.limit === "none" ? "All companies" : cfg.limit === "companies" ? cfg.companies.map((id) => coName.get(id) ?? "?").join(", ")
    : cfg.limit === "company" ? `${coName.get(u.scCo ?? u.subsidiary_id ?? -1) ?? "Their company"}${cfg.wholeCo ? " (whole company)" : ""}` : "Their own time only";
  const people = rows.flatMap((u) => {
    const notes: string[] = [], decide: string[] = [], ps = positionsOf(u.id);
    const areas = splitAreas(u.areas), codes = u.scCodes ? (JSON.parse(u.scCodes) as string[]).map((x) => String(x).toUpperCase()) : [];
    let cfg: CuCfg, reach: string, today: string, key: string, kind: "full" | "role" | "move";
    if (u.role === "admin") {
      const fc = fullCosOf(u); cfg = { pages: FULL, limit: "none", companies: [], mva: false, wholeCo: false }; key = "full"; kind = "full";
      today = u.position === "PM" ? "Full access (project manager)" : "Full access";
      reach = fc.length ? fc.map((id) => coName.get(id) ?? "?").join(", ") : "All companies";
      if (fc.length) notes.push("full access in these companies only");
    } else {
      const hasSaved = !!savedAccess(u);
      if (!hasSaved && u.scCo == null) { plainEmployees++; return []; } // never set: an employee who sees their own time (counted, not listed)
      cfg = cuPersonCfg(u); key = cuKey(cfg); reach = reachText(cfg, u);
      today = ps.length ? ps.map((p) => p.name).join(" + ") : hasSaved ? "Pages ticked by hand" : "Superintendent (the old default)";
      kind = ps.length === 1 && posKey.get(ps[0].id) === key ? "role" : "move";
      if (ps.length > 1) decide.push(`In ${ps.length} positions at once (${ps.map((p) => p.name).join(" + ")}): their pages are merged. The switch-over makes that mix one role.`);
    }
    if (cfg.mva) notes.push("incident reports: car accidents (MVA) only");
    const ar = [...new Set([...codes, ...areas])];
    if (u.role !== "admin" && codes.length && areas.length && [...codes].sort().join() !== [...areas].sort().join())
      decide.push(`Areas are set in two places and don't match: Logins says ${codes.join(", ")}, Employees says ${areas.join(", ")}. Logins decides what they see; set one list for them.`);
    const G = u.role === "admin" ? [] : grantsOf(u.id);
    if (G.length) decide.push(`Extra pages in another company: ${G.map((g) => `${coName.get(g.c) ?? "?"}: ${Object.keys(g.pages).map((p) => PAGE_LABEL[p] ?? p).join(", ")}`).join("; ")}. The simple setup has no per-person extras: give them a role that includes these pages, or take it off.`);
    if (inv.has(u.id)) notes.push("opens Invoices (a separate list)");
    if (u.architect) notes.push("the Architect");
    if (u.role !== "admin" && cfg.pages.boreapprove) notes.push("approves bore logs");
    const own = ps.length === 1 && posKey.get(ps[0].id) === key ? ps[0] : null;
    return [{ id: u.id, name: u.name, ext: u.ext || "", rank: u.rank || "", today, cfg, key, kind, own: own ? own.id : null, multi: ps.length > 1, reach, areas: ar, notes, decide }];
  });
  // groups: the same pages and data; people in a position that already gives exactly that stay with it (two positions can match)
  const gkey = (p: (typeof people)[number]) => p.key + "|" + (p.own ?? "");
  const groups = new Map<string, typeof people>(); for (const p of people) (groups.get(gkey(p)) ?? groups.set(gkey(p), []).get(gkey(p))!).push(p);
  const diff = (a: Record<string, Level>, b: Record<string, Level>) => {
    const gain: string[] = [], lose: string[] = [];
    for (const k of PAGE_IDS) { const x = a[k], y = b[k]; if (x === y) continue;
      if (!x) gain.push(`${PAGE_LABEL[k] ?? k}${y === "edit" ? " (change)" : ""}`); else if (!y) lose.push(PAGE_LABEL[k] ?? k);
      else if (y === "edit") gain.push(`change ${PAGE_LABEL[k] ?? k}`); else lose.push(`changing ${PAGE_LABEL[k] ?? k}`); }
    return { gain, lose };
  };
  let n = 0;
  const roles = [...groups.values()].map((g) => {
    const p0 = g[0];
    const match = p0.key === "full" ? { id: 0, name: "Full access" } : p0.own ? pos.find((p) => p.id === p0.own)! : pos.find((p) => posKey.get(p.id) === p0.key) ?? (p0.key === cuEmployee() ? { id: -1, name: "Employee (their own time)" } : null);
    const near = match ? null : pos.map((r) => ({ name: r.name, ...diff(p0.cfg.pages, r.pages) })).sort((a, b) => a.gain.length + a.lose.length - (b.gain.length + b.lose.length))[0] ?? null;
    return { key: p0.key, name: match ? match.name : `New role ${String.fromCharCode(65 + n++)}`, posId: match && match.id > 0 ? match.id : null, existing: !!match, from: [...new Set(g.map((x) => x.today))],
      pages: PAGE_IDS.filter((k) => p0.cfg.pages[k]).map((k) => ({ id: k, label: PAGE_LABEL[k] ?? k, edit: p0.cfg.pages[k] === "edit" })), mva: p0.cfg.mva,
      reach: p0.cfg.limit === "none" ? "every company" : p0.cfg.limit === "own" ? "their own time" : p0.cfg.limit === "companies" ? p0.cfg.companies.map((id) => coName.get(id) ?? "?").join(", ") : p0.cfg.wholeCo ? "their whole company" : "their company and areas",
      cfg: p0.cfg, people: g.map((x) => x.id), moving: g.filter((x) => x.kind === "move").length, near: near && near.gain.length + near.lose.length <= 4 ? near : null };
  }).sort((a, b) => Number(b.existing) - Number(a.existing) || b.people.length - a.people.length);
  const roleOf = new Map<number, string>(); for (const r of roles) for (const id of r.people) roleOf.set(id, r.name);
  const findings: string[] = [];
  for (let i = 0; i < pos.length; i++) for (let j = i + 1; j < pos.length; j++)
    if (posKey.get(pos[i].id) === posKey.get(pos[j].id)) findings.push(`${pos[i].name} and ${pos[j].name} open exactly the same pages and see the same data.`);
  const inPos = new Set((db.prepare("SELECT DISTINCT pos_id AS p FROM user_positions").all() as { p: number }[]).map((x) => x.p));
  for (const p of pos) if (!inPos.has(p.id)) findings.push(`Nobody is in ${p.name}. It could be deleted, or kept for later.`);
  return { people, roles, roleOf, findings, plainEmployees };
}
const cuUndo = () => { const r = db.prepare("SELECT value FROM meta WHERE key = 'access_cleanup_undo'").get() as { value: string } | undefined; try { return r ? JSON.parse(r.value) as { at: string; by: string; people: { id: number; name: string; positions: number[]; access: string | null }[]; created: number[] } : null; } catch { return null; } };

dashRouter.get("/access-cleanup", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const { people, roles, roleOf, findings, plainEmployees } = cleanupPlan(), u = cuUndo();
  return {
    summary: { logins: people.length, plainEmployees, roles: roles.length, existing: roles.filter((r) => r.existing).length, newRoles: roles.filter((r) => !r.existing).length,
      moving: people.filter((p) => p.kind === "move").length, decide: people.filter((p) => p.decide.length).length,
      sources: { full: people.filter((p) => p.kind === "full").length, byHand: people.filter((p) => p.today === "Pages ticked by hand").length, multi: people.filter((p) => p.multi).length } },
    roles: roles.map(({ cfg: _c, ...r }) => r), findings, undo: u ? { at: u.at, by: u.by, people: u.people.length, created: u.created.length } : null,
    people: people.map(({ cfg: _c, key: _k, own: _o, ...p }) => ({ ...p, role: roleOf.get(p.id) || "" })),
  };
}));
/** The switch-over: everyone who isn't in exactly one role goes into one ({names: {roleKey: name}} names the new roles). Nobody's access
    changes: each person is checked before and after, and left as they were if anything differs. */
dashRouter.post("/access-cleanup/apply", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  if (cuUndo()) throw new HttpError(409, "The switch-over was already done. Put it back first, or keep it.");
  const names = (req.body?.names && typeof req.body.names === "object" ? req.body.names : {}) as Record<string, unknown>;
  const { people, roles } = cleanupPlan(), movers = people.filter((p) => p.kind === "move");
  if (!movers.length) return { ok: true, moved: 0, skipped: [], created: [] };
  const taken = new Set(positions().map((p) => p.name.toLowerCase()));
  const created: number[] = [], made = new Map<string, number>(), snap: { id: number; name: string; positions: number[]; access: string | null }[] = [], skipped: string[] = [], moved: string[] = [];
  const getU = db.prepare("SELECT id, access, subsidiary_id FROM users WHERE id = ?");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const p of movers) {
      const role = roles.find((r) => r.key === p.key && (r.posId == null || r.people.includes(p.id))) ?? roles.find((r) => r.key === p.key)!;
      let posId: number | null = role.posId;
      if (posId == null && p.key !== cuEmployee()) { // a new role: made once, with the name given
        posId = made.get(p.key) ?? null;
        if (posId == null) {
          let nm = String(names[p.key] ?? role.name).replace(/\s+/g, " ").trim().slice(0, 60) || role.name;
          for (let i = 2; taken.has(nm.toLowerCase()); i++) nm = `${String(names[p.key] ?? role.name).trim().slice(0, 55)} ${i}`;
          const cfg = role.cfg, access = cleanAccess({ pages: cfg.pages, limit: cfg.wholeCo ? "none" : cfg.limit, companies: cfg.companies, mva: cfg.mva, ownCo: cfg.wholeCo })!;
          const sort = ((db.prepare("SELECT MAX(sort) AS m FROM access_positions").get() as { m: number | null }).m ?? 0) + 1;
          posId = Number(db.prepare("INSERT INTO access_positions (name, access, home, sort, updated_by) VALUES (?, ?, '', ?, ?)").run(nm, JSON.stringify(access), sort, c.name).lastInsertRowid);
          taken.add(nm.toLowerCase()); made.set(p.key, posId); created.push(posId);
          logAccess(c, null, `Role added by the access clean-up: ${nm}`, `${Object.keys(access.pages).length} pages`);
        }
      }
      const was = getU.get(p.id) as { id: number; access: string | null; subsidiary_id: number | null };
      const before = cuKey(cuPersonCfg(was)) + reachKey(p.id), copy = accessCopy(p.id), ps = (db.prepare("SELECT pos_id AS p FROM user_positions WHERE user_id = ?").all(p.id) as { p: number }[]).map((x) => x.p);
      db.exec("SAVEPOINT cu");
      db.prepare("DELETE FROM user_positions WHERE user_id = ?").run(p.id);
      if (posId != null) db.prepare("INSERT INTO user_positions (user_id, pos_id) VALUES (?, ?)").run(p.id, posId);
      else db.prepare("UPDATE users SET access = NULL WHERE id = ?").run(p.id); // their own time only: no boxes needed
      const after = cuKey(cuPersonCfg(getU.get(p.id) as { id: number; access: string | null; subsidiary_id: number | null })) + reachKey(p.id); // what whoIs gives, too
      if (after !== before) { db.exec("ROLLBACK TO cu"); db.exec("RELEASE cu"); skipped.push(p.name); continue; }
      db.exec("RELEASE cu"); keepCopy(c, p.id, copy, "Before the access clean-up switch-over");
      snap.push({ id: p.id, name: p.name, positions: ps, access: was.access }); moved.push(p.name);
      const rn = posId != null ? (positionOf(posId)?.name ?? "") : "Employee (their own time)";
      logAccess(c, p.id, `Access clean-up: one role, ${rn}`, `Was: ${p.today}. What they can open is the same.`);
    }
    // a new role nobody ended up in (everyone in it was left as they were) isn't kept
    for (const id of [...created]) if (!db.prepare("SELECT 1 AS x FROM user_positions WHERE pos_id = ?").get(id)) { db.prepare("DELETE FROM access_positions WHERE id = ?").run(id); created.splice(created.indexOf(id), 1); }
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('access_cleanup_undo', ?)").run(JSON.stringify({ at: new Date().toISOString(), by: c.name, people: snap, created }));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, moved: moved.length, skipped, created: created.map((id) => positionOf(id)?.name ?? "") };
}));
/** Put back the switch-over: each person moved gets the positions and boxes they had (a copy of what they had is kept). The roles it made
    are kept, even if nobody is in them now: they may have been named or changed since (delete an empty one on the Roles card). */
dashRouter.post("/access-cleanup/undo", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const u = cuUndo(); if (!u) throw new HttpError(409, "There's no switch-over to put back.");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const p of u.people) {
      const copy = accessCopy(p.id);
      db.prepare("DELETE FROM user_positions WHERE user_id = ?").run(p.id);
      for (const id of p.positions) db.prepare("INSERT OR IGNORE INTO user_positions (user_id, pos_id) SELECT ?, id FROM access_positions WHERE id = ?").run(p.id, id);
      db.prepare("UPDATE users SET access = ? WHERE id = ?").run(p.access, p.id);
      keepCopy(c, p.id, copy, "Before the switch-over was put back");
      logAccess(c, p.id, "Access clean-up put back", "Their positions and pages are as before the switch-over.");
    }
    db.prepare("DELETE FROM meta WHERE key = 'access_cleanup_undo'").run();
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  const empty = u.created.filter((id) => !db.prepare("SELECT 1 AS x FROM user_positions WHERE pos_id = ?").get(id)).map((id) => positionOf(id)?.name).filter(Boolean);
  return { ok: true, people: u.people.length, emptyRoles: empty };
}));
/** Access tiers, step 1 (the owner, 2026-11-11): everyone's access today in the new form (whose data for View / Edit / Approve, the page
    boxes, Money, extra companies), checked to give exactly the same access on every page in every company. Read only: nothing is saved. */
dashRouter.get("/access-tiers/check", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const rows = db.prepare("SELECT id, name, external_id AS ext, rank FROM users WHERE active = 1 AND COALESCE(login_off, 0) = 0 AND merged_into IS NULL ORDER BY name").all() as { id: number; name: string; ext: string | null; rank: string | null }[];
  const ctx = ["", ...(db.prepare("SELECT name FROM subsidiaries ORDER BY name").all() as { name: string }[]).map((s) => s.name)];
  let employees = 0; const people: unknown[] = [];
  for (const u of rows) {
    const a = toV2(u.id), diffs = checkSame(u.id, a, ctx);
    if (a?.card === "employee" && !a.extraCos.length && !diffs.length) { employees++; continue; } // the Employee card, as today: counted, not listed
    people.push({ id: u.id, name: u.name, ext: u.ext || "", rank: u.rank || "", today: (() => { const x = accessCopy(u.id); return x ? copyText(x) : ""; })(), after: v2Words(a), same: !diffs.length, diffs });
  }
  const inRole = new Map((db.prepare("SELECT pos_id AS p, COUNT(*) AS n FROM user_positions GROUP BY pos_id").all() as { p: number; n: number }[]).map((x) => [x.p, x.n]));
  return { employees, people, roles: positions().map((p) => ({ name: p.name, people: inRole.get(p.id) ?? 0, start: roleStart(p) })) };
}));
/** The Employee pages: what everyone with no role opens (their own time only). */
dashRouter.get("/employee-pages", wrap((req) => { const c = ctxOf(req); needArchitect(c); return { pages: employeePages() }; }));
dashRouter.put("/employee-pages", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const a = cleanAccess({ pages: req.body?.pages ?? {} }); if (!a || !Object.keys(a.pages).length) throw new HttpError(400, "Leave at least one page on (Time Entry or Time History)");
  const never = EMPLOYEE_NEVER.filter((k) => a.pages[k]); if (never.length) throw new HttpError(400, `Everyone with no role can't get ${never.map((k) => PAGE_LABEL[k] ?? k).join(", ")}: give those with a role instead`);
  const before = employeePages();
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('employee_pages', ?)").run(JSON.stringify(a.pages));
  const said = PAGE_IDS.filter((k) => before[k] !== a.pages[k]).map((k) => `${PAGE_LABEL[k] ?? k}: ${before[k] === "edit" ? "change" : before[k] === "view" ? "view" : "off"} → ${a.pages[k] === "edit" ? "change" : a.pages[k] === "view" ? "view" : "off"}`);
  if (said.length) logAccess(c, null, "Employee pages changed (everyone with no role)", said.join("; "));
  return { ok: true, pages: a.pages };
}));
/** Keep the switch-over (forget what it would put back). */
dashRouter.post("/access-cleanup/keep", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  db.prepare("DELETE FROM meta WHERE key = 'access_cleanup_undo'").run(); logAccess(c, null, "Access clean-up kept", "");
  return { ok: true };
}));
/** Turn logins off (or back on), one or many: they can't sign in and are signed out, but stay employees (dismissing is on Employees).
 *  Your own login is left alone. */
dashRouter.post("/logins-off", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const off = req.body?.off === true, ids = idList(req.body?.ids), todo = ids.filter((id) => !off || id !== c.id);
  const up = db.prepare("UPDATE users SET login_off = ?, login_off_by = ?, login_off_at = CASE WHEN ? = 1 THEN datetime('now') ELSE NULL END WHERE id = ?");
  let n = 0; db.exec("BEGIN");
  const was = db.prepare("SELECT login_off AS o FROM users WHERE id = ?");
  try { for (const id of todo) { const w0 = was.get(id) as { o: number } | undefined; const ch = Number(up.run(off ? 1 : 0, off ? c.name : null, off ? 1 : 0, id).changes); n += ch; if (ch && w0 && !!w0.o !== off) logAccess(c, id, off ? "Login turned off" : "Login turned on"); } db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, changed: n, skippedSelf: todo.length < ids.length };
}));
/** Link many logins to Microsoft at once: each gets <username>@bobcatcontracting.com (usernames follow the work email: jwarnecke). Left alone:
 *  logins already linked, number-style usernames (emp4175: crews with no work email), and an email already on another login. */
const MS_DOMAIN = "bobcatcontracting.com";
dashRouter.post("/logins-microsoft", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const ids = idList(req.body?.ids), linked: string[] = [], skipped: { name: string; username: string; why: string }[] = [];
  const get = db.prepare("SELECT id, name, username, ms_email FROM users WHERE id = ? AND merged_into IS NULL"), taken = db.prepare("SELECT name FROM users WHERE lower(ms_email) = ? AND id <> ? AND merged_into IS NULL");
  const set = db.prepare("UPDATE users SET ms_email = ? WHERE id = ?");
  db.exec("BEGIN");
  try {
    for (const id of ids) {
      const u = get.get(id) as { id: number; name: string; username: string; ms_email: string | null } | undefined; if (!u) continue;
      const un = String(u.username || "").trim().toLowerCase(), email = `${un}@${MS_DOMAIN}`;
      if (u.ms_email) { skipped.push({ name: u.name, username: u.username, why: `already linked to ${u.ms_email}` }); continue; }
      if (/\d/.test(un)) { skipped.push({ name: u.name, username: u.username, why: /^emp\d+$/.test(un) ? "number-style username (a crew login, no work email)" : "username has a number added (likely a second person with the same name): set their email by hand" }); continue; }
      if (!/^[a-z][a-z.'-]*[a-z]$/.test(un)) { skipped.push({ name: u.name, username: u.username, why: "username doesn't look like a work email: set it by hand" }); continue; }
      const t = taken.get(email, id) as { name: string } | undefined; if (t) { skipped.push({ name: u.name, username: u.username, why: `${email} is already on ${t.name}'s login` }); continue; }
      set.run(email, id); linked.push(u.name); logAccess(c, id, "Microsoft account linked", email);
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, linked: linked.length, skipped, domain: MS_DOMAIN };
}));
/** Sign in with Microsoft for a login: its Microsoft account (work email), and whether the password is turned off (Microsoft only) */
dashRouter.put("/logins/:id/microsoft", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const uid = Number(req.params.id), email = String(req.body?.email ?? "").trim().toLowerCase(), only = req.body?.only === true;
  if (!db.prepare("SELECT 1 AS x FROM users WHERE id = ?").get(uid)) throw new HttpError(404, "User not found");
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "Type their whole work email, like name@bobcatcontracting.com");
  if (only && !email) throw new HttpError(400, "Microsoft only needs their Microsoft account (work email) first");
  if (only && !(process.env.ENTRA_TENANT_ID && process.env.ENTRA_CLIENT_ID && process.env.ENTRA_CLIENT_SECRET)) throw new HttpError(400, "Sign in with Microsoft isn't set up on the server yet, so Microsoft only would lock them out");
  const other = email ? db.prepare("SELECT name FROM users WHERE lower(ms_email) = ? AND id <> ? AND merged_into IS NULL").get(email, uid) as { name: string } | undefined : undefined;
  if (other) throw new HttpError(409, `${email} is already on ${other.name}'s login`);
  const old = db.prepare("SELECT ms_email AS e, ms_only AS o FROM users WHERE id = ?").get(uid) as { e: string | null; o: number };
  db.prepare("UPDATE users SET ms_email = ?, ms_only = ? WHERE id = ?").run(email || null, only ? 1 : 0, uid);
  const said = [(old.e || "") !== email && (email ? `Microsoft account: ${old.e || "none"} → ${email}` : `Microsoft account removed (was ${old.e})`), !!old.o !== only && (only ? "Microsoft only: on (password turned off)" : "Microsoft only: off (password works again)")].filter(Boolean) as string[];
  if (said.length) logAccess(c, uid, "Microsoft sign-in changed", said.join("; "));
  return { ok: true };
}));

/* Set what a login can do: full access (optionally shown as project manager), or a list of pages (view or change) with a data limit:
   none, one company (+ job codes), or only their own time. Body: { full, pm, pages: { payroll: "view", ... }, limit, company, codes }. */
export const HOMES = ["", "general", "permits", "field"]; // (the Billing home went with the Billing page, 2026-11-10)
function accessBody(body: any) {
  const full = body?.full === true, pm: boolean | undefined = body?.pm === undefined ? undefined : body.pm === true, home = HOMES.includes(body?.home) ? (body.home as string) : undefined;
  // full access in some companies only: { full: true, fullCos: ["Poly Distribution", ...] } (not sent = leave it as it is; [] = every company)
  let fullCos: number[] | undefined;
  if (full && Array.isArray(body?.fullCos)) {
    fullCos = [];
    for (const n of body.fullCos as unknown[]) {
      const sub = db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(String(n ?? "")) as { id: number } | undefined;
      if (!sub) throw new HttpError(400, `There is no company called ${n}`);
      if (!fullCos.includes(sub.id)) fullCos.push(sub.id);
    }
  }
  if (full && body?.someCos === true && !fullCos?.length) throw new HttpError(400, "Tick the companies they get full access to");
  let grants: { c: number; pages: Record<string, string> }[] | undefined;
  if (Array.isArray(body?.grants)) {
    grants = [];
    for (const g of body.grants as any[]) {
      const sub = db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(String(g?.company ?? "")) as { id: number } | undefined;
      if (!sub) throw new HttpError(400, `There is no company called ${g?.company}`);
      const pages = cleanAccess({ pages: g?.pages ?? {} })?.pages ?? {};
      if (Object.keys(pages).length && !grants.some((x) => x.c === sub.id)) grants.push({ c: sub.id, pages });
    }
  }
  const posIds = Array.isArray(body?.positions) ? [...new Set((body.positions as unknown[]).map(Number))] : body?.position != null ? [Number(body.position)] : [];
  if (!full && posIds.length) { // in positions: their boxes; their company and areas (job codes), if sent (blank company: leave theirs)
    const pos = posIds.map((id) => positionOf(id)); if (pos.some((p) => !p)) throw new HttpError(400, "One of those positions is no longer there. Refresh the page.");
    const sub = body?.company ? db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(String(body.company)) as { id: number } | undefined : undefined;
    if (body?.company && !sub) throw new HttpError(400, "Pick their company");
    const codes = Array.isArray(body?.codes) ? (body.codes as unknown[]).map((x) => String(x).trim().toUpperCase()).filter(Boolean) : [];
    return { full: false, pm, fullCos: undefined, a: null, pos: pos as Position[], sub, codes, home, grants };
  }
  // some companies: the names picked, saved as their ids
  const ids = body?.limit === "companies" && Array.isArray(body?.companies) ? (body.companies as unknown[]).map((n) => (db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(String(n)) as { id: number } | undefined)?.id).filter((x): x is number => x != null) : [];
  if (!full && body?.limit === "companies" && !ids.length) throw new HttpError(400, "Tick the companies they may see");
  const a = cleanAccess({ pages: body?.pages ?? {}, limit: body?.limit, companies: ids, mva: body?.mva === true });
  if (!full && !a) throw new HttpError(400, "Pick the pages");
  let sub: { id: number } | undefined, codes: string[] = [];
  if (!full && a!.limit === "company") {
    sub = db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(String(body?.company ?? "")) as { id: number } | undefined;
    if (!sub) throw new HttpError(400, "Pick the company they are limited to");
    codes = Array.isArray(body?.codes) ? (body.codes as unknown[]).map((x) => String(x).trim().toUpperCase()).filter(Boolean) : [];
  }
  return { full, pm, fullCos, a, sub, codes, home, pos: null as Position[] | null, grants };
}
/* A copy of someone's access settings (2026-11-11, code review: changing a role, making someone an Employee or putting the switch-over back
   erased their areas, full access companies or extras for good; CLAUDE.md: "No permanent deletes ... prefer restorable copies").
   keepCopy saves what they had when a change altered it; their History on Logins lists the copies and puts one back. */
type AccessCopy = { role: string; position: string | null; access: string | null; full_cos: string | null; own_co: number | null; co_grants: string | null; home: string | null;
  subsidiary_id: number | null; scope: { subsidiary_id: number; codes: string } | null; positions: number[] };
function accessCopy(uid: number): AccessCopy | null {
  const u = db.prepare("SELECT role, position, access, full_cos, own_co, co_grants, home, subsidiary_id FROM users WHERE id = ?").get(uid) as Omit<AccessCopy, "scope" | "positions"> | undefined;
  if (!u) return null;
  const scope = (db.prepare("SELECT subsidiary_id, codes FROM scopes WHERE user_id = ?").get(uid) as { subsidiary_id: number; codes: string } | undefined) ?? null;
  const positions = (db.prepare("SELECT pos_id AS p FROM user_positions WHERE user_id = ? ORDER BY pos_id").all(uid) as { p: number }[]).map((x) => x.p);
  return { ...u, scope: scope ? { subsidiary_id: scope.subsidiary_id, codes: scope.codes } : null, positions };
}
function keepCopy(c: { name: string }, uid: number, before: AccessCopy | null, why: string) {
  if (!before || JSON.stringify(accessCopy(uid)) === JSON.stringify(before)) return;
  db.prepare("INSERT INTO access_copies (user_id, by_name, why, snap) VALUES (?, ?, ?, ?)").run(uid, c.name, why, JSON.stringify(before));
}
/** In words: "Superintendent · Poly Distribution (D04, D03)", "Full access in Pipeline", "Employee" */
function copyText(x: AccessCopy): string {
  const co = (id: number | null | undefined) => id == null ? "" : (db.prepare("SELECT name FROM subsidiaries WHERE id = ?").get(id) as { name: string } | undefined)?.name ?? `#${id}`;
  const area = x.scope ? ` · ${co(x.scope.subsidiary_id)}${(() => { try { const k = JSON.parse(x.scope!.codes) as string[]; return k.length ? ` (${k.join(", ")})` : " (whole company)"; } catch { return ""; } })()}` : "";
  let fc: number[] = []; try { fc = x.full_cos ? JSON.parse(x.full_cos) : []; } catch { /* none */ }
  const who = x.role === "admin" ? `Full access${fc.length ? ` in ${fc.map(co).join(", ")}` : ""}`
    : x.positions.length ? x.positions.map((id) => positionOf(id)?.name ?? "a role since deleted").join(" + ") : x.access ? "Pages ticked by hand" : x.scope ? "Superintendent (the old default)" : "Employee";
  let extras = ""; try { const g = x.co_grants ? JSON.parse(x.co_grants) as { c: number }[] : []; if (g.length) extras = ` · extra pages in ${g.map((y) => co(y.c)).join(", ")}`; } catch { /* none */ }
  return `${who}${x.role === "admin" ? "" : area}${extras}${x.position === "PM" ? " · project manager" : ""}`;
}
dashRouter.get("/logins/:id/access-copies", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  return (db.prepare("SELECT id, at, by_name AS by, why, snap FROM access_copies WHERE user_id = ? ORDER BY id DESC LIMIT 60").all(Number(req.params.id)) as { id: number; at: string; by: string; why: string; snap: string }[])
    .map(({ snap, ...r }) => { let t = ""; try { t = copyText(JSON.parse(snap)); } catch { t = "?"; } return { ...r, text: t }; });
}));
/** Put back an earlier copy: their role, pages, company and areas, full access companies and extras as they were (what they have now is kept as a copy too) */
dashRouter.post("/logins/:id/access-copies/:cid/restore", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const uid = Number(req.params.id), row = db.prepare("SELECT snap FROM access_copies WHERE id = ? AND user_id = ?").get(Number(req.params.cid), uid) as { snap: string } | undefined;
  if (!row) throw new HttpError(404, "That earlier setting isn't there. Refresh the page.");
  const x = JSON.parse(row.snap) as AccessCopy;
  if (uid === c.id && x.role !== "admin") throw new HttpError(400, "You cannot take full access away from your own login.");
  const before = accessSnap(uid), copy = accessCopy(uid), gone: number[] = [];
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE users SET role = ?, position = ?, access = ?, full_cos = ?, own_co = ?, co_grants = ?, home = ?, subsidiary_id = COALESCE(?, subsidiary_id) WHERE id = ?")
      .run(x.role, x.position, x.access, x.full_cos, x.own_co, x.co_grants, x.home, x.subsidiary_id, uid);
    db.prepare("DELETE FROM user_positions WHERE user_id = ?").run(uid); // (what they had now is in the copy just below)
    for (const id of x.positions) { if (positionOf(id)) db.prepare("INSERT OR IGNORE INTO user_positions (user_id, pos_id) VALUES (?, ?)").run(uid, id); else gone.push(id); }
    if (x.scope) db.prepare("INSERT INTO scopes (user_id, subsidiary_id, codes) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET subsidiary_id = excluded.subsidiary_id, codes = excluded.codes").run(uid, x.scope.subsidiary_id, x.scope.codes);
    else db.prepare("DELETE FROM scopes WHERE user_id = ?").run(uid);
    keepCopy(c, uid, copy, "Before an earlier setting was put back");
    logAccessChange(c, uid, before, "Earlier access setting put back");
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, missingRoles: gone.length };
}));
/** Employee: their own time only, with the Employee pages (no role, no pages of their own, no company limit, no extras) */
function toEmployee(uid: number, pm?: boolean) {
  db.prepare("DELETE FROM user_positions WHERE user_id = ?").run(uid); db.prepare("DELETE FROM scopes WHERE user_id = ?").run(uid);
  db.prepare("UPDATE users SET role = 'employee', access = NULL, full_cos = NULL, own_co = NULL, co_grants = NULL WHERE id = ?").run(uid);
  if (pm !== undefined) db.prepare("UPDATE users SET position = ? WHERE id = ?").run(pm ? "PM" : null, uid);
}
function applyAccess(uid: number, v: ReturnType<typeof accessBody>) {
  forgetReach(); // (a boss's reach includes this person's areas)
  if (v.home !== undefined) db.prepare("UPDATE users SET home = ? WHERE id = ?").run(v.home, uid);
  if (v.full) {
    // full access in some companies only: their grants in the other companies stay; full access everywhere needs none
    if (v.fullCos !== undefined) db.prepare("UPDATE users SET full_cos = ?, own_co = NULL WHERE id = ?").run(v.fullCos.length ? JSON.stringify(v.fullCos) : null, uid);
    const fc = fullCosOf(db.prepare("SELECT full_cos, own_co, subsidiary_id FROM users WHERE id = ?").get(uid) as { full_cos: string | null; own_co: number | null; subsidiary_id: number | null });
    if (!fc.length) db.prepare("UPDATE users SET co_grants = NULL WHERE id = ?").run(uid);
    else if (v.grants !== undefined) db.prepare("UPDATE users SET co_grants = ? WHERE id = ?").run(JSON.stringify(v.grants.filter((g) => !fc.includes(g.c))) === "[]" ? null : JSON.stringify(v.grants.filter((g) => !fc.includes(g.c))), uid);
    db.prepare("UPDATE users SET role = 'admin', access = NULL WHERE id = ?").run(uid);
    if (v.pm !== undefined) db.prepare("UPDATE users SET position = ? WHERE id = ?").run(v.pm ? "PM" : null, uid);
    db.prepare("DELETE FROM scopes WHERE user_id = ?").run(uid); db.prepare("DELETE FROM user_positions WHERE user_id = ?").run(uid);
    return;
  }
  db.prepare("DELETE FROM user_positions WHERE user_id = ?").run(uid);
  if (v.grants !== undefined) db.prepare("UPDATE users SET co_grants = ? WHERE id = ?").run(v.grants.length ? JSON.stringify(v.grants) : null, uid);
  db.prepare("UPDATE users SET own_co = NULL, full_cos = NULL WHERE id = ?").run(uid);
  const keepPm = v.pm === undefined ? (db.prepare("SELECT position FROM users WHERE id = ?").get(uid) as { position: string | null }).position : v.pm ? "PM" : null;
  if (v.pos) { // in positions: their boxes; their own company and areas kept unless new ones were sent
    db.prepare("UPDATE users SET role = 'employee', position = ?, access = NULL WHERE id = ?").run(keepPm, uid);
    for (const p of v.pos) db.prepare("INSERT OR IGNORE INTO user_positions (user_id, pos_id) VALUES (?, ?)").run(uid, p.id);
    if (v.sub) setArea(uid, v.sub.id, v.codes);
    return;
  }
  db.prepare("UPDATE users SET role = 'employee', position = ?, access = ? WHERE id = ?").run(keepPm, JSON.stringify(v.a), uid);
  if (v.sub) {
    db.prepare("UPDATE users SET subsidiary_id = ? WHERE id = ?").run(v.sub.id, uid);
    db.prepare("INSERT INTO scopes (user_id, subsidiary_id, codes) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET subsidiary_id = excluded.subsidiary_id, codes = excluded.codes").run(uid, v.sub.id, JSON.stringify(v.codes));
  } else db.prepare("DELETE FROM scopes WHERE user_id = ?").run(uid);
}
/** Someone's company and areas (job codes; none = the whole company). The company is also their company on Employees, as on the Access page. */
function setArea(uid: number, sub: number, codes: string[]) {
  db.prepare("UPDATE users SET subsidiary_id = ? WHERE id = ?").run(sub, uid);
  db.prepare("INSERT INTO scopes (user_id, subsidiary_id, codes) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET subsidiary_id = excluded.subsidiary_id, codes = excluded.codes").run(uid, sub, JSON.stringify(codes));
}

/* ---------- positions: page boxes shared by everyone in them (access.ts) ---------- */
const posSnap = (p: Position): Snap => ({ full: false, pm: false, ownCo: p.ownCo, pages: { ...p.pages }, limit: p.limit, companies: p.companies.map((id) => (db.prepare("SELECT name FROM subsidiaries WHERE id = ?").get(id) as { name: string } | undefined)?.name ?? `#${id}`), company: "each person's own", codes: [], mva: p.mva, home: p.home });
dashRouter.get("/positions", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const people = db.prepare(`SELECT u.id, u.name, u.username, u.external_id AS ext, u.rank, u.active, u.login_off AS off, up.pos_id AS pos, COALESCE(ss.name, s.name) AS company, sc.codes,
      (SELECT group_concat(p2.name, ', ') FROM user_positions u2 JOIN access_positions p2 ON p2.id = u2.pos_id WHERE u2.user_id = u.id AND u2.pos_id <> up.pos_id) AS also
    FROM user_positions up JOIN users u ON u.id = up.user_id LEFT JOIN scopes sc ON sc.user_id = u.id LEFT JOIN subsidiaries ss ON ss.id = sc.subsidiary_id LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id
    WHERE u.role <> 'admin' AND u.merged_into IS NULL ORDER BY u.name`).all() as unknown as { id: number; name: string; username: string; ext: string | null; rank: string | null; active: number; off: number; pos: number; company: string | null; codes: string | null; also: string | null }[];
  return positions().map((p) => ({ ...p, companies: posSnap(p).companies, notify: roleNotify(p.id),
    people: people.filter((x) => x.pos === p.id).map((x) => ({ id: x.id, name: x.name, username: x.username, ext: x.ext || "", rank: x.rank || "", on: !!x.active && !x.off, company: x.company || "", codes: x.codes ? JSON.parse(x.codes) as string[] : [], also: x.also || "" })) }));
}));
/** Add ('new') or change a position: its name, pages, whose data and home screen. Everyone in it gets the change. */
dashRouter.put("/positions/:id", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const id = req.params.id === "new" ? null : Number(req.params.id), b = req.body ?? {};
  const name = String(b.name ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
  if (!name) throw new HttpError(400, "Give the position a name");
  const ids = b.limit === "companies" && Array.isArray(b.companies) ? (b.companies as unknown[]).map((n) => (db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(String(n)) as { id: number } | undefined)?.id).filter((x): x is number => x != null) : [];
  if (b.limit === "companies" && !ids.length) throw new HttpError(400, "Tick the companies they may see");
  const a = cleanAccess({ pages: b.pages ?? {}, limit: b.limit, companies: ids, mva: b.mva === true, ownCo: b.ownCo === true });
  if (!a || !Object.keys(a.pages).length) throw new HttpError(400, "Tick at least one page");
  const home = HOMES.includes(b.home) ? String(b.home) : "";
  const other = db.prepare("SELECT id FROM access_positions WHERE name = ? COLLATE NOCASE AND id IS NOT ?").get(name, id) as { id: number } | undefined;
  if (other) throw new HttpError(409, `There is already a position called ${name}`);
  if (id == null) {
    const sort = ((db.prepare("SELECT MAX(sort) AS m FROM access_positions").get() as { m: number | null }).m ?? 0) + 1;
    const nid = Number(db.prepare("INSERT INTO access_positions (name, access, home, sort, updated_by) VALUES (?, ?, ?, ?, ?)").run(name, JSON.stringify(a), home, sort, c.name).lastInsertRowid);
    const nt = Array.isArray(b.notify) ? setRoleNotify(nid, b.notify) : null;
    logAccess(c, null, `Position added: ${name}`, [...accessDiff(posSnap({ id: 0, name, pages: {}, limit: "own", companies: [], mva: false, home: "", sort: 0, ownCo: false }), posSnap(positionOf(nid)!)), ...(nt?.now.length ? [`Notifications: ${nt.now.join(", ")}`] : [])].join("; "));
    return { ok: true, id: nid };
  }
  const before = positionOf(id); if (!before) throw new HttpError(404, "That position is no longer there. Refresh the page.");
  db.prepare("UPDATE access_positions SET name = ?, access = ?, home = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(name, JSON.stringify(a), home, c.name, id);
  const after = positionOf(id)!, n = (db.prepare("SELECT COUNT(*) AS n FROM user_positions up JOIN users u ON u.id = up.user_id WHERE up.pos_id = ? AND u.role <> 'admin'").get(id) as { n: number }).n;
  const nt = Array.isArray(b.notify) ? setRoleNotify(id, b.notify) : null; // (only the Logins role editor sends it; Roles and access leaves it as it is)
  const said = [...(before.name !== name ? [`Renamed: ${before.name} → ${name}`] : []), ...accessDiff(posSnap(before), posSnap(after)), ...(nt?.changed ? [`Notifications: ${nt.was.join(", ") || "none"} → ${nt.now.join(", ") || "none"}`] : [])];
  if (said.length) logAccess(c, null, `Position changed: ${name} (${n} ${n === 1 ? "person" : "people"})`, said.join("; "));
  return { ok: true, id };
}));
/** The Time Entry roll-out switch: paused (only full access and the people kept on see Time Entry) or open to everyone ticked for it. */
dashRouter.get("/time-entry-rollout", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const r = entryRollout();
  const keep = r.keep.length ? db.prepare(`SELECT id, name, username FROM users WHERE id IN (${r.keep.map(() => "?").join(",")}) ORDER BY name`).all(...r.keep) as unknown as { id: number; name: string; username: string }[] : [];
  return { paused: r.paused, keep };
}));
dashRouter.put("/time-entry-rollout", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const was = entryRollout(), paused = req.body?.paused === true;
  const keep = Array.isArray(req.body?.keep) ? [...new Set((req.body.keep as unknown[]).map(Number).filter((n) => Number.isInteger(n) && db.prepare("SELECT 1 AS x FROM users WHERE id = ?").get(n)))] : was.keep;
  setEntryRollout({ paused, keep });
  const nm = (id: number) => (db.prepare("SELECT name FROM users WHERE id = ?").get(id) as { name: string } | undefined)?.name ?? `#${id}`;
  if (was.paused !== paused) logAccess(c, null, paused ? "Time Entry paused" : "Time Entry rolled out", paused ? "Only full access and the people kept on see Time Entry" : "Everyone ticked for Time Entry sees it again");
  const added = keep.filter((id) => !was.keep.includes(id)), gone = was.keep.filter((id) => !keep.includes(id));
  for (const id of added) logAccess(c, id, "Kept on Time Entry while it's paused");
  for (const id of gone) logAccess(c, id, "No longer kept on Time Entry while it's paused");
  return { ok: true };
}));

/** Take someone out of a position. Their last one: they keep the same boxes, now set by hand. */
function leavePosition(uid: number, posId: number) {
  const before = savedAccess(db.prepare("SELECT id, access, subsidiary_id FROM users WHERE id = ?").get(uid) as { id: number; access: string | null; subsidiary_id: number | null });
  db.prepare("DELETE FROM user_positions WHERE user_id = ? AND pos_id = ?").run(uid, posId);
  if (before?.positions?.length === 1 && before.positions[0].id === posId) { const { positions: _p, ...own } = before; db.prepare("UPDATE users SET access = ? WHERE id = ?").run(JSON.stringify(own), uid); }
}
/** Put someone in a role. One role per person (the owner, 2026-11-11): it replaces any role they had. */
dashRouter.post("/positions/:id/people", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const p = positionOf(Number(req.params.id)), uid = Number(req.body?.id); if (!p) throw new HttpError(404, "That position is no longer there. Refresh the page.");
  const u = db.prepare("SELECT role FROM users WHERE id = ?").get(uid) as { role: string } | undefined; if (!u) throw new HttpError(404, "User not found");
  if (u.role === "admin") throw new HttpError(409, "That login has full access. Open their Change panel and untick Full access to put them in positions.");
  const before = accessSnap(uid), copy = accessCopy(uid), was = positionsOf(uid).filter((x) => x.id !== p.id).map((x) => x.name);
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM user_positions WHERE user_id = ? AND pos_id <> ?").run(uid, p.id);
    db.prepare("INSERT OR IGNORE INTO user_positions (user_id, pos_id) VALUES (?, ?)").run(uid, p.id);
    keepCopy(c, uid, copy, `Before being put in ${p.name}`); logAccessChange(c, uid, before, was.length ? `Moved to ${p.name} (was ${was.join(", ")})` : `Put in ${p.name}`);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, was };
}));
dashRouter.delete("/positions/:id/people/:uid", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const p = positionOf(Number(req.params.id)), uid = Number(req.params.uid); if (!p) throw new HttpError(404, "That position is no longer there. Refresh the page.");
  const before = accessSnap(uid), copy = accessCopy(uid), others = positionsOf(uid).filter((x) => x.id !== p.id);
  // one role each (2026-11-11): taken out of their only role, they're an Employee (their own time); a copy of what they had is kept
  db.exec("BEGIN"); try { if (others.length) leavePosition(uid, p.id); else toEmployee(uid); keepCopy(c, uid, copy, `Before being taken out of ${p.name}`); logAccessChange(c, uid, before, `Taken out of ${p.name}`); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, employee: !others.length };
}));
/** Delete a position: its people keep their other positions; anyone for whom it was the only one keeps the same boxes, set by hand. */
dashRouter.delete("/positions/:id", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const p = positionOf(Number(req.params.id)); if (!p) throw new HttpError(404, "That position is no longer there. Refresh the page.");
  db.exec("BEGIN");
  try {
    const ids = (db.prepare("SELECT user_id AS u FROM user_positions WHERE pos_id = ?").all(p.id) as unknown as { u: number }[]).map((x) => x.u), n = ids.length;
    for (const uid of ids) leavePosition(uid, p.id);
    db.prepare("DELETE FROM access_positions WHERE id = ?").run(p.id);
    logAccess(c, null, `Position deleted: ${p.name}`, n ? `${n} ${n === 1 ? "person was" : "people were"} in it; anyone with no other position keeps the same pages, set by hand` : "");
    db.exec("COMMIT");
    return { ok: true, kept: n };
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}));
/** One person's company and areas (job codes), from the position's list. */
dashRouter.put("/logins/:id/area", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const uid = Number(req.params.id);
  if (!db.prepare("SELECT 1 AS x FROM users WHERE id = ?").get(uid)) throw new HttpError(404, "User not found");
  const sub = db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(String(req.body?.company ?? "")) as { id: number } | undefined;
  if (!sub) throw new HttpError(400, "Pick their company");
  const codes = Array.isArray(req.body?.codes) ? (req.body.codes as unknown[]).map((x) => String(x).trim().toUpperCase()).filter(Boolean) : [];
  const before = accessSnap(uid);
  setArea(uid, sub.id, codes); logAccessChange(c, uid, before, "Company and areas changed");
  return { ok: true };
}));

dashRouter.put("/logins/:id/access", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const uid = Number(req.params.id);
  if (!db.prepare("SELECT 1 AS x FROM users WHERE id = ?").get(uid)) throw new HttpError(404, "User not found");
  if (req.body?.keep === true) { // "Keep what they have now" (set up the old way): their pages stay; only the project manager label, home screen and extras
    const pm = req.body.pm === undefined ? undefined : req.body.pm === true, home = HOMES.includes(req.body?.home) ? (req.body.home as string) : undefined, dropGrants = Array.isArray(req.body?.grants) && !req.body.grants.length;
    const before = accessSnap(uid), copy = accessCopy(uid);
    db.exec("BEGIN");
    try {
      if (pm !== undefined) db.prepare("UPDATE users SET position = ? WHERE id = ?").run(pm ? "PM" : null, uid);
      if (home !== undefined) db.prepare("UPDATE users SET home = ? WHERE id = ?").run(home, uid);
      if (dropGrants) db.prepare("UPDATE users SET co_grants = NULL WHERE id = ?").run(uid);
      keepCopy(c, uid, copy, "Before access was changed on Logins"); logAccessChange(c, uid, before); db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    return { ok: true };
  }
  const emp = req.body?.employee === true, v = emp ? null : accessBody(req.body);
  if (uid === c.id && !v?.full) throw new HttpError(400, "You cannot take full access away from your own login. Ask another full-access person to do it.");
  const before = accessSnap(uid), copy = accessCopy(uid);
  db.exec("BEGIN"); try { if (v) applyAccess(uid, v); else toEmployee(uid, req.body?.pm === undefined ? undefined : req.body.pm === true); keepCopy(c, uid, copy, "Before access was changed on Logins"); logAccessChange(c, uid, before); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true };
}));
dashRouter.post("/logins-access", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const ids = idList(req.body?.ids), emp = req.body?.employee === true, v = emp ? null : accessBody(req.body);
  const todo = ids.filter((id) => v?.full || id !== c.id), skippedSelf = todo.length < ids.length;
  db.exec("BEGIN");
  try { for (const id of todo) if (db.prepare("SELECT 1 AS x FROM users WHERE id = ?").get(id)) { const before = accessSnap(id), copy = accessCopy(id); if (v) applyAccess(id, v); else toEmployee(id); keepCopy(c, id, copy, "Before access was set for several at once"); logAccessChange(c, id, before, "Access changed (several at once)"); } db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, changed: todo.length, skippedSelf };
}));

/* ---------- The org chart (the owner, 2026-11-16: "I need to fix the access and who can see what. can you provide like an org chart that I
   can move people around and give them the right access? ... People can't see enough, Too many clicks to set up"; a box = who reports to
   whom; "Their title = their pages. Their spot = whose stuff they see"; a move is shown first, then Save). The Architect only.
   - title = their role (positions), or Full access / Employee as they are; changing it is the same as on Logins (applyAccess, a copy kept).
   - spot = org_reports (access.ts): a boss held to a company also sees the areas of everyone under them there (reportsReach).
   - /org/check runs the changes inside a transaction it rolls back and answers who gains or loses what; /org/save does it for real and logs
     each move and each change in what someone sees (their History). ---------- */
/** run with no company picked (whoIs as the person themselves, not held to the page's company) */
const noCo = <T>(fn: () => T): T => { let out!: T; withRequestCompany("", () => { out = fn(); }); return out; };
const orgPeopleIds = () => (db.prepare(`SELECT u.id FROM users u WHERE u.active = 1 AND u.merged_into IS NULL AND (u.role = 'admin' OR u.architect = 1 OR u.access IS NOT NULL
  OR u.id IN (SELECT user_id FROM user_positions) OR u.id IN (SELECT user_id FROM org_reports) OR u.id IN (SELECT boss_id FROM org_reports) OR u.id IN (SELECT user_id FROM scopes))`).all() as { id: number }[]).map((r) => r.id);
const coName = (id: number | null | undefined) => id == null ? "" : (db.prepare("SELECT name FROM subsidiaries WHERE id = ?").get(id) as { name: string } | undefined)?.name ?? "";
function orgTitle(uid: number): { title: string; pos: number | null; full: boolean } {
  const u = db.prepare("SELECT role, access, full_cos, own_co, subsidiary_id FROM users WHERE id = ?").get(uid) as { role: string; access: string | null; full_cos: string | null; own_co: number | null; subsidiary_id: number | null } | undefined;
  if (!u) return { title: "", pos: null, full: false };
  if (u.role === "admin") { const fc = fullCosOf(u); return { title: fc.length ? `Full access in ${fc.map(coName).join(", ")}` : "Full access", pos: null, full: true }; }
  const ps = positionsOf(uid);
  if (ps.length) return { title: ps.map((p) => p.name).join(" + "), pos: ps[0].id, full: false };
  return { title: u.access ? "Pages ticked by hand" : db.prepare("SELECT 1 AS x FROM scopes WHERE user_id = ?").get(uid) ? "Superintendent (old setup)" : "Employee", pos: null, full: false };
}
/** what someone opens and whose stuff they see, as the server works it out (no company picked) */
function orgSnap(uid: number) {
  return noCo(() => {
    const w = whoIs(uid);
    if (!w) return { pages: {} as Record<string, Level>, sees: "Nothing (login off)", areas: [] as string[], full: false };
    if (w.full) return { pages: {} as Record<string, Level>, sees: "Everything, every company", areas: [], full: true };
    const sees = w.limit === "none" ? "Every company" : w.limit === "own" ? "Only their own time"
      : `${coName(w.company) || "Their company"}${w.codes.length ? ": " + w.codes.join(", ") : " (whole company)"}${(w.allowed?.length ?? 0) > 1 ? ` (+${w.allowed!.length - 1} more ${w.allowed!.length === 2 ? "company" : "companies"})` : ""}`;
    return { pages: w.pages, sees, areas: w.areas, full: false };
  });
}
type OrgChange = { moves: { id: number; boss: number | null }[]; titles: { id: number; pos: number | "employee" }[] };
function orgBody(b: any): OrgChange {
  const moves = (Array.isArray(b?.moves) ? b.moves : []).map((m: any) => ({ id: Number(m?.id), boss: m?.boss == null ? null : Number(m.boss) }));
  const titles = (Array.isArray(b?.titles) ? b.titles : []).map((t: any) => ({ id: Number(t?.id), pos: t?.pos === "employee" ? "employee" as const : Number(t?.pos) }));
  if (moves.length + titles.length > 500) throw new HttpError(400, "Too many changes at once");
  for (const m of moves) {
    if (!Number.isInteger(m.id) || !db.prepare("SELECT 1 AS x FROM users WHERE id = ?").get(m.id)) throw new HttpError(400, "One of those people isn't here any more. Refresh the page.");
    if (m.boss != null && (!Number.isInteger(m.boss) || m.boss === m.id || !db.prepare("SELECT 1 AS x FROM users WHERE id = ? AND active = 1").get(m.boss))) throw new HttpError(400, "Pick someone else for them to report to.");
  }
  for (const t of titles) {
    if (!Number.isInteger(t.id) || !db.prepare("SELECT 1 AS x FROM users WHERE id = ?").get(t.id)) throw new HttpError(400, "One of those people isn't here any more. Refresh the page.");
    if (t.pos !== "employee" && !positionOf(t.pos)) throw new HttpError(400, "One of those titles (roles) is no longer there. Refresh the page.");
  }
  return { moves, titles };
}
/** make the changes (inside the caller's transaction); refuses a loop (someone under themselves) and changing your own title */
function orgApply(c: Ctx, ch: OrgChange, log: boolean) {
  forgetReach();
  for (const t of ch.titles) {
    if (t.id === c.id) throw new HttpError(400, "You can't change your own title here.");
    const before = log ? accessSnap(t.id) : null, copy = log ? accessCopy(t.id) : null;
    if (t.pos === "employee") toEmployee(t.id); else applyAccess(t.id, accessBody({ positions: [t.pos] }));
    if (log) { keepCopy(c, t.id, copy, "Before their title was changed on the org chart"); logAccessChange(c, t.id, before, "Title changed on the org chart"); }
  }
  const name = (id: number | null) => id == null ? "nobody (off the chart)" : (db.prepare("SELECT name FROM users WHERE id = ?").get(id) as { name: string } | undefined)?.name ?? `#${id}`;
  for (const m of ch.moves) {
    const was = (db.prepare("SELECT boss_id AS b FROM org_reports WHERE user_id = ?").get(m.id) as { b: number } | undefined)?.b ?? null;
    if (was === m.boss) continue;
    if (m.boss == null) db.prepare("DELETE FROM org_reports WHERE user_id = ?").run(m.id);
    else db.prepare("INSERT INTO org_reports (user_id, boss_id, set_by, set_at) VALUES (?, ?, ?, datetime('now')) ON CONFLICT(user_id) DO UPDATE SET boss_id = excluded.boss_id, set_by = excluded.set_by, set_at = excluded.set_at").run(m.id, m.boss, c.name);
    if (log) { db.prepare("INSERT INTO org_moves (by_name, user_id, from_boss, to_boss) VALUES (?, ?, ?, ?)").run(c.name, m.id, was, m.boss); logAccess(c, m.id, "Org chart", `Reports to ${name(m.boss)} (was ${name(was)})`); }
  }
  for (const m of ch.moves) if (m.boss != null && reportsUnder(m.id).includes(m.boss)) throw new HttpError(400, `${name(m.id)} can't report to ${name(m.boss)}: ${name(m.boss)} is under them on the chart.`);
}
/** who gains or loses what between two snapshots, in plain words */
function orgDiff(before: Map<number, ReturnType<typeof orgSnap> & { title: string }>, after: Map<number, ReturnType<typeof orgSnap> & { title: string }>) {
  const out: { id: number; name: string; lines: string[] }[] = [];
  const lab = (p: string) => PAGE_LABEL[p] || p;
  for (const [id, a] of after) {
    const b = before.get(id); if (!b) continue;
    const lines: string[] = [];
    if (a.title !== b.title) lines.push(`Title: ${b.title} → ${a.title}`);
    if (!a.full && !b.full) {
      const gain = PAGE_IDS.filter((p) => a.pages[p] && !b.pages[p]), lose = PAGE_IDS.filter((p) => b.pages[p] && !a.pages[p]);
      const canCh = PAGE_IDS.filter((p) => a.pages[p] === "edit" && b.pages[p] === "view"), noCh = PAGE_IDS.filter((p) => b.pages[p] === "edit" && a.pages[p] === "view");
      if (gain.length) lines.push(`Can now open: ${gain.map(lab).join(", ")}`);
      if (lose.length) lines.push(`Can no longer open: ${lose.map(lab).join(", ")}`);
      if (canCh.length) lines.push(`Can now change: ${canCh.map(lab).join(", ")}`);
      if (noCh.length) lines.push(`Can only look at (no longer change): ${noCh.map(lab).join(", ")}`);
    }
    if (a.sees !== b.sees) lines.push(`Sees: ${b.sees} → ${a.sees}`);
    if (lines.length) out.push({ id, name: (db.prepare("SELECT name FROM users WHERE id = ?").get(id) as { name: string } | undefined)?.name ?? `#${id}`, lines });
  }
  return out;
}
const orgSnapAll = (ids: number[]) => new Map(ids.map((id) => [id, { ...orgSnap(id), title: orgTitle(id).title }]));
dashRouter.get("/org", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const ids = orgPeopleIds(), boss = new Map((db.prepare("SELECT user_id AS u, boss_id AS b FROM org_reports").all() as { u: number; b: number }[]).map((r) => [r.u, r.b]));
  const people = ids.map((id) => {
    const u = db.prepare("SELECT id, name, external_id AS ext, architect, login_off AS off, subsidiary_id AS co, areas FROM users WHERE id = ?").get(id) as { id: number; name: string; ext: string | null; architect: number; off: number | null; co: number | null; areas: string | null };
    const t = orgTitle(id), sn = orgSnap(id), w0 = noCo(() => whoIs(id)), R = w0 ? noCo(() => reportsReach(w0)) : null;
    const own = new Set(splitAreas(u.areas));
    return { id, name: u.name, ext: u.ext || "", architect: !!u.architect, off: !!u.off, company: coName(u.co), areas: [...own], boss: boss.get(id) ?? null,
      title: t.title, pos: t.pos, full: t.full, sees: sn.sees, pages: sn.full ? -1 : Object.keys(sn.pages).length,
      fromReports: R ? (R.wholeCo ? ["the whole company"] : R.areas.filter((a) => !own.has(a))) : [], held: !sn.full && /^Only their own time|^Every company/.test(sn.sees) };
  });
  const on = new Set(ids);
  const others = (db.prepare("SELECT id, name FROM users WHERE active = 1 AND merged_into IS NULL ORDER BY name").all() as { id: number; name: string }[]).filter((u) => !on.has(u.id));
  const roles = positions().map((p) => ({ id: p.id, name: p.name, pages: PAGE_IDS.filter((k) => p.pages[k]).map((k) => `${PAGE_LABEL[k] || k}${p.pages[k] === "edit" ? "" : " (look)"}`),
    sees: p.limit === "none" ? "every company" : p.limit === "own" ? "only their own time" : p.limit === "companies" ? "some companies" : p.ownCo ? "their whole company" : "their company and areas" }));
  return { people, others, roles, me: c.id };
}));
dashRouter.post("/org/check", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const ch = orgBody(req.body), ids = [...new Set([...orgPeopleIds(), ...ch.moves.map((m) => m.id), ...ch.titles.map((t) => t.id)])];
  forgetReach(); const before = orgSnapAll(ids);
  db.exec("BEGIN");
  try { orgApply(c, ch, false); return { changes: orgDiff(before, orgSnapAll(ids)) }; }
  catch (e) { if (e instanceof HttpError) return { changes: [], error: e.message }; throw e; }
  finally { db.exec("ROLLBACK"); forgetReach(); }
}));
dashRouter.post("/org/save", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const ch = orgBody(req.body), ids = [...new Set([...orgPeopleIds(), ...ch.moves.map((m) => m.id), ...ch.titles.map((t) => t.id)])];
  forgetReach(); const before = orgSnapAll(ids);
  db.exec("BEGIN");
  try {
    orgApply(c, ch, true);
    const changes = orgDiff(before, orgSnapAll(ids)), titled = new Set(ch.titles.map((t) => t.id));
    for (const x of changes) { const sees = x.lines.find((l) => l.startsWith("Sees: ")); if (sees && !titled.has(x.id)) logAccess(c, x.id, "Org chart", `${sees} (from the people under them on the org chart)`); }
    db.exec("COMMIT");
    return { ok: true, changes };
  } catch (e) { db.exec("ROLLBACK"); throw e; } finally { forgetReach(); }
}));

/** Pick your own Home screen. */
dashRouter.put("/me/home", wrap((req) => {
  const c = ctxOf(req), home = String(req.body?.home ?? "");
  if (!HOMES.includes(home)) throw new HttpError(400, "Pick a home screen");
  db.prepare("UPDATE users SET home = ? WHERE id = ?").run(home, c.id);
  return { ok: true };
}));

/** Daily time entry on Home on or off (the user asked 2026-11-06: an on/off option for admins; superintendents always see their own area) */
dashRouter.put("/me/att", wrap((req) => {
  const c = ctxOf(req); if (c.kind !== "admin") throw new HttpError(403, "Superintendents always see their own area's daily time entry");
  db.prepare("UPDATE users SET home_att_off = ? WHERE id = ?").run(req.body?.on === false ? 1 : null, c.id);
  return { ok: true, off: req.body?.on === false };
}));

/** Light / Dark / Auto, kept on the login (the owner, 2026-11-12: "when i log in i want it to be dark everytime"), so it follows them to every device. */
dashRouter.put("/me/theme", wrap((req) => {
  const c = ctxOf(req), t = String(req.body?.theme ?? "");
  if (!["light", "dark", "auto"].includes(t)) throw new HttpError(400, "Light, Dark or Auto?");
  db.prepare("UPDATE users SET theme = ? WHERE id = ?").run(t, c.id);
  return { ok: true, theme: t };
}));

/* Every page's tiles, picked and arranged by each person (the owner, 2026-11-12: "i want every page to have selectable and arrangeable
   tiles"): users.tile_prefs {"<page>#<row>": {order: [tile ids], hidden: [tile ids]}}. Home keeps its own (home_tiles). null: as it was. */
dashRouter.put("/me/tile-prefs", wrap((req) => {
  const c = ctxOf(req), key = String(req.body?.key ?? "");
  if (!/^[a-z0-9_-]{1,40}#(\d{1,2}|t[a-z0-9]{1,12})$/.test(key)) throw new HttpError(400, "Which tiles or columns?"); // (#t<code>: a table's columns)
  const cur = ((r) => { try { const v = JSON.parse(r?.t || "{}"); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; } })(db.prepare("SELECT tile_prefs AS t FROM users WHERE id = ?").get(c.id) as { t: string | null } | undefined) as Record<string, unknown>;
  const ids = (v: unknown) => (Array.isArray(v) ? [...new Set(v.map((x) => String(x ?? "").slice(0, 80)).filter(Boolean))].slice(0, 60) : []);
  if (req.body?.order === null) delete cur[key]; else cur[key] = { order: ids(req.body?.order), hidden: ids(req.body?.hidden) };
  db.prepare("UPDATE users SET tile_prefs = ? WHERE id = ?").run(Object.keys(cur).length ? JSON.stringify(cur) : null, c.id);
  return { ok: true, prefs: cur };
}));

/* "Your pages" at the top of the menu (the owner, 2026-11-13: a shorter menu for each person): users.tile_prefs.nav = { pins: [page ids
   they pinned], use: { page id: how often they open it, older opens counting less } }. The page sends use now and then; pins from Your menu. */
dashRouter.put("/me/nav", wrap((req) => {
  const c = ctxOf(req);
  const cur = ((r) => { try { const v = JSON.parse(r?.t || "{}"); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; } })(db.prepare("SELECT tile_prefs AS t FROM users WHERE id = ?").get(c.id) as { t: string | null } | undefined) as Record<string, unknown>;
  const nav = (cur.nav && typeof cur.nav === "object" && !Array.isArray(cur.nav) ? cur.nav : {}) as { pins?: string[]; use?: Record<string, number> };
  const idOk = (x: unknown) => typeof x === "string" && /^[a-z0-9-]{1,30}$/.test(x);
  if (Array.isArray(req.body?.pins)) nav.pins = [...new Set((req.body.pins as unknown[]).filter(idOk) as string[])].slice(0, 10);
  if (req.body?.use && typeof req.body.use === "object" && !Array.isArray(req.body.use)) {
    const u: Record<string, number> = {}; for (const [k, v] of Object.entries(req.body.use as Record<string, unknown>).slice(0, 80)) if (idOk(k) && Number.isFinite(Number(v)) && Number(v) > 0) u[k] = Math.round(Math.min(Number(v), 1e5) * 100) / 100;
    nav.use = u;
  }
  cur.nav = nav;
  db.prepare("UPDATE users SET tile_prefs = ? WHERE id = ?").run(JSON.stringify(cur), c.id);
  return { ok: true, nav };
}));

/** The tiles a person picked for their Home, in order (the user asked 2026-11-06: each person customizes their own); null = the standard ones. */
dashRouter.put("/me/tiles", wrap((req) => {
  const c = ctxOf(req), t = req.body?.tiles, legal = req.body?.home === "legal"; // Legal's Home keeps its own layout (users.tile_prefs["home:legal"])
  const prefs = () => ((r) => { try { const v = JSON.parse(r?.t || "{}"); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; } })(db.prepare("SELECT tile_prefs AS t FROM users WHERE id = ?").get(c.id) as { t: string | null } | undefined);
  const putLegal = (v: unknown) => { const p = prefs(); if (v == null) delete p["home:legal"]; else p["home:legal"] = v; db.prepare("UPDATE users SET tile_prefs = ? WHERE id = ?").run(Object.keys(p).length ? JSON.stringify(p) : null, c.id); };
  if (t === null) { if (legal) putLegal(null); else db.prepare("UPDATE users SET home_tiles = NULL WHERE id = ?").run(c.id); return { ok: true, tiles: null }; }
  if (!Array.isArray(t)) throw new HttpError(400, "Pick the tiles");
  // a tile is { i: id, x, y, w, h } on Home's 12-column grid (x/y left out: placed at the bottom); older saves are "id" or "id.size"
  const n = (v: unknown, lo: number, hi: number) => (Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi ? (v as number) : undefined);
  const seen = new Set<string>(), out: unknown[] = [];
  for (const x of t.slice(0, 40)) {
    if (typeof x === "string") { if (/^[a-z0-9_]{1,40}(\.[a-z]{1,2})?$/.test(x) && !seen.has(x.split(".")[0])) { seen.add(x.split(".")[0]); out.push(x); } continue; }
    const o = x as Record<string, unknown>, i = String(o?.i ?? ""); if (!/^[a-z0-9_]{1,40}$/.test(i) || seen.has(i)) continue; seen.add(i);
    if (o.off) { out.push({ i, off: 1 }); continue; } // a Home tile the person took off (it would otherwise come back on its own)
    const it: Record<string, unknown> = { i, w: n(o.w, 1, 12) ?? 3, h: n(o.h, 1, 12) ?? 1 }, X = n(o.x, 0, 11), Y = n(o.y, 0, 400); if (X !== undefined && Y !== undefined) { it.x = X; it.y = Y; }
    out.push(it);
  }
  if (legal) putLegal(out); else db.prepare("UPDATE users SET home_tiles = ? WHERE id = ?").run(JSON.stringify(out), c.id);
  return { ok: true, tiles: out };
}));

/** Change someone's username (letters, numbers, dot, dash, underscore; at least 3 characters; no one else may have it). */
dashRouter.put("/logins/:id/username", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const uid = Number(req.params.id), username = String(req.body?.username ?? "").trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,40}$/.test(username)) throw new HttpError(400, "A username needs 3 to 40 letters, numbers, dots, dashes or underscores, with no spaces");
  if (!db.prepare("SELECT 1 AS x FROM users WHERE id = ?").get(uid)) throw new HttpError(404, "User not found");
  if (db.prepare("SELECT 1 AS x FROM users WHERE lower(username) = ? AND id <> ?").get(username, uid)) throw new HttpError(409, `Someone already uses the username ${username}`);
  const oldName = (db.prepare("SELECT username FROM users WHERE id = ?").get(uid) as { username: string }).username;
  db.prepare("UPDATE users SET username = ? WHERE id = ?").run(username, uid);
  if (oldName !== username) logAccess(c, uid, "Username changed", `${oldName} → ${username}`);
  return { ok: true, username };
}));

/** Change the number-style usernames (emp4888) to first initial + last name. ?dry=1 only counts. */
dashRouter.post("/logins-fix-usernames", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const rows = db.prepare("SELECT id, name, username, active FROM users ORDER BY active DESC, name").all() as unknown as { id: number; name: string; username: string; active: number }[];
  const taken = new Set(rows.map((r) => r.username));
  const todo = rows.filter((r) => r.active === 1 && /^emp[0-9a-f]+x*$/.test(r.username));
  const plan = todo.map((r) => ({ id: r.id, name: r.name, from: r.username, to: uniqueUsername(r.name, taken) }));
  if (req.query.dry !== "1") {
    db.exec("BEGIN");
    try { const upd = db.prepare("UPDATE users SET username = ? WHERE id = ?"); for (const p of plan) { upd.run(p.to, p.id); logAccess(c, p.id, "Username changed (number-style to name)", `${p.from} → ${p.to}`); } db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
  }
  return { dry: req.query.dry === "1", count: plan.length, sample: plan.slice(0, 8).map((p) => ({ name: p.name, from: p.from, to: p.to })) };
}));

/** Give someone a new password. It is shown once, to the admin, and never stored in readable form. */
dashRouter.post("/logins/:id/password", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const uid = Number(req.params.id);
  const u = db.prepare("SELECT username FROM users WHERE id = ?").get(uid) as { username: string } | undefined;
  if (!u) throw new HttpError(404, "User not found");
  const supplied = typeof req.body?.password === "string" ? req.body.password : "";
  if (supplied && supplied.length < 6) throw new HttpError(400, "A password needs at least 6 characters");
  const password = supplied || crypto.randomBytes(6).toString("base64url");
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(password), uid);
  endSignIns(uid); // anyone already signed in as them is signed out (the check-up, 2026-11-17)
  logAccess(c, uid, "Password reset", supplied ? "set to one typed by the admin" : "a new one made up");
  return { username: u.username, password };
}));

/* ---- Everyone picks a new password (the owner, 2026-11-20: "if i need to change everyone's password at once, what would be the best way to do it?";
   chose the button that signs everyone out and has each person pick a new one at their next sign-in). The Architect presses it on Logins: every
   login that signs in with a password (on, not dismissed or merged, not Microsoft-only; not the Architect pressing it) is signed out at once and
   flagged (users.pw_change). Their next sign-in (password + code, or Microsoft) shows only the new-password screen until they pick one (auth.ts
   requireAuth answers 428). Nobody sees anyone's password. Logged on each person's History. "Take it back" clears the flags still waiting. ---- */
const pwPeople = (me: number) => db.prepare(`SELECT id, name, pw_change AS waiting FROM users WHERE active = 1 AND COALESCE(login_off, 0) = 0 AND merged_into IS NULL
  AND COALESCE(username, '') <> '' AND password_hash IS NOT NULL AND password_hash <> '' AND COALESCE(ms_only, 0) = 0 AND id <> ? ORDER BY name`).all(me) as { id: number; name: string; waiting: number }[];
dashRouter.get("/logins/new-passwords", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const p = pwPeople(c.id), done = db.prepare("SELECT COUNT(*) AS n FROM users WHERE pw_changed_at IS NOT NULL AND pw_change_at IS NOT NULL AND pw_changed_at >= pw_change_at").get() as { n: number };
  const at = (db.prepare("SELECT MAX(pw_change_at) AS at FROM users").get() as { at: string | null }).at;
  return { people: p.length, waiting: p.filter((x) => x.waiting).map((x) => x.name), picked: done.n, lastAsked: at };
}));
dashRouter.post("/logins/new-passwords", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  if (req.body?.confirm !== "NEW PASSWORDS") throw new HttpError(400, 'Type NEW PASSWORDS to confirm');
  const p = pwPeople(c.id);
  db.exec("BEGIN");
  try {
    const set = db.prepare("UPDATE users SET pw_change = 1, pw_change_at = datetime('now') WHERE id = ?");
    for (const x of p) { set.run(x.id); endSignIns(x.id); logAccess(c, x.id, "Asked to pick a new password", "everyone at once (Logins); signed out"); }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { asked: p.length };
}));
dashRouter.post("/logins/new-passwords/cancel", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const w = db.prepare("SELECT id FROM users WHERE pw_change = 1").all() as { id: number }[];
  for (const x of w) { db.prepare("UPDATE users SET pw_change = 0 WHERE id = ?").run(x.id); logAccess(c, x.id, "No longer asked to pick a new password", "taken back on Logins (they keep their old one)"); }
  return { cleared: w.length };
}));
/** pick a new password: their own, on the new-password screen (asked by the Architect; no current password needed, they just signed in with it or
    with Microsoft) or any time from the menu (Change my password: the current one first). Every other sign-in of theirs ends; this one gets a new token. */
dashRouter.post("/me/password", wrap((req) => {
  const c = ctxOf(req);
  if (req.headers["x-bobcat-preview"]) throw new HttpError(403, "Not while previewing someone");
  const u = db.prepare("SELECT id, name, username, role, subsidiary_id, password_hash AS h, pw_change AS asked, COALESCE(ms_only, 0) AS ms FROM users WHERE id = ?").get(c.id) as { id: number; name: string; username: string; role: string; subsidiary_id: number | null; h: string | null; asked: number; ms: number } | undefined;
  if (!u) throw new HttpError(404, "Login not found");
  if (u.ms && !u.asked) throw new HttpError(400, "This login signs in with Microsoft: change the password on your Microsoft account");
  const next = typeof req.body?.next === "string" ? req.body.next : "", cur = typeof req.body?.current === "string" ? req.body.current : "";
  if (!u.asked && !(u.h && verifyPassword(cur, u.h))) throw new HttpError(403, "Your current password isn't right");
  if (next.length < 8) throw new HttpError(400, "Your new password needs at least 8 characters");
  if (next.length > 200) throw new HttpError(400, "That password is too long");
  if (next.trim().toLowerCase() === String(u.username || "").trim().toLowerCase()) throw new HttpError(400, "Your password can't be your username");
  if (u.h && verifyPassword(next, u.h)) throw new HttpError(400, "Pick a password different from your old one");
  db.prepare("UPDATE users SET password_hash = ?, pw_change = 0, pw_changed_at = datetime('now') WHERE id = ?").run(hashPassword(next), u.id);
  endSignIns(u.id); // (their other phones and computers sign in again with the new one)
  logAccess(c, u.id, "Password changed", u.asked ? "picked a new one after being asked (everyone at once)" : "changed it themselves");
  return { token: signToken({ id: u.id, name: u.name, username: u.username, role: u.role, subsidiary_id: u.subsidiary_id } as never, "mfa") };
}));

/** Check a password against a login without signing in (so an admin can tell whether the password they set works). */
dashRouter.post("/logins/:id/check-password", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const u = db.prepare("SELECT username, password_hash AS h, active FROM users WHERE id = ?").get(Number(req.params.id)) as { username: string; h: string; active: number } | undefined;
  if (!u) throw new HttpError(404, "User not found");
  return { username: u.username, ok: verifyPassword(String(req.body?.password ?? ""), u.h), active: !!u.active };
}));

/* ---- sign-in security (src/mfa.ts): reset someone's MFA (a lost phone), unlock a login, and the sign-in log ---- */
dashRouter.post("/logins/:id/mfa-reset", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const r = db.prepare("UPDATE users SET mfa_on = 0, mfa_secret = NULL, mfa_pending = NULL, mfa_backup_hashes = NULL, mfa_last_step = 0, mfa_version = mfa_version + 1 WHERE id = ?").run(Number(req.params.id));
  if (!r.changes) throw new HttpError(404, "User not found");
  endSignIns(Number(req.params.id)); // a lost or stolen phone: its sign-ins end too (the check-up, 2026-11-17)
  const u = db.prepare("SELECT username FROM users WHERE id = ?").get(Number(req.params.id)) as { username: string };
  logAttempt({ username: u.username, userId: Number(req.params.id), ok: true, what: `MFA reset by ${c.name}` });
  logAccess(c, Number(req.params.id), "Two-step sign-in reset", "they set it up again at their next sign-in");
  return { ok: true };
}));
dashRouter.post("/logins/:id/unlock", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const r = db.prepare("UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?").run(Number(req.params.id));
  if (!r.changes) throw new HttpError(404, "User not found");
  const u = db.prepare("SELECT username FROM users WHERE id = ?").get(Number(req.params.id)) as { username: string };
  logAttempt({ username: u.username, userId: Number(req.params.id), ok: true, what: `unlocked by ${c.name}` });
  logAccess(c, Number(req.params.id), "Unlocked");
  return { ok: true };
}));
dashRouter.get("/security", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const attempts = db.prepare(`SELECT a.at, a.username, a.ok, a.what, a.ip, a.client, u.name FROM login_attempts a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT 400`).all();
  const n = db.prepare("SELECT COUNT(*) AS active, SUM(mfa_on) AS mfa, SUM(CASE WHEN locked_until > datetime('now') THEN 1 ELSE 0 END) AS locked FROM users WHERE active = 1 AND merged_into IS NULL").get() as { active: number; mfa: number | null; locked: number | null };
  const fails = db.prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE ok = 0 AND at > datetime('now', '-1 day')").get() as { n: number };
  return { attempts, active: n.active, mfa: n.mfa ?? 0, locked: n.locked ?? 0, failedToday: fails.n };
}));

/** The access change log: newest first, everyone or one person (?user=id), up to 2,000 lines */
dashRouter.get("/access-log", wrap((req) => {
  const c = ctxOf(req); needArchitect(c);
  const uid = Number(req.query.user || 0);
  return db.prepare(`SELECT id, at, by_name AS by, user_id AS uid, user_name AS name, what, detail FROM access_log ${uid ? "WHERE user_id = ?" : ""} ORDER BY id DESC LIMIT 2000`).all(...(uid ? [uid] : []));
}));

dashRouter.get("/users", wrap((req) => {
  const c = ctxOf(req); needFull(c);
  const q = `%${String(req.query.q ?? "").trim()}%`;
  return db.prepare(
    `SELECT u.id, u.name, u.username, u.role, s.name AS company FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id
     WHERE u.active = 1 AND (u.name LIKE ? OR u.username LIKE ?) ORDER BY u.name LIMIT 12`
  ).all(q, q);
}));
