import { Router, Request } from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { db, dataDir } from "./db";

/*
  Documents kept with a record (photos, videos, PDFs, any kind of file), in <data folder>/<folder>/<record id>/ under random names.
  Uploads are written to disk as they arrive (up to 500 MB). Photos, PDFs and videos open in the browser; anything else downloads.
  A removed document is hidden and moved to _removed, never erased.
    addDocRoutes(router, { table: "jsa_files", fk: "jsa_id", parent: "jsas", folder: "jsa-files", who })
  gives POST /:id/files?name=, GET /files/:fileId (?view=1) and DELETE /files/:fileId.
*/
const MAX_BYTES = 500 * 1024 * 1024;
const TYPES: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", heic: "image/heic", mp4: "video/mp4", mov: "video/quicktime", m4v: "video/mp4" };
const INLINE = new Set(["pdf", "png", "jpg", "jpeg", "gif", "webp", "mp4", "mov", "m4v"]);
const extOf = (n: string) => (n.includes(".") ? n.split(".").pop()!.toLowerCase() : "");
export class DocError extends Error { constructor(public status: number, message: string) { super(message); } }
type Who = (req: Request, edit?: boolean, parentId?: number, act?: "upload" | "remove") => { name: string };

/** after: called once a document was added to or removed from a record (e.g. to refresh a copy kept elsewhere) */
export function addDocRoutes(router: Router, o: { table: string; fk: string; parent: string; folder: string; who: Who; after?: (parentId: number, by: string) => void }) {
  const root = path.join(dataDir, o.folder);
  const fail = (res: any, e: unknown) => {
    if (res.headersSent) return;
    const err = e as { status?: number; message?: string };
    if (typeof err?.status === "number") return res.status(err.status).json({ error: err.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  };
  const row = (id: unknown) => {
    const f = db.prepare(`SELECT id, ${o.fk} AS parent, name, stored, size FROM ${o.table} WHERE id = ? AND removed_at IS NULL`).get(Number(id)) as { id: number; parent: number; name: string; stored: string; size: number } | undefined;
    if (!f) throw new DocError(404, "File not found");
    return f;
  };
  router.post("/:id(\\d+)/files", (req, res) => {
    try {
      const id = Number(req.params.id), w = o.who(req, true, id, "upload");
      if (!db.prepare(`SELECT 1 AS x FROM ${o.parent} WHERE id = ?`).get(id)) throw new DocError(404, "Not found");
      const name = String(req.query.name ?? "").replace(/[\\/\u0000-\u001f]/g, " ").trim().slice(0, 150);
      if (!name) throw new DocError(400, "The file needs a name");
      if (Number(req.headers["content-length"] || 0) > MAX_BYTES) throw new DocError(413, "That file is over 500 MB");
      const dir = path.join(root, String(id)), stored = crypto.randomUUID(), dest = path.join(dir, stored);
      fs.mkdirSync(dir, { recursive: true });
      const out = fs.createWriteStream(dest); let size = 0, bad = "";
      req.on("data", (c: Buffer) => { size += c.length; if (size > MAX_BYTES && !bad) { bad = "That file is over 500 MB"; req.unpipe(out); out.destroy(); } });
      req.pipe(out);
      const drop = () => fs.rm(dest, { force: true }, () => undefined);
      out.on("error", () => { drop(); fail(res, new DocError(500, "The file could not be saved")); });
      req.on("aborted", () => { out.destroy(); drop(); });
      out.on("close", () => {
        if (bad) { drop(); return fail(res, new DocError(413, bad)); }
        if (!size) { drop(); return fail(res, new DocError(400, "No file received")); }
        if (res.headersSent) return;
        const r = db.prepare(`INSERT INTO ${o.table} (${o.fk}, name, stored, size, uploaded_by) VALUES (?, ?, ?, ?, ?)`).run(id, name, stored, size, w.name);
        res.json({ ok: true, id: Number(r.lastInsertRowid) });
        o.after?.(id, w.name);
      });
    } catch (e) { fail(res, e); }
  });
  router.get("/files/:fid(\\d+)", (req, res) => {
    try {
      const f = row(req.params.fid); o.who(req, false, f.parent); const p = path.join(root, String(f.parent), f.stored);
      if (!fs.existsSync(p)) throw new DocError(404, "The file is missing from the server's storage");
      const ext = extOf(f.name), inline = req.query.view === "1" && INLINE.has(ext);
      res.setHeader("Content-Type", TYPES[ext] ?? "application/octet-stream");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self' data:");
      res.setHeader("Content-Length", String(f.size));
      res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`);
      fs.createReadStream(p).pipe(res);
    } catch (e) { fail(res, e); }
  });
  router.delete("/files/:fid(\\d+)", (req, res) => {
    try {
      const f = row(req.params.fid), w = o.who(req, true, f.parent, "remove");
      const from = path.join(root, String(f.parent), f.stored), to = path.join(root, "_removed");
      try { fs.mkdirSync(to, { recursive: true }); if (fs.existsSync(from)) fs.renameSync(from, path.join(to, `${f.parent}-${f.stored}`)); } catch { /* the row is hidden either way */ }
      db.prepare(`UPDATE ${o.table} SET removed_at = datetime('now'), removed_by = ? WHERE id = ?`).run(w.name, f.id);
      res.json({ ok: true });
      o.after?.(f.parent, w.name);
    } catch (e) { fail(res, e); }
  });
  /** a record's documents on disk (for its PDF) */
  return (id: number) => (db.prepare(`SELECT name, stored, size, uploaded_at AS at FROM ${o.table} WHERE ${o.fk} = ? AND removed_at IS NULL ORDER BY id`).all(id) as { name: string; stored: string; size: number; at: string }[])
    .map((f) => ({ ...f, path: path.join(root, String(id), f.stored) }));
}
