import express, { Router } from "express";
import { db } from "../db";
import { whoIs, can, unlimited, seesMoney, Who, requestCompanyName } from "../access";
import { approvalNeeds } from "./approval";
import { permitSummary } from "./permits";
import { isBoreApprover } from "./boreLogs";
import { addDays } from "../shared";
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
  { id: "payroll", label: "Payroll approval", keys: ["approval"] },
  { id: "permits", label: "Permits: expedite, new requests, expiring, assigned to me", keys: ["rush", "newreq", "expiring", "mine"] },
  { id: "preq", label: "Updates on permits I asked for", keys: ["preq"] },
  { id: "jobreq", label: "Job requests", keys: ["jrmiss", "jrnew", "jrback"] },
  { id: "inbox", label: "Document Inbox and emailed reports", keys: ["rep", "repf", "inbox"] },
  { id: "bore", label: "Bore logs to approve or fix", keys: ["boreok", "boreback"] },
  { id: "bids", label: "Bids due this week", keys: ["bids"] },
  { id: "oq", label: "OQs running out", keys: ["oq"] },
  { id: "fleet", label: "Fleet: work orders and services overdue", keys: ["wo", "pm"] },
  { id: "safety", label: "Safety: open incident reports and audits", keys: ["inc", "aud"] },
];
const catOf = (key: string) => ATT_CATS.find((c) => c.keys.includes(key))?.id ?? "";
const offFor = (w: Who) => { if (!w.full) return new Set<string>(); try { const v = JSON.parse((db.prepare("SELECT att_off AS v FROM users WHERE id = ?").get(w.id) as { v: string | null } | undefined)?.v || "[]"); return new Set<string>(Array.isArray(v) ? v.map(String) : []); } catch { return new Set<string>(); } };
const iso = () => new Date().toISOString().slice(0, 10);
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const fmt = (d: string) => { const [y, m, dd] = d.split("-"); return `${+m}/${+dd}`; };

function itemsFor(w: Who): Item[] {
  const out: Item[] = [], today = iso(), add = (fn: () => void) => { try { fn(); } catch (e) { console.error("attention:", e); } };

  // Payroll Approval: last week's areas not approved yet (change access: the ones who approve)
  if (can(w, "approval", "edit")) add(() => {
    const a = approvalNeeds(w); if (!a.open.length) return;
    const many = a.open.length > 4 ? plural(a.open.length, "area") : a.open.join(", ");
    out.push({ key: "approval", n: a.open.length, sig: a.week, go: "approval", tone: "bad",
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

  // Reports emailed to the Document Inbox that wait for a person (Document Inbox, Reports tab)
  if (mayReports(w, true)) add(() => {
    const r = reportsWaiting();
    if (r.w) out.push({ key: "rep", n: r.w, go: "inbox", tone: "warn", text: `${plural(r.w, "emailed report")} waiting to be loaded.`, set: { inboxTab: "reports" } });
    if (r.f) out.push({ key: "repf", n: r.f, go: "inbox", tone: "bad", text: `${plural(r.f, "emailed report")} couldn't be loaded.`, set: { inboxTab: "reports" } });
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
