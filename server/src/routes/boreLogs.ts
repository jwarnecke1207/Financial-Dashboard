import express, { Router, Request } from "express";
import PDFDocument from "pdfkit";
import { PDFDocument as PdfLib } from "pdf-lib";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { db, dataDir } from "../db";
import { findJobs } from "../jobSearch";
import { whoIs, can, unlimited, deniedMessage, requestCompanyName, Who, allAreas } from "../access";
import { addDocRoutes, DocError } from "../docFiles";
import Anthropic from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import { canInvoice, billedBoreLogs } from "./invoices";

/*
  Bore Logs (the user asked 2026-11-06: "We have a drilling team that inputs logs formatted like this. On Poly Distribution, I would like an
  option on the menu for Bore Logs and have them be able to do this on the dashboard instead of by hand"). One row per bore, laid out like
  the paper Bobcat BORE LOG: foreman, address, city, project #, job #, leak #, bore #, machine, footage, soil, size; then each rod's depth
  (in.), S.S. and address; then print name, title, signature, date and comments.
  Its own access page (Bore Logs). A log belongs to the company it was made in (Poly Distribution). It can be saved and added to while the
  bore is going (a draft); Submit signs it and locks it: after that only a full-access login changes it, and it's voided, never erased.
*/
export const boreLogsRouter = Router();

db.exec(`
  CREATE TABLE IF NOT EXISTS bore_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subsidiary_id INTEGER,
    log_date TEXT, foreman TEXT, foreman_emp_no TEXT, project_no TEXT, job_no TEXT, leak_no TEXT, address TEXT, city TEXT,
    bore_no TEXT, machine TEXT, footage TEXT, soil TEXT, size TEXT,
    rods TEXT NOT NULL DEFAULT '[]',             -- [{d: depth in inches, s: S.S., a: address}], rod 1 first
    print_name TEXT, title TEXT, signature TEXT, comments TEXT,
    status TEXT NOT NULL DEFAULT 'draft',        -- draft, submitted, void
    created_by TEXT, created_by_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_by TEXT, updated_at TEXT, submitted_by TEXT, submitted_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_bore_logs_co ON bore_logs(subsidiary_id, log_date);
  CREATE TABLE IF NOT EXISTS bore_log_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bore_log_id INTEGER NOT NULL REFERENCES bore_logs(id),
    name TEXT NOT NULL, stored TEXT NOT NULL, size INTEGER NOT NULL,
    uploaded_by TEXT, uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
    removed_at TEXT, removed_by TEXT
  );
`);

/* approval (the user asked 2026-11-09: "the bore superintendent needs to be able to approve and edit the bore logs. So when one of the DRL
   foremen enters their bore log, it needs to be approved by the bore super"): draft -> submitted (signed by the foreman: waiting for
   approval) -> approved by a Bore Superintendent (the position on Logins) or full access, who can also change it, void it or send it back
   to the foreman (back to a draft, with what to fix). Logs submitted before approvals started count as approved (once, meta). */
for (const c of ["approved_by TEXT", "approved_at TEXT", "sent_back TEXT"]) { try { db.exec(`ALTER TABLE bore_logs ADD COLUMN ${c}`); } catch { /* already there */ } }
(function approvedBefore() {
  if (db.prepare("SELECT 1 AS x FROM meta WHERE key = 'bore_approval_start'").get()) return;
  const n = Number(db.prepare("UPDATE bore_logs SET status = 'approved', approved_by = 'Before approvals started', approved_at = submitted_at WHERE status = 'submitted'").run().changes);
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('bore_approval_start', ?)").run(JSON.stringify({ at: new Date().toISOString(), approved: n }));
  console.log(`Bore logs: approvals started; ${n} logs already submitted count as approved`);
})();
/** the Bore Superintendent position (or full access): approves, changes and sends back submitted bore logs */
export const isBoreApprover = (w: Who) => w.full || !!db.prepare("SELECT 1 AS x FROM user_positions up JOIN access_positions p ON p.id = up.pos_id WHERE up.user_id = ? AND lower(p.name) = 'bore superintendent'").get(w.id);
const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof DocError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const who = (req: Request, edit = false): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new DocError(401, "Account is inactive");
  if (!can(w, "borelogs", edit ? "edit" : "view")) throw new DocError(403, deniedMessage("borelogs", edit ? "edit" : "view"));
  return w;
};
const coId = (name: string) => (name ? (db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(name) as { id: number } | undefined)?.id ?? null : null);
const POLY = coId("Poly Distribution");
/** the company this login's bore logs are held to: a login held to a company, always its own; otherwise the page's (null: every company) */
const coOf = (w: Who): number | null => (unlimited(w) ? (/^oqs$/i.test(requestCompanyName()) ? null : coId(requestCompanyName())) : w.company ?? w.subsidiaryId ?? -1);
const inCo = (w: Who, sid: number | null) => { const c = coOf(w); return c == null || c === sid; };
const str = (v: unknown, n = 200) => (v == null ? "" : String(v)).replace(/[ \t]+/g, " ").trim().slice(0, n);
const sig = (v: unknown) => (typeof v === "string" && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(v) && v.length < 200_000 ? v : null);
const MAX_RODS = 300;

function clean(b: Record<string, any>) {
  const date = str(b.log_date, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new DocError(400, "Enter the date");
  const rods = (Array.isArray(b.rods) ? b.rods : []).slice(0, MAX_RODS).map((r: any) => ({ d: str(r?.d, 12), s: str(r?.s, 20), a: str(r?.a, 120) }));
  while (rods.length && !rods[rods.length - 1].d && !rods[rods.length - 1].s && !rods[rods.length - 1].a) rods.pop(); // empty rods at the end
  const t = (k: string, n = 120) => str(b[k], n) || null;
  return {
    log_date: date, foreman: t("foreman"), foreman_emp_no: t("foreman_emp_no", 20), project_no: t("project_no", 60), job_no: t("job_no", 60), leak_no: t("leak_no", 60),
    address: t("address", 200), city: t("city", 80), bore_no: t("bore_no", 30), machine: t("machine", 60), footage: t("footage", 30), soil: t("soil", 60), size: t("size", 30),
    rods: JSON.stringify(rods), print_name: t("print_name"), title: t("title", 60), signature: sig(b.signature), comments: t("comments", 3000),
  };
}

/* ---- the PRE-BORE CHECKLIST (the user asked 2026-11-09: "the drilling foreman needs to fill this out before entering a bore log... If it
   is not attached, make them fill it out before they can submit and save"; the paper form "Pre_Bore_Check_List new.docx"). Every new bore
   log carries one: bore info, what the bore is for and the pipe size, Q1 (walked the job), the utilities crossed, Q2 (potholed), Q3 (24 in.
   clearance), Q4 (can see the rod pass, when Q3 is No), and both foremen's sign-off (on screen, or on the paper that's attached). A No
   means STOP - DO NOT DRILL: the log can only go on once they tick that their supervisor cleared it. ---- */
try { db.exec("ALTER TABLE bore_logs ADD COLUMN prebore TEXT"); } catch { /* already there */ }
export const PB_UTILS = ["Gas Main", "Gas Service", "Water Main", "Water Service", "Sewer Main", "Sewer Service", "Fiber", "Electric", "Storm Drain", "Drops"];
export function cleanPrebore(v: any, by: string) {
  if (!v || typeof v !== "object") throw new DocError(400, "Fill in the pre-bore checklist first");
  const t = (k: string, n = 120) => str(v[k], n), yn = (k: string) => (/^y/i.test(str(v[k])) ? "yes" : /^n/i.test(str(v[k])) ? "no" : "");
  const date = /^\d{4}-\d{2}-\d{2}$/.test(t("date", 10)) ? t("date", 10) : "";
  const o: Record<string, any> = {
    bore_foreman: t("bore_foreman"), crew_foreman: t("crew_foreman"), date, job_no: t("job_no", 60), address: t("address", 200),
    purpose: v.purpose === "service" || v.purpose === "main" ? v.purpose : "", pipe_size: t("pipe_size", 40), q1: yn("q1"),
    utilities: (Array.isArray(v.utilities) ? v.utilities : []).map(String).filter((u: string) => PB_UTILS.includes(u)), other: t("other", 200),
    q2: yn("q2"), q3: yn("q3"), q4: "", bore_print: t("bore_print") || t("bore_foreman"), crew_print: t("crew_print") || t("crew_foreman"),
    sig_bore: sig(v.sig_bore), sig_crew: sig(v.sig_crew), paper: v.paper === true, cleared: v.cleared === true,
  };
  if (o.q3 === "no") o.q4 = yn("q4");
  const miss: string[] = [];
  if (!o.bore_foreman) miss.push("bore foreman"); if (!o.crew_foreman) miss.push("crew foreman"); if (!o.date) miss.push("date");
  if (!o.purpose) miss.push("what the bore is for"); if (!o.pipe_size) miss.push("pipe size");
  for (const k of ["q1", "q2", "q3"]) if (!o[k]) miss.push(`question ${k.slice(1)}`); if (o.q3 === "no" && !o.q4) miss.push("question 4");
  if (!o.paper) { if (!o.sig_bore) miss.push("the bore foreman's signature"); if (!o.sig_crew) miss.push("the crew foreman's signature"); }
  if (miss.length) throw new DocError(400, `Finish the pre-bore checklist: ${miss.join(", ")}`);
  o.stop = o.q1 === "no" || o.q2 === "no" || (o.q3 === "no" && o.q4 === "no");
  if (o.stop && !o.cleared) throw new DocError(400, "STOP - DO NOT DRILL: a checklist answer is No. Have the gas crew spot any missing utilities and contact your supervisor; tick that your supervisor cleared the bore to go on.");
  o.by = by; o.at = new Date().toISOString();
  return o;
}
/* one checklist for several bores (the owner, 2026-11-10: "if they are importing more than one bore to the same job on the same day, they only
   need one pre bore checklist"): a new bore log (or one without a checklist) can take the checklist of another bore log on the same job and
   the same day ({ prebore: { from: id } }); it's copied from that log here, marked shared_from */
const jobKey = (v: unknown) => String(v ?? "").trim().toUpperCase().replace(/\s+/g, "");
function sharedPrebore(w: Who, from: number, o: { job_no?: unknown; log_date?: unknown }) {
  const src = getLog(w, from);
  if (src.status === "void") throw new DocError(400, `Bore log #${from} was voided; fill in a new checklist`);
  const pb = src.prebore ? JSON.parse(src.prebore) : null; if (!pb) throw new DocError(400, `Bore log #${from} has no pre-bore checklist to share`);
  if (jobKey(o.job_no) !== jobKey(src.job_no) || String(o.log_date ?? "") !== String(src.log_date ?? ""))
    throw new DocError(400, `The checklist on bore log #${from} is for job ${src.job_no || "(none)"} on ${src.log_date || "(no date)"}. One checklist only covers bores on the same job the same day: put the job # and date back, or fill in a new checklist.`);
  return { ...pb, shared_from: pb.shared_from || from, shared_bore: pb.shared_from ? pb.shared_bore : src.bore_no || "", shared_by: w.name, shared_at: new Date().toISOString() };
}
const parse = (r: Record<string, any>): Record<string, any> => ({ ...r, rods: JSON.parse(r.rods || "[]"), prebore: r.prebore ? JSON.parse(r.prebore) : null });
/** a DRL foreman sees only the bore logs they entered (the user asked 2026-11-09: "for someone who has DRL and FOR tags, they should only be
    able to see the bore logs that they enter"): rank FOR (Employees) with DRL in their job codes or areas; full access is never held to it */
export const ownBoreLogsOnly = (w: Who) => !w.full && allAreas(w) && !isBoreApprover(w) && String((db.prepare("SELECT rank FROM users WHERE id = ?").get(w.id) as { rank: string | null } | undefined)?.rank || "").trim().toUpperCase() === "FOR";
const getLog = (w: Who, id: number) => {
  const r = db.prepare("SELECT * FROM bore_logs WHERE id = ?").get(id) as Record<string, any> | undefined;
  if (!r || !inCo(w, r.subsidiary_id) || (ownBoreLogsOnly(w) && r.created_by_id !== w.id)) throw new DocError(404, "Bore log not found");
  return r;
};

/** the bore logs in this company (signatures left out of the list), and their documents */
boreLogsRouter.get("/", handle((req) => {
  const w = who(req), c = coOf(w);
  const own = ownBoreLogsOnly(w);
  const logs = (db.prepare("SELECT * FROM bore_logs WHERE (? IS NULL OR subsidiary_id = ?) ORDER BY log_date DESC, id DESC").all(c, c) as Record<string, any>[])
    .filter((r) => !own || r.created_by_id === w.id).map((r) => { const x = parse(r); return { ...x, signature: !!x.signature, prebore: x.prebore ? { stop: !!x.prebore.stop, paper: !!x.prebore.paper, shared: x.prebore.shared_from || 0 } : null }; }) as Record<string, any>[];
  const ids = new Set(logs.map((l) => l.id));
  const files = (db.prepare("SELECT id, bore_log_id AS b, name, size, uploaded_by AS by, uploaded_at AS at FROM bore_log_files WHERE removed_at IS NULL ORDER BY id").all() as { b: number }[]).filter((f) => ids.has(f.b));
  // the logins with Invoices also see which invoice bills each log (the owner asked 2026-11-06 to cross reference them)
  const billed = canInvoice(w.id) ? Object.fromEntries([...billedBoreLogs()].filter(([id]) => ids.has(id))) : null;
  return { logs, files, edit: can(w, "borelogs", "edit"), full: w.full, reader: boreReaderOn(), billed, own, approver: can(w, "borelogs", "edit") && isBoreApprover(w) };
}));
boreLogsRouter.get("/:id(\\d+)", handle((req) => parse(getLog(who(req), Number(req.params.id)))));
boreLogsRouter.get("/jobs", handle((req) => { who(req); return findJobs(str(req.query.q, 80)); }));
/** the foreman: anyone current, by name or employee # */
boreLogsRouter.get("/people", handle((req) => {
  who(req);
  const q = str(req.query.q, 60); if (!q) return [];
  return /^\d+$/.test(q)
    ? db.prepare("SELECT u.id, u.name, u.external_id AS ext, u.rank, s.name AS comp FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id WHERE u.merged_into IS NULL AND u.active = 1 AND u.external_id LIKE ? ORDER BY u.external_id = ? DESC LIMIT 12").all(q + "%", q)
    : db.prepare("SELECT u.id, u.name, u.external_id AS ext, u.rank, s.name AS comp FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id WHERE u.merged_into IS NULL AND u.active = 1 AND u.name LIKE ? ORDER BY u.name LIMIT 12").all(`%${q}%`);
}));

/** a new bore log (submit: true signs and locks it; otherwise it's saved to keep adding to) */
boreLogsRouter.post("/", express.json({ limit: "4mb" }), handle((req) => {
  const w = who(req, true), o: Record<string, string | number | null> = clean(req.body ?? {}), submit = req.body?.submit === true;
  const from = Number(req.body?.prebore?.from) || 0; // the checklist of another bore on this job today
  o.prebore = JSON.stringify(from ? sharedPrebore(w, from, o) : cleanPrebore(req.body?.prebore, w.name)); // the pre-bore checklist comes first
  if (submit && !o.signature) throw new DocError(400, "Sign it before you submit it");
  o.subsidiary_id = coOf(w) ?? POLY; o.created_by_id = w.id; o.status = submit ? "submitted" : "draft";
  if (submit) { o.submitted_by = w.name; }
  const cols = Object.keys(o);
  const r = db.prepare(`INSERT INTO bore_logs (${cols.join(", ")}, created_by, updated_by, updated_at${submit ? ", submitted_at" : ""}) VALUES (${cols.map(() => "?").join(", ")}, ?, ?, datetime('now')${submit ? ", datetime('now')" : ""})`)
    .run(...cols.map((k) => o[k]), w.name, w.name);
  fileBoreLogSoon(Number(r.lastInsertRowid), w.name);
  return { ok: true, id: Number(r.lastInsertRowid) };
}));
/** change one: a draft, anyone with Change on Bore Logs; a submitted or approved one, the bore superintendent or full access */
boreLogsRouter.put("/:id(\\d+)", express.json({ limit: "4mb" }), handle((req) => {
  const w = who(req, true), id = Number(req.params.id), cur = getLog(w, id), submit = req.body?.submit === true;
  if (cur.status === "void") throw new DocError(403, "This bore log was voided. Bring it back first.");
  if (cur.status !== "draft" && !isBoreApprover(w)) throw new DocError(403, "This bore log was submitted. Only the bore superintendent (or an admin) can change it now.");
  const o: Record<string, string | null> = clean(req.body ?? {});
  if (submit && !o.signature) throw new DocError(400, "Sign it before you submit it");
  const cols = Object.keys(o);
  db.prepare(`UPDATE bore_logs SET ${cols.map((k) => `${k} = ?`).join(", ")}, updated_by = ?, updated_at = datetime('now')${submit && cur.status === "draft" ? ", status = 'submitted', submitted_by = ?, submitted_at = datetime('now')" : ""} WHERE id = ?`)
    .run(...cols.map((k) => o[k]), w.name, ...(submit && cur.status === "draft" ? [w.name] : []), id);
  if (submit && cur.status === "draft") db.prepare("UPDATE bore_logs SET sent_back = NULL WHERE id = ?").run(id);
  fileBoreLogSoon(id, w.name);
  return { ok: true };
}));
/** fill in or change a saved log's pre-bore checklist: while it's a draft, or the bore superintendent / full access */
boreLogsRouter.put("/:id(\\d+)/prebore", express.json({ limit: "2mb" }), handle((req) => {
  const w = who(req, true), id = Number(req.params.id), cur = getLog(w, id);
  if (cur.status === "void" || (cur.status !== "draft" && !isBoreApprover(w))) throw new DocError(403, "This bore log was submitted. Only the bore superintendent (or an admin) can change it now.");
  const from = Number(req.body?.prebore?.from) || 0;
  if (from === id) throw new DocError(400, "Pick another bore log's checklist");
  db.prepare("UPDATE bore_logs SET prebore = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify(from ? sharedPrebore(w, from, cur) : cleanPrebore(req.body?.prebore, w.name)), w.name, id);
  fileBoreLogSoon(id, w.name);
  return { ok: true };
}));
/** approve a submitted bore log (the bore superintendent or full access) */
boreLogsRouter.post("/:id(\\d+)/approve", handle((req) => {
  const w = who(req, true), id = Number(req.params.id), cur = getLog(w, id);
  if (!isBoreApprover(w)) throw new DocError(403, "Only the bore superintendent (or an admin) approves bore logs.");
  if (cur.status !== "submitted") throw new DocError(409, cur.status === "approved" ? "It's already approved" : "Only a signed and submitted bore log can be approved");
  db.prepare("UPDATE bore_logs SET status = 'approved', approved_by = ?, approved_at = datetime('now'), updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(w.name, w.name, id);
  fileBoreLogSoon(id, w.name);
  return { ok: true };
}));
/** void a log entered by mistake, bring it back, or send it back to the foreman to fix (the bore superintendent or full access) */
boreLogsRouter.post("/:id(\\d+)/status", express.json(), handle((req) => {
  const w = who(req, true), id = Number(req.params.id), cur = getLog(w, id), s = String(req.body?.status), appr = isBoreApprover(w);
  if (!appr && !(cur.status === "draft" && s === "void")) throw new DocError(403, "Only the bore superintendent (or an admin) can void, bring back or send back a submitted bore log.");
  if (s === "sendback") {
    if (cur.status !== "submitted" && cur.status !== "approved") throw new DocError(409, "Only a submitted bore log can be sent back");
    const why = String(req.body?.note ?? "").replace(/\s+/g, " ").trim().slice(0, 500);
    db.prepare("UPDATE bore_logs SET status = 'draft', submitted_by = NULL, submitted_at = NULL, approved_by = NULL, approved_at = NULL, sent_back = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
      .run(`Sent back by ${w.name} on ${new Date().toISOString().slice(0, 10)}${why ? ": " + why : ""}`, w.name, id);
    fileBoreLogSoon(id, w.name);
    return { ok: true };
  }
  if (s !== "void" && s !== "back") throw new DocError(400, "Unknown status");
  const to = s === "void" ? "void" : cur.approved_at ? "approved" : cur.submitted_at ? "submitted" : "draft";
  db.prepare("UPDATE bore_logs SET status = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(to, w.name, id);
  fileBoreLogSoon(id, w.name);
  return { ok: true };
}));

/* photos and documents (a photo of a paper log, the site): seen with the page; added while it's a draft, by full access, or for a day by
   whoever made it; removed by full access only */
const docWho = (req: Request, edit = false, id?: number, act?: string): Who => {
  const w = who(req, false);
  if (id != null) getLog(w, id);
  if (!edit) return w;
  if (w.full || (can(w, "borelogs", "edit") && isBoreApprover(w))) return w;
  if (act === "upload" && id != null && can(w, "borelogs", "edit")) {
    const r = db.prepare("SELECT status, created_by_id AS c, created_at AS at FROM bore_logs WHERE id = ?").get(id) as { status: string; c: number; at: string } | undefined;
    if (r && (r.status === "draft" || (r.c === w.id && Date.parse(r.at.replace(" ", "T") + "Z") > Date.now() - 864e5))) return w;
  }
  throw new DocError(403, act === "remove" ? "Only an admin can remove a document from a bore log." : "This bore log was submitted. Only an admin can add to it now.");
};
const docsOf = addDocRoutes(boreLogsRouter, { table: "bore_log_files", fk: "bore_log_id", parent: "bore_logs", folder: "bore-files", who: docWho, after: (id, by) => fileBoreLogSoon(id, by) });

/* ---- reading a paper bore log (the user asked 2026-11-06: "an add file/pic of bore log function where it will read the paper one"): a photo or
   a scanned PDF of the handwritten BORE LOG goes to Claude, which reads it into the form's fields. Nothing is saved here: the page opens a
   new bore log filled in with what was read, for the foreman to check, sign and save, with the picture kept on it. Needs ANTHROPIC_API_KEY
   on the server (set with azure\set-secret.ps1); without it the button isn't shown. ---- */
export const boreReaderOn = () => !!process.env.ANTHROPIC_API_KEY;
const READ_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["page_kind", "checklist", "foreman", "address", "city", "project_no", "job_no", "leak_no", "bore_no", "machine", "footage", "soil", "size", "print_name", "title", "date", "comments", "rods", "unsure"],
  properties: {
    foreman: { type: "string" }, address: { type: "string" }, city: { type: "string" }, project_no: { type: "string" }, job_no: { type: "string" }, leak_no: { type: "string" },
    bore_no: { type: "string" }, machine: { type: "string" }, footage: { type: "string" }, soil: { type: "string" }, size: { type: "string" },
    print_name: { type: "string" }, title: { type: "string" },
    date: { type: "string", description: "YYYY-MM-DD, or empty when there's no date" },
    comments: { type: "string" },
    rods: { type: "array", description: "only rods with something written on their row", items: { type: "object", additionalProperties: false, required: ["rod", "depth", "ss", "address"],
      properties: { rod: { type: "integer" }, depth: { type: "string", description: "the number of inches only, e.g. 48" }, ss: { type: "string" }, address: { type: "string" } } } },
    unsure: { type: "array", items: { type: "string" }, description: "short notes on anything hard to read or guessed, e.g. 'rod 3 depth could be 46 or 48'" },
    page_kind: { type: "string", enum: ["bore_log", "checklist", "both"], description: "what the picture shows: the BORE LOG form, the PRE-BORE CHECKLIST form, or both" },
    checklist: { type: "object", additionalProperties: false, description: "the PRE-BORE CHECKLIST, when it's in the picture (all empty when it isn't)",
      required: ["bore_foreman", "crew_foreman", "date", "job_no", "address", "purpose", "pipe_size", "q1", "utilities", "other", "q2", "q3", "q4", "bore_print", "crew_print", "signed_bore", "signed_crew"],
      properties: {
        bore_foreman: { type: "string" }, crew_foreman: { type: "string" }, date: { type: "string", description: "YYYY-MM-DD or empty" }, job_no: { type: "string" }, address: { type: "string" },
        purpose: { type: "string", enum: ["service", "main", ""], description: "the box ticked: replacing / installing a gas service, or a gas main" }, pipe_size: { type: "string" },
        q1: { type: "string", enum: ["yes", "no", ""] }, q2: { type: "string", enum: ["yes", "no", ""] }, q3: { type: "string", enum: ["yes", "no", ""] }, q4: { type: "string", enum: ["yes", "no", ""] },
        utilities: { type: "array", items: { type: "string", enum: ["Gas Main", "Gas Service", "Water Main", "Water Service", "Sewer Main", "Sewer Service", "Fiber", "Electric", "Storm Drain", "Drops"] }, description: "the utilities boxes ticked" },
        other: { type: "string" }, bore_print: { type: "string", description: "Bore Foreman print name in the sign-off" }, crew_print: { type: "string", description: "Crew Foreman print name in the sign-off" },
        signed_bore: { type: "boolean", description: "the Bore Foreman signature line has a signature" }, signed_crew: { type: "boolean", description: "the Crew Foreman signature line has a signature" },
      } },
  },
} as const;
const READ_PROMPT = `This is a Bobcat Contracting "BORE LOG": a paper form a horizontal-drilling foreman fills in by hand for one bore.
At the top: Foreman, Address, City/Town, Project #, Job #, Leak #, and on the right Bore #, Machine (e.g. 10x15), Footage (e.g. 42 ft), Soil (e.g. Dirt) and Size (e.g. 3/4 in).
Then a grid of rods numbered 1-75 in three columns of 25, each with Depth (In.), S.S. (sanitary sewer) and Address.
At the bottom: Print Name, Signature, Title, Date and Comments.
Read what is handwritten into the fields. Copy what is written; don't invent anything, and leave a field empty when nothing is written there.
Job numbers look like D06-00005 or 01-D06-00005. Give depths as the number only (48, not 48"). Dates are usually written like 10-27-26 (month-day-year, 2000s).
List rods only when something is written on their row, with their rod number. In "unsure", note anything you had to guess.
The picture may instead (or also) be the PRE-BORE CHECKLIST: Bore Foreman, Crew Foreman, Date, Job #, Address; what the bore is for (gas service or gas main) and the pipe size;
question 1 (walked the job), the utilities being crossed (tick boxes), questions 2-4 (Yes / No boxes), and the sign-off. Say which in page_kind and fill "checklist" from it
(leave every checklist field empty when it isn't in the picture; leave the bore log fields empty when only the checklist is).`;
type BoreRead = { foreman: string; address: string; city: string; project_no: string; job_no: string; leak_no: string; bore_no: string; machine: string; footage: string; soil: string; size: string;
  print_name: string; title: string; date: string; comments: string; rods: { rod: number; depth: string; ss: string; address: string }[]; unsure: string[];
  page_kind: "bore_log" | "checklist" | "both"; checklist: Record<string, any> };
const kindOf = (b: Buffer) => b.subarray(0, 4).toString("latin1") === "%PDF" ? "application/pdf" : b[0] === 0xff && b[1] === 0xd8 ? "image/jpeg" : b.subarray(1, 4).toString("latin1") === "PNG" ? "image/png"
  : b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" ? "image/webp" : b.subarray(0, 3).toString("latin1") === "GIF" ? "image/gif" : "";
/* a PDF with several pages, each its own paper bore log (the user asked 2026-11-09: "each page read as a different bore log... approve the
   first one, hit next and then approve the second one"): split into one PDF per page for the page to read and file one by one */
boreLogsRouter.post("/split", express.raw({ type: () => true, limit: "40mb" }), async (req, res) => {
  try {
    who(req, true);
    const buf = req.body as Buffer; if (!Buffer.isBuffer(buf) || kindOf(buf) !== "application/pdf") throw new DocError(400, "That isn't a PDF");
    const src = await PdfLib.load(buf, { ignoreEncryption: true }), n = src.getPageCount();
    if (n <= 1) return res.json({ pages: n });
    if (n > 60) throw new DocError(400, "That PDF has more than 60 pages. Split it into smaller ones first.");
    const parts: string[] = [];
    for (let i = 0; i < n; i++) { const o = await PdfLib.create(); const [p] = await o.copyPages(src, [i]); o.addPage(p); parts.push(Buffer.from(await o.save()).toString("base64")); }
    res.json({ pages: n, parts });
  } catch (e) {
    if (e instanceof DocError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(400).json({ error: "That PDF couldn't be opened" });
  }
});
boreLogsRouter.post("/read", express.raw({ type: () => true, limit: "20mb" }), async (req, res) => {
  try {
    who(req, true);
    if (!boreReaderOn()) throw new DocError(503, "Reading paper bore logs isn't turned on yet (the server needs its Anthropic key).");
    const buf = req.body as Buffer; if (!Buffer.isBuffer(buf) || !buf.length) throw new DocError(400, "Pick a photo or PDF of the bore log");
    const media = kindOf(buf); if (!media) throw new DocError(400, "That file isn't a photo (JPG, PNG) or a PDF");
    const client = new Anthropic();
    const file: Anthropic.Beta.Messages.BetaContentBlockParam = media === "application/pdf"
      ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: buf.toString("base64") } }
      : { type: "image", source: { type: "base64", media_type: media as "image/jpeg" | "image/png" | "image/webp" | "image/gif", data: buf.toString("base64") } };
    const msg = await client.beta.messages.parse({
      model: process.env.BORE_MODEL || "claude-opus-5-5", max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"], fallbacks: "default", // if the model declines, the API retries on its default fallback
      output_config: { format: jsonSchemaOutputFormat(READ_SCHEMA) },
      messages: [{ role: "user", content: [file, { type: "text", text: READ_PROMPT }] }],
    });
    if (msg.stop_reason === "refusal") throw new DocError(422, "That picture couldn't be read. Fill the bore log in by hand.");
    if (msg.stop_reason === "max_tokens") throw new DocError(422, "That bore log was too long to read in one go. Fill it in by hand.");
    const r = msg.parsed_output as BoreRead | null; if (!r) throw new DocError(422, "That picture couldn't be read. Try a clearer, straight-on photo.");
    // the job: the paper's "D06-00005" is the dashboard's 01-D06-00005
    let job = r.job_no.trim().toUpperCase().replace(/\s+/g, "");
    if (job) { const hit = findJobs(job, 5).find((j) => j.job === job || j.job.endsWith("-" + job) || j.job.endsWith(job)); if (hit) job = hit.job; }
    const iso = /^\d{4}-\d{2}-\d{2}$/.test(r.date) && !isNaN(Date.parse(r.date)) ? r.date : "";
    /* a date that looks misread (the user, 2026-11-09: a log saved with a wrong year disappeared from the 2026 list): older than 60 days or
       in the future gets a note to check it */
    const ageDays = iso ? (Date.now() - Date.parse(iso + "T12:00:00Z")) / 864e5 : 0;
    if (iso && (ageDays > 60 || ageDays < -2)) r.unsure.unshift(`Check the date: it was read as ${+iso.slice(5, 7)}/${+iso.slice(8, 10)}/${iso.slice(0, 4)}`);
    const rods: { d: string; s: string; a: string }[] = [];
    for (const x of r.rods) { const n = Math.round(Number(x.rod)); if (n >= 1 && n <= MAX_RODS) rods[n - 1] = { d: String(x.depth || "").replace(/[^\d.]/g, ""), s: x.ss || "", a: x.address || "" }; }
    for (let i = 0; i < rods.length; i++) if (!rods[i]) rods[i] = { d: "", s: "", a: "" };
    console.log(`Bore log read: ${rods.length} rods, ${msg.usage.input_tokens} in / ${msg.usage.output_tokens} out tokens (${msg.model})`);
    res.json({ log: { foreman: r.foreman, address: r.address, city: r.city, project_no: r.project_no, job_no: job, leak_no: r.leak_no, bore_no: r.bore_no, machine: r.machine, footage: r.footage,
      soil: r.soil, size: r.size, print_name: r.print_name, title: r.title, log_date: iso, comments: r.comments, rods }, unsure: r.unsure.slice(0, 20),
      page_kind: r.page_kind, checklist: r.page_kind === "bore_log" ? null : { ...r.checklist, job_no: ((j) => { if (!j) return ""; const hit = findJobs(j, 5).find((x) => x.job === j || x.job.endsWith("-" + j)); return hit ? hit.job : j; })(String(r.checklist?.job_no || "").trim().toUpperCase().replace(/\s+/g, "")), paper: true } });
  } catch (e) {
    if (e instanceof DocError) return res.status(e.status).json({ error: e.message });
    if (e instanceof Anthropic.RateLimitError) return res.status(429).json({ error: "The reader is busy. Try again in a minute." });
    if (e instanceof Anthropic.APIError) { console.error("Bore log read:", e.status, e.message); return res.status(502).json({ error: "The reader couldn't be reached. Try again, or fill it in by hand." }); }
    console.error(e); res.status(500).json({ error: "Server error" });
  }
});

/* ---- the PDF, laid out like the paper BORE LOG: the header, 75 rods in three columns of 25 (another page for more), the signature ---- */
const INK = "#17140e", MUTE = "#6b665a", RULE = "#9c978a", HEAD = "#e9e4d6";
const PAGE = { w: 612, h: 792, m: 34 };
const LOGO = [path.join(__dirname, "../../web/logo.png"), path.join(__dirname, "../web/logo.png"), path.join(process.cwd(), "web/logo.png")].find((p) => fs.existsSync(p));
const md = (iso?: string | null) => { if (!iso) return ""; const [y, m, d] = iso.slice(0, 10).split("-"); return `${+m}/${+d}/${y}`; };
const PHOTO = /\.(jpe?g|png)$/i;
function borePdf(b: Record<string, any>, files: { name: string; size: number; path: string }[], by: string) {
  const doc = new PDFDocument({ size: "LETTER", margin: PAGE.m, bufferPages: true, info: { Title: `Bore Log ${b.address || ""} ${md(b.log_date)}`.trim(), Author: "Bobcat Contracting LLC" } });
  const W = PAGE.w - PAGE.m * 2, X = PAGE.m;
  const field = (l: string, v: unknown, x: number, y: number, w: number) => {
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(8.5).text(l, x, y, { width: w, lineBreak: false });
    const lw = doc.widthOfString(l) + 5; doc.font("Helvetica").fontSize(10).text(String(v ?? ""), x + lw, y - 1, { width: w - lw, lineBreak: false, ellipsis: true });
    doc.moveTo(x + lw - 2, y + 10).lineTo(x + w, y + 10).lineWidth(0.5).strokeColor(RULE).stroke();
  };
  const rods: { d: string; s: string; a: string }[] = b.rods || [];
  const pages = Math.max(1, Math.ceil(rods.length / 75));
  for (let pg = 0; pg < pages; pg++) {
    if (pg) doc.addPage();
    if (LOGO) doc.image(LOGO, X + W / 2 - 75, PAGE.m - 6, { height: 34 });
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(11).text("BORE LOG", X, PAGE.m + 2, { width: W, align: "right" });
    doc.fillColor(MUTE).font("Helvetica").fontSize(7.5).text(`#${b.id}${b.status === "void" ? " · VOIDED" : b.status === "draft" ? " · not submitted yet" : b.status === "submitted" ? " · waiting for approval" : b.status === "approved" && b.approved_by ? ` · approved by ${b.approved_by}` : ""}${pages > 1 ? ` · page ${pg + 1} of ${pages}` : ""}`, X, doc.y, { width: W, align: "right" });
    let y = PAGE.m + 44;
    const c1 = X, c2 = X + 200, c3 = X + 380;
    field("Foreman:", `${b.foreman || ""}${b.foreman_emp_no ? " #" + b.foreman_emp_no : ""}`, c1, y, 185); field("Project #:", b.project_no, c2, y, 165); field("Bore #:", b.bore_no, c3, y, W - 380);
    y += 15; field("Address:", b.address, c1, y, 185); field("Job #:", b.job_no, c2, y, 165); field("Machine:", b.machine, c3, y, W - 380);
    y += 15; field("City/Town:", b.city, c1, y, 185); field("Leak #:", b.leak_no, c2, y, 165); field("Footage:", b.footage, c3, y, W - 380);
    y += 15; field("Soil:", b.soil, c3, y, W - 380); field("Date:", md(b.log_date), c1, y, 185);
    y += 15; field("Size:", b.size, c3, y, W - 380);
    // the rods: three columns of 25
    const top = y + 18, rh = 17.2, cw = W / 3, cols = [26, 34, 26, cw - 86];
    for (let k = 0; k < 3; k++) {
      const x0 = X + k * cw; let x = x0;
      doc.rect(x0, top, cw, 22).fill(HEAD);
      ["ROD #", "Depth (In.)", "S.S.", "Address"].forEach((h, i) => { doc.fillColor(INK).font("Helvetica-Bold").fontSize(6.8).text(h, x + 1, top + (i === 1 ? 4 : 8), { width: cols[i] - 2, align: "center" }); x += cols[i]; });
      for (let r = 0; r < 25; r++) {
        const n = pg * 75 + k * 25 + r, ry = top + 22 + r * rh, rod = rods[n] || { d: "", s: "", a: "" }; x = x0;
        doc.fillColor(INK).font("Helvetica-Bold").fontSize(7.5).text(String(n + 1), x, ry + 5, { width: cols[0], align: "center" }); x += cols[0];
        doc.font("Helvetica").fontSize(8.5).text(rod.d ? `${rod.d}"` : "", x + 1, ry + 4.5, { width: cols[1] - 2, align: "center", lineBreak: false }); x += cols[1];
        doc.fontSize(7.5).text(rod.s || "", x + 1, ry + 5, { width: cols[2] - 2, align: "center", lineBreak: false, ellipsis: true }); x += cols[2];
        doc.fontSize(7.5).text(rod.a || "", x + 2, ry + 5, { width: cols[3] - 4, lineBreak: false, ellipsis: true });
        doc.moveTo(x0, ry + rh).lineTo(x0 + cw, ry + rh).lineWidth(0.4).strokeColor(RULE).stroke();
      }
      x = x0; for (const c of cols) { doc.moveTo(x, top).lineTo(x, top + 22 + 25 * rh).lineWidth(0.4).strokeColor(RULE).stroke(); x += c; }
    }
    doc.rect(X, top, W, 22 + 25 * rh).lineWidth(1).strokeColor(INK).stroke();
    y = top + 22 + 25 * rh + 18;
    if (pg === pages - 1) {
      field("Print Name:", b.print_name, X + 50, y + 16, 210); field("Title:", b.title, X + 300, y, 190); field("Date:", md(b.log_date), X + 300, y + 16, 190);
      doc.fillColor(INK).font("Helvetica-Bold").fontSize(8.5).text("Signature:", X + 50, y + 34, { lineBreak: false });
      const png = typeof b.signature === "string" && b.signature.startsWith("data:image/png;base64,") ? Buffer.from(b.signature.split(",")[1], "base64") : null;
      if (png) try { doc.image(png, X + 102, y + 26, { fit: [160, 32] }); } catch { /* the name is still there */ }
      doc.moveTo(X + 100, y + 44).lineTo(X + 260, y + 44).lineWidth(0.5).strokeColor(RULE).stroke();
      doc.fillColor(INK).font("Helvetica-Bold").fontSize(8.5).text("Comments:", X, y + 60);
      doc.font("Helvetica").fontSize(9).text(b.comments || "", X, y + 72, { width: W });
    }
  }
  const pb = b.prebore as Record<string, any> | null;
  if (pb) { // the PRE-BORE CHECKLIST, laid out like the paper
    doc.addPage(); let y = PAGE.m;
    if (LOGO) doc.image(LOGO, X + W / 2 - 75, y - 6, { height: 34 });
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(13).text("PRE-BORE CHECKLIST", X, y + 36, { width: W, align: "center" }); doc.font("Helvetica").fontSize(8.5).fillColor(MUTE).text(pb.shared_from ? `One checklist for every bore on this job that day: the one filled in for bore log #${pb.shared_from}${pb.shared_bore ? ` (bore ${pb.shared_bore})` : ""}` : "Complete before every bore", { width: W, align: "center" });
    y = doc.y + 12;
    const head = (t: string) => { doc.rect(X, y, W, 16).fill(HEAD); doc.fillColor(INK).font("Helvetica-Bold").fontSize(9.5).text(t, X + 6, y + 4); y += 22; };
    const yn = (v: string) => (v === "yes" ? "YES" : v === "no" ? "NO" : "-");
    head("Bore Information");
    field("Bore Foreman:", pb.bore_foreman, X, y, 200); field("Crew Foreman:", pb.crew_foreman, X + 210, y, 200); field("Date:", md(pb.date), X + 420, y, W - 420); y += 18;
    field("Job #:", pb.job_no, X, y, 200); field("Address:", pb.address, X + 210, y, W - 210); y += 24;
    head("Bore Details");
    doc.font("Helvetica").fontSize(9.5).fillColor(INK).text(`What is this bore for?  ${pb.purpose === "service" ? "[X] Replacing / installing a gas service   [ ] Replacing / installing a gas main" : pb.purpose === "main" ? "[ ] Replacing / installing a gas service   [X] Replacing / installing a gas main" : "-"}`, X + 4, y); y += 15;
    doc.text(`What size pipe are we installing?  ${pb.pipe_size || ""}`, X + 4, y); y += 18;
    const q = (n: string, t: string, v: string) => { const h = doc.font("Helvetica").fontSize(9.5).heightOfString(`${n}  ${t}`, { width: W - 70 }); doc.fillColor(INK).text(`${n}  ${t}`, X + 4, y, { width: W - 70 }); doc.font("Helvetica-Bold").fillColor(v === "no" ? "#b42318" : INK).text(yn(v), X + W - 56, y, { width: 50, align: "center" }); y += h + 8; };
    q("1.", "Have you walked the job and verified the bore path, entry point, and exit point?", pb.q1);
    head("Utilities Crossing & Clearance");
    doc.font("Helvetica").fontSize(9.5).fillColor(INK).text(`Crossing: ${PB_UTILS.map((u) => `${(pb.utilities || []).includes(u) ? "[X]" : "[ ]"} ${u}`).join("   ")}`, X + 4, y, { width: W - 8 }); y = doc.y + 4;
    if (pb.other) { doc.text(`Other: ${pb.other}`, X + 4, y, { width: W - 8 }); y = doc.y + 4; }
    y += 6;
    q("2.", "Have the gas main, gas service, water service, water main, sewer service, sewer main, fiber, electric, storm drains, and all drops been potholed and verified?", pb.q2);
    q("3.", "Do you have at least 24 inches of clearance from existing utilities?", pb.q3);
    q("4.", "If you do NOT have 24 inches of clearance, are you able to see your rod safely pass by the existing utilities?", pb.q3 === "no" ? pb.q4 : "");
    if (pb.stop) { doc.rect(X, y, W, 30).fillAndStroke("#fdecea", "#b42318"); doc.fillColor("#b42318").font("Helvetica-Bold").fontSize(9.5).text(`STOP - DO NOT DRILL was answered.${pb.cleared ? " The foreman ticked that their supervisor cleared the bore." : ""}`, X + 8, y + 10, { width: W - 16 }); y += 40; }
    head("Review & Sign-Off");
    const signRow = (role: string, name: string, png: string | null) => {
      doc.fillColor(INK).font("Helvetica-Bold").fontSize(9).text(role, X + 4, y + 10); doc.font("Helvetica").text(name || "", X + 100, y + 10, { width: 160 });
      if (png && png.startsWith("data:image/png;base64,")) { try { doc.image(Buffer.from(png.split(",")[1], "base64"), X + 280, y, { fit: [150, 30] }); } catch { /* the name is there */ } }
      else if (pb.paper) doc.fillColor(MUTE).font("Helvetica-Oblique").text("signed on the paper checklist (attached)", X + 280, y + 10);
      doc.fillColor(INK).font("Helvetica").text(md(pb.date), X + 450, y + 10); doc.moveTo(X, y + 32).lineTo(X + W, y + 32).lineWidth(0.4).strokeColor(RULE).stroke(); y += 36;
    };
    signRow("Bore Foreman", pb.bore_print || pb.bore_foreman, pb.sig_bore); signRow("Crew Foreman", pb.crew_print || pb.crew_foreman, pb.sig_crew);
    doc.fillColor(MUTE).font("Helvetica").fontSize(7.5).text(`Filled in on the dashboard by ${pb.by || ""}${pb.at ? " " + md(String(pb.at).slice(0, 10)) : ""}${pb.paper ? " from the paper checklist" : ""}.`, X, y + 4, { width: W });
  }
  const photos = files.filter((f) => PHOTO.test(f.name) && fs.existsSync(f.path) && f.size < 30e6).slice(0, 40);
  photos.forEach((f, i) => {
    doc.addPage();
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(10).text(`Photo ${i + 1} of ${photos.length}: ${f.name}`, X, PAGE.m, { width: W });
    try { doc.image(f.path, X, doc.y + 8, { fit: [W, PAGE.h - PAGE.m * 2 - 40], align: "center" }); } catch { doc.fillColor(MUTE).fontSize(9).text("This photo couldn't be placed in the PDF; it's on the dashboard.", X, doc.y + 12, { width: W }); }
  });
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i); doc.page.margins.bottom = 0;
    doc.fillColor(MUTE).font("Helvetica").fontSize(7).text(`Bobcat Contracting LLC · Bore log #${b.id} · printed ${md(new Date().toISOString())} by ${by} · page ${i + 1} of ${range.count}`, X, PAGE.h - PAGE.m + 8, { width: W, align: "center", lineBreak: false });
  }
  return doc;
}
boreLogsRouter.get("/:id(\\d+)/pdf", (req, res) => {
  try {
    const w = who(req), id = Number(req.params.id), b = parse(getLog(w, id));
    const doc = borePdf(b, docsOf(id), w.name);
    const name = `Bore Log ${b.address || ""} ${b.log_date || ""}`.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) + ".pdf";
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    doc.pipe(res); doc.end();
  } catch (e) {
    if (e instanceof DocError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
});

/* ---- A copy in the job's Files (the user asked 2026-11-06: "when bore logs are entered or loaded, pull that document into the job file").
   Each bore log with a job # that matches a dashboard job keeps ONE PDF in that job's Files (type "Bore log"): the bore log laid out like the
   paper form, its photos, then the pages of any scanned PDF on it. It's rebuilt every time the log is saved, changed, voided or gets a
   document, so the job always has the current one; a draft says "not submitted yet" at the top. A voided log, or one whose job # changes,
   takes its copy out of the old job (moved to _removed like any removed file). job_files.bore_log_id ties the copy to its log. ---- */
try { db.exec("ALTER TABLE job_files ADD COLUMN bore_log_id INTEGER"); } catch { /* already there */ }
const jobFilesDir = path.join(dataDir, "job-files");
const toBuffer = (doc: InstanceType<typeof PDFDocument>) => new Promise<Buffer>((ok, bad) => { const parts: Buffer[] = []; doc.on("data", (c: Buffer) => parts.push(c)); doc.on("end", () => ok(Buffer.concat(parts))); doc.on("error", bad); doc.end(); });
async function boreLogFile(b: Record<string, any>, by: string) {
  const files = docsOf(b.id), base = await toBuffer(borePdf(b, files, by));
  const scans = files.filter((f) => /\.pdf$/i.test(f.name) && fs.existsSync(f.path));
  if (!scans.length) return base;
  const out = await PdfLib.load(base);
  for (const f of scans) {
    try { const src = await PdfLib.load(fs.readFileSync(f.path), { ignoreEncryption: true }); (await out.copyPages(src, src.getPageIndices())).forEach((p) => out.addPage(p)); }
    catch (e) { console.error(`Bore log #${b.id}: scan "${f.name}" couldn't be added to the job's copy`, e); }
  }
  return Buffer.from(await out.save());
}
async function toJobFile(id: number, by: string) {
  const r = db.prepare("SELECT * FROM bore_logs WHERE id = ?").get(id) as Record<string, any> | undefined; if (!r) return;
  const job = r.status !== "void" && r.job_no ? db.prepare("SELECT id FROM jobs WHERE job_number = ? COLLATE NOCASE").get(String(r.job_no).trim()) as { id: number } | undefined : undefined;
  const cur = db.prepare("SELECT id, job_id, stored FROM job_files WHERE bore_log_id = ? AND removed_at IS NULL").all(id) as { id: number; job_id: number; stored: string }[];
  for (const f of cur) if (!job || f.job_id !== job.id) { // voided, or the job # changed: out of the old job
    try { const to = path.join(jobFilesDir, "_removed"); fs.mkdirSync(to, { recursive: true }); const from = path.join(jobFilesDir, String(f.job_id), f.stored); if (fs.existsSync(from)) fs.renameSync(from, path.join(to, `${f.job_id}-${f.stored}`)); } catch { /* hidden either way */ }
    db.prepare("UPDATE job_files SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(by, f.id);
  }
  if (!job) return;
  const b = parse(r), pdf = await boreLogFile(b, by);
  const name = ["Bore log", b.address, b.bore_no ? `bore ${b.bore_no}` : "", b.log_date].filter(Boolean).join(" ").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 140) + ".pdf";
  const state = b.status === "approved" ? (b.submitted_by === "Imported paper log" ? "imported paper log" : `approved by ${b.approved_by || "the bore superintendent"}`)
    : b.status === "submitted" ? (b.submitted_by === "Imported paper log" ? "imported paper log" : `signed by ${b.submitted_by || b.print_name || "the foreman"}, waiting for approval`) : "not submitted yet";
  const desc = [`Bore log #${b.id}`, b.bore_no ? `bore ${b.bore_no}` : "", b.footage ? `${b.footage}${/\d$/.test(b.footage) ? " ft" : ""}` : "", b.foreman || "", state].filter(Boolean).join(" · ") + " · kept up to date from Bore Logs";
  const dir = path.join(jobFilesDir, String(job.id)); fs.mkdirSync(dir, { recursive: true });
  const keep = cur.find((f) => f.job_id === job.id), stored = keep?.stored ?? crypto.randomUUID(), tmp = path.join(dir, stored + ".tmp");
  fs.writeFileSync(tmp, pdf); fs.renameSync(tmp, path.join(dir, stored)); // replace it whole, never half-written
  if (keep) db.prepare("UPDATE job_files SET name = ?, description = ?, size = ?, uploaded_by = ?, uploaded_at = datetime('now') WHERE id = ?").run(name, desc.slice(0, 300), pdf.length, by, keep.id);
  else db.prepare("INSERT INTO job_files (job_id, name, stored, category, description, size, uploaded_by, bore_log_id) VALUES (?, ?, ?, 'Bore log', ?, ?, ?, ?)").run(job.id, name, stored, desc.slice(0, 300), pdf.length, by, id);
}
/** put (or refresh) a bore log's copy in its job's Files; one at a time per log so a quick save + scan upload can't cross */
const filing = new Map<number, Promise<void>>();
export function fileBoreLog(id: number, by: string): Promise<void> {
  const p: Promise<void> = (filing.get(id) ?? Promise.resolve()).then(() => toJobFile(id, by))
    .catch((e) => console.error(`Bore log #${id}: couldn't update its copy in the job's files`, e))
    .finally(() => { if (filing.get(id) === p) filing.delete(id); });
  filing.set(id, p); return p;
}
/* Saves, photo uploads and status changes come in bursts (a foreman saving as they go, ten photos at once), and each one used to rebuild
   the whole PDF (photos and scanned pages) on the spot while everyone else on the dashboard waited. Now it's rebuilt once, 15 seconds
   after the last change (efficiency audit, 2026-11-10). If the server restarts in between, the next start catches it (below). */
const soon = new Map<number, ReturnType<typeof setTimeout>>();
export function fileBoreLogSoon(id: number, by: string) {
  clearTimeout(soon.get(id));
  soon.set(id, setTimeout(() => { soon.delete(id); void fileBoreLog(id, by); }, 15000));
}
/* at every start: a bore log with a job # that's a dashboard job but no copy in that job's Files yet gets one, and so does one changed
   after its copy was made (a restart while a rebuild was waiting) (the first start files the
   ones already on the dashboard; later, a log whose job was added to the dashboard after it was entered) */
setTimeout(async () => {
  const ids = (db.prepare(`SELECT b.id FROM bore_logs b JOIN jobs j ON j.job_number = TRIM(b.job_no) COLLATE NOCASE
    WHERE b.status <> 'void' AND NOT EXISTS (SELECT 1 FROM job_files f WHERE f.bore_log_id = b.id AND f.job_id = j.id AND f.removed_at IS NULL AND f.uploaded_at >= COALESCE(b.updated_at, '')) ORDER BY b.id`).all() as { id: number }[]).map((x) => x.id);
  for (const id of ids) await fileBoreLog(id, "Bore Logs");
  if (ids.length) console.log(`Bore logs: ${ids.length} put into their jobs' Files`);
}, 5000);

/* ---- One-time load of the drilling team's paper bore logs, July–October 2026 (the user asked 2026-11-06: "go back to July"). The scans
   were read by hand-off (Claude in Claude Code, no API key) into seed/bore-import/logs.json; each becomes a submitted bore log in Poly
   Distribution with its scan attached, marked "Imported paper log" so they're easy to find and check. Runs once (meta bore_import_2026);
   take seed/bore-import out of the code after it has run. ---- */
type Imported = { pdf: string; file: string; folder: string; week: string; log: Record<string, any> };
(function importPaperLogs() {
  const dir = path.join(__dirname, "..", "..", "seed", "bore-import"), list = path.join(dir, "logs.json");
  if (!fs.existsSync(list) || db.prepare("SELECT 1 AS x FROM meta WHERE key = 'bore_import_2026'").get()) return;
  const rows = JSON.parse(fs.readFileSync(list, "utf8")) as Imported[];
  const root = path.join(dataDir, "bore-files"), BY = "Imported paper log";
  const insFile = db.prepare("INSERT INTO bore_log_files (bore_log_id, name, stored, size, uploaded_by) VALUES (?, ?, ?, ?, ?)");
  let n = 0, files = 0;
  db.exec("BEGIN");
  try {
    for (const r of rows) {
      const L = { ...r.log }; if (!/^\d{4}-\d{2}-\d{2}$/.test(String(L.log_date || ""))) L.log_date = r.week; // no date on the paper: the week it was filed under
      const job = String(L.job_no || "").trim().toUpperCase().replace(/\s+/g, ""); // the paper's D02-00398 is the dashboard's 01-D02-00398
      if (job) { const hit = findJobs(job, 5).find((j) => j.job === job || j.job.endsWith("-" + job)); L.job_no = hit ? hit.job : job; }
      const o: Record<string, string | number | null> = clean(L);
      o.signature = null; o.comments = [L.comments, `Imported from the paper log "${r.folder}/${r.file}".`].filter(Boolean).join(" ").slice(0, 3000);
      Object.assign(o, { subsidiary_id: POLY, status: "submitted", created_by: BY, updated_by: BY, submitted_by: BY });
      const cols = Object.keys(o);
      const id = Number(db.prepare(`INSERT INTO bore_logs (${cols.join(", ")}, updated_at, submitted_at) VALUES (${cols.map(() => "?").join(", ")}, datetime('now'), datetime('now'))`).run(...cols.map((k) => o[k])).lastInsertRowid);
      const src = path.join(dir, r.pdf);
      if (fs.existsSync(src)) {
        const to = path.join(root, String(id)); fs.mkdirSync(to, { recursive: true });
        const stored = crypto.randomUUID(); fs.copyFileSync(src, path.join(to, stored));
        insFile.run(id, r.file, stored, fs.statSync(src).size, BY); files++;
      }
      n++;
    }
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('bore_import_2026', ?)").run(JSON.stringify({ at: new Date().toISOString(), logs: n, files }));
    db.exec("COMMIT");
    console.log(`Bore logs: imported ${n} paper logs (${files} scans attached)`);
  } catch (e) { db.exec("ROLLBACK"); console.error("Bore log import failed:", e); }
})();
