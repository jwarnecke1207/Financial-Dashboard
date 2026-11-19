import express, { Router, Request, Response } from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { db, dataDir } from "../db";
import { findJobs } from "../jobSearch";
import { whoIs, can, Who, unlimited, jobAllowed, requestCompanyName } from "../access";
import { addDocRoutes, DocError, linkUserOk } from "../docFiles";
import { signTicket, readTicket } from "../auth";
import { SAFETY_FORMS, SafetyForm, formOf, fieldsOf, formsForPage } from "../safetyForms";
import { safetyFormPdf } from "../safetyPdf";

/*
  Safety documents (owner, 2026-11-18: "a button similar to the ask the dashboard button that would pop up and youd be able to find these and
  then click on them to either open the pdf of the documents or it takes you to the form"). Everyone signed in has the button (owner's answer).
    - The library: PDFs (the Safety Handbook, the Laws & Rules sheet, the excavation procedures...) added by full access, opened by anyone.
      Each PDF's pages are read once for the search (safety_doc_pages) and, when it has a table of contents like "Trenching ..... 87-1", its
      chapters (the page each starts on), so a search opens the manual at the right page. Removing one hides it (kept, put back by full access).
    - The forms (safetyForms.ts): anyone fills one in. Save keeps a draft (only its maker and full access see it); Submit locks it like a JSA
      (then full access or Change on Safety forms changes it). A submitted form's PDF, laid out like the paper (safetyPdf.ts), is kept in its
      job's Files ("Safety form", job_files.safety_form_id) and the Safety company's Safety forms page lists every one turned in.
*/
export const safetyRouter = Router();

db.exec(`
  CREATE TABLE IF NOT EXISTS safety_docs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, name TEXT NOT NULL, stored TEXT NOT NULL, size INTEGER NOT NULL,
    pages INTEGER, chapters TEXT, read_state TEXT, sort INTEGER NOT NULL DEFAULT 0,
    uploaded_by TEXT, uploaded_at TEXT NOT NULL DEFAULT (datetime('now')), removed_at TEXT, removed_by TEXT
  );
  CREATE TABLE IF NOT EXISTS safety_doc_pages (doc_id INTEGER NOT NULL, page INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY (doc_id, page));
  CREATE TABLE IF NOT EXISTS safety_forms (
    id INTEGER PRIMARY KEY AUTOINCREMENT, form TEXT NOT NULL, form_date TEXT, job TEXT, company TEXT, data TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'draft', created_by TEXT, created_by_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_by TEXT, updated_at TEXT, submitted_by TEXT, submitted_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_safety_forms_by ON safety_forms(created_by_id);
  CREATE TABLE IF NOT EXISTS safety_form_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT, safety_form_id INTEGER NOT NULL REFERENCES safety_forms(id), name TEXT NOT NULL, stored TEXT NOT NULL,
    size INTEGER NOT NULL, uploaded_by TEXT, uploaded_at TEXT NOT NULL DEFAULT (datetime('now')), removed_at TEXT, removed_by TEXT
  );
`);
try { db.exec("ALTER TABLE job_files ADD COLUMN safety_form_id INTEGER"); } catch { /* already there */ }

const docsDir = path.join(dataDir, "safety-docs"), jobFilesDir = path.join(dataDir, "job-files");
const MAX_DOC = 150 * 1024 * 1024;
const handle = (fn: (req: Request) => unknown) => async (req: Request, res: Response) => {
  try { res.json(await fn(req)); } catch (e) {
    if (e instanceof DocError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const anyone = (req: Request): Who => { const w = whoIs(req.user!.id); if (!w) throw new DocError(401, "Account is inactive"); return w; };
const manager = (req: Request) => { const w = anyone(req); if (!w.full) throw new DocError(403, "Only full access adds or takes off safety documents."); return w; };
/** sees every form turned in (the Safety forms page), and (Change) changes, voids and reopens them */
const seesAll = (w: Who) => w.full || can(w, "safetyforms", "view");
const changesAll = (w: Who) => w.full || can(w, "safetyforms", "edit");
const str = (v: unknown, n = 200) => (v == null ? "" : String(v)).replace(/[ \t]+/g, " ").trim().slice(0, n);
const text = (v: unknown, n = 4000) => (v == null ? "" : String(v)).replace(/\r/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, n);
const pngData = (v: unknown, max: number) => (typeof v === "string" && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(v) && v.length < max ? v : null);
const extOf = (n: string) => (n.includes(".") ? n.split(".").pop()!.toLowerCase() : "");
const TYPES: Record<string, string> = { pdf: "application/pdf", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg" };

/* ======================= the library ======================= */
type DocRow = { id: number; title: string; name: string; stored: string; size: number; pages: number | null; chapters: string | null; read_state: string | null; sort: number; uploaded_by: string; uploaded_at: string; removed_at: string | null; removed_by: string | null };
const docOut = (d: DocRow) => ({ id: d.id, title: d.title, name: d.name, size: d.size, pages: d.pages, chapters: d.chapters ? JSON.parse(d.chapters) : [], reading: d.read_state === "reading", sort: d.sort, by: d.uploaded_by, at: d.uploaded_at, removed: d.removed_at ? { at: d.removed_at, by: d.removed_by } : null });
const docRow = (id: unknown, removedToo = false) => {
  const d = db.prepare(`SELECT * FROM safety_docs WHERE id = ?${removedToo ? "" : " AND removed_at IS NULL"}`).get(Number(id)) as DocRow | undefined;
  if (!d) throw new DocError(404, "That document isn't in the library"); return d;
};

/** the library: every document (full access also sees the ones taken off), the forms, and who may manage it */
safetyRouter.get("/docs", handle((req) => {
  const w = anyone(req);
  const docs = (db.prepare(`SELECT * FROM safety_docs ${w.full ? "" : "WHERE removed_at IS NULL "}ORDER BY sort, title COLLATE NOCASE`).all() as DocRow[]).map(docOut);
  return { docs, manage: !!w.full, seesAll: seesAll(w) };
}));
/** the forms as the page draws them */
safetyRouter.get("/forms", handle((req) => { anyone(req); return formsForPage(); }));

/** add a document (full access): the file is the body, ?name= its file name, ?title= what the list calls it */
safetyRouter.post("/docs", (req, res) => {
  const fail = (e: unknown) => { if (res.headersSent) return; const er = e as DocError; if (er instanceof DocError) return res.status(er.status).json({ error: er.message }); console.error(e); res.status(500).json({ error: "Server error" }); };
  try {
    const w = manager(req);
    const name = String(req.query.name ?? "").replace(/[\\/\u0000-\u001f]/g, " ").trim().slice(0, 150); if (!name) throw new DocError(400, "The file needs a name");
    const title = str(req.query.title, 150) || name.replace(/\.[a-z0-9]{1,5}$/i, "").replace(/[_]+/g, " ").replace(/\s*\(\d+\)\s*$/, "").replace(/\s+/g, " ").trim();
    if (!TYPES[extOf(name)]) throw new DocError(400, "Add a PDF (or a Word, Excel or picture file)");
    if (Number(req.headers["content-length"] || 0) > MAX_DOC) throw new DocError(413, "That file is over 150 MB");
    fs.mkdirSync(docsDir, { recursive: true });
    const stored = crypto.randomUUID(), dest = path.join(docsDir, stored), out = fs.createWriteStream(dest); let size = 0, bad = "";
    const drop = () => fs.rm(dest, { force: true }, () => undefined);
    req.on("data", (c: Buffer) => { size += c.length; if (size > MAX_DOC && !bad) { bad = "That file is over 150 MB"; req.unpipe(out); out.destroy(); } });
    req.pipe(out);
    out.on("error", () => { drop(); fail(new DocError(500, "The file could not be saved")); });
    req.on("aborted", () => { out.destroy(); drop(); });
    out.on("close", () => {
      if (bad) { drop(); return fail(new DocError(413, bad)); }
      if (!size) { drop(); return fail(new DocError(400, "No file received")); }
      if (res.headersSent) return;
      const sort = (db.prepare("SELECT COALESCE(MAX(sort), 0) + 1 AS s FROM safety_docs").get() as { s: number }).s;
      const id = Number(db.prepare("INSERT INTO safety_docs (title, name, stored, size, sort, uploaded_by, read_state) VALUES (?, ?, ?, ?, ?, ?, ?)").run(title, name, stored, size, sort, w.name, extOf(name) === "pdf" ? "reading" : null).lastInsertRowid);
      res.json({ ok: true, id });
      if (extOf(name) === "pdf") void readDoc(id);
    });
  } catch (e) { fail(e); }
});
/** rename or reorder (full access) */
safetyRouter.put("/docs/:id(\\d+)", express.json(), handle((req) => {
  const w = manager(req), d = docRow(req.params.id, true), b = req.body ?? {};
  const title = b.title === undefined ? d.title : str(b.title, 150); if (!title) throw new DocError(400, "Give it a name");
  const sort = Number.isFinite(Number(b.sort)) ? Math.round(Number(b.sort)) : d.sort;
  db.prepare("UPDATE safety_docs SET title = ?, sort = ? WHERE id = ?").run(title, sort, d.id);
  void w; return { ok: true };
}));
/** take off the list (kept; full access puts it back) */
safetyRouter.delete("/docs/:id(\\d+)", handle((req) => { const w = manager(req), d = docRow(req.params.id); db.prepare("UPDATE safety_docs SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(w.name, d.id); return { ok: true }; }));
safetyRouter.post("/docs/:id(\\d+)/restore", handle((req) => { const d = docRow(req.params.id, true); manager(req); db.prepare("UPDATE safety_docs SET removed_at = NULL, removed_by = NULL WHERE id = ?").run(d.id); return { ok: true }; }));
/** read its pages again (full access), e.g. after a reading that didn't finish */
safetyRouter.post("/docs/:id(\\d+)/read", handle((req) => { manager(req); const d = docRow(req.params.id); if (extOf(d.name) !== "pdf") throw new DocError(400, "Only a PDF's pages are read"); db.prepare("UPDATE safety_docs SET read_state = 'reading' WHERE id = ?").run(d.id); void readDoc(d.id); return { ok: true }; }));

/** an address that opens the document in the browser's own viewer (a 2-hour pass, so #page= works and the phone's PDF viewer can have it) */
safetyRouter.get("/docs/:id(\\d+)/open", handle((req) => {
  const w = anyone(req), d = docRow(req.params.id);
  return { url: `/safety-doc/${d.id}/${signTicket(`sdoc:${d.id}`, w.id, 120).token}/${encodeURIComponent(d.name)}` };
}));
/** the file itself (signed in) */
safetyRouter.get("/docs/:id(\\d+)/file", (req, res) => {
  try { anyone(req); sendDoc(res, docRow(req.params.id), req.query.view === "1"); }
  catch (e) { if (e instanceof DocError) return res.status(e.status).json({ error: e.message }); console.error(e); res.status(500).json({ error: "Server error" }); }
});
function sendDoc(res: Response, d: DocRow, inline: boolean) {
  const p = path.join(docsDir, d.stored); if (!fs.existsSync(p)) throw new DocError(404, "The file is missing from the server's storage");
  const ext = extOf(d.name);
  res.setHeader("Content-Type", TYPES[ext] ?? "application/octet-stream");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Disposition", `${inline && (ext === "pdf" || ext === "png" || ext === "jpg" || ext === "jpeg") ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(d.name)}`);
  res.setHeader("Cache-Control", "private, max-age=3600");
  res.sendFile(p);
}
/** GET /safety-doc/:id/:ticket/:name (no sign-in header: the pass from /open), mounted outside /dash in index.ts */
export function safetyDocView(req: Request, res: Response) {
  try {
    const id = Number(req.params.id), t = readTicket(String(req.params.t || ""), `sdoc:${id}`);
    if (!t || !whoIs(t.uid) || !linkUserOk(t.uid, t.iat)) return res.status(401).send("This link has run out. Open the document again from the dashboard.");
    sendDoc(res, docRow(id), true);
  } catch (e) { if (e instanceof DocError) return res.status(e.status).send(e.message); console.error(e); res.status(500).send("Server error"); }
}

/* Reading a PDF's pages (for the search and the chapters). The pages' text is kept; a table of contents ("Trenching, Shoring and Excavations
   ..... 87-1") gives the chapters, each found by the page whose top lines carry its page label ("HSE 87-1"). */
// pdf-parse's index runs a self-test when loaded directly; its library file doesn't
const pdfParse = require("pdf-parse/lib/pdf-parse.js") as (buf: Buffer, o?: { pagerender?: (p: any) => Promise<string>; max?: number }) => Promise<{ numpages: number }>;
async function pagesOf(file: string) {
  const buf = fs.readFileSync(file), own = new Uint8Array(new ArrayBuffer(buf.length)); own.set(buf); // a plain copy (leaks.ts pagesOf says why)
  const pages: string[] = [];
  await pdfParse(own as unknown as Buffer, { pagerender: (p: any) => p.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false }).then((tc: any) => {
    let last: number | undefined, t = "";
    for (const it of tc.items) { t += last === undefined || last === it.transform[5] ? it.str : "\n" + it.str; last = it.transform[5]; }
    pages[p.pageIndex] = t; return t;
  }) });
  return pages.map((t) => t ?? "");
}
export function chaptersOf(pages: string[]) {
  const toc: { title: string; label: string }[] = [];
  for (const t of pages.slice(0, 15)) for (const ln of t.split("\n")) {
    const m = ln.match(/^\s*(.{3,120}?)\s*\.{4,}\s*(\d{1,3}-\d{1,3})\s*$/); if (m) toc.push({ title: m[1].replace(/\s+/g, " ").trim(), label: m[2] });
  }
  if (toc.length < 3) return [];
  const tocEnd = Math.max(...pages.slice(0, 15).map((t, i) => (/\.{4,}\s*\d{1,3}-\d{1,3}/.test(t) ? i : -1)));
  const head = pages.map((t) => t.split("\n").slice(0, 8).join("\n"));
  const out: { title: string; page: number }[] = [];
  let from = tocEnd + 1;
  for (const c of toc) {
    const re = new RegExp(`(^|[^\\d-])${c.label.replace("-", "\\s*-\\s*")}(?![\\d-])`);
    let i = from; while (i < head.length && !re.test(head[i])) i++;
    if (i < head.length) { out.push({ title: c.title, page: i + 1 }); from = i; } else out.push({ title: c.title, page: 0 });
  }
  return out.filter((c) => c.page > 0);
}
async function readDoc(id: number) {
  const d = db.prepare("SELECT * FROM safety_docs WHERE id = ?").get(id) as DocRow | undefined; if (!d) return;
  try {
    const pages = await pagesOf(path.join(docsDir, d.stored)), ch = chaptersOf(pages);
    db.exec("BEGIN");
    try {
      db.prepare("DELETE FROM safety_doc_pages WHERE doc_id = ?").run(id);
      const ins = db.prepare("INSERT INTO safety_doc_pages (doc_id, page, text) VALUES (?, ?, ?)");
      pages.forEach((t, i) => { const s = t.replace(/[ \t]+/g, " ").trim(); if (s) ins.run(id, i + 1, s.slice(0, 20000)); });
      db.prepare("UPDATE safety_docs SET pages = ?, chapters = ?, read_state = 'read' WHERE id = ?").run(pages.length, JSON.stringify(ch), id);
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    console.log(`Safety documents: read "${d.title}" (${pages.length} pages, ${ch.length} chapters)`);
  } catch (e) {
    console.error(`Safety documents: couldn't read the pages of "${d.title}"`, e);
    db.prepare("UPDATE safety_docs SET read_state = 'failed' WHERE id = ?").run(id);
  }
}
// a reading cut off by a restart starts again
setTimeout(() => { for (const r of db.prepare("SELECT id FROM safety_docs WHERE read_state = 'reading' AND removed_at IS NULL").all() as { id: number }[]) void readDoc(r.id); }, 8000);

/** search inside the documents: the pages holding every word typed (best first), with a bit of the text around it */
safetyRouter.get("/search", handle((req) => {
  anyone(req);
  const q = str(req.query.q, 80).toLowerCase(), words = q.split(/\s+/).filter((x) => x.length > 1).slice(0, 6); if (!words.length) return { pages: [] };
  const like = words.map(() => "lower(p.text) LIKE ?").join(" AND ");
  const rows = db.prepare(`SELECT p.doc_id AS doc, p.page, p.text FROM safety_doc_pages p JOIN safety_docs d ON d.id = p.doc_id AND d.removed_at IS NULL WHERE ${like} LIMIT 400`)
    .all(...words.map((x) => `%${x.replace(/[%_]/g, "")}%`)) as { doc: number; page: number; text: string }[];
  const score = (t: string) => { const l = t.toLowerCase(); let s = l.split(q).length - 1; for (const x of words) s += (l.split(x).length - 1) * 0.2; return s; };
  const pages = rows.map((r) => ({ ...r, s: score(r.text) })).sort((a, b) => b.s - a.s || a.doc - b.doc || a.page - b.page).slice(0, 30).map((r) => {
    const flat = r.text.replace(/[\uE000-\uF8FF\u25A0-\u25FF\u2610-\u2612]+/g, " ").replace(/\s+/g, " "), at = Math.max(0, flat.toLowerCase().indexOf(flat.toLowerCase().includes(q) ? q : words[0]));
    return { doc: r.doc, page: r.page, snip: (at > 70 ? "…" : "") + flat.slice(Math.max(0, at - 70), at + 160).trim() + "…" };
  });
  return { pages, more: rows.length > 30 };
}));

/* ======================= the forms ======================= */
type FormRow = { id: number; form: string; form_date: string | null; job: string | null; company: string | null; data: string; status: string; created_by: string | null; created_by_id: number | null; created_at: string; updated_by: string | null; updated_at: string | null; submitted_by: string | null; submitted_at: string | null };
const formRow = (id: unknown) => { const r = db.prepare("SELECT * FROM safety_forms WHERE id = ?").get(Number(id)) as FormRow | undefined; if (!r) throw new DocError(404, "Form not found"); return r; };
const mine = (w: Who, r: FormRow) => r.created_by_id === w.id;
/* a form never turned in is its maker's own: only they and full access see or change it; the Safety team sees and changes forms once they were
   turned in, even when one is opened again as a draft (the security check, 2026-11-19: the Safety team could open anyone's unfinished draft) */
const turnedIn = (r: FormRow) => !!r.submitted_at || r.status === "submitted";
const teamSees = (w: Who, r: FormRow) => w.full || (turnedIn(r) && seesAll(w));
const teamChanges = (w: Who, r: FormRow) => w.full || (turnedIn(r) && changesAll(w));
const mayView = (w: Who, r: FormRow) => mine(w, r) || teamSees(w, r);
const mayEdit = (w: Who, r: FormRow) => teamChanges(w, r) || (mine(w, r) && r.status === "draft");

/** the answers kept: only the form's own fields, each in its own shape */
function clean(f: SafetyForm, d: Record<string, any>) {
  const o: Record<string, unknown> = {};
  for (const fd of fieldsOf(f)) {
    const x = d?.[fd.k];
    switch (fd.t) {
      case "text": case "job": { const s = str(x); if (s) o[fd.k] = s; break; }
      case "date": if (/^\d{4}-\d{2}-\d{2}$/.test(String(x ?? ""))) o[fd.k] = String(x); break;
      case "note": { const s = text(x); if (s) o[fd.k] = s; break; }
      case "tick": if (x === true) o[fd.k] = true; break;
      case "yn": if (x === "y" || x === "n") o[fd.k] = x; break;
      case "ynna": { if (x === "y" || x === "n" || x === "na") o[fd.k] = x; const nm = str(d?.[fd.k + "_name"], 60); if (fd.other && nm) o[fd.k + "_name"] = nm; break; }
      case "one": if (fd.opts?.some((p) => p.k === x)) o[fd.k] = x; break;
      case "many": if (Array.isArray(x)) { const v = (fd.opts ?? []).map((p) => p.k).filter((k) => x.includes(k)); if (v.length) o[fd.k] = v; } break;
      case "sig": { const s = pngData(x, 200_000); if (s) o[fd.k] = s; const nm = fd.nameKey ? str(d?.[fd.nameKey], 100) : ""; if (nm) o[fd.nameKey!] = nm; break; }
      case "draw": { const s = pngData(x, 1_500_000); if (s) o[fd.k] = s; break; }
      case "names": if (Array.isArray(x)) { const v = x.slice(0, fd.count ?? 8).map((n) => str(n, 80)); if (v.some(Boolean)) o[fd.k] = v; } break;
      case "grid": if (x && typeof x === "object") {
        const g: Record<string, Record<string, string>> = {};
        for (const c of fd.cols ?? []) { const cv = x[c.k] || {}, r: Record<string, string> = {}; if (c.named && str(cv.name, 30)) r.name = str(cv.name, 30); for (const rw of fd.rows ?? []) { const s = str(cv[rw.k], 30); if (s) r[rw.k] = s; } if (Object.keys(r).length) g[c.k] = r; }
        if (Object.keys(g).length) o[fd.k] = g;
      } break;
    }
  }
  return o;
}
const listOut = (r: FormRow, files: number) => ({ id: r.id, form: r.form, title: formOf(r.form)?.title ?? r.form, date: r.form_date, job: r.job, company: r.company, status: r.status, by: r.created_by, byMe: false, at: r.created_at, updated_by: r.updated_by, updated_at: r.updated_at, submitted_by: r.submitted_by, submitted_at: r.submitted_at, files });

/** forms: the login's own (drafts and turned in), and with ?all=1 every one turned in (Safety forms page / full access) */
safetyRouter.get("/list", handle((req) => {
  const w = anyone(req), all = req.query.all === "1" && seesAll(w);
  const rows = db.prepare(`SELECT f.*, (SELECT COUNT(*) FROM safety_form_files x WHERE x.safety_form_id = f.id AND x.removed_at IS NULL) AS nfiles FROM safety_forms f
    WHERE ${all ? "((f.status <> 'draft' AND (f.submitted_at IS NOT NULL OR f.status = 'submitted' OR ? = 1)) OR f.created_by_id = ?)" : "f.created_by_id = ?"} ORDER BY COALESCE(f.form_date, substr(f.created_at, 1, 10)) DESC, f.id DESC LIMIT ${all ? 5000 : 200}`).all(...(all ? [w.full ? 1 : 0, w.id] : [w.id])) as (FormRow & { nfiles: number })[];
  return { forms: rows.map((r) => ({ ...listOut(r, r.nfiles), byMe: r.created_by_id === w.id })), seesAll: seesAll(w), changesAll: changesAll(w) };
}));
safetyRouter.get("/:id(\\d+)", handle((req) => {
  const w = anyone(req), r = formRow(req.params.id); if (!mayView(w, r)) throw new DocError(403, "That form is someone else's. The Safety team sees every form turned in.");
  return { ...listOut(r, 0), byMe: mine(w, r), data: JSON.parse(r.data || "{}"), canEdit: mayEdit(w, r), canChangeAll: changesAll(w) };
}));
/** jobs to pick: the login's own company and areas (every company with full reach) */
safetyRouter.get("/jobs", handle((req) => {
  const w = anyone(req), list = findJobs(str(req.query.q, 80), unlimited(w) ? 12 : 80);
  if (unlimited(w)) return list;
  const idOf = db.prepare("SELECT id FROM jobs WHERE job_number = ?");
  return list.filter((j) => { const r = idOf.get(j.job) as { id: number } | undefined; return !!r && jobAllowed(w, r.id); }).slice(0, 12);
}));

/** a new form: no more. The forms are filled in by hand now (the owner, 2026-11-19: "take the fillable forms out. just make it so they can
    download the blank pdfs"); the Safety button gives the blank PDFs (/blank/:form). The forms saved before stay (the Safety forms page, the jobs' Files). */
safetyRouter.post("/", handle((req) => {
  anyone(req); throw new DocError(410, "Safety forms are filled in by hand now: download the blank PDF from the Safety button");
}));
/** change a form: its maker while it's a draft; full access / Change on Safety forms any time. submit turns a draft in. */
safetyRouter.put("/:id(\\d+)", express.json({ limit: "8mb" }), handle(async (req) => {
  const w = anyone(req), r = formRow(req.params.id), f = formOf(r.form)!;
  if (!mayEdit(w, r)) throw new DocError(403, r.status === "draft" ? "That draft is someone else's." : "This form was turned in. Only the Safety team or full access can change it now.");
  if (r.status === "void") throw new DocError(400, "This form was voided. Bring it back first.");
  const data = clean(f, req.body?.data ?? {}), submit = req.body?.submit === true && r.status === "draft";
  if (submit || r.status === "submitted") ready(f, data);
  db.prepare(`UPDATE safety_forms SET data = ?, form_date = ?, job = ?, updated_by = ?, updated_at = datetime('now')${submit ? ", status = 'submitted', submitted_by = ?, submitted_at = datetime('now')" : ""} WHERE id = ?`)
    .run(...([JSON.stringify(data), (data[f.dateKey] as string) ?? null, (data.job as string) ?? null, w.name, ...(submit ? [w.name] : []), r.id] as (string | number | null)[]));
  if (submit || r.status === "submitted") await fileSafetyForm(r.id, w.name);
  return { ok: true };
}));
/** what a form needs before it's turned in */
function ready(f: SafetyForm, d: Record<string, unknown>) {
  if (!d[f.dateKey]) throw new DocError(400, "Fill in the date first");
}
/** void (a maker's own draft, or the Safety team / full access), bring back, or open a turned-in form again as a draft (Safety team / full access) */
safetyRouter.post("/:id(\\d+)/status", express.json(), handle(async (req) => {
  const w = anyone(req), r = formRow(req.params.id), s = String(req.body?.status ?? "");
  const own = mine(w, r) && r.status === "draft" && s === "void";
  if (!own && !teamChanges(w, r)) throw new DocError(403, "Only the Safety team or full access can do that to a turned-in form.");
  if (s === "void") db.prepare("UPDATE safety_forms SET status = 'void', updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(w.name, r.id);
  else if (s === "restore") db.prepare("UPDATE safety_forms SET status = CASE WHEN submitted_at IS NULL THEN 'draft' ELSE 'submitted' END, updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(w.name, r.id);
  else if (s === "draft") db.prepare("UPDATE safety_forms SET status = 'draft', updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(w.name, r.id);
  else throw new DocError(400, "Unknown status");
  await fileSafetyForm(r.id, w.name);
  return { ok: true };
}));

/* photos and files on a form: seen by whoever sees the form; added by its maker (a draft, or for a day after turning it in) or the Safety team /
   full access; removed by its maker while a draft, else the Safety team / full access */
const docWho = (req: Request, edit = false, id?: number, act?: string): Who => {
  const w = anyone(req); const r = id != null ? formRow(id) : null;
  if (!r) throw new DocError(404, "Form not found");
  if (!edit) { if (mayView(w, r)) return w; throw new DocError(403, "That form is someone else's."); }
  if (teamChanges(w, r)) return w;
  if (mine(w, r) && (r.status === "draft" || (act === "upload" && r.status === "submitted" && Date.parse((r.submitted_at || "").replace(" ", "T") + "Z") > Date.now() - 864e5))) return w;
  throw new DocError(403, act === "remove" ? "Only the Safety team can take a file off a turned-in form." : "This form was turned in. Only the Safety team can add to it now.");
};
const docsOf = addDocRoutes(safetyRouter, { table: "safety_form_files", fk: "safety_form_id", parent: "safety_forms", folder: "safety-form-files", who: docWho, after: (id, by) => fileSoon(id, by) });
safetyRouter.get("/:id(\\d+)/files", handle((req) => {
  const id = Number(req.params.id); docWho(req, false, id);
  return db.prepare("SELECT id, name, size, uploaded_by AS by, uploaded_at AS at FROM safety_form_files WHERE safety_form_id = ? AND removed_at IS NULL ORDER BY id").all(id);
}));

const pdfName = (f: SafetyForm, r: FormRow) => `${f.title} ${r.job || ""} ${r.form_date || ""}`.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 140) + ".pdf";
const toBuffer = (doc: PDFKit.PDFDocument) => new Promise<Buffer>((ok, bad) => { const parts: Buffer[] = []; doc.on("data", (c: Buffer) => parts.push(c)); doc.on("end", () => ok(Buffer.concat(parts))); doc.on("error", bad); doc.end(); });
const recOf = (r: FormRow) => ({ id: r.id, status: r.status, data: JSON.parse(r.data || "{}"), created_by: r.created_by });

/** the form as a PDF laid out like the paper */
safetyRouter.get("/:id(\\d+)/pdf", (req, res) => {
  try {
    const w = anyone(req), r = formRow(req.params.id); if (!mayView(w, r)) throw new DocError(403, "That form is someone else's.");
    const f = formOf(r.form)!, doc = safetyFormPdf(f, recOf(r), docsOf(r.id), w.name);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(pdfName(f, r))}`);
    doc.pipe(res); doc.end();
  } catch (e) { if (e instanceof DocError) return res.status(e.status).json({ error: e.message }); console.error(e); res.status(500).json({ error: "Server error" }); }
});
/** a blank form, to print and fill in by hand */
safetyRouter.get("/blank/:form", (req, res) => {
  try {
    const w = anyone(req), f = formOf(req.params.form); if (!f) throw new DocError(404, "Unknown form");
    const doc = safetyFormPdf(f, { id: 0, status: "blank", data: {} }, [], w.name);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(f.title + " (blank).pdf")}`);
    doc.pipe(res); doc.end();
  } catch (e) { if (e instanceof DocError) return res.status(e.status).json({ error: e.message }); console.error(e); res.status(500).json({ error: "Server error" }); }
});

/* The copy in the job's Files: a turned-in form whose Job is a dashboard job keeps one PDF there ("Safety form"), rebuilt when it changes or
   gets files; a draft, a voided form or a changed job takes it out (moved to _removed like any removed file). */
async function toJobFile(id: number, by: string) {
  const r = db.prepare("SELECT * FROM safety_forms WHERE id = ?").get(id) as FormRow | undefined; if (!r) return;
  const f = formOf(r.form); if (!f) return;
  const jobNo = String(r.job ?? "").trim().split(/\s+/)[0];
  const cur = db.prepare("SELECT id, job_id, stored FROM job_files WHERE safety_form_id = ? AND removed_at IS NULL").all(id) as { id: number; job_id: number; stored: string }[];
  let job = r.status === "submitted" && jobNo ? db.prepare("SELECT id FROM jobs WHERE job_number = ? COLLATE NOCASE").get(jobNo) as { id: number } | undefined : undefined;
  // only into a job its maker may see (the security check, 2026-11-19: the Job # is typed, so anyone could put a PDF into any company's job);
  // a copy already filed in that job stays up to date
  if (job && !cur.some((x) => x.job_id === job!.id)) { const mk = r.created_by_id ? whoIs(r.created_by_id) : null; if (!mk || !jobAllowed(mk, job.id)) job = undefined; }
  for (const x of cur) if (!job || x.job_id !== job.id) {
    try { const to = path.join(jobFilesDir, "_removed"); fs.mkdirSync(to, { recursive: true }); const from = path.join(jobFilesDir, String(x.job_id), x.stored); if (fs.existsSync(from)) fs.renameSync(from, path.join(to, `${x.job_id}-${x.stored}`)); } catch { /* hidden either way */ }
    db.prepare("UPDATE job_files SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(by, x.id);
  }
  if (!job) return;
  const pdf = await toBuffer(safetyFormPdf(f, recOf(r), docsOf(id), by));
  const desc = `${f.title} #${r.id} · turned in by ${r.submitted_by || r.created_by || ""} · kept up to date from the Safety documents button`;
  const dir = path.join(jobFilesDir, String(job.id)); fs.mkdirSync(dir, { recursive: true });
  const keep = cur.find((x) => x.job_id === job.id), stored = keep?.stored ?? crypto.randomUUID(), tmp = path.join(dir, stored + ".tmp");
  fs.writeFileSync(tmp, pdf); fs.renameSync(tmp, path.join(dir, stored));
  if (keep) db.prepare("UPDATE job_files SET name = ?, description = ?, size = ?, uploaded_by = ?, uploaded_at = datetime('now') WHERE id = ?").run(pdfName(f, r), desc.slice(0, 300), pdf.length, by, keep.id);
  else db.prepare("INSERT INTO job_files (job_id, name, stored, category, description, size, uploaded_by, safety_form_id) VALUES (?, ?, ?, 'Safety form', ?, ?, ?, ?)").run(job.id, pdfName(f, r), stored, desc.slice(0, 300), pdf.length, by, id);
}
const filing = new Map<number, Promise<void>>();
export function fileSafetyForm(id: number, by: string): Promise<void> {
  const p: Promise<void> = (filing.get(id) ?? Promise.resolve()).then(() => toJobFile(id, by))
    .catch((e) => console.error(`Safety form #${id}: couldn't update its copy in the job's files`, e))
    .finally(() => { if (filing.get(id) === p) filing.delete(id); });
  filing.set(id, p); return p;
}
const soon = new Map<number, ReturnType<typeof setTimeout>>();
function fileSoon(id: number, by: string) { clearTimeout(soon.get(id)); soon.set(id, setTimeout(() => { soon.delete(id); void fileSafetyForm(id, by); }, 10000)); }

/** Download reports (reportExport.ts): this form's PDF and its files */
export function safetyFormReport(id: number, by: string) {
  const r = db.prepare("SELECT * FROM safety_forms WHERE id = ?").get(id) as FormRow | undefined; if (!r) return null;
  const f = formOf(r.form); if (!f) return null;
  const files = docsOf(id);
  return { doc: safetyFormPdf(f, recOf(r), files, by), pdfName: pdfName(f, r), files };
}
export { SAFETY_FORMS };
