import { AsyncLocalStorage } from "async_hooks";
import { pinUnlocked } from "./auth";
import { db } from "./db";
import { RULES } from "./rules";

/*
  Who can open which page of the web dashboard, checked on the server for every request.
  - Full access (users.role = 'admin'; a project manager is the same with users.position = 'PM'): every page, every company, every change.
  - Everyone else has a list of pages, each "view" (look) or "edit" (also change), and a data limit:
      none     all companies and jobs
      company  one company and, if job codes are listed, only those jobs (the scopes table)
      own      only their own time
      companies  some companies (access.companies, subsidiary ids): they pick one of them at a time, and while they're in it they are held to
               it exactly like a one-company login (whole company, no job codes). The company they're in comes with each request
               (X-Bobcat-Company, see requestCompany); without it, their first company.
  access.mva: on Incident Reports they see only motor vehicle accidents (a Fleet Manager), wherever they are (see incidents.ts).
  Logins with nothing saved yet keep what they had before: a superintendent (a scopes row) or an employee.
  A login in positions (user_positions, see Positions below) uses their pages and data limit instead of its own.
  Logins (who can do what) is for full access only, so no one can give themselves more.
*/
export type Level = "view" | "edit";
export type Limit = "none" | "company" | "own" | "companies";
export const PAGE_IDS = ["overview", "entry", "history", "approval", "crews", "lineup", "payroll", "jobs", "permits", "requests", "customers", "costing", "jobfiles", "employees", "import", "inbox", "fleet", "incidents", "audits", "jsas", "oq", "borelogs", "jobmap", "jobrequests", "bids", "money", "boreapprove", "jobenter", "ask", "jsanew", "tcpask", "announce", "asbuilt", "pmareas", "lusplit", "projects", "projfeet", "luall", "safetyforms", "fieldtickets", "ftnew"] as const;
export const PAGE_LABEL: Record<string, string> = {
  overview: "Home", entry: "Time Entry", history: "Time History", approval: "Payroll Approval", crews: "Crews", lineup: "Lineup", permits: "Permits", requests: "Permit Requests", jobrequests: "Job Requests", bids: "Bids", payroll: "Payroll", jobs: "Jobs", customers: "Customers",
  costing: "Job Costing", jobfiles: "Job files", employees: "Employees", import: "Import", inbox: "Document Inbox", fleet: "Fleet Assets", incidents: "Incident Reports", audits: "Daily Safety Audits", jsas: "JSAs", oq: "OQs", borelogs: "Bore Logs", jobmap: "Job maps",
  money: "Money", boreapprove: "Approve bore logs", jobenter: "Enter job requests", ask: "Ask the dashboard", jsanew: "New JSA button", tcpask: "Ask for traffic control", announce: "Send announcements", asbuilt: "Load as-built reports", pmareas: "Permits split by area", lusplit: "Lineup split by area", projects: "Project Management", projfeet: "Enter project footage", luall: "Lineup: every area", safetyforms: "Safety forms", fieldtickets: "Field Tickets", ftnew: "New field ticket button",
};
export const EMPLOYEE_DEFAULT: Record<string, Level> = { entry: "edit", history: "edit" };
/** Pages the Employee card (everyone with no role) can never give: money, the every-company office pages, and OQs (OQ records for
    every company and every person, whatever a login's limit). */
export const EMPLOYEE_NEVER = ["money", "costing", "inbox", "import", "payroll", "bids", "oq", "boreapprove", "jobenter", "asbuilt"];
/** What everyone with no role opens: their own time only (the Employee card on Logins' access clean-up, 2026-11-11; meta employee_pages).
    Never set: Time Entry and Time History, as it always was. Their data is always their own time, whatever pages. */
export function employeePages(): Record<string, Level> {
  try {
    const r = db.prepare("SELECT value FROM meta WHERE key = 'employee_pages'").get() as { value: string } | undefined;
    const p = r ? cleanAccess({ pages: JSON.parse(r.value) })?.pages : null;
    for (const k of EMPLOYEE_NEVER) if (p) delete p[k]; // never, even if saved before the rule
    return p && Object.keys(p).length ? p : { ...EMPLOYEE_DEFAULT };
  } catch { return { ...EMPLOYEE_DEFAULT }; }
}
export const SUPER_DEFAULT: Record<string, Level> = { overview: "view", entry: "edit", jobs: "view", history: "edit", crews: "view", lineup: "edit", requests: "edit", approval: "edit", payroll: "view", jobmap: "edit", jobrequests: "edit", jsanew: "edit", tcpask: "edit" };

export interface Who {
  id: number; name: string; ext: string; full: boolean; pm: boolean; // ext: their employee number ("" when they have none)
  pages: Record<string, Level>; limit: Limit;
  company: number | null;   // the company their data is held to (limit company or own)
  codes: string[];          // job codes (limit company); empty = the whole company
  areas: string[];          // the areas they're assigned (Employees page): D01, D04, DRL...
  subsidiaryId: number | null;
  allowed?: number[];       // limit "companies": every company they may pick (their limit is then "company", held to the one picked)
  mvaOnly?: boolean;        // Incident Reports: only motor vehicle accidents (MVA)
}

/* the company the page is showing (X-Bobcat-Company), kept for the whole request so whoIs can hold a "some companies" login to it */
const requestCo = new AsyncLocalStorage<string>();
export const withRequestCompany = (name: string, next: () => void) => requestCo.run(name, next);
/** The company the page sent (X-Bobcat-Company), "" when none */
export const requestCompanyName = () => requestCo.getStore() || "";
/* Preview (auth.ts): a full-access login looking at the dashboard as someone else. The request runs as that person; `access` is the access
   ticked on Logins and not saved yet (as the Logins form sends it: company names), used instead of what's saved. */
export type PreviewAccess = { full?: boolean; pages?: Record<string, unknown>; limit?: string; companies?: string[]; mva?: boolean; company?: string; codes?: string[]; fullCos?: string[] };
const previewStore = new AsyncLocalStorage<{ uid: number; access?: PreviewAccess }>();
export const withPreview = (o: { uid: number; access?: PreviewAccess }, next: () => void) => previewStore.run(o, next);
/* Access tiers check (access2.ts, 2026-11-11): someone's access settings as given instead of what's saved, in the saved shape (no roles: the
   boxes as ticked). Used only to check that the new form gives exactly the same access; nothing is saved. */
export type LegacyRec = { role: string; access: string | null; full_cos: string | null; own_co: number | null; co_grants: string | null; scope: { subsidiary_id: number; codes: string } | null };
const legacyStore = new AsyncLocalStorage<{ uid: number; rec: LegacyRec }>();
export const withLegacy = <T>(o: { uid: number; rec: LegacyRec }, next: () => T): T => legacyStore.run(o, next);

/** Saved access, cleaned: only known pages and levels. null when nothing is saved. */
export function cleanAccess(raw: unknown): { pages: Record<string, Level>; limit: Limit; companies?: number[]; mva?: true; ownCo?: true } | null {
  let a = raw;
  if (typeof a === "string") { try { a = JSON.parse(a); } catch { return null; } }
  if (!a || typeof a !== "object") return null;
  const o = a as { pages?: Record<string, unknown>; limit?: unknown; companies?: unknown; mva?: unknown; ownCo?: unknown }, pages: Record<string, Level> = {};
  for (const p of PAGE_IDS) { const v = o.pages?.[p]; if (v === "view" || v === "edit") pages[p] = v; }
  const limit: Limit = o.limit === "none" || o.limit === "company" || o.limit === "own" || o.limit === "companies" ? o.limit : "own";
  const companies = limit === "companies" && Array.isArray(o.companies) ? [...new Set(o.companies.map(Number).filter((n) => Number.isInteger(n) && n > 0))] : undefined;
  return { pages, limit, ...(companies ? { companies } : {}), ...(o.mva === true && pages.incidents ? { mva: true as const } : {}), ...(o.ownCo === true && (limit === "none" || limit === "companies") ? { ownCo: true as const } : {}) };
}

/* Time Entry roll-out (Logins page): while it's paused, the Time Entry page is taken off every login but full access and the people
   kept on (meta entry_rollout: {paused, keep: [user ids]}). Their boxes stay as they are, so turning it back on gives it back to all. */
export type EntryRollout = { paused: boolean; keep: number[] };
export function entryRollout(): EntryRollout {
  const r = db.prepare("SELECT value FROM meta WHERE key = 'entry_rollout'").get() as { value: string } | undefined;
  try { const v = r ? JSON.parse(r.value) : null; return { paused: !!v?.paused, keep: Array.isArray(v?.keep) ? v.keep.map(Number).filter(Number.isInteger) : [] }; } catch { return { paused: false, keep: [] }; }
}
export const setEntryRollout = (v: EntryRollout) => db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('entry_rollout', ?)").run(JSON.stringify(v));
// the user asked on 2026-11-04 to take Time Entry away from almost everyone until it's rolled out
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'entry_rollout'").get()) setEntryRollout({ paused: true, keep: [] });

/* OQs reach (the user asked 2026-11-05: "I want the reach to only be jobs and employees"): a login with the OQs page, while in the OQs
   company (X-Bobcat-Company: OQs), sees every company's Jobs and Employees, and there only the OQ pages, Jobs and Employees. Everywhere
   else their own data limit holds, so the OQs page never widens their other pages. */
export const OQ_REACH = ["oq", "jobs", "employees", "asbuilt"]; // (asbuilt: the OQ Team loads as-built reports from Jobs too, owner 2026-11-16)
/* ---- access in other companies (the owner, 2026-11-09: "give someone full access to one company but limited access to another... give them
   access to the jobs list on pipeline"): users.co_grants [{c, pages}]. In a granted company they get those pages (on top of their own when
   it is one of their own companies), its whole company's data; the Choose a company screen lists their own companies and the granted ones. ---- */
export type Grant = { c: number; pages: Record<string, Level> };
export function grantsOf(userId: number): Grant[] {
  const lg = legacyStore.getStore(), r = lg && lg.uid === userId ? { g: lg.rec.co_grants } : db.prepare("SELECT co_grants AS g FROM users WHERE id = ?").get(userId) as { g: string | null } | undefined;
  return grantsFrom(r?.g ?? null);
}
/** users.co_grants as saved → the grants (active companies with pages only) */
export function grantsFrom(g: string | null): Grant[] {
  let raw: unknown = []; try { raw = JSON.parse(g || "[]"); } catch { raw = []; }
  return (Array.isArray(raw) ? raw : []).map((x: any) => ({ c: Number(x?.c), pages: cleanAccess({ pages: x?.pages ?? {} })?.pages ?? {} }))
    .filter((g) => Number.isInteger(g.c) && Object.keys(g.pages).length && db.prepare("SELECT 1 AS x FROM subsidiaries WHERE id = ? AND active = 1").get(g.c));
}
function withGrants(w: Who): Who {
  if (w.full) return w;
  const G = grantsOf(w.id); if (!G.length) return w;
  const base = w.limit === "none" ? null : w.allowed ? [...w.allowed] : w.company != null ? [w.company] : w.subsidiaryId != null ? [w.subsidiaryId] : [];
  const all = base ? [...new Set([...base, ...G.map((g) => g.c)])] : undefined;
  const name = requestCo.getStore() || "", req = name ? (db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(name) as { id: number } | undefined)?.id : undefined;
  const g = req != null ? G.find((x) => x.c === req) : undefined;
  if (!g) return all ? { ...w, allowed: all } : w; // in one of their own companies
  const inBase = !base || base.includes(g.c), pages: Record<string, Level> = inBase ? { ...w.pages } : {};
  for (const [k, v] of Object.entries(g.pages)) if (v === "edit" || !pages[k]) pages[k] = v;
  if (!base) return { ...w, pages }; // they see every company already: just the extra pages there
  const out: Who = { ...w, pages, limit: "company", company: g.c, codes: inBase && w.company === g.c ? w.codes : [], allowed: all };
  if (!inBase) { out.areas = []; delete out.mvaOnly; }
  return out;
}
/* The Architect (the owner, 2026-11-10: "Full access should not be able to see the logins page. I want a new position called 'Architect' that
   should be the only one currently that can update logins ... i am the only one that should have architect"): the only login that opens Logins
   and changes who can do what (access, positions, usernames, passwords, two-step, sign-in security, the Time Entry roll-out, previews).
   users.architect, set by code only (dash.ts, one time: the owner's login), so nobody can hand it to themselves or anyone else from the page. */
export const isArchitect = (uid: number): boolean => {
  if (db.prepare("SELECT 1 AS x FROM users WHERE id = ? AND architect = 1 AND active = 1 AND COALESCE(login_off, 0) = 0 AND merged_into IS NULL").get(uid)) return true;
  /* safety net for a brand-new dashboard only: before any login has ever been made the Architect, full access keeps Logins. Once there is
     one, a dismissed or turned-off Architect does NOT hand Logins to every full-access login (the check-up, 2026-11-17: switching the
     owner off would otherwise make everyone the Architect); putting the Architect back is a code change. */
  return !db.prepare("SELECT 1 AS x FROM users WHERE architect = 1").get() && !!whoIs(uid)?.full;
};

/* Legal (the owner, 2026-11-16: "a new subsidiary called legal that has all of the stuff that safety currently has plus this stuff ...
   only people that it is specifically given to"): the Architect and the logins in meta legal_users, given or taken by the Architect on the
   Legal page (routes/legal.ts). Not every full-access login. Inside the Legal company (X-Bobcat-Company: Legal) they get Safety's pages for
   every company (Change where their own access already changes them, View otherwise); everywhere else their own access holds. */
export const LEGAL_REACH = ["incidents", "audits", "jsas"];
export const legalUsers = (): number[] => {
  try { const r = db.prepare("SELECT value FROM meta WHERE key = 'legal_users'").get() as { value: string } | undefined; const v = JSON.parse(r?.value || "[]"); return Array.isArray(v) ? v.map(Number).filter(Number.isInteger) : []; } catch { return []; }
};
export const setLegalUsers = (ids: number[]) => db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('legal_users', ?)").run(JSON.stringify([...new Set(ids)]));
export const canLegal = (uid: number): boolean => legalUsers().includes(uid) || isArchitect(uid);

/* The org chart (the owner, 2026-11-16: "provide like an org chart that I can move people around and give them the right access"; a box is
   who reports to whom: "Their title = their pages. Their spot = whose stuff they see"). org_reports: each person's boss (Logins > Org chart,
   dash.ts /org). A boss held to a company also sees the areas of everyone under them there (all levels): their job codes and assigned areas
   are added to the boss's own (someone under them who sees the whole company: the boss does too). It only ever adds; a boss who sees only their
   own time (their title) or every company is left as their title says. Everyone under someone in another company adds nothing (not yet). */
db.exec(`CREATE TABLE IF NOT EXISTS org_reports (user_id INTEGER PRIMARY KEY, boss_id INTEGER NOT NULL, set_by TEXT, set_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS org_moves (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL DEFAULT (datetime('now')), by_name TEXT, user_id INTEGER NOT NULL, from_boss INTEGER, to_boss INTEGER);`);
/** everyone under someone on the org chart, every level down (active logins only) */
export const reportsUnder = (uid: number): number[] => (db.prepare(`WITH RECURSIVE sub(id) AS (SELECT user_id FROM org_reports WHERE boss_id = ?
    UNION SELECT o.user_id FROM org_reports o JOIN sub ON o.boss_id = sub.id)
  SELECT sub.id FROM sub JOIN users u ON u.id = sub.id WHERE u.active = 1 AND u.merged_into IS NULL`).all(uid) as { id: number }[]).map((r) => r.id).filter((id) => id !== uid);
/** what the people under a boss add to what the boss sees (null: nothing, or the boss isn't held to a company) */
const reachMemo = new Map<string, { at: number; r: { areas: string[]; wholeCo: boolean } | null }>();
/** forget the remembered reach (dash.ts: org chart changes and access changes; otherwise it's kept 20 s) */
export const forgetReach = () => reachMemo.clear();
export function reportsReach(w: Who): { areas: string[]; wholeCo: boolean } | null {
  if (w.full || w.limit !== "company" || w.company == null) return null;
  const k = `${w.id}:${w.company}`, m = reachMemo.get(k); if (m && Date.now() - m.at < 20e3) return m.r; // (review 2026-11-17: whoIs runs it on every call)
  const r = reachOf(w); if (reachMemo.size > 2000) reachMemo.clear(); reachMemo.set(k, { at: Date.now(), r }); return r;
}
function reachOf(w: Who): { areas: string[]; wholeCo: boolean } | null {
  const ids = reportsUnder(w.id); if (!ids.length) return null;
  const areas = new Set<string>(); let wholeCo = false;
  for (const id of ids) {
    const r = whoIsSaved(id); if (!r || r.full || r.limit === "none") continue;
    if ((r.company ?? r.subsidiaryId) !== w.company) continue;
    if (r.limit === "company" && !r.codes.length) wholeCo = true;
    for (const a of [...r.codes, ...r.areas]) if (a) areas.add(a.toUpperCase());
  }
  return areas.size || wholeCo ? { areas: [...areas], wholeCo } : null;
}
function withReports(w: Who): Who {
  const R = reportsReach(w); if (!R) return w;
  return { ...w, areas: [...new Set([...w.areas, ...R.areas])], codes: !w.codes.length || R.wholeCo ? [] : [...new Set([...w.codes, ...R.areas])] };
}

export function whoIs(userId: number): Who | null {
  const w0 = whoIsSaved(userId), w = w0 && !w0.full ? withGrants(withReports(w0)) : w0;
  if (w && !w.full && w.pages.entry) { const r = entryRollout(); if (r.paused && !r.keep.includes(w.id)) { const { entry: _e, ...rest } = w.pages; w.pages = rest; } }
  if (w && !w.full && w.pages.oq && /^oqs$/i.test(requestCo.getStore() || "")) {
    // every company, but Jobs and Employees only to look at (the check-up, 2026-11-17: Change carried over made it an office login everywhere)
    w.pages = Object.fromEntries(Object.entries(w.pages).filter(([k]) => OQ_REACH.includes(k)).map(([k, v]) => [k, k === "jobs" || k === "employees" ? "view" : v])) as Record<string, Level>;
    w.limit = "none"; w.company = null; w.codes = []; delete w.allowed; delete w.mvaOnly;
  }
  if (w && !w.full && /^legal$/i.test(requestCo.getStore() || "") && legalUsers().includes(w.id) && pinUnlocked(w.id)) { // (the Architect is full access already; only with their PIN typed: routes/pins.ts)
    w.pages = Object.fromEntries(LEGAL_REACH.map((p) => [p, w.pages[p] === "edit" ? "edit" : "view"])) as Record<string, Level>;
    w.limit = "none"; w.company = null; w.codes = []; delete w.allowed; delete w.mvaOnly;
  }
  return w;
}
/** Only the OQ pages, Jobs and Employees: they go straight into OQs (no other company to choose) */
export const oqOnly = (w: Who) => !w.full && !!w.pages.oq && Object.keys(w.pages).every((k) => OQ_REACH.includes(k));
/** Full access in some companies only (the owner, 2026-11-09: "Full access is given on a company by company basis. so a PM can have more
    than one"): users.full_cos = [subsidiary ids]. The older "only their own company" mark (own_co) = the company on their employee record.
    Empty = full access everywhere. */
export function fullCosOf(u: { full_cos?: string | null; own_co?: number | null; subsidiary_id: number | null }): number[] {
  let ids: number[] = []; try { const x = JSON.parse(u.full_cos || "[]"); if (Array.isArray(x)) ids = x.map(Number).filter(Number.isInteger); } catch { ids = []; }
  if (!ids.length && u.own_co && u.subsidiary_id != null) ids = [u.subsidiary_id];
  return [...new Set(ids)];
}
const coIdOf = (n: unknown) => (db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(String(n ?? "")) as { id: number } | undefined)?.id;
function whoIsSaved(userId: number): Who | null {
  const u = db.prepare("SELECT id, name, external_id AS ext, role, position, subsidiary_id, access, areas, own_co, full_cos FROM users WHERE id = ? AND active = 1").get(userId) as
    | { id: number; name: string; ext: string | null; role: string; position: string | null; subsidiary_id: number | null; access: string | null; areas: string | null; own_co: number | null; full_cos: string | null } | undefined;
  if (!u) return null;
  const lg = legacyStore.getStore(), lr = lg && lg.uid === userId ? lg.rec : null; // the access tiers check: these settings instead
  if (lr) Object.assign(u, { role: lr.role, access: lr.access, full_cos: lr.full_cos, own_co: lr.own_co });
  // preview with unsaved access: that access instead of what's saved (company names to ids, a company limit as its scopes row)
  const pv = previewStore.getStore(), ov = pv && pv.uid === userId && pv.access ? pv.access : null;
  let ovScope: { subsidiary_id: number; codes: string } | undefined;
  if (ov) {
    const idOf = (n: unknown) => (db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(String(n ?? "")) as { id: number } | undefined)?.id;
    u.role = ov.full ? "admin" : "employee";
    u.access = JSON.stringify({ pages: ov.pages ?? {}, limit: ov.limit, companies: (ov.companies ?? []).map(idOf).filter((x) => x != null), mva: ov.mva === true });
    const sid = ov.limit === "company" ? idOf(ov.company) : undefined; if (sid != null) ovScope = { subsidiary_id: sid, codes: JSON.stringify(ov.codes ?? []) };
  }
  /* full access in the companies ticked only: every page, changes too, in each of those companies (whole company, they pick one at a time);
     Logins, Access and Backups stay with full access everywhere. A preview uses the companies ticked on screen. */
  const fc = u.role !== "admin" ? [] : ov ? (ov.fullCos ?? []).map(coIdOf).filter((x): x is number => x != null) : fullCosOf(u);
  if (fc.length) {
    const ok = fc.filter((id) => db.prepare("SELECT 1 AS x FROM subsidiaries WHERE id = ? AND active = 1").get(id));
    const b0 = { id: u.id, name: u.name, ext: u.ext ?? "", subsidiaryId: u.subsidiary_id, areas: splitAreas(u.areas), full: false, pm: u.position === "PM", pages: Object.fromEntries(PAGE_IDS.map((p) => [p, "edit" as Level])) };
    if (!ok.length) return { ...b0, limit: "own", company: u.subsidiary_id, codes: [] };
    const name = requestCo.getStore() || "", picked = name ? coIdOf(name) : undefined;
    return { ...b0, limit: "company", company: picked != null && ok.includes(picked) ? picked : ok[0], codes: [], allowed: ok };
  }
  if (u.role === "admin") return { id: u.id, name: u.name, ext: u.ext ?? "", subsidiaryId: u.subsidiary_id, areas: splitAreas(u.areas), full: true, pm: u.position === "PM", pages: {}, limit: "none", company: null, codes: [] };
  let sc = ov ? ovScope : lr ? lr.scope ?? undefined : (db.prepare("SELECT subsidiary_id, codes FROM scopes WHERE user_id = ?").get(u.id) as { subsidiary_id: number; codes: string } | undefined);
  const saved = ov || lr ? cleanAccess(u.access) : savedAccess(u); // a preview sends the boxes as ticked (a position's too)
  if (saved && "positions" in saved && saved.limit === "company" && !sc && u.subsidiary_id != null) sc = { subsidiary_id: u.subsidiary_id, codes: "[]" };
  // "Only their own company" (the owner, 2026-11-09): the whole company on their employee record, whatever areas they have
  if (saved && (("wholeCo" in saved && saved.wholeCo) || ("ownCo" in saved && saved.ownCo && !("positions" in saved)))) { sc = u.subsidiary_id != null ? { subsidiary_id: u.subsidiary_id, codes: "[]" } : undefined; saved.limit = "company"; } // positions held to their company: no areas set yet = their whole company
  const base = { id: u.id, name: u.name, ext: u.ext ?? "", subsidiaryId: u.subsidiary_id, areas: splitAreas(u.areas), ...(saved?.mva ? { mvaOnly: true } : {}) };
  let pages: Record<string, Level>, limit: Limit;
  if (saved) ({ pages, limit } = saved);
  else if (sc) { pages = { ...SUPER_DEFAULT }; limit = "company"; }
  else { pages = employeePages(); limit = "own"; }
  if (limit === "companies") { // some companies: held to the one they're in now
    const ok = (saved?.companies ?? []).filter((id) => db.prepare("SELECT 1 AS x FROM subsidiaries WHERE id = ? AND active = 1").get(id));
    if (!ok.length) return { ...base, full: false, pm: u.position === "PM", pages, limit: "own", company: u.subsidiary_id, codes: [] };
    const name = requestCo.getStore() || "", picked = name ? (db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(name) as { id: number } | undefined)?.id : undefined;
    return { ...base, full: false, pm: u.position === "PM", pages, limit: "company", company: picked != null && ok.includes(picked) ? picked : ok[0], codes: [], allowed: ok };
  }
  if (limit === "company" && !sc) limit = "own"; // a company limit needs a company
  const codes = limit === "company" ? (JSON.parse(sc!.codes) as string[]).map((c) => c.toUpperCase()) : [];
  return { ...base, full: false, pm: u.position === "PM", pages, limit, company: limit === "company" ? sc!.subsidiary_id : limit === "own" ? u.subsidiary_id : null, codes };
}

/** "D01, d04" → ["D01", "D04"] */
export const splitAreas = (s: unknown) => [...new Set(String(s ?? "").toUpperCase().split(/[\s,;]+/).map((x) => x.replace(/[^A-Z0-9-]/g, "")).filter(Boolean))].slice(0, 20);
export const can = (w: Who, page: string, level: Level = "view") => w.full || w.pages[page] === "edit" || (level === "view" && w.pages[page] === "view");
/** The drilling crews (job code / area DRL) work in every area (the user, 2026-11-06: "they need access to see every area's jobs"): a login
    held to its company with DRL among its job codes or areas sees every job in that company, not just DRL's. Lineup, permits and payroll areas
    still go by their codes. */
export const allAreas = (w: Who) => [...w.codes, ...w.areas].some((c) => c.toUpperCase() === "DRL"); // DRL in their job codes or their areas (Employees)
/** Sees every company (full access, or no data limit). */
export const unlimited = (w: Who) => w.full || w.limit === "none";
/** Money (the owner, 2026-11-11: "The only people that should be able to see anything with money are full access, estimator, and eventually
    accounting roles"): costs, revenue, profit, pay amounts and rates, per diem amounts, invoice amounts, bid amounts, fuel cost. Full access
    always; any other role only with the Money tag ticked. Every screen, export and API that shows money checks this. */
export const seesMoney = (w: Who | null | undefined) => !!w && can(w, "money");
/** A job's Contract written as a price is money; a contract number (080.90016), PO, work order or town isn't. A price: "$" or USD/dollars,
    "125,000" or "1,250,000.00" (grouped by commas), "98000.00" (two decimals), "125k" / "1.2M". A bare "125000" can't be told from a PO
    number, so it shows. (Checked against every contract on file, 2026-11-11: none of them is taken for a price.) */
export const moneyText = (v: unknown) => {
  const s = String(v ?? "").trim();
  return /\$|\b(usd|dollars?)\b/i.test(s) || /^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(s) || /^\d+\.\d{2}$/.test(s) || /^\d+(\.\d+)?\s*[km]$/i.test(s);
};
/** A job's files: needs access to Job files, and the job inside the login's company and job codes (a login held to its own time has none). */
export function jobAllowed(w: Who, jobId: number): boolean {
  if (unlimited(w)) return true;
  if (w.limit !== "company") return false;
  const j = db.prepare("SELECT subsidiary_id AS sid, job_number AS n, cust FROM jobs WHERE id = ?").get(jobId) as { sid: number | null; n: string; cust: string | null } | undefined;
  if (!j || j.sid !== w.company) return false;
  if (!w.codes.length || allAreas(w)) return true;
  const p = j.n.split("-"), code = (j.cust || (p.length >= 3 && /^\d+$/.test(p[0]) ? p[1] : p[0])).toUpperCase();
  return w.codes.includes(code);
}
export const deniedMessage = (page: string, level: Level) => `Your login doesn't have ${level === "edit" ? "change" : ""} access to ${PAGE_LABEL[page] ?? page}`.replace("  ", " ");

/* ---- Positions (Logins page): a set of page boxes shared by everyone in it (Superintendent, Permits team, Safety team, Fleet Manager...).
   Changing a position's boxes changes them for everyone in it. Its data limit is the same as a login's; "company" means each person's own
   company and areas (job codes), set per person (the scopes row; without one, their employee company, whole company). A login in one or
   more positions (user_positions) uses their boxes instead of its own (users.access). Several positions together: every page any of them
   gives (Change over View), and the widest whose-data of them (every company > some companies > their company > their own time). ---- */
export type Position = { id: number; name: string; pages: Record<string, Level>; limit: Limit; companies: number[]; mva: boolean; home: string; sort: number; ownCo: boolean };
type PosRow = { id: number; name: string; access: string; home: string; sort: number };
const toPos = (r: PosRow): Position => { const a = cleanAccess(r.access)!; return { id: r.id, name: r.name, pages: a.pages, limit: a.limit, companies: a.companies ?? [], mva: !!a.mva, home: r.home || "", sort: r.sort, ownCo: !!a.ownCo }; };
export const positions = () => (db.prepare("SELECT id, name, access, home, sort FROM access_positions ORDER BY sort, name").all() as unknown as PosRow[]).map(toPos);
export function positionOf(id: number | null | undefined): Position | null {
  if (!id) return null;
  const r = db.prepare("SELECT id, name, access, home, sort FROM access_positions WHERE id = ?").get(id) as PosRow | undefined;
  return r ? toPos(r) : null;
}
/** The positions a login is in. */
export const positionsOf = (uid: number) => (db.prepare("SELECT p.id, p.name, p.access, p.home, p.sort FROM user_positions up JOIN access_positions p ON p.id = up.pos_id WHERE up.user_id = ? ORDER BY p.sort, p.name").all(uid) as unknown as PosRow[]).map(toPos);
/** Positions together: every page any gives (Change over View); the widest whose-data; "some companies" with a company position also
    gets their own company (ownCo); MVA only when every position with Incident Reports has it. */
export function combine(ps: Position[], ownCo: number | null = null) {
  // the rulebook's rule (web/rules.js), the same one the Logins page uses; held to their company only by "Only their own company" boxes = wholeCo
  return RULES.combinePositions(ps, ownCo) as { pages: Record<string, Level>; limit: Limit; companies?: number[]; mva?: true; wholeCo?: true };
}
/** A login's saved access: its positions' boxes, or what was ticked for it by hand. null: never set (the old defaults apply). */
export function savedAccess(u: { id: number; access: string | null; subsidiary_id?: number | null }): (ReturnType<typeof cleanAccess> & { positions?: Position[] }) | null {
  const ps = positionsOf(u.id);
  if (ps.length) {
    const own = ps.some((p) => p.limit === "company" || p.ownCo) ? ((db.prepare("SELECT subsidiary_id AS s FROM scopes WHERE user_id = ?").get(u.id) as { s: number } | undefined)?.s ?? u.subsidiary_id ?? null) : null;
    return { ...combine(ps, own), positions: ps };
  }
  return cleanAccess(u.access);
}
/* The first time: the groups the Logins page had as buttons become positions, plus Superintendent (what a superintendent got before
   access could be ticked), and logins whose boxes are exactly one of them are put in it, so no one's access changes. */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'access_positions_seeded'").get()) {
  const fleet = (db.prepare("SELECT id FROM subsidiaries WHERE name = 'Fleet' COLLATE NOCASE").get() as { id: number } | undefined)?.id;
  const seed: { name: string; access: { pages: Record<string, Level>; limit: Limit; companies?: number[]; mva?: boolean }; home: string }[] = [
    { name: "Superintendent", access: { pages: { ...SUPER_DEFAULT }, limit: "company" }, home: "field" },
    { name: "Permits team", access: { pages: { overview: "view", lineup: "view", crews: "view", jobs: "view", permits: "edit", requests: "edit", employees: "view" }, limit: "none" }, home: "permits" },
    { name: "Safety team", access: { pages: { incidents: "edit", audits: "edit", jsas: "edit", fleet: "view", lineup: "view", crews: "view", jobs: "view", employees: "view", announce: "edit" }, limit: "none" }, home: "" },
    ...(fleet ? [{ name: "Fleet Manager", access: { pages: { fleet: "edit", incidents: "view", jsas: "view", audits: "view" } as Record<string, Level>, limit: "companies" as Limit, companies: [fleet], mva: true }, home: "" }] : []),
  ];
  const same = (a: Record<string, string>, b: Record<string, string>) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v);
  db.exec("BEGIN");
  try {
    const add = db.prepare("INSERT INTO access_positions (name, access, home, sort) VALUES (?, ?, ?, ?)"), put = db.prepare("INSERT OR IGNORE INTO user_positions (pos_id, user_id) VALUES (?, ?)");
    const people = db.prepare("SELECT u.id, u.access, EXISTS(SELECT 1 FROM scopes s WHERE s.user_id = u.id) AS sc FROM users u WHERE u.role <> 'admin' AND u.merged_into IS NULL").all() as unknown as { id: number; access: string | null; sc: number }[];
    seed.forEach((s, i) => {
      const id = Number(add.run(s.name, JSON.stringify(s.access), s.home, i).lastInsertRowid);
      for (const p of people) {
        const a = cleanAccess(p.access);
        const fits = a ? same(a.pages, s.access.pages) && a.limit === s.access.limit && (a.companies ?? []).slice().sort().join() === (s.access.companies ?? []).slice().sort().join() && !!a.mva === !!s.access.mva
          : s.name === "Superintendent" && !!p.sc; // nothing ticked, but limited on the Access page: the old superintendent default
        if (fits && (s.access.limit !== "company" || p.sc)) put.run(id, p.id);
      }
    });
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('access_positions_seeded', datetime('now'))").run();
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}
/* 2026-11-04: a Foreman position (the user asked), with a starting set of pages; changed on the Logins page like any other. */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'pos_foreman_added'").get()) {
  if (!db.prepare("SELECT 1 AS x FROM access_positions WHERE name = 'Foreman' COLLATE NOCASE").get()) {
    const pages: Record<string, Level> = { overview: "view", entry: "edit", history: "view", crews: "view", lineup: "view", jobs: "view", jsas: "edit", audits: "view" };
    const sort = ((db.prepare("SELECT MAX(sort) AS m FROM access_positions").get() as { m: number | null }).m ?? 0) + 1;
    db.prepare("INSERT INTO access_positions (name, access, home, sort, updated_by) VALUES ('Foreman', ?, '', ?, 'Dashboard update')").run(JSON.stringify({ pages, limit: "company" }), sort);
    db.prepare("INSERT INTO access_log (by_name, user_name, what, detail) VALUES ('Dashboard update', '', 'Position added: Foreman', ?)")
      .run(`${Object.entries(pages).map(([p, v]) => `${PAGE_LABEL[p]} (${v === "edit" ? "change" : "view"})`).join(", ")}; whose data: each person's own company and areas`);
  }
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('pos_foreman_added', datetime('now'))").run();
}
/* 2026-11-05 (the user asked): the OQ Department's logins. OQs: every OQ page (Change also loads the workbook and ISN exports and sets the
   Matrix roles); Jobs and Employees for every company. Nobody is put in it; people are added on Logins. */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'pos_oq_added'").get()) {
  if (!db.prepare("SELECT 1 AS x FROM access_positions WHERE name = 'OQ Team' COLLATE NOCASE").get()) {
    const pages: Record<string, Level> = { oq: "edit", jobs: "view", employees: "view" };
    const sort = ((db.prepare("SELECT MAX(sort) AS m FROM access_positions").get() as { m: number | null }).m ?? 0) + 1;
    db.prepare("INSERT INTO access_positions (name, access, home, sort, updated_by) VALUES ('OQ Team', ?, '', ?, 'Dashboard update')").run(JSON.stringify({ pages, limit: "own" }), sort);
    db.prepare("INSERT INTO access_log (by_name, user_name, what, detail) VALUES ('Dashboard update', '', 'Position added: OQ Team', ?)")
      .run(`${Object.entries(pages).map(([p, v]) => `${PAGE_LABEL[p]} (${v === "edit" ? "change" : "view"})`).join(", ")}; whose data: their own (inside OQs: every company's Jobs and Employees)`);
  }
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('pos_oq_added', datetime('now'))").run();
}
/* 2026-11-06 (the user asked): "a Bore Superintendent Role that can see and change DRL but sees all of the jobs. Not the time but the jobs
   themselves." The Superintendent's pages plus Bore Logs and Job maps (change), held to each person's company and areas. Each person in it
   gets DRL as their area (Employees) or job code (Logins); a DRL login sees every job, but only DRL's time (dash.ts timeScopeOf).
   Nobody is put in it; people are added on Logins. */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'pos_bore_super_added'").get()) {
  if (!db.prepare("SELECT 1 AS x FROM access_positions WHERE name = 'Bore Superintendent' COLLATE NOCASE").get()) {
    const sup = db.prepare("SELECT access, home FROM access_positions WHERE name = 'Superintendent' COLLATE NOCASE").get() as { access: string; home: string } | undefined;
    const base = (sup && cleanAccess(sup.access)?.pages) || { ...SUPER_DEFAULT };
    const pages: Record<string, Level> = { ...base, borelogs: "edit", jobmap: "edit" };
    const sort = ((db.prepare("SELECT MAX(sort) AS m FROM access_positions").get() as { m: number | null }).m ?? 0) + 1;
    db.prepare("INSERT INTO access_positions (name, access, home, sort, updated_by) VALUES ('Bore Superintendent', ?, ?, ?, 'Dashboard update')").run(JSON.stringify({ pages, limit: "company" }), sup?.home || "", sort);
    db.prepare("INSERT INTO access_log (by_name, user_name, what, detail) VALUES ('Dashboard update', '', 'Position added: Bore Superintendent', ?)")
      .run(`${Object.entries(pages).map(([p, v]) => `${PAGE_LABEL[p] ?? p} (${v === "edit" ? "change" : "view"})`).join(", ")}; whose data: each person's own company and areas (DRL: every job, only DRL's time)`);
  }
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('pos_bore_super_added', datetime('now'))").run();
}
/* 2026-11-09 (the user asked): "a Drilling button that sets the access on the login page. I want it to have the same permissions that
   Rodolfo Lira has". Made once from Rodolfo Lira's access as it is that day (his positions together, or the boxes ticked for him), and he
   is put in it, so his access doesn't change; the other drillers are put in it on Logins (tick them, Set access). Tried again at each
   start until his login is there. */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'pos_drilling_added'").get()) {
  const u = db.prepare("SELECT id, name, role, access, subsidiary_id, home FROM users WHERE lower(trim(name)) = 'rodolfo lira' AND merged_into IS NULL ORDER BY active DESC, id LIMIT 1").get() as { id: number; name: string; role: string; access: string | null; subsidiary_id: number | null; home: string | null } | undefined;
  if (u && !db.prepare("SELECT 1 AS x FROM access_positions WHERE name = 'Drilling' COLLATE NOCASE").get()) {
    // nothing ticked for him: what he gets now (the old defaults: a superintendent's pages when held to an area, else an employee's)
    const sc = db.prepare("SELECT 1 AS x FROM scopes WHERE user_id = ?").get(u.id);
    const a = u.role === "admin" ? null : savedAccess(u) ?? { pages: sc ? { ...SUPER_DEFAULT } : employeePages(), limit: (sc ? "company" : "own") as Limit, companies: undefined, mva: false, positions: undefined };
    if (a && Object.keys(a.pages).length) {
      const access = { pages: a.pages, limit: a.limit, ...(a.companies?.length ? { companies: a.companies } : {}), ...(a.mva ? { mva: true } : {}) };
      const home = u.home || (a.positions || []).find((p) => p.home)?.home || "";
      const sort = ((db.prepare("SELECT MAX(sort) AS m FROM access_positions").get() as { m: number | null }).m ?? 0) + 1;
      db.exec("BEGIN");
      try {
        const pid = Number(db.prepare("INSERT INTO access_positions (name, access, home, sort, updated_by) VALUES ('Drilling', ?, ?, ?, 'Dashboard update')").run(JSON.stringify(access), home, sort).lastInsertRowid);
        db.prepare("DELETE FROM user_positions WHERE user_id = ?").run(u.id);
        db.prepare("INSERT OR IGNORE INTO user_positions (user_id, pos_id) VALUES (?, ?)").run(u.id, pid);
        db.prepare("UPDATE users SET role = 'employee', position = NULL, access = NULL WHERE id = ?").run(u.id);
        const lim = a.limit === "company" ? "each person's own company and areas" : a.limit === "none" ? "every company" : a.limit === "companies" ? "some companies" : "their own time";
        db.prepare("INSERT INTO access_log (by_name, user_name, what, detail) VALUES ('Dashboard update', '', 'Position added: Drilling', ?)")
          .run(`Copied from ${u.name}'s access: ${Object.entries(a.pages).map(([p, v]) => `${PAGE_LABEL[p] ?? p} (${v === "edit" ? "change" : "view"})`).join(", ")}; whose data: ${lim}`);
        db.prepare("INSERT INTO access_log (by_name, user_id, user_name, what, detail) VALUES ('Dashboard update', ?, ?, 'Access changed', ?)").run(u.id, u.name, `Put in the Drilling position (made from his own access, so nothing he can see or do changed)${a.positions?.length ? `; was in ${a.positions.map((p) => p.name).join(", ")}` : ""}`);
        db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('pos_drilling_added', ?)").run(JSON.stringify({ at: new Date().toISOString(), from: u.id, pos: pid }));
        db.exec("COMMIT");
      } catch (e) { db.exec("ROLLBACK"); throw e; }
    } else console.log("Drilling position not made: Rodolfo Lira's login has full access or no pages ticked");
  } else if (u) db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('pos_drilling_added', datetime('now'))").run(); // already there
}

/** What a login can open and whose data it sees, the way whoIs works it out (not as saved): the access switch-over checks it is the same
    before and after moving someone, so a saved setting read differently (own company only, a company limit with no company) can't widen it. */
export function reachKey(uid: number): string {
  const w = whoIsSaved(uid); if (!w) return "";
  return JSON.stringify([w.full, Object.keys(w.pages).sort().map((k) => `${k}:${w.pages[k]}`), w.limit, w.company, [...w.codes].sort(), [...(w.allowed ?? [])].sort((a, b) => a - b), !!w.mvaOnly]);
}
/* 2026-11-11 (code review): approving bore logs went by the role's name ("Bore Superintendent"), so renaming the role or moving people
   between roles with the same pages added or took it away without anyone seeing. Now it's a tag on the role, like Money: "Approve bore
   logs". The Bore Superintendent role gets it once, so nobody's approval changes. */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'bore_approve_tag'").get()) {
  const rows = db.prepare("SELECT id, name, access FROM access_positions WHERE lower(trim(name)) = 'bore superintendent'").all() as { id: number; name: string; access: string }[];
  for (const p of rows) {
    let a: { pages?: Record<string, string> }; try { a = JSON.parse(p.access); } catch { continue; }
    a.pages = { ...(a.pages ?? {}), boreapprove: "view" };
    db.prepare("UPDATE access_positions SET access = ? WHERE id = ?").run(JSON.stringify(a), p.id);
    db.prepare("INSERT INTO access_log (by_name, user_name, what, detail) VALUES ('Dashboard update', '', ?, ?)").run(`Role changed: ${p.name}`, "Approve bore logs: added (it went by the role's name before; now it's a tag on the role)");
  }
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('bore_approve_tag', datetime('now'))").run();
}
/* 2026-11-16 (the owner: "the load as built reports button to be given to everyone above a foreman, including OQ and Safety guys ... drilling
   can keep it"): "Load as-built reports" is a tag on the role (jobMaps.ts: reading and drawing WDR reports on the jobs a login sees, without
   Change on Job maps). Every role but Foreman gets it once; tick or untick it on any role in Logins. */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'asbuilt_tag'").get()) {
  const rows = db.prepare("SELECT id, name, access FROM access_positions WHERE lower(trim(name)) <> 'foreman'").all() as { id: number; name: string; access: string }[];
  for (const p of rows) {
    let a: { pages?: Record<string, string> }; try { a = JSON.parse(p.access); } catch { continue; }
    if (a.pages?.asbuilt) continue;
    a.pages = { ...(a.pages ?? {}), asbuilt: "edit" };
    db.prepare("UPDATE access_positions SET access = ? WHERE id = ?").run(JSON.stringify(a), p.id);
    db.prepare("INSERT INTO access_log (by_name, user_name, what, detail) VALUES ('Dashboard update', '', ?, ?)").run(`Role changed: ${p.name}`, "Load as-built reports: added (everyone above a foreman, the owner 2026-11-16)");
  }
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('asbuilt_tag', datetime('now'))").run();
}
/* 2026-11-12 (the owner: "the only people that need a +New JSA button are foremen and superintendents"): the + New JSA button on Choose a
   company and in the sidebar is a tag on the role, "New JSA button". The foreman and superintendent roles get it once; tick it on any other
   role in Logins. (The Safety team still starts JSAs on the JSAs page.) */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'jsanew_tag'").get()) {
  const rows = db.prepare("SELECT id, name, access FROM access_positions WHERE lower(name) LIKE '%foreman%' OR lower(name) LIKE '%superintendent%'").all() as { id: number; name: string; access: string }[];
  for (const p of rows) {
    let a: { pages?: Record<string, string> }; try { a = JSON.parse(p.access); } catch { continue; }
    a.pages = { ...(a.pages ?? {}), jsanew: "edit" };
    db.prepare("UPDATE access_positions SET access = ? WHERE id = ?").run(JSON.stringify(a), p.id);
    db.prepare("INSERT INTO access_log (by_name, user_name, what, detail) VALUES ('Dashboard update', '', ?, ?)").run(`Role changed: ${p.name}`, "New JSA button: added (only foremen and superintendents have the + New JSA button now)");
  }
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('jsanew_tag', datetime('now'))").run();
}
/* 2026-11-12 (the owner: superintendents and foremen ask Jared for a traffic-control setup or removal from the dashboard): the tag "Ask for
   traffic control" (routes/tcp.ts POST /ask). The foreman and superintendent roles get it once; tick it on any other role in Logins. */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'tcpask_tag'").get()) {
  const rows = db.prepare("SELECT id, name, access FROM access_positions WHERE lower(name) LIKE '%foreman%' OR lower(name) LIKE '%superintendent%'").all() as { id: number; name: string; access: string }[];
  for (const p of rows) {
    let a: { pages?: Record<string, string> }; try { a = JSON.parse(p.access); } catch { continue; }
    a.pages = { ...(a.pages ?? {}), tcpask: "edit" };
    db.prepare("UPDATE access_positions SET access = ? WHERE id = ?").run(JSON.stringify(a), p.id);
    db.prepare("INSERT INTO access_log (by_name, user_name, what, detail) VALUES ('Dashboard update', '', ?, ?)").run(`Role changed: ${p.name}`, "Ask for traffic control: added (foremen and superintendents ask for TCP setups and removals)");
  }
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('tcpask_tag', datetime('now'))").run();
}
/* 2026-11-18 (the owner's safety documents: "accessible to foremen and superintendents"; filled forms kept "on the job's Files + a Safety list"):
   the Safety forms page (Safety company: every form turned in from the Safety documents button, routes/safety.ts) given once to every role
   with the JSAs page that isn't a foreman or superintendent role, at the same level (the Safety team). Ticked like any page on Logins after that. */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'safetyforms_page'").get()) {
  const rows = db.prepare("SELECT id, name, access FROM access_positions").all() as { id: number; name: string; access: string }[], got: string[] = [];
  for (const p of rows) {
    let a: { pages?: Record<string, string> }; try { a = JSON.parse(p.access); } catch { continue; }
    const lv = a.pages?.jsas; if (lv !== "view" && lv !== "edit") continue;
    if (/foreman|superintendent/i.test(p.name)) continue; // (they fill forms in and see their own; the list of everyone's is the Safety team's)
    a.pages = { ...(a.pages ?? {}), safetyforms: lv }; got.push(p.name);
    db.prepare("UPDATE access_positions SET access = ? WHERE id = ?").run(JSON.stringify(a), p.id);
    db.prepare("INSERT INTO access_log (by_name, user_name, what, detail) VALUES ('Dashboard update', '', ?, ?)").run(`Role changed: ${p.name}`, `Safety forms: added (${lv === "edit" ? "Change" : "View"}, like its JSAs: the safety forms turned in from the Safety documents button)`);
  }
  console.log(`Safety forms page: given to ${got.length ? got.join(", ") : "no role"}`);
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('safetyforms_page', datetime('now'))").run();
}
/* 2026-11-17 (the owner: the Permits list broken up by area is for the people entering permits and "the Safety/OQ"; "adjust these easily in the
   logins page"): the switch "Permits split by area" (pmareas). Given once to every role that changes Permits and isn't a superintendent or foreman
   role, and to the Safety/OQ role(s); switched on or off for any role on Logins (a role's Extras). Full access always has it. */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'pmareas_tag'").get()) {
  const rows = db.prepare("SELECT id, name, access FROM access_positions").all() as { id: number; name: string; access: string }[], got: string[] = [];
  for (const p of rows) {
    let a: { pages?: Record<string, string> }; try { a = JSON.parse(p.access); } catch { continue; }
    const n = p.name.toLowerCase(), team = a.pages?.permits === "edit" && !/superintendent|foreman/.test(n), safetyOq = /safety/.test(n) && /\boq/.test(n);
    if (!team && !safetyOq) continue;
    a.pages = { ...(a.pages ?? {}), pmareas: "view" }; got.push(p.name);
    db.prepare("UPDATE access_positions SET access = ? WHERE id = ?").run(JSON.stringify(a), p.id);
    db.prepare("INSERT INTO access_log (by_name, user_name, what, detail) VALUES ('Dashboard update', '', ?, ?)").run(`Role changed: ${p.name}`, "Permits split by area: added (the Permits list broken up by area, for the people entering permits and Safety/OQ)");
  }
  console.log(`Permits split by area: given to ${got.length ? got.join(", ") : "no role"}`);
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('pmareas_tag', datetime('now'))").run();
}
