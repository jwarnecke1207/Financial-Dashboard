import { db } from "./db";
import { isArchitect, unlimited, Who } from "./access";

/*
  Bid jobs and who sees them (the owner, 2026-11-18: project management "will really only be for Bid jobs (jobs that have a number in the bid
  price column that were awarded to Bobcat)"; "this is David Latimer's sheet. These are all his jobs and he is the only person who should see
  them. However there will be others who have similar needs so it needs to be set up in a way that i can segregate it").
  A bid list (bid_books) is one person's sheet: the Architect makes it and picks who sees it (bid_book_people). Its bid jobs (bid_projects) come
  from that person's Bid Projects workbook (rows awarded to Bobcat with a number in Bid Price) or from a bid marked Won with a price on the Bids
  page that the Architect puts on a list. A bid job is matched to its dashboard job by its letters and number (ATM4029 = 01-ATM-04029).
  Only the Architect and the list's people see a bid job: its money, its target profit, and the footage project on that job (projects.ts).
  Nothing is erased: lists and bid jobs taken off keep removed_at, and every change is in bid_project_log.
*/
db.exec(`
  CREATE TABLE IF NOT EXISTS bid_books (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    created_by TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), removed_at TEXT, removed_by TEXT
  );
  CREATE TABLE IF NOT EXISTS bid_book_people (
    book_id INTEGER NOT NULL REFERENCES bid_books(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    PRIMARY KEY (book_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS bid_projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL REFERENCES bid_books(id),
    job_key TEXT NOT NULL,                          -- letters-number, e.g. ATM-4029 (matches 01-ATM-04029)
    job_text TEXT NOT NULL DEFAULT '',              -- the job number as the sheet or the bid has it
    customer TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '', location TEXT NOT NULL DEFAULT '', bid_date TEXT NOT NULL DEFAULT '',
    bid_price REAL NOT NULL DEFAULT 0, awarded REAL,
    sup TEXT NOT NULL DEFAULT '', fcc TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'workbook',        -- workbook, bid (a won bid on the Bids page)
    bid_id INTEGER,
    target_pct REAL,                                -- the target profit %, set on the dashboard (a workbook load never touches it)
    target_by TEXT, target_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT, removed_at TEXT, removed_by TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_bid_projects_key ON bid_projects(book_id, job_key);
  CREATE TABLE IF NOT EXISTS bid_project_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER, bid_project_id INTEGER, by_id INTEGER, by_name TEXT, at TEXT NOT NULL DEFAULT (datetime('now')),
    what TEXT NOT NULL, before TEXT, after TEXT
  );
`);

// one target profit % for a whole list (the owner, 2026-11-18: "i want the target profit percentage to apply to the whole page ... the way that the
// page on the fleet tab lets you input the gas price"); bid_projects.target_pct (one job at a time) is no longer used
for (const c of ["target_pct REAL", "target_by TEXT", "target_at TEXT"]) { try { db.exec(`ALTER TABLE bid_books ADD COLUMN ${c}`); } catch { /* already there */ } }

/** ATM4029, JBC-1161, 01-ATM-04029 -> "ATM-4029" (null when it isn't letters and a number) */
export const jobKey = (v: unknown): string | null => {
  const m = String(v ?? "").trim().toUpperCase().match(/^(?:\d{2}-)?([A-Z]{2,5})[-\s]?0*(\d{1,7})$/);
  return m ? `${m[1]}-${Number(m[2])}` : null;
};

/** the lists this login sees: every live one for the Architect, else the ones it was given */
export const booksOf = (uid: number): number[] => (isArchitect(uid)
  ? db.prepare("SELECT id FROM bid_books WHERE removed_at IS NULL").all()
  : db.prepare("SELECT b.id FROM bid_books b JOIN bid_book_people p ON p.book_id = b.id WHERE b.removed_at IS NULL AND p.user_id = ?").all(uid)
).map((r) => Number((r as { id: number }).id));

/** dashboard jobs by key (01- jobs win over another company's same letters and number) */
export function jobsByKey() {
  const out = new Map<string, { id: number; n: string; sub: number | null }>();
  for (const r of db.prepare("SELECT id, job_number AS n, subsidiary_id AS sub FROM jobs ORDER BY CASE WHEN job_number LIKE '01-%' THEN 1 ELSE 0 END, id").all() as { id: number; n: string; sub: number | null }[]) {
    const k = jobKey(r.n); if (k) out.set(k, r);
  }
  return out;
}

/** the keys of every live bid job, with the lists each is on */
function bidKeys() {
  const out = new Map<string, Set<number>>();
  for (const r of db.prepare("SELECT p.job_key AS k, p.book_id AS b FROM bid_projects p JOIN bid_books b ON b.id = p.book_id WHERE p.removed_at IS NULL AND b.removed_at IS NULL").all() as { k: string; b: number }[])
    (out.get(r.k) ?? out.set(r.k, new Set()).get(r.k)!).add(r.b);
  return out;
}

/** a job's bid lists: null = not a bid job; else whether this login may see it (the Architect or someone on one of its lists) */
export function bidJobFor(w: Who, jobNumber: string): null | { mine: boolean } {
  const k = jobKey(jobNumber); if (!k) return null;
  const lists = bidKeys().get(k); if (!lists) return null;
  if (isArchitect(w.id)) return { mine: true };
  const mine = new Set(booksOf(w.id));
  return { mine: [...lists].some((b) => mine.has(b)) };
}

/** for a list of job numbers at once: the ones that are bid jobs this login may NOT see */
export function hiddenBidJobs(w: Who): (jobNumber: string) => boolean {
  if (isArchitect(w.id)) return () => false;
  const keys = bidKeys(), mine = new Set(booksOf(w.id));
  return (n: string) => { const k = jobKey(n), lists = k ? keys.get(k) : undefined; return !!lists && ![...lists].some((b) => mine.has(b)); };
}

/** may this login put the job with this key on a list by loading a workbook (the security check, 2026-11-19: a list's person could load any
    job, in any company, and then see its costs and project while everyone else lost sight of it)? The Architect: any job. Anyone else: a
    job of their own company (or companies), whatever their job codes (a list's jobs are seen "whatever their job codes", the owner 2026-11-18);
    a job not on the dashboard yet only when Job Costing has no line for it in another company. */
export function keyAllowed(w: Who, key: string, byKey: ReturnType<typeof jobsByKey>): boolean {
  if (isArchitect(w.id) || unlimited(w)) return true;
  const mine = new Set([w.company, ...(w.allowed ?? [])].filter((x): x is number => x != null));
  const job = byKey.get(key); if (job) return job.sub != null && mine.has(job.sub);
  const names = new Set((db.prepare(`SELECT name FROM subsidiaries WHERE id IN (${[...mine].map(() => "?").join(",") || "NULL"})`).all(...mine) as { name: string }[]).map((r) => r.name.toLowerCase()));
  return (db.prepare("SELECT project_number AS n, company AS c FROM job_costs").all() as { n: string; c: string | null }[])
    .every((r) => jobKey(r.n) !== key || names.has(String(r.c ?? "").toLowerCase()));
}

/** the bid jobs on this login's lists that are dashboard jobs: their job ids */
export function myBidJobIds(w: Who): Set<number> {
  const mine = booksOf(w.id); if (!mine.length) return new Set();
  const byKey = jobsByKey(), out = new Set<number>();
  for (const r of db.prepare(`SELECT job_key AS k FROM bid_projects WHERE removed_at IS NULL AND book_id IN (${mine.map(() => "?").join(",")})`).all(...mine) as { k: string }[]) {
    const j = byKey.get(r.k); if (j) out.add(j.id);
  }
  return out;
}
