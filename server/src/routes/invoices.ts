import express, { Router, Request } from "express";
import PDFDocument from "pdfkit";
import { PDFDocument as PdfLib, degrees } from "pdf-lib";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { db, dataDir } from "../db";
import { whoIs, seesMoney } from "../access";
import { logAccess } from "../accessLog";
import { addrKey } from "../addr";
import { norm, lev } from "../fuzzy";
import Anthropic from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import { HttpError, LOGO, centralToday, addDays, mondayOf } from "../shared";

/*
  Invoices (the owner asked 2026-11-06: "build something just for me to see... If i give you the rates that we charge and what is included
  and needs to be attached could it build invoices for me?"). Only the logins listed in meta invoice_users can open it (not every admin).
  First kind: Atmos MAN HOUR invoices, laid out like the office's workbook (Summary, Crew = labor & per diem, Materials / Drilling /
  Equipment, Details) with the rates from the FY 2026 Atmos rate sheets. A draft is built from the time on the job for a billing period:
    - each person's hours per day; the first 50 hours of their work week (Mon–Sun, all jobs, in time order) are standard, the rest
      (and holidays) the after-50 rate ("All rates are for the first 50 hours of any work week");
    - welders at the welder rate, everyone else at the man-hour rate; per diem days (default 0) x the per diem rate;
    - materials at cost + 10%; drilling footage x rate; equipment hours x rate; sales tax as entered.
  Everything can be changed before it's saved. The PDF puts the invoice first, then the attachments picked (the job's files, e.g. the bore
  log copies, and files kept for every invoice such as the Atmos task request). Nothing is sent anywhere; removing hides, never erases.
*/
export const invoicesRouter = Router();

db.exec(`
  CREATE TABLE IF NOT EXISTS invoice_drafts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_number TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'manhour', period_from TEXT, period_to TEXT,
    invoice_no TEXT, invoice_date TEXT, total REAL, data TEXT NOT NULL,
    created_by TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_by TEXT, updated_at TEXT, removed_at TEXT, removed_by TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_invoice_drafts_job ON invoice_drafts(job_number);
  CREATE TABLE IF NOT EXISTS invoice_job_info (job_number TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS invoice_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, stored TEXT NOT NULL, size INTEGER NOT NULL,
    uploaded_by TEXT, uploaded_at TEXT NOT NULL DEFAULT (datetime('now')), removed_at TEXT, removed_by TEXT
  );
`);

const handle = (fn: (req: Request) => unknown) => async (req: Request, res: any) => {
  try { res.json(await fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const meta = (k: string) => (db.prepare("SELECT value FROM meta WHERE key = ?").get(k) as { value: string } | undefined)?.value;
const setMeta = (k: string, v: unknown) => db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(k, JSON.stringify(v));

/* ---- who may open it: the owner (found once by his Microsoft sign-in or username), more only by changing meta invoice_users ---- */
const OWNER = { email: "jwarnecke@bobcatcontracting.com", username: "jwarnecke" };
export const invoiceUsers = (): number[] => { try { const v = JSON.parse(meta("invoice_users") || "[]"); return Array.isArray(v) ? v.map(Number) : []; } catch { return []; } };
export const canInvoice = (uid: number) => invoiceUsers().includes(uid);
/* the logins given Invoices, each added once (meta invoice_user_added:<username>, logged); tried again at each start until the login is
   found. The owner (by his Microsoft sign-in or username), then gsanders (the owner asked 2026-11-06: "give this to gsanders as well"). */
const GIVE: { username: string; email?: string; why: string }[] = [
  { username: OWNER.username, email: OWNER.email, why: "the owner's own page" },
  { username: "gsanders", why: "the owner asked to give it to gsanders as well" },
];
(function giveInvoices() {
  for (const g of GIVE) {
    const key = `invoice_user_added:${g.username}`; if (meta(key)) continue;
    const ids = (db.prepare("SELECT id FROM users WHERE active = 1 AND merged_into IS NULL AND (lower(username) = ? OR (? <> '' AND lower(IFNULL(ms_email, '')) = ?))").all(g.username, g.email || "", g.email || "") as { id: number }[]).map((r) => r.id);
    if (!ids.length) continue;
    const now = invoiceUsers(); setMeta("invoice_users", [...new Set([...now, ...ids])]); setMeta(key, { at: new Date().toISOString(), ids });
    for (const id of ids) if (!now.includes(id)) logAccess({ id: 0, name: "Dashboard" }, id, "Invoices page", `Can open Invoices (${g.why})`);
  }
})();
const who = (req: Request) => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!canInvoice(w.id)) throw new HttpError(403, "Invoices is only for the logins the owner gave it to.");
  if (!seesMoney(w)) throw new HttpError(403, "Invoices shows money: only full access and roles with the Money tag see it.");
  return w;
};

/* ---- rates (the FY 2026 Atmos rate sheets; Atmos's year runs Oct 1 – Sep 30). Changed on the page; kept in meta invoice_rates ---- */
const DEFAULT_RATES = {
  label: "FY 2026 Atmos rate sheets (Oct 1, 2025 – Sep 30, 2026)",
  fy: 2026, // the fiscal year these rates are for (FY 2026 = Oct 1, 2025 – Sep 30, 2026)
  customer: "Atmos Energy Corporation\nAttn: Accounts Payable\nPO Box 650205\nDallas, TX 75265-0205",
  agreement: "CW2227484", coordinator: "Melissia Marshall", taskRequest: "MM-26-0151",
  mhStd: 89.25, mhOt: 108.25, stdHours: 50, // Man Hour: first 50 hours of the work week, then the after-50 / holiday rate
  wdStd: 137.09, wdOt: 205.64,              // welder on a man-hour job (the office's workbook)
  perDiem: 146, markup: 10,                  // per person per night; materials at cost + 10%
  holidays: [] as string[],
  // Poly bore (per foot; a job with a single bore of 50 ft or less is paid double)
  boreDirt: { "2": 16, "3": 22.25, "4": 22.25, "6": 27.5, "8": 35.75, "10": 46, "12": 55.75 } as Record<string, number>,
  boreRock: { "2": 32.25, "3": 36, "4": 36, "6": 50, "8": 59, "10": 62, "12": 68.5 } as Record<string, number>,
  vac2: 172, vac1: 123.5, wireline: 13.75,
  // Grade 1 premium call out (7 PM – 7 AM, weekends 7 PM Fri – 7 AM Mon, holidays); before 7 PM the OT rate
  // service line leak UNIT rates (the 2026 unit rate sheet, as on the office's unit invoices, e.g. 01-D04-00675 8/4)
  uInsert: 3681, uShort: 4619, uLong: 5791, uRetire: 2978, uSafeT: 96, uStop24: 469, uBell: 703, uBoreDirt: 16, uBoreRock: 32, uRock: 580, uPerDiem: 146,
  co3Prem: 412.97, co3Ot: 292.39, coWdPrem: 267.55, coWdOt: 180.87, coDumpPrem: 135.33, coDumpOt: 96.26, coExtraX: 2.5,
};
type Rates = typeof DEFAULT_RATES;
const ratesNow = (): Rates => { try { return { ...DEFAULT_RATES, ...JSON.parse(meta("invoice_rates") || "{}") }; } catch { return DEFAULT_RATES; } };
/* Rates by fiscal year (the check-up, 2026-11-17: one undated set meant typing next year's rates would re-price a new draft for an older
   period). Saving rates with a new fiscal year keeps the old year's set in meta invoice_rates_years; an invoice is priced with the set of
   the year its dates fall in (Atmos's year: Oct 1 - Sep 30), else the current set. */
const fyOf = (date: string) => { const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7)); return m >= 10 ? y + 1 : y; };
const ratesYears = (): Record<string, Rates> => { try { return JSON.parse(meta("invoice_rates_years") || "{}"); } catch { return {}; } };
const rates = (date?: string): Rates => {
  const cur = ratesNow(); if (!date || !/^\d{4}-\d{2}/.test(date)) return cur;
  const fy = fyOf(date); if (fy === Number(cur.fy)) return cur;
  const old = ratesYears()[fy]; return old ? { ...DEFAULT_RATES, ...old } : cur;
};

/* ---- which files go behind which kind of invoice (the owner, 2026-11-09: "i also need to be able to set which files automatically get attached
   for which invoices"). Each file kept for invoices (task requests...) and each type of job file is ticked for Man hour / Call out / Unit
   (meta invoice_attach). Bore logs and vendor bills: only the ones billed on that invoice; field tickets: the unit invoice's own scan, or the
   tickets dated in a man-hour / call-out invoice's period; any other type: all of the job's files of that type. ---- */
const INV_KINDS = ["manhour", "callout", "unit"] as const;
const ATT_TYPES = ["Bore log", "Vendor bill", "Field ticket", "Permit", "Contract", "Photo", "Report", "Invoice", "Other"];
const ATT_DEFAULT: Record<string, string[]> = { "Bore log": [...INV_KINDS], "Vendor bill": [...INV_KINDS], "Field ticket": ["unit"] };
function attachRules(): { standing: Record<string, string[]>; types: Record<string, string[]> } {
  let r: any = {}; try { r = JSON.parse(meta("invoice_attach") || "{}"); } catch { r = {}; }
  const types: Record<string, string[]> = {}; for (const t of ATT_TYPES) types[t] = Array.isArray(r.types?.[t]) ? r.types[t] : ATT_DEFAULT[t] || [];
  return { standing: r.standing && typeof r.standing === "object" ? r.standing : {}, types };
}
const attOn = (kind: string, type: string, R = attachRules()) => (R.types[type] || []).includes(kind);
/** the attachments a new invoice of this kind starts with */
function attachFor(kind: string, jobId: number, from: string, to: string, bore: number[], vbills: number[]) {
  const R = attachRules(), files: number[] = [], add = (ids: number[]) => { for (const id of ids) if (id && !files.includes(id)) files.push(id); };
  if (attOn(kind, "Bore log", R)) add(bore);
  if (attOn(kind, "Vendor bill", R)) add(vbills);
  if (kind !== "unit" && attOn(kind, "Field ticket", R)) add((db.prepare("SELECT file_id AS f FROM tickets WHERE job_id = ? AND date BETWEEN ? AND ? AND file_id IS NOT NULL ORDER BY date, id").all(jobId, from, to) as { f: number }[]).map((x) => x.f));
  for (const t of ATT_TYPES.filter((x) => !["Bore log", "Vendor bill", "Field ticket"].includes(x) && attOn(kind, x, R)))
    add((db.prepare("SELECT id FROM job_files WHERE job_id = ? AND category = ? AND removed_at IS NULL ORDER BY id").all(jobId, t) as { id: number }[]).map((x) => x.id));
  const st = (standing() as { id: number }[]).filter((f) => (R.standing[String(f.id)] || [...INV_KINDS]).includes(kind)).map((f) => f.id);
  return { files, standing: st };
}
invoicesRouter.get("/rates", handle((req) => { who(req); return { rates: rates(), files: standing(), attach: attachRules(), types: ATT_TYPES }; }));
invoicesRouter.put("/attach", express.json(), handle((req) => {
  who(req); const b = req.body ?? {}, ok = (v: unknown) => (Array.isArray(v) ? v : []).map(String).filter((k) => (INV_KINDS as readonly string[]).includes(k));
  const standingR: Record<string, string[]> = {}; for (const [k, v] of Object.entries(b.standing && typeof b.standing === "object" ? b.standing : {})) if (/^\d+$/.test(k)) standingR[k] = ok(v);
  const types: Record<string, string[]> = {}; for (const t of ATT_TYPES) types[t] = ok(b.types?.[t]);
  setMeta("invoice_attach", { standing: standingR, types }); return { ok: true, attach: attachRules() };
}));
invoicesRouter.put("/rates", express.json(), handle((req) => {
  const w = who(req), b = req.body?.rates ?? {}, cur = ratesNow(), out: Record<string, unknown> = { ...cur };
  const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) && n >= 0 && n < 100000 ? Math.round(n * 100) / 100 : undefined; };
  for (const k of Object.keys(DEFAULT_RATES) as (keyof Rates)[]) {
    const d = DEFAULT_RATES[k], v = b[k]; if (v === undefined) continue;
    if (typeof d === "number") { const n = num(v); if (n !== undefined) out[k] = n; }
    else if (typeof d === "string") out[k] = String(v).slice(0, 500);
    else if (Array.isArray(d)) out[k] = (Array.isArray(v) ? v : String(v).split(/[\s,]+/)).map(String).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)).slice(0, 60);
    else if (v && typeof v === "object") { const o: Record<string, number> = {}; for (const [s, r] of Object.entries(v)) { const n = num(r); if (/^\d{1,2}$/.test(s) && n !== undefined) o[s] = n; } out[k] = o; }
  }
  const changed = (Object.keys(out) as (keyof Rates)[]).filter((k) => JSON.stringify(out[k]) !== JSON.stringify(cur[k]));
  // a new fiscal year: the year before keeps its own rates for invoices dated in it
  if (Number(out.fy) !== Number(cur.fy) && Number(cur.fy) > 2000) { const yrs = ratesYears(); if (!yrs[String(cur.fy)]) { yrs[String(cur.fy)] = cur; setMeta("invoice_rates_years", yrs); } }
  setMeta("invoice_rates", out);
  if (changed.length) logAccess({ id: w.id, name: w.name }, null, "Invoice rates changed", changed.map((k) => `${k}: ${JSON.stringify(cur[k])} → ${JSON.stringify(out[k])}`).join("; "));
  return { ok: true, rates: out };
}));

/* ---- files kept for every invoice (e.g. the Atmos task request MM-26-0151) ---- */
const standingDir = path.join(dataDir, "invoice-files");
const standing = () => db.prepare("SELECT id, name, size, uploaded_at AS at FROM invoice_files WHERE removed_at IS NULL ORDER BY id").all();
invoicesRouter.post("/files", express.raw({ type: () => true, limit: "30mb" }), handle((req) => {
  const w = who(req), buf = req.body as Buffer;
  if (!Buffer.isBuffer(buf) || !buf.length) throw new HttpError(400, "No file received");
  const name = String(req.query.name ?? "").replace(/[\\/\u0000-\u001f]/g, " ").trim().slice(0, 150);
  if (!/\.(pdf|png|jpe?g)$/i.test(name)) throw new HttpError(400, "Use a PDF or a photo (JPG, PNG)");
  fs.mkdirSync(standingDir, { recursive: true }); const stored = crypto.randomUUID(); fs.writeFileSync(path.join(standingDir, stored), buf);
  db.prepare("INSERT INTO invoice_files (name, stored, size, uploaded_by) VALUES (?, ?, ?, ?)").run(name, stored, buf.length, w.name);
  return { ok: true, files: standing() };
}));
invoicesRouter.delete("/files/:id(\\d+)", handle((req) => {
  const w = who(req); db.prepare("UPDATE invoice_files SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(w.name, Number(req.params.id));
  return { ok: true, files: standing() };
}));

/* ---- building a draft from the time ---- */
const iso = (d: Date) => d.toISOString().slice(0, 10);
const monday = mondayOf; // (shared.ts, like addDays)
const CAT: Record<string, string> = { FOR: "Foreman", SL: "Skilled Labor", SKLDLAB: "Skilled Labor", OP: "Operator", LAB: "General Labor", GL: "General Labor", LABOR: "General Labor", WR: "Welder", WH: "Welder Helper", TD: "Truck Driver", DRIVER: "Driver", DUMP: "Dump Truck Driver", SUPERINTENDENT: "Superintendent", SUPT: "Superintendent", STRBOSS: "Straw Boss" };
const catOf = (code: string | null) => { const c = String(code || "").trim().toUpperCase(); return CAT[c] || c || ""; };
const isWelder = (code: string | null) => String(code || "").trim().toUpperCase() === "WR";
const round2 = (n: number) => Math.round(n * 100) / 100;

function jobRow(jn: string) {
  const j = db.prepare("SELECT id, job_number, description, contact, afe, contract FROM jobs WHERE job_number = ? COLLATE NOCASE").get(jn.trim()) as { id: number; job_number: string; description: string; contact: string | null; afe: string | null; contract: string | null } | undefined;
  if (!j) throw new HttpError(404, "That job isn't on the dashboard");
  return j;
}
/* ---- CALL OUT invoices (the owner, 2026-11-09, with the office's workbook 01-D04-00664 09.10-09.11.26: "here are our invoices for Call Outs.
   This will be used for any jobs that have call out or grade 1 in the name"). Labor is billed by unit from the Grade 1 premium call-out
   rate sheet, each day: the 3 man crew (the foreman's hours), the welder & machine (each welder), and each dump truck & driver (each TD),
   split into premium hours (7 PM – 7 AM, all weekend from 7 PM Friday to 7 AM Monday, holidays) and OT hours (the rest, at the lower OT
   rate). Crew members past three are Additional Labor at the man-hour rate ($89.25/hr, as on the office's invoices). A break (an entry's
   hours less than its clock time) comes off the daytime hours first. Materials, drilling, equipment, details and attachments are the same
   as the man-hour invoice. ---- */
/* ---- UNIT invoices (the owner, 2026-11-09, with 01-D04-00675 8.4.pdf: "this is a kind of invoice that we have that goes along with the man
   hour jobs. It takes the info off of the ... field ticket on our time entry page"). A field ticket is billed by unit when the superintendent
   ticked "Unit rates" on it, or it was switched on review ("make it man hour/make it unit button"; kept in meta ticket_billing). Its unit
   invoice: Replacement (Insert / Short Side / Long Side / Retirement x qty) and Adders (Safe T Stopper = NoBlowKit, 2"-4" short stop prep,
   additional bell holes = bellholes - 1, bore dirt / rock per foot, down time hours (billed on the crew page), rock, per diem). On the
   man-hour invoice that day keeps only the welders' hours ("welders also get charged man hour") and everyone's downtime hours. ---- */
const tbMap = (): Record<string, "unit" | "hourly"> => { try { return JSON.parse(meta("ticket_billing") || "{}"); } catch { return {}; } };
type TicketRow = { id: number; job_id: number; date: string; start_min: number | null; end_min: number | null; crew: string; data: string };
const tVals = (t: { data: string }): Record<string, any> => { try { return JSON.parse(t.data || "{}"); } catch { return {}; } };
/** billed by unit: the review's choice, else the superintendent's "Unit rates" box */
const isUnitTicket = (t: TicketRow, tb = tbMap()) => tb[String(t.id)] ? tb[String(t.id)] === "unit" : tVals(t).unitRates === "yes";
/** "9:30 AM", "9:30am", "13:15", "930" -> minutes after midnight */
const parseClockStr = (v: unknown): number | null => {
  const m = /^\s*(\d{1,2})(?::?(\d{2}))?\s*([ap])?\.?\s*m?\.?\s*$/i.exec(String(v ?? "")); if (!m) return null;
  let h = +m[1]; const mi = +(m[2] || 0), ap = (m[3] || "").toLowerCase(); if (ap === "p" && h < 12) h += 12; if (ap === "a" && h === 12) h = 0;
  return h <= 24 && mi < 60 ? h * 60 + mi : null;
};
/** the ticket's downtime windows (Downtime due to Atmos), in minutes */
function downtime(v: Record<string, any>) {
  const out: [number, number][] = [];
  for (const i of [1, 2, 3]) { const a = parseClockStr(v[`dt${i}s`]); let b = parseClockStr(v[`dt${i}e`]); if (a == null || b == null) continue; if (b <= a) b += 1440; out.push([a, b]); }
  return out;
}
const dtHours = (v: Record<string, any>) => round2(downtime(v).reduce((t, [a, b]) => t + (b - a) / 60, 0));
/** the unit invoices saved for each ticket */
function billedTickets(exceptInvoice = 0) {
  const m = new Map<number, { id: number; no: string }[]>();
  for (const r of db.prepare("SELECT id, invoice_no AS no, data FROM invoice_drafts WHERE removed_at IS NULL AND kind = 'unit' AND id <> ?").all(exceptInvoice) as { id: number; no: string; data: string }[]) {
    try { const t = Number(JSON.parse(r.data).ticket); if (t) (m.get(t) || m.set(t, []).get(t)!).push({ id: r.id, no: r.no || "" }); } catch { /* skip */ }
  }
  return m;
}
const ticketsOn = (jobId: number, from: string, to: string) => db.prepare("SELECT id, job_id, date, start_min, end_min, crew, data FROM tickets WHERE job_id = ? AND date BETWEEN ? AND ? ORDER BY date, id").all(jobId, from, to) as unknown as TicketRow[];
type UnitLine = { grp: "rep" | "add"; desc: string; qty: number; rate: number; crew?: boolean; note?: string };
/** a ticket's unit lines from its answers */
function unitLines(v: Record<string, any>, R: Rates): UnitLine[] {
  const q = (k: string) => Math.max(0, Number(v[k]) || 0), bore = v.bore === "yes", ft = q("boreFt");
  return [
    { grp: "rep", desc: "Insert", qty: q("insert"), rate: R.uInsert }, { grp: "rep", desc: "Short Side", qty: q("shortSide"), rate: R.uShort },
    { grp: "rep", desc: "Long Side", qty: q("longSide"), rate: R.uLong }, { grp: "rep", desc: "Retirement", qty: q("retirement"), rate: R.uRetire },
    { grp: "add", desc: "Safe T Stopper", qty: q("noBlow"), rate: R.uSafeT },
    { grp: "add", desc: "Crew Prep for 2\"-4\" Short Stop", qty: q("stop24"), rate: R.uStop24 },
    ...(q("stop6") ? [{ grp: "add" as const, desc: "6\"+ Short Stop", qty: q("stop6"), rate: 0, note: "no rate on the unit sheet: fill it in" }] : []),
    { grp: "add", desc: "Additional Bell Holes/Contingency", qty: Math.max(0, q("bellholes") - 1), rate: R.uBell, note: v.bellholes != null && v.bellholes !== "" ? `${q("bellholes")} bellhole${q("bellholes") === 1 ? "" : "s"} on the ticket` : "" },
    { grp: "add", desc: "Bore Dirt (per foot)", qty: bore && v.boreSoil !== "rock" ? ft : 0, rate: R.uBoreDirt },
    { grp: "add", desc: "Bore Rock (per foot)", qty: bore && v.boreSoil === "rock" ? ft : 0, rate: R.uBoreRock },
    { grp: "add", desc: "Down Time Hours", qty: dtHours(v), rate: 0, crew: true, note: "See Crew Page" },
    { grp: "add", desc: "Rock", qty: v.rock === "yes" ? 1 : 0, rate: R.uRock },
    { grp: "add", desc: "Per diem", qty: 0, rate: R.uPerDiem },
  ];
}
const unitSum = (d: Record<string, any>) => ((d.units || []) as UnitLine[]).reduce((t, l) => t + (l.crew ? 0 : n(l.qty) * n(l.rate)), 0);
/** a ticket's unit invoice: the job's header, the ticket's leak #, FCC, project #, address and date */
function buildUnit(ticketId: number) {
  const t = db.prepare("SELECT id, job_id, date, start_min, end_min, crew, data FROM tickets WHERE id = ?").get(ticketId) as unknown as TicketRow | undefined;
  if (!t) throw new HttpError(404, "Field ticket not found");
  const j = db.prepare("SELECT job_number FROM jobs WHERE id = ?").get(t.job_id) as { job_number: string } | undefined; if (!j) throw new HttpError(404, "Job not found");
  const v = tVals(t), R = rates(t.date), base = buildDraft(j.job_number, t.date, t.date, "manhour"), H = { ...base.header };
  if (v.address) { H.project = String(v.address).trim(); }
  if (v.leakNo) H.leak = String(v.leakNo).trim();
  if (v.fccName) H.contact = String(v.fccName).trim();
  if (v.projectNo) H.taskRequest = atmosProj(v.projectNo); // this leak's own Atmos project # (the ticket) wins
  return { ...base, kind: "unit", ticket: t.id, header: H, crew: [], sections: [], perDiemRate: 0, units: unitLines(v, R), materials: [], drilling: [], equipment: [], details: [], notes: {},
    attach: attachFor("unit", t.job_id, t.date, t.date, [], []) };
}
export const isCallout = (desc: string | null | undefined) => /call\s*-?\s*out|grade\s*-?\s*1\b/i.test(String(desc || ""));
const tmin = (t: string) => { const m = /^(\d{1,2}):(\d{2})/.exec(t || ""); return m ? +m[1] * 60 + +m[2] : 0; };
/** an entry's premium and OT hours */
export function coSplit(date: string, s: string, f: string, h: number, holidays: Set<string>) {
  const a = tmin(s); let b = tmin(f);
  if (/^23:59/.test(f || "")) { if (Math.abs(h - (1439 - a) / 60) < 0.03) h += 1 / 60; b = 1440; } // "23:59" is midnight
  if (b <= a) b += 1440;
  let prem = 0, ot = 0;
  for (let t = a; t < b;) {
    const day = addDays(date, Math.floor(t / 1440)), m = t % 1440, next = Math.min(b, t - m + (m < 420 ? 420 : m < 1140 ? 1140 : 1440)), len = (next - t) / 60;
    const wd = new Date(day + "T00:00:00Z").getUTCDay(), night = m < 420 || m >= 1140;
    const premium = holidays.has(day) || wd === 0 || wd === 6 || night; // Fri 7 PM – Mon 7 AM: the night hours plus all of Sat and Sun
    if (premium) prem += len; else ot += len;
    t = next;
  }
  const brk = Math.max(0, prem + ot - h), offOt = Math.min(ot, brk); ot -= offOt; prem = Math.max(0, prem - (brk - offOt));
  return { prem: round2(prem), ot: round2(ot), h: round2(h) };
}
type CoRow = { date: string; prem: number; ot: number; pr: number; or: number };
type CoSection = { title: string; type: "crew" | "welder" | "dump"; rows: CoRow[]; extra: number; extraRate: number; who: string; extraWho: string; noExtra?: boolean };
export function coSections(es: { u: number; date: string; s: string; f: string; h: number; rank: string | null }[], userOf: (u: number) => { name: string; rank: string | null } | undefined, R: Rates): CoSection[] {
  const hol = new Set(R.holidays);
  const kind = (r: string) => { const c = r.toUpperCase().trim(); return c === "WR" ? "welder" : c === "WH" ? "helper" : /^(TD|DRIVER|DUMP)$/.test(c) ? "dump" : "crew"; };
  // each person each day: their premium / OT hours and what they worked as that day (the rank on their time, else their own)
  type PD = { u: number; name: string; rank: string; kind: string; prem: number; ot: number; h: number; first: string };
  const days = new Map<string, Map<number, PD>>();
  for (const e of [...es].sort((x, y) => x.date.localeCompare(y.date) || x.s.localeCompare(y.s))) {
    const p = userOf(e.u), rank = String(e.rank || p?.rank || ""), x = coSplit(e.date, e.s, e.f, e.h, hol);
    const m = days.get(e.date) || days.set(e.date, new Map()).get(e.date)!, cur = m.get(e.u) || m.set(e.u, { u: e.u, name: p?.name || "Someone", rank, kind: kind(rank), prem: 0, ot: 0, h: 0, first: e.s }).get(e.u)!;
    cur.prem += x.prem; cur.ot += x.ot; cur.h += x.h; cur.rank = rank; cur.kind = kind(rank);
  }
  const crews: CoSection[] = [], welders = new Map<number, CoSection>(), dumps = new Map<number, CoSection>();
  const sec = (title: string, type: CoSection["type"]): CoSection => ({ title, type, rows: [], extra: 0, extraRate: R.mhStd, who: "", extraWho: "" });
  const addWho = (s: CoSection, n: string) => { const l = s.who ? s.who.split(", ") : []; if (!l.includes(n)) s.who = [...l, n].join(", "); };
  const md0 = (d: string) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;
  const addExtra = (s: CoSection, p: PD, date: string) => { s.extra = round2(s.extra + p.h); s.extraWho = [s.extraWho, `${p.name} ${round2(p.h)} hrs ${md0(date)}`].filter(Boolean).join("; "); };
  for (const [date, m] of [...days].sort((x, y) => x[0].localeCompare(y[0]))) {
    const all = [...m.values()].sort((x, y) => x.first.localeCompare(y.first));
    // the crew: the foreman (or foremen: a crew each) and two more; anyone past that is additional labor
    const crew = all.filter((p) => p.kind === "crew").sort((x, y) => (y.rank.toUpperCase() === "FOR" ? 1 : 0) - (x.rank.toUpperCase() === "FOR" ? 1 : 0) || y.h - x.h);
    if (crew.length) {
      const leaders = crew.filter((p) => p.rank.toUpperCase() === "FOR"); if (!leaders.length) leaders.push(crew[0]);
      const rest = crew.filter((p) => !leaders.includes(p));
      leaders.forEach((l, k) => {
        const s = crews[k] || (crews[k] = sec(`3 Man Crew ${k + 1}`, "crew"));
        s.rows.push({ date, prem: round2(l.prem), ot: round2(l.ot), pr: R.co3Prem, or: R.co3Ot }); addWho(s, l.name);
        for (const p of rest.splice(0, 2)) addWho(s, p.name);
      });
      for (const p of rest) addExtra(crews[0], p, date);
    }
    for (const p of all.filter((x) => x.kind === "welder")) {
      const s = welders.get(p.u) || welders.set(p.u, sec(`Welder & Machine${welders.size ? " " + (welders.size + 1) : ""}`, "welder")).get(p.u)!;
      s.rows.push({ date, prem: round2(p.prem), ot: round2(p.ot), pr: R.coWdPrem, or: R.coWdOt }); addWho(s, p.name);
    }
    for (const p of all.filter((x) => x.kind === "dump")) {
      const s = dumps.get(p.u) || dumps.set(p.u, sec(`Dump Truck & Driver ${dumps.size + 1}`, "dump")).get(p.u)!;
      s.rows.push({ date, prem: round2(p.prem), ot: round2(p.ot), pr: R.coDumpPrem, or: R.coDumpOt }); addWho(s, p.name);
    }
    for (const p of all.filter((x) => x.kind === "helper")) { const s = [...welders.values()][0] || crews[0] || (crews[0] = sec("3 Man Crew 1", "crew")); addExtra(s, p, date); }
  }
  return [...crews, ...welders.values(), ...dumps.values()];
}
const coLabor = (d: Record<string, any>) => ((d.sections || []) as CoSection[]).reduce((t, s) => t + (s.rows || []).reduce((a, r) => a + n(r.prem) * n(r.pr) + n(r.ot) * n(r.or), 0) + n(s.extra) * n(s.extraRate), 0);
function buildDraft(jn: string, from: string, to: string, kindIn = "") {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) throw new HttpError(400, "Pick the billing period");
  if ((Date.parse(to) - Date.parse(from)) / 864e5 > 31) throw new HttpError(400, "A billing period can be up to a month");
  const R = rates(from), j = jobRow(jn), hol = new Set(R.holidays);
  const days: string[] = []; for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  type E = { id: number; u: number; job_id: number; date: string; s: string; f: string; h: number; rank: string | null; notes: string | null; tk: number | null };
  let mine = db.prepare("SELECT te.id, te.user_id AS u, te.job_id, te.date, te.start_time AS s, te.end_time AS f, te.hours AS h, te.rank, te.notes, te.ticket_id AS tk FROM time_entries te WHERE te.job_id = ? AND te.date BETWEEN ? AND ? ORDER BY te.date, te.start_time").all(j.id, from, to) as unknown as E[];
  // a day billed by unit (its field ticket): only the welders' hours and everyone's downtime hours stay on the hourly invoice
  if (kindIn !== "unit") {
    const tb = tbMap(), unitT = new Map(ticketsOn(j.id, from, to).filter((t) => isUnitTicket(t, tb)).map((t) => [t.id, downtime(tVals(t))]));
    const rk = db.prepare("SELECT rank FROM users WHERE id = ?"), hm2 = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    if (unitT.size) mine = mine.flatMap((e) => {
      const win = e.tk != null ? unitT.get(e.tk) : undefined; if (!win) return [e];
      if (String(e.rank || (rk.get(e.u) as { rank: string | null } | undefined)?.rank || "").toUpperCase().trim() === "WR") return [e];
      const a = tmin(e.s); let b = tmin(e.f); if (b <= a) b += 1440;
      return win.flatMap(([x, y]) => { const s0 = Math.max(a, x), f0 = Math.min(b, y); return f0 > s0 ? [{ ...e, s: hm2(s0), f: hm2(f0), h: round2((f0 - s0) / 60) }] : []; });
    });
  }
  const people = [...new Set(mine.map((e) => e.u))];
  const user = db.prepare("SELECT name, external_id AS ext, rank FROM users WHERE id = ?");
  // standard / after-50: every entry the person has in the weeks the period touches, all jobs, in time order
  const wkFrom = monday(from), wkTo = addDays(monday(to), 6);
  const std = new Map<number, number>(); // entry id -> standard hours in it
  const allOf = db.prepare("SELECT id, date, start_time AS s, hours AS h FROM time_entries WHERE user_id = ? AND date BETWEEN ? AND ? ORDER BY date, start_time, id");
  for (const u of people) {
    let wk = "", used = 0;
    for (const e of allOf.all(u, wkFrom, wkTo) as unknown as { id: number; date: string; h: number }[]) {
      const m = monday(e.date); if (m !== wk) { wk = m; used = 0; }
      const s = hol.has(e.date) ? 0 : Math.max(0, Math.min(e.h, R.stdHours - used)); used += e.h; std.set(e.id, s);
    }
  }
  const drill = drillers();
  const crew = people.map((u) => {
    const p = user.get(u) as { name: string; ext: string | null; rank: string | null } | undefined, es = mine.filter((e) => e.u === u);
    const code = es.map((e) => e.rank).filter(Boolean).pop() || p?.rank || "", wd = isWelder(code);
    const hrs = days.map((d) => round2(es.filter((e) => e.date === d).reduce((t, e) => t + e.h, 0)));
    const total = round2(hrs.reduce((a, b) => a + b, 0)), st = round2(es.reduce((t, e) => t + Math.min(e.h, std.get(e.id) ?? e.h), 0));
    const dr = drill.has(u); // a driller: their work is billed by the foot (Drilling), not by the hour
    return { u, name: p?.name || "Someone", ext: p?.ext || "", cat: catOf(code), hrs, total, std: dr ? 0 : st, ot: dr ? 0 : round2(total - st), rs: wd ? R.wdStd : R.mhStd, ro: wd ? R.wdOt : R.mhOt, pd: 0, days: hrs.filter((h) => h > 0).length, bore: dr };
  });
  const most = Math.max(0, ...crew.map((c) => c.days));
  crew.sort((a, b) => (b.days === most ? 1 : 0) - (a.days === most ? 1 : 0) || b.total - a.total || a.name.localeCompare(b.name));
  for (const c of crew) (c as Record<string, unknown>).extra = c.days < most;
  // the details: each entry, and the day's job notes (from the imported time files, or typed in the app)
  const notes = db.prepare("SELECT date, notes FROM entry_notes WHERE job_id = ? AND date BETWEEN ? AND ? ORDER BY date, IFNULL(start_time, ''), id").all(j.id, from, to) as unknown as { date: string; notes: string }[];
  const noteOf: Record<string, string[]> = {};
  for (const n of notes) (noteOf[n.date] ||= []).includes(n.notes) || noteOf[n.date].push(n.notes);
  for (const e of mine) if (e.notes && e.notes.trim()) (noteOf[e.date] ||= []).includes(e.notes.trim()) || noteOf[e.date].push(e.notes.trim());
  const details = mine.map((e) => { const p = user.get(e.u) as { name: string; ext: string | null; rank: string | null } | undefined; return { u: e.u, date: e.date, ext: p?.ext || "", name: p?.name || "", title: String(e.rank || p?.rank || ""), s: e.s, f: e.f, h: e.h }; });
  // the header: the job's address ("3505 Jomar Dr - Plano, TX"), contact and leak #; what was saved for this job before wins
  // a call-out job's name starts "CO - Grade 1 - ": the address comes after it
  const [addr, ...rest] = String(j.description || "").replace(/^\s*(?:CO|call\s*-?\s*out)\b[\s-]*(?:grade\s*-?\s*1\b)?[\s-]*/i, "").split(/\s+-\s+/), saved = jobInfo(j.job_number);
  const leak = (String(j.afe || "").match(/leak\s*#?\s*([\w-]+)/i) || [])[1] || "";
  if (/^(?:CO|call\s*-?\s*out)$/i.test(String(saved.project || "").trim())) { delete saved.project; delete saved.city; }
  if (saved.taskRequest && saved.taskRequest === R.taskRequest) delete saved.taskRequest; // the old default task request # isn't the job's Atmos project #
  const header = { project: addr.trim(), city: rest.join(" - ").trim(), taskRequest: lineupProject(j.job_number, addr), leak, contact: j.contact || "", agreement: "", coordinator: "", projectName: "", costCenter: "", customer: R.customer, ...saved };
  // the bore logs dated in the period that no saved invoice has yet: their drilling lines, and their copies behind the invoice
  const bores = boreList(j.job_number).filter((b) => b.date >= from && b.date <= to && !b.billed.length);
  const drilling = bores.map((b) => ({ bore: b.id, desc: b.line.desc, date: b.line.date, ft: b.line.ft, rate: b.line.rate }));
  const copies = (db.prepare(`SELECT id FROM job_files WHERE job_id = ? AND removed_at IS NULL AND bore_log_id IN (${bores.map(() => "?").join(",") || "NULL"})`).all(j.id, ...bores.map((b) => b.id)) as { id: number }[]).map((f) => f.id);
  // the vendor bills filed to the job that no saved invoice has yet: MATERIALS at cost + the markup, each bill's pages behind the invoice
  const vb = vendorBillList(j.job_number).filter((b) => !b.billed.length);
  const materials = vb.map(vbLine);
  const vbCopies = vb.map((b) => b.fileId || 0).filter(Boolean);
  const coKind = kindIn === "callout" || (kindIn !== "manhour" && isCallout(j.description)), att = attachFor(coKind ? "callout" : "manhour", j.id, from, to, copies, vbCopies);
  const base = { job: j.job_number, from, to, invoiceNo: "", invoiceDate: iso(new Date()), header, days, markup: R.markup, materials, drilling, equipment: [] as Line[], tax: 0, details, notes: noteOf, attach: att };
  if (coKind) // a call-out / Grade 1 job: billed by the unit, not the man hour
    return { ...base, kind: "callout", crew: [] as typeof crew, perDiemRate: 0, sections: coSections(mine, (u) => user.get(u) as { name: string; rank: string | null } | undefined, R) };
  return { ...base, kind: "manhour", crew, perDiemRate: R.perDiem, sections: [] as CoSection[] };
}
/* ---- the time lines on an invoice can be changed (the owner, 2026-11-10: "him and I to be able to edit the time lines. Like if we need to add
   one singular guy, have an add employee button. Also... edit the time lines at the bottom, therefore editing the invoice"): the crew (or a
   call out's sections) is worked out again from the invoice's own time lines, with the same rules as building from the time: standard for
   the first 50 hours of each person's Monday–Sunday week (their time on other jobs that week counts first, in time order), holidays OT.
   Only the invoice changes; nobody's time or pay does. What was typed on a crew row (category, rates, per diem) stays. ---- */
function crewFromLines(d: { job: string; from: string; to: string; days: string[]; kind: string; crew: any[]; details: { u: number; date: string; ext: string; name: string; title: string; s: string; f: string; h: number }[] }) {
  const R = rates(d.from), hol = new Set(R.holidays), j = jobRow(d.job), drill = drillers(), user = db.prepare("SELECT name, external_id AS ext, rank FROM users WHERE id = ?");
  // lines saved before the employee's id was kept on them: matched by employee number, then by name
  const byExt = db.prepare("SELECT id FROM users WHERE external_id = ? ORDER BY active DESC LIMIT 1"), byName = db.prepare("SELECT id FROM users WHERE lower(name) = lower(?) ORDER BY active DESC LIMIT 1");
  const us = d.details.map((e) => e.u || (e.ext ? (byExt.get(e.ext) as { id: number } | undefined)?.id : 0) || (e.name ? (byName.get(e.name) as { id: number } | undefined)?.id : 0) || 0);
  const lines = d.details.map((e, i) => ({ ...e, u: us[i] })).filter((e) => e.u && e.h > 0 && d.days.includes(e.date));
  if (d.kind === "callout")
    return { us, sections: coSections(lines.map((e) => ({ u: e.u, date: e.date, s: e.s, f: e.f, h: e.h, rank: e.title || null })), (u) => user.get(u) as { name: string; rank: string | null } | undefined, R) };
  const others = db.prepare("SELECT date, start_time AS s, hours AS h FROM time_entries WHERE user_id = ? AND date BETWEEN ? AND ? AND NOT (job_id = ? AND date BETWEEN ? AND ?)");
  const wkFrom = monday(d.from), wkTo = addDays(monday(d.to), 6), old = new Map(d.crew.map((c) => [Number(c.u), c]));
  const crew = [...new Set(lines.map((e) => e.u))].map((u) => {
    const es = lines.filter((e) => e.u === u), p = user.get(u) as { name: string; ext: string | null; rank: string | null } | undefined, prev = old.get(u);
    const walk = [...(others.all(u, wkFrom, wkTo, j.id, d.from, d.to) as { date: string; s: string; h: number }[]).map((x) => ({ ...x, mine: false })), ...es.map((e) => ({ date: e.date, s: e.s, h: e.h, mine: true }))]
      .sort((a, b) => a.date.localeCompare(b.date) || String(a.s || "").localeCompare(String(b.s || "")));
    let wk = "", used = 0, st = 0;
    for (const x of walk) { const m = monday(x.date); if (m !== wk) { wk = m; used = 0; } const s = hol.has(x.date) ? 0 : Math.max(0, Math.min(x.h, R.stdHours - used)); used += x.h; if (x.mine) st += s; }
    const code = es.map((e) => e.title).filter(Boolean).pop() || p?.rank || "", wd = isWelder(code);
    const hrs = d.days.map((x) => round2(es.filter((e) => e.date === x).reduce((t, e) => t + e.h, 0))), total = round2(hrs.reduce((a, b) => a + b, 0));
    const bore = prev ? !!prev.bore : drill.has(u);
    return { u, name: p?.name || es[0].name || "Someone", ext: p?.ext || es[0].ext || "", cat: prev?.cat ?? catOf(code), hrs, total, std: bore ? 0 : round2(st), ot: bore ? 0 : round2(total - st),
      rs: prev?.rs ?? (wd ? R.wdStd : R.mhStd), ro: prev?.ro ?? (wd ? R.wdOt : R.mhOt), pd: prev?.pd ?? 0, days: hrs.filter((h) => h > 0).length, bore, extra: false };
  });
  const most = Math.max(0, ...crew.map((c) => c.days));
  crew.sort((a, b) => (b.days === most ? 1 : 0) - (a.days === most ? 1 : 0) || b.total - a.total || a.name.localeCompare(b.name));
  for (const c of crew) c.extra = c.days < most;
  return { us, crew };
}
invoicesRouter.post("/relines", express.json({ limit: "4mb" }), handle((req) => {
  who(req); const d = clean(req.body?.draft ?? {}); if (d.kind === "unit") throw new HttpError(400, "A unit invoice has no time lines");
  return crewFromLines(d);
}));
/** the job's Atmos Project # as last typed on the Lineup (a crew's "Atmos Project #" box), the newest first: a crew on this job (its BC
    Job # in full, or the short number under the job's area, e.g. 697 in D03 = 01-D03-00697), else a crew at the job's street address */
/** an Atmos project # written as 080.XXXXX (the owner, 2026-11-09): "80.94137", "08094137" and "080 94137" become "080.94137";
    anything else stays as typed */
export const atmosProj = (v: unknown) => { const t = String(v ?? "").trim(), d = t.replace(/\D/g, ""); if (!/^[\d.\s-]+$/.test(t)) return t;
  return d.length === 8 && d.startsWith("080") ? `080.${d.slice(3)}` : d.length === 7 && d.startsWith("80") ? `080.${d.slice(2)}` : d.length === 5 ? `080.${d}` : t; }; // "90646" (no 080) too
let lpCache: { at: number; rows: { job: string; area: string; addr: string; proj: string }[] } | null = null;
export function lineupProject(jn: string, street: string) {
  if (!lpCache || Date.now() - lpCache.at > 30000) {
    const rows: { job: string; area: string; addr: string; proj: string }[] = [];
    for (const r of db.prepare("SELECT area, crews FROM lineup_sections WHERE crews LIKE '%\"proj\":\"_%' ORDER BY date DESC, id DESC LIMIT 3000").all() as { area: string; crews: string }[]) {
      try { for (const c of JSON.parse(r.crews) as { job?: string; proj?: string; address?: string }[]) if (String(c.proj || "").trim()) rows.push({ job: String(c.job || "").trim().toUpperCase(), area: String(r.area || "").toUpperCase(), addr: addrKey(String(c.address || "")), proj: String(c.proj).trim() }); } catch { /* skip */ }
    }
    lpCache = { at: Date.now(), rows };
  }
  const J = jn.toUpperCase(), [, area = "", num = ""] = J.split("-"), n0 = num.replace(/^0+/, ""), k = addrKey(street);
  const hit = lpCache.rows.find((r) => r.job === J || (r.job && r.area === area && /^\d{1,5}$/.test(r.job) && r.job.replace(/^0+/, "") === n0))
    || (k && /\d/.test(k) ? lpCache.rows.find((r) => r.addr === k) : undefined);
  return atmosProj(hit?.proj || "");
}
const jobInfo = (jn: string): Record<string, string> => { try { return JSON.parse((db.prepare("SELECT data FROM invoice_job_info WHERE job_number = ?").get(jn) as { data: string } | undefined)?.data || "{}"); } catch { return {}; } };

/** what can be attached: the job's files (bore log copies, permits, photos...) */

/* ---- bore logs on the invoices (the owner asked 2026-11-06: "cross reference bore logs to the invoices. i gave you the bore rates"). Each
   bore log on the job is a DRILLING line priced from the poly bore rate sheet: its size (3/4", 1 1/4" and other service sizes bill at the
   2" rate; otherwise the next sheet size up), its soil (rock or sandstone = Rock, else Dirt) and its footage; a job with a single bore of
   50 ft or less pays double ("Jobsites that require a single bore 50 feet and under shall be compensated at double per foot rate"), as on
   invoice 159982 (3/4" dirt, 50 ft at $32). A draft takes the job's bore logs dated in its billing period that no other saved invoice has,
   ticks their copies in the job's files to go behind it, and leaves the drillers' hours out of the man-hour labor ("Man-hour rate ...
   does not include directional bore labor ... it should be billed using the established poly bore rate sheet"). ---- */
const SHEET_SIZES = [2, 3, 4, 6, 8, 10, 12];
const sizeIn = (t: unknown) => { const s = String(t ?? "").toLowerCase(); const m = s.match(/(\d+)\s+(\d+)\/(\d+)|(\d+)\/(\d+)|(\d+(?:\.\d+)?)/); if (!m) return null; return m[1] ? +m[1] + +m[2] / +m[3] : m[4] ? +m[4] / +m[5] : +m[6]; };
const feetIn = (t: unknown) => { const m = String(t ?? "").replace(/,/g, "").match(/\d+(?:\.\d+)?/); return m ? +m[0] : 0; };
type BoreRow = { id: number; log_date: string; bore_no: string | null; address: string | null; city: string | null; footage: string | null; soil: string | null; size: string | null; status: string; foreman: string | null; job_no: string };
const boreLogsOn = (jn: string) => db.prepare("SELECT id, log_date, bore_no, address, city, footage, soil, size, status, foreman, job_no FROM bore_logs WHERE job_no = ? COLLATE NOCASE AND status <> 'void' ORDER BY log_date, id").all(jn.trim()) as unknown as BoreRow[];
function boreLine(b: BoreRow, single: boolean, R: Rates) {
  const unsure: string[] = [], n = sizeIn(b.size);
  if (n == null) unsure.push("no size on the log: billed at 2\"");
  const size = n == null ? 2 : SHEET_SIZES.find((x) => x >= n - 1e-9) ?? 12; if (n != null && n > 12) unsure.push(`size ${b.size} is bigger than the sheet`);
  if (/casing/i.test(b.size || "")) unsure.push(`size on the log is "${b.size}": check which size to bill`);
  const rock = /rock|stone/i.test(b.soil || ""); if (!b.soil) unsure.push("no soil on the log: billed as dirt");
  const ft = feetIn(b.footage); if (!ft) unsure.push("no footage on the log");
  const soil = rock ? "Rock" : "Dirt", base = (rock ? R.boreRock : R.boreDirt)[String(size)] || 0, dbl = single && ft > 0 && ft <= 50;
  return { bore: b.id, desc: `${size}" Bore and Place - ${soil}`, date: b.log_date, ft, rate: round2(base * (dbl ? 2 : 1)), double: dbl, unsure };
}
/** which saved invoices bill each bore log: bore log id -> [{ invoice id, no, job }] */
export function billedBoreLogs(exceptInvoice = 0) {
  const m = new Map<number, { id: number; no: string; job: string }[]>();
  for (const r of db.prepare("SELECT id, job_number AS job, invoice_no AS no, data FROM invoice_drafts WHERE removed_at IS NULL AND id <> ?").all(exceptInvoice) as { id: number; job: string; no: string; data: string }[]) {
    let d: { drilling?: { bore?: number }[] }; try { d = JSON.parse(r.data); } catch { continue; }
    for (const l of d.drilling || []) if (l.bore) (m.get(l.bore) || m.set(l.bore, []).get(l.bore)!).push({ id: r.id, no: r.no || "", job: r.job });
  }
  return m;
}
/* ---- vendor bills on the invoices (the owner asked 2026-11-09: "these vendor bills need to be attached to invoices. these are what go in
   the materials section +10%"). Each bill the Document Inbox filed to the job (vendor_bills) is a MATERIALS line at its cost (the markup
   is added on the invoice) and its copy in the job's files goes behind the invoice. A bill is billed once: drafts take only the ones no
   other saved invoice has (materials[].vbill). ---- */
export function billedVendorBills(exceptInvoice = 0) {
  const m = new Map<number, { id: number; no: string; job: string }[]>();
  for (const r of db.prepare("SELECT id, job_number AS job, invoice_no AS no, data FROM invoice_drafts WHERE removed_at IS NULL AND id <> ?").all(exceptInvoice) as { id: number; job: string; no: string; data: string }[]) {
    let d: { materials?: { vbill?: number }[] }; try { d = JSON.parse(r.data); } catch { continue; }
    for (const l of d.materials || []) if (l.vbill) (m.get(l.vbill) || m.set(l.vbill, []).get(l.vbill)!).push({ id: r.id, no: r.no || "", job: r.job });
  }
  return m;
}
type VBill = { id: number; vendor: string; billNo: string; date: string; amount: number; pages: string; fileId: number | null; billed: { id: number; no: string; job: string }[] };
function vendorBillList(jn: string, exceptInvoice = 0): VBill[] {
  const billed = billedVendorBills(exceptInvoice), j = db.prepare("SELECT id FROM jobs WHERE job_number = ? COLLATE NOCASE").get(jn) as { id: number } | undefined;
  const rows = db.prepare("SELECT id, doc_id, vendor, bill_no, bill_date, amount, pages, file_id FROM vendor_bills WHERE job_number = ? COLLATE NOCASE AND removed_at IS NULL ORDER BY COALESCE(bill_date, ''), id").all(jn) as { id: number; doc_id: number; vendor: string | null; bill_no: string | null; bill_date: string | null; amount: number | null; pages: string | null; file_id: number | null }[];
  const live = (id: number | null) => id && j && db.prepare("SELECT 1 AS x FROM job_files WHERE id = ? AND job_id = ? AND removed_at IS NULL").get(id, j.id) ? id : null;
  return rows.map((r) => {
    // bills filed before file_id was kept: their copy is the job's Vendor bill file from the same document with the bill # in it
    const fileId = live(r.file_id) || (j ? (db.prepare("SELECT id FROM job_files WHERE job_id = ? AND doc_id = ? AND category = 'Vendor bill' AND removed_at IS NULL AND description LIKE ? ORDER BY id LIMIT 1").get(j.id, r.doc_id, `%${r.bill_no || ""}%`) as { id: number } | undefined)?.id ?? null : null);
    return { id: r.id, vendor: r.vendor || "", billNo: r.bill_no || "", date: r.bill_date || "", amount: Number(r.amount) || 0, pages: r.pages || "", fileId, billed: billed.get(r.id) || [] };
  });
}
const vbLine = (b: VBill) => ({ vbill: b.id, vendor: b.vendor, date: b.date, inv: b.billNo, desc: "Per attached bill", amount: b.amount });
/** the people whose time is bore work: Payroll's Drilling list and anyone with DRL as their area */
function drillers() {
  const ids = new Set((db.prepare("SELECT user_id AS u FROM pay_group_members WHERE upper(code) = 'DRL'").all() as { u: number }[]).map((r) => r.u));
  for (const r of db.prepare("SELECT id, areas FROM users WHERE areas LIKE '%DRL%'").all() as { id: number; areas: string }[]) if (String(r.areas).toUpperCase().split(/[\s,;]+/).includes("DRL")) ids.add(r.id);
  return ids;
}
/** a job's bore logs, each with its priced line and the invoices that bill it */
function boreList(jn: string, exceptInvoice = 0) {
  const R = rates(), logs = boreLogsOn(jn), billed = billedBoreLogs(exceptInvoice), single = logs.length === 1;
  return logs.map((b) => ({ id: b.id, date: b.log_date, boreNo: b.bore_no || "", address: [b.address, b.city].filter(Boolean).join(", "), footage: b.footage || "", size: b.size || "", soil: b.soil || "", foreman: b.foreman || "", status: b.status, line: boreLine(b, single, b.log_date ? rates(b.log_date) : R), billed: billed.get(b.id) || [] }));
}
const jobFilesOf = (jn: string) => { const j = db.prepare("SELECT id FROM jobs WHERE job_number = ? COLLATE NOCASE").get(jn) as { id: number } | undefined; return j ? db.prepare("SELECT id, name, category, description, size, bore_log_id AS bore FROM job_files WHERE job_id = ? AND removed_at IS NULL AND invoice_id IS NULL ORDER BY id DESC").all(j.id) : []; };

/* ---- the money: the same math as the workbook ---- */
type Line = Record<string, unknown>;
const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
function totals(d: Record<string, any>) {
  const crew = (d.crew || []) as Line[], mk = n(d.markup) / 100;
  const labor = round2(crew.reduce((t, c) => t + n(c.std) * n(c.rs) + n(c.ot) * n(c.ro), 0) + (d.kind === "callout" ? coLabor(d) : 0) + (d.kind === "unit" ? unitSum(d) : 0));
  const pdDays = crew.reduce((t, c) => t + n(c.pd), 0), perDiem = round2(pdDays * n(d.perDiemRate));
  const mat = round2(((d.materials || []) as Line[]).reduce((t, m) => t + n(m.amount) * (1 + mk), 0));
  const drill = round2(((d.drilling || []) as Line[]).reduce((t, m) => t + n(m.ft) * n(m.rate), 0));
  const equip = round2(((d.equipment || []) as Line[]).reduce((t, m) => t + n(m.hrs) * n(m.rate), 0));
  const materials = round2(mat + drill + equip), subtotal = round2(labor + perDiem + materials), tax = round2(n(d.tax));
  return { labor, pdDays, perDiem, mat, drill, equip, materials, subtotal, tax, total: round2(subtotal + tax) };
}

/* ---- routes ---- */
invoicesRouter.get("/", handle((req) => {
  who(req);
  const list = db.prepare("SELECT id, job_number AS job, kind, period_from AS 'from', period_to AS 'to', invoice_no AS no, invoice_date AS date, total, updated_at AS at, created_by AS by, COALESCE(status, 'draft') AS status, status_by AS sby, status_at AS sat FROM invoice_drafts WHERE removed_at IS NULL ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 1000").all();
  return { list, rates: rates() };
}));
/** the jobs with time in a billing period (the owner asked 2026-11-06: "only show me the jobs that have time during the periods listed"),
    with who and how much, and any saved invoice that already covers part of the period (so nothing is billed twice) */
invoicesRouter.get("/jobs", handle((req) => {
  who(req);
  const from = String(req.query.from || ""), to = String(req.query.to || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) throw new HttpError(400, "Pick the billing period");
  const rows = db.prepare(`SELECT j.job_number AS job, j.description AS descr, s.name AS comp, ROUND(SUM(te.hours), 2) AS hours, COUNT(DISTINCT te.user_id) AS people, COUNT(DISTINCT te.date) AS days, MIN(te.date) AS first, MAX(te.date) AS last
    FROM time_entries te JOIN jobs j ON j.id = te.job_id LEFT JOIN subsidiaries s ON s.id = j.subsidiary_id
    WHERE te.date BETWEEN ? AND ? AND j.job_number NOT LIKE '%-00000' GROUP BY j.id ORDER BY j.job_number`).all(from, to) as { job: string }[];
  const inv = db.prepare("SELECT id, job_number AS job, period_from AS f, period_to AS t, invoice_no AS no FROM invoice_drafts WHERE removed_at IS NULL AND period_from <= ? AND period_to >= ?").all(to, from) as { id: number; job: string; f: string; t: string; no: string }[];
  const byJob = new Map<string, typeof inv>(); for (const i of inv) (byJob.get(i.job) || byJob.set(i.job, []).get(i.job)!).push(i);
  // bore logs dated in the period, by job (matched to the dashboard's job number), and how many no invoice has yet
  const billed = billedBoreLogs(), bl = new Map<string, { n: number; open: number }>();
  for (const b of db.prepare("SELECT b.id, j.job_number AS job FROM bore_logs b JOIN jobs j ON j.job_number = TRIM(b.job_no) COLLATE NOCASE WHERE b.status <> 'void' AND b.log_date BETWEEN ? AND ?").all(from, to) as { id: number; job: string }[]) {
    const g = bl.get(b.job) || bl.set(b.job, { n: 0, open: 0 }).get(b.job)!; g.n++; if (!billed.has(b.id)) g.open++;
  }
  const have = new Set(rows.map((r) => r.job)), extra = [...bl.keys()].filter((jn) => !have.has(jn)).map((jn) => db.prepare("SELECT j.job_number AS job, j.description AS descr, s.name AS comp, 0 AS hours, 0 AS people, 0 AS days FROM jobs j LEFT JOIN subsidiaries s ON s.id = j.subsidiary_id WHERE j.job_number = ?").get(jn) as { job: string });
  const all = [...rows, ...extra.filter(Boolean)].sort((a, b) => a.job.localeCompare(b.job));
  // every field ticket in the period, by job (the owner, 2026-11-09: "i want to be able to see how many and which jobs have field tickets")
  const ftAll = new Map<string, { n: number; paper: number }>();
  for (const t of db.prepare("SELECT j.job_number AS job, t.file_id AS f FROM tickets t JOIN jobs j ON j.id = t.job_id WHERE t.date BETWEEN ? AND ?").all(from, to) as { job: string; f: number | null }[]) { const g = ftAll.get(t.job) || ftAll.set(t.job, { n: 0, paper: 0 }).get(t.job)!; g.n++; if (t.f) g.paper++; }
  const tb = tbMap(), billedT = billedTickets(), ut = new Map<string, { n: number; open: number }>();
  for (const t of db.prepare("SELECT t.id, t.job_id, t.date, t.start_min, t.end_min, t.crew, t.data, j.job_number AS job FROM tickets t JOIN jobs j ON j.id = t.job_id WHERE t.date BETWEEN ? AND ?").all(from, to) as unknown as (TicketRow & { job: string })[])
    if (isUnitTicket(t, tb)) { const g = ut.get(t.job) || ut.set(t.job, { n: 0, open: 0 }).get(t.job)!; g.n++; if (!billedT.has(t.id)) g.open++; }
  return { jobs: all.map((r) => ({ ...r, invoiced: byJob.get(r.job) || [], bores: bl.get(r.job)?.n || 0, boresOpen: bl.get(r.job)?.open || 0, units: ut.get(r.job)?.n || 0, unitsOpen: ut.get(r.job)?.open || 0, tickets: ftAll.get(r.job)?.n || 0, paper: ftAll.get(r.job)?.paper || 0 })) };
}));
/** build and save a draft for each job picked (more than one, or all) */
invoicesRouter.post("/bulk", express.json(), handle((req) => {
  const w = who(req), from = String(req.body?.from || ""), to = String(req.body?.to || "");
  const jobs = (Array.isArray(req.body?.jobs) ? req.body.jobs : []).map(String).slice(0, 300);
  if (!jobs.length) throw new HttpError(400, "Pick at least one job");
  const ids: number[] = [], skipped: string[] = [], units: number[] = [];
  db.exec("BEGIN");
  try {
    for (const jn of jobs) {
      const jr = db.prepare("SELECT id FROM jobs WHERE job_number = ? COLLATE NOCASE").get(jn) as { id: number } | undefined;
      if (jr) { const tb = tbMap(), billedT = billedTickets(); for (const t of ticketsOn(jr.id, from, to)) if (isUnitTicket(t, tb) && !billedT.has(t.id)) {
        const u = clean(buildUnit(t.id)); units.push(Number(db.prepare("INSERT INTO invoice_drafts (job_number, kind, period_from, period_to, invoice_no, invoice_date, total, data, created_by, updated_by, updated_at) VALUES (?, 'unit', ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))")
          .run(u.job, u.from, u.to, u.invoiceNo, u.invoiceDate, totals(u).total, JSON.stringify(u), w.name, w.name).lastInsertRowid)); } }
      let d; try { d = clean(buildDraft(jn, from, to)); } catch { skipped.push(jn); continue; }
      if (d.kind === "callout" ? !d.sections.length : !d.crew.length) { skipped.push(jn); continue; }
      ids.push(Number(db.prepare("INSERT INTO invoice_drafts (job_number, kind, period_from, period_to, invoice_no, invoice_date, total, data, created_by, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))")
        .run(d.job, d.kind, d.from, d.to, d.invoiceNo, d.invoiceDate, totals(d).total, JSON.stringify(d), w.name, w.name).lastInsertRowid));
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, ids, skipped, units };
}));
/* ---- PAPER FIELD TICKETS (the owner, 2026-11-09: "like the second page that goes with unit rate invoices", sample SKM_C251i26110915210.pdf;
   loaded on the Invoices page). Each page is one leak repair field ticket, read by Claude into the field ticket's answers (the newer paper
   form: Job # written in full, MAN HOUR / UNIT RATE box, time the leak was located, type of service, restoration time, welder start / finish,
   notes; no bellhole count). The office checks it against the scan, then it is saved as that day's field ticket on the job (tickets row with
   file_id = the scan in the job's files, type "Field ticket"), tied to the crew's time on that job and day that has no ticket yet. A unit-rate
   ticket gets its unit invoice like any other (the scan goes right behind it). ---- */
try { db.exec("ALTER TABLE tickets ADD COLUMN file_id INTEGER"); } catch { /* already there */ }
const fileKind = (b: Buffer) => b.subarray(0, 4).toString("latin1") === "%PDF" ? "application/pdf" : b[0] === 0xff && b[1] === 0xd8 ? "image/jpeg" : b.subarray(1, 4).toString("latin1") === "PNG" ? "image/png"
  : b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" ? "image/webp" : "";
const YN = { type: "string", enum: ["yes", "no", ""] };
const FT_TEXT: Record<string, string> = {
  date: "the ticket's date, YYYY-MM-DD", job: "Job # as written, e.g. 01-D04-01436", projectNo: "Project # as written (Atmos project, often like 080-90646 or 90646)", leakNo: "Leak #", foreman: "Foreman", supervisor: "Supervisor", address: "Address as written, with the city after ' - ' if written",
  calledOffTime: "time the crew was called off to Grade 1, like 9:30 AM", turnedG1Time: "time the leak turned into Grade 1", locatedAt: "time the leak was located, like 10:30 AM", serviceType: "anything written after 'Type of Service:' (e.g. Top cap)",
  restorationTime: "the excessive restoration 'If YES - Time', like 2:00 PM", welderStart: "welder start time", welderEnd: "welder finish time", dt1s: "downtime 1 start", dt1e: "downtime 1 end", dt2s: "downtime 2 start", dt2e: "downtime 2 end", dt3s: "downtime 3 start", dt3e: "downtime 3 end",
  crewStart: "Crew Start Time, like 7:00 AM", crewEnd: "Crew End Time, like 6:30 PM", fccName: "FCC Name", notes: "the Notes, word for word",
};
const FT_YN = ["calledOff", "turnedG1", "leakLocated", "sectionOut", "haulOff", "restoration", "paving", "traffic", "rock", "plates", "vac", "welder", "bore", "boreUnder50", "noBlowUsed", "stop24Used", "stop6Used"];
const FT_NUM: Record<string, string> = { shortSide: "Short Side Qty", longSide: "Long Side Qty", insert: "Insert Qty", retirement: "Retirement Qty", noBlow: "NoBlowKit quantity used", stop24: "2\"-4\" Short Stop quantity used", stop6: "6\"+ Short Stop quantity used", boreSize: "Bore Size (inches)", boreFt: "bore footage if written" };
const FT_SCHEMA = { type: "object", additionalProperties: false, properties: {
  page_kind: { type: "string", enum: ["field_ticket", "other"], description: "field_ticket: a Bobcat leak repair field ticket" },
  ...Object.fromEntries(Object.entries(FT_TEXT).map(([k, d]) => [k, { type: "string", description: d + "; empty when blank" }])),
  ...Object.fromEntries(FT_YN.map((k) => [k, { ...YN, description: `the ${k} YES/NO box: which one is checked or circled; empty when neither` }])),
  ...Object.fromEntries(Object.entries(FT_NUM).map(([k, d]) => [k, { type: "string", description: d + ", digits only; empty when blank (a checked box with no number written = 1 for Short/Long Side, Insert, Retirement)" }])),
  workType: { type: "string", enum: ["regular", "grade1", "other", ""], description: "REGULAR LEAK / GRADE 1 / Laying Sod, Cleanup or Other Work: which is checked" },
  leakType: { type: "string", enum: ["main", "service", ""], description: "Type of Leak: Main or Service checked" }, pipeType: { type: "string", enum: ["steel", "poly", ""], description: "Pipe Type: Steel or Poly checked" },
  welderWho: { type: "string", enum: ["bobcat", "subbed", ""], description: "Bobcat Welder or Subbed Out Welder checked" }, boreSoil: { type: "string", enum: ["dirt", "rock", ""], description: "Soil Type: Dirt or Rock checked" },
  confidence: { type: "number", description: "0 to 1: how sure you are that EVERY box on this ticket was read correctly (job #, date, times, quantities, which boxes are checked). Below 0.95 if anything is smudged, crossed out, ambiguous or guessed" },
  rotate: { type: "string", enum: ["0", "90", "180", "270"], description: "how many degrees the page must be turned CLOCKWISE so the printed form reads upright: 0 when it already reads upright, 180 when it is upside down, 90 or 270 when it is on its side" },
  billing: { type: "string", enum: ["man_hour", "unit_rate", ""], description: "SUPERINTENDENT USE ONLY: MAN HOUR or UNIT RATE checked" },
  unsure: { type: "array", items: { type: "string" }, description: "short notes on anything hard to read or guessed, e.g. 'leak # could be 100622 or 100672'" },
}, required: ["page_kind", ...Object.keys(FT_TEXT), ...FT_YN, ...Object.keys(FT_NUM), "workType", "leakType", "pipeType", "welderWho", "boreSoil", "billing", "rotate", "confidence", "unsure"] };
const FT_PROMPT = `This is a scanned Bobcat Contracting leak repair FIELD TICKET (handwritten). Read every box exactly as written. Checked boxes may be ticked, crossed or circled; for YES/NO pairs say which one is marked.
Times are written like "7:00 am/pm" with am or pm circled. The Job # is like 01-D04-01436. Use only what is on the page; leave a field empty when it is blank; note anything you had to guess in "unsure".`;
const ftNum = (v: unknown) => { const m = /\d+(?:\.\d+)?/.exec(String(v ?? "")); return m ? +m[0] : undefined; };
/** a job for the ticket: the Job # written (in full, or its short form under its area), else the leak #, else the address */
let ftJobHow: "written" | "guess" = "guess";
/** the foreman written on a ticket, matched to the people with time that day (the owner, 2026-11-09: "cross reference the foreman on the field
    ticket to a time entry that it corresponds to. Use that to help figure out the job number"): first name close (handwriting: one letter off
    is fine), last name or its initial; a foreman (FOR) wins a tie. Returns who and the jobs they have time on that day. */
export function foremanJobs(name: string, date: string): { who: string; jobs: string[] } | null {
  const q = norm(name).split(" ").filter(Boolean); if (!q.length || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const by = new Map<number, { name: string; rank: string; jobs: Set<string> }>();
  for (const r of db.prepare("SELECT u.id, u.name, u.rank, te.rank AS trank, j.job_number AS jn FROM time_entries te JOIN users u ON u.id = te.user_id JOIN jobs j ON j.id = te.job_id WHERE te.date = ?").all(date) as { id: number; name: string; rank: string | null; trank: string | null; jn: string }[]) {
    const g = by.get(r.id) || by.set(r.id, { name: r.name, rank: String(r.trank || r.rank || "").toUpperCase(), jobs: new Set() }).get(r.id)!; g.jobs.add(r.jn);
  }
  const close = (a: string, b: string) => a === b || (a.length >= 4 && b.length >= 4 && lev(a, b) <= (Math.min(a.length, b.length) >= 6 ? 2 : 1)); // two letters off for longer names ("Isreal" = Israel)
  let best: { s: number; g: { name: string; rank: string; jobs: Set<string> } }[] = [];
  for (const g of by.values()) {
    const t = norm(g.name).split(" ").filter(Boolean); if (!t.length) continue;
    const firstHit = t.some((x) => close(q[0], x)); if (!firstHit) continue;
    let s = 2; const last = q.length > 1 ? q[q.length - 1] : "";
    if (last) { if (t.some((x) => close(last, x))) s += 2; else if (last.length <= 2 && t.slice(1).some((x) => x.startsWith(last[0]))) s += 1; else s -= 1; }
    if (g.rank === "FOR") s += 0.5;
    if (!best.length || s > best[0].s) best = [{ s, g }]; else if (s === best[0].s) best.push({ s, g });
  }
  if (!best.length || best[0].s < 2) return null;
  const jobs = new Set(best.flatMap((b) => [...b.g.jobs]));
  if (best.length > 1 && jobs.size > 1) return null; // two people fit with different jobs: no help
  return { who: best.map((b) => b.g.name).join(" / "), jobs: [...jobs].sort() };
}
function ftJob(written: string, leakNo: string, address: string) {
  const w = written.toUpperCase().replace(/\s+/g, "").replace(/[–—_.]/g, "-");
  const full = /^(\d{2})-?([A-Z]+\d*)-?0*(\d{1,5})$/.exec(w);
  if (full) { const jn = `${full[1]}-${full[2]}-${full[3].padStart(5, "0")}`; if (db.prepare("SELECT 1 AS x FROM jobs WHERE job_number = ?").get(jn)) { ftJobHow = "written"; return jn; } }
  ftJobHow = "guess";
  if (leakNo && leakNo.length >= 5) { const r = db.prepare("SELECT job_number FROM jobs WHERE (notes LIKE ? OR description LIKE ? OR afe LIKE ?) ORDER BY id DESC LIMIT 2").all(`%${leakNo}%`, `%${leakNo}%`, `%${leakNo}%`) as { job_number: string }[]; if (r.length === 1) return r[0].job_number; }
  const k = addrKey(String(address || "").split(/\s+-\s+|,/)[0]);
  if (k && /\d/.test(k)) { const hits = (db.prepare("SELECT job_number AS j, description AS d FROM jobs WHERE description LIKE ? ORDER BY id DESC LIMIT 30").all(`%${k.split(" ")[0]}%`) as { j: string; d: string }[]).filter((r) => addrKey(String(r.d || "").replace(/^\s*(?:CO|call\s*-?\s*out)\b[\s-]*(?:grade\s*-?\s*1\b)?[\s-]*/i, "").split(/\s+-\s+/)[0]) === k); if (hits.length === 1) return hits[0].j; }
  return "";
}
/** a PDF of paper field tickets, one PDF per page (shared with the Field Tickets page, fieldTickets.ts) */
export async function splitTicketPdf(buf: unknown) {
  if (!Buffer.isBuffer(buf) || fileKind(buf) !== "application/pdf") throw new HttpError(400, "That isn't a PDF");
  const src = await PdfLib.load(buf, { ignoreEncryption: true }), n = src.getPageCount(); if (n > 80) throw new HttpError(400, "That PDF has more than 80 pages. Split it into smaller ones first.");
  const parts: string[] = []; for (let i = 0; i < n; i++) { const o = await PdfLib.create(); const [p] = await o.copyPages(src, [i]); o.addPage(p); parts.push(Buffer.from(await o.save()).toString("base64")); }
  return { pages: n, parts };
}
invoicesRouter.post("/fieldtickets/split", express.raw({ type: () => true, limit: "40mb" }), async (req, res) => {
  try {
    who(req); res.json(await splitTicketPdf(req.body));
  } catch (e) { if (e instanceof HttpError) return res.status(e.status).json({ error: e.message }); console.error(e); res.status(400).json({ error: "That PDF couldn't be opened" }); }
});
invoicesRouter.post("/fieldtickets/read", express.raw({ type: () => true, limit: "20mb" }), async (req, res) => {
  try {
    who(req); res.json(await readPaperTicket(req.body));
  } catch (e) { paperFail(res, e); }
});
/** an error from reading a paper field ticket, in plain words */
export function paperFail(res: any, e: unknown) {
  if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
  if (e instanceof Anthropic.RateLimitError) return res.status(429).json({ error: "The reader is busy. Try again in a minute." });
  if (e instanceof Anthropic.APIError) { console.error("Field ticket read:", e.status, e.message); return res.status(502).json({ error: "The reader couldn't be reached. Try again, or fill it in by hand." }); }
  console.error(e); res.status(500).json({ error: "Server error" });
}
/** read one page of a paper field ticket with Claude (shared with the Field Tickets page, fieldTickets.ts) */
export async function readPaperTicket(body: unknown) {
  {
    if (!process.env.ANTHROPIC_API_KEY) throw new HttpError(503, "Reading paper field tickets needs the server's Anthropic key.");
    const buf = body as Buffer, media = Buffer.isBuffer(buf) ? fileKind(buf) : ""; if (!media) throw new HttpError(400, "That file isn't a photo (JPG, PNG) or a PDF");
    const client = new Anthropic();
    const file: Anthropic.Beta.Messages.BetaContentBlockParam = media === "application/pdf"
      ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: buf.toString("base64") } }
      : { type: "image", source: { type: "base64", media_type: media as "image/jpeg" | "image/png" | "image/webp", data: buf.toString("base64") } };
    const msg = await client.beta.messages.parse({
      model: process.env.BORE_MODEL || "claude-opus-5-5", max_tokens: 8000, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
      output_config: { format: jsonSchemaOutputFormat(FT_SCHEMA as any) }, messages: [{ role: "user", content: [file, { type: "text", text: FT_PROMPT }] }],
    });
    if (msg.stop_reason === "refusal" || msg.stop_reason === "max_tokens") throw new HttpError(422, "That page couldn't be read. Fill it in by hand.");
    const r = msg.parsed_output as Record<string, any> | null; if (!r) throw new HttpError(422, "That page couldn't be read. Try a clearer scan.");
    console.log(`Field ticket read: ${msg.usage.input_tokens} in / ${msg.usage.output_tokens} out tokens (${msg.model})`);
    const rot = Number(r.rotate) || 0, out: Record<string, unknown> = ftFromRead(r);
    if ([90, 180, 270].includes(rot)) { const x = await turnFile(buf, rot); Object.assign(out, { rotated: x.b64, rotatedType: x.type, turned: rot }); }
    return out;
  }
}
/** a scan turned clockwise by deg (a PDF's pages turned; a photo put on a PDF page, turned) */
export async function turnFile(buf: Buffer, deg: number) {
  let doc: PdfLib;
  if (fileKind(buf) === "application/pdf") doc = await PdfLib.load(buf, { ignoreEncryption: true });
  else { doc = await PdfLib.create(); const img = fileKind(buf) === "image/png" ? await doc.embedPng(buf) : await doc.embedJpg(buf); const pg = doc.addPage([img.width, img.height]); pg.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height }); }
  for (const p of doc.getPages()) p.setRotation(degrees((p.getRotation().angle + deg) % 360));
  return { b64: Buffer.from(await doc.save()).toString("base64"), type: "application/pdf" };
}
invoicesRouter.post("/fieldtickets/turn", express.raw({ type: () => true, limit: "20mb" }), async (req, res) => {
  try {
    who(req); res.json(await turnTicket(req.body, Number(req.query.deg) || 0));
  } catch (e) { if (e instanceof HttpError) return res.status(e.status).json({ error: e.message }); console.error(e); res.status(400).json({ error: "That page couldn't be turned" }); }
});
/** a paper ticket's scan turned (the Turn / Flip buttons) */
export async function turnTicket(buf: unknown, deg: number) {
  if (!Buffer.isBuffer(buf) || !fileKind(buf) || fileKind(buf) === "image/webp") throw new HttpError(400, "That file can't be turned here");
  if (![90, 180, 270].includes(deg)) throw new HttpError(400, "Turn by 90, 180 or 270");
  return turnFile(buf, deg);
}
/** what was read, as the field ticket's answers (the same names as the Time Entry field ticket) */
export function ftFromRead(r: Record<string, any>) {
  const v: Record<string, unknown> = {}, put = (k: string, x: unknown) => { if (x !== undefined && x !== null && String(x).trim() !== "") v[k] = typeof x === "string" ? x.trim() : x; };
  for (const k of ["foreman", "supervisor", "address", "leakNo", "fccName", "calledOffTime", "turnedG1Time", "locatedAt", "serviceType", "restorationTime", "welderStart", "welderEnd", "dt1s", "dt1e", "dt2s", "dt2e", "dt3s", "dt3e", "notes"]) put(k, r[k]);
  put("projectNo", r.projectNo ? atmosProj(r.projectNo) : "");
  for (const k of ["workType", "leakType", "pipeType", "welderWho", "boreSoil"]) put(k, r[k]);
  for (const k of ["calledOff", "turnedG1", "leakLocated", "sectionOut", "haulOff", "restoration", "paving", "traffic", "rock", "plates", "vac", "welder", "bore", "boreUnder50"]) put(k, r[k]);
  for (const k of ["shortSide", "longSide", "insert", "retirement", "boreSize", "boreFt"]) put(k, ftNum(r[k]));
  for (const [k, used] of [["noBlow", "noBlowUsed"], ["stop24", "stop24Used"], ["stop6", "stop6Used"]]) put(k, ftNum(r[k]) ?? (r[used] === "yes" ? 1 : undefined));
  if (r.billing === "unit_rate") v.unitRates = "yes"; else if (r.billing === "man_hour") v.manHour = "yes";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(r.date || "")) ? String(r.date) : "", unsure = [...(Array.isArray(r.unsure) ? r.unsure.map(String) : [])];
  if (date) { const age = (Date.now() - Date.parse(date + "T12:00:00Z")) / 864e5; if (age > 120 || age < -2) unsure.unshift(`Check the date: it was read as ${+date.slice(5, 7)}/${+date.slice(8, 10)}/${date.slice(0, 4)}`); }
  let job = ftJob(String(r.job || ""), String(r.leakNo || ""), String(r.address || "")), how: string = ftJobHow;
  const fm = foremanJobs(String(r.foreman || ""), date); let conflict = "";
  if (fm && fm.jobs.length) {
    if (job && how === "written") { if (fm.jobs.includes(job)) how = "written+foreman"; else conflict = `the Job # written on it is ${job}, but the foreman ${fm.who} has time on ${fm.jobs.join(" and ")} that day`; }
    else if (fm.jobs.length === 1) { if (job && job !== fm.jobs[0]) conflict = `${job} was found from the leak # or address, but the foreman ${fm.who} has time on ${fm.jobs[0]} that day`; job = fm.jobs[0]; how = "foreman"; }
    else if (job && fm.jobs.includes(job)) how = "guess+foreman";
  }
  if (!job) unsure.unshift(`No job found for "${r.job || "(no job #)"}"${fm?.jobs.length ? `: the foreman ${fm.who} has time on ${fm.jobs.join(" and ")} that day` : ""}: type the job #`);
  const start = parseClockStr(r.crewStart), end = parseClockStr(r.crewEnd), conf = Math.max(0, Math.min(1, Number(r.confidence) || 0)), certain = ["written", "written+foreman", "foreman"].includes(how) && !conflict;
  const why: string[] = [];
  if (r.page_kind === "other") why.push("it doesn't look like a field ticket");
  if (conf < 0.95) why.push(`the reader is ${Math.round(conf * 100)}% sure`);
  if (!job) why.push("no job found"); else if (conflict) why.push(conflict); else if (!certain) why.push("the job was matched by the leak # or address, not the job # written on it or the foreman's time");
  if (!date) why.push("no date read"); if (start == null || end == null) why.push("the crew start or end time didn't read");
  if (unsure.length) why.push("something on it was hard to read");
  let already = 0;
  if (job && date) { const j = db.prepare("SELECT id FROM jobs WHERE job_number = ?").get(job) as { id: number } | undefined;
    const t = j ? db.prepare("SELECT id FROM tickets WHERE job_id = ? AND date = ? AND file_id IS NOT NULL ORDER BY id LIMIT 1").get(j.id, date) as { id: number } | undefined : undefined;
    if (t) { why.push("a paper field ticket for this job and day is already loaded"); if (certain) already = t.id; } }
  return { notTicket: r.page_kind === "other", job, jobWritten: String(r.job || ""), date, start, end, values: v, unsure: unsure.slice(0, 20), confidence: conf, sure: !why.length, why, already, foreman: fm, jobHow: how };
}
/** save a checked field ticket: the scan in the job's files, the ticket, tied to that day's time on the job */
invoicesRouter.post("/fieldtickets", express.json({ limit: "30mb" }), handle(async (req) => savePaperTicket(who(req), req.body ?? {})));
/** save a checked paper field ticket (shared with the Field Tickets page, which checks the job's reach first) */
export function savePaperTicket(w: { id: number; name: string }, b: Record<string, any>) {
  const job = db.prepare("SELECT id, job_number FROM jobs WHERE job_number = ? COLLATE NOCASE").get(String(b.job || "").trim()) as { id: number; job_number: string } | undefined;
  if (!job) throw new HttpError(400, "Type a job # that is on the Jobs list");
  const date = String(b.date || ""); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, "Pick the ticket's date");
  const min = (x: unknown) => (x === null || x === undefined || x === "" ? null : Number.isFinite(Number(x)) ? Math.max(0, Math.min(1440, Math.round(Number(x)))) : parseClockStr(x));
  const vals: Record<string, unknown> = {}; for (const [k, x] of Object.entries(b.values && typeof b.values === "object" ? b.values : {})) if (/^[a-zA-Z0-9]{1,30}$/.test(k) && x !== "" && x != null) vals[k] = typeof x === "number" ? x : String(x).slice(0, k === "notes" ? 3000 : 200);
  let fileId: number | null = null;
  const buf = typeof b.file === "string" && b.file ? Buffer.from(b.file, "base64") : null;
  db.exec("BEGIN");
  try {
    if (buf && buf.length) {
      const kind = fileKind(buf); if (!kind) throw new HttpError(400, "The scan isn't a PDF or a photo");
      const ext = kind === "application/pdf" ? ".pdf" : kind === "image/png" ? ".png" : kind === "image/webp" ? ".webp" : ".jpg";
      const dir = path.join(dataDir, "job-files", String(job.id)); fs.mkdirSync(dir, { recursive: true }); const stored = crypto.randomUUID(); fs.writeFileSync(path.join(dir, stored), buf);
      const name = `Field ticket ${date}${vals.leakNo ? " leak " + String(vals.leakNo) : ""}${ext}`.replace(/[\\/:*?"<>|]+/g, " ");
      fileId = Number(db.prepare("INSERT INTO job_files (job_id, name, stored, category, description, size, uploaded_by) VALUES (?, ?, ?, 'Field ticket', ?, ?, ?)").run(job.id, name, stored, `Paper field ticket ${md(date)}${vals.address ? " · " + String(vals.address) : ""}`.slice(0, 300), buf.length, w.name).lastInsertRowid);
    }
    const crew = (db.prepare("SELECT DISTINCT u.name FROM time_entries te JOIN users u ON u.id = te.user_id WHERE te.job_id = ? AND te.date = ? ORDER BY u.name").all(job.id, date) as { name: string }[]).map((r) => r.name);
    const id = Number(db.prepare("INSERT INTO tickets (job_id, date, start_min, end_min, crew, data, created_by, file_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(job.id, date, min(b.start), min(b.end), JSON.stringify(crew), JSON.stringify(vals), w.id, fileId).lastInsertRowid);
    const linked = db.prepare("UPDATE time_entries SET ticket_id = ? WHERE job_id = ? AND date = ? AND ticket_id IS NULL").run(id, job.id, date).changes;
    const already = (db.prepare("SELECT COUNT(*) AS n FROM time_entries WHERE job_id = ? AND date = ? AND ticket_id IS NOT NULL AND ticket_id <> ?").get(job.id, date, id) as { n: number }).n;
    db.exec("COMMIT");
    return { ok: true, id, job: job.job_number, linked, already, unit: vals.unitRates === "yes" };
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}
invoicesRouter.get("/unit", handle((req) => { who(req); const d = buildUnit(Number(req.query.ticket) || 0); return { draft: d, totals: totals(d), files: jobFilesOf(d.job), standing: standing(), ticketFile: attOn("unit", "Field ticket") ? ticketScan(d.ticket)?.id || 0 : 0 }; }));
invoicesRouter.get("/tickets", handle((req) => {
  who(req); const jn = String(req.query.job || ""), from = String(req.query.from || ""), to = String(req.query.to || "");
  const j = db.prepare("SELECT id FROM jobs WHERE job_number = ? COLLATE NOCASE").get(jn) as { id: number } | undefined; if (!j) return { tickets: [] };
  const tb = tbMap(), billed = billedTickets();
  return { tickets: ticketsOn(j.id, from, to).map((t) => { const v = tVals(t), rep = unitLines(v, rates(t.date)).filter((l) => l.grp === "rep" && l.qty).map((l) => `${l.desc} ${l.qty}`);
    return { id: t.id, date: t.date, address: v.address || "", foreman: v.foreman || "", leakNo: v.leakNo || "", ticked: v.unitRates === "yes", review: tb[String(t.id)] || "", unit: isUnitTicket(t, tb), rep, downtime: dtHours(v), invoices: billed.get(t.id) || [] }; }) };
}));
invoicesRouter.post("/tickets/:id(\\d+)/billing", express.json(), handle((req) => {
  const w = who(req), id = Number(req.params.id), as = req.body?.as === "unit" ? "unit" : "hourly";
  const t = db.prepare("SELECT id, job_id, date, start_min, end_min, crew, data FROM tickets WHERE id = ?").get(id) as unknown as TicketRow | undefined; if (!t) throw new HttpError(404, "Field ticket not found");
  const tb = tbMap(); tb[String(id)] = as; setMeta("ticket_billing", tb);
  let invoice = 0;
  if (as === "unit") {
    invoice = billedTickets().get(id)?.[0]?.id || 0;
    if (!invoice) { const d = clean(buildUnit(id)); invoice = Number(db.prepare("INSERT INTO invoice_drafts (job_number, kind, period_from, period_to, invoice_no, invoice_date, total, data, created_by, updated_by, updated_at) VALUES (?, 'unit', ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))")
      .run(d.job, d.from, d.to, d.invoiceNo, d.invoiceDate, totals(d).total, JSON.stringify(d), w.name, w.name).lastInsertRowid); }
  } else for (const b of billedTickets().get(id) || []) db.prepare("UPDATE invoice_drafts SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(w.name, b.id); // its unit invoice draft is set aside (restorable)
  return { ok: true, as, invoice };
}));
invoicesRouter.get("/vbills", handle((req) => { who(req); return { bills: vendorBillList(String(req.query.job || ""), Number(req.query.except) || 0) }; }));
invoicesRouter.get("/bore", handle((req) => { who(req); return { logs: boreList(String(req.query.job || ""), Number(req.query.except) || 0) }; }));
invoicesRouter.get("/draft", handle((req) => { who(req); const d = buildDraft(String(req.query.job || ""), String(req.query.from || ""), String(req.query.to || ""), String(req.query.kind || "")); return { draft: d, totals: totals(d), files: jobFilesOf(d.job), standing: standing() }; }));
invoicesRouter.get("/:id(\\d+)", handle((req) => {
  who(req); const r = db.prepare("SELECT * FROM invoice_drafts WHERE id = ? AND removed_at IS NULL").get(Number(req.params.id)) as { id: number; data: string; job_number: string } | undefined;
  if (!r) throw new HttpError(404, "Invoice not found");
  const d = { ...JSON.parse(r.data), id: r.id }, x = r as unknown as { status: string | null; status_by: string | null; status_at: string | null; review_note: string | null; created_by: string | null; created_at: string };
  const review = { status: x.status || "draft", by: x.status_by || "", at: x.status_at || "", note: x.review_note || "", built: { by: x.created_by || "", at: x.created_at },
    events: db.prepare("SELECT at, by_name AS by, what, note FROM invoice_events WHERE invoice_id = ? ORDER BY id DESC LIMIT 50").all(r.id) };
  return { draft: d, review, totals: totals(d), files: jobFilesOf(r.job_number), standing: standing(), ticketFile: d.kind === "unit" && attOn("unit", "Field ticket") ? ticketScan(Number(d.ticket))?.id || 0 : 0 };
}));
function clean(b: Record<string, any>) {
  const s = (v: unknown, k = 300) => String(v ?? "").slice(0, k);
  const H = b.header || {};
  const header: Record<string, string> = {}; for (const k of ["project", "city", "taskRequest", "leak", "contact", "agreement", "coordinator", "projectName", "costCenter", "customer"]) header[k] = s(H[k], k === "customer" ? 400 : 200);
  header.taskRequest = atmosProj(header.taskRequest); // the Atmos Project No., as 080.XXXXX
  const arr = (v: unknown, max = 300) => (Array.isArray(v) ? v.slice(0, max) : []) as Line[];
  return {
    kind: b.kind === "callout" ? "callout" : b.kind === "unit" ? "unit" : "manhour", job: s(b.job, 40), from: s(b.from, 10),
    ticket: b.kind === "unit" ? n(b.ticket) : 0,
    units: b.kind === "unit" ? arr(b.units, 40).map((l) => ({ grp: (l.grp === "rep" ? "rep" : "add") as UnitLine["grp"], desc: s(l.desc, 80), qty: n(l.qty), rate: n(l.rate), ...(l.crew ? { crew: true } : {}), ...(l.note ? { note: s(l.note, 120) } : {}) })) : [], to: s(b.to, 10), invoiceNo: s(b.invoiceNo, 40), invoiceDate: s(b.invoiceDate, 10), header,
    days: arr(b.days, 40).map((x) => s(x, 10)),
    crew: arr(b.crew, 200).map((c) => ({ u: n(c.u), name: s(c.name, 80), ext: s(c.ext, 20), cat: s(c.cat, 40), hrs: arr(c.hrs, 40).map(n), total: n(c.total), std: n(c.std), ot: n(c.ot), rs: n(c.rs), ro: n(c.ro), pd: n(c.pd), extra: !!c.extra, bore: !!c.bore })),
    perDiemRate: n(b.perDiemRate), markup: n(b.markup),
    sections: b.kind === "callout" ? arr(b.sections, 40).map((x) => ({ title: s(x.title, 80), type: (["crew", "welder", "dump"].includes(String(x.type)) ? x.type : "crew") as CoSection["type"], who: s(x.who, 300), extraWho: s(x.extraWho, 400),
      rows: arr(x.rows, 62).map((r) => ({ date: s(r.date, 10), prem: n(r.prem), ot: n(r.ot), pr: n(r.pr), or: n(r.or) })), extra: x.noExtra ? 0 : n(x.extra), extraRate: n(x.extraRate), ...(x.noExtra ? { noExtra: true } : {}) })) : [],
    materials: arr(b.materials, 60).map((m) => ({ ...(n(m.vbill) ? { vbill: n(m.vbill) } : {}), vendor: s(m.vendor, 80), date: s(m.date, 10), inv: s(m.inv, 40), desc: s(m.desc, 120), amount: n(m.amount) })),
    drilling: arr(b.drilling, 300).map((m) => ({ desc: s(m.desc, 120), date: s(m.date, 10), ft: n(m.ft), rate: n(m.rate), bore: n(m.bore) || undefined })),
    equipment: arr(b.equipment, 60).map((m) => ({ desc: s(m.desc, 120), date: s(m.date, 10), hrs: n(m.hrs), rate: n(m.rate) })),
    tax: n(b.tax), details: arr(b.details, 3000).map((e) => ({ u: n(e.u), date: s(e.date, 10), ext: s(e.ext, 20), name: s(e.name, 80), title: s(e.title, 20), s: s(e.s, 8), f: s(e.f, 8), h: n(e.h) })),
    notes: Object.fromEntries(Object.entries(b.notes && typeof b.notes === "object" ? b.notes : {}).slice(0, 62).map(([k, v]) => [s(k, 10), arr(v, 30).map((x) => s(x, 1000))])),
    attach: { files: arr(b.attach?.files, 60).map(n), standing: arr(b.attach?.standing, 20).map(n) },
  };
}
const saveJobInfo = (d: ReturnType<typeof clean>) => { const H = d.header; db.prepare("INSERT OR REPLACE INTO invoice_job_info (job_number, data, updated_at) VALUES (?, ?, datetime('now'))").run(d.job, JSON.stringify({ taskRequest: H.taskRequest, leak: H.leak, contact: H.contact, projectName: H.projectName, costCenter: H.costCenter, project: H.project, city: H.city })); };
invoicesRouter.post("/", express.json({ limit: "4mb" }), handle((req) => {
  const w = who(req), d = clean(req.body ?? {}); jobRow(d.job);
  const id = Number(db.prepare("INSERT INTO invoice_drafts (job_number, kind, period_from, period_to, invoice_no, invoice_date, total, data, created_by, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))")
    .run(d.job, d.kind, d.from, d.to, d.invoiceNo, d.invoiceDate, totals(d).total, JSON.stringify(d), w.name, w.name).lastInsertRowid);
  invEvent(id, w.name, "Built"); saveJobInfo(d); return { ok: true, id };
}));
invoicesRouter.put("/:id(\\d+)", express.json({ limit: "4mb" }), handle((req) => {
  const w = who(req), d = clean(req.body ?? {}), id = Number(req.params.id);
  if (!db.prepare("SELECT 1 AS x FROM invoice_drafts WHERE id = ? AND removed_at IS NULL").get(id)) throw new HttpError(404, "Invoice not found");
  const st = statusOf(id);
  if (st === "sent" || st === "paid") throw new HttpError(409, `This invoice is marked ${STATUS_WORD[st].toLowerCase()}. Reopen it to change it.`);
  const old = (db.prepare("SELECT data FROM invoice_drafts WHERE id = ?").get(id) as { data: string }).data, changed = old !== JSON.stringify(d);
  if (st === "approved" && changed) { db.prepare("UPDATE invoice_drafts SET status = 'draft', status_by = ?, status_at = datetime('now') WHERE id = ?").run(w.name, id); invEvent(id, w.name, "Changed after it was approved: back to review"); }
  else if (changed) invEvent(id, w.name, "Changed");
  db.prepare("UPDATE invoice_drafts SET job_number = ?, kind = ?, period_from = ?, period_to = ?, invoice_no = ?, invoice_date = ?, total = ?, data = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
    .run(d.job, d.kind, d.from, d.to, d.invoiceNo, d.invoiceDate, totals(d).total, JSON.stringify(d), w.name, id);
  saveJobInfo(d); return { ok: true, id };
}));
/* delete invoices with a reason (the owner, 2026-11-09: "give me the option to delete invoices. Within that option, make a 'Reason' box where
   you can check 'void' or 'test'... especially the saved ones"): set aside (restorable), with who, when and why; its bore logs, vendor bills
   and field tickets are free to go on another invoice */
try { db.exec("ALTER TABLE invoice_drafts ADD COLUMN removed_reason TEXT"); } catch { /* already there */ }
/* ---- the review (the owner, 2026-11-10: "combining the billing page into the invoices... clearly distinguished from the creation of the
   invoices. i really need an invoice review process"): each saved invoice is Needs review (draft) → Approved → Sent → Paid. A change to an
   approved invoice sends it back to review; a sent or paid one is locked until it is reopened. Every step is kept in invoice_events. ---- */
for (const c of ["status TEXT NOT NULL DEFAULT 'draft'", "status_by TEXT", "status_at TEXT", "review_note TEXT"]) { try { db.exec(`ALTER TABLE invoice_drafts ADD COLUMN ${c}`); } catch { /* already there */ } }
db.exec(`CREATE TABLE IF NOT EXISTS invoice_events (id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id INTEGER NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')), by_name TEXT, what TEXT NOT NULL, note TEXT);
  CREATE INDEX IF NOT EXISTS idx_invoice_events ON invoice_events(invoice_id);`);
const STATUS = ["draft", "approved", "sent", "paid"] as const;
const STATUS_WORD: Record<string, string> = { draft: "Needs review", approved: "Approved", sent: "Sent", paid: "Paid" };
const invEvent = (id: number, by: string, what: string, note = "") => db.prepare("INSERT INTO invoice_events (invoice_id, by_name, what, note) VALUES (?, ?, ?, ?)").run(id, by, what, note || null);
/* ---- a sent (or paid) invoice is billed (the owner, 2026-11-10: "make the revenue go through to job costing and send the invoices to the
   job files"): it gets a row in invoices (the table Job Costing adds to NetSuite's revenue, like the ones the Document Inbox reads; the
   Inbox then won't record the same invoice # for the job twice) and its PDF, attachments and all, goes in the job's Files (category
   Invoice). Reopened, deleted or not sent: both are set aside (restorable); sent again: put back with what it says now. ---- */
try { db.exec("ALTER TABLE invoices ADD COLUMN draft_id INTEGER"); } catch { /* already there */ }
try { db.exec("ALTER TABLE job_files ADD COLUMN invoice_id INTEGER"); } catch { /* already there */ }
const jobFilesRoot = path.join(dataDir, "job-files");
async function syncBilled(id: number, by: string): Promise<{ revenue: boolean; filed: boolean }> {
  const r = db.prepare("SELECT data, status, removed_at FROM invoice_drafts WHERE id = ?").get(id) as { data: string; status: string | null; removed_at: string | null } | undefined;
  if (!r) return { revenue: false, filed: false };
  const on = !r.removed_at && (r.status === "sent" || r.status === "paid"), d = clean(JSON.parse(r.data)), total = totals(d).total;
  // the revenue row
  const row = db.prepare("SELECT id FROM invoices WHERE draft_id = ?").get(id) as { id: number } | undefined;
  if (on) {
    const hasTime = db.prepare("SELECT 1 AS x FROM time_entries te JOIN jobs j ON j.id = te.job_id WHERE j.job_number = ? AND te.date BETWEEN ? AND ? LIMIT 1"), weeks: string[] = [];
    const mon = mondayOf, plus = addDays;
    if (/^\d{4}-\d{2}-\d{2}$/.test(d.from)) for (let wk = mon(d.from); wk <= (d.to || d.from) && weeks.length < 60; wk = plus(wk, 7)) if (hasTime.get(d.job, wk, plus(wk, 6))) weeks.push(wk);
    const vals = [d.job, d.invoiceNo, d.invoiceDate || centralToday(), total, (d.header.customer || "").split(/\r?\n/)[0].slice(0, 120), d.from, d.to, JSON.stringify(weeks)];
    if (row) db.prepare("UPDATE invoices SET job_number = ?, invoice_no = ?, invoice_date = ?, amount = ?, customer = ?, period_from = ?, period_to = ?, weeks = ?, removed_at = NULL WHERE id = ?").run(...vals, row.id);
    else db.prepare("INSERT INTO invoices (job_number, invoice_no, invoice_date, amount, customer, period_from, period_to, weeks, created_by, draft_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(...vals, by, id);
  } else if (row) db.prepare("UPDATE invoices SET removed_at = datetime('now') WHERE id = ? AND removed_at IS NULL").run(row.id);
  // the job's Files
  const job = db.prepare("SELECT id FROM jobs WHERE job_number = ? COLLATE NOCASE").get(d.job) as { id: number } | undefined;
  const cur = db.prepare("SELECT id, job_id, stored FROM job_files WHERE invoice_id = ? AND removed_at IS NULL").all(id) as { id: number; job_id: number; stored: string }[];
  for (const f of cur) if (!on || !job || f.job_id !== job.id) {
    try { const to = path.join(jobFilesRoot, "_removed"); fs.mkdirSync(to, { recursive: true }); const from = path.join(jobFilesRoot, String(f.job_id), f.stored); if (fs.existsSync(from)) fs.renameSync(from, path.join(to, `${f.job_id}-${f.stored}`)); } catch { /* hidden either way */ }
    db.prepare("UPDATE job_files SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(by, f.id);
  }
  if (!on || !job) return { revenue: on, filed: false };
  const { pdf } = await invoiceFile(d, by);
  const period = d.from === d.to ? d.from : `${d.from} to ${d.to}`;
  const name = `Invoice ${d.invoiceNo} ${d.job} ${period}`.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 140) + ".pdf";
  const desc = `Invoice ${d.invoiceNo} · ${money(total)} · billing period ${period} · ${r.status === "paid" ? "paid" : "sent"} · kept up to date from Invoices`;
  const dir = path.join(jobFilesRoot, String(job.id)); fs.mkdirSync(dir, { recursive: true });
  const keep = cur.find((f) => f.job_id === job.id), stored = keep?.stored ?? crypto.randomUUID(), tmp = path.join(dir, stored + ".tmp");
  fs.writeFileSync(tmp, pdf); fs.renameSync(tmp, path.join(dir, stored));
  if (keep) db.prepare("UPDATE job_files SET name = ?, description = ?, size = ?, uploaded_by = ?, uploaded_at = datetime('now') WHERE id = ?").run(name, desc.slice(0, 300), pdf.length, by, keep.id);
  else db.prepare("INSERT INTO job_files (job_id, name, stored, category, description, size, uploaded_by, invoice_id) VALUES (?, ?, ?, 'Invoice', ?, ?, ?, ?)").run(job.id, name, stored, desc.slice(0, 300), pdf.length, by, id);
  return { revenue: true, filed: true };
}
const statusOf = (id: number) => (db.prepare("SELECT status FROM invoice_drafts WHERE id = ?").get(id) as { status: string } | undefined)?.status || "draft";
invoicesRouter.post("/:id(\\d+)/status", express.json(), handle(async (req) => {
  const w = who(req), id = Number(req.params.id), to = String(req.body?.status || ""), note = String(req.body?.note ?? "").trim().slice(0, 500);
  const r = db.prepare("SELECT status, invoice_no AS no FROM invoice_drafts WHERE id = ? AND removed_at IS NULL").get(id) as { status: string; no: string | null } | undefined;
  if (!r) throw new HttpError(404, "Invoice not found");
  if (!(STATUS as readonly string[]).includes(to)) throw new HttpError(400, "Pick a status");
  const from = r.status || "draft";
  if (from === to) return { ok: true, status: to };
  if ((to === "sent" || to === "paid") && !String(r.no || "").trim()) throw new HttpError(400, "Give it an invoice number first (top of the invoice), then save.");
  if (to === "paid" && from === "draft") throw new HttpError(400, "Approve it first.");
  db.prepare("UPDATE invoice_drafts SET status = ?, status_by = ?, status_at = datetime('now'), review_note = ? WHERE id = ?").run(to, w.name, note || null, id);
  invEvent(id, w.name, to === "draft" ? (from === "approved" ? "Sent back to review" : "Reopened") : STATUS_WORD[to], note);
  let billed = { revenue: false, filed: false };
  if (to === "sent" || to === "paid" || from === "sent" || from === "paid") {
    try { billed = await syncBilled(id, w.name); }
    catch (e) { console.error(`Invoice #${id}: couldn't update Job Costing / the job's files`, e); throw new HttpError(500, "The status changed, but the invoice couldn't be put in Job Costing and the job's files. Try marking it again."); }
    if (to === "sent" && from !== "paid") invEvent(id, w.name, `Counted as revenue on Job Costing${billed.filed ? " and filed in the job's Files" : ""}`);
    if (to === "draft") invEvent(id, w.name, "Taken out of Job Costing and the job's Files until it is sent again");
  }
  return { ok: true, status: to, ...billed };
}));
/** the review screen's live preview: the invoice as it is on screen (saved or not), the same PDF as the download */
invoicesRouter.post("/preview", express.json({ limit: "4mb" }), async (req, res) => {
  try {
    const w = who(req), d = clean(req.body?.draft ?? {}), sec: Record<string, number> = {};
    const { pdf, skipped } = await invoiceFile(d, w.name, req.body?.att !== false, sec);
    res.setHeader("Content-Type", "application/pdf"); res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Sections", JSON.stringify(sec));
    if (skipped.length) res.setHeader("X-Skipped", encodeURIComponent(skipped.join(", ").slice(0, 500)));
    res.send(pdf);
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "The preview could not be made" });
  }
});
/* ---- billing by week (what the Billing page did, now on Invoices): every job with time in the week and how it was billed: an invoice
   built here (with its review status), one the Document Inbox read, or ticked as billed outside the dashboard (billing_marks) ---- */
invoicesRouter.get("/billing", handle((req) => {
  who(req);
  const week = String(req.query.week ?? ""); if (!/^\d{4}-\d{2}-\d{2}$/.test(week)) throw new HttpError(400, "Pick a week");
  const end = (() => { const x = new Date(week + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + 6); return x.toISOString().slice(0, 10); })();
  const rows = db.prepare(`SELECT j.job_number AS job, j.description AS descr, s.name AS comp, ROUND(SUM(te.hours), 2) AS hours, COUNT(DISTINCT te.user_id) AS people, MAX(te.date) AS last
    FROM time_entries te JOIN jobs j ON j.id = te.job_id LEFT JOIN subsidiaries s ON s.id = j.subsidiary_id
    WHERE te.date BETWEEN ? AND ? AND j.job_number NOT LIKE '%-00000' GROUP BY j.id ORDER BY j.job_number`).all(week, end) as { job: string; descr: string; comp: string; hours: number; people: number; last: string }[];
  const drafts = db.prepare("SELECT id, job_number AS job, kind, period_from AS f, period_to AS t, invoice_no AS no, total, status FROM invoice_drafts WHERE removed_at IS NULL AND period_from <= ? AND period_to >= ?").all(end, week) as { id: number; job: string; kind: string; f: string; t: string; no: string; total: number; status: string }[];
  const marks = new Map((db.prepare("SELECT job_number AS n, marked_by AS by FROM billing_marks WHERE week = ?").all(week) as { n: string; by: string }[]).map((m) => [m.n, m.by]));
  const inbox = new Map<string, string[]>();
  for (const r of db.prepare("SELECT job_number AS n, invoice_no AS no, amount FROM invoices WHERE removed_at IS NULL AND draft_id IS NULL AND weeks LIKE ?").all(`%"${week}"%`) as { n: string; no: string; amount: number }[])
    (inbox.get(r.n) ?? inbox.set(r.n, []).get(r.n)!).push(`#${r.no} ${money(r.amount)}`);
  const noRevenue = db.prepare("SELECT project_number AS job, description AS descr, costs AS cost, manager AS pm, inactive, company AS comp, COALESCE(last_update, '') AS last FROM job_costs WHERE costs > 0 AND revenue <= 0 AND NOT EXISTS(SELECT 1 FROM cost_exclusions x WHERE x.project_number = job_costs.project_number) AND NOT EXISTS(SELECT 1 FROM invoice_drafts i WHERE i.job_number = job_costs.project_number AND i.removed_at IS NULL) ORDER BY costs DESC").all();
  return {
    week, end, haveReport: !!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'job_costs_uploaded'").get(),
    jobs: rows.map((r) => ({ ...r, invoices: drafts.filter((d) => d.job === r.job), inbox: inbox.get(r.job) || [], outside: marks.get(r.job) || "" })),
    noRevenue,
  };
}));
invoicesRouter.post("/billing/mark", express.json(), handle((req) => {
  const w = who(req), week = String(req.body?.week ?? ""), jobs = req.body?.jobs;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(week) || !Array.isArray(jobs) || !jobs.length || jobs.length > 2000) throw new HttpError(400, "Pick the week and the jobs");
  const add = db.prepare("INSERT OR IGNORE INTO billing_marks (week, job_number, marked_by) VALUES (?, ?, ?)"), del = db.prepare("DELETE FROM billing_marks WHERE week = ? AND job_number = ?");
  for (const n of jobs.map((x: unknown) => String(x).slice(0, 40))) req.body?.billed === false ? del.run(week, n) : add.run(week, n, w.name);
  return { ok: true };
}));
invoicesRouter.post("/delete", express.json(), handle(async (req) => {
  const w = who(req), reason = req.body?.reason === "void" ? "void" : req.body?.reason === "test" ? "test" : "";
  if (!reason) throw new HttpError(400, "Pick the reason: Void or Test");
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter((x: number) => Number.isInteger(x) && x > 0).slice(0, 300);
  if (!ids.length) throw new HttpError(400, "Pick the invoices to delete");
  const st = db.prepare("UPDATE invoice_drafts SET removed_at = datetime('now'), removed_by = ?, removed_reason = ? WHERE id = ? AND removed_at IS NULL");
  let n = 0; for (const id of ids) { if (st.run(w.name, reason, id).changes) { n++; invEvent(id, w.name, `Deleted (${reason})`); await syncBilled(id, w.name).catch((e) => console.error(`Invoice #${id}`, e)); } }
  return { ok: true, deleted: n };
}));
invoicesRouter.get("/deleted", handle((req) => {
  who(req);
  return { list: db.prepare("SELECT id, job_number AS job, kind, period_from AS 'from', period_to AS 'to', invoice_no AS no, total, removed_at AS at, removed_by AS by, removed_reason AS reason FROM invoice_drafts WHERE removed_at IS NOT NULL AND COALESCE(removed_reason, '') IN ('void', 'test') ORDER BY removed_at DESC LIMIT 300").all() };
}));
invoicesRouter.post("/:id(\\d+)/restore", handle(async (req) => { const w = who(req), id = Number(req.params.id); db.prepare("UPDATE invoice_drafts SET removed_at = NULL, removed_by = NULL, removed_reason = NULL WHERE id = ?").run(id); invEvent(id, w.name, "Restored"); await syncBilled(id, w.name).catch((e) => console.error(`Invoice #${id}`, e)); return { ok: true }; }));
invoicesRouter.delete("/:id(\\d+)", handle(async (req) => { const w = who(req), id = Number(req.params.id); db.prepare("UPDATE invoice_drafts SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(w.name, id); await syncBilled(id, w.name).catch((e) => console.error(`Invoice #${id}`, e)); return { ok: true }; }));

/* ---- the PDF: Summary, Crew, Materials (when there are any), Details; then the attachments ---- */
const INK = "#17140e", MUTE = "#6b665a", RULE = "#9c978a", HEAD = "#d9d9d9";
const md = (s: string) => { if (!s) return ""; const [y, m, d] = s.slice(0, 10).split("-"); return `${+m}/${+d}/${y}`; };
const money = (v: number) => "$" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const hm = (t: string) => { const m = /^(\d{1,2}):(\d{2})/.exec(t || ""); if (!m) return t || ""; let h = +m[1]; const ap = h >= 12 ? "PM" : "AM"; h = h % 12 || 12; return `${h}:${m[2]} ${ap}`; };
function invoicePdf(d: ReturnType<typeof clean>, by: string, sec: Record<string, number> = {}) {
  const T = totals(d), H = d.header;
  const doc = new PDFDocument({ size: "LETTER", margin: 40, bufferPages: true, info: { Title: `Invoice ${d.invoiceNo || ""} ${d.job}`.trim(), Author: "Bobcat Contracting, LLC" } });
  const mark = (k: string) => { sec[k] = doc.bufferedPageRange().count; }; // the page each part starts on (the review's preview jumps there)
  mark("summary");
  const period = d.from === d.to ? md(d.from) : `${md(d.from)}-${md(d.to)}`;
  if (d.kind === "callout") calloutPage(doc, d, T, period);
  else if (d.kind === "unit") { unitPage(doc, d, T, period); if (attOn("unit", "Field ticket") && !ticketScan(d.ticket)) ticketPage(doc, d.ticket); }
  else {
  // ---- Summary
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(10).text("Bobcat Contracting, LLC", 40, 52).font("Helvetica").text("PO Box 663").text("Hillsboro TX 76645");
  if (LOGO) doc.image(LOGO, 200, 40, { height: 42 });
  const kv = (k: string, v: string, x: number, y: number, kw = 110) => { doc.font("Helvetica-Bold").fontSize(9.5).fillColor(INK).text(k, x, y, { width: kw, align: "right" }); doc.font("Helvetica").text(v || "", x + kw + 8, y, { width: 532 - (x + kw + 8) + 40 }); };
  kv("Date", md(d.invoiceDate), 380, 60, 70); kv("Invoice No.", d.invoiceNo, 380, 74, 70);
  let y = 120;
  doc.font("Helvetica-Bold").fontSize(9.5).text("Customer:", 40, y, { underline: true }); doc.font("Helvetica-Bold").text(H.customer || "", 40, y + 13, { width: 220 });
  const right: [string, string][] = [["Project:", [H.project, H.city].filter(Boolean).join(", ")], ["Atmos Project No:", H.taskRequest], ["Leak #:", H.leak], ["Client Contact:", H.contact], ["Project Name:", H.projectName], ["Cost Center:", H.costCenter], ["Bobcat Job Number:", d.job], ["Billing Period:", period]];
  right.forEach(([k, v], i) => kv(k, v, 300, y + i * 13, 120));
  y += right.length * 13 + 8; doc.moveTo(40, y).lineTo(572, y).lineWidth(1).strokeColor(INK).stroke();
  y += 16; doc.font("Helvetica-Bold").fontSize(12).text("Project:", 40, y, { width: 532, align: "center", underline: true }).text(H.project || "", { width: 532, align: "center", underline: true }).text(H.city || "", { width: 532, align: "center", underline: true });
  y = doc.y + 18; const bx = 150, bw = 312;
  doc.rect(bx, y, bw, 20).fill(HEAD); doc.fillColor(INK).font("Helvetica-Bold").fontSize(11).text("Summary of Charges", bx, y + 5, { width: bw, align: "center" });
  const rowH = 38, rows: [string, number, boolean?][] = [["Labor", T.labor], ["Per Diem", T.perDiem], ["Materials", T.materials], ["Subtotal", T.subtotal, true], ["Sales Tax", T.tax], ["Total Due", T.total, true]];
  let ry = y + 20;
  for (const [l, v, b] of rows) {
    doc.font("Helvetica-Bold").fontSize(11).fillColor(INK).text(l, bx + 8, ry + rowH - 16); doc.text("$", bx + 200, ry + rowH - 16); doc.text(v ? v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "-", bx + 210, ry + rowH - 16, { width: 92, align: "right" });
    doc.moveTo(bx + 195, ry + rowH - 2).lineTo(bx + bw - 6, ry + rowH - 2).lineWidth(b ? 1.2 : 0.6).strokeColor(INK).stroke();
    ry += rowH;
  }
  doc.rect(bx, y, bw, ry - y + 10).lineWidth(0.8).strokeColor(INK).stroke();
  if (T.pdDays) doc.font("Helvetica").fontSize(8.5).fillColor(MUTE).text(`Per diem: ${T.pdDays} night${T.pdDays === 1 ? "" : "s"} x ${money(d.perDiemRate)}`, bx, ry + 16, { width: bw, align: "center" });
  } // (a call out has no crew page: its labor is on its first page)
  // ---- Crew (landscape): labor & per diem, the people billed by the hour (a driller billed by the foot isn't listed)
  const billedCrew = d.crew.filter((c) => c.std || c.ot || c.pd), onLabor = new Set(billedCrew.map((c) => c.u || c.name));
  const W = 792 - 60, X = 30;
  if (billedCrew.length) {
  doc.addPage({ size: "LETTER", layout: "landscape", margin: 30 }); mark("labor");
  doc.font("Helvetica-Bold").fontSize(9).fillColor(INK).text(d.job, X, 26, { width: W, align: "right" });
  doc.fontSize(14).text("LABOR & PER DIEM", X, 40);
  const dn = d.days.length, nameW = 140, catW = 90, dayW = Math.max(30, Math.min(46, (W - nameW - catW - 7 * 52) / Math.max(1, dn)));
  const cols: { h: string; w: number; a?: "left" | "right" | "center" }[] = [{ h: "Name", w: nameW, a: "left" }, { h: "Category", w: catW, a: "left" }, ...d.days.map((x) => ({ h: `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(x + "T00:00:00Z").getUTCDay()]}\n${md(x).slice(0, -5)}`, w: dayW, a: "center" as const })),
    { h: "Total\nHours", w: 44, a: "right" }, { h: "Standard\nHours", w: 50, a: "right" }, { h: "OT\nHours", w: 40, a: "right" }, { h: "Standard\nRate", w: 56, a: "right" }, { h: "OT\nRate", w: 56, a: "right" }, { h: "Total Labor\nBilling", w: 74, a: "right" }, { h: "Per Diem\nDays", w: 48, a: "right" }];
  const tw = cols.reduce((t, c) => t + c.w, 0), sc = Math.min(1, W / tw); cols.forEach((c) => (c.w *= sc));
  let ty = 64;
  const rowOut = (vals: string[], bold = false, fill?: string, h = 15) => {
    if (fill) doc.rect(X, ty, cols.reduce((t, c) => t + c.w, 0), h).fill(fill);
    let x = X; doc.fillColor(INK).font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(7.8);
    vals.forEach((v, i) => { doc.text(v, x + 3, ty + (h > 16 ? 3 : 4), { width: cols[i].w - 6, align: cols[i].a || "left", lineBreak: h > 16, ellipsis: true }); x += cols[i].w; });
    ty += h; doc.moveTo(X, ty).lineTo(X + cols.reduce((t, c) => t + c.w, 0), ty).lineWidth(0.4).strokeColor(RULE).stroke();
  };
  rowOut(cols.map((c) => c.h), true, HEAD, 24);
  rowOut(["Poly Man Hour Rate", "", ...d.days.map(() => ""), "", "", "", "", "", "", ""], false);
  const fh = (v: number) => (v ? String(round2(v)) : "");
  for (const [label, list] of [[`Crew  ${period}`, billedCrew.filter((c) => !c.extra)], [`Extras`, billedCrew.filter((c) => c.extra)]] as const) {
    if (!list.length) continue;
    rowOut([label, "", ...d.days.map((x, i) => (list.some((c) => c.hrs[i] > 0) ? "X" : "")), "", "", "", "", "", "", ""], true, "#f1f1f1");
    for (const c of list) rowOut([c.name, c.cat, ...c.hrs.map(fh), fh(c.total), fh(c.std), fh(c.ot), money(c.rs), money(c.ro), money(round2(c.std * c.rs + c.ot * c.ro)), c.pd ? String(c.pd) : ""]);
  }
  rowOut(["", "", ...d.days.map(() => ""), "", "", "", "", "Total Labor", money(T.labor), T.pdDays ? String(T.pdDays) : ""], true);
  ty += 10; doc.font("Helvetica-Bold").fontSize(9).text(`Per Diem Days: ${T.pdDays}   x   Rate: ${money(d.perDiemRate)}   =   Total Per Diem: ${money(T.perDiem)}`, X, ty, { width: W, align: "right" });
  }
  // ---- Materials / Drilling / Equipment (only when there are any)
  if (d.materials.length || d.drilling.length || d.equipment.length) {
    doc.addPage({ size: "LETTER", layout: "landscape", margin: 30 }); mark("materials");
    doc.font("Helvetica-Bold").fontSize(9).fillColor(INK).text(d.job, X, 26, { width: W, align: "right" });
    let my = 44;
    const table = (title: string, heads: string[], widths: number[], rowsIn: string[][], total: number) => {
      doc.font("Helvetica-Bold").fontSize(13).fillColor(INK).text(title, X, my); my += 20;
      const tot = widths.reduce((a, b) => a + b, 0), out = (vals: string[], bold: boolean, fill?: string) => { if (fill) doc.rect(X, my, tot, 15).fill(fill); let x = X; doc.fillColor(INK).font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(8.5); vals.forEach((v, i) => { doc.text(v, x + 4, my + 4, { width: widths[i] - 8, align: i >= vals.length - 3 && i > 1 ? "right" : "left", lineBreak: false, ellipsis: true }); x += widths[i]; }); my += 15; doc.moveTo(X, my).lineTo(X + tot, my).lineWidth(0.4).strokeColor(RULE).stroke(); };
      out(heads, true, HEAD); for (const r of rowsIn) out(r, false); out([...heads.map(() => "").slice(0, -1), money(total)], true); my += 14;
    };
    const mk = d.markup / 100;
    if (d.materials.length) table("MATERIALS", ["Vendor", "Date", "Invoice #", "Description", "Amount", `Markup (${d.markup}%)`, "Total Charge"], [130, 70, 90, 200, 80, 80, 82], d.materials.map((m) => [m.vendor, md(m.date), m.inv, m.desc, money(m.amount), money(round2(m.amount * mk)), money(round2(m.amount * (1 + mk)))]), T.mat);
    if (d.drilling.length) table("DRILLING", ["Description", "Date", "Footage", "Rate", "Total Charge"], [330, 90, 90, 100, 122], d.drilling.map((m) => [m.desc, md(m.date), String(m.ft), money(m.rate), money(round2(m.ft * m.rate))]), T.drill);
    if (d.equipment.length) table("EQUIPMENT", ["Description", "Date", "Hours", "Rate", "Total Charge"], [330, 90, 90, 100, 122], d.equipment.map((m) => [m.desc, md(m.date), String(m.hrs), money(m.rate), money(round2(m.hrs * m.rate))]), T.equip);
  }
  // ---- Details: the billed people's entries, with the day's notes
  const detail = d.kind === "callout" ? d.details : d.details.filter((e) => onLabor.has(e.u || e.name) || onLabor.has(e.name));
  if (detail.length) {
  doc.addPage({ size: "LETTER", layout: "portrait", margin: 36 }); mark("details");
  const dc: [string, number][] = [["Job #", 78], ["Date", 58], ["EMP#", 40], ["Employee", 140], ["Title", 56], ["Start", 56], ["End", 56], ["Hours", 40]];
  let dy = 36; const dW = dc.reduce((t, c) => t + c[1], 0);
  const dRow = (vals: string[], bold = false, fill?: string) => { if (dy > 740) { doc.addPage({ size: "LETTER", layout: "portrait", margin: 36 }); dy = 36; } if (fill) doc.rect(36, dy, dW, 14).fill(fill); let x = 36; doc.fillColor(INK).font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(8); vals.forEach((v, i) => { doc.text(v, x + 3, dy + 3.5, { width: dc[i][1] - 6, lineBreak: false, ellipsis: true, align: i === 7 ? "right" : "left" }); x += dc[i][1]; }); dy += 14; };
  dRow(dc.map((c) => c[0]), true, HEAD);
  for (const day of d.days) {
    const es = detail.filter((e) => e.date === day); const ns = d.notes[day] || [];
    if (!es.length && !ns.length) continue;
    for (const e of es) dRow([d.job, md(e.date), e.ext, e.name, e.title, hm(e.s), hm(e.f), String(e.h)]);
    for (const t of ns) { const h = doc.font("Helvetica-Oblique").fontSize(8).heightOfString(t, { width: dW - 120 }); if (dy + h > 750) { doc.addPage({ size: "LETTER", layout: "portrait", margin: 36 }); dy = 36; } doc.fillColor(MUTE).text(t, 36 + 118, dy + 2, { width: dW - 120 }); dy += h + 6; }
    dy += 6;
  }
  }
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) { doc.switchToPage(range.start + i); const pw = doc.page.width, ph = doc.page.height; doc.page.margins.bottom = 0; doc.fillColor(MUTE).font("Helvetica").fontSize(7).text(`Bobcat Contracting, LLC · Invoice ${d.invoiceNo || "(no number yet)"} · ${d.job} · page ${i + 1} of ${range.count}`, 30, ph - 22, { width: pw - 60, align: "center", lineBreak: false }); }
  void by; return doc;
}
/** a call out's first page, laid out like the office's CALL OUT workbook: the header, each crew / welder / dump truck with its days
    (premium and OT hours at their rates), additional labor, materials and the invoice total */
function calloutPage(doc: InstanceType<typeof PDFDocument>, d: ReturnType<typeof clean>, T: ReturnType<typeof totals>, period: string) {
  const H = d.header, L = 40, Wd = 532;
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(10).text("Bobcat Contracting, LLC", L, 52).font("Helvetica").text("PO Box 663").text("Hillsboro TX 76645");
  if (LOGO) doc.image(LOGO, 200, 40, { height: 42 });
  const kv = (k: string, v: string, x: number, y: number, kw: number, vw: number) => { doc.font("Helvetica-Bold").fontSize(9.5).fillColor(INK).text(k, x, y, { width: kw, align: "right" }); doc.font("Helvetica").text(v || "", x + kw + 8, y, { width: vw }); };
  kv("Date", md(d.invoiceDate), 380, 56, 70, 110); kv("Invoice No.", d.invoiceNo, 380, 70, 70, 110);
  doc.font("Helvetica-Bold").fontSize(16).text("CALL OUT", 380, 92, { width: 192, align: "right" });
  let y = 128;
  doc.font("Helvetica").fontSize(9.5).text(H.customer || "", L, y, { width: 230 }); doc.font("Helvetica-Bold").text(d.job, L, doc.y + 2);
  const right: [string, string][] = [["Project Name:", [H.project, H.city].filter(Boolean).join(" - ")], ["Leak #:", H.leak], ["Client Contact:", H.contact], ["Atmos Project No:", H.taskRequest], ["Billing Period:", period]];
  const left = doc.y; let ky = y; for (const [k, v] of right) { kv(k, v, 270, ky, 112, 182); ky = Math.max(ky + 13, doc.y + 2); } // a long value pushes the next line down
  y = Math.max(left, ky) + 10; doc.moveTo(L, y).lineTo(L + Wd, y).lineWidth(1).strokeColor(INK).stroke(); y += 12;
  const cols: [string, number, "left" | "right"][] = [["Date", 112, "left"], ["Prem. Hours", 80, "right"], ["OT Hours", 80, "right"], ["Premium Rate", 88, "right"], ["OT Rate", 88, "right"], ["Amount", 84, "right"]];
  const room = (h: number) => { if (y + h > 742) { doc.addPage({ size: "LETTER", layout: "portrait", margin: 40 }); y = 50; } };
  const row = (vals: string[], bold = false, fill?: string) => { room(15); if (fill) doc.rect(L, y, Wd, 15).fill(fill); let x = L; doc.fillColor(INK).font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(8.8); vals.forEach((v, i) => { doc.text(v, x + 4, y + 4, { width: cols[i][1] - 8, align: cols[i][2], lineBreak: false }); x += cols[i][1]; }); y += 15; };
  const num = (v: number) => (v ? String(round2(v)) : "0");
  for (const s of d.sections) {
    room(48); doc.font("Helvetica-Bold").fontSize(10.5).fillColor(INK).text(`${s.title}:`, L, y); y += 15;
    row(cols.map((c) => c[0]), true, HEAD);
    for (const r of s.rows) row([md(r.date), num(r.prem), num(r.ot), money(r.pr), money(r.or), money(r.prem * r.pr + r.ot * r.or)]);
    if (!s.noExtra && (s.extra || s.type === "crew")) { /* taken off in the editor: not on the PDF */ room(15); doc.font("Helvetica-Bold").fontSize(8.8).text("Additional Labor:", L + 4, y + 4); doc.font("Helvetica").text(`${num(s.extra)} hrs  (${money(s.extraRate)} / hr)`, L + 116, y + 4, { width: 240 }); doc.text(money(s.extra * s.extraRate), L + Wd - 84 + 4, y + 4, { width: 76, align: "right" }); y += 15; }
    y += 10;
  }
  room(70); doc.moveTo(L, y).lineTo(L + Wd, y).lineWidth(0.6).strokeColor(RULE).stroke(); y += 8;
  const line = (l: string, v: number, bold = false) => { doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(bold ? 11.5 : 10).fillColor(INK).text(l, L + 4, y); doc.text(money(v), L + Wd - 160, y, { width: 156, align: "right" }); y += bold ? 18 : 15; };
  line("Labor", T.labor); line("Materials", T.materials); if (T.tax) line("Sales Tax", T.tax);
  doc.moveTo(L + Wd - 160, y).lineTo(L + Wd, y).lineWidth(1.2).strokeColor(INK).stroke(); y += 6; line("Total Invoice", T.total, true);
}
/** a unit invoice's first page, like the office's unit invoice: Replacement Type and Adder Type tables, materials and the total */
function unitPage(doc: InstanceType<typeof PDFDocument>, d: ReturnType<typeof clean>, T: ReturnType<typeof totals>, period: string) {
  const H = d.header, L = 40, Wd = 532;
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(10).text("Bobcat Contracting, LLC", L, 52).font("Helvetica").text("PO Box 663").text("Hillsboro TX 76645");
  if (LOGO) doc.image(LOGO, 200, 40, { height: 42 });
  const kv = (k: string, v: string, x: number, y: number, kw: number, vw: number) => { doc.font("Helvetica-Bold").fontSize(9.5).fillColor(INK).text(k, x, y, { width: kw, align: "right" }); doc.font("Helvetica").text(v || "", x + kw + 8, y, { width: vw }); };
  kv("Date", md(d.invoiceDate), 380, 56, 70, 110); kv("Invoice No.", d.invoiceNo, 380, 70, 70, 110);
  let y = 112;
  doc.font("Helvetica-Bold").fontSize(9.5).text("Customer:", L, y, { underline: true }); doc.font("Helvetica").text(H.customer || "", L, y + 13, { width: 220 });
  const right: [string, string][] = [["Atmos Project No:", H.taskRequest], ["Leak #:", H.leak], ["Client Contact:", H.contact], ["Bobcat Job Number:", d.job], ["Billing Period:", period]];
  const left = doc.y; let ky = y; for (const [k, v] of right) { kv(k, v, 270, ky, 112, 182); ky = Math.max(ky + 13, doc.y + 2); }
  y = Math.max(left, ky) + 8; doc.moveTo(L, y).lineTo(L + Wd, y).lineWidth(1).strokeColor(INK).stroke();
  y += 14; doc.font("Helvetica-Bold").fontSize(12).text("Project:", L, y, { width: Wd, align: "center", underline: true }).text(H.project || "", { width: Wd, align: "center", underline: true }).text(H.city || "", { width: Wd, align: "center", underline: true });
  y = doc.y + 16;
  const cols: [number, "left" | "center" | "right"][] = [[200, "center"], [70, "center"], [150, "right"], [112, "right"]], tw = 532;
  const table = (head: string, lines: UnitLine[]) => {
    doc.rect(L, y, tw, 16).fill(HEAD); let x = L; doc.fillColor(INK).font("Helvetica-Bold").fontSize(8.8);
    [head, "Quantity", "Unit Cost", "Total"].forEach((h, i) => { doc.text(h, x + 4, y + 4, { width: cols[i][0] - 8, align: "center" }); x += cols[i][0]; }); y += 16;
    for (const l of lines) {
      x = L; const per = /per foot/i.test(l.desc), unit = l.crew ? (l.note || "See Crew Page") : per ? `${money(l.rate)} per foot` : money(l.rate);
      const vals = [l.desc.replace(/\s*\(per foot\)/i, ""), l.qty ? String(l.qty) : "", unit, l.crew ? "" : l.qty ? money(round2(l.qty * l.rate)) : "-"];
      doc.font("Helvetica-Bold").fontSize(8.8); vals.forEach((v, i) => { doc.font(i === 0 ? "Helvetica-Bold" : "Helvetica").text(v, x + 4, y + 3.5, { width: cols[i][0] - 8, align: cols[i][1], lineBreak: false }); x += cols[i][0]; });
      y += 14; doc.moveTo(L, y).lineTo(L + tw, y).lineWidth(0.3).strokeColor(RULE).stroke();
    }
    doc.rect(L, y - 14 * lines.length - 16, tw, 14 * lines.length + 16).lineWidth(0.8).strokeColor(INK).stroke(); y += 18;
  };
  table("Replacement Type", d.units.filter((l) => l.grp === "rep")); table("Adder Type", d.units.filter((l) => l.grp === "add"));
  const line = (l: string, v: number, bold = false) => { doc.font("Helvetica-Bold").fontSize(bold ? 11 : 10).fillColor(INK).text(l, L + 250, y, { width: 150, align: "right" }); doc.text(money(v), L + 410, y, { width: 112, align: "right" }); y += bold ? 18 : 16; };
  line("Materials:", T.materials); if (T.tax) line("Sales Tax:", T.tax); doc.moveTo(L + 410, y).lineTo(L + 522, y).lineWidth(1.2).strokeColor(INK).stroke(); y += 5; line("Invoice Total:", T.total, true);
}
/* the field ticket's answers, for the page behind a unit invoice (the labels of the Time Entry field ticket) */
const TK_LABELS: [string, string][] = [["workType", "Type of work"], ["foreman", "Foreman"], ["supervisor", "Supervisor"], ["address", "Address"], ["leakNo", "Leak #"], ["projectNo", "Project #"],
  ["calledOff", "Crew called off the leak to go to Grade 1"], ["calledOffTime", "Time crew was called off"], ["turnedG1", "Leak turned into Grade 1"], ["turnedG1Time", "Time leak turned into Grade 1"],
  ["leakLocated", "Leak located"], ["locateTime", "Time to locate (hours)"], ["locateMH", "Locate man-hours"], ["leakType", "Type of leak"], ["pipeType", "Pipe type"],
  ["shortSide", "Short side"], ["longSide", "Long side"], ["insert", "Insert"], ["retirement", "Retirement"],
  ["sectionOut", "Section out main or other means of repair"], ["haulOff", "Excessive haul off"], ["restoration", "Excessive restoration"], ["restorationMH", "Restoration time (MH)"], ["paving", "Downtown area with extensive paving"],
  ["traffic", "Increased traffic control"], ["vac", "Vac truck used"], ["rock", "Rock found in bellhole"], ["plates", "Street plates used"], ["platesQty", "Street plates quantity"], ["bellholes", "Number of bellholes"], ["repairDone", "Leak repair completed"],
  ["dt1s", "Downtime 1 start"], ["dt1e", "Downtime 1 end"], ["dt2s", "Downtime 2 start"], ["dt2e", "Downtime 2 end"], ["dt3s", "Downtime 3 start"], ["dt3e", "Downtime 3 end"],
  ["noBlow", "NoBlowKit"], ["stop24", "2\"-4\" short stop"], ["stop6", "6\"+ short stop"], ["welder", "Welder used"], ["welderWho", "Welder was"], ["welderMH", "Welder time (MH)"], ["welderCount", "How many welders"],
  ["bore", "Bore used"], ["boreSoil", "Soil type"], ["boreSize", "Bore size (inches)"], ["boreFt", "Bore footage (ft)"], ["boreUnder50", "Bore footage less than 50 ft"],
  ["locatedAt", "Time leak located"], ["serviceType", "Type of service"], ["restorationTime", "Restoration time"], ["welderStart", "Welder start"], ["welderEnd", "Welder finish"], ["manHour", "Man hour (superintendent)"], ["notes", "Notes"], ["third", "3rd party support used"], ["thirdWho", "3rd party: who"], ["thirdTypes", "3rd party: support types"], ["unitRates", "Unit rates (superintendent)"], ["superMH", "Man-hours (superintendent)"], ["fccName", "FCC name"]];
const TK_WORDS: Record<string, string> = { yes: "Yes", no: "No", regular: "Regular leak", grade1: "Grade 1", other: "Laying sod / cleanup / other work", main: "Main", service: "Service", steel: "Steel", poly: "Poly", dirt: "Dirt", rock: "Rock", bobcat: "Bobcat welder", subbed: "Subbed out welder" };
/** a ticket's paper scan in the job's files (a paper field ticket loaded on the Invoices page) */
function ticketScan(id: number) {
  const r = db.prepare("SELECT f.id, f.job_id, f.name, f.stored FROM tickets t JOIN job_files f ON f.id = t.file_id WHERE t.id = ? AND f.removed_at IS NULL").get(id) as { id: number; job_id: number; name: string; stored: string } | undefined;
  return r ? { id: r.id, name: r.name, p: path.join(dataDir, "job-files", String(r.job_id), r.stored) } : null;
}
function ticketPage(doc: InstanceType<typeof PDFDocument>, id: number) {
  const t = db.prepare("SELECT t.id, t.date, t.start_min, t.end_min, t.crew, t.data, j.job_number AS job FROM tickets t LEFT JOIN jobs j ON j.id = t.job_id WHERE t.id = ?").get(id) as unknown as (TicketRow & { job: string }) | undefined;
  if (!t) return; const v = tVals(t), L = 40;
  doc.addPage({ size: "LETTER", layout: "portrait", margin: 40 });
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(15).text("FIELD TICKET", L, 44); if (LOGO) doc.image(LOGO, 430, 36, { height: 34 });
  const tm = (m: number | null) => (m == null ? "" : `${(Math.floor(m / 60) % 12) || 12}:${String(m % 60).padStart(2, "0")} ${Math.floor(m / 60) % 24 < 12 ? "AM" : "PM"}`);
  let crew: string[] = []; try { crew = JSON.parse(t.crew || "[]"); } catch { /* none */ }
  doc.font("Helvetica").fontSize(9.5).text(`Date: ${md(t.date)}     Job: ${t.job || ""}     Crew time: ${tm(t.start_min)} – ${tm(t.end_min)}`, L, 70).text(`Crew: ${crew.join(", ")}`, L, doc.y + 2, { width: 532 });
  let y = doc.y + 10;
  for (const [k, l] of TK_LABELS) {
    const raw = v[k]; if (raw == null || raw === "") continue; const val = TK_WORDS[String(raw)] || String(raw);
    if (y > 740) { doc.addPage({ size: "LETTER", layout: "portrait", margin: 40 }); y = 50; }
    doc.font("Helvetica-Bold").fontSize(9).fillColor(INK).text(l, L, y, { width: 250 }); doc.font("Helvetica").text(val, L + 260, y, { width: 272 }); y = Math.max(doc.y, y + 12) + 3;
  }
}
const toBuffer = (doc: InstanceType<typeof PDFDocument>) => new Promise<Buffer>((ok, bad) => { const parts: Buffer[] = []; doc.on("data", (c: Buffer) => parts.push(c)); doc.on("end", () => ok(Buffer.concat(parts))); doc.on("error", bad); doc.end(); });
async function invoiceFile(d: ReturnType<typeof clean>, by: string, withAtt = true, sec: Record<string, number> = {}) {
    const out = await PdfLib.load(await toBuffer(invoicePdf(d, by, sec))), skipped: string[] = [];
    sec.pages = out.getPageCount(); sec.att = sec.pages + 1;
    if (!withAtt) return { pdf: Buffer.from(await out.save()), skipped };
    // the attachments: files kept for every invoice first (the task request), then the job's files picked
    const job = db.prepare("SELECT id FROM jobs WHERE job_number = ? COLLATE NOCASE").get(d.job) as { id: number } | undefined;
    const paths: { name: string; p: string }[] = [];
    const scan = d.kind === "unit" && attOn("unit", "Field ticket") ? ticketScan(d.ticket) : null; if (scan) paths.push(scan); // once only, even when it is also ticked below // the paper field ticket right behind the unit invoice
    for (const id of d.attach.standing) { const f = db.prepare("SELECT name, stored FROM invoice_files WHERE id = ? AND removed_at IS NULL").get(id) as { name: string; stored: string } | undefined; if (f) paths.push({ name: f.name, p: path.join(standingDir, f.stored) }); }
    if (job) for (const id of d.attach.files) { if (scan && id === scan.id) continue; const f = db.prepare("SELECT name, stored FROM job_files WHERE id = ? AND job_id = ? AND removed_at IS NULL").get(id, job.id) as { name: string; stored: string } | undefined; if (f) paths.push({ name: f.name, p: path.join(dataDir, "job-files", String(job.id), f.stored) }); }
    for (const f of paths) {
      try {
        if (!fs.existsSync(f.p)) { skipped.push(f.name); continue; }
        const buf = fs.readFileSync(f.p);
        if (/\.pdf$/i.test(f.name)) { const src = await PdfLib.load(buf, { ignoreEncryption: true }); (await out.copyPages(src, src.getPageIndices())).forEach((pg) => out.addPage(pg)); }
        else if (/\.(jpe?g|png)$/i.test(f.name)) { const img = /\.png$/i.test(f.name) ? await out.embedPng(buf) : await out.embedJpg(buf); const pg = out.addPage([612, 792]); const s = Math.min(552 / img.width, 732 / img.height, 1); pg.drawImage(img, { x: (612 - img.width * s) / 2, y: (792 - img.height * s) / 2, width: img.width * s, height: img.height * s }); }
        else skipped.push(f.name);
      } catch (e) { console.error("Invoice attachment", f.name, e); skipped.push(f.name); }
    }
    sec.total = out.getPageCount(); if (sec.total < sec.att) delete sec.att;
    return { pdf: Buffer.from(await out.save()), skipped };
}
invoicesRouter.get("/:id(\\d+)/pdf", async (req, res) => {
  try {
    const w = who(req), r = db.prepare("SELECT * FROM invoice_drafts WHERE id = ? AND removed_at IS NULL").get(Number(req.params.id)) as { data: string; job_number: string } | undefined;
    if (!r) throw new HttpError(404, "Invoice not found");
    const d = clean(JSON.parse(r.data)), { pdf, skipped } = await invoiceFile(d, w.name);
    const name = `Invoice ${d.invoiceNo || "draft"} ${d.job} ${d.from}`.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim() + ".pdf";
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    if (skipped.length) res.setHeader("X-Skipped", encodeURIComponent(skipped.join(", ").slice(0, 500)));
    res.send(pdf);
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
});
