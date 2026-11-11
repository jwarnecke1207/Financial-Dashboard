import { Router } from "express";
import { db } from "../db";
import { whoIs, can, unlimited, seesMoney, Who } from "../access";
import { approvalNeeds } from "./approval";
import { permitSummary } from "./permits";
import { isBoreApprover } from "./boreLogs";
import { addDays } from "../shared";
import { reportsWaiting } from "../agent/reports";
import "../permitCo"; // in_co(): the page's company (mounted behind permitCoScope)

/*
  "Needs your attention" at the top of everyone's Home (the owner, 2026-11-11: "lets just do the needs your attention box ...
  Everyone should get one"). One short list per login of what is waiting on them, each line opening the page where it's done.
  Each section is only worked out for a login that can open that page (and, for anything with money, has the Money tag), with
  the same reach the page itself uses (company, areas). Counts only: no names, amounts or details leave here. A section that
  fails is left out rather than failing the whole box.
*/
export const attentionRouter = Router();
type Item = { key: string; n: number; text: string; go: string; tone: "bad" | "warn" | "info"; set?: Record<string, unknown> };
const iso = () => new Date().toISOString().slice(0, 10);
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const fmt = (d: string) => { const [y, m, dd] = d.split("-"); return `${+m}/${+dd}`; };

function itemsFor(w: Who): Item[] {
  const out: Item[] = [], today = iso(), add = (fn: () => void) => { try { fn(); } catch (e) { console.error("attention:", e); } };

  // Payroll Approval: last week's areas not approved yet (change access: the ones who approve)
  if (can(w, "approval", "edit")) add(() => {
    const a = approvalNeeds(w); if (!a.open.length) return;
    const many = a.open.length > 4 ? plural(a.open.length, "area") : a.open.join(", ");
    out.push({ key: "approval", n: a.open.length, go: "approval", tone: "bad",
      text: `Week of ${fmt(a.week)} isn't approved for ${many}${a.missing ? ` (${plural(a.missing, "day")} still missing time or a 0)` : ""}${a.changed ? `; ${plural(a.changed, "approval")} undone by a later change` : ""}${a.checks ? `; ${plural(a.checks, "thing")} to check` : ""}.` });
  });

  // Permits: expedites, new requests to look at, permits about to expire, the ones assigned to you (their areas)
  if (can(w, "permits")) add(() => {
    const p = permitSummary(w);
    if (p.rush.count) out.push({ key: "rush", n: p.rush.count, go: "permits", tone: "bad", text: `${plural(p.rush.count, "permit")} marked Expedite.`, set: { pq: { view: "open", stage: "" } } });
    if (p.newReq.count) out.push({ key: "newreq", n: p.newReq.count, go: "permits", tone: "warn", text: `${plural(p.newReq.count, "new permit request")} to look over.` });
    if (p.expSoon) out.push({ key: "expiring", n: p.expSoon, go: "permits", tone: "warn", text: `${plural(p.expSoon, "permit")} expiring in the next 14 days.` });
    if (p.mine.count) out.push({ key: "mine", n: p.mine.count, go: "permits", tone: "info", text: `${plural(p.mine.count, "open permit")} assigned to you.` });
  });

  // Permit Requests: updates on the addresses this person sent in, not seen yet
  if (can(w, "requests")) add(() => {
    const n = (db.prepare("SELECT COUNT(*) AS n FROM permit_alerts WHERE user_id = ? AND seen_at IS NULL").get(w.id) as { n: number }).n;
    if (n) out.push({ key: "preq", n, go: "requests", tone: "info", text: `${plural(n, "update")} on permits you asked for.` });
  });

  // Job Requests: yours waiting on info (Missing Info); the office: requests to enter and info sent back
  if (can(w, "jobrequests")) add(() => {
    const miss = (db.prepare("SELECT COUNT(*) AS n FROM job_requests WHERE in_co(subsidiary_id) AND req_by_id = ? AND needs_info = 1 AND status <> 'cancelled'").get(w.id) as { n: number }).n;
    if (miss) out.push({ key: "jrmiss", n: miss, go: "jobrequests", tone: "bad", text: `${plural(miss, "of your job requests", "of your job requests")} marked Missing Info: send what's missing.` });
    if (unlimited(w) && can(w, "jobs", "edit")) {
      const r = db.prepare("SELECT SUM(status = 'new' AND needs_info = 0) AS n, SUM(info_back = 1) AS b FROM job_requests WHERE in_co(subsidiary_id) AND status <> 'cancelled'").get() as { n: number | null; b: number | null };
      if (r.n) out.push({ key: "jrnew", n: r.n, go: "jobrequests", tone: "warn", text: `${plural(r.n, "job request")} waiting to be entered.` });
      if (r.b) out.push({ key: "jrback", n: r.b, go: "jobrequests", tone: "warn", text: `${plural(r.b, "entered job")} with the missing info sent back.` });
    }
  });

  // Reports emailed to the Document Inbox that wait for a person (Import page, Reports by email)
  if (can(w, "import", "edit") && unlimited(w)) add(() => {
    const r = reportsWaiting();
    if (r.w) out.push({ key: "rep", n: r.w, go: "import", tone: "warn", text: `${plural(r.w, "emailed report")} waiting to be loaded.`, set: { importKind: "email" } });
    if (r.f) out.push({ key: "repf", n: r.f, go: "import", tone: "bad", text: `${plural(r.f, "emailed report")} couldn't be loaded.`, set: { importKind: "email" } });
  });

  // Document Inbox: documents the reader wasn't sure of (money: invoices and bills)
  if (can(w, "inbox") && seesMoney(w)) add(() => {
    const n = (db.prepare("SELECT COUNT(*) AS n FROM inbox_docs WHERE status = 'review'").get() as { n: number }).n;
    if (n) out.push({ key: "inbox", n, go: "inbox", tone: "warn", text: `${plural(n, "document")} in the Document Inbox waiting for a person.` });
  });

  // Bore Logs: submitted ones to approve (the approvers); ones sent back to you to fix (whoever filled them in)
  if (can(w, "borelogs")) add(() => {
    if (can(w, "borelogs", "edit") && isBoreApprover(w)) {
      const n = (db.prepare("SELECT COUNT(*) AS n FROM bore_logs WHERE in_co(subsidiary_id) AND status = 'submitted'").get() as { n: number }).n;
      if (n) out.push({ key: "boreok", n, go: "borelogs", tone: "warn", text: `${plural(n, "bore log")} submitted and waiting for approval.` });
    }
    const back = (db.prepare("SELECT COUNT(*) AS n FROM bore_logs WHERE status = 'draft' AND sent_back IS NOT NULL AND created_by_id = ?").get(w.id) as { n: number }).n;
    if (back) out.push({ key: "boreback", n: back, go: "borelogs", tone: "bad", text: `${plural(back, "bore log")} sent back to you to fix.` });
  });

  // Bids: open bids due in the next 7 days (bids are money)
  if (can(w, "bids") && seesMoney(w)) add(() => {
    const n = (db.prepare("SELECT COUNT(*) AS n FROM bids WHERE removed_at IS NULL AND status = 'open' AND bid_date BETWEEN ? AND ?").get(today, addDays(today, 7)) as { n: number }).n;
    if (n) out.push({ key: "bids", n, go: "bids", tone: "warn", text: `${plural(n, "bid")} due in the next 7 days.` });
  });

  // OQs: people whose soonest OQ runs out in the next 30 days (the OQ team; everyone's OQs)
  if (can(w, "oq")) add(() => {
    const until = addDays(today, 30), cols = ["atmos", "enterprise", "etc", "oneok", "fusion"];
    const rows = db.prepare(`SELECT ${cols.join(", ")} FROM oq_people WHERE in_sheet = 1`).all() as Record<string, string | null>[];
    const n = rows.filter((r) => cols.some((c) => { const d = String(r[c] || ""); return /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= today && d <= until; })).length;
    if (n) out.push({ key: "oq", n, go: "oq", tone: "warn", text: `${plural(n, "person", "people")} with an OQ running out in the next 30 days.` });
  });

  // Fleet: work orders past their scheduled end, and service Tenna reported overdue (on the last report loaded)
  if (can(w, "fleet")) add(() => {
    const wo = (db.prepare(`SELECT COUNT(*) AS n FROM fleet_wo o JOIN fleet_assets a ON a.id = o.asset_id WHERE a.designation IS NOT 'Disposed'
      AND COALESCE(o.status, '') <> 'Completed' AND o.completed IS NULL AND o.sched_end IS NOT NULL AND substr(o.sched_end, 1, 10) < ?`).get(today) as { n: number }).n;
    if (wo) out.push({ key: "wo", n: wo, go: "fleet", tone: "warn", text: `${plural(wo, "open work order")} past the scheduled date.` });
    const pm = db.prepare(`SELECT COUNT(*) AS n, MAX(p.day) AS d FROM fleet_pm p JOIN fleet_assets a ON a.id = p.asset_id WHERE a.designation IS NOT 'Disposed' AND p.left_then < 0`).get() as { n: number; d: string | null };
    if (pm.n) out.push({ key: "pm", n: pm.n, go: "fleet", tone: "warn", text: `${plural(pm.n, "service")} overdue on Tenna's service report${pm.d ? ` of ${fmt(pm.d)}` : ""}.` });
  });

  // Safety: incident reports still open; daily audits with follow-up still open (the safety pages, change access)
  if (can(w, "incidents", "edit")) add(() => {
    // as the Incident Reports page: car accidents only for an MVA-only role, or a login held to the Fleet company (incidents.ts mvaOnly)
    const fleet = (db.prepare("SELECT id FROM subsidiaries WHERE name = 'Fleet' COLLATE NOCASE").get() as { id: number } | undefined)?.id;
    const mva = !!w.mvaOnly || (!unlimited(w) && w.company != null && w.company === fleet), n = (db.prepare(`SELECT COUNT(*) AS n FROM incidents WHERE status = 'open'${mva ? ` AND classes LIKE '%"MVA"%'` : ""}`).get() as { n: number }).n;
    if (n) out.push({ key: "inc", n, go: "incidents", tone: "warn", text: `${plural(n, mva ? "car accident report" : "incident report")} still open.` });
  });
  if (can(w, "audits", "edit")) add(() => {
    const n = (db.prepare("SELECT COUNT(*) AS n FROM safety_audits WHERE status = 'open'").get() as { n: number }).n;
    if (n) out.push({ key: "aud", n, go: "audits", tone: "info", text: `${plural(n, "daily safety audit")} with follow-up still open.` });
  });
  return out;
}

attentionRouter.get("/", (req, res) => {
  const w = whoIs(req.user!.id); if (!w) return res.status(401).json({ error: "Account is inactive" });
  res.json({ items: itemsFor(w) });
});
