import { db } from "./db";
import { isArchitect, unlimited, Who } from "./access";
import { RULES } from "./rules";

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

/*
  Bid lists by company (the owner, 2026-11-19: "I want to make a project management tab for Poly Distribution. Again, we really only need the bid
  jobs. I want it to be very similar. Use the bids page and the job costing"; owner's answers: one Poly list that the owner picks people for, every
  won Poly bid with a price goes on it by itself; the money view only, no footage). bid_books.subsidiary_id = the company the list belongs to (its
  page shows only that company's lists; null = every company); bid_books.auto = the list fills itself from the Bids page (syncAutoBooks).
*/
for (const c of ["subsidiary_id INTEGER", "auto INTEGER NOT NULL DEFAULT 0"]) { try { db.exec(`ALTER TABLE bid_books ADD COLUMN ${c}`); } catch { /* already there */ } }
const coIdOf = (name: string) => (db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(name) as { id: number } | undefined)?.id ?? null;
/* one time: the lists made before (David Latimer's) are Pipeline's */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'bid_books_company_2026'").get()) {
  const pl = coIdOf("Pipeline"), n = pl ? Number(db.prepare("UPDATE bid_books SET subsidiary_id = ? WHERE subsidiary_id IS NULL").run(pl).changes) : 0;
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('bid_books_company_2026', ?)").run(JSON.stringify({ at: new Date().toISOString(), pipeline: n }));
  if (n) console.log(`Bid lists: ${n} list(s) made before lists had a company set to Pipeline`);
}
/* one time: Poly Distribution's list, filled from the Bids page; nobody on it until the Architect picks them */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'poly_bid_book'").get()) {
  const poly = coIdOf("Poly Distribution");
  if (poly) {
    const id = Number(db.prepare("INSERT INTO bid_books (name, created_by, subsidiary_id, auto) VALUES ('Poly Distribution', 'Dashboard update', ?, 1)").run(poly).lastInsertRowid);
    db.prepare("INSERT INTO bid_project_log (book_id, by_name, what) VALUES (?, 'Dashboard update', ?)").run(id, "Made Poly Distribution's bid list: every won Poly bid with a price goes on it by itself (Bids page)");
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('poly_bid_book', ?)").run(JSON.stringify({ at: new Date().toISOString(), id }));
  }
}

/** ATM4029, JBC-1161, 01-ATM-04029 -> "ATM-4029"; Poly's area codes too: 01-D04-00664, D02-114 -> "D04-664" (null when it isn't letters and a number) */
export const jobKey = (v: unknown): string | null => {
  const m = String(v ?? "").trim().toUpperCase().match(/^(?:\d{2}-)?([A-Z]{2,5}|[A-Z]\d{2})[-\s]?0*(\d{1,7})$/);
  return m ? `${m[1]}-${Number(m[2])}` : null;
};

/** the companies of the lists this login is on ("*" = a list for every company): the page shows Project Management in Poly only to them */
export const bidCosOf = (uid: number): string[] => {
  const ids = booksOf(uid); if (!ids.length) return [];
  return [...new Set((db.prepare(`SELECT s.name FROM bid_books b LEFT JOIN subsidiaries s ON s.id = b.subsidiary_id WHERE b.id IN (${ids.map(() => "?").join(",")})`).all(...ids) as { name: string | null }[]).map((r) => r.name ?? "*"))];
};

/** the lists that fill themselves (Poly's): every bid marked Won on the Bids page goes on it when its job is in the list's company, or when it isn't a
    job yet (the Bids page is Poly's bid schedule: the owner, 2026-11-18, "The poly bids should not carry over to the pipeline page"). The owner,
    2026-11-19 ("theres nothing on it ... any project that doesnt have a bid price, it can be edited by anyone who has access to this page but keep
    a log"): a won bid with no price, or not made a job yet, is on the list too; the page fills in its bid price (price_typed) and job number
    (job_typed), logged (bidProjects.ts /fill). The Bids page's own price and job win once it has them. A bid no longer won comes off (kept). One the
    Architect took off or moved to another list by hand stays where they put it. A line's key is its job's letters and number, or BID-<bid id>. */
const AUTO_OFF = "Bids page (no longer a won bid or BID job)";
const WORD: Record<string, string> = { job_key: "job number", job_text: "job number", customer: "customer", name: "bid name", location: "location", bid_date: "bid date", bid_price: "bid price", fcc: "analyst" };
/* Poly's bid jobs from Jobs (the owner, 2026-11-19: "Please pull all of the Poly Distribution Bid Jobs into here ... for the jobs already being
   worked, it should have their Job costing info + a place for the user to enter the bid price"): every open Poly job whose description starts
   with BID (the rulebook's isBidJob, the purple Bid tag on Jobs) goes on Poly's list (source 'job'); its bid price is typed on the page (logged).
   One already on stays when the job closes (marked complete on the page: done_at); it comes off (kept) only when it's no longer a BID job.
   A won bid on the same job shares its line (the bid's price wins). */
for (const c of ["price_typed REAL", "job_typed TEXT", "typed_by TEXT", "typed_at TEXT", "done_at TEXT", "done_by TEXT"]) { try { db.exec(`ALTER TABLE bid_projects ADD COLUMN ${c}`); } catch { /* already there */ } }
export function syncAutoBooks() {
  try { syncBooks(); } catch (e) { console.error("Bid lists: the Bids page sync failed", e); } // (the bids table is made by routes/bids.ts: not there yet at the very first start)
}
function syncBooks() {
  const books = db.prepare("SELECT id, name, subsidiary_id AS co FROM bid_books WHERE auto = 1 AND removed_at IS NULL AND subsidiary_id IS NOT NULL").all() as { id: number; name: string; co: number }[];
  if (!books.length) return;
  const POLY = coIdOf("Poly Distribution");
  const bids = db.prepare(`SELECT b.id, b.name, b.customer, b.location, b.amount, COALESCE(NULLIF(b.job_number, ''), j.job_number) AS n, b.bid_date AS d, b.analyst,
      COALESCE(j.subsidiary_id, (SELECT subsidiary_id FROM jobs WHERE job_number = b.job_number COLLATE NOCASE)) AS sub
    FROM bids b LEFT JOIN jobs j ON j.id = b.job_id WHERE b.status = 'won' AND b.removed_at IS NULL ORDER BY b.id`).all() as { id: number; name: string; customer: string; location: string; amount: number | null; n: string | null; d: string | null; analyst: string; sub: number | null }[];
  const jobCo = db.prepare("SELECT subsidiary_id AS sub FROM jobs WHERE job_number = ? COLLATE NOCASE");
  const log = db.prepare("INSERT INTO bid_project_log (book_id, bid_project_id, by_name, what, before, after) VALUES (?, ?, 'Bids page', ?, ?, ?)");
  const put = db.prepare("UPDATE bid_projects SET job_key = ?, job_text = ?, customer = ?, name = ?, location = ?, bid_date = ?, bid_price = ?, fcc = ?, bid_id = ?, source = 'bid', removed_at = NULL, removed_by = NULL, updated_at = datetime('now') WHERE id = ?");
  db.exec("BEGIN");
  try {
    for (const bk of books) {
      const elsewhere = new Set((db.prepare("SELECT p.job_key AS k FROM bid_projects p JOIN bid_books b ON b.id = p.book_id WHERE p.removed_at IS NULL AND b.removed_at IS NULL AND p.book_id <> ?").all(bk.id) as { k: string }[]).map((r) => r.k));
      const rows = db.prepare("SELECT id, job_key, job_text, customer, name, location, bid_date, bid_price, fcc, bid_id, source, price_typed, job_typed, removed_at, removed_by FROM bid_projects WHERE book_id = ?").all(bk.id) as Record<string, any>[];
      const byBid = new Map(rows.filter((r) => r.bid_id != null).sort((a, b) => (a.removed_at ? 0 : 1) - (b.removed_at ? 0 : 1)).map((r) => [Number(r.bid_id), r])), byKey = new Map(rows.map((r) => [String(r.job_key), r]));
      const keep = new Set<number>();
      for (const b of bids) {
        let o = byBid.get(b.id);
        const typed = !b.n && o?.job_typed ? String(o.job_typed) : "", jn = b.n || typed;
        const sub = b.n ? b.sub : typed ? ((jobCo.get(typed) as { sub: number | null } | undefined)?.sub ?? null) : null;
        if (!(sub == null ? bk.co === POLY : sub === bk.co)) continue; // another company's job
        const k = jobKey(jn) ?? `BID-${b.id}`;
        if (elsewhere.has(k)) continue; // on another list by hand
        const holder = byKey.get(k);
        if (o && holder && holder.id !== o.id) { // made a job that already has its own line here: that line carries on, this one is taken off (kept)
          db.prepare("UPDATE bid_projects SET removed_at = datetime('now'), removed_by = ? WHERE id = ? AND removed_at IS NULL").run(`Bids page (now ${jn}, on its own line)`, o.id);
          if (holder.price_typed == null && o.price_typed != null) db.prepare("UPDATE bid_projects SET price_typed = ?, typed_by = ?, typed_at = ? WHERE id = ?").run(o.price_typed, o.typed_by ?? null, o.typed_at ?? null, holder.id);
          db.prepare("UPDATE bid_projects SET job_typed = COALESCE(job_typed, ?) WHERE id = ?").run(o.job_typed ?? null, holder.id);
          holder.price_typed ??= o.price_typed; holder.job_typed ??= o.job_typed; o = holder;
        }
        o ??= holder;
        const price = Number(b.amount) > 0 ? Number(b.amount) : Number(o?.price_typed ?? 0);
        const v = { job_key: k, job_text: jn, customer: b.customer || "", name: b.name || "", location: b.location || "", bid_date: String(b.d || "").slice(0, 10), bid_price: price, fcc: b.analyst || "", bid_id: b.id };
        if (!o) {
          const id = Number(db.prepare("INSERT INTO bid_projects (job_text, customer, name, location, bid_date, bid_price, fcc, bid_id, source, book_id, job_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'bid', ?, ?)").run(v.job_text, v.customer, v.name, v.location, v.bid_date, v.bid_price, v.fcc, v.bid_id, bk.id, k).lastInsertRowid);
          keep.add(id); log.run(bk.id, id, `The won bid "${b.name}"${jn ? ` (${jn})` : ""} came on the list from the Bids page`, null, JSON.stringify(v)); continue;
        }
        keep.add(Number(o.id));
        if (o.removed_at && !String(o.removed_by ?? "").startsWith("Bids page")) continue; // taken off by hand: stays off
        const diff = (Object.keys(v) as (keyof typeof v)[]).filter((c) => String(o![c] ?? "") !== String(v[c] ?? ""));
        if (!o.removed_at && !diff.length && o.source === "bid") continue;
        put.run(v.job_key, v.job_text, v.customer, v.name, v.location, v.bid_date, v.bid_price, v.fcc, v.bid_id, o.id);
        log.run(bk.id, o.id, o.removed_at ? `Back on the list: "${b.name}" is a won bid again (Bids page)` : `Changed: ${[...new Set(diff.map((c) => WORD[c]).filter(Boolean))].join(", ")}`, JSON.stringify(Object.fromEntries(diff.map((c) => [c, o![c]]))), JSON.stringify(Object.fromEntries(diff.map((c) => [c, v[c]]))));
        byKey.set(k, o);
      }
      // Poly's BID jobs (open ones come on; one on the list stays while it's still a BID job, open or closed)
      const bidJobs = (db.prepare("SELECT id, job_number AS n, description AS d, COALESCE(cust, '') AS cust, CASE WHEN active = 1 AND closed_at IS NULL THEN 1 ELSE 0 END AS open FROM jobs WHERE subsidiary_id = ? AND job_number NOT LIKE '%-00000'").all(bk.co) as { id: number; n: string; d: string; cust: string; open: number }[])
        .filter((j) => RULES.isBidJob(j.n, j.d));
      for (const j of bidJobs) {
        const k = jobKey(j.n); if (!k || elsewhere.has(k)) continue;
        const o = byKey.get(k);
        if (o && keep.has(Number(o.id))) continue; // a won bid's line already
        if (!o && !j.open) continue; // a closed job not on the list: left off
        const v = { job_key: k, job_text: j.n, customer: j.cust, name: RULES.jobKindLess(j.n, j.d) || j.d, location: "", bid_date: String(o?.bid_date ?? ""), bid_price: Number(o?.price_typed ?? 0), fcc: String(o?.fcc ?? ""), bid_id: null as number | null };
        if (!o) {
          const id = Number(db.prepare("INSERT INTO bid_projects (job_text, customer, name, location, bid_date, bid_price, fcc, source, book_id, job_key) VALUES (?, ?, ?, ?, ?, ?, ?, 'job', ?, ?)").run(v.job_text, v.customer, v.name, v.location, v.bid_date, v.bid_price, v.fcc, bk.id, k).lastInsertRowid);
          keep.add(id); byKey.set(k, { id, job_key: k, source: "job" }); log.run(bk.id, id, `The bid job ${j.n} came on the list (Jobs: its description starts with BID)`, null, JSON.stringify(v)); continue;
        }
        keep.add(Number(o.id));
        if (o.removed_at && !String(o.removed_by ?? "").startsWith("Bids page")) continue; // taken off by hand: stays off
        const diff = (["job_text", "customer", "name", "bid_price"] as const).filter((c) => String(o[c] ?? "") !== String(v[c] ?? ""));
        if (!o.removed_at && !diff.length && o.source === "job") continue;
        db.prepare("UPDATE bid_projects SET job_text = ?, customer = ?, name = ?, bid_price = ?, bid_id = NULL, source = 'job', removed_at = NULL, removed_by = NULL, updated_at = datetime('now') WHERE id = ?").run(v.job_text, v.customer, v.name, v.bid_price, o.id);
        log.run(bk.id, o.id, o.removed_at ? `Back on the list: ${j.n} is a BID job (Jobs)` : `Changed: ${[...new Set(diff.map((c) => WORD[c]).filter(Boolean))].join(", ")}`, JSON.stringify(Object.fromEntries(diff.map((c) => [c, o[c]]))), JSON.stringify(Object.fromEntries(diff.map((c) => [c, v[c]]))));
      }
      for (const o of rows) if (!o.removed_at && (o.source === "bid" || o.source === "job") && !keep.has(Number(o.id)) && !elsewhere.has(String(o.job_key))) {
        db.prepare("UPDATE bid_projects SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(AUTO_OFF, o.id);
        log.run(bk.id, o.id, `Came off the list: ${o.job_text || o.name} is no longer a won bid on the Bids page or a BID job on Jobs (kept)`, null, null);
      }
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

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
