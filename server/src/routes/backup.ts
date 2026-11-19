import express, { NextFunction, Request, Response } from "express";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { Readable } from "stream";
import archiver from "archiver";
import * as sqlite from "node:sqlite";
import { db, dataDir } from "../db";
import { whoIs, isArchitect, Who } from "../access";
import { requireAuth, signTicket, readTicket } from "../auth";

/*
  Backup: everything the dashboard keeps, in one .zip.
    database/timeentry.db   a clean copy of the database, made while the site keeps running (every table: time, people, jobs,
                            payroll settings, approvals, permits, logins, and the history kept for deletes, merges and imports)
    spreadsheets/*.csv      each table as a spreadsheet that opens in Excel (password columns left out)
    files/...               every uploaded file: Job Files and the Document Inbox PDFs
    manifest.json, README.txt   what's inside, how many rows each table had, and the database's own check
  Two ways in:
    - the Download backup button (Backups page, full-access logins): it asks for a link that works once, for 2 minutes,
      so the browser downloads the zip itself instead of holding ~1 GB in the page
    - the nightly copy on the office PC: it sends the X-Backup-Key header, which must match BACKUP_KEY on the server
      (32+ characters; the PC's setup script makes one). No BACKUP_KEY, no nightly copy. It asks for the zip without the
      uploaded files (?files=0: the database and spreadsheets, small enough to keep 30 of), then keeps its own copy of the files
      up to date with GET /backup/files (the list) and GET /backup/file?rel= (one file): only new or changed ones come down,
      so the photos and videos (several GB) aren't downloaded every night.
  One backup at a time; each is written to backup_log.
*/

export const backupRouter = express.Router();

const tmpDir = path.join(dataDir, ".backup-tmp");
const LIVE = ["timeentry.db", "timeentry.db-wal", "timeentry.db-shm"];
// the live database is copied cleanly instead; old one-time safety copies (backup-*.db) and the disk's own folder are left out
const skipTop = (name: string) => LIVE.includes(name) || name === ".backup-tmp" || name === "lost+found" || /^backup-.*\.db$/i.test(name);

const keyOn = () => (process.env.BACKUP_KEY || "").length >= 32;
const sha = (s: string) => crypto.createHash("sha256").update(s).digest();
const keyOk = (k: string) => keyOn() && crypto.timingSafeEqual(sha(k), sha(process.env.BACKUP_KEY || ""));

function fullOnly(req: Request, res: Response, next: NextFunction) {
  const w = req.user ? whoIs(req.user.id) : null;
  if (!w?.full) return res.status(403).json({ error: "Backups are for full-access logins" });
  res.locals.who = w; next();
}

function listFiles() {
  const out: { abs: string; rel: string; size: number }[] = [];
  const walk = (dir: string, rel: string) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!rel && skipTop(d.name)) continue;
      const abs = path.join(dir, d.name), r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) walk(abs, r);
      else if (d.isFile()) out.push({ abs, rel: r, size: fs.statSync(abs).size });
    }
  };
  walk(dataDir, "");
  return out;
}
const liveDbBytes = () => LIVE.reduce((a, f) => { try { return a + fs.statSync(path.join(dataDir, f)).size; } catch { return a; } }, 0);

/** 2026-10-21-0200, in Central time */
function stamp() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}-${p.hour}${p.minute}`;
}

/** A clean copy of the live database (Node's online backup, so the site isn't held up; VACUUM INTO where that's missing). */
async function copyDb(to: string) {
  const backup = (sqlite as unknown as { backup?: (src: sqlite.DatabaseSync, dest: string) => Promise<number> }).backup;
  if (typeof backup === "function") await backup(db, to);
  else db.exec(`VACUUM INTO '${to.replace(/'/g, "''")}'`);
}

const cell = (v: unknown) => {
  if (v == null) return "";
  if (v instanceof Uint8Array) return `[${v.length} bytes]`;
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const SECRET_COL = /password|secret|token|hash/i;
/** One table as a CSV, a piece at a time (time_entries is big). Starts with a BOM so Excel reads it as UTF-8. */
function* csv(snap: sqlite.DatabaseSync, table: string) {
  const cols = (snap.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name).filter((c) => !SECRET_COL.test(c));
  if (!cols.length) return;
  let buf = "﻿" + cols.map(cell).join(",") + "\r\n";
  const rows = snap.prepare(`SELECT ${cols.map((c) => `"${c.replace(/"/g, '""')}"`).join(", ")} FROM "${table}"`).iterate() as Iterable<Record<string, unknown>>;
  for (const r of rows) {
    buf += cols.map((c) => cell(r[c])).join(",") + "\r\n";
    if (buf.length > 1 << 16) { yield Buffer.from(buf, "utf8"); buf = ""; }
  }
  if (buf) yield Buffer.from(buf, "utf8");
}

const readme = (m: { madeCentral: string; by: string; databaseCheck: string; tables: Record<string, number>; files: { count: number; bytes: number }; filesIncluded?: boolean }) => `Bobcat Contracting dashboard backup
Made ${m.madeCentral} (Central time) by ${m.by}.

database/timeentry.db
  The whole database: time entries, employees, jobs, customers, payroll settings and approvals, permits and permit requests,
  logins and their access, and the history the dashboard keeps (deleted time, merged people, import matches, the inbox).
  The database's own check said: ${m.databaseCheck}
  It opens in "DB Browser for SQLite" (free). To put it back, it replaces timeentry.db on the server (/srv/bobcat/data on the
  Azure server), which replaces everything there now, so do that only with help.

spreadsheets/
  Each table as a CSV that opens in Excel. time_entries is the time; users is the employees and logins; jobs is the jobs.
  Password columns are left out. ${Object.keys(m.tables).length} tables, ${Object.values(m.tables).reduce((a, b) => a + b, 0).toLocaleString("en-US")} rows in all.

files/
  ${m.filesIncluded === false ? `Not in this zip (the nightly copy keeps the files in its own Files folder, next to these zips). The server had ` : "Every uploaded file ("}${m.files.count.toLocaleString("en-US")} files${m.filesIncluded === false ? "." : "):"} files/job-files are the Job Files, by job; files/inbox are the Document Inbox PDFs; files/fleet-files are the Fleet permit and cab card copies, by asset; files/incident-files are the incident report documents, by report; files/audit-files are the daily safety audit documents, by audit; files/jsa-files are the JSA documents, by JSA.

Keep this zip somewhere only the office can open. Passwords can't be read from it (only scrambled bcrypt versions are kept),
but it has everyone's names, employee numbers, hours and pay settings.
`;

let running = false;
const usedTickets = new Map<string, number>();

/** What the Backups page shows: how big a backup is, whether the nightly copy is on, and the last 30 backups. */
backupRouter.get("/status", requireAuth, fullOnly, (_req, res) => {
  const files = listFiles();
  res.json({
    nightlyKey: keyOn(), running, canDownload: isArchitect((res.locals.who as Who).id), files: files.length, bytes: files.reduce((a, f) => a + f.size, 0) + liveDbBytes(),
    recent: db.prepare("SELECT id, at, kind, by_name AS by, bytes, files, ok, note FROM backup_log ORDER BY id DESC LIMIT 30").all(),
    lastNightly: db.prepare("SELECT at FROM backup_log WHERE kind = 'nightly' AND ok = 1 ORDER BY id DESC LIMIT 1").get() ?? null,
  });
});

/* The nightly copy's own copy of the uploaded files: the list (path, size, when changed), and one file at a time. Backup key only. */
const keyGuard = (req: Request, res: Response, next: NextFunction) => {
  const key = req.get("x-backup-key");
  if (key === undefined || !keyOk(key)) return res.status(401).type("text").send(keyOn() ? "Wrong backup key" : "The nightly backup isn't turned on: BACKUP_KEY isn't set on the server");
  next();
};
backupRouter.get("/files", keyGuard, (_req, res) => {
  const files = listFiles();
  res.json({ files: files.map((f) => ({ rel: f.rel, size: f.size, mtime: Math.round(fs.statSync(f.abs).mtimeMs) })), count: files.length, bytes: files.reduce((a, f) => a + f.size, 0) });
});
backupRouter.get("/file", keyGuard, (req, res) => {
  const rel = String(req.query.rel || "");
  const abs = path.resolve(dataDir, rel);
  // only a real uploaded file under the data folder: no climbing out of it, not the live database, not the backup's scratch folder
  if (!rel || rel.includes("..") || !abs.startsWith(path.resolve(dataDir) + path.sep) || skipTop(rel.split("/")[0]) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) return res.status(404).type("text").send("No such file");
  res.setHeader("Content-Type", "application/octet-stream"); res.setHeader("Content-Length", String(fs.statSync(abs).size)); res.setHeader("Cache-Control", "no-store");
  fs.createReadStream(abs).pipe(res);
});

/** A download link that works once, for 2 minutes. The Architect only (the owner, 2026-11-19, the security check: a backup is an unlocked
    copy of everything; other full-access logins still see the Backups page and the nightly copy's status). */
backupRouter.post("/ticket", requireAuth, fullOnly, (_req, res) => {
  const w = res.locals.who as Who;
  if (!isArchitect(w.id)) return res.status(403).json({ error: "Only the owner (the Architect) downloads backups" });
  res.json({ url: "/backup/download?t=" + encodeURIComponent(signTicket("backup", w.id).token) });
});

backupRouter.get("/download", async (req, res) => {
  let kind: "download" | "nightly", by: string;
  const key = req.get("x-backup-key");
  if (key !== undefined) {
    if (!keyOk(key)) return res.status(401).type("text").send(keyOn() ? "Wrong backup key" : "The nightly backup isn't turned on: BACKUP_KEY isn't set on the server");
    kind = "nightly"; by = req.query.files === "0" ? "Nightly copy (database)" : "Nightly copy";
  } else {
    const t = readTicket(String(req.query.t || ""), "backup");
    const w = t && !usedTickets.has(t.id) ? whoIs(t.uid) : null;
    if (!t || !w?.full || !isArchitect(w.id)) return res.status(401).type("text").send("This download link has expired or was already used. Go back and press Download backup again.");
    usedTickets.set(t.id, Date.now());
    for (const [id, at] of usedTickets) if (Date.now() - at > 10 * 60e3) usedTickets.delete(id);
    kind = "download"; by = w.name;
  }
  if (running) return res.status(409).type("text").send("A backup is already being made. Try again in a few minutes.");
  running = true;

  const logId = Number(db.prepare("INSERT INTO backup_log (kind, by_name) VALUES (?, ?)").run(kind, by).lastInsertRowid);
  const record = (ok: boolean, bytes: number, files: number, note: string | null) =>
    db.prepare("UPDATE backup_log SET ok = ?, bytes = ?, files = ?, note = ? WHERE id = ?").run(ok ? 1 : 0, bytes, files, note, logId);
  let snapPath = "", snap: sqlite.DatabaseSync | null = null;
  const cleanup = () => { try { snap?.close(); } catch {} snap = null; if (snapPath) fs.rm(snapPath, { force: true }, () => {}); running = false; };

  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    for (const f of fs.readdirSync(tmpDir)) fs.rmSync(path.join(tmpDir, f), { force: true, recursive: true }); // left over from a backup that was cut off
    snapPath = path.join(tmpDir, `snapshot-${Date.now()}.db`);
    await copyDb(snapPath);
    snap = new sqlite.DatabaseSync(snapPath, { readOnly: true });
    const s = snap;
    const databaseCheck = String((s.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check);
    const names = (s.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
    const tables = Object.fromEntries(names.map((t) => [t, Number((s.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get() as { n: number }).n)]));
    const files = listFiles(), byFolder: Record<string, { count: number; bytes: number }> = {};
    for (const f of files) { const top = f.rel.includes("/") ? f.rel.split("/")[0] : "(top)"; const b = (byFolder[top] ||= { count: 0, bytes: 0 }); b.count++; b.bytes += f.size; }
    const madeCentral = stamp();
    const manifest = {
      app: "Bobcat Contracting dashboard", made: new Date().toISOString(), madeCentral, kind, by, databaseCheck, tables, filesIncluded: req.query.files !== "0",
      files: { count: files.length, bytes: files.reduce((a, f) => a + f.size, 0), byFolder },
      notIncluded: ["Readable passwords (only scrambled bcrypt versions exist, in the database copy; the spreadsheets leave them out)",
        "Old one-time safety copies on the server: " + (fs.readdirSync(dataDir).filter((n) => /^backup-.*\.db$/i.test(n)).join(", ") || "none"),
        "The server's own messages"],
    };

    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="bobcat-dashboard-backup-${madeCentral}.zip"`);
    res.setHeader("Cache-Control", "no-store");
    const zip = archiver("zip", { zlib: { level: 6 } });
    let done = false, skipped = 0;
    const note = () => skipped ? `${skipped} file${skipped === 1 ? "" : "s"} went away while the backup was made` : null;
    zip.on("warning", (e) => { skipped++; console.warn("Backup: skipped a file:", e.message); }); // a file deleted between listing and zipping
    zip.on("error", (e) => {
      console.error("Backup failed:", e);
      if (!done) { done = true; record(false, zip.pointer(), files.length, String(e.message).slice(0, 200)); cleanup(); }
      res.destroy(e);
    });
    res.on("finish", () => { if (!done) { done = true; record(true, zip.pointer(), files.length, note()); cleanup(); } });
    res.on("close", () => { if (!done) { done = true; zip.abort(); record(false, zip.pointer(), files.length, "The download stopped before it finished"); cleanup(); } });
    zip.pipe(res);
    zip.append(JSON.stringify(manifest, null, 2), { name: "manifest.json" });
    zip.append(readme(manifest), { name: "README.txt" });
    zip.file(snapPath, { name: "database/timeentry.db" });
    for (const t of names) zip.append(Readable.from(csv(s, t), { objectMode: false }), { name: `spreadsheets/${t}.csv` });
    if (req.query.files !== "0") for (const f of files) zip.file(f.abs, { name: "files/" + f.rel, store: true } as archiver.ZipEntryData); // PDFs don't get smaller; storing them saves time
    await zip.finalize();
  } catch (e) {
    console.error("Backup failed:", e);
    if (!res.headersSent) { record(false, 0, 0, String((e as Error).message).slice(0, 200)); cleanup(); res.status(500).type("text").send("The backup couldn't be made: " + (e as Error).message); }
  }
});
