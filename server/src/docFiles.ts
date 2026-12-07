import { Router, Request, Response } from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { db, dataDir } from "./db";
import { signTicket, readTicket } from "./auth";
import { videoSource, webCopyPath, kickVideos, webCol } from "./videoCopy";

/*
  Documents kept with a record (photos, videos, PDFs, any kind of file), in <data folder>/<folder>/<record id>/ under random names.
  Uploads are written to disk as they arrive (up to 500 MB, or a record kind's own `maxBytes`). Photos, PDFs and videos open in the browser; anything else downloads.
  A removed document is hidden and moved to _removed, never erased.
    addDocRoutes(router, { table: "jsa_files", fk: "jsa_id", parent: "jsas", folder: "jsa-files", who })
  gives POST /:id/files?name=, GET /files/:fileId (?view=1), GET /files/:fileId/link and DELETE /files/:fileId.
*/
const MAX_BYTES = 500 * 1024 * 1024;
const KEEP_FREE = 5 * 1024 * 1024 * 1024;
const TYPES: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", heic: "image/heic", mp4: "video/mp4", mov: "video/quicktime", m4v: "video/mp4", webm: "video/webm" };
const INLINE = new Set(["pdf", "png", "jpg", "jpeg", "gif", "webp", "mp4", "mov", "m4v", "webm"]);
/* Videos and big files straight from the server (the owner, 2026-11-18: "is there a reason someone who has access cant view or download a
   video?"): the page used to pull the whole file into the browser before showing or saving it, so a big video sat on Loading or gave up.
   GET /files/:fileId/link checks the person exactly like opening the file (sign-in, company, PIN, the record's own rule) and gives a link
   /file-stream/<folder>/<fileId>/<ticket> good for 4 hours (like a PIN pass), for that one file and login; the link plays a video in pieces
   (Range requests: it starts at once and skips ahead) or downloads it (?dl=1). It stops working if the login is turned off, dismissed, merged
   or signed out by a reset, or the file is removed. */
const LINK_MINUTES = 240;
const STREAMS = new Map<string, { table: string; fk: string; root: string }>();
/** a kind of record file the stream link serves: <data folder>/<folder>/<parent id>/<stored>, rows in `table` (name, stored, removed_at) */
export const addStreamSource = (folder: string, table: string, fk: string) => { const s = { table, fk, root: path.join(dataDir, folder) }; STREAMS.set(folder, s); videoSource(folder, s); }; // (and its videos get a copy that plays everywhere: videoCopy.ts)
/** the link for one file, after the caller checked the login may open it (job files: jobFiles.ts) */
export const streamLink = (folder: string, fid: number, uid: number) => `/file-stream/${encodeURIComponent(folder)}/${fid}/${signTicket(`doc:${folder}:${fid}`, uid, LINK_MINUTES).token}`;
const extOf = (n: string) => (n.includes(".") ? n.split(".").pop()!.toLowerCase() : "");
export class DocError extends Error { constructor(public status: number, message: string) { super(message); } }
type Who = (req: Request, edit?: boolean, parentId?: number, act?: "upload" | "remove") => { name: string };

/** after: called once a document was added to or removed from a record (e.g. to refresh a copy kept elsewhere)
    maxBytes: this record kind's own ceiling, if bigger uploads are needed there (default 500 MB) */
export function addDocRoutes(router: Router, o: { table: string; fk: string; parent: string; folder: string; who: Who; after?: (parentId: number, by: string) => void; maxBytes?: number }) {
  const root = path.join(dataDir, o.folder);
  const cap = o.maxBytes ?? MAX_BYTES, capGb = Math.round((cap / (1024 * 1024 * 1024)) * 10) / 10;
  const capMsg = cap >= 1024 * 1024 * 1024 ? `${capGb} GB` : `${Math.round(cap / (1024 * 1024))} MB`;
  addStreamSource(o.folder, o.table, o.fk);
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
      const len = Number(req.headers["content-length"] || 0);
      if (len > cap) throw new DocError(413, `That file is over ${capMsg}`);
      const dir = path.join(root, String(id)), stored = crypto.randomUUID(), dest = path.join(dir, stored);
      fs.mkdirSync(dir, { recursive: true });
      // the server's disk is small (64 GB): a full disk stops every save on the dashboard, so keep 5 GB free
      const st = fs.statfsSync(dir), free = st.bavail * st.bsize;
      if (len && free - len < KEEP_FREE) throw new DocError(507, "The server is running out of space for files. Ask the owner to make room before adding this one.");
      const out = fs.createWriteStream(dest); let size = 0, bad = "";
      req.on("data", (c: Buffer) => { size += c.length; if (size > cap && !bad) { bad = `That file is over ${capMsg}`; req.unpipe(out); out.destroy(); } });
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
        kickVideos(); // (a video: its playable copy, videoCopy.ts)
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
  router.get("/files/:fid(\\d+)/link", (req, res) => {
    try {
      const f = row(req.params.fid); o.who(req, false, f.parent);
      const uid = Number((req as Request & { user?: { id?: number } }).user?.id); if (!uid) throw new DocError(401, "Please sign in again");
      res.json({ url: streamLink(o.folder, f.id, uid), name: f.name, size: f.size });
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

/** a link's login is still good: not turned off, dismissed or merged, and the link was made after its last forced sign-out (endSignIns) */
export function linkUserOk(uid: number, iat: number): boolean {
  const u = db.prepare("SELECT login_off AS off, active, merged_into AS merged, tokens_after AS after FROM users WHERE id = ?").get(uid) as { off: number; active: number; merged: number | null; after: number | null } | undefined;
  return !!u && !u.off && !!u.active && !u.merged && !(u.after && iat < u.after);
}

/** GET /file-stream/:folder/:fid/:t (index.ts, before sign-in: the ticket is the sign-in): a file from GET /files/:fileId/link, in pieces */
export function fileStream(req: Request, res: Response) {
  const text = (status: number, msg: string) => res.status(status).type("text/plain").send(msg);
  try {
    const folder = String(req.params.folder || ""), fid = Number(req.params.fid), s = STREAMS.get(folder);
    const t = s && Number.isInteger(fid) ? readTicket(String(req.params.t || ""), `doc:${folder}:${fid}`) : null;
    if (!s || !t) return text(401, "This link ran out. Open the file again from the dashboard.");
    if (!linkUserOk(t.uid, t.iat)) return text(401, "This link stopped working. Sign in and open the file again.");
    webCol(s);
    const f = db.prepare(`SELECT name, stored, ${s.fk} AS parent, web_copy FROM ${s.table} WHERE id = ? AND removed_at IS NULL`).get(fid) as { name: string; stored: string; parent: number; web_copy: string | null } | undefined;
    let p = f ? path.join(s.root, String(f.parent), f.stored) : "";
    if (!f || !fs.existsSync(p)) return text(404, "That file isn't here any more.");
    // View plays a video's copy that plays everywhere when one was made (videoCopy.ts); Download (?dl=1) always gives the original
    const web = req.query.dl !== "1" ? webCopyPath(s, f.parent, f.web_copy) : null; if (web) { p = web; f.name = f.name.replace(/\.[^.]*$/, "") + ".mp4"; }
    const size = fs.statSync(p).size, ext = extOf(f.name), inline = req.query.dl !== "1" && INLINE.has(ext);
    res.set({
      "Content-Type": TYPES[ext] ?? "application/octet-stream",
      "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      "Accept-Ranges": "bytes", "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer",
    });
    let a = 0, b = size - 1;
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || "").trim());
    if (m && (m[1] || m[2])) {
      if (m[1]) { a = Number(m[1]); if (m[2]) b = Math.min(Number(m[2]), size - 1); } else a = Math.max(0, size - Number(m[2]));
      if (a > b || a >= size) return res.status(416).set("Content-Range", `bytes */${size}`).end();
      res.status(206).set("Content-Range", `bytes ${a}-${b}/${size}`);
    }
    res.set("Content-Length", String(size ? b - a + 1 : 0));
    if (req.method === "HEAD" || !size) return res.end();
    const rs = fs.createReadStream(p, { start: a, end: b });
    rs.on("error", () => res.destroy()); res.on("close", () => rs.destroy());
    rs.pipe(res);
  } catch (e) { console.error("file stream", e); if (!res.headersSent) text(500, "Server error"); }
}
