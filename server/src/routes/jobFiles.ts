import express, { Router, Request } from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { db, dataDir } from "../db";
import { whoIs, can, jobAllowed, deniedMessage, Level } from "../access";

/*
  Files kept with a job (invoices, contracts, permits, photos...). Logins with Job files access (change access to upload or remove), on jobs inside their company and job codes.
  The files live on the same volume as the database, in <data folder>/job-files/<job id>/, under random names; the real name,
  category and description are in the job_files table. A removed file is hidden, not erased (it moves to the _removed folder).
*/
export const jobFilesRouter = Router();

class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }
function needAdmin(req: Request, jobId: number, level: Level = "view") {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "jobfiles", level)) throw new HttpError(403, deniedMessage("jobfiles", level));
  if (!jobAllowed(w, jobId)) throw new HttpError(403, "That job is outside your company or job codes");
}
const jobOfFile = (id: number) => (db.prepare("SELECT job_id FROM job_files WHERE id = ?").get(id) as { job_id: number } | undefined)?.job_id ?? -1;
const fail = (res: any, e: unknown) => {
  if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
  console.error(e); res.status(500).json({ error: "Server error" });
};

const MAX_BYTES = 25 * 1024 * 1024;
const root = path.join(dataDir, "job-files");
const BLOCKED = new Set(["exe", "bat", "cmd", "com", "scr", "msi", "js", "mjs", "vbs", "ps1", "html", "htm", "svg", "jar", "sh", "dll", "php"]);
const MIME: Record<string, string> = {
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", xls: "application/vnd.ms-excel", csv: "text/csv",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", doc: "application/msword", txt: "text/plain",
  zip: "application/zip", msg: "application/vnd.ms-outlook", eml: "message/rfc822",
};
const INLINE = new Set(["pdf", "png", "jpg", "jpeg", "gif", "webp"]); // only these can be opened in the browser; everything else downloads
const CATEGORIES = ["Invoice", "Vendor bill", "Contract", "Permit", "Photo", "Report", "Bore log", "Field ticket", "As-built", "Construction order", "Other"]; // As-built and Construction order added 2026-11-10
const extOf = (n: string) => (n.includes(".") ? n.split(".").pop()!.toLowerCase() : "");

type FileRow = { id: number; job_id: number; name: string; stored: string; category: string; description: string | null; size: number; uploaded_by: string; uploaded_at: string };

jobFilesRouter.get("/:jobId", (req, res) => {
  try {
    needAdmin(req, Number(req.params.jobId));
    const rows = db.prepare("SELECT id, name, category, description, size, uploaded_by AS by, uploaded_at AS at FROM job_files WHERE job_id = ? AND removed_at IS NULL ORDER BY id DESC").all(Number(req.params.jobId));
    res.json({ files: rows, categories: CATEGORIES });
  } catch (e) { fail(res, e); }
});

jobFilesRouter.post("/:jobId", express.raw({ type: () => true, limit: MAX_BYTES + 1024 }), (req, res) => {
  try {
    needAdmin(req, Number(req.params.jobId), "edit");
    const jobId = Number(req.params.jobId);
    if (!db.prepare("SELECT 1 AS x FROM jobs WHERE id = ?").get(jobId)) throw new HttpError(404, "Job not found");
    const buf = req.body as Buffer;
    if (!Buffer.isBuffer(buf) || !buf.length) throw new HttpError(400, "No file received");
    if (buf.length > MAX_BYTES) throw new HttpError(413, "That file is over 25 MB");
    let name = String(req.query.name ?? "").replace(/[\\/\u0000-\u001f]/g, " ").trim().slice(0, 150);
    if (!name) throw new HttpError(400, "The file needs a name");
    const ext = extOf(name);
    if (BLOCKED.has(ext)) throw new HttpError(400, `.${ext} files can't be stored here. Zip it first if you need to keep it.`);
    const category = CATEGORIES.includes(String(req.query.category)) ? String(req.query.category) : "Other";
    const description = String(req.query.description ?? "").trim().slice(0, 300) || null;
    const dir = path.join(root, String(jobId)); fs.mkdirSync(dir, { recursive: true });
    const stored = crypto.randomUUID();
    fs.writeFileSync(path.join(dir, stored), buf);
    const r = db.prepare("INSERT INTO job_files (job_id, name, stored, category, description, size, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?)").run(jobId, name, stored, category, description, buf.length, req.user!.name);
    res.json({ ok: true, id: Number(r.lastInsertRowid) });
  } catch (e) { fail(res, e); }
});

jobFilesRouter.get("/file/:id", (req, res) => {
  try {
    needAdmin(req, jobOfFile(Number(req.params.id)));
    const f = db.prepare("SELECT * FROM job_files WHERE id = ? AND removed_at IS NULL").get(Number(req.params.id)) as FileRow | undefined;
    if (!f) throw new HttpError(404, "File not found");
    const p = path.join(root, String(f.job_id), f.stored);
    if (!fs.existsSync(p)) throw new HttpError(404, "The file is missing from the server's storage");
    const ext = extOf(f.name), inline = req.query.view === "1" && INLINE.has(ext);
    res.setHeader("Content-Type", MIME[ext] ?? "application/octet-stream");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self' data:");
    res.setHeader("Content-Length", String(f.size));
    res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`);
    fs.createReadStream(p).pipe(res);
  } catch (e) { fail(res, e); }
});

jobFilesRouter.delete("/file/:id", (req, res) => {
  try {
    needAdmin(req, jobOfFile(Number(req.params.id)), "edit");
    const f = db.prepare("SELECT * FROM job_files WHERE id = ? AND removed_at IS NULL").get(Number(req.params.id)) as FileRow | undefined;
    if (!f) throw new HttpError(404, "File not found");
    const from = path.join(root, String(f.job_id), f.stored), to = path.join(root, "_removed");
    try { fs.mkdirSync(to, { recursive: true }); if (fs.existsSync(from)) fs.renameSync(from, path.join(to, `${f.job_id}-${f.stored}`)); } catch { /* the row is hidden either way */ }
    db.prepare("UPDATE job_files SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(req.user!.name, f.id);
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});
