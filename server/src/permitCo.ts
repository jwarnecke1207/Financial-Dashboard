import { AsyncLocalStorage } from "node:async_hooks";
import type { Request, Response, NextFunction } from "express";
import { db } from "./db";
import { whoIs, unlimited, requestCompanyName } from "./access";

/*
  Permits belong to a company (the user, 2026-11-05: "all of the permits are different. They shouldn't carry over companies"; Poly's
  permits were showing in Pipeline). permits.subsidiary_id is the company a permit was made in; the Permits page, Permit Requests,
  their counts, search and map show only the company the page is in (X-Bobcat-Company). All companies (full access) shows every one.
  A login held to a company only ever gets its own. Every permit before this was an Atmos one: Poly Distribution's.
  The queries use two SQL functions that read the request's company: in_co(subsidiary_id) and cur_co() (for new permits).
*/
try { db.exec("ALTER TABLE permits ADD COLUMN subsidiary_id INTEGER"); } catch { /* already there */ }
db.exec("CREATE INDEX IF NOT EXISTS idx_permits_co ON permits(subsidiary_id)");
const coId = (name: string) => (name ? (db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(name) as { id: number } | undefined)?.id ?? null : null);
export const POLY_ID = coId("Poly Distribution");
if (POLY_ID != null && !db.prepare("SELECT 1 AS x FROM meta WHERE key = 'permits_co_set'").get()) {
  const n = db.prepare("UPDATE permits SET subsidiary_id = ? WHERE subsidiary_id IS NULL").run(POLY_ID).changes;
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('permits_co_set', ?)").run(JSON.stringify({ at: new Date().toISOString(), poly: n }));
  console.log(`Permits: ${n} existing permits set to Poly Distribution`);
}

const store = new AsyncLocalStorage<{ co: number | null }>();
/** in_co(sid): the permit is in the company this request is for (no company: every one) */
db.function("in_co", (sid: unknown) => { const s = store.getStore(); return !s || s.co == null || Number(sid) === s.co ? 1 : 0; });
/** cur_co(): the company a new permit goes in (All companies: Poly Distribution, where the Atmos permits are) */
db.function("cur_co", () => store.getStore()?.co ?? POLY_ID);

/** The company a request's permits are held to: the page's company; a login held to a company, always its own. null: all of them. */
function companyFor(req: Request): number | null {
  const w = req.user ? whoIs(req.user.id) : null;
  if (w && !unlimited(w)) return w.company ?? w.subsidiaryId ?? -1; // -1: nothing
  const name = requestCompanyName();
  return /^oqs$/i.test(name) ? null : coId(name);
}
/** Router middleware: hold this request's permit queries to its company (loading the permit workbook: always Poly Distribution's). */
export function permitCoScope(req: Request, _res: Response, next: NextFunction) {
  const co = req.baseUrl.endsWith("/permits") && req.path === "/import" ? POLY_ID : companyFor(req);
  store.run({ co }, next);
}
/** Run fn with permits held to one company (the leak sheets make permits in the job's company). */
export const inPermitCo = <T>(co: number | null, fn: () => T) => store.run({ co }, fn);
