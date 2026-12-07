import { unzipSync } from "fflate";
import express, { Router, Request } from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import * as XLSX from "xlsx";
import Anthropic from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import { db, dataDir } from "../db";
import { whoIs, can, unlimited, deniedMessage, Who } from "../access";
import { addDocRoutes, DocError } from "../docFiles";
import { bidSchedulePdf, BidRow } from "../bidSchedulePdf";
import { HttpError, centralToday, addDays } from "../shared";
import { mapsOn, tilePass, placePoints } from "../maps";

/*
  Bids (the owner, 2026-11-10: "for the bid jobs, we are given job packets and a schedule of when the bids are due. Id like to create
  something for these guys that uses this kind of schedule"). Replaces the Bid Schedule workbook (Active / Submitted Jobs / Old tabs).
  - The board: bids by due date (this week, next week, later) and the pre-bids, with the workbook's columns: bid date and time, job name,
    work, scope and prints in hand, location, Atmos project analyst, start / in-service, soil type (Dirt / Rock), Bobcat provides materials (Yes / No).
  - Each bid keeps its job packet (bid_files, dropped on it). Claude can read a packet (scope of work, prints) and fill in the bid:
    POST /read (files sent with the request, nothing kept) and POST /:id/read (the files already on the bid).
  - After it's turned in: our price, then won or lost with the low bidder and their price; a won bid becomes a job (its packet copied
    into the job's Files). No bid / cancelled is kept too.
  - POST /import takes the Bid Schedule workbook: every row not already here is added (Active = open, Submitted Jobs = turned in,
    Old = the 2022-23 history with its prices and low bidders).
  Page "bids" (view / change); making the job needs full access + Change on Jobs. Bids aren't held to a company until they become a job.
*/
export const bidsRouter = Router();

db.exec(`
  CREATE TABLE IF NOT EXISTS bids (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer TEXT NOT NULL DEFAULT 'Atmos', name TEXT NOT NULL, work TEXT NOT NULL DEFAULT '', location TEXT NOT NULL DEFAULT '',
    analyst TEXT NOT NULL DEFAULT '', estimator TEXT NOT NULL DEFAULT '', project_no TEXT NOT NULL DEFAULT '',
    bid_date TEXT, bid_time TEXT NOT NULL DEFAULT '', bid_when TEXT NOT NULL DEFAULT '',   -- bid_when: a due date that isn't a date (ASAP, Postponed)
    prebid_date TEXT, prebid_time TEXT NOT NULL DEFAULT '', prebid_place TEXT NOT NULL DEFAULT '', prebid_by TEXT NOT NULL DEFAULT '',
    has_scope INTEGER NOT NULL DEFAULT 0, has_prints INTEGER NOT NULL DEFAULT 0,
    dates TEXT NOT NULL DEFAULT '',                  -- start / in service, as given ("12/1/26 - TBD")
    drill_bid TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', highlights TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open',             -- open, submitted (turned in), won, lost, nobid
    amount REAL, low_bidder TEXT NOT NULL DEFAULT '', low_amount REAL, result_note TEXT NOT NULL DEFAULT '',
    submitted_at TEXT, result_at TEXT, job_id INTEGER, job_number TEXT,
    src TEXT,                                        -- imported: "Old", "Active", "Submitted Jobs"
    created_by TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_by TEXT, updated_at TEXT,
    removed_at TEXT, removed_by TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_bids_date ON bids(bid_date);
  CREATE TABLE IF NOT EXISTS bid_events (id INTEGER PRIMARY KEY AUTOINCREMENT, bid_id INTEGER NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')), by TEXT, what TEXT NOT NULL, note TEXT);
  CREATE INDEX IF NOT EXISTS idx_bid_events ON bid_events(bid_id);
  CREATE TABLE IF NOT EXISTS bid_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT, bid_id INTEGER NOT NULL REFERENCES bids(id),
    name TEXT NOT NULL, stored TEXT NOT NULL, size INTEGER NOT NULL, uploaded_by TEXT, uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
    removed_at TEXT, removed_by TEXT, job_file_id INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_bid_files ON bid_files(bid_id);
`);

/* Work up complete (the owner, 2026-11-16: "a status update that says Work Up Complete and designates it somehow on the page"): a step on an
   open bid (still on the board, so Due this week, Home and the reminders count it as before): the estimate is worked up, ready to turn in.
   workup_at / workup_by; set and taken off from the bid's panel, each in its history. */
try { db.exec("ALTER TABLE bids ADD COLUMN workup_at TEXT"); } catch { /* there already */ }
try { db.exec("ALTER TABLE bids ADD COLUMN workup_by TEXT"); } catch { /* there already */ }
/* Soil type and Materials provided (the owner, 2026-11-17: in place of Drill bid and Estimator, which are no longer shown or typed; what was
   saved in them stays in the table). soil: '' (not said), Dirt or Rock. materials: '' (not said), Y / N.
   Then (owner, same day): the box is "Bobcat provides materials": Y = Bobcat supplies them, N = the customer does. The answers saved
   under the first wording (Y = customer) are swapped once (meta bids_materials_bobcat), so each bid keeps what it meant. */
try { db.exec("ALTER TABLE bids ADD COLUMN soil TEXT NOT NULL DEFAULT ''"); } catch { /* there already */ }
try { db.exec("ALTER TABLE bids ADD COLUMN materials TEXT NOT NULL DEFAULT ''"); } catch { /* there already */ }
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'bids_materials_bobcat'").get()) {
  db.exec("BEGIN");
  try {
    const n = Number(db.prepare("UPDATE bids SET materials = CASE materials WHEN 'Y' THEN 'N' ELSE 'Y' END WHERE materials IN ('Y', 'N')").run().changes);
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('bids_materials_bobcat', ?)").run(JSON.stringify({ at: new Date().toISOString(), swapped: n }));
    db.exec("COMMIT"); console.log(`Bids: ${n} Materials answers swapped to the new wording (Bobcat provides materials)`);
  } catch (e) { db.exec("ROLLBACK"); console.error("Bids: the Materials answers were not swapped", e); }
}

/* Nothing from before 7/4/2025 (the owner, 2026-11-10: "anything before 7/4/2025 deleted. I dont need it and dont need a record of it. It was an
   accident"): the bids due before then, and the Old tab's rows with no date (all 2022-23), are erased for good once (their packet files, history
   and all), and the Bid Schedule import skips them. A bid that became a job is kept. */
export const BID_CUTOFF = "2025-07-04";
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'bids_purge_pre_2025_07_04'").get()) {
  const ids = (db.prepare("SELECT id FROM bids WHERE job_id IS NULL AND ((bid_date IS NOT NULL AND bid_date < ?) OR (bid_date IS NULL AND src = 'Old'))").all(BID_CUTOFF) as { id: number }[]).map((r) => r.id);
  db.exec("BEGIN");
  try {
    for (const id of ids) { db.prepare("DELETE FROM bid_files WHERE bid_id = ?").run(id); db.prepare("DELETE FROM bid_events WHERE bid_id = ?").run(id); db.prepare("DELETE FROM bids WHERE id = ?").run(id); }
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('bids_purge_pre_2025_07_04', ?)").run(JSON.stringify({ at: new Date().toISOString(), erased: ids.length }));
    db.exec("COMMIT");
    for (const id of ids) fs.rmSync(path.join(dataDir, "bid-files", String(id)), { recursive: true, force: true });
    console.log(`Bids: ${ids.length} bids from before 7/4/2025 erased (the owner asked)`);
  } catch (e) { db.exec("ROLLBACK"); console.error("Bids: the old bids were not erased", e); }
}

const handle = (fn: (req: Request) => unknown) => async (req: Request, res: any) => {
  try { res.json(await fn(req)); } catch (e) {
    const err = e as { status?: number; message?: string };
    if (typeof err?.status === "number") return res.status(err.status).json({ error: err.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const who = (req: Request, edit = false): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "bids", edit ? "edit" : "view")) throw new HttpError(403, deniedMessage("bids", edit ? "edit" : "view"));
  return w;
};
const office = (w: Who) => unlimited(w) && can(w, "jobs", "edit");
const str = (v: unknown, n = 200) => (v == null ? "" : String(v)).replace(/\s+/g, " ").trim().slice(0, n);
const text = (v: unknown, n = 4000) => (v == null ? "" : String(v)).replace(/\r/g, "").trim().slice(0, n);
const isoDay = (v: unknown) => { const s = str(v, 10); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null; };
const money = (v: unknown) => { const n = Number(String(v ?? "").replace(/[$,\s]/g, "")); return String(v ?? "").trim() !== "" && Number.isFinite(n) ? Math.round(n * 100) / 100 : null; };
const STATUSES = ["open", "submitted", "won", "lost", "nobid"];
const event = (id: number, by: string, what: string, note?: string | null) => db.prepare("INSERT INTO bid_events (bid_id, by, what, note) VALUES (?, ?, ?, ?)").run(id, by, what, note || null);
const touch = (id: number, by: string) => db.prepare("UPDATE bids SET updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(by, id);

const COLS = `b.id, b.customer, b.name, b.work, b.location, b.analyst, b.project_no, b.bid_date, b.bid_time, b.bid_when, b.prebid_date, b.prebid_time,
  b.prebid_place, b.prebid_by, b.has_scope, b.has_prints, b.dates, b.soil, b.materials, b.notes, b.highlights, b.status, b.amount, b.low_bidder, b.low_amount, b.result_note,
  b.submitted_at, b.result_at, b.job_id, b.job_number, b.src, b.workup_at, b.workup_by, b.created_by, b.created_at, b.updated_by, b.updated_at,
  (SELECT COUNT(*) FROM bid_files f WHERE f.bid_id = b.id AND f.removed_at IS NULL) AS nfiles`;
type Bid = { id: number; name: string; status: string; job_id: number | null; customer: string; location: string; work: string; project_no: string; analyst: string; amount: number | null };
function getBid(id: number) {
  const b = db.prepare(`SELECT ${COLS} FROM bids b WHERE b.id = ? AND b.removed_at IS NULL`).get(id) as unknown as (Bid & Record<string, unknown>) | undefined;
  if (!b) throw new HttpError(404, "That bid isn't here (deleted?)");
  return b;
}

/** the fields a person can type on a bid */
const SOILS = ["Dirt", "Rock"];
const FIELDS = ["customer", "name", "work", "location", "analyst", "project_no", "bid_time", "bid_when", "prebid_time", "prebid_place", "prebid_by", "dates", "notes", "highlights"] as const;
function fields(b: Record<string, unknown>) {
  const o: Record<string, unknown> = {};
  for (const k of FIELDS) if (b[k] !== undefined) o[k] = k === "notes" || k === "highlights" || k === "work" ? text(b[k], k === "work" ? 600 : 4000) : str(b[k], k === "name" ? 150 : 120);
  for (const k of ["bid_date", "prebid_date"]) if (b[k] !== undefined) o[k] = isoDay(b[k]);
  for (const k of ["has_scope", "has_prints"]) if (b[k] !== undefined) o[k] = b[k] ? 1 : 0;
  if (b.soil !== undefined) { const v = str(b.soil, 10); if (v && !SOILS.includes(v)) throw new HttpError(400, "Soil type is Dirt or Rock"); o.soil = v; }
  if (b.materials !== undefined) { const v = str(b.materials, 1).toUpperCase(); if (v && v !== "Y" && v !== "N") throw new HttpError(400, "Bobcat provides materials is Yes or No"); o.materials = v; }
  if (o.name !== undefined && !o.name) throw new HttpError(400, "The bid needs a job name");
  return o;
}

/** The page: every bid (the history too), and the lists the boxes offer */
bidsRouter.get("/", handle((req) => {
  const w = who(req);
  const rows = db.prepare(`SELECT ${COLS} FROM bids b WHERE b.removed_at IS NULL ORDER BY COALESCE(b.bid_date, '9999') DESC, b.id DESC`).all();
  const list = (col: string) => (db.prepare(`SELECT ${col} AS v, COUNT(*) AS n FROM bids WHERE removed_at IS NULL AND TRIM(${col}) <> '' GROUP BY UPPER(TRIM(${col})) ORDER BY MAX(COALESCE(bid_date, '')) DESC LIMIT 60`).all() as { v: string }[]).map((r) => r.v.trim());
  return { rows, edit: can(w, "bids", "edit"), makeJob: office(w), me: w.name, lists: { customer: list("customer"), analyst: list("analyst"), low_bidder: list("low_bidder"), location: list("location") } };
}));

/* The bid map (the owner, 2026-11-30: "make a map for the bids and add it [the soil map] to that"). Each bid goes where its Location is
   (looked up once with Azure Maps, kept; a town alone lands on the town, shown as not exact), or where it was placed by hand (pin_lat /
   pin_lon, Change on Bids, Save location; taking the pin off goes back to the Location). Looked up only for bids on the board, turned in, or
   with a bid date in the last 15 months; at most 8 new lookups each time the map opens (a fraction of a cent each, once). */
try { db.exec("ALTER TABLE bids ADD COLUMN pin_lat REAL"); } catch { /* there already */ }
try { db.exec("ALTER TABLE bids ADD COLUMN pin_lon REAL"); } catch { /* there already */ }
try { db.exec("ALTER TABLE bids ADD COLUMN pin_by TEXT"); } catch { /* there already */ }
try { db.exec("ALTER TABLE bids ADD COLUMN pin_at TEXT"); } catch { /* there already */ }
bidsRouter.get("/map", handle(async (req) => {
  const w = who(req), on = mapsOn();
  const rows = db.prepare("SELECT id, location, status, bid_date, pin_lat, pin_lon, pin_by, pin_at FROM bids WHERE removed_at IS NULL").all() as { id: number; location: string; status: string; bid_date: string | null; pin_lat: number | null; pin_lon: number | null; pin_by: string | null; pin_at: string | null }[];
  const since = addDays(centralToday(), -456); // 15 months back
  const worth = (r: (typeof rows)[number]) => r.status === "open" || r.status === "submitted" || (r.bid_date || "") >= since;
  const P = on ? await placePoints(rows.filter((r) => r.pin_lat == null && worth(r)).map((r) => r.location)) : new Map();
  const pts: Record<number, [number, number, number]> = {}, hand: Record<number, string> = {}, waiting: number[] = [], missing: number[] = [], noPlace: number[] = [], old: number[] = [];
  for (const r of rows) {
    if (r.pin_lat != null && r.pin_lon != null) { pts[r.id] = [r.pin_lat, r.pin_lon, 1]; hand[r.id] = `${r.pin_by || ""}${r.pin_at ? ` ${r.pin_at.slice(0, 10)}` : ""}`.trim(); continue; }
    if (!r.location.trim()) { noPlace.push(r.id); continue; }
    if (!worth(r)) { old.push(r.id); continue; }
    const p = P.get(r.location.trim()); if (p === undefined) waiting.push(r.id); else if (p === null) missing.push(r.id); else pts[r.id] = p;
  }
  return { on, pass: on ? tilePass(w.id) : null, edit: can(w, "bids", "edit"), pts, hand, waiting, missing, noPlace, old };
}));
/** a bid placed on the map by hand ({lat, lng}), or the hand pin taken off ({clear: true}: back to where its Location is) */
bidsRouter.put("/:id(\\d+)/pin", express.json(), handle((req) => {
  const w = who(req, true), b = getBid(Number(req.params.id)), body = req.body ?? {};
  if (body.clear) { db.prepare("UPDATE bids SET pin_lat = NULL, pin_lon = NULL, pin_by = NULL, pin_at = NULL WHERE id = ?").run(b.id); touch(b.id, w.name); event(b.id, w.name, "Map pin taken off (back to the Location)"); return { ok: true }; }
  const lat = Number(body.lat), lng = Number(body.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < 24 || lat > 50 || lng < -125 || lng > -66) throw new HttpError(400, "Tap the map where the bid is");
  db.prepare("UPDATE bids SET pin_lat = ?, pin_lon = ?, pin_by = ?, pin_at = datetime('now') WHERE id = ?").run(+lat.toFixed(6), +lng.toFixed(6), w.name, b.id);
  touch(b.id, w.name); event(b.id, w.name, "Placed on the map by hand"); return { ok: true };
}));

/** Upcoming bids on one page, to print (open bids due from today on): see bidSchedulePdf.ts */
bidsRouter.get("/export.pdf", async (req, res) => {
  try {
    who(req);
    const rows = db.prepare(`SELECT ${COLS} FROM bids b WHERE b.removed_at IS NULL`).all() as unknown as BidRow[];
    const now = new Date(), tz = { timeZone: "America/Chicago" } as const;
    const today = now.toLocaleDateString("en-CA", tz); // YYYY-MM-DD, Texas time
    const printed = `${now.toLocaleDateString("en-US", { ...tz, weekday: "short", month: "numeric", day: "numeric", year: "numeric" })} ${now.toLocaleTimeString("en-US", { ...tz, hour: "numeric", minute: "2-digit" })}`;
    const pdf = await bidSchedulePdf(rows, today, printed);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `${req.query.dl === "1" ? "attachment" : "inline"}; filename="Upcoming Bids ${today}.pdf"`);
    res.send(pdf);
  } catch (e) {
    const err = e as { status?: number; message?: string };
    if (typeof err?.status === "number") return res.status(err.status).json({ error: err.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
});

/** One bid: its details, packet and history */
bidsRouter.get("/:id(\\d+)", handle((req) => {
  const w = who(req), b = getBid(Number(req.params.id));
  const files = db.prepare("SELECT id, name, size, uploaded_by, uploaded_at, job_file_id FROM bid_files WHERE bid_id = ? AND removed_at IS NULL ORDER BY id").all(b.id);
  const events = db.prepare("SELECT at, by, what, note FROM bid_events WHERE bid_id = ? ORDER BY id").all(b.id);
  return { ...b, files, events, edit: can(w, "bids", "edit"), makeJob: office(w) };
}));

/** A new bid (its packet is uploaded right after, to /:id/files) */
bidsRouter.post("/", express.json(), handle((req) => {
  const w = who(req, true), f = fields(req.body ?? {}); if (!f.name) throw new HttpError(400, "The bid needs a job name");
  const keys = Object.keys(f);
  const id = Number(db.prepare(`INSERT INTO bids (${keys.join(", ")}, created_by, updated_by, updated_at) VALUES (${keys.map(() => "?").join(", ")}, ?, ?, datetime('now'))`)
    .run(...(keys.map((k) => f[k]) as (string | number | null)[]), w.name, w.name).lastInsertRowid);
  event(id, w.name, "Added");
  return { ok: true, id };
}));

/** Change a bid's details */
bidsRouter.put("/:id(\\d+)", express.json(), handle((req) => {
  const w = who(req, true), b = getBid(Number(req.params.id)), f = fields(req.body ?? {}), keys = Object.keys(f);
  if (!keys.length) throw new HttpError(400, "Nothing to change");
  db.prepare(`UPDATE bids SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...(keys.map((k) => f[k]) as (string | number | null)[]), b.id);
  touch(b.id, w.name); event(b.id, w.name, "Details changed");
  return { ok: true };
}));

/** Where it stands: open (back on the board), submitted (turned in, with our price), won, lost (low bidder and price), nobid */
bidsRouter.post("/:id(\\d+)/status", express.json(), handle((req) => {
  const w = who(req, true), b = getBid(Number(req.params.id)), x = req.body ?? {}, st = str(x.status, 20);
  if (!STATUSES.includes(st)) throw new HttpError(400, "Unknown status");
  if (b.job_id && st !== "won") throw new HttpError(400, `This bid is job ${b.job_number || ""} now`);
  const amount = x.amount === undefined ? b.amount : money(x.amount);
  if (st === "submitted" && amount == null) throw new HttpError(400, "Enter our bid price");
  db.prepare(`UPDATE bids SET status = ?, amount = ?, low_bidder = ?, low_amount = ?, result_note = ?,
      submitted_at = CASE WHEN ? IN ('submitted', 'won', 'lost') THEN COALESCE(submitted_at, datetime('now')) ELSE submitted_at END,
      result_at = CASE WHEN ? IN ('won', 'lost', 'nobid') THEN datetime('now') ELSE NULL END WHERE id = ?`)
    .run(st, amount, st === "lost" ? str(x.low_bidder, 80) : st === "won" ? "Bobcat" : "", st === "lost" || st === "won" ? money(x.low_amount) ?? (st === "won" ? amount : null) : null, text(x.note, 500), st, st, b.id);
  const word: Record<string, string> = { open: "Back on the board", submitted: "Turned in", won: "Won", lost: "Lost", nobid: "No bid" };
  touch(b.id, w.name);
  event(b.id, w.name, word[st], [amount != null && st !== "open" && st !== "nobid" ? `Our price $${amount.toLocaleString("en-US")}` : "", st === "lost" && str(x.low_bidder) ? `Low: ${str(x.low_bidder)}${money(x.low_amount) != null ? ` $${money(x.low_amount)!.toLocaleString("en-US")}` : ""}` : "", text(x.note, 500)].filter(Boolean).join(" · "));
  return { ok: true };
}));

/** Work up complete on a bid on the board (done: true), or taken off (done: false) */
bidsRouter.post("/:id(\\d+)/workup", express.json(), handle((req) => {
  const w = who(req, true), b = getBid(Number(req.params.id)), done = req.body?.done === true;
  if (b.status !== "open") throw new HttpError(400, "Only a bid on the board can be marked work up complete");
  db.prepare("UPDATE bids SET workup_at = ?, workup_by = ? WHERE id = ?").run(done ? new Date().toISOString().slice(0, 19).replace("T", " ") : null, done ? w.name : null, b.id);
  touch(b.id, w.name); event(b.id, w.name, done ? "Work up complete" : "Work up not complete (taken off)");
  return { ok: true };
}));

/** Delete a bid (hidden, kept) */
bidsRouter.delete("/:id(\\d+)", handle((req) => {
  const w = who(req, true), b = getBid(Number(req.params.id));
  if (b.job_id) throw new HttpError(400, "This bid became a job; it stays");
  db.prepare("UPDATE bids SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(w.name, b.id); event(b.id, w.name, "Deleted");
  return { ok: true };
}));

/* ---- a won bid becomes a job: the job is made (or an existing job # is used) and the packet copied into its Files ---- */
const categoryOf = (name: string) => /scope/i.test(name) ? "Contract" : /construction\s*order|\bC\.?O\.?\b/i.test(name) ? "Construction order" : /as[\s-]?built/i.test(name) ? "As-built"
  : /permit/i.test(name) ? "Permit" : /\.(jpe?g|png|gif|webp|heic)$/i.test(name) ? "Photo" : /print|design|drawing|dwg|plan|sheet/i.test(name) ? "Report" : "Other";
function copyFiles(b: { id: number; name: string }, jobId: number, by: string, made: string[] = []) {
  const files = db.prepare("SELECT id, name, stored, size FROM bid_files WHERE bid_id = ? AND removed_at IS NULL AND job_file_id IS NULL ORDER BY id").all(b.id) as { id: number; name: string; stored: string; size: number }[];
  const to = path.join(dataDir, "job-files", String(jobId)); let n = 0;
  for (const f of files) {
    const src = path.join(dataDir, "bid-files", String(b.id), f.stored); if (!fs.existsSync(src)) continue;
    fs.mkdirSync(to, { recursive: true });
    const stored = crypto.randomUUID(); fs.copyFileSync(src, path.join(to, stored)); made.push(path.join(to, stored));
    const jf = Number(db.prepare("INSERT INTO job_files (job_id, name, stored, category, description, size, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(jobId, f.name, stored, categoryOf(f.name), `Bid packet: ${b.name}`, f.size, `${by} (bid #${b.id})`).lastInsertRowid);
    db.prepare("UPDATE bid_files SET job_file_id = ? WHERE id = ?").run(jf, f.id); n++;
  }
  return n;
}
bidsRouter.post("/:id(\\d+)/job", express.json(), handle((req) => {
  const w = who(req, true), b = getBid(Number(req.params.id)), x = req.body ?? {};
  if (!office(w)) throw new HttpError(403, "Making the job is for the office (full access and Change on Jobs)");
  if (b.job_id) throw new HttpError(400, `It's already job ${b.job_number}`);
  const num = str(x.job_number, 40).toUpperCase(); if (!num) throw new HttpError(400, "Enter the job number");
  let job = db.prepare("SELECT id FROM jobs WHERE job_number = ? COLLATE NOCASE").get(num) as { id: number } | undefined;
  if (job && x.link !== true) throw new HttpError(409, `Job ${num} already exists. Tick "Use the existing job" to put this bid on it.`);
  let sid: number | null = null;
  if (!job) { const s = db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(str(x.company)) as { id: number } | undefined; if (!s) throw new HttpError(400, "Pick the company"); sid = s.id; }
  db.exec("BEGIN IMMEDIATE");
  const made: string[] = []; let copied = 0;
  try {
    if (!job) job = { id: Number(db.prepare("INSERT INTO jobs (job_number, description, active, subsidiary_id, contract, contact, afe, status, opened) VALUES (?, ?, 1, ?, ?, ?, ?, 'open', ?)")
      .run(num, str(x.desc, 300) || `BID - ${b.name}`, sid, str(x.contract, 80) || null, str(x.contact, 80) || null, str(x.afe, 80) || null, centralToday()).lastInsertRowid) };
    copied = copyFiles(b, job.id, w.name, made);
    db.prepare("UPDATE bids SET status = 'won', low_bidder = CASE WHEN low_bidder = '' THEN 'Bobcat' ELSE low_bidder END, result_at = COALESCE(result_at, datetime('now')), job_id = ?, job_number = ? WHERE id = ?").run(job.id, num, b.id);
    touch(b.id, w.name); event(b.id, w.name, x.link === true ? `Put on existing job ${num}` : `Made job ${num}`, copied ? `${copied} packet file${copied === 1 ? "" : "s"} copied to the job's Files` : null);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK"); for (const p of made) fs.rmSync(p, { force: true });
    if (String((e as Error).message).includes("UNIQUE")) throw new HttpError(409, `Job ${num} already exists`);
    throw e;
  }
  return { ok: true, job_number: num, files: copied };
}));

/* ---- Claude reads a job packet (scope of work, prints) and fills in the bid ---- */
const READ_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["name", "customer", "location", "work", "project_no", "analyst", "start", "in_service", "bid_due_date", "bid_due_time", "prebid_date", "prebid_time", "prebid_place", "files", "highlights"],
  properties: {
    name: { type: "string" }, customer: { type: "string" }, location: { type: "string" }, work: { type: "string" }, project_no: { type: "string" }, analyst: { type: "string" },
    start: { type: "string" }, in_service: { type: "string" }, bid_due_date: { type: "string" }, bid_due_time: { type: "string" },
    prebid_date: { type: "string" }, prebid_time: { type: "string" }, prebid_place: { type: "string" },
    files: { type: "array", items: { type: "object", additionalProperties: false, required: ["name", "kind"], properties: { name: { type: "string" }, kind: { type: "string", enum: ["scope", "prints", "other"] } } } },
    highlights: { type: "array", items: { type: "string" } },
  },
};
const READ_PROMPT = `These files are a bid packet sent to Bobcat Contracting, a gas pipeline construction contractor in Texas, by the company asking for bids (usually Atmos Energy): typically a scope of work and the construction prints. Read them and return:
- name: the project name as the packet titles it (e.g. "Cleburne Station"), without words like "Install".
- customer: who is asking for the bid, short (e.g. "Atmos").
- location: city and state like "Cleburne, Tx".
- work: the quantities in this exact short style, sizes as printed: 7800' of 6" - 600' of 4" - 100' of 10" Stl Casing - 13 Services. Add "Removal", "Abandonment", "Pre Fab Station" or similar when the job includes them. Use the footage the packet states.
- project_no: the project or work order number if one is filled in ("" if blank or only a prefix like "080.").
- analyst: the customer's project analyst / construction analyst / project manager named for this project ("" if none).
- start / in_service: the release-for-construction date and the required completion / in-service date as MM/DD/YY, "TBD" if the packet says TBD, "" if not given.
- bid_due_date (YYYY-MM-DD) and bid_due_time, prebid_date (YYYY-MM-DD), prebid_time and prebid_place: only if the packet states them, else "".
- files: for each file, its name exactly as given and whether it is the scope of work ("scope"), the construction prints / drawings ("prints") or something else ("other").
- highlights: up to 12 short plain-English points (each under 110 characters) an estimator must price or watch: what the contractor must provide (vac truck, shoring, clean backfill, traffic control, permits, restoration, videos...), testing (pressure, duration), schedule demands, retainage or lien releases, crossings (railroad, highway, creek), depth, abandonment work, anything unusual.
Copy only what the packet says. Do not guess.`;
const MEDIA: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
async function readPacket(files: { name: string; data: Buffer }[]) {
  if (!process.env.ANTHROPIC_API_KEY) throw new HttpError(503, "Reading packets needs the server's Anthropic key");
  const use = files.filter((f) => MEDIA[(f.name.split(".").pop() || "").toLowerCase()]);
  if (!use.length) throw new HttpError(400, "There's no PDF or picture in the packet to read");
  const total = use.reduce((n, f) => n + f.data.length, 0); if (total > 28 * 1024 * 1024) throw new HttpError(413, "The packet is too big to read at once (over 28 MB): read the scope of work by itself");
  const content: any[] = [];
  for (const f of use) {
    const m = MEDIA[(f.name.split(".").pop() || "").toLowerCase()];
    content.push({ type: "text", text: `File: ${f.name}` });
    content.push(m === "application/pdf" ? { type: "document", source: { type: "base64", media_type: m, data: f.data.toString("base64") }, title: f.name } : { type: "image", source: { type: "base64", media_type: m, data: f.data.toString("base64") } });
  }
  content.push({ type: "text", text: READ_PROMPT });
  let msg;
  try {
    msg = await new Anthropic().beta.messages.parse({
      model: process.env.BORE_MODEL || "claude-opus-5-5", max_tokens: 8000, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
      output_config: { format: jsonSchemaOutputFormat(READ_SCHEMA as any) }, messages: [{ role: "user", content }],
    });
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) throw new HttpError(429, "The reader is busy. Try again in a minute.");
    console.error("Bid packet", e); throw new HttpError(502, "The packet couldn't be read just now. Try again, or fill the bid in by hand.");
  }
  console.log(`Bid packet: ${use.length} files, ${msg.usage.input_tokens} in / ${msg.usage.output_tokens} out tokens (${msg.model})`);
  const r = msg.parsed_output as Record<string, any> | null;
  if (msg.stop_reason === "refusal" || !r) throw new HttpError(422, "The packet couldn't be read. Fill the bid in by hand.");
  const one = (v: unknown, n = 200) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
  const dates = [one(r.start, 20), one(r.in_service, 20)].some(Boolean) ? `${one(r.start, 20) || "TBD"} - ${one(r.in_service, 20) || "TBD"}` : "";
  const kinds = (r.files as { kind: string }[] || []).map((f) => f.kind);
  return {
    name: one(r.name, 150), customer: one(r.customer, 60), location: one(r.location, 80), work: one(r.work, 600), project_no: one(r.project_no, 60), analyst: one(r.analyst, 80), dates,
    bid_date: isoDay(r.bid_due_date) || "", bid_time: one(r.bid_due_time, 30), prebid_date: isoDay(r.prebid_date) || "", prebid_time: one(r.prebid_time, 30), prebid_place: one(r.prebid_place, 120),
    has_scope: kinds.includes("scope"), has_prints: kinds.includes("prints"),
    highlights: (r.highlights as string[] || []).map((h) => one(h, 160)).filter(Boolean).slice(0, 12).map((h) => `• ${h}`).join("\n"),
  };
}
/** read files sent with the request (a new bid before it's saved): { files: [{ name, data (base64) }] }; nothing is kept */
bidsRouter.post("/read", express.json({ limit: "45mb" }), handle(async (req) => {
  who(req, true);
  const files = (Array.isArray(req.body?.files) ? req.body.files : []).slice(0, 12).map((f: { name?: unknown; data?: unknown }) => ({ name: str(f.name, 150) || "file", data: Buffer.from(String(f.data || ""), "base64") }));
  return readPacket(files);
}));
/** read the packet already on a bid */
bidsRouter.post("/:id(\\d+)/read", handle(async (req) => {
  const w = who(req, true), b = getBid(Number(req.params.id));
  // only the PDFs and pictures it can read, and none over the reader's 28 MB (a big video on the bid is never loaded into memory)
  const files = (db.prepare("SELECT name, stored, size FROM bid_files WHERE bid_id = ? AND removed_at IS NULL ORDER BY id").all(b.id) as { name: string; stored: string; size: number }[])
    .filter((f) => MEDIA[(f.name.split(".").pop() || "").toLowerCase()] && f.size <= 28 * 1024 * 1024).slice(0, 12)
    .map((f) => ({ name: f.name, p: path.join(dataDir, "bid-files", String(b.id), f.stored) })).filter((f) => fs.existsSync(f.p)).map((f) => ({ name: f.name, data: fs.readFileSync(f.p) }));
  if (!files.length) throw new HttpError(400, "There's no PDF or picture (under 28 MB) on this bid to read");
  const out = await readPacket(files); event(b.id, w.name, "Packet read by Claude");
  return out;
}));

/* ---- the Bid Schedule workbook ---- */
const xlDay = (v: unknown): string | null => {
  if (typeof v === "number" && v > 30000 && v < 80000) return new Date(Math.round((v - 25569) * 864e5)).toISOString().slice(0, 10);
  const s = String(v ?? "").trim(), m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) { const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]); return `${y}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`; }
  return null;
};
const cell = (v: unknown) => (typeof v === "number" && v > 30000 && v < 80000 ? xlDay(v)! : String(v ?? "").replace(/\s+/g, " ").trim());
const xmark = (v: unknown) => /^x$/i.test(String(v ?? "").trim()) ? 1 : 0;
const tidy = (s: string) => s.replace(/\bTEXAS\b/i, "Tx").replace(/\b([A-Z][A-Z .'-]+)\b/g, (w) => w.length > 3 ? w.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : w);
bidsRouter.post("/import", express.raw({ type: "*/*", limit: "25mb" }), handle((req) => {
  const w = who(req, true);
  let wb: XLSX.WorkBook; try { wb = XLSX.read(req.body as Buffer, { type: "buffer" }); } catch { throw new HttpError(400, "That isn't an Excel file"); }
  const have = new Set((db.prepare("SELECT LOWER(TRIM(name)) || '|' || COALESCE(bid_date, bid_when) AS k FROM bids WHERE removed_at IS NULL").all() as { k: string }[]).map((r) => r.k));
  type Row = Record<string, unknown> & { name: string; bid_date: string | null; bid_when: string };
  const add: Row[] = []; const counts: Record<string, number> = {};
  const push = (sheet: string, r: Row) => {
    if (!r.name || (r.bid_date ? r.bid_date < BID_CUTOFF : sheet === "Old")) return; // nothing from before 7/4/2025 (the owner, 2026-11-10)
    const k = `${r.name.toLowerCase()}|${r.bid_date || r.bid_when}`; if (have.has(k)) return; have.add(k);
    add.push({ ...r, src: sheet }); counts[sheet] = (counts[sheet] || 0) + 1;
  };
  for (const sheet of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sheet], { header: 1, raw: true, defval: null });
    if (/^old$/i.test(sheet.trim())) {
      // COMPANY, PROJECT, QUANTITIES, PRINTS, SCOPE, LOCATION, PRE-BID DATE, PRE-BID ATTENDEE, BID DATE, ESTIMATOR, NOTES, TIME, AMOUNT, Bidder
      for (const r of rows) {
        const name = cell(r[1]); if (!name || /^project$/i.test(name) || !cell(r[0]) || typeof r[0] === "number") continue; // the top row is the sheet's own date, not a bid
        const bd = xlDay(r[8]), notes = cell(r[10]), amount = money(r[12]), bidder = cell(r[13]), cancelled = /cancel/i.test(`${cell(r[2])} ${cell(r[6])} ${cell(r[8])}`);
        let status = "submitted", low_bidder = "", low_amount: number | null = null;
        if (/^bobcat$/i.test(bidder)) { status = "won"; low_bidder = "Bobcat"; low_amount = amount; }
        else if (/^not\s*low$/i.test(bidder)) status = "lost";
        else if (/^[\d.,$]+$/.test(bidder) && money(bidder) != null) { low_amount = money(bidder); if (amount != null && low_amount! < amount) status = "lost"; }
        else if (bidder) { status = "lost"; low_bidder = tidy(bidder); }
        if (/no\s*bid/i.test(notes) || (cancelled && amount == null)) status = "nobid";
        const pre = xlDay(r[6]);
        push("Old", { customer: tidy(cell(r[0])), name, work: cell(r[2]), has_prints: xmark(r[3]), has_scope: xmark(r[4]), location: tidy(cell(r[5])),
          prebid_date: pre, prebid_place: pre ? "" : (/^n\.?a\.?$/i.test(cell(r[6])) ? "" : cell(r[6])), prebid_by: /^n\.?a\.?$/i.test(cell(r[7])) ? "" : cell(r[7]),
          bid_date: bd, bid_when: bd ? "" : cell(r[8]), estimator: cell(r[9]), notes, amount, status, low_bidder, low_amount, result_note: cancelled ? "Cancelled" : "" });
      }
      continue;
    }
    // Active / Submitted Jobs: Bid Date, Bid Day, Job Name, Work Description, Scope, Prints, Location, Project Analyst, Start / In Service Date, Drill Bid
    const active = /active/i.test(sheet), submitted = /submit/i.test(sheet); if (!active && !submitted) continue;
    let section = "";
    for (const r of rows) {
      const tag = cell(r[3]);
      if (/^(this week|next week|pre bids?)$/i.test(tag) && !cell(r[2])) { section = tag.toLowerCase(); continue; }
      const name = cell(r[2]); if (!name || /^job name$/i.test(name)) continue;
      if (typeof r[0] === "string" && /^[A-Za-z]/.test(r[0]) && typeof r[8] === "number") {
        // an old row kept at the top of Active (Company, -, Project, Quantities, Prints, Scope, Location, Pre-bid, Bid date, ..., Amount)
        push(sheet, { customer: tidy(cell(r[0])), name, work: cell(r[3]), has_prints: xmark(r[4]), has_scope: xmark(r[5]), location: tidy(cell(r[6])), bid_date: xlDay(r[8]), bid_when: "", amount: money(r[11]), status: "submitted" });
        continue;
      }
      const bd = xlDay(r[0]), pre = section.startsWith("pre");
      push(sheet, { customer: "Atmos", name, work: cell(r[3]), has_scope: xmark(r[4]), has_prints: xmark(r[5]), location: cell(r[6]), analyst: pre ? "" : cell(r[7]), dates: pre ? "" : cell(r[8]), drill_bid: cell(r[9]),
        bid_date: bd, bid_when: bd ? "" : cell(r[0]), status: active ? "open" : "submitted",
        ...(pre ? { prebid_date: xlDay(r[7]), prebid_time: xlDay(r[7]) ? "" : cell(r[7]), prebid_place: cell(r[8]) } : {}) });
    }
  }
  if (!add.length) return { added: 0, counts };
  db.exec("BEGIN");
  try {
    for (const r of add) {
      const o: Record<string, unknown> = { customer: "Atmos", work: "", location: "", ...r, created_by: `${w.name} (Bid Schedule import)`, updated_by: w.name };
      for (const k of ["customer", "work", "location", "analyst", "estimator", "bid_when", "prebid_place", "prebid_by", "prebid_time", "dates", "drill_bid", "notes", "low_bidder", "result_note"]) if (o[k] == null) delete o[k]; else o[k] = String(o[k]).slice(0, k === "work" || k === "notes" ? 600 : 150);
      const keys = Object.keys(o);
      db.prepare(`INSERT INTO bids (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...(keys.map((k) => o[k] ?? null) as (string | number | null)[]));
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  console.log(`Bids: ${add.length} added from the Bid Schedule workbook`, counts);
  return { added: add.length, counts };
}));

/* A .zip dropped on a bid is unpacked (the owner, 2026-11-16: "he uploaded a zip file instead. Is there anyway it can unzip it before it puts
   them into the folder with the file labels that are in the zip file"): every file in it becomes a packet file named as in the zip (a file in
   a folder inside it: "Folder › name.pdf"); the .zip itself is taken off the packet (kept on disk, restorable). Folders, Mac/Windows leftovers
   and empty files are skipped; at most 1,000 files and 1.5 GB unpacked. A zip that can't be read stays as it is, and so does a zip over
   500 MB (unpacking reads the whole zip into memory: since packets can be 20 GB, a bigger one would run the server out of memory). */
const ZIP_JUNK = /(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db|desktop\.ini)(\/|$)/i;
const ZIP_MAX = 500 * 1024 * 1024;
function unpackZips(bidId: number, by: string) {
  const zips = db.prepare("SELECT id, name, stored, size FROM bid_files WHERE bid_id = ? AND removed_at IS NULL AND lower(name) LIKE '%.zip'").all(bidId) as { id: number; name: string; stored: string; size: number }[];
  for (const z of zips) {
    if (z.size > ZIP_MAX) continue;
    const dir = path.join(dataDir, "bid-files", String(bidId)), src = path.join(dir, z.stored);
    let entries: Record<string, Uint8Array>;
    try {
      let total = 0, count = 0;
      entries = unzipSync(new Uint8Array(fs.readFileSync(src)), { filter: (f) => { if (f.name.endsWith("/") || ZIP_JUNK.test(f.name) || !f.originalSize) return false; total += f.originalSize; count++; return count <= 1000 && total <= 1.5e9; } });
    } catch (e) { console.log(`Bids: couldn't unpack ${z.name} on bid ${bidId}: ${(e as Error).message}`); continue; }
    const names = Object.keys(entries); if (!names.length) continue;
    const ins = db.prepare("INSERT INTO bid_files (bid_id, name, stored, size, uploaded_by) VALUES (?, ?, ?, ?, ?)");
    db.exec("BEGIN");
    try {
      for (const n of names.sort()) {
        const parts = n.split("/").filter(Boolean), label = parts.join(" › ").replace(/[\\\u0000-\u001f]/g, " ").trim().slice(-150) || "file";
        const stored = crypto.randomUUID(); fs.writeFileSync(path.join(dir, stored), entries[n]);
        ins.run(bidId, label, stored, entries[n].length, `${by} (from ${z.name.slice(0, 80)})`);
      }
      db.prepare("UPDATE bid_files SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(`Unpacked into ${names.length} files`, z.id);
      db.exec("COMMIT");
      event(bidId, by, "Zip unpacked", `${z.name}: ${names.length} file${names.length === 1 ? "" : "s"}`);
    } catch (e) { db.exec("ROLLBACK"); console.error("Bids: unpacking", z.name, e); }
  }
}
/* once: the zips already on bids (meta bid_zips_unpacked) */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'bid_zips_unpacked'").get()) {
  const ids = (db.prepare("SELECT DISTINCT bid_id AS b FROM bid_files WHERE removed_at IS NULL AND lower(name) LIKE '%.zip'").all() as { b: number }[]).map((r) => r.b);
  for (const id of ids) unpackZips(id, "Dashboard");
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('bid_zips_unpacked', ?)").run(JSON.stringify({ at: new Date().toISOString(), bids: ids }));
  if (ids.length) console.log(`Bids: zip files unpacked on ${ids.length} bid(s)`);
}

/** Rename a packet file (the owner, 2026-11-16: "Once loaded and unzipped, give the person loading them the option to rename them"): the
    file's own extension stays (typed without it, it's put back); its copy in the job's Files (a won bid) is renamed too; logged on the bid. */
bidsRouter.put("/files/:fid(\\d+)", express.json(), handle((req) => {
  const w = who(req, true), f = db.prepare("SELECT id, bid_id, name, job_file_id FROM bid_files WHERE id = ? AND removed_at IS NULL").get(Number(req.params.fid)) as { id: number; bid_id: number; name: string; job_file_id: number | null } | undefined;
  if (!f) throw new HttpError(404, "That file isn't on the bid any more");
  let name = String(req.body?.name ?? "").replace(/[\\/\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 150);
  if (!name) throw new HttpError(400, "Type a name");
  const ext = /\.[a-z0-9]{1,6}$/i.exec(f.name)?.[0] ?? "";
  if (ext && !name.toLowerCase().endsWith(ext.toLowerCase())) name = (name + ext).slice(-150);
  if (name === f.name) return { ok: true, name };
  db.prepare("UPDATE bid_files SET name = ? WHERE id = ?").run(name, f.id);
  if (f.job_file_id) db.prepare("UPDATE job_files SET name = ? WHERE id = ?").run(name, f.job_file_id);
  touch(f.bid_id, w.name); event(f.bid_id, w.name, "File renamed", `${f.name} → ${name}`);
  return { ok: true, name };
}));

/* the packet on each bid (owner, 2026-12-07: "need for the user to be able to upload files larger than 500mb"): 20 GB, well past
   the shared 500 MB default, for big drone videos and scan packets */
addDocRoutes(bidsRouter, {
  table: "bid_files", fk: "bid_id", parent: "bids", folder: "bid-files", maxBytes: 20 * 1024 * 1024 * 1024,
  who: (req, edit) => { const w = who(req, !!edit); return { name: w.name }; },
  after: (id, by) => {
    try { unpackZips(id, by); } catch (e) { console.error("Bids: unpacking a zip", e); } // (a .zip: its files instead)
    touch(id, by);
    const b = db.prepare("SELECT id, name, job_id FROM bids WHERE id = ?").get(id) as { id: number; name: string; job_id: number | null } | undefined;
    if (b?.job_id) { try { copyFiles(b, b.job_id, by); } catch (e) { console.error("bid file to job", e); } } // a won bid: new packet files go to the job too
  },
});
