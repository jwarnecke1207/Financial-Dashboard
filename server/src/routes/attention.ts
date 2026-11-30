import express, { Router } from "express";
import { reviewsPay, pendingEditCount } from "../editReview";
import { pendingPdAsks } from "./pipeTime";
import { pendingCrewRecs } from "./crewRoster";
import { legalAttention } from "./legal";
import { canLegal } from "../access";
import { db, jobArea } from "../db";
import { whoIs, can, unlimited, seesMoney, Who, requestCompanyName } from "../access";
import { logAccess } from "../accessLog";
import { pushTo } from "../push";
import { inPermitCo } from "../permitCo";
import { approvalNeeds } from "./approval";
import { permitSummary } from "./permits";
import { isBoreApprover } from "./boreLogs";
import { ticketsWaiting } from "./fieldTickets";
import { lineupAreas } from "./lineup";
import { crewOf } from "./oq";
import { oqDueFor, isSuperRole, isForemanRole } from "../oqDue";
import { addDays, centralToday } from "../shared";
import { reportsWaiting, mayReports } from "../agent/reports";
import "../permitCo"; // in_co(): the page's company (mounted behind permitCoScope)

/*
  "Needs your attention" at the top of everyone's Home (the owner, 2026-11-11: "lets just do the needs your attention box ...
  Everyone should get one"). One short list per login of what is waiting on them, each line opening the page where it's done.
  Each section is only worked out for a login that can open that page (and, for anything with money, has the Money tag), with
  the same reach the page itself uses (company, areas). Counts only: no names, amounts or details leave here. A section that
  fails is left out rather than failing the whole box.
*/
export const attentionRouter = Router();
type Item = { key: string; n: number; text: string; go: string; tone: "bad" | "warn" | "info"; set?: Record<string, unknown>; sig?: string; hidden?: boolean };
/* Hiding a line (the owner, 2026-11-11: "if its something im aware of, i can click a box and get rid of it"): each person hides their own
   lines, per company they're looking from. A hidden line stays hidden while its count stays the same or goes down, and comes back by itself
   when something new comes in (the count goes up) or, for Payroll Approval, a new week starts (sig). Unticking it shows it again. */
db.exec(`CREATE TABLE IF NOT EXISTS attention_hidden (
  user_id INTEGER NOT NULL, co TEXT NOT NULL DEFAULT '', key TEXT NOT NULL,
  n INTEGER NOT NULL,            -- the count when hidden (lowered when the count drops, so a later rise shows it again)
  sig TEXT NOT NULL DEFAULT '',  -- what else must stay the same (Payroll Approval: the week)
  at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, co, key))`);
/* What shows in a full-access login's box (the owner, 2026-11-12: "a place where only people with full access can choose what categories of
   notifications get put in their needs attention"): users.att_off, the categories they switched off (JSON list of ids). Everyone else
   gets every line their access gives them. */
try { db.exec("ALTER TABLE users ADD COLUMN att_off TEXT"); } catch { /* there already */ }
export const ATT_CATS: { id: string; label: string; keys: string[] }[] = [
  { id: "payroll", label: "Payroll approval, time edits and per diem asks to review", keys: ["approval", "tedit", "pdask"] },
  { id: "permits", label: "Permits: expedite, new requests, expiring, assigned to me", keys: ["rush", "newreq", "expiring", "mine"] },
  { id: "preq", label: "Updates on permits I asked for", keys: ["preq"] },
  { id: "jobreq", label: "Job requests", keys: ["jrmiss", "jrnew", "jrback"] },
  { id: "frec", label: "Crew board recommendations (foremen, people from another area)", keys: ["frec"] },
  { id: "inbox", label: "Document Inbox and emailed reports", keys: ["rep", "repf", "inbox"] },
  { id: "bore", label: "Bore logs to approve or fix", keys: ["boreok", "boreback"] },
  { id: "ftk", label: "Field tickets to approve", keys: ["ftkok"] },
  { id: "bids", label: "Bids due this week", keys: ["bids"] },
  { id: "oq", label: "OQs running out", keys: ["oq"] },
  { id: "fleet", label: "Fleet: work orders and services overdue", keys: ["wo", "pm"] },
  { id: "safety", label: "Safety: open incident reports and audits", keys: ["inc", "aud"] },
  { id: "newjobs", label: "New job numbers in my areas", keys: ["newjobs"] },
  { id: "oqdue", label: "OQs running out for my people (this week, or already out)", keys: ["oqdue"] },
  { id: "legal", label: "Legal: injury cases to classify or settle, corrective actions overdue or without proof, OSHA hours not in, claims with a next date due", keys: ["lginj", "lgca", "lgproof", "lghrs", "lgclaim"] },
];
const catOf = (key: string) => ATT_CATS.find((c) => c.keys.includes(key))?.id ?? "";
/* Lines given to a person (the owner, 2026-11-12: "I want to be able to assign notifications to people ... the ones that are automatically
   assumed, but if i want to give someone one or multiple notifications"): users.att_give, a JSON list of category ids a full-access login
   gave them on top of what their access gives. A given category shows its lines with the person's own reach (their company and areas),
   counts only, as every line is. Money stays money: a given category's money lines (bids, invoices) still need the Money tag. */
try { db.exec("ALTER TABLE users ADD COLUMN att_give TEXT"); } catch { /* there already */ }
const givenFor = (uid: number) => { try { const v = JSON.parse((db.prepare("SELECT att_give AS v FROM users WHERE id = ?").get(uid) as { v: string | null } | undefined)?.v || "[]"); return new Set<string>(Array.isArray(v) ? v.map(String) : []); } catch { return new Set<string>(); } };
/** whether a category's lines come with the person's access (without anything given), and the page its lines open */
const AUTO: Record<string, { page: string; on: (w: Who) => boolean; money?: boolean }> = {
  payroll: { page: "approval", on: (w) => can(w, "approval", "edit") },
  permits: { page: "permits", on: (w) => can(w, "permits") },
  preq: { page: "requests", on: (w) => can(w, "requests") },
  jobreq: { page: "jobrequests", on: (w) => can(w, "jobrequests") && unlimited(w) && can(w, "jobs", "edit") }, // (the office lines need that; requesters' own Missing Info line comes with the page either way)
  inbox: { page: "inbox", on: (w) => mayReports(w, true) || (can(w, "inbox") && seesMoney(w)) },
  bore: { page: "borelogs", on: (w) => can(w, "borelogs") },
  ftk: { page: "fieldtickets", on: (w) => can(w, "fieldtickets", "edit") },
  bids: { page: "bids", on: (w) => can(w, "bids") && seesMoney(w), money: true },
  oq: { page: "oq", on: (w) => can(w, "oq") },
  fleet: { page: "fleet", on: (w) => can(w, "fleet") },
  safety: { page: "incidents", on: (w) => can(w, "incidents", "edit") || can(w, "audits", "edit") },
  newjobs: { page: "jobs", on: (w) => isSuper(w) },
  oqdue: { page: "", on: (w) => isSuperRole(w) || isForemanRole(w) }, // (the line opens in the box itself: no page needed; oqDue.ts)
};
/* Notifications by role (the owner, 2026-11-12: "another column in the role > page selection thing called notifications. for instance,
   hannah perkins needs to be getting job request notifications on her home page because shes a payroll admin"): access_positions.notify,
   a JSON list of category ids ticked in the role's Notifications column (Logins > Roles). Everyone in the role gets those lines as if each
   had been given them (with their own reach; money lines still need the Money tag). Only categories that belong to a page are in the column. */
try { db.exec("ALTER TABLE access_positions ADD COLUMN notify TEXT"); } catch { /* there already */ }
/** the categories a role can tick, each beside its page */
export const roleCats = () => ATT_CATS.filter((c) => AUTO[c.id]?.page).map((c) => ({ id: c.id, label: c.label, page: AUTO[c.id].page, money: !!AUTO[c.id].money }));
const cleanCats = (v: unknown) => { const ok = new Set(roleCats().map((c) => c.id)); return Array.isArray(v) ? [...new Set(v.map(String).filter((x) => ok.has(x)))].sort() : []; };
export const roleNotify = (posId: number): string[] => { try { return cleanCats(JSON.parse((db.prepare("SELECT notify AS v FROM access_positions WHERE id = ?").get(posId) as { v: string | null } | undefined)?.v || "[]")); } catch { return []; } };
/** save a role's Notifications column; returns what it was and is now (labels), for the log */
export function setRoleNotify(posId: number, list: unknown) {
  const was = roleNotify(posId), now = cleanCats(list);
  db.prepare("UPDATE access_positions SET notify = ? WHERE id = ?").run(now.length ? JSON.stringify(now) : null, posId);
  const name = (id: string) => ATT_CATS.find((c) => c.id === id)?.label ?? id;
  return { changed: was.join() !== now.join(), was: was.map(name), now: now.map(name) };
}
const roleGivenFor = (uid: number) => { const out = new Set<string>(); for (const r of db.prepare("SELECT a.id FROM user_positions up JOIN access_positions a ON a.id = up.pos_id WHERE up.user_id = ?").all(uid) as { id: number }[]) for (const c of roleNotify(r.id)) out.add(c); return out; };
/* New job numbers (the owner, 2026-11-12: "when i upload jobs for any area, the superintendents of that area should all see updates on new job
   numbers"): every superintendent (a role whose name says superintendent) sees the job numbers added in their areas (lineupAreas: their
   assigned areas and job codes, and the areas they run on the Lineup) since they last pressed "Got it" (users.jobs_seen_at), at most the
   last 14 days, and never from before this went in (meta job_news_start). Any new job number counts: the jobs file upload, a job entered
   by hand, a job request entered. Others can be given it like any line. */
try { db.exec("ALTER TABLE users ADD COLUMN jobs_seen_at TEXT"); } catch { /* there already */ }
db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('job_news_start', datetime('now'))").run();
function isSuper(w: Who) { return !!db.prepare("SELECT 1 AS x FROM user_positions up JOIN access_positions a ON a.id = up.pos_id WHERE up.user_id = ? AND lower(a.name) LIKE '%superintendent%' LIMIT 1").get(w.id); }
export function newJobsFor(w: Who) {
  const start = (db.prepare("SELECT value AS v FROM meta WHERE key = 'job_news_start'").get() as { v: string } | undefined)?.v ?? "";
  const seen = (db.prepare("SELECT jobs_seen_at AS v FROM users WHERE id = ?").get(w.id) as { v: string | null } | undefined)?.v ?? "";
  const floor = new Date(Date.now() - 14 * 864e5).toISOString().slice(0, 19).replace("T", " ");
  const since = [start, seen, floor].sort().pop()!, A = unlimited(w) && !w.areas.length ? null : lineupAreas(w);
  const rows = db.prepare(`SELECT j.job_number AS no, j.description AS d, j.created_at AS at, s.name AS co FROM jobs j LEFT JOIN subsidiaries s ON s.id = j.subsidiary_id
    WHERE j.active = 1 AND j.created_at > ? ORDER BY j.created_at DESC, j.job_number LIMIT 2000`).all(since) as { no: string; d: string; at: string; co: string | null }[];
  return rows.map((r) => ({ ...r, area: jobArea(r.no) })).filter((r) => !A || A.has(r.area));
}
const offFor = (w: Who) => { if (!w.full) return new Set<string>(); try { const v = JSON.parse((db.prepare("SELECT att_off AS v FROM users WHERE id = ?").get(w.id) as { v: string | null } | undefined)?.v || "[]"); return new Set<string>(Array.isArray(v) ? v.map(String) : []); } catch { return new Set<string>(); } };
const iso = () => centralToday();
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const fmt = (d: string) => { const [y, m, dd] = d.split("-"); return `${+m}/${+dd}`; };

function itemsFor(w: Who): Item[] {
  const out: Item[] = [], today = iso(), add = (fn: () => void) => { try { fn(); } catch (e) { console.error("attention:", e); } };
  const given = w.full ? new Set<string>() : new Set([...givenFor(w.id), ...roleGivenFor(w.id)]), g = (cat: string) => given.has(cat); // (categories given to this person or ticked for their role: their gates open)

  // Payroll Approval: last week's areas not approved yet (change access: the ones who approve)
  if (can(w, "approval", "edit") || g("payroll")) add(() => {
    const a = approvalNeeds(w); if (!a.open.length) return;
    const many = a.open.length > 4 ? plural(a.open.length, "area") : a.open.join(", ");
    out.push({ key: "approval", n: a.open.length, sig: a.week, go: "approval", tone: "bad",
      text: `Week of ${fmt(a.week)} isn't approved for ${many}${a.missing ? ` (${plural(a.missing, "day")} still missing time or a 0)` : ""}${a.changed ? `; ${plural(a.changed, "approval")} undone by a later change` : ""}${a.checks ? `; ${plural(a.checks, "thing")} to check` : ""}.` });
  });

  // Time edits waiting for payroll to accept or deny (editReview.ts; the owner, 2026-11-13)
  if (reviewsPay(w)) add(() => {
    const n = pendingEditCount(); if (n) out.push({ key: "tedit", n, go: "payroll", tone: "warn", text: `${plural(n, "time edit")} waiting for you to accept or deny.` });
  });
  // Per diem asked for on Pipeline's daily ticket (pipeTime.ts; the owner, 2026-11-18): payroll approves or denies
  if (reviewsPay(w) && seesMoney(w)) add(() => {
    const n = pendingPdAsks(); if (n) out.push({ key: "pdask", n, go: "payroll", tone: "warn", text: `${plural(n, "per diem ask")} from the Pipeline tickets waiting for you to approve or deny.` });
  });

  // Foreman recommendations from the crew board (crewRoster.ts; the owner, 2026-11-16): full access accepts or denies them
  if (w.full) add(() => {
    const n = pendingCrewRecs(); if (n) out.push({ key: "frec", n, go: "crews", tone: "warn", text: `${plural(n, "recommendation")} from the crew board (foremen, people moved in from another area) waiting for you to accept or deny.` });
  });

  // Permits: expedites, new requests to look at, permits about to expire, the ones assigned to you (their areas)
  if (can(w, "permits") || g("permits")) add(() => {
    const p = permitSummary(w, true); // (their own areas, though the page shows every area)
    if (p.rush.count) out.push({ key: "rush", n: p.rush.count, go: "permits", tone: "bad", text: `${plural(p.rush.count, "permit")} marked Expedite.`, set: { pq: { view: "open", stage: "" } } });
    if (p.newReq.count) out.push({ key: "newreq", n: p.newReq.count, go: "permits", tone: "warn", text: `${plural(p.newReq.count, "new permit request")} to look over.` });
    if (p.expSoon) out.push({ key: "expiring", n: p.expSoon, go: "permits", tone: "warn", text: `${plural(p.expSoon, "permit")} expiring in the next 14 days.` });
    if (p.mine.count) out.push({ key: "mine", n: p.mine.count, go: "permits", tone: "info", text: `${plural(p.mine.count, "open permit")} assigned to you.` });
  });

  // Permit Requests: updates on the addresses this person sent in, not seen yet
  if (can(w, "requests") || g("preq")) add(() => {
    const n = (db.prepare("SELECT COUNT(*) AS n FROM permit_alerts WHERE user_id = ? AND seen_at IS NULL").get(w.id) as { n: number }).n;
    if (n) out.push({ key: "preq", n, go: "requests", tone: "info", text: `${plural(n, "update")} on permits you asked for.` });
  });

  // Job Requests: yours waiting on info (Missing Info); the office: requests to enter and info sent back
  if (can(w, "jobrequests") || g("jobreq")) add(() => {
    const miss = (db.prepare("SELECT COUNT(*) AS n FROM job_requests WHERE in_co(subsidiary_id) AND req_by_id = ? AND needs_info = 1 AND status <> 'cancelled'").get(w.id) as { n: number }).n;
    if (miss) out.push({ key: "jrmiss", n: miss, go: "jobrequests", tone: "bad", text: `${plural(miss, "of your job requests", "of your job requests")} marked Missing Info: send what's missing.` });
    if ((unlimited(w) && can(w, "jobs", "edit")) || g("jobreq")) {
      const r = db.prepare("SELECT SUM(status = 'new' AND needs_info = 0) AS n, SUM(info_back = 1) AS b FROM job_requests WHERE in_co(subsidiary_id) AND status <> 'cancelled'").get() as { n: number | null; b: number | null };
      if (r.n) out.push({ key: "jrnew", n: r.n, go: "jobrequests", tone: "warn", text: `${plural(r.n, "job request")} waiting to be entered.` });
      if (r.b) out.push({ key: "jrback", n: r.b, go: "jobrequests", tone: "warn", text: `${plural(r.b, "entered job")} with the missing info sent back.` });
    }
  });

  // Reports emailed to the Document Inbox that wait for a person (Document Inbox, Reports tab)
  if (mayReports(w, true) || g("inbox")) add(() => {
    const r = reportsWaiting();
    if (r.w) out.push({ key: "rep", n: r.w, go: "inbox", tone: "warn", text: `${plural(r.w, "emailed report")} waiting to be loaded.`, set: { inboxTab: "reports" } });
    if (r.f) out.push({ key: "repf", n: r.f, go: "inbox", tone: "bad", text: `${plural(r.f, "emailed report")} couldn't be loaded.`, set: { inboxTab: "reports" } });
  });

  // Document Inbox: documents the reader wasn't sure of (money: invoices and bills)
  if ((can(w, "inbox") || g("inbox")) && seesMoney(w)) add(() => {
    const n = (db.prepare("SELECT COUNT(*) AS n FROM inbox_docs WHERE status = 'review'").get() as { n: number }).n;
    if (n) out.push({ key: "inbox", n, go: "inbox", tone: "warn", text: `${plural(n, "document")} in the Document Inbox waiting for a person.` });
  });

  // Bore Logs: submitted ones to approve (the approvers); ones sent back to you to fix (whoever filled them in)
  if (can(w, "borelogs") || g("bore")) add(() => {
    if ((can(w, "borelogs", "edit") && isBoreApprover(w)) || g("bore")) {
      const n = (db.prepare("SELECT COUNT(*) AS n FROM bore_logs WHERE in_co(subsidiary_id) AND status = 'submitted'").get() as { n: number }).n;
      if (n) out.push({ key: "boreok", n, go: "borelogs", tone: "warn", text: `${plural(n, "bore log")} submitted and waiting for approval.` });
    }
    const back = (db.prepare("SELECT COUNT(*) AS n FROM bore_logs WHERE status = 'draft' AND sent_back IS NOT NULL AND created_by_id = ?").get(w.id) as { n: number }).n;
    if (back) out.push({ key: "boreback", n: back, go: "borelogs", tone: "bad", text: `${plural(back, "bore log")} sent back to you to fix.` });
  });

  // Field Tickets: tickets waiting for approval (Change on Field Tickets, in their reach; fieldTickets.ts)
  if (can(w, "fieldtickets", "edit") || g("ftk")) add(() => {
    const n = ticketsWaiting(w, g("ftk"));
    if (n) out.push({ key: "ftkok", n, go: "fieldtickets", tone: "warn", text: `${plural(n, "field ticket")} waiting for approval.` });
  });

  // Bids: open bids due in the next 7 days (bids are money)
  if ((can(w, "bids") || g("bids")) && seesMoney(w)) add(() => {
    const n = (db.prepare("SELECT COUNT(*) AS n FROM bids WHERE removed_at IS NULL AND status = 'open' AND bid_date BETWEEN ? AND ?").get(today, addDays(today, 7)) as { n: number }).n;
    if (n) out.push({ key: "bids", n, go: "bids", tone: "warn", text: `${plural(n, "bid")} due in the next 7 days.` });
  });

  // OQs: people whose soonest OQ runs out in the next 30 days (the OQ team; everyone's OQs)
  if (can(w, "oq") || g("oq")) add(() => {
    const until = addDays(today, 30), cols = ["atmos", "enterprise", "etc", "oneok", "fusion"];
    const rows = db.prepare(`SELECT ${cols.join(", ")} FROM oq_people WHERE in_sheet = 1`).all() as Record<string, string | null>[];
    const n = rows.filter((r) => cols.some((c) => { const d = String(r[c] || ""); return /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= today && d <= until; })).length;
    if (n) out.push({ key: "oq", n, go: "oq", tone: "warn", text: `${plural(n, "person", "people")} with an OQ running out in the next 30 days.` });
  });

  // Fleet: work orders past their scheduled end, and service Tenna reported overdue (on the last report loaded)
  if (can(w, "fleet") || g("fleet")) add(() => {
    const wo = (db.prepare(`SELECT COUNT(*) AS n FROM fleet_wo o JOIN fleet_assets a ON a.id = o.asset_id WHERE a.designation IS NOT 'Disposed'
      AND COALESCE(o.status, '') <> 'Completed' AND o.completed IS NULL AND o.sched_end IS NOT NULL AND substr(o.sched_end, 1, 10) < ?`).get(today) as { n: number }).n;
    if (wo) out.push({ key: "wo", n: wo, go: "fleet", tone: "warn", text: `${plural(wo, "open work order")} past the scheduled date.` });
    const pm = db.prepare(`SELECT COUNT(*) AS n, MAX(p.day) AS d FROM fleet_pm p JOIN fleet_assets a ON a.id = p.asset_id WHERE a.designation IS NOT 'Disposed' AND p.left_then < 0`).get() as { n: number; d: string | null };
    if (pm.n) out.push({ key: "pm", n: pm.n, go: "fleet", tone: "warn", text: `${plural(pm.n, "service")} overdue on Tenna's service report${pm.d ? ` of ${fmt(pm.d)}` : ""}.` });
  });

  // Safety: incident reports still open; daily audits with follow-up still open (the safety pages, change access)
  if (can(w, "incidents", "edit") || g("safety")) add(() => {
    // as the Incident Reports page: car accidents only for an MVA-only role, or a login held to the Fleet company (incidents.ts mvaOnly)
    const fleet = (db.prepare("SELECT id FROM subsidiaries WHERE name = 'Fleet' COLLATE NOCASE").get() as { id: number } | undefined)?.id;
    const mva = !!w.mvaOnly || (!unlimited(w) && w.company != null && w.company === fleet), n = (db.prepare(`SELECT COUNT(*) AS n FROM incidents WHERE status = 'open'${mva ? ` AND classes LIKE '%"MVA"%'` : ""}`).get() as { n: number }).n;
    if (n) out.push({ key: "inc", n, go: "incidents", tone: "warn", text: `${plural(n, mva ? "car accident report" : "incident report")} still open.` });
  });
  if (can(w, "audits", "edit") || g("safety")) add(() => {
    const n = (db.prepare("SELECT COUNT(*) AS n FROM safety_audits WHERE status = 'open'").get() as { n: number }).n;
    if (n) out.push({ key: "aud", n, go: "audits", tone: "info", text: `${plural(n, "daily safety audit")} with follow-up still open.` });
  });

  // OQs running out this week (or already out) for the people they're over, from the OQs company (superintendents: their areas; foremen:
  // their crew; anyone it's given to: their areas). Opens in the box: each person, then their OQs (oqDue.ts).
  if (AUTO.oqdue.on(w) || g("oqdue")) add(() => {
    const r = oqDueFor(w, lineupAreas, crewOf, g("oqdue") && !AUTO.oqdue.on(w)); if (!r.people.length) return;
    const today = iso(), gone = r.people.filter((p) => p.tasks.some((t) => t.expires < today)).length, n = r.people.length;
    const whose = r.who === "crew" ? (n === 1 ? "person on your crew has" : "people on your crew have") : r.who === "areas" ? (n === 1 ? "person in your areas has" : "people in your areas have") : (n === 1 ? "of your people has" : "of your people have");
    out.push({ key: "oqdue", n, go: "", tone: gone ? "bad" : "warn", text: `${n} ${whose} OQs running out this week${gone ? ` (${gone} already out)` : ""}.` });
  });

  // Legal (routes/legal.ts; the owner, 2026-11-16): only the logins Legal was given to and the Architect; never given or ticked for a role
  if (canLegal(w.id)) add(() => {
    const L = legalAttention(), M = ["", "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const nInj = L.toClassify + L.gaps;
    if (nInj) out.push({ key: "lginj", n: nInj, go: "legalinj", tone: L.gaps ? "warn" : "info", text: [L.toClassify ? `${plural(L.toClassify, "injury case")} to classify (OSHA 300 column)` : "", L.gaps ? `${plural(L.gaps, "case")} the OSHA rule says ${L.gaps === 1 ? "is" : "are"} recordable but ${L.gaps === 1 ? "is" : "are"} marked otherwise` : ""].filter(Boolean).join("; ") + "." });
    if (L.overdue) out.push({ key: "lgca", n: L.overdue, go: "legalca", tone: "bad", text: `${plural(L.overdue, "corrective action")} past ${L.overdue === 1 ? "its" : "their"} due date.` });
    if (L.noProof) out.push({ key: "lgproof", n: L.noProof, go: "legalca", tone: "warn", text: `${plural(L.noProof, "corrective action")} marked done with no proof on file.` });
    if (L.claimsDue) out.push({ key: "lgclaim", n: L.claimsDue, go: "legalclaims", tone: L.claimsLate ? "bad" : "warn", text: `${plural(L.claimsDue, "claim")} with a next date this week${L.claimsLate ? ` (${L.claimsLate} already past)` : ""}.` });
    if (L.hoursMissing.length) out.push({ key: "lghrs", n: L.hoursMissing.length, sig: L.hoursMonth, go: "legalinj", tone: "info", text: `${M[+L.hoursMonth.slice(5)]}'s OSHA hours aren't in yet for ${L.hoursMissing.join(", ")}.` });
  });

  // New job numbers in their areas since they last pressed "Got it" (superintendents; anyone it's given to)
  if (AUTO.newjobs.on(w) || g("newjobs")) add(() => {
    const l = newJobsFor(w); if (!l.length) return;
    const areas = [...new Set(l.map((x) => x.area))].sort();
    out.push({ key: "newjobs", n: l.length, go: "jobs", tone: "info", text: `${plural(l.length, "new job number")} in ${areas.length > 4 ? "your areas" : areas.join(", ")}: ${l.slice(0, 3).map((x) => x.no).join(", ")}${l.length > 3 ? "…" : ""}` });
  });
  return out;
}

attentionRouter.get("/", (req, res) => {
  const w = whoIs(req.user!.id); if (!w) return res.status(401).json({ error: "Account is inactive" });
  const co = requestCompanyName(), hid = new Map((db.prepare("SELECT key, n, sig FROM attention_hidden WHERE user_id = ? AND co = ?").all(w.id, co) as { key: string; n: number; sig: string }[]).map((h) => [h.key, h]));
  const off = offFor(w), items = itemsFor(w).filter((it) => !off.has(catOf(it.key))), seen = new Set<string>(); // (a full-access login's categories switched off)
  for (const it of items) {
    const h = hid.get(it.key); seen.add(it.key); if (!h) continue;
    if (h.sig !== (it.sig ?? "") || it.n > h.n) { db.prepare("DELETE FROM attention_hidden WHERE user_id = ? AND co = ? AND key = ?").run(w.id, co, it.key); continue; } // something new: back it comes
    it.hidden = true;
    if (it.n < h.n) db.prepare("UPDATE attention_hidden SET n = ? WHERE user_id = ? AND co = ? AND key = ?").run(it.n, w.id, co, it.key); // fewer now: the next one in shows it again
  }
  // a hidden line that's gone (nothing waiting any more) is forgotten, so the next time it comes up it shows
  for (const k of hid.keys()) if (!seen.has(k)) db.prepare("DELETE FROM attention_hidden WHERE user_id = ? AND co = ? AND key = ?").run(w.id, co, k);
  res.json({ items });
});
/** A full-access login's categories: each with whether it shows and how many lines it has right now */
attentionRouter.get("/cats", (req, res) => {
  const w = whoIs(req.user!.id); if (!w) return res.status(401).json({ error: "Account is inactive" });
  if (!w.full) return res.status(403).json({ error: "Choosing what shows is for full access" });
  const off = offFor(w), now = itemsFor(w);
  res.json({ cats: ATT_CATS.map((c) => ({ id: c.id, label: c.label, on: !off.has(c.id), now: now.filter((it) => c.keys.includes(it.key)).length })) });
});
attentionRouter.put("/cats", express.json(), (req, res) => {
  const w = whoIs(req.user!.id); if (!w) return res.status(401).json({ error: "Account is inactive" });
  if (!w.full) return res.status(403).json({ error: "Choosing what shows is for full access" });
  const ids = new Set(ATT_CATS.map((c) => c.id)), off = Array.isArray(req.body?.off) ? [...new Set((req.body.off as unknown[]).map(String).filter((x) => ids.has(x)))] : [];
  db.prepare("UPDATE users SET att_off = ? WHERE id = ?").run(off.length ? JSON.stringify(off) : null, w.id);
  res.json({ ok: true, off });
});
/* Giving lines to people: full access only. /people lists the logins (and what each was given); /for/:uid shows one person's
   categories: which come with their access (auto), which were given, and whether they can open the page the lines go to. */
const needFullW = (req: express.Request) => { const w = whoIs(req.user!.id); if (!w) throw Object.assign(new Error("Account is inactive"), { status: 401 }); if (!w.full) throw Object.assign(new Error("Giving lines to people is for full access"), { status: 403 }); return w; };
const send = (res: express.Response, fn: () => unknown) => { try { res.json(fn()); } catch (e) { const er = e as { status?: number; message: string }; res.status(er.status || 500).json({ error: er.status ? er.message : "Something went wrong" }); if (!er.status) console.error("attention:", e); } };
attentionRouter.get("/people", (req, res) => send(res, () => {
  needFullW(req);
  const rows = db.prepare("SELECT id, name, att_give AS g FROM users WHERE active = 1 AND merged_into IS NULL").all() as { id: number; name: string; g: string | null }[];
  return { people: rows.map((r) => { let given: string[] = []; try { const v = JSON.parse(r.g || "[]"); if (Array.isArray(v)) given = v.map(String).filter((x) => AUTO[x]); } catch { /* none */ } return { id: r.id, name: r.name, given }; }) };
}));
attentionRouter.get("/for/:uid", (req, res) => send(res, () => {
  needFullW(req);
  const t = whoIs(Number(req.params.uid)); if (!t) throw Object.assign(new Error("That login isn't active"), { status: 404 });
  const given = givenFor(t.id), byRole = roleGivenFor(t.id), money = seesMoney(t);
  return { name: t.name, full: !!t.full, money, cats: ATT_CATS.map((c) => { const a = AUTO[c.id]; return { id: c.id, label: c.label, auto: !!a?.on(t), role: byRole.has(c.id), given: given.has(c.id), opens: a?.page ? can(t, a.page) : true, page: a?.page ?? "", needMoney: !!a?.money && !money }; }) };
}));
attentionRouter.put("/for/:uid", express.json(), (req, res) => send(res, () => {
  const by = needFullW(req);
  const t = whoIs(Number(req.params.uid)); if (!t) throw Object.assign(new Error("That login isn't active"), { status: 404 });
  if (t.full) throw Object.assign(new Error("Full access already gets every line; they choose what shows themselves"), { status: 400 });
  const money = seesMoney(t), want = Array.isArray(req.body?.given) ? [...new Set((req.body.given as unknown[]).map(String))] : [];
  const keep = want.filter((x) => AUTO[x] && !(AUTO[x].money && !money) && !AUTO[x].on(t)); // (what their access gives already isn't stored)
  const was = [...givenFor(t.id)].filter((x) => AUTO[x]).sort(), now = keep.sort();
  db.prepare("UPDATE users SET att_give = ? WHERE id = ?").run(now.length ? JSON.stringify(now) : null, t.id);
  const name = (id: string) => ATT_CATS.find((c) => c.id === id)?.label ?? id;
  if (was.join() !== now.join()) logAccess({ id: by.id, name: by.name }, t.id, "Needs your attention: lines given", `${was.map(name).join(", ") || "none"} → ${now.map(name).join(", ") || "none"}`);
  return { ok: true, given: now };
}));
/** the categories a role's Notifications column offers (Logins > Roles) */
attentionRouter.get("/role-cats", (req, res) => send(res, () => { needFullW(req); return { cats: roleCats() }; }));
/** the people behind the OQ line, each with their OQs running out (names, customers, tasks and dates only) */
attentionRouter.get("/oqdue", (req, res) => send(res, () => {
  const w = whoIs(req.user!.id); if (!w) throw Object.assign(new Error("Account is inactive"), { status: 401 });
  const auto = AUTO.oqdue.on(w), given = givenFor(w.id).has("oqdue");
  if (!auto && !given) throw Object.assign(new Error("Not for your login"), { status: 403 });
  return oqDueFor(w, lineupAreas, crewOf, given && !auto);
}));
/** the new job numbers behind the line, and "Got it" (they're seen: the line goes until more come in) */
attentionRouter.get("/newjobs", (req, res) => send(res, () => {
  const w = whoIs(req.user!.id); if (!w) throw Object.assign(new Error("Account is inactive"), { status: 401 });
  if (!(w.full || AUTO.newjobs.on(w) || givenFor(w.id).has("newjobs"))) throw Object.assign(new Error("Not for your login"), { status: 403 });
  return { jobs: newJobsFor(w).slice(0, 300).map((j) => ({ no: j.no, desc: j.d, area: j.area, at: j.at, company: j.co || "" })) };
}));
attentionRouter.post("/newjobs/seen", (req, res) => send(res, () => {
  const w = whoIs(req.user!.id); if (!w) throw Object.assign(new Error("Account is inactive"), { status: 401 });
  db.prepare("UPDATE users SET jobs_seen_at = datetime('now') WHERE id = ?").run(w.id); return { ok: true };
}));
/* Phone notifications for new lines (the owner, 2026-11-12: phone push): every 30 minutes from 6 AM to 7 PM Central, each person with a
   device turned on (push.ts) and push_att on gets a notification for each line that's new, grew, or started over (a new payroll week), as
   their own box would show it (their company; their categories; lines they hid stay quiet). users.push_att_state: what was last told
   ({key: [n, sig]}); the first look only notes it, so turning it on doesn't send everything already waiting. */
try { db.exec("ALTER TABLE users ADD COLUMN push_att_state TEXT"); } catch { /* there already */ }
const centralHour = () => Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hourCycle: "h23" }).format(new Date()));
export async function pushAttention(force = false) {
  if (!force) { const h = centralHour(); if (h < 6 || h >= 19) return; }
  const ids = (db.prepare("SELECT DISTINCT s.user_id AS u FROM push_subs s JOIN users u ON u.id = s.user_id WHERE COALESCE(u.push_att, 1) = 1 AND u.active = 1 AND COALESCE(u.login_off, 0) = 0 AND u.merged_into IS NULL").all() as { u: number }[]).map((r) => r.u);
  for (const uid of ids) {
    try {
      const w = whoIs(uid); if (!w) continue;
      const co = unlimited(w) ? null : w.company ?? w.subsidiaryId ?? null, off = offFor(w);
      const hid = db.prepare("SELECT key, MAX(n) AS n FROM attention_hidden WHERE user_id = ? GROUP BY key").all(uid) as { key: string; n: number }[], hidN = new Map(hid.map((h) => [h.key, h.n]));
      const items = inPermitCo(co, () => itemsFor(w)).filter((it) => !off.has(catOf(it.key)) && !(hidN.has(it.key) && it.n <= hidN.get(it.key)!));
      const raw = (db.prepare("SELECT push_att_state AS v FROM users WHERE id = ?").get(uid) as { v: string | null }).v;
      let prev: Record<string, [number, string]> | null = null; try { prev = raw ? JSON.parse(raw) : null; } catch { prev = null; }
      const now: Record<string, [number, string]> = {}; for (const it of items) now[it.key] = [it.n, it.sig ?? ""];
      db.prepare("UPDATE users SET push_att_state = ? WHERE id = ?").run(JSON.stringify(now), uid);
      if (!prev) continue; // (the first look: just note what's there)
      const fresh = items.filter((it) => !prev![it.key] || it.n > prev![it.key][0] || (it.sig ?? "") !== prev![it.key][1]);
      if (!fresh.length) continue;
      await pushTo([uid], fresh.length === 1 ? { title: "Needs your attention", body: fresh[0].text, url: "/?att=1", tag: "att-" + fresh[0].key }
        : { title: `${fresh.length} new things need your attention`, body: fresh.map((x) => "• " + x.text).join("\n"), url: "/?att=1", tag: "att" });
    } catch (e) { console.error("attention push:", e); }
  }
}
export function startAttentionPush() { setTimeout(() => void pushAttention(), 2 * 60e3).unref?.(); setInterval(() => void pushAttention(), 30 * 60e3).unref(); }
/** Hide a line ({key, n, sig} as the box showed it), or show it again ({key, show: true}) */
attentionRouter.post("/hide", express.json(), (req, res) => {
  const w = whoIs(req.user!.id); if (!w) return res.status(401).json({ error: "Account is inactive" });
  const key = String(req.body?.key ?? "").slice(0, 40), co = requestCompanyName();
  if (!/^[a-z]+$/i.test(key)) return res.status(400).json({ error: "Which line?" });
  if (req.body?.show === true) db.prepare("DELETE FROM attention_hidden WHERE user_id = ? AND co = ? AND key = ?").run(w.id, co, key);
  else {
    const n = Math.max(0, Math.floor(Number(req.body?.n) || 0)), sig = String(req.body?.sig ?? "").slice(0, 40);
    db.prepare("INSERT INTO attention_hidden (user_id, co, key, n, sig) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, co, key) DO UPDATE SET n = excluded.n, sig = excluded.sig, at = datetime('now')").run(w.id, co, key, n, sig);
  }
  res.json({ ok: true });
});
