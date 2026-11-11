import express, { Router, Request } from "express";
import * as XLSX from "xlsx";
import { whoIs, can, unlimited, deniedMessage, PAGE_LABEL, Level, Who, seesMoney } from "../access";
import { db, POLY_AREAS, jobArea } from "../db";
import { HttpError } from "../shared";

/* Admin-only job costing, fed by the NetSuite "Job Profit" report (Excel or CSV).
   A report UPDATES the projects it has; projects it doesn't have keep their numbers from the report they last came in (2026-11-11, the
   owner: NetSuite emails at most 10,000 rows, so the emailed report is filtered to recent projects). report_at = when each project's
   numbers were loaded: the Inbox invoices recorded after that are added on top (pendingInvoices). */
try { db.exec("ALTER TABLE job_costs ADD COLUMN report_at TEXT"); } catch { /* already there */ }
// once: the projects already loaded came from the last report, so they get its date (else they'd take the next load's date)
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'job_costs_report_at'").get()) {
  const m = db.prepare("SELECT value FROM meta WHERE key = 'job_costs_uploaded'").get() as { value: string } | undefined;
  const at = m ? String(JSON.parse(m.value).at || "").replace("T", " ").slice(0, 19) : "";
  const n = at ? Number(db.prepare("UPDATE job_costs SET report_at = ? WHERE report_at IS NULL").run(at).changes) : 0;
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('job_costs_report_at', ?)").run(JSON.stringify({ at: new Date().toISOString(), rows: n, reportAt: at }));
  if (n) console.log(`Job Costing: ${n} projects dated to the report they came from (${at})`);
}
export const jobCostsRouter = Router();

function needAdmin(req: Request, page: string, level: Level = "view") {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, page, level)) throw new HttpError(403, deniedMessage(page, level));
  if (!unlimited(w)) throw new HttpError(403, `${PAGE_LABEL[page]} needs a login that sees every company`);
  if (!seesMoney(w)) throw new HttpError(403, "This shows money (costs, pay, invoices or bid amounts). Only full access and roles with the Money tag see it.");
  return w;
}
/* Job costing company by company (the owner, 2026-11-10: "i also want job costing to be on a company by company basis. Like jeremy christian
   needs to see job costing but only for poly distribution"): a login with the Job Costing page that doesn't see every company sees (and leaves
   out) only the jobs of the company it is in (its limit company, or the one picked of its companies). Uploading the NetSuite report stays
   every-company only: the one file holds every company. co: null = every company. */
function costScope(req: Request, level: Level = "view"): { w: Who; co: string | null } {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "costing", level)) throw new HttpError(403, deniedMessage("costing", level));
  if (!seesMoney(w)) throw new HttpError(403, "This shows money (costs, pay, invoices or bid amounts). Only full access and roles with the Money tag see it.");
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
  return loadJobProfit(req.body, String(req.headers["x-file-name"] || ""), req.user!.name);
}));
const readJobProfit = (buf: unknown) => {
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
  return { rows, col };
};
/** Is this the NetSuite Job Profit report? (a report emailed to the Document Inbox) */
export const isJobProfit = (buf: unknown) => { try { readJobProfit(buf); return true; } catch { return false; } };
/** How many rows a Job Profit report file has, before any are skipped (NetSuite's emails stop at 10,000) */
export const jobProfitRows = (buf: unknown) => readJobProfit(buf).rows.length;
/** How many projects a Job Profit report file has (the same rows the loader takes) */
export const jobProfitProjects = (buf: unknown) => { const { rows, col } = readJobProfit(buf); return new Set(rows.map((r) => text(col(r, "project number"))).filter((n) => n && !/total/i.test(n))).size; };
/** How many projects the last Job Profit report loaded had (a much smaller emailed one waits for a person) */
export const jobProfitCount = () => (db.prepare("SELECT COUNT(*) AS n FROM job_costs").get() as { n: number }).n;
/** Load the NetSuite Job Profit report: Job Costing's Upload, or one emailed to the Document Inbox (agent/reports.ts). It updates the
    projects in the file and keeps the others as they were. */
export function loadJobProfit(buf: unknown, file: string, by: string) {
  const { rows, col } = readJobProfit(buf);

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
    const at = new Date().toISOString().replace("T", " ").slice(0, 19), before = jobProfitCount();
    const ins = db.prepare(
      `INSERT INTO job_costs (project_number, description, last_update, revenue, costs, profit, manager, work_order, department, inactive, state, class, company, report_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_number) DO UPDATE SET description = excluded.description, last_update = excluded.last_update, revenue = excluded.revenue, costs = excluded.costs,
         profit = excluded.profit, manager = excluded.manager, work_order = excluded.work_order, department = excluded.department, inactive = excluded.inactive,
         state = excluded.state, class = excluded.class, company = excluded.company, report_at = excluded.report_at`
    );
    let added = 0;
    let matched = 0, revenue = 0, costs = 0;
    for (const r of byNum.values()) {
      const pfx = r.n.split("-")[0];
      const comp = known.get(r.n) ?? PREFIX_COMPANY[pfx] ?? (pfx === "01" ? (POLY_AREAS.has(jobArea(r.n)) ? "Poly Distribution" : "Pipeline") : "");
      if (known.has(r.n)) matched++;
      revenue += r.rev; costs += r.cost;
      ins.run(r.n, r.desc, r.last || null, Math.round(r.rev * 100) / 100, Math.round(r.cost * 100) / 100, Math.round(r.profit * 100) / 100, r.pm, r.wo, r.dept, r.inactive, r.state, r.cls, comp, at);
    }
    added = jobProfitCount() - before;
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('job_costs_uploaded', ?)").run(
      JSON.stringify({ at: new Date().toISOString(), file, by, count: byNum.size, added, kept: before + added - byNum.size })
    );
    db.exec("COMMIT");
    return { projects: byNum.size, added, kept: before + added - byNum.size, matchedToAppJobs: matched, skippedRows: skipped, mergedDuplicates: merged, revenue, costs, profit: revenue - costs };
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

/** Invoices recorded from the document inbox since the job's numbers came in from NetSuite, by job: revenue the report doesn't have yet.
 *  Once a newer report with that job is loaded it has them, so they stop being added. (Each job's own report date: a job a filtered
 *  report left out keeps its older numbers, so the invoices since then still count.) */
function pendingInvoices() {
  const meta = db.prepare("SELECT value FROM meta WHERE key = 'job_costs_uploaded'").get() as { value: string } | undefined;
  const at = meta ? String(JSON.parse(meta.value).at || "").replace("T", " ").slice(0, 19) : "";
  const out = new Map<string, { amount: number; list: { no: string; date: string; amount: number }[] }>();
  for (const r of db.prepare(`SELECT i.job_number AS n, i.invoice_no AS no, i.invoice_date AS d, i.amount FROM invoices i LEFT JOIN job_costs c ON c.project_number = i.job_number
      WHERE i.removed_at IS NULL AND i.created_at > COALESCE(c.report_at, ?) ORDER BY i.invoice_date`).all(at) as unknown as { n: string; no: string; d: string; amount: number }[]) {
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

/** One job's line from the latest report (for the job page). */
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
  return {
    haveReport: !!meta, uploaded: meta ? JSON.parse(meta.value) : null,
    invoices: pendingInvoices().get(n)?.list ?? [],
    cost: c || pendingInvoices().has(n) ? { lastUpdate: c?.lu || "", revenue: Number(c?.rev ?? 0) + (pendingInvoices().get(n)?.amount ?? 0), costs: c?.cost ?? 0, profit: Number(c?.profit ?? 0) + (pendingInvoices().get(n)?.amount ?? 0), manager: c?.pm ?? "", workOrder: c?.wo ?? "", department: c?.dept ?? "", inactive: !!c?.inactive, state: c?.state ?? "", cls: c?.cls ?? "", company: c?.comp ?? "", excluded: !!c?.excl, invoiced: pendingInvoices().get(n)?.amount ?? 0 } : null,
  };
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


