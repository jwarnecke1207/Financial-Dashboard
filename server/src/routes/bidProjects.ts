import express, { Router, Request } from "express";
import * as XLSX from "xlsx";
import { db } from "../db";
import { whoIs, can, deniedMessage, seesMoney, isArchitect, requestCompanyName, Who } from "../access";
import { logAccess } from "../accessLog";
import { HttpError, centralToday } from "../shared";
import { norm, lev } from "../fuzzy";
import { RULES } from "../rules";
import { jobKey, booksOf, jobsByKey, keyAllowed, syncAutoBooks } from "../bidBooks";
import { projOf, summary } from "./projects";
import { pendingInvoices } from "./jobCosts";

/*
  Bid jobs on the Project Management page (the owner, 2026-11-18): bid lists (one person's sheet each, see bidBooks.ts), their bid jobs with the
  numbers from Job Costing, and the target profit % the person sets: "take the bid price and let the user set the target profit percentage. When
  the user sets the percentage, I want it to calculate the percentage of costs accumulated to the target costs allowed".
    target cost = bid price x (1 - target profit %); cost used = cost to date (Job Costing's NetSuite report) / target cost.
    The target profit % is one per list (2026-11-18: "i want the target profit percentage to apply to the whole page"), set at the top of the list
    like Fleet's fuel price. Revenue = Job Costing's revenue (plus invoices recorded since the report); revenue used = revenue / bid price.
  Who: the Projects page (View) and a bid list given to them, or the Architect (every list). Dollars and the target need the Money tag.
  The Architect makes the lists, picks who sees each, puts won bids from the Bids page on a list, moves or takes a bid job off.
  Loading a person's Bid Projects workbook (preview, then apply): the Architect, or someone on that list with Change on Projects.
  Company by company (the owner, 2026-11-19, Poly Distribution's Project Management): inside a company the page shows only that company's lists
  (bid_books.subsidiary_id; a list made inside a company is that company's). Poly's list fills itself from the Bids page (bidBooks.ts
  syncAutoBooks, run when the page opens): no workbook for it.
*/
export const bidProjectsRouter = Router();

const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const me = (req: Request): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  // a bid list given to them (Logins > Given just to them) is all a person needs: the page and that list's dollars (the owner, 2026-11-19: "an easy
  // way to give access. Make it an extra thing on the login")
  if (!can(w, "projects") && !isArchitect(w.id) && !booksOf(w.id).length) throw new HttpError(403, deniedMessage("projects", "view"));
  return w;
};
/** may this login see the dollars on its bid lists? Money (full access / the Money tag), or a list given to it (only its own lists' rows reach it) */
const listMoney = (w: Who) => seesMoney(w) || booksOf(w.id).length > 0;
const arch = (req: Request) => { const w = me(req); if (!isArchitect(w.id)) throw new HttpError(403, "Only the Architect makes bid lists and picks who sees them"); return w; };
const str = (v: unknown, n = 200) => (v == null ? "" : String(v)).replace(/\s+/g, " ").trim().slice(0, n);
const log = (w: Who, book: number | null, bp: number | null, what: string, before: unknown, after: unknown) =>
  db.prepare("INSERT INTO bid_project_log (book_id, bid_project_id, by_id, by_name, what, before, after) VALUES (?, ?, ?, ?, ?, ?, ?)").run(book, bp, w.id, w.name, what, before == null ? null : JSON.stringify(before), after == null ? null : JSON.stringify(after));
const bookOf = (id: number) => db.prepare("SELECT id, name, subsidiary_id AS co, auto FROM bid_books WHERE id = ? AND removed_at IS NULL").get(id) as { id: number; name: string; co: number | null; auto: number } | undefined;
/** the page's company (null = none picked: every list) */
const pageCo = () => { const n = requestCompanyName(); return n ? (db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(n) as { id: number } | undefined)?.id ?? -1 : null; };
/** is this list shown inside the page's company? (a list with no company shows in every one) */
const inPageCo = (co: number | null, page = pageCo()) => page == null || co == null || co === page;
const people = (book: number) => db.prepare("SELECT u.id, u.name FROM bid_book_people p JOIN users u ON u.id = p.user_id WHERE p.book_id = ? ORDER BY u.name").all(book) as { id: number; name: string }[];
/** what a person on a list is missing to use it: the page, the Money tag */
const lacks = (uid: number) => (whoIs(uid) ? [] : ["their login is off"]); // (being on the list gives the page and its dollars: nothing else needed)

/* ---- the bid jobs this login sees, with the numbers ---- */
type Row = { id: number; book_id: number; book: string; job_key: string; job_text: string; customer: string; name: string; location: string; bid_date: string; bid_price: number; awarded: number | null; sup: string; fcc: string; source: string; target_pct: number | null; bid_id: number | null; price_typed: number | null; job_typed: string | null; typed_by: string | null; typed_at: string | null; done_at: string | null; done_by: string | null };
function rowsFor(w: Who, ids?: number[]) {
  const page = pageCo(), books = booksOf(w.id).filter((id) => inPageCo(bookOf(id)?.co ?? null, page)); if (!books.length) return [];
  return db.prepare(`SELECT p.id, p.book_id, b.name AS book, p.job_key, p.job_text, p.customer, p.name, p.location, p.bid_date, p.bid_price, p.awarded, p.sup, p.fcc, p.source, b.target_pct, p.bid_id, p.price_typed, p.job_typed, p.typed_by, p.typed_at, p.done_at, p.done_by
    FROM bid_projects p JOIN bid_books b ON b.id = p.book_id WHERE p.removed_at IS NULL AND b.removed_at IS NULL AND p.book_id IN (${books.map(() => "?").join(",")})${ids ? ` AND p.id IN (${ids.map(() => "?").join(",") || "NULL"})` : ""}
    ORDER BY b.name, p.bid_date DESC, p.id`).all(...books, ...(ids ?? [])) as unknown as Row[];
}
function shape(rows: Row[], money: boolean) {
  const byKey = jobsByKey(), P = pendingInvoices(), coName = requestCompanyName();
  const co = coName ? (db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(coName) as { id: number } | undefined)?.id ?? null : null;
  const jcByKey = new Map<string, { n: string; costs: number; revenue: number; at: string | null }>();
  for (const r of db.prepare("SELECT project_number AS n, costs, revenue, last_update AS at FROM job_costs ORDER BY CASE WHEN project_number LIKE '01-%' THEN 1 ELSE 0 END").all() as { n: string; costs: number; revenue: number; at: string | null }[]) {
    const k = jobKey(r.n); if (k) jcByKey.set(k, r);
  }
  // a won bid from the Bids page with no price or not made a job yet: the page fills those in (/fill)
  const bidIds = rows.map((r) => r.bid_id).filter((x): x is number => x != null);
  const bidsBy = new Map((bidIds.length ? db.prepare(`SELECT id, name, location, amount, job_id, job_number FROM bids WHERE id IN (${bidIds.map(() => "?").join(",")})`).all(...bidIds) as { id: number; name: string; location: string; amount: number | null; job_id: number | null; job_number: string | null }[] : []).map((b) => [b.id, b]));
  const guess = suggester();
  const out = [];
  for (const r of rows) {
    const job = byKey.get(r.job_key), bid = r.source === "bid" && r.bid_id != null ? bidsBy.get(r.bid_id) : undefined;
    if (co != null && job && job.sub != null && job.sub !== co) continue; // another company's job: shown inside that company
    const jc = jcByKey.get(r.job_key), n = job?.n ?? jc?.n ?? r.job_text;
    const proj = job ? projOf(job.id) : undefined, s = proj ? summary(proj, false) : null;
    const x: Record<string, unknown> = {
      id: r.id, bookId: r.book_id, book: r.book, jobNumber: n, jobId: job?.id ?? null, sheetJob: r.job_text, customer: r.customer, name: r.name, location: r.location, bidDate: r.bid_date,
      sup: r.sup, fcc: r.fcc, source: r.source, inCosting: !!jc,
      fill: bid ? { price: money && !(Number(bid.amount) > 0), job: !bid.job_id && !bid.job_number } : r.source === "job" ? { price: money, job: false } : null, jobTyped: !!r.job_typed && !!bid && !bid.job_id && !bid.job_number,
      typedBy: r.typed_by, typedAt: r.typed_at, done: r.done_at, doneBy: r.done_by,
      // a won bid not made a job: the bid jobs its name and address look like (the owner, 2026-11-19: "take the address on the Bid Page and cross
      // reference it with the bid jobs and give suggestions of what job it belongs to. If there is no match even close, give it the option to request job number")
      suggest: bid && !bid.job_id && !bid.job_number && !r.job_typed ? guess(bookOf(r.book_id)?.co ?? null, `${bid.name} ${bid.location}`) : undefined,
      project: s ? { overall: s.overall, expected: s.expected, schedule: s.schedule } : null,
    };
    if (money) {
      const revenue = jc || P.has(n) ? (jc?.revenue ?? 0) + (P.get(n)?.amount ?? 0) : null, cost = jc ? jc.costs : null;
      const targetCost = r.target_pct != null ? Math.round(r.bid_price * (1 - r.target_pct / 100) * 100) / 100 : null;
      Object.assign(x, {
        bidPrice: r.bid_price, priceTyped: r.price_typed != null && (r.source === "job" || (!!bid && !(Number(bid.amount) > 0))), awarded: r.awarded, targetPct: r.target_pct, targetCost,
        cost, revenue, costAsOf: jc?.at ?? null, used: targetCost && cost != null ? cost / targetCost : null, revUsed: revenue != null && r.bid_price > 0 ? revenue / r.bid_price : null,
        profit: revenue != null && cost != null ? revenue - cost : null, profitPct: revenue && cost != null ? (revenue - cost) / revenue : null,
        left: targetCost != null && cost != null ? targetCost - cost : null,
      });
    }
    out.push(x);
  }
  return out;
}
/** which bid jobs (a company's jobs whose description starts with BID, not already a won bid's job) a won bid's name and address look like: the
    share of the bid's words (street numbers, street and town names) found in the job's description, a word spelled a letter off counting; up to
    3 at 34% or more, best first. None = nothing close (the page offers Request a job number). */
const STOP = new Set(["the", "and", "for", "bid", "job", "st", "street", "ave", "avenue", "rd", "road", "dr", "drive", "ln", "lane", "blvd", "ct", "court", "pkwy", "hwy", "cir", "trl", "tx", "texas", "of", "at", "to", "in", "on", "n", "s", "e", "w"]);
const words = (s: string) => [...new Set(norm(s).split(" ").filter((t) => t && !STOP.has(t) && (t.length >= 3 || /\d/.test(t))))];
function suggester() {
  const taken = new Set((db.prepare("SELECT COALESCE(NULLIF(b.job_number, ''), j.job_number) AS n FROM bids b LEFT JOIN jobs j ON j.id = b.job_id WHERE b.removed_at IS NULL AND b.status = 'won'").all() as { n: string | null }[]).map((r) => jobKey(r.n)).filter(Boolean));
  const byCo = new Map<number | null, { n: string; desc: string; open: boolean; w: string[] }[]>();
  return (co: number | null, text: string) => {
    if (!byCo.has(co)) byCo.set(co, (db.prepare(`SELECT job_number AS n, description AS d, CASE WHEN active = 1 AND closed_at IS NULL THEN 1 ELSE 0 END AS open FROM jobs WHERE job_number NOT LIKE '%-00000'${co != null ? " AND subsidiary_id = ?" : ""}`).all(...(co != null ? [co] : [])) as { n: string; d: string; open: number }[])
      .filter((j) => RULES.isBidJob(j.n, j.d) && !taken.has(jobKey(j.n))).map((j) => { const desc = RULES.jobKindLess(j.n, j.d) || j.d; return { n: j.n, desc, open: !!j.open, w: words(desc) }; }));
    const want = words(text); if (!want.length) return [];
    const hit = (q: string, ws: string[]) => ws.some((t) => t === q || (!/\d/.test(q) && q.length >= 5 && Math.abs(t.length - q.length) <= 1 && lev(q, t) <= 1));
    return byCo.get(co)!.map((j) => ({ n: j.n, desc: j.desc, open: j.open, score: want.filter((q) => hit(q, j.w)).length / want.length }))
      .filter((j) => j.score >= 0.34).sort((a, b) => b.score - a.score || Number(b.open) - Number(a.open)).slice(0, 3).map((j) => ({ ...j, score: Math.round(j.score * 100) }));
  };
}

/** won bids with a price on the Bids page that aren't on any list yet (the Architect puts them on one). Bids are company by company (the owner,
    2026-11-18: "The poly bids should not carry over to the pipeline page"): a bid belongs to the company of the job it became, so inside a
    company only that company's won bids show (a won bid not made a job yet has no company: it shows only with no company picked) */
function wonNotListed() {
  const listed = new Set((db.prepare("SELECT p.job_key AS k FROM bid_projects p JOIN bid_books b ON b.id = p.book_id WHERE p.removed_at IS NULL AND b.removed_at IS NULL").all() as { k: string }[]).map((r) => r.k));
  const coName = requestCompanyName(), co = coName ? (db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(coName) as { id: number } | undefined)?.id ?? -1 : null;
  return (db.prepare(`SELECT b.id, b.name, b.customer, b.location, b.amount, b.job_number AS n, b.result_at AS at, COALESCE(j.subsidiary_id, (SELECT subsidiary_id FROM jobs WHERE job_number = b.job_number COLLATE NOCASE)) AS sub
      FROM bids b LEFT JOIN jobs j ON j.id = b.job_id WHERE b.status = 'won' AND b.amount > 0 AND b.removed_at IS NULL ORDER BY b.result_at DESC, b.id DESC`).all() as { id: number; name: string; customer: string; location: string; amount: number; n: string | null; at: string | null; sub: number | null }[])
    .filter((b) => { const k = jobKey(b.n); return (co == null || b.sub === co) && (!k || !listed.has(k)); })
    .map(({ sub: _s, ...b }) => ({ ...b, ok: !!jobKey(b.n) }));
}

bidProjectsRouter.get("/", handle((req) => {
  const w = me(req), A = isArchitect(w.id), money = listMoney(w), mine = new Set(booksOf(w.id)), page = pageCo();
  syncAutoBooks(); // Poly's list: the won bids on the Bids page right now
  const books = (db.prepare("SELECT id, name, target_pct AS t, target_by AS tb, target_at AS ta, subsidiary_id AS co, auto FROM bid_books WHERE removed_at IS NULL ORDER BY name").all() as { id: number; name: string; t: number | null; tb: string | null; ta: string | null; co: number | null; auto: number }[])
    .filter((b) => mine.has(b.id) && inPageCo(b.co, page))
    .map(({ t, tb, ta, co: _c, auto, ...b }) => ({ ...b, auto: !!auto, ...(money ? { targetPct: t, targetBy: tb, targetAt: ta } : {}), ...(A ? { people: people(b.id).map((p) => ({ ...p, lacks: lacks(p.id) })) } : {}), canLoad: !auto && (A || can(w, "projects", "edit")) }));
  return { books, projects: shape(rowsFor(w), money), money, architect: A, won: A && money ? wonNotListed() : [], canSetTarget: money, footage: can(w, "projects") };
}));

/* ---- the list's target profit %, for every job on it (someone on the list with the Money tag, or the Architect). Blank clears it ---- */
bidProjectsRouter.put("/books/:id(\\d+)/target", handle((req) => {
  const w = me(req); if (!listMoney(w)) throw new HttpError(403, "The target profit is money: only full access, roles with the Money tag and the people on the list");
  const b = db.prepare("SELECT id, name, target_pct AS t FROM bid_books WHERE id = ? AND removed_at IS NULL").get(Number(req.params.id)) as { id: number; name: string; t: number | null } | undefined;
  if (!b || !booksOf(w.id).includes(b.id)) throw new HttpError(404, "That bid list isn't one of yours");
  if (!inPageCo((bookOf(b.id)?.co) ?? null)) throw new HttpError(404, "That bid list belongs to another company");
  const v = req.body?.pct, pct = v === "" || v == null ? null : Number(String(v).replace(/[%\s]/g, ""));
  if (pct != null && (!Number.isFinite(pct) || pct < 0 || pct >= 100)) throw new HttpError(400, "The target profit is a percent from 0 to 99.9");
  const val = pct == null ? null : Math.round(pct * 10) / 10;
  db.prepare("UPDATE bid_books SET target_pct = ?, target_by = ?, target_at = datetime('now') WHERE id = ?").run(val, w.name, b.id);
  log(w, b.id, null, val == null ? `Cleared the target profit for "${b.name}"` : `Target profit for "${b.name}" set to ${val}%`, { targetPct: b.t }, { targetPct: val });
  return { ok: true };
}));

/* ---- fill in what the Bids page doesn't have (the owner, 2026-11-19: "any project that doesnt have a bid price, it can be edited by anyone who has
   access to this page but keep a log"): a won bid's bid price (Money) and its job number (so Job Costing's numbers match), by anyone who sees the
   line (Project Management + on its list, or the Architect). Only while the Bids page has none; blank clears it. Logged in bid_project_log. ---- */
bidProjectsRouter.put("/:id(\\d+)/fill", handle((req) => {
  const w = me(req), r = rowsFor(w, [Number(req.params.id)])[0]; if (!r) throw new HttpError(404, "That bid job isn't on your bid lists");
  const bid = r.source === "bid" && r.bid_id != null ? db.prepare("SELECT id, name, amount, job_id, job_number FROM bids WHERE id = ?").get(r.bid_id) as { id: number; name: string; amount: number | null; job_id: number | null; job_number: string | null } | undefined : undefined;
  const fromJob = r.source === "job";
  if (!bid && !fromJob) throw new HttpError(400, "Only a won bid from the Bids page or a BID job from Jobs is filled in here (a workbook line comes from its workbook)");
  const b = req.body ?? {}, before: Record<string, unknown> = {}, after: Record<string, unknown> = {};
  let price = r.price_typed, jobT = r.job_typed;
  if ("price" in b) {
    if (!listMoney(w)) throw new HttpError(403, "The bid price is money: only full access, roles with the Money tag and the people on the list");
    if (bid && Number(bid.amount) > 0) throw new HttpError(400, "This bid has its price on the Bids page: change it there");
    const v = b.price === "" || b.price == null ? null : Number(String(b.price).replace(/[$,\s]/g, ""));
    if (v != null && (!Number.isFinite(v) || v <= 0 || v > 1e10)) throw new HttpError(400, "The bid price must be a dollar amount more than 0");
    price = v == null ? null : Math.round(v * 100) / 100;
    if (price !== r.price_typed) { before.bidPrice = r.price_typed; after.bidPrice = price; }
  }
  if ("job" in b) {
    if (!bid) throw new HttpError(400, `This line is job ${r.job_text}`);
    if (bid.job_id || bid.job_number) throw new HttpError(400, `This bid is job ${bid.job_number || ""} on the Bids page`);
    const t = str(b.job, 40).toUpperCase();
    if (t && !jobKey(t)) throw new HttpError(400, "That isn't a job number (like 01-D04-00664)");
    if (t) {
      const j = db.prepare("SELECT job_number AS n, subsidiary_id AS sub FROM jobs WHERE job_number = ? COLLATE NOCASE").get(t) as { n: string; sub: number | null } | undefined;
      const co = bookOf(r.book_id)?.co ?? null;
      if (j && co != null && j.sub != null && j.sub !== co) throw new HttpError(400, `Job ${j.n} belongs to another company`);
      // (a BID job from Jobs on this same list is this bid's job: the two lines become one)
      const k = jobKey(t)!, other = db.prepare("SELECT 1 AS x FROM bid_projects WHERE job_key = ? AND removed_at IS NULL AND id <> ? AND NOT (book_id = ? AND source = 'job')").get(k, r.id, r.book_id);
      if (other) throw new HttpError(400, `Job ${t} is already a bid job on a list`);
    }
    jobT = t || null;
    if (jobT !== r.job_typed) { before.job = r.job_typed; after.job = jobT; }
  }
  if (!Object.keys(after).length) return { ok: true };
  db.prepare("UPDATE bid_projects SET price_typed = ?, job_typed = ?, typed_by = ?, typed_at = datetime('now') WHERE id = ?").run(price, jobT, w.name, r.id);
  const said = [("bidPrice" in after) && (after.bidPrice == null ? "cleared the bid price" : `bid price ${Number(after.bidPrice).toLocaleString("en-US", { style: "currency", currency: "USD" })}`), ("job" in after) && (after.job == null ? "cleared the job number" : `job number ${after.job}`)].filter(Boolean).join(", ");
  log(w, r.book_id, r.id, `Filled in on Project Management for ${bid ? `"${bid.name}"` : r.job_text}: ${said}`, before, after);
  syncAutoBooks();
  return { ok: true };
}));

/* ---- the job is complete (the owner, 2026-11-19: "and then a way to notate when the job is complete"): the date it was done, by anyone who sees
   the line; { done: false } takes it back. Logged. A complete job moves to the list's Completed section. ---- */
bidProjectsRouter.put("/:id(\\d+)/done", handle((req) => {
  const w = me(req), r = rowsFor(w, [Number(req.params.id)])[0]; if (!r) throw new HttpError(404, "That bid job isn't on your bid lists");
  const on = req.body?.done !== false, d = String(req.body?.date ?? "");
  const date = !on ? null : /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(d + "T00:00:00Z")) ? d : centralToday();
  if (date && date > centralToday()) throw new HttpError(400, "The day it was finished can't be in the future");
  if ((r.done_at ?? null) === date) return { ok: true };
  db.prepare("UPDATE bid_projects SET done_at = ?, done_by = ? WHERE id = ?").run(date, date ? w.name : null, r.id);
  const job = r.job_text || r.name;
  log(w, r.book_id, r.id, date ? `Marked ${job} complete (${+date.slice(5, 7)}/${+date.slice(8, 10)}/${date.slice(0, 4)})` : `Took the complete mark off ${job}`, { done: r.done_at }, { done: date });
  return { ok: true };
}));

/* ---- one bid job's changes (who set the target, loads, moves) ---- */
bidProjectsRouter.get("/:id(\\d+)/log", handle((req) => {
  const w = me(req), r = rowsFor(w, [Number(req.params.id)])[0]; if (!r) throw new HttpError(404, "That bid job isn't on your bid lists");
  return { changes: db.prepare("SELECT by_name AS byName, at, what FROM bid_project_log WHERE bid_project_id = ? ORDER BY id DESC LIMIT 60").all(r.id) };
}));

/* ---- the Architect: lists and who sees them ---- */
bidProjectsRouter.post("/books", handle((req) => {
  const w = arch(req), name = str(req.body?.name, 80); if (!name) throw new HttpError(400, "Name the list (e.g. the person's name)");
  if (db.prepare("SELECT 1 AS x FROM bid_books WHERE name = ? COLLATE NOCASE AND removed_at IS NULL").get(name)) throw new HttpError(400, "There's already a list with that name");
  const co = pageCo(), id = Number(db.prepare("INSERT INTO bid_books (name, created_by, subsidiary_id) VALUES (?, ?, ?)").run(name, w.name, co != null && co > 0 ? co : null).lastInsertRowid);
  log(w, id, null, `Made the bid list "${name}"${requestCompanyName() ? ` (${requestCompanyName()})` : ""}`, null, { name, company: requestCompanyName() || null });
  return { ok: true, id };
}));
bidProjectsRouter.put("/books/:id(\\d+)", handle((req) => {
  const w = arch(req), b = bookOf(Number(req.params.id)); if (!b) throw new HttpError(404, "That bid list isn't there any more");
  const name = req.body?.name == null ? b.name : str(req.body.name, 80); if (!name) throw new HttpError(400, "Name the list");
  const want = Array.isArray(req.body?.people) ? [...new Set((req.body.people as unknown[]).map(Number).filter(Number.isInteger))] : null;
  if (want) for (const uid of want) if (!db.prepare("SELECT 1 AS x FROM users WHERE id = ? AND merged_into IS NULL").get(uid)) throw new HttpError(400, "One of those people isn't on the dashboard");
  db.exec("BEGIN");
  try {
    if (name !== b.name) { db.prepare("UPDATE bid_books SET name = ? WHERE id = ?").run(name, b.id); log(w, b.id, null, `Renamed the bid list "${b.name}" to "${name}"`, { name: b.name }, { name }); }
    if (want) {
      const had = people(b.id).map((p) => p.id), add = want.filter((x) => !had.includes(x)), drop = had.filter((x) => !want.includes(x));
      for (const uid of add) { db.prepare("INSERT OR IGNORE INTO bid_book_people (book_id, user_id) VALUES (?, ?)").run(b.id, uid); logAccess({ id: w.id, name: w.name }, uid, "Bid list", `Can see the bid list "${name}" on Project Management (given by the Architect)`); }
      for (const uid of drop) { db.prepare("DELETE FROM bid_book_people WHERE book_id = ? AND user_id = ?").run(b.id, uid); logAccess({ id: w.id, name: w.name }, uid, "Bid list", `The bid list "${name}" taken away (by the Architect)`); }
      if (add.length || drop.length) log(w, b.id, null, `Changed who sees "${name}"`, had, want);
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true };
}));
bidProjectsRouter.delete("/books/:id(\\d+)", handle((req) => {
  const w = arch(req), b = bookOf(Number(req.params.id)); if (!b) throw new HttpError(404, "That bid list isn't there any more");
  db.prepare("UPDATE bid_books SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(w.name, b.id);
  log(w, b.id, null, `Took off the bid list "${b.name}" (kept: its bid jobs and people come back if it's put back)`, { name: b.name }, null);
  return { ok: true };
}));
/** people to put on a list: logins whose name matches */
bidProjectsRouter.get("/people", handle((req) => {
  arch(req); const q = str(req.query.q, 60);
  if (q.length < 2) return { people: [] };
  const rows = db.prepare("SELECT id, name FROM users WHERE active = 1 AND merged_into IS NULL AND name LIKE ? ORDER BY name LIMIT 15").all(`%${q}%`) as { id: number; name: string }[];
  return { people: rows.map((r) => ({ ...r, lacks: lacks(r.id) })) };
}));
/** put a won bid on a list, move a bid job to another list, or take it off (kept) */
bidProjectsRouter.post("/won/:bid(\\d+)", handle((req) => {
  const w = arch(req), b = bookOf(Number(req.body?.bookId)); if (!b) throw new HttpError(400, "Pick the bid list");
  const bid = db.prepare("SELECT id, name, customer, location, amount, job_number AS n, bid_date AS d, analyst FROM bids WHERE id = ? AND status = 'won' AND removed_at IS NULL").get(Number(req.params.bid)) as { id: number; name: string; customer: string; location: string; amount: number | null; n: string | null; d: string | null; analyst: string } | undefined;
  if (!bid) throw new HttpError(404, "That won bid isn't there any more");
  const k = jobKey(bid.n); if (!k) throw new HttpError(400, "Make the bid a job first (Bids page: Make it a job)");
  if (!(Number(bid.amount) > 0)) throw new HttpError(400, "That bid has no price");
  const old = db.prepare("SELECT id FROM bid_projects WHERE book_id = ? AND job_key = ?").get(b.id, k) as { id: number } | undefined;
  const vals = [bid.n ?? "", bid.customer || "", bid.name || "", bid.location || "", String(bid.d || "").slice(0, 10), Number(bid.amount), bid.analyst || "", bid.id];
  let id: number;
  if (old) { db.prepare("UPDATE bid_projects SET job_text = ?, customer = ?, name = ?, location = ?, bid_date = ?, bid_price = ?, fcc = ?, bid_id = ?, source = 'bid', removed_at = NULL, removed_by = NULL, updated_at = datetime('now') WHERE id = ?").run(...vals, old.id); id = old.id; }
  else id = Number(db.prepare("INSERT INTO bid_projects (job_text, customer, name, location, bid_date, bid_price, fcc, bid_id, source, book_id, job_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'bid', ?, ?)").run(...vals, b.id, k).lastInsertRowid);
  log(w, b.id, id, `Put the won bid "${bid.name}" on "${b.name}"`, null, { bid: bid.id, job: bid.n, price: bid.amount });
  return { ok: true };
}));
bidProjectsRouter.put("/:id(\\d+)/list", handle((req) => {
  const w = arch(req), r = rowsFor(w, [Number(req.params.id)])[0]; if (!r) throw new HttpError(404, "That bid job isn't there any more");
  if (req.body?.remove) {
    db.prepare("UPDATE bid_projects SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(w.name, r.id);
    log(w, r.book_id, r.id, `Took ${r.job_text || r.job_key} off "${r.book}" (kept)`, { book: r.book }, null); return { ok: true };
  }
  const b = bookOf(Number(req.body?.bookId)); if (!b) throw new HttpError(400, "Pick the bid list");
  if (b.id === r.book_id) return { ok: true };
  { const from = bookOf(r.book_id)?.co ?? null; if (from != null && b.co != null && from !== b.co) throw new HttpError(400, "That list belongs to another company"); }
  if (db.prepare("SELECT 1 AS x FROM bid_projects WHERE book_id = ? AND job_key = ? AND removed_at IS NULL").get(b.id, r.job_key)) throw new HttpError(400, `That job is already on "${b.name}"`);
  db.prepare("DELETE FROM bid_projects WHERE book_id = ? AND job_key = ? AND removed_at IS NOT NULL").run(b.id, r.job_key); // a taken-off copy there gives way (its history stays in the log)
  db.prepare("UPDATE bid_projects SET book_id = ?, updated_at = datetime('now') WHERE id = ?").run(b.id, r.id);
  log(w, b.id, r.id, `Moved ${r.job_text || r.job_key} from "${r.book}" to "${b.name}"`, { book: r.book }, { book: b.name });
  return { ok: true };
}));

/* ---- a person's Bid Projects workbook: every tab with Bid Price + Awarded to; rows awarded to Bobcat with a number in Bid Price.
   ?dry=1 = what it would do; else it does it. The list's workbook jobs not in the file come off (kept; back when a later file has them).
   The target profit % is the dashboard's: a load never changes it. ---- */
type Sheet = { tab: string; key: string; job: string; customer: string; name: string; location: string; date: string; bid: number; awarded: number | null; sup: string; fcc: string };
const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.replace(/[$,\s]/g, "")) : NaN);
const dateOf = (v: unknown) => {
  if (v instanceof Date && !isNaN(+v)) return v.toISOString().slice(0, 10);
  if (typeof v === "number" && v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 864e5)).toISOString().slice(0, 10);
  return "";
};
function readBook(buf: Buffer) {
  let wb: XLSX.WorkBook; try { wb = XLSX.read(buf, { type: "buffer", cellDates: true }); } catch { throw new HttpError(400, "That file could not be read as Excel"); }
  const rows: Sheet[] = [], skipped: { tab: string; row: number; name: string; why: string }[] = [], tabs: { tab: string; rows: number; taken: number }[] = [];
  for (const tab of wb.SheetNames) {
    const a = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[tab], { header: 1, raw: true, defval: null });
    const hi = a.slice(0, 8).findIndex((r) => (r || []).some((c) => /^bid\s*price$/i.test(String(c ?? "").trim())) && (r || []).some((c) => /^awarded\s*to$/i.test(String(c ?? "").trim())));
    if (hi < 0) continue;
    const head = (a[hi] || []).map((c) => String(c ?? "").trim().toLowerCase());
    const col = (...re: RegExp[]) => head.findIndex((h) => re.some((x) => x.test(h)));
    const C = { date: col(/^(due\s*)?date$/), name: col(/^project\s*name$/), loc: col(/^location$/), bid: col(/^bid\s*price$/), to: col(/^awarded\s*to$/), aw: col(/^awarded\s*\$?$/), job: col(/^job\s*(number|#|no\.?)$/),
      co: col(/^company$/), sup: col(/^sup\s*\/\s*fore?man$/, /^fore?man$/, /^sup(erintendent)?$/), fcc: col(/^fcc(\s*\/\s*analyst)?$/, /^analyst$/) };
    let n = 0, took = 0;
    for (let i = hi + 1; i < a.length; i++) {
      const r = a[i] || [], v = (k: number) => (k < 0 ? null : r[k]), name = str(v(C.name), 160);
      if (!name) continue; n++;
      if (!/^bobcat/i.test(str(v(C.to)))) continue; // someone else's win (or not awarded)
      const bid = num(v(C.bid));
      if (!(bid > 0)) continue; // T&M or blank: not a bid job
      const job = str(v(C.job), 40), key = jobKey(job);
      if (!key) { skipped.push({ tab, row: i + 1, name, why: job ? `job number "${job}" isn't letters and a number` : "no job number" }); continue; }
      const aw = num(v(C.aw));
      rows.push({ tab, key, job, customer: str(v(C.co), 80) || tab.trim(), name, location: str(v(C.loc), 120), date: dateOf(v(C.date)), bid: Math.round(bid * 100) / 100, awarded: Number.isFinite(aw) && aw > 0 ? Math.round(aw * 100) / 100 : null, sup: str(v(C.sup), 80), fcc: str(v(C.fcc), 80) });
      took++;
    }
    tabs.push({ tab: tab.trim(), rows: n, taken: took });
  }
  if (!tabs.length) throw new HttpError(400, "No tab in that file has Bid Price and Awarded to columns");
  // the same job twice in one file: the last row wins (said in the preview)
  const seen = new Map<string, Sheet>(), twice: string[] = [];
  for (const r of rows) { if (seen.has(r.key)) twice.push(r.job); seen.set(r.key, r); }
  return { rows: [...seen.values()], skipped, tabs, twice };
}
const FIELDS: [keyof Sheet, string, string][] = [["job", "job_text", "Job #"], ["customer", "customer", "Customer"], ["name", "name", "Project"], ["location", "location", "Location"], ["date", "bid_date", "Date"], ["bid", "bid_price", "Bid price"], ["awarded", "awarded", "Awarded $"], ["sup", "sup", "Sup/Foreman"], ["fcc", "fcc", "FCC/Analyst"]];
bidProjectsRouter.post("/books/:id(\\d+)/import", express.raw({ type: () => true, limit: "30mb" }), handle((req) => {
  const w = me(req), A = isArchitect(w.id), b = bookOf(Number(req.params.id)); if (!b) throw new HttpError(404, "That bid list isn't there any more");
  if (!A && !(booksOf(w.id).includes(b.id) && can(w, "projects", "edit"))) throw new HttpError(403, "Loading a bid list's workbook: the Architect, or someone on that list with Change on Project Management");
  if (!seesMoney(w)) throw new HttpError(403, "The workbook has bid prices: only full access and roles with the Money tag");
  if (b.auto) throw new HttpError(400, `"${b.name}" fills itself from the Bids page (won bids with a price): no workbook for it`);
  const dry = req.query.dry === "1", f = readBook(req.body as Buffer), byKey = jobsByKey();
  const have = new Map((db.prepare("SELECT * FROM bid_projects WHERE book_id = ?").all(b.id) as Record<string, unknown>[]).map((r) => [String(r.job_key), r]));
  const add: unknown[] = [], change: unknown[] = [], back: unknown[] = [], drop: unknown[] = [], keys = new Set(f.rows.map((r) => r.key));
  // only jobs this person may see go on (or change on) the list; the Architect's own picks stay as they are (bidBooks.ts keyAllowed)
  const notYours = f.rows.filter((r) => !keyAllowed(w, r.key, byKey)), rows = f.rows.filter((r) => keyAllowed(w, r.key, byKey));
  for (const r of rows) {
    const o = have.get(r.key), job = byKey.get(r.key), line = { job: job?.n ?? r.job, sheetJob: r.job, name: r.name, tab: r.tab, bid: r.bid, onDash: !!job };
    if (!o) { add.push(line); continue; }
    const diffs = FIELDS.filter(([k, c]) => String(o[c] ?? "") !== String(r[k] ?? "")).map(([k, c, l]) => ({ what: l, from: o[c], to: r[k] }));
    if (o.removed_at) back.push({ ...line, diffs }); else if (diffs.length) change.push({ ...line, diffs });
  }
  for (const [k, o] of have) if (!o.removed_at && o.source === "workbook" && !keys.has(k)) drop.push({ job: byKey.get(k)?.n ?? o.job_text, name: o.name, bid: o.bid_price });
  const other = new Map<string, string>();
  for (const r of db.prepare("SELECT p.job_key AS k, b.name FROM bid_projects p JOIN bid_books b ON b.id = p.book_id WHERE p.removed_at IS NULL AND b.removed_at IS NULL AND p.book_id <> ?").all(b.id) as { k: string; name: string }[]) if (keys.has(r.k)) other.set(r.k, r.name);
  const out = { list: b.name, tabs: f.tabs, skipped: f.skipped, twice: f.twice, add, change, back, drop, alsoOn: [...other].map(([k, name]) => ({ job: byKey.get(k)?.n ?? k, list: name })), notOnDash: rows.filter((r) => !byKey.has(r.key)).map((r) => r.job), notYours: notYours.map((r) => ({ job: byKey.get(r.key)?.n ?? r.job, name: r.name })) };
  if (dry) return out;
  db.exec("BEGIN");
  try {
    for (const r of rows) {
      const o = have.get(r.key), vals = [r.job, r.customer, r.name, r.location, r.date, r.bid, r.awarded, r.sup, r.fcc];
      if (o) db.prepare("UPDATE bid_projects SET job_text = ?, customer = ?, name = ?, location = ?, bid_date = ?, bid_price = ?, awarded = ?, sup = ?, fcc = ?, source = 'workbook', removed_at = NULL, removed_by = NULL, updated_at = datetime('now') WHERE id = ?").run(...vals, Number(o.id));
      else db.prepare("INSERT INTO bid_projects (job_text, customer, name, location, bid_date, bid_price, awarded, sup, fcc, source, book_id, job_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'workbook', ?, ?)").run(...vals, b.id, r.key);
    }
    for (const [k, o] of have) if (!o.removed_at && o.source === "workbook" && !keys.has(k)) db.prepare("UPDATE bid_projects SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(`${w.name} (not in the workbook)`, Number(o.id));
    log(w, b.id, null, `Loaded the workbook into "${b.name}": ${add.length} new, ${change.length} changed, ${back.length} back, ${drop.length} off`, null, { add: add.length, change: change.length, back: back.length, drop: drop.length });
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ...out, done: true };
}));
