import { db } from "./db";
import { PAGE_IDS, PAGE_LABEL, Level, Who, whoIs, savedAccess, SUPER_DEFAULT, fullCosOf, withLegacy, LegacyRec, withRequestCompany, cleanAccess, Position, combine } from "./access";

/*
  Access tiers (the owner, 2026-11-11: "I want tiers of access. from bottom to top it should go, only their own time > only their own crew >
  only their own area > only their own company > all companies. I want each to have a check box for view, edit, approve ... an easy view,
  edit, approve choice for every page, area, and company. keep the money box").

  The new form of a person's access (Access2):
    reach      whose data, one tier for each action: View, Edit, Approve (edit and approve never reach wider than view)
    pages      per page: View / Edit / Approve (Approve only where there's a sign-off: Payroll Approval, Bore Logs)
    money      sees dollar amounts (the Money box)
    company    the company "their own company / area / crew" means; areas: their areas (the "own area" tier)
    extraAreas more areas on top of their own, each with View / Edit / Approve
    extraCos   more companies, each with View / Edit / Approve: their own pages there (mine) and/or extra pages only there (pages)
    mva        Incident Reports: car accidents only (a Fleet Manager)
    card       "employee": nothing set for them; they follow the Employee card (everyone with no role), as today
  Roles become starting points: a role fills a person's boxes; changing a role later doesn't change people already set.

  Step 1 (this file): every login's access today is written in the new form (toV2), and checkSame() proves the new form gives exactly the
  same access on every page in every company: it is turned back into the saved shape (legacyOf) and run through the same rules (whoIs
  with withLegacy), and compared with what they have now. Nothing is saved or changed yet.
*/
export const TIERS = ["own", "crew", "area", "company", "all"] as const;
export type Tier = (typeof TIERS)[number];
export const TIER_LABEL: Record<Tier, string> = { own: "Only their own time", crew: "Only their own crew", area: "Only their own area", company: "Only their own company", all: "All companies" };
export type Acts = { v?: true; e?: true; a?: true };
/** Pages with a sign-off step: the Approve box shows only on these */
export const APPROVE_PAGES = ["approval", "borelogs"];
/** The pages in the grid (Money is its own box; approving bore logs is the Approve box on Bore Logs) */
export const GRID_PAGES = PAGE_IDS.filter((p) => p !== "money" && p !== "boreapprove") as string[];
export type ExtraCo = { c: number; acts: Acts; mine: boolean; pages: Record<string, Acts> };
export type Access2 = {
  v: 2; full: boolean; card?: "employee";
  reach: { view: Tier; edit: Tier; approve: Tier };
  pages: Record<string, Acts>; money: boolean;
  company: number | null; areas: string[];
  extraAreas: { code: string; acts: Acts }[]; extraCos: ExtraCo[];
  mva: boolean;
};
const VEA: Acts = { v: true, e: true, a: true };
const R = (t: Tier) => ({ view: t, edit: t, approve: t });

/** Today's page levels → the boxes (Change = View + Edit, and Approve where the page has one; the Approve bore logs tag = Approve on Bore Logs) */
function boxesOf(levels: Record<string, Level>): { pages: Record<string, Acts>; money: boolean } {
  const pages: Record<string, Acts> = {};
  for (const p of GRID_PAGES) { const l = levels[p]; if (!l) continue; pages[p] = l === "edit" ? (p === "approval" ? { ...VEA } : { v: true, e: true }) : { v: true }; }
  if (levels.boreapprove) pages.borelogs = { ...(pages.borelogs ?? {}), a: true };
  return { pages, money: !!levels.money };
}
/** The boxes → today's page levels (the reverse of boxesOf) */
function levelsOf(pages: Record<string, Acts>, money: boolean): Record<string, Level> {
  const out: Record<string, Level> = {};
  for (const p of GRID_PAGES) { const b = pages[p]; if (!b) continue; if (b.e || (b.a && p === "approval")) out[p] = "edit"; else if (b.v) out[p] = "view"; }
  if (pages.borelogs?.a) out.boreapprove = "view";
  if (money) out.money = "view";
  return out;
}
/** users.co_grants as saved (every company listed, active or not, so a company turned back on keeps them) */
function rawGrants(g: string | null): { c: number; pages: Record<string, Level> }[] {
  let raw: unknown = []; try { raw = JSON.parse(g || "[]"); } catch { raw = []; }
  return (Array.isArray(raw) ? raw : []).map((x: any) => ({ c: Number(x?.c), pages: cleanAccess({ pages: x?.pages ?? {} })?.pages ?? {} }))
    .filter((x) => Number.isInteger(x.c) && Object.keys(x.pages).length);
}
type URow = { id: number; role: string; position: string | null; access: string | null; subsidiary_id: number | null; own_co: number | null; full_cos: string | null; co_grants: string | null };
const userRow = (uid: number) => db.prepare("SELECT id, role, position, access, subsidiary_id, own_co, full_cos, co_grants FROM users WHERE id = ?").get(uid) as URow | undefined;

/** Someone's access today, in the new form (the same rules as access.ts whoIsSaved, step by step) */
export function toV2(uid: number): Access2 | null {
  const u = userRow(uid); if (!u) return null;
  const sc0 = db.prepare("SELECT subsidiary_id, codes FROM scopes WHERE user_id = ?").get(uid) as { subsidiary_id: number; codes: string } | undefined;
  const base = (x: Partial<Access2>): Access2 => ({ v: 2, full: false, reach: R("own"), pages: {}, money: false, company: u.subsidiary_id, areas: [], extraAreas: [], extraCos: [], mva: false, ...x });
  const addGrants = (a: Access2) => {
    for (const g of rawGrants(u.co_grants)) {
      const b = boxesOf(g.pages).pages, x = a.extraCos.find((y) => y.c === g.c);
      if (x) x.pages = b; else a.extraCos.push({ c: g.c, acts: { ...VEA }, mine: false, pages: b });
    }
    return a;
  };
  if (u.role === "admin") {
    const fc = fullCosOf(u);
    if (!fc.length) return base({ full: true, reach: R("all"), money: true }); // full access everywhere (extras there do nothing)
    // full access in some companies: every page in those companies, one at a time
    const all = Object.fromEntries(PAGE_IDS.map((p) => [p, "edit" as Level])), b = boxesOf(all);
    return addGrants(base({ reach: R("company"), pages: b.pages, money: true, company: fc[0], extraCos: fc.slice(1).map((c) => ({ c, acts: { ...VEA }, mine: true, pages: {} })) }));
  }
  const saved = savedAccess(u) as (ReturnType<typeof savedAccess> & { wholeCo?: boolean }) | null;
  let sc = sc0;
  if (saved && saved.positions && saved.limit === "company" && !sc && u.subsidiary_id != null) sc = { subsidiary_id: u.subsidiary_id, codes: "[]" };
  if (saved && (saved.wholeCo || (saved.ownCo && !saved.positions))) { sc = u.subsidiary_id != null ? { subsidiary_id: u.subsidiary_id, codes: "[]" } : undefined; saved.limit = "company"; }
  if (!saved && !sc) return addGrants(base({ card: "employee" })); // never set: the Employee card, as today
  const levels = saved ? saved.pages : { ...SUPER_DEFAULT }, limit = saved ? saved.limit : "company", b = boxesOf(levels);
  const a = base({ pages: b.pages, money: b.money, mva: !!saved?.mva });
  if (limit === "none") { a.reach = R("all"); a.company = sc?.subsidiary_id ?? u.subsidiary_id; }
  else if (limit === "companies") {
    const list = saved?.companies ?? [];
    if (list.length) { a.reach = R("company"); a.company = list[0]; a.extraCos = list.slice(1).map((c) => ({ c, acts: { ...VEA }, mine: true, pages: {} })); }
  } else if (limit === "company" && sc) {
    const codes = (JSON.parse(sc.codes) as string[]).map((c) => String(c).toUpperCase());
    a.company = sc.subsidiary_id; a.areas = codes; a.reach = R(codes.length ? "area" : "company");
  }
  return addGrants(a);
}

/** The new form → the saved shape it stands for today (no roles: the boxes as ticked). Only for the check; nothing is saved. */
export function legacyOf(a: Access2 | null, uid: number): LegacyRec {
  if (!a) { const u = userRow(uid); return { role: u?.role ?? "employee", access: u?.access ?? null, full_cos: u?.full_cos ?? null, own_co: u?.own_co ?? null, co_grants: u?.co_grants ?? null, scope: null }; }
  const grants = a.extraCos.filter((x) => Object.keys(x.pages).length).map((x) => ({ c: x.c, pages: levelsOf(x.pages, false) }));
  const co_grants = grants.length ? JSON.stringify(grants) : null;
  if (a.full) return { role: "admin", access: null, full_cos: null, own_co: null, co_grants, scope: null };
  if (a.card === "employee") return { role: "employee", access: null, full_cos: null, own_co: null, co_grants, scope: null };
  const mine = a.extraCos.filter((x) => x.mine).map((x) => x.c), t = a.reach.view;
  let limit: string, companies: number[] | undefined, scope: LegacyRec["scope"] = null;
  if (t === "all") limit = "none";
  else if (mine.length) { limit = "companies"; companies = a.company != null && t !== "own" ? [a.company, ...mine] : mine; }
  else if (t === "own") limit = "own";
  else { limit = "company"; scope = a.company != null ? { subsidiary_id: a.company, codes: JSON.stringify(t === "company" ? [] : a.areas) } : null; }
  const access = JSON.stringify({ pages: levelsOf(a.pages, a.money), limit, ...(companies ? { companies } : {}), ...(a.mva ? { mva: true } : {}) });
  return { role: "employee", access, full_cos: null, own_co: null, co_grants, scope };
}

/** What a login can open and whose data it sees, as whoIs works it out (Money and approving bore logs: on or off) */
const keyOf = (w: Who | null) => !w ? "none" : JSON.stringify([w.full, w.pm,
  Object.keys(w.pages).filter((k) => w.pages[k]).sort().map((k) => (k === "money" || k === "boreapprove" ? k : `${k}:${w.pages[k]}`)),
  w.limit, w.company, [...w.codes].sort(),
  // a list of one company they're held to works exactly like that one company (the same Choose a company list, the same data: dash.ts /companies)
  w.allowed && !(w.allowed.length === 1 && w.allowed[0] === w.company) ? [...w.allowed].sort((x, y) => x - y) : [], !!w.mvaOnly, [...w.areas].sort()]);
const inCo = <T>(name: string, f: () => T): T => { let out!: T; withRequestCompany(name, () => { out = f(); }); return out; };
/** The companies (as the page sends them) a login can be looking at: none picked, and each company */
const contexts = () => ["", ...(db.prepare("SELECT name FROM subsidiaries ORDER BY name").all() as { name: string }[]).map((s) => s.name)];
/** The companies where the new form would give someone different access than today ("(none picked)" for no company); [] = exactly the same */
export function checkSame(uid: number, a: Access2 | null = toV2(uid), ctx = contexts()): string[] {
  const rec = legacyOf(a, uid);
  return ctx.filter((co) => inCo(co, () => keyOf(whoIs(uid))) !== inCo(co, () => withLegacy({ uid, rec }, () => keyOf(whoIs(uid))))).map((co) => co || "(none picked)");
}

/* ---- in words, for the before-and-after ---- */
const coName = (id: number | null) => id == null ? "their company" : (db.prepare("SELECT name FROM subsidiaries WHERE id = ?").get(id) as { name: string } | undefined)?.name ?? `#${id}`;
const actsText = (b: Acts) => [b.v && "view", b.e && "edit", b.a && "approve"].filter(Boolean).join(", ");
const pagesText = (p: Record<string, Acts>) => GRID_PAGES.filter((k) => p[k] && actsText(p[k])).map((k) => `${PAGE_LABEL[k] ?? k} (${actsText(p[k])})`).join(", ") || "no pages";
/** Whose data, in words: "View, edit, approve: only their own area (Poly Distribution: D03, D04)" */
export function reachText(a: Access2): string {
  const where = (t: Tier) => t === "all" ? "" : t === "own" ? "" : t === "area" || t === "crew" ? ` (${coName(a.company)}: ${a.areas.join(", ") || "no areas set"})` : ` (${coName(a.company)})`;
  const groups = new Map<Tier, string[]>();
  for (const [k, t] of [["view", a.reach.view], ["edit", a.reach.edit], ["approve", a.reach.approve]] as [string, Tier][]) (groups.get(t) ?? groups.set(t, []).get(t)!).push(k);
  return [...groups].map(([t, ks]) => `${ks.join(", ").replace(/^./, (c) => c.toUpperCase())}: ${TIER_LABEL[t].toLowerCase()}${where(t)}`).join(" · ");
}
export function v2Words(a: Access2 | null): { reach: string; pages: string; money: boolean; extras: string[] } {
  if (!a) return { reach: "", pages: "", money: false, extras: [] };
  const extras = a.extraCos.map((x) => `${coName(x.c)}: ${[x.mine && "their pages, whole company", Object.keys(x.pages).length && `also ${pagesText(x.pages)}`].filter(Boolean).join("; ")}`);
  if (a.mva) extras.push("Incident Reports: car accidents (MVA) only");
  if (a.full) return { reach: "Full access: every page, every company", pages: "", money: true, extras: [] };
  if (a.card === "employee") return { reach: "Employee card: only their own time", pages: "the Employee card's pages", money: false, extras };
  return { reach: reachText(a), pages: pagesText(a.pages), money: a.money, extras };
}
/** A role as a starting point: its boxes and whose data (a role held to a company = each person's own areas, or their whole company when no areas are set) */
export function roleStart(p: Position): { reach: string; pages: string; money: boolean; extras: string[] } {
  const c = combine([p], null) as { pages: Record<string, Level>; limit: string; companies?: number[]; mva?: boolean; wholeCo?: boolean }, b = boxesOf(c.pages);
  const tier: Tier = c.limit === "none" ? "all" : c.limit === "own" ? "own" : c.wholeCo || c.limit === "companies" ? "company" : "area";
  const extras = c.mva ? ["Incident Reports: car accidents (MVA) only"] : [];
  const reach = c.limit === "companies" ? `View, edit, approve: ${(c.companies ?? []).map(coName).join(", ")} (whole company)`
    : `View, edit, approve: ${TIER_LABEL[tier].toLowerCase()}${tier === "area" ? " (their areas; their whole company when no areas are set)" : ""}`;
  return { reach, pages: pagesText(b.pages), money: b.money, extras };
}
