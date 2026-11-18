import { db, POLY_AREAS } from "./db";
import { mondayOf } from "./shared";

/*
  Which pay area (tab) a person's hours go under (the owner, 2026-11-11: "sometimes poly distribution guys work on pipeline jobs and
  vice versa. On the payroll review the only people on the atm tab should be the guys that are assigned to Poly distribution in their
  employee file"; then: the same on Payroll and Payroll Approval, and the hours go with the person, to their own company's tab):
  - someone whose company on Employees is Poly Distribution: hours on an ATM job stay on ATM; hours on a job outside Poly's areas
    (a Pipeline job, say) go under ATM too. Hours on Poly's own areas (D01, D04...) stay there.
  - anyone else: hours on an ATM job go under their own area (the first area assigned to them on Employees), or, with none, under
    their company's name (PIPELINE). Their other hours stay in the job's area.
  - the special areas (Drilling, Welders: pay groups) are never moved.
  - (the owner, 2026-11-17: "pipeline guys on a Poly job ... that doesnt make them poly employees ... they dont need to approve that payroll")
    from OWN_CO_FROM on, someone with a company on Employees that isn't Poly Distribution: hours on ANY Poly area's job (D04, FTW..., not
    just ATM) go under their own area / company too, not on Poly's review. The job's page still shows the time (that reads by job).
    People with no company on Employees stay as before (the job's area).
  It depends only on the person's Employees record (not on where they worked most), so Payroll and Payroll Approval always put the same
  hours in the same area, and an approved area-week matches the pay lines exported for it. Each line still shows the job worked.
  - Pipeline by customer (the owner, 2026-11-18: "Their Areas are not the same as Poly. It is more going to be divided by customer. So on the
    payroll approval, if it could be the customers here instead of the areas"): from CUST_FROM on, every hour of someone whose company on
    Employees is Pipeline goes under the job's customer, "PL-" + the customer code (the job's customer override on Jobs, else the code in the
    job number: PL-MAG for 01-MAG-00030; Pipeline's own Atmos jobs 01-ATM-... = PL-ATM). Their days on Poly's jobs (D04, FTW...) go under
    PL-POLY ("Poly jobs"), the owner's choice of two buttons. Drilling and Welders (pay groups) still never move. Someone working for two
    customers in a week shows under each with that customer's hours, like Poly's areas (the owner's answer). Their assigned areas on Employees
    are read the same way (MAG -> PL-MAG). A week someone had already approved under the old buttons (PIPELINE...) when this came in keeps the
    old buttons, so nothing approved is lost or taken off (approval.ts plTabsOnce, meta pl_customer_keep_weeks).
*/
export const ATM = "ATM";
/** From this week on (the week being approved when the rule came in); weeks before keep the areas they were approved under */
export const PAY_TAB_FROM = "2026-11-02";
/** Every Poly area, not just ATM, from this week on (the owner chose the week under review then, 2026-11-09; its approvals redone) */
export const OWN_CO_FROM = "2026-11-09";
/** Pipeline by customer from this week on (the week under review when the owner asked, 2026-11-18) */
export const CUST_FROM = "2026-11-09";
/** Pipeline's customer buttons start with this; their days on Poly's jobs go under PL_POLY */
export const PL = "PL-", PL_POLY = "PL-POLY";
/** The weeks that keep the buttons from before Pipeline went by customer (already approved then; approval.ts plTabsOnce) */
const keptWeeks = () => { try { return new Set<string>(JSON.parse((db.prepare("SELECT value FROM meta WHERE key = 'pl_customer_keep_weeks'").get() as { value: string } | undefined)?.value || "[]")); } catch { return new Set<string>(); } };
/** Does Pipeline go by customer in this week? (from CUST_FROM, except the weeks kept as they were) */
export const customerWeek = (week: string) => week >= CUST_FROM && !keptWeeks().has(mondayOf(week));
type Person = { poly: boolean; pipe: boolean; co: boolean; home: string };
/** old: the rule from before Pipeline went by customer (only to check what it would change, approval.ts plTabsOnce) */
export function payTabber(opt: { old?: boolean } = {}) {
  const polyId = (db.prepare("SELECT id FROM subsidiaries WHERE name = 'Poly Distribution' COLLATE NOCASE").get() as { id: number } | undefined)?.id ?? -1;
  const pipeId = (db.prepare("SELECT id FROM subsidiaries WHERE name = 'Pipeline' COLLATE NOCASE").get() as { id: number } | undefined)?.id ?? -1;
  const kept = opt.old ? null : keptWeeks();
  /** a job's customer code typed on Jobs, by job number (else the code in the job number) */
  const custOf = new Map((db.prepare("SELECT job_number AS jn, cust FROM jobs WHERE cust IS NOT NULL AND trim(cust) <> ''").all() as unknown as { jn: string; cust: string }[]).map((j) => [j.jn, j.cust.trim().toUpperCase()]));
  const special = new Set((db.prepare("SELECT code FROM pay_groups").all() as { code: string }[]).map((g) => g.code.toUpperCase()));
  const byId = new Map<number, Person>(), byKey = new Map<string, Person>();
  for (const u of db.prepare("SELECT u.id, u.name, u.external_id AS ext, u.subsidiary_id AS sub, u.areas, s.name AS co FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id").all() as unknown as { id: number; name: string; ext: string | null; sub: number | null; areas: string | null; co: string | null }[]) {
    const own = String(u.areas || "").split(/[\s,;]+/).map((a) => a.trim().toUpperCase()).filter((a) => a && a !== ATM)[0];
    const p = { poly: u.sub === polyId, pipe: u.sub === pipeId, co: u.sub != null, home: own || String(u.co || "Other").toUpperCase() };
    byId.set(u.id, p); byKey.set((u.ext || String(u.id)) + "|" + u.name, p);
  }
  /** Pipeline goes by customer on this day? (from CUST_FROM, except the weeks kept as they were) */
  const byCust = (date: string) => !!kept && date >= CUST_FROM && !kept.has(mondayOf(date));
  const tab = (p: Person | undefined, area: string, date: string, jn?: string) => {
    const a = String(area || "").toUpperCase();
    if (!a || special.has(a) || !p || date < PAY_TAB_FROM) return a;
    if (p.pipe && byCust(date)) {
      if (a.startsWith(PL)) return a; // already a customer button (a 0 entered under it)
      const c = (jn && custOf.get(jn)) || a;
      return special.has(c) ? c : POLY_AREAS.has(c) ? PL_POLY : PL + c;
    }
    if (a === ATM) return p.poly ? ATM : p.home;
    if (!p.poly && p.co && POLY_AREAS.has(a) && date >= OWN_CO_FROM) return p.home;
    return p.poly && !POLY_AREAS.has(a) ? ATM : a;
  };
  return {
    /** by user id (time entries); jn: the job number, for its customer on Jobs */ forId: (uid: number, area: string, date: string, jn?: string) => tab(byId.get(uid), area, date, jn),
    /** by a pay line's "<employee # or user id>|<name>" */ forKey: (key: string, area: string, date: string, jn?: string) => tab(byKey.get(key), area, date, jn),
    /** a Pipeline employee whose time goes by customer that day? (their assigned areas are read as customers too) */ byCustomer: (uid: number, date: string) => !!byId.get(uid)?.pipe && byCust(date),
    /** a Poly Distribution employee? (only they are expected on the ATM area) */ isPoly: (uid: number) => !!byId.get(uid)?.poly,
  };
}
