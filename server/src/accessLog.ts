import { db } from "./db";
import { savedAccess, PAGE_LABEL, SUPER_DEFAULT, EMPLOYEE_DEFAULT, grantsOf, fullCosOf } from "./access";

/*
  The access change log: who changed whose access, when, and from what to what. Kept for good (access_log). Written by the Logins and
  Access pages (pages, full access, whose data they see, MVA only, home screen, username, password reset, two-step reset, unlock,
  Microsoft account and Microsoft only, login turned off / on), and the Employees page (dismissed or back, areas).
    const before = accessSnap(uid); ...change it...; logAccessChange(c, uid, before);
    logAccess(c, uid, "Password reset");
*/
type By = { id: number; name: string };
export type Snap = { full: boolean; pm: boolean; pages: Record<string, string>; limit: string; companies: string[]; company: string; codes: string[]; mva: boolean; home: string; position?: string; ownCo?: boolean; grants?: string };

/** A login's access as it stands, in the shape the log compares */
export function accessSnap(uid: number): Snap | null {
  const u = db.prepare(`SELECT u.id, u.role, u.position, u.access, u.subsidiary_id, u.home, u.own_co, u.full_cos, sc.codes, s.name AS scomp, us.name AS ucomp FROM users u LEFT JOIN scopes sc ON sc.user_id = u.id
    LEFT JOIN subsidiaries s ON s.id = sc.subsidiary_id LEFT JOIN subsidiaries us ON us.id = u.subsidiary_id WHERE u.id = ?`).get(uid) as { id: number; role: string; position: string | null; access: string | null; subsidiary_id: number | null; home: string | null; codes: string | null; scomp: string | null; ucomp: string | null } | undefined;
  if (!u) return null;
  const home = u.home || "";
  const coName = (id: number) => (db.prepare("SELECT name FROM subsidiaries WHERE id = ?").get(id) as { name: string } | undefined)?.name ?? `#${id}`;
  const grants = grantsOf(uid).map((g) => `${coName(g.c)}: ${pagesText({ pages: g.pages } as Snap)}`).join("; ");
  if (u.role === "admin") { const fc = fullCosOf(u as { full_cos?: string | null; own_co?: number | null; subsidiary_id: number | null }); return { full: true, pm: u.position === "PM", pages: {}, limit: "none", companies: fc.map(coName), company: "", codes: [], mva: false, home, ...(fc.length ? { grants } : {}) }; }
  const saved = savedAccess(u), pos = saved?.positions?.length ? saved.positions : null, hasScope = u.codes != null;
  const pages = saved ? saved.pages : hasScope ? SUPER_DEFAULT : EMPLOYEE_DEFAULT;
  let limit: string = saved ? saved.limit : hasScope ? "company" : "own"; if (limit === "company" && !hasScope && !(pos && u.ucomp)) limit = "own";
  const companies = (saved?.companies ?? []).map((id) => (db.prepare("SELECT name FROM subsidiaries WHERE id = ?").get(id) as { name: string } | undefined)?.name ?? `#${id}`);
  return { grants, full: false, pm: u.position === "PM", pages: { ...pages }, limit, companies, company: u.scomp ?? (pos ? u.ucomp ?? "" : ""), codes: hasScope ? (JSON.parse(u.codes!) as string[]) : [], mva: !!saved?.mva, home, position: pos ? pos.map((p) => p.name).join(", ") : "" };
}

const HOME_NAME: Record<string, string> = { "": "Automatic", general: "General", permits: "Permits", billing: "Billing", field: "Field" };
const lvl = (v: string) => (v === "edit" ? "change" : "view");
const limitText = (s: Snap) => s.limit === "none" ? "every company" : s.limit === "company" ? `one company: ${s.company || "?"}${s.codes.length ? ` (${s.codes.join(", ")})` : ""}`
  : s.limit === "companies" ? `some companies: ${s.companies.join(", ")}` : "only their own time";
const pagesText = (s: Snap) => Object.entries(s.pages).map(([p, v]) => `${PAGE_LABEL[p] ?? p} (${lvl(v)})`).join(", ") || "no pages";

/** What changed between two snapshots, in words ("Payroll: view → change"; "Whose data: every company → one company: Poly Distribution (D03)") */
export function accessDiff(a: Snap | null, b: Snap | null): string[] {
  if (!a || !b) return [];
  const out: string[] = [];
  if ((a.position ?? "") !== (b.position ?? "")) out.push(b.position ? `Positions: ${a.position || "none (set by hand)"} → ${b.position}` : `Positions: ${a.position} → none (set by hand)`);
  const fullIn = (s: Snap) => (s.companies.length ? `in ${s.companies.join(", ")} only` : "every company");
  if (a.full !== b.full) out.push(b.full ? `Full access turned on (${fullIn(b)})${b.pm ? ", project manager" : ""}` : `Full access taken off; now ${pagesText(b)}; whose data: ${limitText(b)}`);
  else if (b.full) {
    if (a.pm !== b.pm) out.push(b.pm ? "Project manager" : "No longer a project manager");
    if (fullIn(a) !== fullIn(b)) out.push(`Full access: ${fullIn(a)} → ${fullIn(b)}`);
  }
  else {
    for (const p of new Set([...Object.keys(a.pages), ...Object.keys(b.pages)])) {
      const x = a.pages[p], y = b.pages[p], label = PAGE_LABEL[p] ?? p;
      if (x === y) continue;
      out.push(!x ? `${label}: added (${lvl(y)})` : !y ? `${label}: taken off` : `${label}: ${lvl(x)} → ${lvl(y)}`);
    }
    if (limitText(a) !== limitText(b)) out.push(`Whose data: ${limitText(a)} → ${limitText(b)}`);
    if (a.mva !== b.mva) out.push(b.mva ? "Incident Reports: MVA only" : "Incident Reports: no longer MVA only");
    if (!!a.ownCo !== !!b.ownCo) out.push(b.ownCo ? "Only their own company" : "No longer only their own company");
    if (a.pm !== b.pm) out.push(b.pm ? "Project manager" : "No longer a project manager");
  }
  if ((a.grants || "") !== (b.grants || "")) out.push(`Other companies: ${a.grants || "none"} → ${b.grants || "none"}`);
  if (a.home !== b.home) out.push(`Home screen: ${HOME_NAME[a.home] ?? a.home} → ${HOME_NAME[b.home] ?? b.home}`);
  return out;
}

const ins = () => db.prepare("INSERT INTO access_log (by_id, by_name, user_id, user_name, what, detail) VALUES (?, ?, ?, ?, ?, ?)");
/** One line in the log. uid null: a setting for everyone. */
export function logAccess(by: By, uid: number | null, what: string, detail = "") {
  const name = uid == null ? "" : ((db.prepare("SELECT name FROM users WHERE id = ?").get(uid) as { name: string } | undefined)?.name ?? `#${uid}`);
  ins().run(by.id, by.name, uid, name, what, detail.slice(0, 2000));
}
/** Log what changed in someone's access since `before` (nothing is written when nothing changed) */
export function logAccessChange(by: By, uid: number, before: Snap | null, what = "Access changed") {
  const d = accessDiff(before, accessSnap(uid)); if (d.length) logAccess(by, uid, what, d.join("; "));
}
