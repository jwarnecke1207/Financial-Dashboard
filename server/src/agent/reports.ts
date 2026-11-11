import express, { Router, Request } from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { db, dataDir } from "../db";
import { whoIs, can, unlimited, seesMoney, Who } from "../access";
import { tennaKind, loadTennaReport } from "../routes/fleet";
import { isJobProfit, loadJobProfit, jobProfitRows } from "../routes/jobCosts";
import { HttpError } from "../shared";

/*
  Reports emailed to the Document Inbox (the owner, 2026-11-11: "proceed with building the inbox to be able to read the reports"):
  Tenna's scheduled reports (hours, miles, service, work orders, fuel, idling, assignee history, registrations) load into Fleet, and
  NetSuite's Job Profit report into Job Costing, exactly as if someone had loaded the file by hand (the same loaders; a Job Profit report
  updates the projects it has and keeps the rest).
  A report loads by itself only when (1) the sender is on the list the office keeps on the Import page, and (2) Gmail confirmed the
  mail really came from that sender's domain (its Authentication-Results: DMARC, DKIM or SPF pass), since a From line can be faked.
  A report NetSuite cut off also waits: its email says "TRUNCATED - LIMIT REACHED", or it stops at exactly 10,000 rows (NetSuite's cap
  for emailed searches: 10,000 rows or 5 MB). Anything that waits is kept
  on the Import page (Reports by email) for a person to Load or Ignore. Every file is kept (data/email-reports), nothing is deleted.
  No AI reads these: they are spreadsheets with known columns.
*/
db.exec(`
  CREATE TABLE IF NOT EXISTS email_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sha TEXT NOT NULL UNIQUE,
    received TEXT, from_addr TEXT, subject TEXT, file TEXT NOT NULL,
    kind TEXT,                         -- tenna:<kind> | jobprofit | NULL (not a report we read)
    status TEXT NOT NULL,              -- loaded | waiting | failed | ignored | unknown
    why TEXT,                          -- why it waits, or what went wrong
    summary TEXT,                      -- what loading it did (JSON)
    by TEXT, at TEXT NOT NULL DEFAULT (datetime('now')), done_at TEXT
  );
`);
const DIR = path.join(dataDir, "email-reports");
const KIND_LABEL: Record<string, string> = {
  "tenna:hours": "Tenna hours", "tenna:miles": "Tenna mileage", "tenna:pm": "Tenna service (PM)", "tenna:wo": "Tenna work orders", "tenna:fuel": "Tenna fuel",
  "tenna:idle": "Tenna idling", "tenna:history": "Tenna assignee history", "tenna:registrations": "Tenna registrations", jobprofit: "NetSuite Job Profit",
};
export const reportLabel = (k: string | null) => (k ? KIND_LABEL[k] ?? k : "Not a report the dashboard reads");
export const isSpreadsheet = (name: string, type: string) => /\.(xlsx|xls|csv)$/i.test(name) || /spreadsheet|ms-excel|text\/csv/i.test(type);

/** The senders reports load from on their own: addresses (reports@tenna.com) or whole domains (@tenna.com) */
const senders = (): string[] => { try { return JSON.parse((db.prepare("SELECT value FROM meta WHERE key = 'report_senders'").get() as { value: string } | undefined)?.value || "[]"); } catch { return []; } };
const onList = (addr: string) => { const a = addr.toLowerCase(); return senders().some((s) => (s.startsWith("@") ? a.endsWith(s) : a === s)); };
/** Did Gmail confirm the mail came from this address's domain? Only the topmost Authentication-Results (the one Gmail added) counts. */
export function gmailConfirmed(addr: string, authResults: string | undefined) {
  const dom = addr.toLowerCase().split("@")[1] || ""; if (!dom || !authResults) return false;
  const ar = authResults.toLowerCase(); if (!/^\s*mx\.google\.com\b/.test(ar)) return false;
  const ours = (d: string) => d === dom || d.endsWith("." + dom) || dom.endsWith("." + d);
  const m = (re: RegExp) => [...ar.matchAll(re)].some((x) => ours(x[1]));
  return m(/dmarc=pass[^;]*header\.from=([a-z0-9.-]+)/g) || m(/dkim=pass[^;]*header\.(?:i|d)=@?([a-z0-9.-]+)/g) || m(/spf=pass[^;]*smtp\.mailfrom=[^@\s;]*@([a-z0-9.-]+)/g);
}

const fileOf = (sha: string, name: string) => path.join(DIR, sha + (path.extname(name).toLowerCase().replace(/[^.a-z]/g, "") || ".xlsx"));
/** fuel and idling reports are loaded for the dates they cover, which a person picks (as on the Fleet page) */
const NEEDS_DATES = new Set(["tenna:fuel", "tenna:idle"]);
function load(row: { id: number; sha: string; file: string; kind: string | null }, by: string, from?: unknown, to?: unknown) {
  const buf = fs.readFileSync(fileOf(row.sha, row.file));
  const summary = row.kind === "jobprofit" ? loadJobProfit(buf, row.file, by) : loadTennaReport(buf, row.file, by, false, from, to);
  db.prepare("UPDATE email_reports SET status = 'loaded', why = NULL, summary = ?, by = ?, done_at = datetime('now') WHERE id = ?").run(JSON.stringify(summary), by, row.id);
  return summary;
}

/** A spreadsheet attachment from the mailbox (agent/mail.ts). The same file twice is only taken once. */
export function takeReport(buf: Buffer, file: string, meta: { from: string; subject: string; received: string; auth?: string; truncated?: boolean }) {
  const sha = crypto.createHash("sha256").update(buf).digest("hex");
  if (db.prepare("SELECT 1 AS x FROM email_reports WHERE sha = ?").get(sha)) return;
  fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(fileOf(sha, file), buf);
  const tk = tennaKind(buf), kind = tk ? "tenna:" + tk : isJobProfit(buf) ? "jobprofit" : null;
  const from = meta.from.toLowerCase().trim();
  let why = !kind ? "" : NEEDS_DATES.has(kind) ? "Fuel and idling reports load for the dates they cover: pick them, then Load" : !onList(from) ? `${from || "The sender"} isn't on the list of report senders` : !gmailConfirmed(from, meta.auth) ? `Gmail couldn't confirm it really came from ${from}` : "";
  const cut = "NetSuite cut this report off (an emailed search stops at 10,000 rows), so some projects are missing from it. Loading it updates the ones it has and keeps the rest";
  if (kind && meta.truncated) why = cut;
  else if (kind === "jobprofit") { try { if (jobProfitRows(buf) === 10000) why = cut; } catch { /* read again when it loads */ } }
  const id = Number(db.prepare("INSERT INTO email_reports (sha, received, from_addr, subject, file, kind, status, why) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(sha, meta.received, from, meta.subject.slice(0, 200), file.slice(0, 200), kind, !kind ? "unknown" : why ? "waiting" : "loading", why || null).lastInsertRowid);
  if (!kind || why) { console.log(`Inbox report: ${file} ${!kind ? "isn't a report the dashboard reads" : "waits: " + why}`); return; }
  try { load({ id, sha, file, kind }, `Document Inbox (email from ${from})`); console.log(`Inbox report: loaded ${reportLabel(kind)} from ${file}`); }
  catch (e) { db.prepare("UPDATE email_reports SET status = 'failed', why = ? WHERE id = ?").run(String((e as Error).message).slice(0, 300), id); console.error("Inbox report failed:", file, (e as Error).message); }
}

/* ======== the Import page's "Reports by email" tab: every-company logins with Import (change to load, ignore or set the senders) ======== */
export const reportsRouter = Router();
const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) { if (e instanceof HttpError) return res.status(e.status).json({ error: e.message }); console.error(e); res.status(500).json({ error: "Server error" }); }
};
/** Reports by email are a tab on the Document Inbox (the owner, 2026-11-11: "putting the reports on the document inbox tab is good"): every-company
    logins with the Document Inbox (and Money, like the page) or Import. Loading one still needs the page it loads into (below). */
export const mayReports = (w: Who, edit = false) => unlimited(w) && ((can(w, "inbox", edit ? "edit" : "view") && seesMoney(w)) || can(w, "import", edit ? "edit" : "view"));
const who = (req: Request, edit = false) => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!mayReports(w, edit)) throw new HttpError(403, "Reports by email are on the Document Inbox: every-company logins with the Document Inbox or Import");
  return w;
};
reportsRouter.get("/", handle((req) => {
  const w = who(req), money = seesMoney(w);
  const rows = (db.prepare("SELECT id, received, from_addr AS from_, subject, file, kind, status, why, summary, by, at, done_at FROM email_reports ORDER BY id DESC LIMIT 150").all() as Record<string, any>[])
    .map((r) => ({ ...r, label: reportLabel(r.kind), summary: r.kind === "jobprofit" && !money ? null : r.summary ? JSON.parse(r.summary) : null })); // Job Profit amounts: Money tag only
  return { rows: rows.map((r) => ({ ...r, dates: NEEDS_DATES.has(String((r as Record<string, unknown>).kind)) })), senders: senders(), edit: mayReports(w, true), money };
}));
reportsRouter.put("/senders", express.json(), handle((req) => {
  who(req, true);
  const list = [...new Set((Array.isArray(req.body?.senders) ? req.body.senders : []).map((s: unknown) => String(s).trim().toLowerCase()).filter(Boolean))] as string[];
  const bad = list.filter((s) => !/^(@[a-z0-9.-]+\.[a-z]{2,}|[^@\s]+@[a-z0-9.-]+\.[a-z]{2,})$/.test(s));
  if (bad.length) throw new HttpError(400, `Not an email address or @domain: ${bad.join(", ")}`);
  if (list.some((s) => /^@(gmail|outlook|hotmail|yahoo|icloud)\.com$/.test(s))) throw new HttpError(400, "A whole free-mail domain (like @gmail.com) would let anyone send reports in. List the exact address instead.");
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('report_senders', ?)").run(JSON.stringify(list.slice(0, 40)));
  return { ok: true, senders: list };
}));
const one = (id: number) => { const r = db.prepare("SELECT id, sha, file, kind, status FROM email_reports WHERE id = ?").get(id) as { id: number; sha: string; file: string; kind: string | null; status: string } | undefined; if (!r) throw new HttpError(404, "That report isn't there"); return r; };
reportsRouter.post("/:id(\\d+)/load", express.json(), handle((req) => {
  const w = who(req, true), r = one(Number(req.params.id));
  if (!r.kind) throw new HttpError(400, "That file isn't a report the dashboard reads");
  if (r.status === "loaded") throw new HttpError(400, "That report is already loaded");
  if (r.kind === "jobprofit" && !(seesMoney(w) && can(w, "costing", "edit"))) throw new HttpError(403, "Loading the Job Profit report needs Job Costing (change) and the Money tag");
  if (r.kind.startsWith("tenna:") && !can(w, "fleet", "edit")) throw new HttpError(403, "Loading a Tenna report needs Fleet Assets (change)");
  try { return { ok: true, summary: load(r, w.name, req.body?.from, req.body?.to) }; }
  catch (e) { db.prepare("UPDATE email_reports SET status = 'failed', why = ? WHERE id = ?").run(String((e as Error).message).slice(0, 300), r.id); throw e instanceof HttpError ? e : new HttpError(400, (e as Error).message); }
}));
reportsRouter.post("/:id(\\d+)/ignore", handle((req) => {
  const w = who(req, true), r = one(Number(req.params.id));
  if (r.status === "loaded") throw new HttpError(400, "That report is already loaded");
  db.prepare("UPDATE email_reports SET status = 'ignored', by = ?, done_at = datetime('now') WHERE id = ?").run(w.name, r.id);
  return { ok: true };
}));
/** for "Needs your attention": reports waiting for a person, and ones that failed in the last 2 weeks */
export const reportsWaiting = () => db.prepare("SELECT SUM(status = 'waiting') AS w, SUM(status = 'failed' AND at >= datetime('now', '-14 day')) AS f FROM email_reports").get() as { w: number | null; f: number | null };
