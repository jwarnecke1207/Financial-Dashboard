import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { db } from "./db";

/*
  A copy of every video that plays in any browser (the owner, 2026-11-18, after Tanner couldn't watch the Emerald Isle bid's video: a 5.3K
  H.265 drone recording, which Chrome and Firefox on most Windows PCs can't play). Each video put on a record (a bid's packet, a job's files,
  any addDocRoutes table: docFiles.ts addStreamSource registers them here) is looked at with ffmpeg once:
    - already plays everywhere (H.264 up to 4K in .mp4/.mov/.m4v, or a .webm): web_copy = "-", nothing made;
    - otherwise a 1080p H.264 .mp4 is made next to it (<stored>.web.mp4, fast start), web_copy = that name; "!" = it couldn't be made.
  View plays the copy (docFiles.ts fileStream); Download still gives the original. One video at a time, at the lowest priority and 2 threads,
  so the dashboard stays quick; started by every upload (kickVideos) and every 30 minutes for files added any other way (a won bid's
  packet copied to the job, a zip unpacked). Needs ffmpeg on the server (Dockerfile); without it nothing is marked, so it catches up later.
*/
const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const VIDEO = /\.(mp4|mov|m4v|webm|avi|wmv|mkv|mts|m2ts|3gp|mpe?g)$/i;
const LIMIT_MS = 45 * 60e3; // a conversion taking longer than this is stopped
type Source = { table: string; fk: string; root: string };
const SOURCES = new Map<string, Source>();

/** a table of record files (docFiles.ts addStreamSource): gets its web_copy column */
export function videoSource(folder: string, s: Source) { SOURCES.set(folder, s); webCol(s); }
const ready = new Set<string>();
/** the table's web_copy column (added once; a table made later than its routes gets it on first use) */
export function webCol(s: Source) {
  if (ready.has(s.table)) return;
  try { db.exec(`ALTER TABLE ${s.table} ADD COLUMN web_copy TEXT`); ready.add(s.table); } catch (e) { if (/duplicate column/i.test(String(e))) ready.add(s.table); }
}
/** the playable copy's path for a row, if one was made */
export function webCopyPath(s: Source, parent: number, webCopy: string | null | undefined): string | null {
  if (!webCopy || webCopy === "-" || webCopy === "!" || /[\\/]/.test(webCopy)) return null;
  const p = path.join(s.root, String(parent), webCopy); return fs.existsSync(p) ? p : null;
}

let on = false, busy = false, again = false, missing = false;
export function startVideoCopies() {
  if (on) return; on = true; kickVideos();
  setInterval(kickVideos, 30 * 60e3).unref();
}
/** look for videos without a copy decision (after an upload; cheap when there are none) */
export function kickVideos() {
  if (!on || missing) return;
  if (busy) { again = true; return; }
  busy = true;
  void sweep().catch((e) => console.error("Video copies:", e)).finally(() => { busy = false; if (again) { again = false; kickVideos(); } });
}

async function sweep() {
  for (const s of SOURCES.values()) {
    webCol(s);
    const rows = (db.prepare(`SELECT id, name, stored, ${s.fk} AS parent FROM ${s.table} WHERE removed_at IS NULL AND web_copy IS NULL`).all() as { id: number; name: string; stored: string; parent: number }[])
      .filter((r) => VIDEO.test(r.name));
    for (const r of rows) { await one(s, r); if (missing) return; }
  }
}

/** run ffmpeg; resolves with its exit code and the end of what it said (-1: couldn't start it) */
function ff(args: string[], limitMs: number): Promise<{ code: number; err: string }> {
  return new Promise((resolve) => {
    let err = "", done = false;
    const p = spawn(FFMPEG, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    try { if (p.pid) os.setPriority(p.pid, 19); } catch { /* still runs */ }
    const t = setTimeout(() => { p.kill("SIGKILL"); err += "\n(stopped: took too long)"; }, limitMs);
    p.stderr.on("data", (c: Buffer) => { err = (err + c.toString()).slice(-6000); });
    p.on("error", (e: NodeJS.ErrnoException) => { if (done) return; done = true; clearTimeout(t); resolve({ code: -1, err: e.code || e.message }); });
    p.on("close", (code) => { if (done) return; done = true; clearTimeout(t); resolve({ code: code ?? 1, err }); });
  });
}

/** what's in a video file: from ffmpeg's description of it (no ffprobe needed) */
export function describe(text: string) {
  const v = /Stream #\S+.*?: Video: (\w+)[^\n]*/.exec(text), a = /Stream #\S+.*?: Audio: (\w+)/.exec(text);
  if (!v) return null;
  const dims = /, (\d{2,5})x(\d{2,5})/.exec(v[0]), pix = /^Video: \w+[^,]*, (\w+)/.exec(v[0].slice(v[0].indexOf("Video:")));
  return { codec: v[1], pix: pix?.[1] || "", w: Number(dims?.[1] || 0), h: Number(dims?.[2] || 0), audio: a?.[1] || "" };
}
/** does the original already play in every browser? */
export function playsEverywhere(name: string, d: NonNullable<ReturnType<typeof describe>>) {
  const ext = (name.split(".").pop() || "").toLowerCase();
  if (ext === "webm") return ["vp8", "vp9", "av1"].includes(d.codec);
  return ["mp4", "mov", "m4v"].includes(ext) && d.codec === "h264" && /^yuvj?420p$/.test(d.pix) && Math.max(d.w, d.h) <= 3840
    && (!d.audio || d.audio === "aac" || d.audio === "mp3");
}

async function one(s: Source, r: { id: number; name: string; stored: string; parent: number }) {
  const dir = path.join(s.root, String(r.parent)), src = path.join(dir, r.stored);
  const mark = (v: string) => db.prepare(`UPDATE ${s.table} SET web_copy = ? WHERE id = ? AND web_copy IS NULL`).run(v, r.id);
  if (!fs.existsSync(src)) { mark("!"); return; }
  const probe = await ff(["-hide_banner", "-i", src], 60e3);
  if (probe.code === -1) { missing = true; console.log(`Video copies: ffmpeg isn't on this server (${probe.err}); videos play as they are`); return; }
  const d = describe(probe.err);
  if (!d) { mark("!"); console.log(`Video copies: ${s.table} #${r.id} "${r.name}" has no video in it`); return; }
  if (playsEverywhere(r.name, d)) { mark("-"); return; }
  const out = `${r.stored}.web.mp4`, part = path.join(dir, `${out}.part`), t0 = Date.now();
  const res = await ff(["-hide_banner", "-loglevel", "error", "-y", "-i", src, "-map", "0:v:0", "-map", "0:a:0?",
    "-vf", "scale='if(gte(iw,ih),min(1920,iw),-2)':'if(gte(iw,ih),-2,min(1920,ih))',format=yuv420p",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-threads", "2", "-c:a", "aac", "-b:a", "128k", "-ac", "2",
    "-movflags", "+faststart", "-f", "mp4", part], LIMIT_MS);
  if (res.code !== 0 || !fs.existsSync(part) || !fs.statSync(part).size) {
    fs.rm(part, { force: true }, () => undefined); mark("!");
    console.log(`Video copies: couldn't make a playable copy of ${s.table} #${r.id} "${r.name}" (${d.codec} ${d.w}x${d.h}): ${res.err.trim().split("\n").slice(-2).join(" ").slice(0, 300)}`);
    return;
  }
  fs.renameSync(part, path.join(dir, out));
  if (!mark(out).changes) { fs.rm(path.join(dir, out), { force: true }, () => undefined); return; } // (decided some other way meanwhile)
  console.log(`Video copies: ${s.table} #${r.id} "${r.name}" (${d.codec} ${d.w}x${d.h}) -> 1080p copy in ${Math.round((Date.now() - t0) / 1000)} s`);
}
