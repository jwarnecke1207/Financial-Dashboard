import express, { Router, Request } from "express";
import * as XLSX from "xlsx";
import { db } from "../db";
import { whoIs, can, unlimited, deniedMessage, Who, jobAllowed } from "../access";
import { lineupAreas } from "./lineup";
import { addrKey, splitAddr } from "../addr";
import { HttpError, centralToday } from "../shared";
import { addDocRoutes } from "../docFiles";

/*
  Traffic Control (the owner, 2026-11-12: Jared's "TCP Tracker Poly" workbook and Site Barricade's "Open Job Report" go with the permits).
  - tcp_setups: one row per traffic-control setup (a job can have several: phases, a re-setup after backfill, an emergency setup). Its
    status works itself out from the dates like the workbook's: Removed (taken off) > Overdue removal (planned removal passed) > On street
    (set up) > Pending setup (planned setup today or passed) > Scheduled. A superintendent or foreman can ask for a setup (a new row,
    "Requested" until a setup date is planned) or a removal (on a setup that's on the street); saving the planned date clears the ask.
    Jared still uploads the workbook for a while (the owner: "he will probably upload for a little bit but the idea is that it would
    replace it"): each upload matches its rows to the setups here (same address, then the same setup date) and the workbook's filled-in
    cells win; nothing is deleted by an upload.
  - tcp_rentals: the barricade company's open rental contracts, from its open-jobs report (Site Barricade's Open Job Report). Each upload
    adds and updates contracts; a contract no longer on the latest report is closed on their side. Jared's "Status per Bobcat" note stays
    with the contract. The rent check matches each open contract to a setup (contract #, then job # and address) and lists the ones to act
    on: still renting while our setup is off, no PO, and contracts with no setup here. No dollar amounts.
  Per company like permits (permitCo.ts: in_co / cur_co). Access: the Permits page (view: look; change: edit, upload). Seeing: every setup of
  the company and the rent check, for anyone with the Permits page (the owner, 2026-11-18: "anyone with view and change access on the permits
  page to be able to see everything on the permits and traffic control, including the rent check"); a login held to areas changes only its
  areas; loading the reports and the rent check's notes stay with the office. Asking for a setup or removal: the "Ask for traffic control" tag (foremen and superintendents).
*/
db.exec(`
  CREATE TABLE IF NOT EXISTS tcp_setups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subsidiary_id INTEGER,
    job_no TEXT NOT NULL DEFAULT '', area TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '', city TEXT NOT NULL DEFAULT '', key TEXT NOT NULL DEFAULT '',
    vendor TEXT NOT NULL DEFAULT '', closure TEXT NOT NULL DEFAULT '', contract_no TEXT NOT NULL DEFAULT '',
    sched_on TEXT NOT NULL DEFAULT '', on_date TEXT NOT NULL DEFAULT '', sched_off TEXT NOT NULL DEFAULT '', off_date TEXT NOT NULL DEFAULT '',
    contact TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', checked TEXT NOT NULL DEFAULT '',
    permit_id INTEGER,
    req_kind TEXT NOT NULL DEFAULT '', req_by TEXT, req_by_id INTEGER, req_at TEXT, req_for TEXT NOT NULL DEFAULT '', req_note TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'dash', removed_at TEXT, removed_by TEXT,
    created_by TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_by TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_tcp_setups_key ON tcp_setups(key);
  CREATE INDEX IF NOT EXISTS idx_tcp_setups_job ON tcp_setups(job_no);
  CREATE TABLE IF NOT EXISTS tcp_rentals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subsidiary_id INTEGER,
    vendor TEXT NOT NULL, contract_no TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT '', opened TEXT NOT NULL DEFAULT '',
    location TEXT NOT NULL DEFAULT '', key TEXT NOT NULL DEFAULT '',
    po TEXT NOT NULL DEFAULT '', job_no TEXT NOT NULL DEFAULT '', ordered_by TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '', note_by TEXT, note_at TEXT,
    first_seen TEXT, last_seen TEXT, gone_at TEXT,
    UNIQUE (vendor, contract_no)
  );
  CREATE TABLE IF NOT EXISTS tcp_uploads (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, file TEXT, by TEXT, at TEXT NOT NULL DEFAULT (datetime('now')), summary TEXT);
`);

/* Corrections the owner asked for, kept here so a tracker upload that still has the old value doesn't bring it back: each is applied at
   start-up and after every tracker upload, only while the cell still has the wrong value, with a note on the setup. */
const TCP_FIXES: { street: string; field: "on_date" | "off_date" | "sched_on" | "sched_off"; from: string; to: string; why: string }[] = [
  { street: "1712 Gus Thomasson Rd", field: "on_date", from: "2026-01-10", to: "2026-11-10", why: "the owner, 11/12/2026: the set-up date was a typo for 11/10" },
];
function applyFixes(by = "Dashboard update") {
  let n = 0;
  for (const f of TCP_FIXES) {
    const rows = db.prepare(`SELECT id FROM tcp_setups WHERE key = ? AND ${f.field} = ?`).all(addrKey(f.street), f.from) as { id: number }[];
    for (const r of rows) {
      db.prepare(`UPDATE tcp_setups SET ${f.field} = ?, notes = trim(notes || char(10) || ?), updated_by = ?, updated_at = datetime('now') WHERE id = ?`).run(f.to, `${f.field.replace("_", " ")} corrected from ${f.from} to ${f.to} (${f.why})`, by, r.id);
      console.log(`Traffic Control: ${f.street} ${f.field} corrected ${f.from} -> ${f.to}`); n++;
    }
  }
  return n;
}
applyFixes();
/** the same corrections on a row read from the tracker, before it's matched (so it still finds the corrected setup) */
const fixRow = (v: Record<string, string>) => { for (const f of TCP_FIXES) if (addrKey(v.address) === addrKey(f.street) && v[f.field] === f.from) v[f.field] = f.to; return v; };

export const tcpRouter = Router();
const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const me = (req: Request): Who => { const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive"); return w; };
const who = (req: Request, edit = false): Who => {
  const w = me(req); if (!can(w, "permits", edit ? "edit" : "view")) throw new HttpError(403, deniedMessage("permits", edit ? "edit" : "view"));
  return w;
};
const str = (v: unknown, n = 200) => (v == null ? "" : String(v)).replace(/\s+/g, " ").trim().slice(0, n);
const isIso = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
const two = (n: number) => String(n).padStart(2, "0");
/** the Central date (the office's day) */
const today = centralToday; // (Central, daylight time too: the check-up, 2026-11-17)
const day = (v: unknown) => { const s = str(v, 10); return isIso(s) ? s : ""; };
/** a cell to a date: an Excel date number, 10/27/2026, 2026-10-27 */
function cellDate(v: unknown): string {
  if (typeof v === "number") { if (v < 20000 || v > 80000) return ""; const d = XLSX.SSF.parse_date_code(v); return d ? `${d.y}-${two(d.m)}-${two(d.d)}` : ""; }
  if (v instanceof Date && !isNaN(+v)) { const d = new Date(+v + 12 * 3600e3); return `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`; }
  const s = str(v, 40); let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/); if (m) return `${m[3].length === 2 ? "20" + m[3] : m[3]}-${two(+m[1])}-${two(+m[2])}`;
  return "";
}
const areaOf = (job: string) => (job.match(/-(D\d\d|DRL)-/i) || [])[1]?.toUpperCase() ?? "";
const JOB_RE = /^\d{2}-[A-Z]{1,4}\d*-\d{3,}$/i;
/** a Site Barricade contract number in the notes: "SB contract 149963", "contract 148450A" */
const contractIn = (t: string) => (t.match(/contract\s*#?\s*(\d{5,7}[A-Z]?)/i) || [])[1]?.toUpperCase() ?? "";
const digits = (c: string) => c.replace(/\D/g, "");
const mdy = (s: string) => (isIso(s) ? `${+s.slice(5, 7)}/${+s.slice(8, 10)}/${s.slice(0, 4)}` : s);
export const TCP_VENDORS = ["Site Barricade", "Longhorn"];
export const TCP_CLOSURES = ["Single Lane Closure", "Multi-Lane / Detour", "Full Road Closure", "Shoulder Work", "Sidewalk & Shoulder", "Flagger Operation"];

type Setup = {
  id: number; job_no: string; area: string; address: string; city: string; key: string; vendor: string; closure: string; contract_no: string;
  sched_on: string; on_date: string; sched_off: string; off_date: string; contact: string; notes: string; checked: string; permit_id: number | null;
  req_kind: string; req_by: string | null; req_by_id: number | null; req_at: string | null; req_for: string; req_note: string; source: string;
  removed_at: string | null; created_by: string | null; created_at: string; updated_by: string | null; updated_at: string;
};
/** where a setup stands (the workbook's Status column) */
export function tcpStatus(s: Setup, t = today()) {
  if (s.removed_at) return "Cancelled";
  if (s.off_date) return "Removed";
  if (s.on_date && s.sched_off && s.sched_off < t) return "Overdue removal"; // (on the street past its planned removal)
  if (s.on_date) return "On street";
  if (s.req_kind === "setup" && !s.sched_on) return "Requested";
  if (s.sched_on && s.sched_on <= t) return "Pending setup";
  return "Scheduled";
}
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
function shape(s: Setup, t: string, permits: Map<number, { permit_no: string; issued: number; expires: string; status: string }>) {
  const st = tcpStatus(s, t), p = s.permit_id != null ? permits.get(s.permit_id) : undefined;
  return {
    ...s, status: st,
    days: s.on_date ? daysBetween(s.on_date, s.off_date || t) : null,
    late: st === "Overdue removal" ? daysBetween(s.sched_off, t) : 0,
    permit: p ? { id: s.permit_id, no: p.permit_no, issued: !!p.issued, expires: p.expires, status: p.status } : null,
  };
}
/** may this login change this setup? its company (in_co, checked by the caller's query), and its areas when held to areas (the check-up, 2026-11-17) */
const inMyAreas = (w: Who, area: string | null | undefined) => unlimited(w) || !area || lineupAreas(w).has(area.toUpperCase());
const mustBeMine = (w: Who, id: number) => {
  const s = db.prepare("SELECT area FROM tcp_setups WHERE in_co(subsidiary_id) AND id = ?").get(id) as { area: string } | undefined;
  if (!s) throw new HttpError(404, "That setup is no longer here");
  if (!inMyAreas(w, s.area)) throw new HttpError(403, "That job is outside your areas");
};
/** setups this login may see: its company (in_co); every area with the Permits page (2026-11-18), else its areas */
function setupsFor(w: Who, where = "", ...args: (string | number)[]) {
  const rows = db.prepare(`SELECT * FROM tcp_setups WHERE in_co(subsidiary_id) AND removed_at IS NULL ${where} ORDER BY id`).all(...args) as unknown as Setup[];
  if (unlimited(w) || can(w, "permits")) return rows;
  const A = lineupAreas(w);
  return rows.filter((r) => !r.area || A.has(r.area.toUpperCase()) || r.req_by_id === w.id);
}
const permitMap = () => new Map((db.prepare("SELECT id, permit_no, issued, expires, status FROM permits WHERE in_co(subsidiary_id)").all() as unknown as { id: number; permit_no: string; issued: number; expires: string; status: string }[]).map((p) => [p.id, p]));
/** the open permit at this address or with this job # (for linking a setup to its permit) */
function permitFor(job: string, key: string): number | null {
  const byJob = job ? (db.prepare("SELECT id FROM permits WHERE in_co(subsidiary_id) AND job_no = ? COLLATE NOCASE ORDER BY status = 'open' DESC, id DESC LIMIT 1").get(job) as { id: number } | undefined) : undefined;
  if (byJob) return byJob.id;
  const byKey = key ? (db.prepare("SELECT id FROM permits WHERE in_co(subsidiary_id) AND key = ? ORDER BY status = 'open' DESC, id DESC LIMIT 1").get(key) as { id: number } | undefined) : undefined;
  return byKey?.id ?? null;
}

/* ---- the rent check: each open contract on the barricade company's report, against the setups here ---- */
type Rental = { id: number; vendor: string; contract_no: string; status: string; opened: string; location: string; key: string; po: string; job_no: string; ordered_by: string; note: string; note_by: string | null; note_at: string | null; first_seen: string | null; last_seen: string | null; gone_at: string | null };
function rentCheck(setups: ReturnType<typeof shape>[]) {
  const rentals = db.prepare("SELECT * FROM tcp_rentals WHERE in_co(subsidiary_id) AND gone_at IS NULL ORDER BY opened, contract_no").all() as unknown as Rental[];
  const byContract = new Map<string, ReturnType<typeof shape>>(), byDigits = new Map<string, ReturnType<typeof shape>>();
  for (const s of setups) for (const c of [s.contract_no, contractIn(s.notes)].filter(Boolean)) { byContract.set(c.toUpperCase(), s); byDigits.set(digits(c), s); }
  const latest = (list: ReturnType<typeof shape>[]) => list.sort((a, b) => (b.on_date || b.sched_on || "").localeCompare(a.on_date || a.sched_on || "") || b.id - a.id)[0];
  return rentals.map((r) => {
    const c = r.contract_no.toUpperCase();
    let s = byContract.get(c) ?? byDigits.get(digits(c)), how = s ? "contract #" : "";
    // the same street wins over the job # (one job # can cover several streets); with several at that street, the same job # first
    if (!s && r.key) { const l = setups.filter((x) => x.key && x.key === r.key), same = l.filter((x) => x.job_no && x.job_no.toUpperCase() === r.job_no.toUpperCase()); if (l.length) { s = latest(same.length ? same : l); how = "address"; } }
    if (!s && JOB_RE.test(r.job_no)) { const l = setups.filter((x) => x.job_no.toUpperCase() === r.job_no.toUpperCase()); if (l.length) { s = latest(l); how = "job #"; } }
    const calledOff = /called off/i.test(r.status);
    const off = !!s && (s.status === "Removed" || s.status === "Cancelled");
    const weSaid = /\b(need to (call off|close)|call off|called off|close\/call off)\b/i.test(r.note) && !/\bkeep\b/i.test(r.note);
    const noPo = !r.po || /^(need|tbd|none|n\/a)$/i.test(r.po);
    const flags: string[] = [];
    if (!calledOff && (off || s?.status === "Overdue removal" || weSaid)) flags.push("calloff");
    if (noPo) flags.push("nopo");
    // no setup here: a Poly (01-Dxx) job or no job # is "not on Traffic Control"; another job # (ATM-4366: Pipeline's) is listed apart
    if (!s && !calledOff) flags.push(r.job_no && !JOB_RE.test(r.job_no) && !/^(need|tbd)$/i.test(r.job_no) ? "other" : "untracked");
    return { ...r, calledOff, setup: s ? { id: s.id, status: s.status, address: s.address, city: s.city, job_no: s.job_no, on: s.on_date, off: s.off_date, sched_off: s.sched_off, how } : null, flags,
      why: flags.includes("calloff") ? (off ? (s!.off_date ? `our setup came off ${mdy(s!.off_date)}` : "our setup was cancelled") : s?.status === "Overdue removal" ? `our removal was planned for ${mdy(s.sched_off)}` : /called off/i.test(r.note) ? "we called it off, but their report still shows it open" : "the note says to call it off") : "" };
  });
}

/* Photos and files on a setup (the owner, 2026-11-13: "i need to be able to add photos and files to the traffic control and permits
   entries"): docFiles.ts gives POST /:id/files?name=, GET /files/:fid (?view=1), DELETE /files/:fid; GET /:id/files lists them. Seeing them:
   whoever sees the setup (the Permits page, or the ask tag with Jobs); adding: change on Permits or the ask tag; taking one off: change on
   Permits. Held to areas like the setups. */
db.exec(`
  CREATE TABLE IF NOT EXISTS tcp_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    setup_id INTEGER NOT NULL REFERENCES tcp_setups(id),
    name TEXT NOT NULL, stored TEXT NOT NULL, size INTEGER NOT NULL,
    uploaded_by TEXT, uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
    removed_at TEXT, removed_by TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_tcp_files_setup ON tcp_files(setup_id);
`);
function tcpFileWho(req: Request, edit = false, sid?: number, act?: "upload" | "remove"): Who {
  const w = me(req);
  const s = sid != null ? (db.prepare("SELECT area, req_by_id AS rb FROM tcp_setups WHERE in_co(subsidiary_id) AND id = ?").get(sid) as { area: string; rb: number | null } | undefined) : undefined;
  if (sid != null && !s) throw new HttpError(404, "That setup is no longer here");
  const look = !edit && act !== "remove" && can(w, "permits"); // (seeing them: every area with the Permits page, 2026-11-18)
  if (s && !look && !unlimited(w) && s.area && !lineupAreas(w).has(s.area.toUpperCase()) && s.rb !== w.id) throw new HttpError(403, "That job is outside your areas");
  if (act === "remove") { if (can(w, "permits", "edit")) return w; throw new HttpError(403, "Only someone who can change traffic control can take a file off"); }
  if (edit) { if (can(w, "permits", "edit") || can(w, "tcpask")) return w; throw new HttpError(403, deniedMessage("permits", "edit")); }
  if (can(w, "permits") || (can(w, "tcpask") && can(w, "jobs"))) return w;
  throw new HttpError(403, deniedMessage("permits", "view"));
}
addDocRoutes(tcpRouter, { table: "tcp_files", fk: "setup_id", parent: "tcp_setups", folder: "tcp-files", who: tcpFileWho });
tcpRouter.get("/:id(\\d+)/files", handle((req) => {
  const id = Number(req.params.id); tcpFileWho(req, false, id);
  return db.prepare("SELECT id, name, size, uploaded_by AS by, uploaded_at AS at FROM tcp_files WHERE setup_id = ? AND removed_at IS NULL ORDER BY id").all(id);
}));
const tcpFileCounts = () => new Map((db.prepare("SELECT setup_id AS s, COUNT(*) AS n FROM tcp_files WHERE removed_at IS NULL GROUP BY setup_id").all() as unknown as { s: number; n: number }[]).map((r) => [r.s, r.n]));

tcpRouter.get("/", handle((req) => {
  const w = who(req), t = today(), pm = permitMap(), nf = tcpFileCounts();
  const setups = setupsFor(w).map((s) => ({ ...shape(s, t, pm), nfiles: nf.get(s.id) || 0 }));
  const contacts = [...new Set(setups.map((s) => s.contact).filter(Boolean))].sort();
  const up = (k: string) => db.prepare("SELECT at, by, file FROM tcp_uploads WHERE kind = ? ORDER BY id DESC LIMIT 1").get(k) ?? null;
  return { today: t, setups, rentals: rentCheck(setups), vendors: TCP_VENDORS, closures: TCP_CLOSURES, contacts, edit: can(w, "permits", "edit"), ask: can(w, "tcpask"),
    full: unlimited(w), mine: unlimited(w) ? null : [...lineupAreas(w)].sort(), lastTracker: up("tracker"), lastRentals: up("rentals") }; // mine: the areas they can change (null: every one)
}));

/** one job's setups (its job page): Jobs page access to that job, and the Permits page or the ask tag */
tcpRouter.get("/job/:no", handle((req) => {
  const w = me(req); if (!can(w, "jobs") || !(can(w, "permits") || can(w, "tcpask"))) throw new HttpError(403, "You can't see this job's traffic control");
  const no = str(req.params.no, 40), j = db.prepare("SELECT id FROM jobs WHERE job_number = ?").get(no) as { id: number } | undefined;
  if (j && !jobAllowed(w, j.id) && !can(w, "permits")) throw new HttpError(403, "You can't see this job");
  const t = today(), pm = permitMap();
  const rows = (db.prepare("SELECT * FROM tcp_setups WHERE in_co(subsidiary_id) AND removed_at IS NULL AND job_no = ? COLLATE NOCASE ORDER BY COALESCE(NULLIF(on_date, ''), NULLIF(sched_on, ''), created_at) DESC").all(no) as unknown as Setup[])
    .filter((s) => can(w, "permits") || (j && jobAllowed(w, j.id)) || inMyAreas(w, s.area) || s.req_by_id === w.id).map((s) => shape(s, t, pm)); // (held to areas: the check-up, 2026-11-17)
  return { setups: rows, ask: can(w, "tcpask"), page: can(w, "permits") };
}));

/** a permit's setups (its Permits drawer): the same job #, or the same address */
tcpRouter.get("/permit/:id(\\d+)", handle((req) => {
  const w = who(req), p = db.prepare("SELECT id, job_no, key FROM permits WHERE in_co(subsidiary_id) AND id = ?").get(Number(req.params.id)) as { id: number; job_no: string; key: string } | undefined;
  if (!p) throw new HttpError(404, "That permit is no longer here");
  const t = today(), pm = permitMap();
  const rows = setupsFor(w, "AND (permit_id = ? OR (job_no <> '' AND job_no = ? COLLATE NOCASE) OR (key <> '' AND key = ?))", p.id, p.job_no, p.key).map((s) => shape(s, t, pm));
  return { setups: rows };
}));

const FIELDS = ["job_no", "address", "city", "vendor", "closure", "contract_no", "sched_on", "on_date", "sched_off", "off_date", "contact", "notes", "checked"] as const;
function clean(b: Record<string, unknown>) {
  const o: Record<string, string> = {};
  for (const k of FIELDS) if (k in b) o[k] = /^(sched_on|on_date|sched_off|off_date)$/.test(k) ? day(b[k]) : str(b[k], k === "notes" ? 2000 : 120);
  if ("job_no" in o) o.job_no = o.job_no.toUpperCase();
  if ("contract_no" in o) o.contract_no = o.contract_no.toUpperCase();
  return o;
}
/** Add ('new') or change a setup (the Permits page with change). Planning a setup date answers a setup ask; planning or logging the removal answers a removal ask. */
tcpRouter.put("/:id(new|\\d+)", express.json(), handle((req) => {
  const w = who(req, true), o = clean(req.body ?? {}), id = req.params.id === "new" ? null : Number(req.params.id);
  const before = id != null ? (db.prepare("SELECT * FROM tcp_setups WHERE in_co(subsidiary_id) AND id = ?").get(id) as Setup | undefined) : undefined;
  if (id != null && !before) throw new HttpError(404, "That setup is no longer here. Refresh the page.");
  const next = { ...(before ?? {}), ...o } as Setup;
  if (!next.address && !next.job_no) throw new HttpError(400, "Give the street or the job #");
  if (next.on_date && next.off_date && next.off_date < next.on_date) throw new HttpError(400, "It can't come off before it was set up");
  const key = addrKey(next.address), area = areaOf(next.job_no) || (before?.area ?? "");
  if (!inMyAreas(w, area) || (before && !inMyAreas(w, before.area))) throw new HttpError(403, "That job is outside your areas"); // (the setup's own area too: the check-up, 2026-11-17)
  let req_kind = next.req_kind || "";
  if (req_kind === "setup" && (next.sched_on || next.on_date)) req_kind = "";
  if (req_kind === "removal" && (next.sched_off || next.off_date)) req_kind = "";
  const permit_id = next.permit_id ?? permitFor(next.job_no, key);
  const vals = { ...Object.fromEntries(FIELDS.map((k) => [k, next[k] ?? ""])), key, area, req_kind, permit_id };
  if (id == null) {
    const cols = Object.keys(vals);
    const r = db.prepare(`INSERT INTO tcp_setups (${cols.join(", ")}, subsidiary_id, source, created_by, updated_by) VALUES (${cols.map(() => "?").join(", ")}, cur_co(), 'dash', ?, ?)`).run(...(Object.values(vals) as (string | number | null)[]), w.name, w.name);
    return { ok: true, id: Number(r.lastInsertRowid) };
  }
  db.prepare(`UPDATE tcp_setups SET ${Object.keys(vals).map((k) => `${k} = ?`).join(", ")}, updated_by = ?, updated_at = datetime('now') WHERE id = ?`).run(...(Object.values(vals) as (string | number | null)[]), w.name, id);
  return { ok: true, id };
}));
/** Change a setup's status in one step (the owner, 2026-11-12: "need to be able to update the status"): the status comes from the dates,
    so On street fills in the day it went up, Removed the day it came off (today unless a date is given), Scheduled clears both. */
tcpRouter.post("/:id(\\d+)/status", express.json(), handle((req) => {
  const w = who(req, true), id = Number(req.params.id), st = String(req.body?.status ?? ""), d = day(req.body?.date) || today();
  const s = db.prepare("SELECT * FROM tcp_setups WHERE in_co(subsidiary_id) AND id = ?").get(id) as Setup | undefined;
  if (!s) throw new HttpError(404, "That setup is no longer here. Refresh the page.");
  if (!unlimited(w) && s.area && !lineupAreas(w).has(s.area.toUpperCase())) throw new HttpError(403, "That job is outside your areas");
  let set: Record<string, string | null>;
  if (st === "on") set = { on_date: s.on_date || d, off_date: "", removed_at: null, ...(s.req_kind === "setup" ? { req_kind: "" } : {}) };
  else if (st === "off") { if ((s.on_date || "") > d) throw new HttpError(400, "It can't come off before it was set up"); set = { off_date: d, removed_at: null, ...(s.req_kind === "removal" ? { req_kind: "" } : {}) }; }
  else if (st === "sched") set = { on_date: "", off_date: "", removed_at: null };
  else if (st === "cancel") set = { removed_at: new Date().toISOString().slice(0, 19).replace("T", " ") };
  else throw new HttpError(400, "Pick a status");
  db.prepare(`UPDATE tcp_setups SET ${Object.keys(set).map((k) => `${k} = ?`).join(", ")}, removed_by = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?`).run(...Object.values(set), st === "cancel" ? w.name : null, w.name, id);
  return { ok: true };
}));
/** Cancel a setup (kept, restorable): ?restore=1 puts it back */
tcpRouter.post("/:id(\\d+)/cancel", handle((req) => {
  const w = who(req, true), back = req.query.restore === "1"; mustBeMine(w, Number(req.params.id));
  const r = db.prepare(`UPDATE tcp_setups SET removed_at = ${back ? "NULL" : "datetime('now')"}, removed_by = ?, updated_by = ?, updated_at = datetime('now') WHERE in_co(subsidiary_id) AND id = ?`).run(back ? null : w.name, w.name, Number(req.params.id));
  if (!r.changes) throw new HttpError(404, "That setup is no longer here");
  return { ok: true };
}));

/** A superintendent or foreman asks for a setup (a new row) or a removal (on a setup that's on the street). */
tcpRouter.post("/ask", express.json(), handle((req) => {
  const w = me(req); if (!can(w, "tcpask")) throw new HttpError(403, "Asking for traffic control is for foremen and superintendents");
  const b = req.body ?? {}, kind = b.kind === "removal" ? "removal" : "setup", when = day(b.when), note = str(b.note, 500);
  if (kind === "removal") {
    const s = db.prepare("SELECT * FROM tcp_setups WHERE in_co(subsidiary_id) AND removed_at IS NULL AND id = ?").get(Number(b.id)) as Setup | undefined;
    if (!s) throw new HttpError(404, "That setup is no longer here");
    if (!unlimited(w) && s.area && !lineupAreas(w).has(s.area.toUpperCase())) throw new HttpError(403, "That setup is outside your areas");
    if (s.off_date) throw new HttpError(400, "That setup already came off");
    db.prepare("UPDATE tcp_setups SET req_kind = 'removal', req_by = ?, req_by_id = ?, req_at = datetime('now'), req_for = ?, req_note = ?, notes = trim(notes || char(10) || ?), updated_by = ?, updated_at = datetime('now') WHERE id = ?")
      .run(w.name, w.id, when, note, `${today()}: ${w.name} asked to take it off${when ? ` on ${when}` : ""}${note ? ` (${note})` : ""}`, w.name, s.id);
    return { ok: true, id: s.id };
  }
  const job = str(b.job_no, 40).toUpperCase(), address = str(b.address, 160), city = str(b.city, 60);
  if (!address && !job) throw new HttpError(400, "Give the street or the job #");
  if (job && !unlimited(w)) {
    const j = db.prepare("SELECT id FROM jobs WHERE job_number = ?").get(job) as { id: number } | undefined, a = areaOf(job);
    if (!(j && jobAllowed(w, j.id)) && !(a && lineupAreas(w).has(a))) throw new HttpError(403, "That job is outside your areas");
  }
  const key = addrKey(address);
  const r = db.prepare(`INSERT INTO tcp_setups (subsidiary_id, job_no, area, address, city, key, closure, contact, notes, permit_id, req_kind, req_by, req_by_id, req_at, req_for, req_note, source, created_by, updated_by)
    VALUES (cur_co(), ?, ?, ?, ?, ?, ?, ?, ?, ?, 'setup', ?, ?, datetime('now'), ?, ?, 'ask', ?, ?)`)
    .run(job, areaOf(job), address, city, key, TCP_CLOSURES.includes(b.closure) ? b.closure : "", w.name, `${today()}: ${w.name} asked for a setup${when ? ` for ${when}` : ""}${note ? ` (${note})` : ""}`, permitFor(job, key), w.name, w.id, when, note, w.name, w.name);
  return { ok: true, id: Number(r.lastInsertRowid) };
}));
/** Jared: done with an ask without planning a date (e.g. not needed) */
tcpRouter.post("/:id(\\d+)/ask-done", handle((req) => {
  const w = who(req, true); mustBeMine(w, Number(req.params.id));
  db.prepare("UPDATE tcp_setups SET req_kind = '', updated_by = ?, updated_at = datetime('now') WHERE in_co(subsidiary_id) AND id = ?").run(w.name, Number(req.params.id));
  return { ok: true };
}));

/* ---- uploads ---- */
const fileName = (req: Request) => { try { return decodeURIComponent(String(req.headers["x-file-name"] || "")).slice(0, 200); } catch { return ""; } };
function readBook(req: Request) {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, "No file received");
  try { return XLSX.read(req.body, { type: "buffer" }); } catch { throw new HttpError(400, "That file could not be read as Excel"); }
}
const rowsOf = (wb: XLSX.WorkBook, name: string) => XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, defval: null, raw: true });
/** the first sheet with a heading row that has all of these */
function findTable(wb: XLSX.WorkBook, need: RegExp[]) {
  for (const n of wb.SheetNames) {
    const rows = rowsOf(wb, n), h = rows.slice(0, 30).findIndex((r) => need.every((re) => (r ?? []).some((v) => re.test(str(v, 80)))));
    if (h >= 0) { const H = rows[h].map((v) => str(v, 80).toLowerCase()); return { rows: rows.slice(h + 1), col: (re: RegExp) => H.findIndex((x) => re.test(x)) }; }
  }
  return null;
}

/** Jared's TCP Tracker workbook. ?dry=1 only says what it would change. */
tcpRouter.post("/import", express.raw({ type: () => true, limit: "20mb" }), handle((req) => {
  const w = who(req, true); if (!unlimited(w)) throw new HttpError(403, "Loading the TCP tracker changes every area's setups, so it's for the office (a login that sees every area)"); // (the check-up, 2026-11-17)
  const dry = req.query.dry === "1", wb = readBook(req);
  const T = findTable(wb, [/^job #$/i, /^location/i]); if (!T) throw new HttpError(400, "That isn't the TCP tracker: it needs Job # and Location columns");
  const c = { ok: T.col(/^correct/), job: T.col(/^job #$/), loc: T.col(/^location/), ven: T.col(/^company$/), clo: T.col(/^closure/), son: T.col(/^scheduled setup/), on: T.col(/^actual setup/), soff: T.col(/^scheduled removal/), off: T.col(/^actual removal/), who: T.col(/^field contact/), notes: T.col(/^notes/) };
  const at = (r: unknown[], i: number, n = 200) => (i < 0 ? "" : str(r[i], n));
  const dt = (r: unknown[], i: number) => (i < 0 ? "" : cellDate(r[i]));
  const have = db.prepare("SELECT * FROM tcp_setups WHERE in_co(subsidiary_id) AND removed_at IS NULL").all() as unknown as Setup[];
  const used = new Set<number>(); let added = 0, changed = 0, same = 0, skipped = 0; const samples: string[] = [], work: { id: number | null; v: Record<string, string> }[] = [];
  for (const r of T.rows) {
    const job = at(r, c.job, 40).toUpperCase(), loc = at(r, c.loc, 200);
    if (!loc && !JOB_RE.test(job)) { if (r.some((v) => str(v))) skipped++; continue; }
    const sp = splitAddr(loc), notes = at(r, c.notes, 2000), ven = at(r, c.ven, 60);
    const v: Record<string, string> = { job_no: JOB_RE.test(job) ? job : "", address: sp.street, city: sp.city, vendor: /^none$/i.test(ven) ? "" : ven, closure: /^none$/i.test(at(r, c.clo)) ? "" : at(r, c.clo, 60),
      sched_on: dt(r, c.son), on_date: dt(r, c.on), sched_off: dt(r, c.soff), off_date: dt(r, c.off), contact: /^none$/i.test(at(r, c.who)) ? "" : at(r, c.who, 80), notes, checked: at(r, c.ok, 10), contract_no: contractIn(notes) };
    fixRow(v);
    const key = addrKey(v.address);
    // the same setup: the same address (or job # with no address), then the same setup date, else one not set up yet
    const cand = have.filter((s) => !used.has(s.id) && (key ? s.key === key : !!v.job_no && s.job_no === v.job_no));
    const on = v.on_date || v.sched_on;
    const m = cand.find((s) => on && (s.on_date || s.sched_on) === on) ?? cand.find((s) => !s.on_date && !s.off_date && (!on || !s.sched_on)) ?? (!on ? cand.find((s) => !s.on_date && !s.sched_on) : undefined);
    if (m) {
      used.add(m.id);
      const diff = (Object.keys(v) as (keyof Setup)[]).filter((k) => v[k as string] && String(m[k] ?? "") !== v[k as string]);
      if (!diff.length) { same++; continue; }
      changed++; if (samples.length < 12) samples.push(`${m.address || m.job_no}: ${diff.map((k) => `${k.replace(/_/g, " ")} ${m[k] || "blank"} → ${v[k as string]}`).join(", ")}`);
      work.push({ id: m.id, v: Object.fromEntries(diff.map((k) => [k, v[k as string]])) });
    } else { added++; work.push({ id: null, v }); }
  }
  const summary = { rows: added + changed + same, added, changed, same, skipped, samples, already: have.length };
  if (dry) return summary;
  db.exec("BEGIN");
  try {
    for (const x of work) {
      const v = x.v, key = "address" in v ? addrKey(v.address) : undefined;
      if (x.id == null) {
        const vals = { ...v, key: key ?? "", area: areaOf(v.job_no), permit_id: permitFor(v.job_no, key ?? "") };
        db.prepare(`INSERT INTO tcp_setups (${Object.keys(vals).join(", ")}, subsidiary_id, source, created_by, updated_by) VALUES (${Object.keys(vals).map(() => "?").join(", ")}, cur_co(), 'sheet', ?, ?)`).run(...(Object.values(vals) as (string | number | null)[]), w.name, w.name);
      } else {
        const set: Record<string, string | number | null> = { ...v }; if (key != null) set.key = key; if (v.job_no) set.area = areaOf(v.job_no);
        if (v.sched_on || v.on_date) db.prepare("UPDATE tcp_setups SET req_kind = '' WHERE id = ? AND req_kind = 'setup'").run(x.id);
        if (v.sched_off || v.off_date) db.prepare("UPDATE tcp_setups SET req_kind = '' WHERE id = ? AND req_kind = 'removal'").run(x.id);
        db.prepare(`UPDATE tcp_setups SET ${Object.keys(set).map((k) => `${k} = ?`).join(", ")}, updated_by = ?, updated_at = datetime('now') WHERE id = ?`).run(...Object.values(set), w.name, x.id);
        db.prepare("UPDATE tcp_setups SET permit_id = ? WHERE id = ? AND permit_id IS NULL").run(permitFor(v.job_no ?? "", key ?? ""), x.id);
      }
    }
    applyFixes(w.name); // (a correction the sheet still has wrong)
    db.prepare("INSERT INTO tcp_uploads (kind, file, by, summary) VALUES ('tracker', ?, ?, ?)").run(fileName(req), w.name, JSON.stringify(summary));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return summary;
}));

/** The barricade company's open-jobs report (Site Barricade's Open Job Report). ?dry=1 only says what it would change. */
tcpRouter.post("/rentals/import", express.raw({ type: () => true, limit: "20mb" }), handle((req) => {
  const w = who(req, true); if (!unlimited(w)) throw new HttpError(403, "The rent check is for the office (a login that sees every area)");
  const dry = req.query.dry === "1", wb = readBook(req), vendor = TCP_VENDORS.includes(String(req.query.vendor)) ? String(req.query.vendor) : "Site Barricade";
  const T = findTable(wb, [/^contract$/i, /^status$/i]); if (!T) throw new HttpError(400, "That isn't an open-jobs report: it needs Contract and Status columns");
  const c = { no: T.col(/^contract$/), st: T.col(/^status$/), op: T.col(/^opened/), loc: T.col(/^contract info|^location|^job ?site/), po: T.col(/^po/), job: T.col(/^job number|^job #/), by: T.col(/^ordered by/), note: T.col(/status per bobcat|bobcat/) };
  const at = (r: unknown[], i: number, n = 200) => (i < 0 ? "" : str(r[i], n));
  const now = today(), list: Record<string, string>[] = [];
  for (const r of T.rows) {
    const no = at(r, c.no, 30).toUpperCase(); if (!no || !/\d/.test(no)) continue;
    const loc = at(r, c.loc, 200), street = loc.split(":")[0].trim();
    list.push({ contract_no: no, status: at(r, c.st, 40), opened: c.op < 0 ? "" : cellDate(r[c.op]), location: loc, key: addrKey(street), po: at(r, c.po, 40), job_no: at(r, c.job, 40).toUpperCase(), ordered_by: at(r, c.by, 60), note: at(r, c.note, 500) });
  }
  if (!list.length) throw new HttpError(400, "No contracts found in that file");
  const have = new Map((db.prepare("SELECT * FROM tcp_rentals WHERE vendor = ?").all(vendor) as unknown as Rental[]).map((r) => [r.contract_no, r]));
  const inFile = new Set(list.map((x) => x.contract_no));
  const gone = [...have.values()].filter((r) => !r.gone_at && !inFile.has(r.contract_no));
  const summary = { vendor, contracts: list.length, open: list.filter((x) => !/called off/i.test(x.status)).length, calledOff: list.filter((x) => /called off/i.test(x.status)).length,
    added: list.filter((x) => !have.has(x.contract_no)).length, closed: gone.length, closedList: gone.slice(0, 20).map((r) => `${r.contract_no} ${r.location}`) };
  if (dry) return summary;
  db.exec("BEGIN");
  try {
    for (const x of list) {
      const o = have.get(x.contract_no);
      if (!o) db.prepare("INSERT INTO tcp_rentals (subsidiary_id, vendor, contract_no, status, opened, location, key, po, job_no, ordered_by, note, note_by, note_at, first_seen, last_seen) VALUES (cur_co(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(vendor, x.contract_no, x.status, x.opened, x.location, x.key, x.po, x.job_no, x.ordered_by, x.note, x.note ? w.name : null, x.note ? now : null, now, now);
      else db.prepare(`UPDATE tcp_rentals SET status = ?, opened = ?, location = ?, key = ?, po = ?, job_no = ?, ordered_by = ?, last_seen = ?, gone_at = NULL${x.note ? ", note = ?, note_by = ?, note_at = ?" : ""} WHERE id = ?`)
        .run(...([x.status, x.opened || o.opened, x.location, x.key, x.po, x.job_no, x.ordered_by, now, ...(x.note ? [x.note, w.name, now] : []), o.id] as (string | number)[]));
    }
    for (const r of gone) db.prepare("UPDATE tcp_rentals SET gone_at = ? WHERE id = ?").run(now, r.id);
    db.prepare("INSERT INTO tcp_uploads (kind, file, by, summary) VALUES ('rentals', ?, ?, ?)").run(fileName(req), w.name, JSON.stringify(summary));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return summary;
}));
/** Jared's note on a contract ("Status per Bobcat") */
tcpRouter.put("/rentals/:id(\\d+)/note", express.json(), handle((req) => {
  const w = who(req, true); if (!unlimited(w)) throw new HttpError(403, "The rent check is for the office");
  const r = db.prepare("UPDATE tcp_rentals SET note = ?, note_by = ?, note_at = ? WHERE in_co(subsidiary_id) AND id = ?").run(str(req.body?.note, 500), w.name, today(), Number(req.params.id));
  if (!r.changes) throw new HttpError(404, "That contract is no longer here");
  return { ok: true };
}));
