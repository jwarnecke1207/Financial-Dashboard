import express, { Router, Request } from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { db, dataDir } from "../db";
import { findJobs } from "../jobSearch";
import { whoIs, can, deniedMessage, Who } from "../access";
import { AUDIT_SECTIONS, AUDIT_ITEMS, AUDIT_REV, AUDIT_GOAL, auditScore, Marks } from "../auditForm";
import { auditPdf } from "../auditPdf";
import { readAuditPdf } from "../auditPdfRead";
import { HttpError } from "../shared";

/*
  Daily safety audits (the Safety company): the Daily Safety Inspection Form filled in on the dashboard, scored as the form says
  (src/auditForm.ts), with its documents (the signed PDF, photos). Its own access page. Nothing is erased: an audit is closed or voided,
  a removed document is hidden and moved to _removed.
*/
export const auditsRouter = Router();

const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const who = (req: Request, edit = false): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "audits", edit ? "edit" : "view")) throw new HttpError(403, deniedMessage("audits", edit ? "edit" : "view"));
  return w;
};
/* Their own audits (the owner, 2026-11-19: "on the daily safety audits, i need the safety guys to be able to edit their own entries"): the login
   that entered an audit (created_by_id), with Change on Audits, can change it, add photos and files, and take its files off, any time; voiding,
   bringing back and deleting stay full access. Every change keeps the audit as it was before in audit_edits, to put back if needed. */
db.exec(`CREATE TABLE IF NOT EXISTS audit_edits (
  id INTEGER PRIMARY KEY AUTOINCREMENT, audit_id INTEGER NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')), by_id INTEGER, by_name TEXT,
  before TEXT NOT NULL                -- the whole audit row as it was (JSON)
)`);
const mineAudit = (w: Who, id: number) => !!db.prepare("SELECT 1 AS x FROM safety_audits WHERE id = ? AND created_by_id = ?").get(id, w.id);
const str = (v: unknown, n = 200) => (v == null ? "" : String(v)).replace(/[ \t]+/g, " ").trim().slice(0, n);
const int = (v: unknown) => { const n = parseInt(String(v ?? ""), 10); return Number.isFinite(n) && n >= 0 && n < 100000 ? n : null; };

function clean(b: Record<string, unknown>) {
  const date = str(b.audit_date, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, "Enter the date of the inspection");
  const items: Marks = {}, raw = (b.items && typeof b.items === "object" ? b.items : {}) as Record<string, { r?: string; c?: string }>;
  for (const it of AUDIT_ITEMS) {
    const m = raw[it.key] || {}, r = m.r === "sat" || m.r === "unsat" || m.r === "na" ? m.r : undefined, c = str(m.c, 500);
    if (r || c) items[it.key] = { ...(r ? { r } : {}), ...(c ? { c } : {}) };
  }
  const s = auditScore(items), completed = str(b.completed_at, 16);
  const marked = Object.values(items).some((m) => m.r), L = (!marked && b.legacy && typeof b.legacy === "object" ? b.legacy : null) as Record<string, unknown> | null;
  const n = (x: unknown) => (x == null || x === "" || !Number.isFinite(Number(x)) ? null : Number(x));
  const score = L ? { observed: n(L.observed), na: n(L.na), deviations: n(L.deviations), lc_unsat: n(L.lc_unsat), lc_status: n(L.lc_unsat) ? "FAIL" : n(L.observed) ? "PASS" : null, score: n(L.score) }
    : { observed: s.observed, na: s.na, deviations: s.deviations, lc_unsat: s.lcUnsat, lc_status: s.lcStatus || null, score: s.score };
  return {
    form_rev: L ? str(b.form_rev, 40) || "older form" : AUDIT_REV, job_no: str(b.job_no, 60) || null, location: str(b.location, 200) || null, audit_date: date, inspector: str(b.inspector, 100) || null,
    crew_foreman: str(b.crew_foreman, 100) || null, foreman_emp_no: str(b.foreman_emp_no, 20) || null, crew_size: int(b.crew_size), entity: str(b.entity, 80) || null,
    items: JSON.stringify(items), job_notes: str(b.job_notes, 5000) || null, corrected_on_site: int(b.corrected_on_site), open_items: int(b.open_items),
    signature: str(b.signature, 100) || null, signature_img: typeof b.signature_img === "string" && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(b.signature_img) && b.signature_img.length < 200_000 ? b.signature_img : null, completed_at: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(completed) ? completed : null,
    ...score, marked,
  };
}

/** every audit, its documents, and the form */
auditsRouter.get("/", handle((req) => {
  who(req);
  const audits = (db.prepare(`SELECT a.*, u.id AS uid, u.name AS person FROM safety_audits a
    LEFT JOIN users u ON u.id = (SELECT id FROM users WHERE external_id = a.foreman_emp_no AND a.foreman_emp_no <> '' AND merged_into IS NULL ORDER BY active DESC LIMIT 1)
    ORDER BY a.audit_date DESC, a.id DESC`).all() as Record<string, unknown>[]).map((r) => ({ ...r, items: JSON.parse(String(r.items || "{}")), signature_img: !!r.signature_img })); // the signature picture comes with GET /:id
  const files = db.prepare("SELECT id, audit_id AS a, name, size, uploaded_by AS by, uploaded_at AS at FROM audit_files WHERE removed_at IS NULL ORDER BY id").all();
  return { audits, files, form: { rev: AUDIT_REV, goal: AUDIT_GOAL, sections: AUDIT_SECTIONS } };
}));

/** one audit, with its signature picture */
auditsRouter.get("/:id(\\d+)", handle((req) => {
  who(req);
  const r = db.prepare("SELECT * FROM safety_audits WHERE id = ?").get(Number(req.params.id)) as Record<string, unknown> | undefined;
  if (!r) throw new HttpError(404, "Audit not found");
  return { ...r, items: JSON.parse(String(r.items || "{}")) };
}));

/** people to pick the foreman from (every company): name or employee # */
auditsRouter.get("/jobs", handle((req) => {
  who(req, true);
  return findJobs(str(req.query.q, 80));
}));

auditsRouter.get("/people", handle((req) => {
  who(req, true);
  const q = str(req.query.q, 60); if (!q) return [];
  return /^\d+$/.test(q)
    ? db.prepare("SELECT u.id, u.name, u.external_id AS ext, u.rank, s.name AS comp, u.active FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id WHERE u.merged_into IS NULL AND u.external_id LIKE ? ORDER BY u.external_id = ? DESC, u.active DESC LIMIT 12").all(q + "%", q)
    : db.prepare("SELECT u.id, u.name, u.external_id AS ext, u.rank, s.name AS comp, u.active FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id WHERE u.merged_into IS NULL AND u.name LIKE ? ORDER BY u.active DESC, u.name LIMIT 12").all(`%${q}%`);
}));

/** A filled-in audit PDF read into the form, for Load audit PDFs */
auditsRouter.post("/read-pdf", express.raw({ type: () => true, limit: "30mb" }), async (req, res) => {
  try {
    who(req, true);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, "No file received");
    res.json(await readAuditPdf(req.body));
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
});

/** The foremen to pick from: people ranked FOR, people a crew belongs to (Crews page), and foremen on earlier audits */
auditsRouter.get("/foremen", handle((req) => {
  who(req, true);
  return db.prepare(`SELECT u.id, u.name, u.external_id AS ext, u.rank, s.name AS comp FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id
    WHERE u.active = 1 AND u.merged_into IS NULL AND u.dismissed_at IS NULL AND (upper(COALESCE(u.rank, '')) IN ('FOR', 'FOREMAN') OR u.id IN (SELECT user_id FROM crew_defs WHERE user_id IS NOT NULL)
      OR u.external_id IN (SELECT foreman_emp_no FROM safety_audits WHERE foreman_emp_no IS NOT NULL AND foreman_emp_no <> ''))
    ORDER BY u.name`).all();
}));

/** submit a new audit (or one read from a PDF). Once submitted, only a full-access (admin) login can change it. */
auditsRouter.post("/", express.json({ limit: "1mb" }), handle((req) => {
  const w = who(req, true), { marked, ...o } = clean(req.body ?? {}) as ReturnType<typeof clean> & { source_file?: string; created_by_id?: number };
  const file = str(req.body?.source_file, 200);
  if (file) {
    const had = db.prepare("SELECT id FROM safety_audits WHERE source_file = ?").get(file) as { id: number } | undefined;
    if (had) return { ok: true, id: had.id, already: true };
    o.source_file = file;
  }
  o.created_by_id = w.id;
  const cols = Object.keys(o);
  const r = db.prepare(`INSERT INTO safety_audits (${cols.join(", ")}, status, created_by, updated_by, updated_at) VALUES (${cols.map(() => "?").join(", ")}, ?, ?, ?, datetime('now'))`)
    .run(...cols.map((k) => (o as Record<string, unknown>)[k] as string | number | null), (o.open_items ?? 0) > 0 ? "open" : "closed", w.name, w.name);
  return { ok: true, id: Number(r.lastInsertRowid) };
}));
auditsRouter.put("/:id(\\d+)", express.json({ limit: "1mb" }), handle((req) => {
  const w = who(req, true), id = Number(req.params.id);
  if (!w.full && !mineAudit(w, id)) throw new HttpError(403, "Only the person who entered this audit, or an admin, can change it.");
  const { marked, ...o } = clean(req.body ?? {}) as ReturnType<typeof clean> & Record<string, unknown>;
  const before = db.prepare("SELECT * FROM safety_audits WHERE id = ?").get(id); if (!before) throw new HttpError(404, "Audit not found");
  db.prepare("INSERT INTO audit_edits (audit_id, by_id, by_name, before) VALUES (?, ?, ?, ?)").run(id, w.id, w.name, JSON.stringify(before));
  const was = db.prepare("SELECT form_rev FROM safety_audits WHERE id = ?").get(Number(req.params.id)) as { form_rev: string | null } | undefined;
  if (!marked && was && was.form_rev !== AUDIT_REV) for (const k of ["form_rev", "observed", "na", "deviations", "lc_unsat", "lc_status", "score"]) delete (o as Record<string, unknown>)[k]; // an older form: its own numbers stay
  const cols = Object.keys(o);
  const r = db.prepare(`UPDATE safety_audits SET ${cols.map((k) => `${k} = ?`).join(", ")}, updated_by = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(...cols.map((k) => (o as Record<string, unknown>)[k] as string | number | null), w.name, Number(req.params.id));
  if (!r.changes) throw new HttpError(404, "Audit not found");
  return { ok: true };
}));
/** follow-up done (closed) or reopened: anyone who can change audits; voided (entered by mistake) or brought back from void: admins only */
auditsRouter.post("/:id(\\d+)/status", express.json(), handle((req) => {
  const w = who(req, true), s = String(req.body?.status);
  if (!["open", "closed", "void"].includes(s)) throw new HttpError(400, "Unknown status");
  const was = db.prepare("SELECT status FROM safety_audits WHERE id = ?").get(Number(req.params.id)) as { status: string } | undefined;
  if (!w.full && (s === "void" || was?.status === "void")) throw new HttpError(403, "Only an admin can void a submitted audit or bring it back.");
  const r = db.prepare("UPDATE safety_audits SET status = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(s, w.name, Number(req.params.id));
  if (!r.changes) throw new HttpError(404, "Audit not found");
  return { ok: true };
}));

/** Delete an audit for good (admin only; the user asked 2026-11-04). Void hides one but keeps it; this takes it off the dashboard. */
auditsRouter.delete("/:id(\\d+)", handle((req) => {
  const w = who(req, true); if (!w.full) throw new HttpError(403, "Only an admin can delete an audit");
  const id = Number(req.params.id), a = db.prepare("SELECT * FROM safety_audits WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!a) throw new HttpError(404, "Audit not found");
  const files = db.prepare("SELECT * FROM audit_files WHERE audit_id = ?").all(id) as unknown as FileRow[];
  db.exec("BEGIN");
  try {
    db.prepare("INSERT INTO deleted_audits (audit_id, snapshot, deleted_by) VALUES (?, ?, ?)").run(id, JSON.stringify({ audit: { ...a, signature_img: a.signature_img ? "(kept out of the record)" : null }, files }), w.name);
    db.prepare("DELETE FROM audit_files WHERE audit_id = ?").run(id);
    db.prepare("DELETE FROM safety_audits WHERE id = ?").run(id);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  const from = path.join(FILE_ROOT, String(id)), to = path.join(FILE_ROOT, "_removed", `audit-${id}-deleted`); // its photos and documents, out of the way
  try { if (fs.existsSync(from)) { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.renameSync(from, to); } } catch { /* the rows are gone either way */ }
  console.log(`Daily Safety Audit ${id} (${a.audit_date ?? ""} ${a.job_no ?? ""}) deleted by ${w.name}`);
  return { ok: true };
}));

/** the audit as a PDF laid out like the form */
auditsRouter.get("/:id(\\d+)/pdf", (req, res) => {
  try {
    const w = who(req), id = Number(req.params.id);
    const a = db.prepare("SELECT * FROM safety_audits WHERE id = ?").get(id) as Record<string, any> | undefined;
    if (!a) throw new HttpError(404, "Audit not found");
    a.items = JSON.parse(String(a.items || "{}"));
    const files = (db.prepare("SELECT name, stored, size, uploaded_at AS at FROM audit_files WHERE audit_id = ? AND removed_at IS NULL ORDER BY id").all(id) as { name: string; stored: string; size: number; at: string }[])
      .map((f) => ({ ...f, path: path.join(FILE_ROOT, String(id), f.stored) }));
    const doc = auditPdf(a, files, w.name);
    const name = `Daily safety audit ${a.audit_date || ""} ${a.crew_foreman || a.job_no || ""}`.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim() + ".pdf";
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    doc.pipe(res); doc.end();
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
});

/* ---- the audit's documents: any kind of file, written to disk as it arrives ---- */
const FILE_ROOT = path.join(dataDir, "audit-files"), MAX_BYTES = 500 * 1024 * 1024;
const TYPES: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", heic: "image/heic", mp4: "video/mp4", mov: "video/quicktime", m4v: "video/mp4" };
const INLINE = new Set(["pdf", "png", "jpg", "jpeg", "gif", "webp", "mp4", "mov", "m4v"]);
const extOf = (n: string) => (n.includes(".") ? n.split(".").pop()!.toLowerCase() : "");

auditsRouter.post("/:id(\\d+)/files", (req, res) => {
  const fail = (status: number, error: string) => { if (!res.headersSent) res.status(status).json({ error }); };
  try {
    const w = who(req, true), id = Number(req.params.id);
    if (!db.prepare("SELECT 1 AS x FROM safety_audits WHERE id = ?").get(id)) throw new HttpError(404, "Audit not found");
    // a submitted audit: an admin, or for a day whoever submitted it (photos they forgot)
    if (!w.full && !mineAudit(w, id)) throw new HttpError(403, "Only the person who entered this audit, or an admin, can add to it.");
    const name = String(req.query.name ?? "").replace(/[\\/\u0000-\u001f]/g, " ").trim().slice(0, 150);
    if (!name) throw new HttpError(400, "The file needs a name");
    if (Number(req.headers["content-length"] || 0) > MAX_BYTES) throw new HttpError(413, "That file is over 500 MB");
    const dir = path.join(FILE_ROOT, String(id)), stored = crypto.randomUUID(), dest = path.join(dir, stored);
    fs.mkdirSync(dir, { recursive: true });
    const out = fs.createWriteStream(dest); let size = 0, bad = "";
    req.on("data", (c: Buffer) => { size += c.length; if (size > MAX_BYTES && !bad) { bad = "That file is over 500 MB"; req.unpipe(out); out.destroy(); } });
    req.pipe(out);
    const drop = () => fs.rm(dest, { force: true }, () => undefined);
    out.on("error", () => { drop(); fail(500, "The file could not be saved"); });
    req.on("aborted", () => { out.destroy(); drop(); });
    out.on("close", () => {
      if (bad) { drop(); return fail(413, bad); }
      if (!size) { drop(); return fail(400, "No file received"); }
      if (res.headersSent) return;
      const r = db.prepare("INSERT INTO audit_files (audit_id, name, stored, size, uploaded_by) VALUES (?, ?, ?, ?, ?)").run(id, name, stored, size, w.name);
      res.json({ ok: true, id: Number(r.lastInsertRowid) });
    });
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.message);
    console.error(e); fail(500, "Server error");
  }
});
type FileRow = { id: number; audit_id: number; name: string; stored: string; size: number };
const fileRow = (id: unknown) => { const f = db.prepare("SELECT * FROM audit_files WHERE id = ? AND removed_at IS NULL").get(Number(id)) as FileRow | undefined; if (!f) throw new HttpError(404, "File not found"); return f; };
auditsRouter.get("/files/:id(\\d+)", (req, res) => {
  try {
    who(req); const f = fileRow(req.params.id), p = path.join(FILE_ROOT, String(f.audit_id), f.stored);
    if (!fs.existsSync(p)) throw new HttpError(404, "The file is missing from the server's storage");
    const ext = extOf(f.name), inline = req.query.view === "1" && INLINE.has(ext);
    res.setHeader("Content-Type", TYPES[ext] ?? "application/octet-stream");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self' data:");
    res.setHeader("Content-Length", String(f.size));
    res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`);
    fs.createReadStream(p).pipe(res);
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
});
auditsRouter.delete("/files/:id(\\d+)", handle((req) => {
  const w = who(req, true), f = fileRow(req.params.id);
  if (!w.full && !mineAudit(w, f.audit_id)) throw new HttpError(403, "Only the person who entered this audit, or an admin, can take a document off it.");
  const from = path.join(FILE_ROOT, String(f.audit_id), f.stored), to = path.join(FILE_ROOT, "_removed");
  try { fs.mkdirSync(to, { recursive: true }); if (fs.existsSync(from)) fs.renameSync(from, path.join(to, `${f.audit_id}-${f.stored}`)); } catch { /* the row is hidden either way */ }
  db.prepare("UPDATE audit_files SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(w.name, f.id);
  return { ok: true };
}));

/** Download reports (reportExport.ts, the owner 2026-11-16): this audit's PDF and its files, for a folder of its own */
export function auditReport(id: number, by: string) {
  const a = db.prepare("SELECT * FROM safety_audits WHERE id = ?").get(id) as Record<string, any> | undefined; if (!a) return null;
  a.items = JSON.parse(String(a.items || "{}"));
  const files = (db.prepare("SELECT name, stored, size, uploaded_at AS at FROM audit_files WHERE audit_id = ? AND removed_at IS NULL ORDER BY id").all(id) as { name: string; stored: string; size: number; at: string }[])
    .map((f) => ({ ...f, path: path.join(FILE_ROOT, String(id), f.stored) }));
  return { doc: auditPdf(a as never, files, by), pdfName: `Daily safety audit ${a.audit_date || ""} ${a.crew_foreman || a.job_no || ""}`.trim() + ".pdf", files }; // (the name is made safe in reportExport.ts)
}
