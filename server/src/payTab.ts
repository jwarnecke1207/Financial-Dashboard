import { db, POLY_AREAS } from "./db";

/*
  Which pay area (tab) a person's hours go under (the owner, 2026-11-11: "sometimes poly distribution guys work on pipeline jobs and
  vice versa. On the payroll review the only people on the atm tab should be the guys that are assigned to Poly distribution in their
  employee file"; then: the same on Payroll and Payroll Approval, and the hours go with the person, to their own company's tab):
  - someone whose company on Employees is Poly Distribution: hours on an ATM job stay on ATM; hours on a job outside Poly's areas
    (a Pipeline job, say) go under ATM too. Hours on Poly's own areas (D01, D04...) stay there.
  - anyone else: hours on an ATM job go under their own area (the first area assigned to them on Employees), or, with none, under
    their company's name (PIPELINE). Their other hours stay in the job's area.
  - the special areas (Drilling, Welders: pay groups) are never moved.
  It depends only on the person's Employees record (not on where they worked most), so Payroll and Payroll Approval always put the same
  hours in the same area, and an approved area-week matches the pay lines exported for it. Each line still shows the job worked.
*/
export const ATM = "ATM";
/** From this week on (the week being approved when the rule came in); weeks before keep the areas they were approved under */
export const PAY_TAB_FROM = "2026-11-02";
type Person = { poly: boolean; home: string };
export function payTabber() {
  const polyId = (db.prepare("SELECT id FROM subsidiaries WHERE name = 'Poly Distribution' COLLATE NOCASE").get() as { id: number } | undefined)?.id ?? -1;
  const special = new Set((db.prepare("SELECT code FROM pay_groups").all() as { code: string }[]).map((g) => g.code.toUpperCase()));
  const byId = new Map<number, Person>(), byKey = new Map<string, Person>();
  for (const u of db.prepare("SELECT u.id, u.name, u.external_id AS ext, u.subsidiary_id AS sub, u.areas, s.name AS co FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id").all() as unknown as { id: number; name: string; ext: string | null; sub: number | null; areas: string | null; co: string | null }[]) {
    const own = String(u.areas || "").split(/[\s,;]+/).map((a) => a.trim().toUpperCase()).filter((a) => a && a !== ATM)[0];
    const p = { poly: u.sub === polyId, home: own || String(u.co || "Other").toUpperCase() };
    byId.set(u.id, p); byKey.set((u.ext || String(u.id)) + "|" + u.name, p);
  }
  const tab = (p: Person | undefined, area: string, date: string) => {
    const a = String(area || "").toUpperCase();
    if (!a || special.has(a) || !p || date < PAY_TAB_FROM) return a;
    if (a === ATM) return p.poly ? ATM : p.home;
    return p.poly && !POLY_AREAS.has(a) ? ATM : a;
  };
  return {
    /** by user id (time entries) */ forId: (uid: number, area: string, date: string) => tab(byId.get(uid), area, date),
    /** by a pay line's "<employee # or user id>|<name>" */ forKey: (key: string, area: string, date: string) => tab(byKey.get(key), area, date),
    /** a Poly Distribution employee? (only they are expected on the ATM area) */ isPoly: (uid: number) => !!byId.get(uid)?.poly,
  };
}
