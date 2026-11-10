import express, { Router, Request } from "express";
import * as XLSX from "xlsx";
import { whoIs, can, unlimited, deniedMessage, PAGE_LABEL, Level, Who } from "../access";
import { db, POLY_AREAS, jobArea } from "../db";

/* Admin-only job costing, fed by the NetSuite "Job Profit" report (Excel or CSV). */
export const jobCostsRouter = Router();

class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }
function needAdmin(req: Request, page: string, level: Level = "view") {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, page, level)) throw new HttpError(403, deniedMessage(page, level));
  if (!unlimited(w)) throw new HttpError(403, `${PAGE_LABEL[page]} needs a login that sees every company`);
  return w;
}
/* Job costing company by company (the owner, 2026-11-10: "i also want job costing to be on a company by company basis. Like jeremy christian
   needs to see job costing but only for poly distribution"): a login with the Job Costing page that doesn't see every company sees (and leaves
   out) only the jobs of the company it is in (its limit company, or the one picked of its companies). Uploading the NetSuite report stays
   every-company only: the one file holds every company. co: null = every company. */
function costScope(req: Request, level: Level = "view"): { w: Who; co: string | null } {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "costing", level)) throw new HttpError(403, deniedMessage("costing", level));
  if (unlimited(w)) return { w, co: null };
  const co = w.company == null ? undefined : (db.prepare("SELECT name FROM subsidiaries WHERE id = ?").get(w.company) as { name: string } | undefined)?.name;
  if (!co) throw new HttpError(403, "Job Costing needs a company: open it inside your company");
  return { w, co };
}
const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};

const num = (v: unknown) => {
  if (typeof v === "number") return v;
  if (typeof v === "string") { const n = Number(v.replace(/[$,\s]/g, "")); return Number.isFinite(n) ? n : NaN; }
  return NaN;
};
const text = (v: unknown) => (v == null ? "" : String(v).trim());
const noneToBlank = (v: unknown) => text(v).replace(/^- None -$/, "");
const isoDate = (v: unknown) => {
  if (v instanceof Date && !isNaN(+v)) return v.toISOString().slice(0, 10);
  if (typeof v === "number" && v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 86400 * 1000)).toISOString().slice(0, 10);
  const m = String(v ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return m[0];
  const d = new Date(String(v ?? "")); return isNaN(+d) ? "" : d.toISOString().slice(0, 10);
};
const PREFIX_COMPANY: Record<string, string> = { "03": "Electrical & Instrumentation", "04": "Crane", "05": "US HydroX" };

interface Rec { n: string; desc: string; last: string; rev: number; cost: number; profit: number; pm: string; wo: string; dept: string; inactive: number; state: string; cls: string }

jobCostsRouter.post("/upload", express.raw({ type: () => true, limit: "30mb" }), handle((req) => {
  needAdmin(req, "costing", "edit");
  const buf = req.body as Buffer;
  if (!Buffer.isBuffer(buf) || !buf.length) throw new HttpError(400, "No file received");
  let rows: Record<string, unknown>[];
  try {
    const wb = XLSX.read(buf, { type: "buffer", cellDates: true });
    rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]], { defval: null, raw: true });
  } catch { throw new HttpError(400, "That file could not be read. Upload the NetSuite report as .xlsx or .csv."); }
  if (!rows.length) throw new HttpError(400, "The file has no rows");
  const col = (r: Record<string, unknown>, name: string) => { const k = Object.keys(r).find((x) => x.trim().toLowerCase() === name); return k ? r[k] : undefined; };
  if (col(rows[0], "project number") === undefined || col(rows[0], "jtd revenue") === undefined || col(rows[0], "jtd costs") === undefined)
    throw new HttpError(400, "This doesn't look like the Job Profit report. It needs the columns Project Number, JTD Revenue and JTD Costs.");

  // company for each project: the app's own assignment when the job exists there, else by number prefix / department
  const known = new Map<string, string>();
  const jobs = db.prepare("SELECT j.job_number AS n, s.name AS c FROM jobs j LEFT JOIN subsidiaries s ON s.id = j.subsidiary_id").all() as unknown as { n: string; c: string | null }[];
  for (const j of jobs) if (j.c) known.set(j.n, j.c);

  const byNum = new Map<string, Rec>(); let skipped = 0, merged = 0;
  for (const r of rows) {
    const n = text(col(r, "project number"));
    const rev = num(col(r, "jtd revenue")), cost = num(col(r, "jtd costs"));
    if (!n || /total/i.test(n) || !Number.isFinite(rev) || !Number.isFinite(cost)) { skipped++; continue; }
    const rec: Rec = {
      n, desc: text(col(r, "project description")), last: isoDate(col(r, "last cost update")), rev, cost, profit: rev - cost,
      pm: noneToBlank(col(r, "project manager")), wo: noneToBlank(col(r, "w/o #")), dept: text(col(r, "department")),
      inactive: /^y/i.test(text(col(r, "inactive"))) ? 1 : 0, state: noneToBlank(col(r, "state")), cls: noneToBlank(col(r, "class")),
    };
    const prev = byNum.get(n);
    if (prev) { prev.rev += rev; prev.cost += cost; prev.profit += rev - cost; if (rec.last > prev.last) prev.last = rec.last; prev.inactive = prev.inactive && rec.inactive ? 1 : 0; merged++; }
    else byNum.set(n, rec);
  }
  if (!byNum.size) throw new HttpError(400, "No project rows were found in the file");

  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("DELETE FROM job_costs");
    const ins = db.prepare(
      "INSERT INTO job_costs (project_number, description, last_update, revenue, costs, profit, manager, work_order, department, inactive, state, class, company) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    );
    let matched = 0, revenue = 0, costs = 0;
    for (const r of byNum.values()) {
      const pfx = r.n.split("-")[0];
      const comp = known.get(r.n) ?? PREFIX_COMPANY[pfx] ?? (pfx === "01" ? (POLY_AREAS.has(jobArea(r.n)) ? "Poly Distribution" : "Pipeline") : "");
      if (known.has(r.n)) matched++;
      revenue += r.rev; costs += r.cost;
      ins.run(r.n, r.desc, r.last || null, Math.round(r.rev * 100) / 100, Math.round(r.cost * 100) / 100, Math.round(r.profit * 100) / 100, r.pm, r.wo, r.dept, r.inactive, r.state, r.cls, comp);
    }
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('job_costs_uploaded', ?)").run(
      JSON.stringify({ at: new Date().toISOString(), file: String(req.headers["x-file-name"] || ""), by: req.user!.name, count: byNum.size })
    );
    db.exec("COMMIT");
    return { projects: byNum.size, matchedToAppJobs: matched, skippedRows: skipped, mergedDuplicates: merged, revenue, costs, profit: revenue - costs };
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}));

/** Invoices recorded from the document inbox since the last NetSuite report was loaded, by job: revenue the report doesn't have yet.
 *  Once a newer report is loaded it has them, so they stop being added. */
function pendingInvoices() {
  const meta = db.prepare("SELECT value FROM meta WHERE key = 'job_costs_uploaded'").get() as { value: string } | undefined;
  const at = meta ? String(JSON.parse(meta.value).at || "").replace("T", " ").slice(0, 19) : "";
  const out = new Map<string, { amount: number; list: { no: string; date: string; amount: number }[] }>();
  for (const r of db.prepare("SELECT job_number AS n, invoice_no AS no, invoice_date AS d, amount FROM invoices WHERE removed_at IS NULL AND created_at > ? ORDER BY invoice_date").all(at) as unknown as { n: string; no: string; d: string; amount: number }[]) {
    const x = out.get(r.n) ?? out.set(r.n, { amount: 0, list: [] }).get(r.n)!; x.amount = Math.round((x.amount + r.amount) * 100) / 100; x.list.push({ no: r.no, date: r.d, amount: r.amount });
  }
  return out;
}

jobCostsRouter.get("/", handle((req) => {
  const { w, co } = costScope(req, "view");
  const company = co ?? (typeof req.query.company === "string" ? req.query.company : "");
  const rows = db.prepare(
    `SELECT c.project_number AS n, c.description AS d, c.last_update AS lu, c.revenue AS rev, c.costs AS cost, c.profit AS profit, c.manager AS pm, c.work_order AS wo,
            c.department AS dept, c.inactive AS inactive, c.state AS state, c.class AS cls, c.company AS comp,
            (SELECT ROUND(SUM(te.hours), 2) FROM time_entries te JOIN jobs j ON j.id = te.job_id WHERE j.job_number = c.project_number) AS hours,
            EXISTS(SELECT 1 FROM jobs j WHERE j.job_number = c.project_number) AS inapp,
            EXISTS(SELECT 1 FROM cost_exclusions x WHERE x.project_number = c.project_number) AS excl
     FROM job_costs c WHERE (@co = '' OR c.company = @co) ORDER BY c.project_number`
  ).all({ co: company }) as unknown as Record<string, unknown>[];
  const meta = db.prepare("SELECT value FROM meta WHERE key = 'job_costs_uploaded'").get() as { value: string } | undefined;
  // invoices since the report add to revenue and profit ([16] says how much); jobs the report doesn't have yet are added
  const P = pendingInvoices(), seen = new Set(rows.map((r) => String(r.n)));
  const out = rows.map((r) => { const p = P.get(String(r.n))?.amount ?? 0; return [r.n, r.d, r.lu || "", Number(r.rev) + p, r.cost, Number(r.profit) + p, r.pm, r.wo, r.dept, r.inactive, r.state, r.cls, r.comp, r.hours || 0, r.inapp, r.excl, p]; });
  for (const [n, x] of P) {
    if (seen.has(n)) continue;
    const j = db.prepare("SELECT j.description AS d, COALESCE(s.name, '') AS comp, (SELECT ROUND(SUM(hours), 2) FROM time_entries WHERE job_id = j.id) AS h FROM jobs j LEFT JOIN subsidiaries s ON s.id = j.subsidiary_id WHERE j.job_number = ?").get(n) as { d: string; comp: string; h: number | null } | undefined;
    if (company && j?.comp !== company) continue;
    out.push([n, j?.d || "", "", x.amount, 0, x.amount, "", "", "", 0, "", "", j?.comp || "", j?.h || 0, j ? 1 : 0, 0, x.amount]);
  }
  return { meta: meta ? JSON.parse(meta.value) : null, rows: out, company: co, upload: !co && can(w, "costing", "edit") };
}));

/** One job's line from the latest report, plus which weeks of its time have been marked billed (for the job page). */
jobCostsRouter.get("/job/:jobNumber", handle((req) => {
  const { co } = costScope(req, "view");
  const n = String(req.params.jobNumber);
  if (co) { // another company's job: not theirs to see
    const jc = (db.prepare("SELECT company AS c FROM job_costs WHERE project_number = ?").get(n) as { c: string | null } | undefined)?.c
      ?? (db.prepare("SELECT s.name AS c FROM jobs j LEFT JOIN subsidiaries s ON s.id = j.subsidiary_id WHERE j.job_number = ?").get(n) as { c: string | null } | undefined)?.c;
    if (jc !== co) throw new HttpError(403, `Job Costing: you see the jobs of ${co} only`);
  }
  const c = db.prepare(
    `SELECT project_number AS n, last_update AS lu, revenue AS rev, costs AS cost, profit, manager AS pm, work_order AS wo, department AS dept, inactive, state, class AS cls, company AS comp,
            EXISTS(SELECT 1 FROM cost_exclusions x WHERE x.project_number = job_costs.project_number) AS excl FROM job_costs WHERE project_number = ?`
  ).get(n) as Record<string, unknown> | undefined;
  const meta = db.prepare("SELECT value FROM meta WHERE key = 'job_costs_uploaded'").get() as { value: string } | undefined;
  const weeks = db.prepare(
    `SELECT date(te.date, '-' || ((CAST(strftime('%w', te.date) AS INTEGER) + 6) % 7) || ' days') AS wk, ROUND(SUM(te.hours), 2) AS hours
     FROM time_entries te JOIN jobs j ON j.id = te.job_id WHERE j.job_number = ? GROUP BY wk ORDER BY wk DESC`
  ).all(n) as unknown as { wk: string; hours: number }[];
  const billed = new Set((db.prepare("SELECT week FROM billing_marks WHERE job_number = ?").all(n) as unknown as { week: string }[]).map((b) => b.week));
  return {
    haveReport: !!meta, uploaded: meta ? JSON.parse(meta.value) : null,
    invoices: pendingInvoices().get(n)?.list ?? [],
    cost: c || pendingInvoices().has(n) ? { lastUpdate: c?.lu || "", revenue: Number(c?.rev ?? 0) + (pendingInvoices().get(n)?.amount ?? 0), costs: c?.cost ?? 0, profit: Number(c?.profit ?? 0) + (pendingInvoices().get(n)?.amount ?? 0), manager: c?.pm ?? "", workOrder: c?.wo ?? "", department: c?.dept ?? "", inactive: !!c?.inactive, state: c?.state ?? "", cls: c?.cls ?? "", company: c?.comp ?? "", excluded: !!c?.excl, invoiced: pendingInvoices().get(n)?.amount ?? 0 } : null,
    weeks: weeks.map((w) => ({ week: w.wk, hours: w.hours, billed: billed.has(w.wk) })),
  };
}));

// ---------- weekly billing ----------
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (s: string, n: number) => { const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return ymd(d); };

/** Jobs with time entered in the week (these get billed), plus jobs with costs and no revenue (ready to bill). */
jobCostsRouter.get("/billing", handle((req) => {
  needAdmin(req, "billing", "view");
  const week = String(req.query.week ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(week)) throw new HttpError(400, "week (a Monday, YYYY-MM-DD) is required");
  const costs = new Map<string, { rev: number; cost: number; pm: string; inactive: number; last: string }>();
  for (const c of db.prepare("SELECT project_number AS n, revenue AS rev, costs AS cost, manager AS pm, inactive, COALESCE(last_update, '') AS last FROM job_costs").all() as unknown as { n: string; rev: number; cost: number; pm: string; inactive: number; last: string }[])
    costs.set(c.n, c);
  const marks = new Set((db.prepare("SELECT job_number AS n FROM billing_marks WHERE week = ?").all(week) as unknown as { n: string }[]).map((m) => m.n));
  const worked = db.prepare(
    `SELECT j.job_number AS n, j.description AS d, s.name AS comp, ROUND(SUM(te.hours), 2) AS hours, COUNT(DISTINCT te.user_id) AS people, MAX(te.date) AS lastd
     FROM time_entries te JOIN jobs j ON j.id = te.job_id LEFT JOIN subsidiaries s ON s.id = j.subsidiary_id
     WHERE te.date BETWEEN ? AND ? GROUP BY j.id ORDER BY j.job_number`
  ).all(week, addDays(week, 6)) as unknown as { n: string; d: string; comp: string | null; hours: number; people: number; lastd: string }[];
  const known = new Map<string, string>(); // company for ready-to-bill rows
  for (const r of db.prepare("SELECT project_number AS n, company AS c FROM job_costs").all() as unknown as { n: string; c: string }[]) known.set(r.n, r.c);
  const noRevenue = db.prepare(
    "SELECT project_number AS n, description AS d, costs AS cost, manager AS pm, inactive, class AS cls, company AS comp, COALESCE(last_update, '') AS last, EXISTS(SELECT 1 FROM cost_exclusions x WHERE x.project_number = job_costs.project_number) AS excl FROM job_costs WHERE costs > 0 AND revenue <= 0 ORDER BY costs DESC"
  ).all() as unknown as { n: string; d: string; cost: number; pm: string; inactive: number; cls: string; comp: string; last: string; excl: number }[];
  const meta = db.prepare("SELECT value FROM meta WHERE key = 'job_costs_uploaded'").get() as { value: string } | undefined;
  // the invoices (from the document inbox) that marked this week billed, by job: shown under the job
  const P = pendingInvoices(), inv = new Map<string, string[]>();
  for (const r of db.prepare("SELECT job_number AS n, invoice_no AS no, amount FROM invoices WHERE removed_at IS NULL AND weeks LIKE ?").all(`%"${week}"%`) as unknown as { n: string; no: string; amount: number }[])
    (inv.get(r.n) ?? inv.set(r.n, []).get(r.n)!).push(`Invoice ${r.no} · $${r.amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  return {
    week, haveReport: !!meta,
    toBill: worked.map((w) => { const c = costs.get(w.n), p = P.get(w.n)?.amount ?? 0; return [w.n, w.d, w.comp || known.get(w.n) || "", w.hours, w.people, w.lastd, marks.has(w.n) ? 1 : 0, c || p ? (c?.rev ?? 0) + p : null, c ? c.cost : null, c ? c.pm : "", (inv.get(w.n) || []).join("; ")]; }),
    noRevenue: noRevenue.map((r) => [r.n, r.d, r.comp, r.cost, r.pm, r.inactive, r.cls, r.last, r.excl]),
  };
}));

jobCostsRouter.post("/billing/mark", handle((req) => {
  needAdmin(req, "billing", "edit");
  const { week, jobNumbers, billed } = req.body ?? {};
  if (typeof week !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(week) || !Array.isArray(jobNumbers) || !jobNumbers.length || !jobNumbers.every((x: unknown) => typeof x === "string"))
    throw new HttpError(400, "week and jobNumbers are required");
  db.exec("BEGIN IMMEDIATE");
  try {
    const add = db.prepare("INSERT OR IGNORE INTO billing_marks (week, job_number, marked_by) VALUES (?, ?, ?)");
    const del = db.prepare("DELETE FROM billing_marks WHERE week = ? AND job_number = ?");
    for (const n of jobNumbers as string[]) billed === false ? del.run(week, n) : add.run(week, n, req.user!.name);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true };
}));

/** Switch jobs out of (or back into) the job-costing totals, charts and the ready-to-bill list. */
jobCostsRouter.post("/exclude", handle((req) => {
  const { w, co } = costScope(req, "edit");
  const { jobNumbers, excluded } = req.body ?? {};
  if (!Array.isArray(jobNumbers) || !jobNumbers.length || jobNumbers.length > 5000 || !jobNumbers.every((x: unknown) => typeof x === "string"))
    throw new HttpError(400, "jobNumbers are required");
  db.exec("BEGIN IMMEDIATE");
  try {
    const add = db.prepare("INSERT OR IGNORE INTO cost_exclusions (project_number, marked_by) VALUES (?, ?)");
    const del = db.prepare("DELETE FROM cost_exclusions WHERE project_number = ?");
    const mine = co ? new Set((db.prepare("SELECT project_number AS n FROM job_costs WHERE company = ?").all(co) as { n: string }[]).map((r) => r.n)) : null;
    for (const n of jobNumbers as string[]) { if (mine && !mine.has(n)) continue; excluded === false ? del.run(n) : add.run(n, w.name); } // a company login: its own company's jobs only
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true };
}));

/** The Billing home screen: last week's jobs still to bill, jobs with costs and no revenue, invoices that came in, documents to look at. */
jobCostsRouter.get("/home-billing", handle((req) => {
  needAdmin(req, "billing", "view");
  const t = new Date(); const today = t.toISOString().slice(0, 10);
  const mon = (iso: string) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
  const lastWeek = addDays(mon(today), -7), thisWeek = mon(today);
  const worked = (wk: string) => db.prepare(
    `SELECT j.job_number AS n, j.description AS d, ROUND(SUM(te.hours), 2) AS hours, EXISTS(SELECT 1 FROM billing_marks b WHERE b.week = ? AND b.job_number = j.job_number) AS billed
     FROM time_entries te JOIN jobs j ON j.id = te.job_id WHERE te.date BETWEEN ? AND ? GROUP BY j.id ORDER BY hours DESC`
  ).all(wk, wk, addDays(wk, 6)) as unknown as { n: string; d: string; hours: number; billed: number }[];
  const lw = worked(lastWeek), toBill = lw.filter((r) => !r.billed);
  const noRev = db.prepare("SELECT COUNT(*) AS n, ROUND(SUM(costs), 2) AS c FROM job_costs WHERE costs > 0 AND revenue <= 0 AND project_number NOT IN (SELECT project_number FROM cost_exclusions)").get() as { n: number; c: number | null };
  let invoices = { n: 0, amount: 0 }, inboxReview = 0;
  try { invoices = db.prepare("SELECT COUNT(DISTINCT invoice_no) AS n, ROUND(COALESCE(SUM(amount), 0), 2) AS amount FROM invoices WHERE removed_at IS NULL AND created_at >= ?").get(addDays(today, -7)) as typeof invoices; } catch { /* no inbox yet */ }
  try { inboxReview = (db.prepare("SELECT COUNT(*) AS n FROM inbox_docs WHERE status = 'review'").get() as { n: number }).n; } catch { /* no inbox yet */ }
  const meta = db.prepare("SELECT value FROM meta WHERE key = 'job_costs_uploaded'").get() as { value: string } | undefined;
  return { lastWeek, thisWeek, workedLastWeek: lw.length, toBill: toBill.length, toBillList: toBill.slice(0, 12), noRevenue: noRev.n, noRevenueCosts: noRev.c ?? 0, invoices, inboxReview, report: meta ? JSON.parse(meta.value) : null };
}));
