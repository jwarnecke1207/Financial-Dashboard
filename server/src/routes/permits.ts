import express, { Router, Request } from "express";
import * as XLSX from "xlsx";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { db, dataDir } from "../db";
import { RULES } from "../rules";
import { addDocRoutes, DocError } from "../docFiles";
import { permitBefore, permitAlert } from "../permitAlerts";
import { whoIs, can, unlimited, deniedMessage, Who, savedAccess } from "../access";
import { lineupAreas, lineupSeen, lineupCityAreas } from "./lineup";
import { addrKey, splitAddr, cityName, EXPIRY } from "../addr";
import { fuzzy, lev } from "../fuzzy";
import { mapsOn, permitPoints, geocodePermits, tilePass, DATED } from "../maps";
import { HttpError, centralToday } from "../shared";
import { recordPdf, mdy } from "../recordPdf";
import "../permitCo"; // in_co() / cur_co(): each company's own permits

/*
  Permits: the Atmos permit tracker (what the "Bobcat Poly Permits" workbook held), one row per job. A job is followed from the
  request (date and FCC) through the city permit (submitted, issued, permit #, expiry), the 811 locate ticket (locate # and the day
  it was called in; a ticket over 14 days old needs calling in again before work), traffic control, the pavement cut and the cut
  sheet, to done. Each job has an area (D01, D02...) so superintendents see and update their own areas, as on the Lineup: their job
  codes plus the areas they were listed on in the Lineup in the last 30 days. Nothing is deleted; a job can be cancelled.
  Loading the workbook merges its tabs: the same job on several tabs becomes one row (same street address and permit #, or no
  permit # and dates within 45 days); a different permit # at the same address is a separate job.
*/
export const permitsRouter = Router();

const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const who = (req: Request, edit = false): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "permits", edit ? "edit" : "view")) throw new HttpError(403, deniedMessage("permits", edit ? "edit" : "view"));
  return w;
};
/** The areas a login may CHANGE (null: every area). Seeing is every area of the company (the owner, 2026-11-18: "anyone with view and change
    access on the permits page to be able to see everything on the permits and traffic control"; their own company, changes still held to
    their areas). The expedite badge and Needs your attention stay on their own areas. */
const areasOf = (w: Who) => (unlimited(w) ? null : lineupAreas(w));

/* ---- attachments: PDFs and pictures on a permit, sent with a permit request or added here (docFiles.ts: GET /files/:id, POST /:id/files,
   DELETE /files/:id). Whoever can see the permit can open them: the Permits page in their areas, or Permit Requests (their own requests
   and permits in their areas). Adding needs change access to either; removing needs change access to Permits in that area. ---- */
function permitWho(req: Request, edit = false, pid?: number, act?: "upload" | "remove") {
  const w = whoIs(req.user!.id); if (!w) throw new DocError(401, "Account is inactive");
  const p = pid != null ? (db.prepare("SELECT area, req_by_id AS rb FROM permits WHERE in_co(subsidiary_id) AND id = ?").get(pid) as { area: string; rb: number | null } | undefined) : undefined;
  if (pid != null && !p) throw new DocError(404, "That permit is no longer here");
  const inAreas = unlimited(w) || (!!p && lineupAreas(w).has(String(p.area).toUpperCase())), lv = edit ? "edit" : "view";
  if (act === "remove") { if (can(w, "permits", "edit") && inAreas) return w; throw new DocError(403, "Only someone who can change this permit on the Permits page can remove an attachment"); }
  if ((can(w, "permits", lv) && (inAreas || !edit)) || (can(w, "requests", lv) && (inAreas || (!!p && p.rb === w.id)))) return w; // (seeing: every area, 2026-11-18)
  throw new DocError(403, "You can't see this permit's attachments");
}
const permitDocsOf = addDocRoutes(permitsRouter, { table: "permit_files", fk: "permit_id", parent: "permits", folder: "permit-files", who: permitWho });
const filesRoot = path.join(dataDir, "permit-files");
/** How many attachments each permit has. */
export const permitFileCounts = () => new Map((db.prepare("SELECT permit_id AS p, COUNT(*) AS n FROM permit_files WHERE removed_at IS NULL GROUP BY permit_id").all() as unknown as { p: number; n: number }[]).map((r) => [r.p, r.n]));
/** One permit's attachments. */
permitsRouter.get("/:id(\\d+)/files", (req, res) => {
  try {
    const id = Number(req.params.id); permitWho(req, false, id);
    res.json(db.prepare("SELECT id, name, size, uploaded_by AS by, uploaded_at AS at FROM permit_files WHERE permit_id = ? AND removed_at IS NULL ORDER BY id").all(id));
  } catch (e) { const er = e as { status?: number; message?: string }; res.status(er.status ?? 500).json({ error: er.status ? er.message : "Server error" }); }
});
/** A request for several addresses: the files uploaded to the first permit are copied to the others (uploaded once, from a phone). */
permitsRouter.post("/:id(\\d+)/files/copy", express.json(), (req, res) => {
  try {
    const id = Number(req.params.id), w = permitWho(req, true, id, "upload");
    const fids = (Array.isArray(req.body?.files) ? req.body.files : []).map(Number).filter(Number.isInteger).slice(0, 50);
    const to = [...new Set((Array.isArray(req.body?.to) ? req.body.to : []).map(Number).filter((n: number) => Number.isInteger(n) && n !== id))].slice(0, 200) as number[];
    for (const t of to) permitWho(req, true, t, "upload");
    const files = fids.map((f: number) => db.prepare("SELECT name, stored, size FROM permit_files WHERE id = ? AND permit_id = ? AND removed_at IS NULL").get(f, id) as { name: string; stored: string; size: number } | undefined).filter((f: unknown): f is { name: string; stored: string; size: number } => !!f);
    const ins = db.prepare("INSERT INTO permit_files (permit_id, name, stored, size, uploaded_by) VALUES (?, ?, ?, ?, ?)");
    let n = 0;
    for (const t of to) for (const f of files) {
      const stored = crypto.randomUUID(), dir = path.join(filesRoot, String(t));
      fs.mkdirSync(dir, { recursive: true }); fs.copyFileSync(path.join(filesRoot, String(id), f.stored), path.join(dir, stored));
      ins.run(t, f.name, stored, f.size, w.name); n++;
    }
    res.json({ ok: true, copied: n });
  } catch (e) { const er = e as { status?: number; message?: string }; console.error(e); res.status(er.status ?? 500).json({ error: er.status ? er.message : "The files could not be copied" }); }
});

const str = (v: unknown, n = 200) => (v == null ? "" : String(v)).replace(/\s+/g, " ").trim().slice(0, n);
const isIso = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
/** A date as typed in the sheet (7/21/2025, 7/21/25, 10/7, 2026-09-18, an Excel date) → 2026-09-18. With no year, the year of `ref`. */
function toIso(v: unknown, ref = ""): string {
  if (v instanceof Date && !isNaN(+v)) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
  const s = String(v ?? "").trim();
  if (isIso(s.slice(0, 10)) && /^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{1,2})[\/-](\d{1,2})(?:[\/-](\d{2,4}))?$/); if (!m) return "";
  const mo = +m[1], d = +m[2]; if (mo < 1 || mo > 12 || d < 1 || d > 31) return "";
  let y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : +(ref || new Date().toISOString()).slice(0, 4);
  if (!m[3] && ref && `${y}-${String(mo).padStart(2, "0")}` < ref.slice(0, 7)) y++; // an expiry with no year is after the date it came in
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/* ---- the fields of a permit ---- */
const TEXT = ["area", "list", "kind", "address", "city", "fcc", "job_no", "permit_no", "locate_no", "city_locates", "tcp_closure", "contact", "assignee", "action", "status_note", "tag", "notes", "leak_no"] as const;
const DATES = ["req_date", "issued_date", "expires", "locate_date", "tcp_on", "tcp_off", "cut_sheet_date", "need_by"] as const;
const FLAGS = ["submitted", "issued", "cut_sheet", "rush", "no_permit"] as const; // no_permit: locates only, no city permit
const ENUMS: Record<string, string[]> = {
  list: ["", "Project", "Bore", "Grade 1"], tcp_drawn: ["", "Yes", "No"], tcp_used: ["", "Yes", "No", "Called Off"], cut: ["", "Yes", "No"],
  sent_to: ["", "Boardwalk", "Driver"], status: ["open", "done", "cancelled"],
};
const ALL = [...TEXT, ...DATES, ...FLAGS, "tcp_drawn", "tcp_used", "cut", "sent_to", "status"] as const;
type Rec = Record<string, string | number>;
const LONG: Record<string, number> = { notes: 2000, action: 300, status_note: 300, tag: 120, address: 200 };
function clean(b: any): Rec {
  const o: Rec = {};
  for (const k of TEXT) o[k] = str(b?.[k], LONG[k] ?? 120);
  o.area = String(o.area).toUpperCase().replace(/:$/, "");
  for (const k of DATES) { const v = str(b?.[k], 10); o[k] = isIso(v) ? v : ""; }
  for (const k of FLAGS) o[k] = b?.[k] === true || b?.[k] === 1 || b?.[k] === "1" ? 1 : 0;
  for (const [k, ok] of Object.entries(ENUMS)) { const v = str(b?.[k], 20); o[k] = ok.includes(v) ? v : ok[0]; }
  if (!o.list) o.list = ""; // keep '' for regular jobs
  return o;
}

type Row = Rec & { id: number; key: string; done_at: string | null; sources: string; entered_by: string | null; created_at: string; updated_by: string | null; updated_at: string };
const all = () => db.prepare("SELECT * FROM permits WHERE in_co(subsidiary_id) ORDER BY id").all() as unknown as Row[];
/** Leave out empty fields to keep the list small. */
const slim = (r: Row) => Object.fromEntries(Object.entries(r).filter(([k, v]) => k !== "key" && v !== "" && v !== 0 && v != null));

permitsRouter.get("/", handle((req) => {
  const w = who(req), A = areasOf(w), seen = can(w, "lineup") ? lineupSeen() : new Map() as ReturnType<typeof lineupSeen>, nf = permitFileCounts(); // "on the lineup" is Lineup's
  const rows = all().map((r) => { const s = seen.get(r.key); return { ...slim(r), ...(s ? { seen: s } : {}), ...(nf.get(r.id) ? { nfiles: nf.get(r.id) } : {}) }; });
  const fcc = db.prepare("SELECT name, phone, email, office FROM fcc_contacts ORDER BY name").all();
  const areas = [...new Set([...(db.prepare("SELECT DISTINCT area FROM permits WHERE in_co(subsidiary_id) AND area <> ''").all() as unknown as { area: string }[]).map((x) => x.area),
    ...(db.prepare("SELECT DISTINCT area FROM lineup_sections WHERE area <> '' AND date >= date('now', '-60 day')").all() as unknown as { area: string }[]).map((x) => x.area.toUpperCase())])].sort();
  return { permits: rows, fcc, areas, mine: A ? [...A].sort() : null, edit: can(w, "permits", "edit") }; // mine: the areas they can change (null: every one)
}));

/** The Permits map: a map point for each permit this login can see (the page filters them), and a pass for the map pictures. */
permitsRouter.get("/map", handle((req) => {
  const w = who(req);
  if (!mapsOn()) return { on: false };
  const rows = (db.prepare(`SELECT id, key, city, area, ${DATED} FROM permits WHERE in_co(subsidiary_id)`).all() as unknown as { id: number; key: string; city: string; area: string; status: string; done_at: string | null; req_date: string; updated_at: string }[]);
  const p = permitPoints(rows);
  if (p.waiting.length) void geocodePermits(); // new addresses: look them up now rather than at the next round
  /* ?open=1 (Home's map tile; the owner, 2026-11-13: faster Home): the open permits with what their dot needs, so Home doesn't download the
     whole permit list (~0.9 MB) for it. [id, address, city, area, rush, step] (the step from the rulebook) */
  const open = req.query.open === "1" ? (db.prepare("SELECT * FROM permits WHERE in_co(subsidiary_id) AND status = 'open'").all() as Record<string, any>[])
    .map((r) => [r.id, r.address || "", r.city || "", r.area || "", r.rush ? 1 : 0, RULES.permitStage({ ...r, status: "open" })]) : undefined;
  return { on: true, pass: tilePass(w.id), ...p, ...(open ? { open } : {}) };
}));

/** The open expedite jobs this login can see (for the menu count and the Overview). */
permitsRouter.get("/rush", handle((req) => {
  const w = who(req), A = areasOf(w), mine = (r: { area: string }) => !A || A.has(String(r.area).toUpperCase());
  const rush = (db.prepare("SELECT id, area, address, city, req_date, action FROM permits WHERE in_co(subsidiary_id) AND rush = 1 AND status = 'open' ORDER BY req_date, id").all() as unknown as { id: number; area: string }[]).filter(mine);
  const newReq = (db.prepare("SELECT area FROM permits WHERE in_co(subsidiary_id) AND reviewed = 0 AND status = 'open'").all() as unknown as { area: string }[]).filter(mine).length;
  return { rush, newReq };
}));

/** Save one permit ('new' adds one). A login limited to areas can only use its own areas. */
permitsRouter.put("/:id", express.json({ limit: "1mb" }), handle((req) => {
  const w = who(req, true), A = areasOf(w), p = clean(req.body), id = String(req.params.id);
  if (!p.address) throw new HttpError(400, "Type the address");
  if (A && !A.has(String(p.area))) throw new HttpError(403, A.size ? `Pick one of your areas (${[...A].sort().join(", ")})` : "You aren't listed on any area yet. Ask the office to add you to the Lineup or give you job codes.");
  const key = addrKey(String(p.address)), cols = ALL.map((k) => k);
  if (id === "new") {
    const r = db.prepare(`INSERT INTO permits (key, subsidiary_id, ${cols.join(", ")}, done_at, sources, entered_by, updated_by) VALUES (?, cur_co(), ${cols.map(() => "?").join(", ")}, ?, 'Dashboard', ?, ?)`)
      .run(key, ...cols.map((k) => p[k]), p.status === "done" ? new Date().toISOString() : null, w.name, w.name);
    return { ok: true, permit: slim(db.prepare("SELECT * FROM permits WHERE id = ?").get(Number(r.lastInsertRowid)) as unknown as Row) };
  }
  const old = db.prepare("SELECT area, status, done_at FROM permits WHERE in_co(subsidiary_id) AND id = ?").get(Number(id)) as { area: string; status: string; done_at: string | null } | undefined;
  if (!old) throw new HttpError(404, "That permit is no longer here. Refresh the page.");
  if (A && !A.has(old.area.toUpperCase())) throw new HttpError(403, "You can only change permits in your own areas");
  const doneAt = p.status === "done" ? old.done_at || new Date().toISOString() : null, before = permitBefore(Number(id));
  db.prepare(`UPDATE permits SET key = ?, ${cols.map((k) => `${k} = ?`).join(", ")}, area_guess = 0, reviewed = 1, done_at = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(key, ...cols.map((k) => p[k]), doneAt, w.name, Number(id));
  permitAlert(Number(id), before, w.name, w.id); // tell whoever asked for it what moved
  return { ok: true, permit: slim(db.prepare("SELECT * FROM permits WHERE id = ?").get(Number(id)) as unknown as Row) };
}));

/* ---- deleting permits (the office: Permits change access and every company). A deleted permit leaves every page; the row and its attachment
   records are kept in deleted_permits so it can be brought back (Deleted permits on the Permits page). Superintendents cancel instead. ---- */
const officeWho = (req: Request) => {
  const w = who(req, true); if (!unlimited(w)) throw new HttpError(403, "Only the office (a login that sees every company) can delete permits. Use Cancel instead.");
  return w;
};
permitsRouter.post("/delete", express.json({ limit: "2mb" }), handle((req) => {
  const w = officeWho(req), ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger))].slice(0, 50000) as number[];
  if (!ids.length) throw new HttpError(400, "Pick the permits to delete");
  const get = db.prepare("SELECT * FROM permits WHERE in_co(subsidiary_id) AND id = ?"), files = db.prepare("SELECT * FROM permit_files WHERE permit_id = ?");
  const keep = db.prepare("INSERT INTO deleted_permits (permit_id, snapshot, deleted_by) VALUES (?, ?, ?)");
  const dropFiles = db.prepare("DELETE FROM permit_files WHERE permit_id = ?"), drop = db.prepare("DELETE FROM permits WHERE id = ?");
  let n = 0;
  db.exec("BEGIN");
  try {
    for (const id of ids) {
      const row = get.get(id); if (!row) continue;
      keep.run(id, JSON.stringify({ permit: row, files: files.all(id) }), w.name); dropFiles.run(id); drop.run(id); n++;
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, deleted: n };
}));
/** The permits deleted, newest first (up to 5,000) */
permitsRouter.get("/deleted", handle((req) => {
  officeWho(req);
  return (db.prepare("SELECT id, permit_id AS pid, snapshot, deleted_by AS by, deleted_at AS at FROM deleted_permits ORDER BY id DESC LIMIT 5000").all() as unknown as { id: number; pid: number; snapshot: string; by: string; at: string }[])
    .map((d) => { const p = (JSON.parse(d.snapshot) as { permit: Record<string, unknown>; files: unknown[] }); return { id: d.id, pid: d.pid, by: d.by, at: d.at, address: p.permit.address, city: p.permit.city, area: p.permit.area, permit_no: p.permit.permit_no, status: p.permit.status, files: p.files.length }; });
}));
/** Bring deleted permits back, as they were (same permit number, attachments and all) */
permitsRouter.post("/restore", express.json({ limit: "2mb" }), handle((req) => {
  officeWho(req);
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger))].slice(0, 50000) as number[];
  const get = db.prepare("SELECT permit_id AS pid, snapshot FROM deleted_permits WHERE id = ?"), gone = db.prepare("DELETE FROM deleted_permits WHERE id = ?");
  let n = 0;
  db.exec("BEGIN");
  try {
    for (const id of ids) {
      const d = get.get(id) as { pid: number; snapshot: string } | undefined; if (!d) continue;
      const { permit, files } = JSON.parse(d.snapshot) as { permit: Record<string, unknown>; files: Record<string, unknown>[] };
      if (!db.prepare("SELECT 1 AS x FROM permits WHERE id = ?").get(d.pid)) {
        const ks = Object.keys(permit); db.prepare(`INSERT INTO permits (${ks.join(", ")}) VALUES (${ks.map(() => "?").join(", ")})`).run(...(ks.map((k) => permit[k]) as (string | number | null)[]));
        for (const f of files) { const fk = Object.keys(f); db.prepare(`INSERT OR IGNORE INTO permit_files (${fk.join(", ")}) VALUES (${fk.map(() => "?").join(", ")})`).run(...(fk.map((k) => f[k]) as (string | number | null)[])); }
      }
      gone.run(id); n++;
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, restored: n };
}));

/** Change several permits at once: area, who it's assigned to, the superintendent, or open / done / cancelled. */
permitsRouter.post("/bulk", express.json(), handle((req) => {
  const w = who(req, true), A = areasOf(w), ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger).slice(0, 5000), set = req.body?.set ?? {};
  const ch: Rec = {};
  if (typeof set.area === "string") { ch.area = str(set.area, 20).toUpperCase(); ch.area_guess = 0; }
  if (typeof set.assignee === "string") ch.assignee = str(set.assignee, 120);
  if (typeof set.contact === "string") ch.contact = str(set.contact, 120);
  if (ENUMS.status.includes(set.status)) ch.status = set.status;
  if (typeof set.rush === "boolean") ch.rush = set.rush ? 1 : 0;
  if (set.reviewed === true) ch.reviewed = 1;
  if (!ids.length || !Object.keys(ch).length) throw new HttpError(400, "Pick permits and what to change");
  if (A && ch.area !== undefined && !A.has(String(ch.area))) throw new HttpError(403, "Pick one of your areas");
  const get = db.prepare("SELECT area, done_at FROM permits WHERE in_co(subsidiary_id) AND id = ?");
  const upd = db.prepare(`UPDATE permits SET ${Object.keys(ch).map((k) => `${k} = ?`).join(", ")}${ch.status ? ", done_at = ?" : ""}, updated_by = ?, updated_at = datetime('now') WHERE id = ?`);
  let n = 0, skipped = 0;
  db.exec("BEGIN");
  try {
    for (const id of ids) {
      const r = get.get(id) as { area: string; done_at: string | null } | undefined; if (!r) continue;
      if (A && !A.has(r.area.toUpperCase())) { skipped++; continue; }
      const before = permitBefore(id);
      upd.run(...Object.values(ch), ...(ch.status ? [ch.status === "done" ? r.done_at || new Date().toISOString() : null] : []), w.name, id); n++;
      permitAlert(id, before, w.name, w.id);
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, changed: n, skipped };
}));

/* ---- Excel out: every permit the login can see, one row each ---- */
const HEADS: [string, string][] = [["area", "Area"], ["list", "List"], ["kind", "Type"], ["address", "Address"], ["city", "City"], ["fcc", "FCC"], ["job_no", "Atmos job #"], ["req_date", "Date"],
  ["submitted", "Permit Submitted"], ["issued", "Permit Issued"], ["permit_no", "Permit #"], ["issued_date", "Date Issued"], ["expires", "Expires"], ["locate_no", "Locate #"], ["locate_date", "Last Submitted"],
  ["city_locates", "City Locates"], ["tcp_drawn", "TCP Drawn"], ["tcp_used", "TCP Used"], ["tcp_closure", "Closure"], ["tcp_on", "TCP On"], ["tcp_off", "TCP Off"], ["cut", "Pavement Cut"],
  ["cut_sheet", "Cut Sheet Sent"], ["cut_sheet_date", "Cut Sheet Date"], ["sent_to", "Sent To"], ["rush", "Expedite"], ["contact", "Superintendent"], ["assignee", "Assigned to"], ["action", "Action Needed"],
  ["status_note", "Where it stands"], ["tag", "Office"], ["notes", "Notes"], ["leak_no", "Leak #"], ["need_by", "Needed by"], ["req_by", "Requested by"], ["req_at", "Requested"], ["status", "Status"], ["updated_by", "Updated by"], ["updated_at", "Updated"]];
permitsRouter.get("/export", (req, res) => {
  try {
    who(req); const rows = all();
    const md = (s: string) => (isIso(s) ? `${+s.slice(5, 7)}/${+s.slice(8)}/${s.slice(0, 4)}` : s);
    const aoa = [HEADS.map((h) => h[1]), ...rows.map((r) => HEADS.map(([k]) => (FLAGS.includes(k as any) ? (r[k] ? "Yes" : "") : (DATES.includes(k as any) ? md(String(r[k] ?? "")) : r[k] ?? ""))))];
    const wb = XLSX.utils.book_new(), ws = XLSX.utils.aoa_to_sheet(aoa); ws["!cols"] = HEADS.map(([k]) => ({ wch: k === "address" ? 34 : k === "notes" || k === "action" || k === "status_note" ? 30 : 13 }));
    XLSX.utils.book_append_sheet(wb, ws, "Permits");
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename=permits-${centralToday()}.xlsx`);
    res.send(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer);
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
});

/* ======== loading the permit workbook ======== */
/** Column headings in the workbook → fields. */
const COL: Record<string, string> = {
  "date": "req_date", "permit #": "permit_no", "address": "address", "fcc": "fcc", "date issued": "issued_date", "permit submitted": "submitted", "permit issued": "issued",
  "sent to boardwalk": "kindRaw", "locate #": "locate_no", "last submitted": "locate_date", "tcp drawn": "tcp_drawn", "tcp used": "tcp_used", "pavement cut": "cut",
  "cut sheet sent": "cut_sheet", "date submitted": "cut_sheet_date", "city locates done?": "city_locates", "entered by": "entered_by", "contact": "contact",
  "assignee": "assignee", "action needed": "action", "status": "status",
};
/** The tabs in the order their information wins when the same job is on several (the current to-do list first, then the finished list). */
const TABS: { re: RegExp; kind: "work" | "log" | "done" | "missing" | "check"; list?: string }[] = [
  { re: /^working now$/i, kind: "work" }, { re: /^completed$/i, kind: "done" }, { re: /^missing$/i, kind: "missing" },
  { re: /district$/i, kind: "log" }, { re: /^projects$/i, kind: "log", list: "Project" }, { re: /^bore permits$/i, kind: "log", list: "Bore" },
  { re: /^grade 1 permits$/i, kind: "log", list: "Grade 1" }, { re: /^permits$/i, kind: "log" }, { re: /^status check list$/i, kind: "check" },
];
type Raw = { tab: string; pri: number; kind: string; f: Record<string, string | number>; key: string; date: string; permit: string; weak: boolean; done: boolean; work: boolean; cancelled: boolean; note: string[] };
const yes = (v: string) => /^y/i.test(v);
const RUSH = /\b(expedite|asap|priority|rush)\b/i;
/** Words that mean an FCC cell holds a note, not a name ("not submitted", "O&M Finished w cut", "Complete"). */
const NOT_NAME = new Set(["not", "no", "done", "complete", "completed", "waiting", "wait", "none", "tbd", "stared", "started", "finished", "check", "sent", "submitted", "cut", "permit", "with", "guess", "so", "is"]);
const nameToks = (s: string) => s.toLowerCase().replace(/[^a-z ]+/g, " ").split(" ").filter((t) => t.length > 1 && t !== "cs");
/** The permit # without notes typed after it ("UT26-00850 EX: 3/20" → "UT26-00850"), for matching. */
const permitKey = (p: string) => String(p || "").replace(EXPIRY, " ").trim().split(/\s+/)[0]?.toUpperCase() ?? "";

function readWorkbook(wb: XLSX.WorkBook) {
  const raws: Raw[] = [], perTab: { tab: string; rows: number }[] = [];
  const fccInfo: { name: string; phone: string; email: string; office: string }[] = [];
  for (const sn of wb.SheetNames) {
    const ws = wb.Sheets[sn], rows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, blankrows: false, defval: null, raw: false });
    const name = sn.trim();
    if (/^fcc info$/i.test(name)) {
      for (const r of rows.slice(1)) { const n = str(r[0], 80); if (n && !/^name$/i.test(n)) fccInfo.push({ name: n, phone: str(r[1], 40), email: str(r[2], 120), office: str(r[3], 60) }); }
      perTab.push({ tab: name, rows: fccInfo.length }); continue;
    }
    if (/^tcps? ?on ?off$/i.test(name)) { const n = readTcp(rows, raws, name); perTab.push({ tab: name, rows: n }); continue; }
    const ti = TABS.findIndex((t) => t.re.test(name.replace(/^copy of\s+/i, ""))); if (ti < 0) continue; // "Copy of Working Now" reads as Working Now
    const tab = TABS[ti], hi = rows.findIndex((r) => r.some((v) => /^address$/i.test(String(v ?? "").trim()))); if (hi < 0) continue;
    const H = rows[hi].map((v, i) => { const h = String(v ?? "").trim().toLowerCase(); return i === 0 && (/^column \d+$/.test(h) || (h === "status" && tab.kind !== "work" && tab.kind !== "check")) ? "tag" : COL[h] ?? ""; });
    let area = "", list = tab.list ?? "", rush = false, n = 0;
    for (const r of rows.slice(hi + 1)) {
      const f: Record<string, string> = {}; H.forEach((k, i) => { if (k && r[i] != null && String(r[i]).trim() !== "") f[k] = str(r[i], 400); });
      if (!f.address) {
        const tickets = Object.values(f).map(String).filter((v) => /^\d{9,12}$/.test(v.replace(/\s+/g, "")));
        const prev = raws[raws.length - 1];
        if (tab.kind === "work" && tickets.length && prev && prev.tab === name && tickets.length === Object.keys(f).length) {
          const i = prev.note.findIndex((x) => x.startsWith("Also locate # "));
          if (i < 0) prev.note.push(`Also locate # ${tickets.join(", ")}`); else prev.note[i] += ", " + tickets.join(", ");
        }
        continue;
      }
      const others = Object.keys(f).filter((k) => k !== "address").length;
      // a heading row on the to-do list: an area (D01- Tapia & Fransisco), Projects, Expedite, Grade 1's, or any other line of words alone
      // ("Check Status - Nowhere in Sheet")
      if (tab.kind === "work" && ((!others && (/^(D\d\d|projects?\b|expedite|grade ?1|netza locates|\d{4}$)/i.test(f.address) || !/\d/.test(f.address))) || /^\d{4}$/.test(f.address))) {
        const a = f.address.match(/^D(\d\d)/i); area = a ? "D" + a[1] : ""; list = /^projects?/i.test(f.address) ? "Project" : /^grade ?1/i.test(f.address) ? "Grade 1" : /bore/i.test(f.address) ? "Bore" : "";
        rush = /^expedite/i.test(f.address); continue;
      }
      if (/^address$/i.test(f.address)) continue; // a heading row repeated
      raws.push(toRaw(name, ti, tab.kind, f, { area, list, rush })); n++;
    }
    perTab.push({ tab: name, rows: n });
  }
  return { raws, perTab, fccInfo };
}
/** The traffic control tracker: job #, street, closure, on and off dates, field contact, notes. */
function readTcp(rows: unknown[][], raws: Raw[], tab: string) {
  const hi = rows.findIndex((r) => r.some((v) => /^job #$/i.test(String(v ?? "").trim()))); if (hi < 0) return 0;
  const H = rows[hi].map((v) => String(v ?? "").trim().toLowerCase()), at = (r: unknown[], re: RegExp) => str(r[H.findIndex((h) => re.test(h))], 300);
  let n = 0;
  for (const r of rows.slice(hi + 1)) {
    const job = at(r, /^job #$/), loc = at(r, /^location/);
    if (!loc || /^dont delete$/i.test(job) || /formula/i.test(loc)) continue;
    const ref = centralToday(), area = (job.match(/-(D\d\d)-/i) || [])[1]?.toUpperCase() ?? "";
    const f: Record<string, string> = { address: loc, job_no: job, tcp_closure: at(r, /^closure/), tcp_on: toIso(at(r, /^actual setup/) || at(r, /^scheduled setup/), ref), tcp_off: toIso(at(r, /^actual removal/), ref), contact: at(r, /^field contact/) };
    const note = at(r, /^notes/);
    const raw = toRaw(tab, TABS.length, "tcp", f, { area, list: "", rush: false }); raw.weak = true; if (note) raw.note.push(note); raw.f.tcp_drawn = "Yes"; raws.push(raw); n++;
  }
  return n;
}
function toRaw(tab: string, pri: number, kind: string, f: Record<string, string>, ctx: { area: string; list: string; rush: boolean }): Raw {
  const note: string[] = [], o: Record<string, string | number> = {};
  let address = f.address, cancelled = false;
  const req = toIso(f.req_date);
  if ([f.issued_date, f.tag, f.status, f.permit_no].some((v) => /\bcancel/i.test(String(v ?? "")))) cancelled = true; // "Cancelled" typed in a date or status cell
  // the expiry typed into the address or the permit #, and notes in brackets: "214 W Avenue F - Midlothian (Cancelled)"
  let exp = ""; for (const k of ["address", "permit_no"]) { const m = String(f[k] ?? "").match(EXPIRY); if (m) { exp = toIso(m[1], req); f[k] = String(f[k]).replace(m[0], " ").replace(/\s+/g, " ").trim(); } }
  address = f.address;
  for (const m of address.matchAll(/\(([^)]*)\)/g)) { if (/cancel/i.test(m[1])) cancelled = true; else note.push(m[1]); }
  address = address.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  const sp = splitAddr(address); o.address = sp.street; o.city = sp.city;
  for (const [k, l] of [["issued_date", "Date issued"], ["req_date", "Date"], ["locate_date", "Last submitted"], ["cut_sheet_date", "Cut sheet date"]] as const) if (f[k] && !toIso(f[k]) && /[a-z]/i.test(String(f[k]))) note.push(`${l}: ${f[k]}`);
  o.req_date = req; o.expires = exp; o.issued_date = toIso(f.issued_date); o.locate_date = toIso(f.locate_date); o.cut_sheet_date = toIso(f.cut_sheet_date);
  let permit = str(f.permit_no, 80); if (permit && !/\d\d/.test(permit)) { note.push(permit); if (/other contractor/i.test(permit)) cancelled = true; permit = ""; }
  const days = permit.match(/^(\d{1,3})\s*d(ays?)?$/i); if (days) { note.push(`${days[1]}-day permit`); permit = ""; } // "30d", "180d": the length of the permit
  if (/^\d{2}-[A-Z]{1,4}\d*-\d{3,}$/i.test(permit)) { if (!f.job_no) f.job_no = permit.toUpperCase(); permit = ""; } // a job number typed in the permit # column
  o.permit_no = permit; o.locate_no = str(f.locate_no, 40).replace(/\s+/g, "");
  if (f.submitted) o.submitted = yes(f.submitted) ? 1 : 0; if (f.issued) o.issued = yes(f.issued) ? 1 : 0;
  if (permit) o.submitted = 1;
  for (const k of ["tcp_drawn", "tcp_used"]) if (f[k]) o[k] = /call/i.test(f[k]) ? "Called Off" : yes(f[k]) ? "Yes" : /^n/i.test(f[k]) ? "No" : "";
  if (f.cut) o.cut = /yes/i.test(f.cut) ? "Yes" : /no/i.test(f.cut) ? "No" : "";
  if (f.cut_sheet) o.cut_sheet = /sent|yes/i.test(f.cut_sheet) ? 1 : 0;
  if (f.kindRaw) { if (/sent to boardwalk/i.test(f.kindRaw)) o.sent_to = "Boardwalk"; else if (/sent to driver/i.test(f.kindRaw)) o.sent_to = "Driver"; else if (/^[0-9 ]+$/.test(f.kindRaw)) note.push(f.kindRaw); else if (/^no cut$/i.test(f.kindRaw)) o.cut = "No"; else o.kind = f.kindRaw.replace(/\b[a-z]/g, (x) => x.toUpperCase()); }
  // FCC: a person's name; anything else ("Complete", a sentence) is a note. A bare locate ticket number there is the locate #.
  if (f.fcc && /^\d{9,12}$/.test(f.fcc.replace(/\s+/g, "")) && !o.locate_no) { o.locate_no = f.fcc.replace(/\s+/g, ""); f.fcc = ""; }
  if (f.fcc) {
    const extra = f.fcc.split(/\s+/).filter((t) => /\d/.test(t)), nm = f.fcc.split(/\s+/).filter((t) => !/\d/.test(t)).join(" ").replace(/\s+cs$/i, "").trim();
    if (extra.length) note.push(extra.join(" "));
    const nn = nm.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim(), toks = nameToks(nn);
    const oneName = toks.length === 1 && /^[A-Z][a-z]{2,}$/.test(nn) && !NOT_NAME.has(toks[0]); // "Omar"
    if (!oneName && (/[^A-Za-z'.,/ -]/.test(nn) || toks.some((t) => NOT_NAME.has(t)) || toks.length > 4 || toks.length < 2)) { if (nm) note.push(nm); } else o.fcc = nn;
  }
  if (f.contact && /^D\d\d$/i.test(f.contact)) { if (!ctx.area) ctx = { ...ctx, area: f.contact.toUpperCase() }; f.contact = ""; } // "D04" in the contact column is the area
  for (const k of ["contact", "assignee"]) if (f[k] && /^(none|unknown|n\/?a|tbd|-)$/i.test(f[k])) f[k] = "";
  for (const k of ["city_locates", "contact", "assignee", "action", "job_no", "tcp_closure", "tcp_on", "tcp_off"]) if (f[k]) o[k] = f[k];
  if (f.entered_by) o.entered_by = f.entered_by;
  if (f.tag) o.tag = f.tag;
  if (f.status) o.status_note = f.status;
  if (kind === "check" && f.permit_no && !permit) note.push(f.permit_no);
  if (ctx.area) o.area = ctx.area; if (ctx.list) o.list = ctx.list; if (ctx.rush) o.rush = 1;
  // "Expedite", "asap", "PRIORITY" or "rush" typed in the permit #, status or action columns: an expedite job
  if ([f.permit_no, f.tag, f.status, f.action].some((v) => RUSH.test(String(v ?? "")))) o.rush = 1;
  const missing = kind === "missing";
  if (missing) note.push("Completed per Reji (was on the Missing tab)");
  if (kind === "check" && f.status) note.push(`Status check: ${f.status}`);
  return { tab, pri: TABS.findIndex((t) => t.re.test(tab)) < 0 ? 99 : TABS.findIndex((t) => t.re.test(tab)), kind, f: o, key: addrKey(sp.street), date: req, permit: permitKey(permit), weak: kind === "check", done: kind === "done" || missing, work: kind === "work", cancelled, note };
}

/** One spelling per FCC: the FCC Info list's, or the most used one ("Zack Halluin", "Zachary Halluin" → "Zach Halluin"; "Python White" → "Peyton White"). */
function fccNames(raws: Raw[], info: { name: string }[]) {
  const groups: { first: string; last: string; names: Map<string, number> }[] = [];
  const add = (n: string, canon: boolean, sure = false) => {
    n = n.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim(); const t = nameToks(n); if (t.length < 2) return; const first = t[0], last = t[t.length - 1];
    // the same last name (a letter or two off for long names) and the same first name, a short form of it (Zach / Zachary), or a near spelling (Python / Peyton)
    const near = (a: string, b: string, n: number) => a === b || lev(a, b) <= (Math.min(a.length, b.length) >= n ? 2 : 1);
    let g = groups.find((x) => near(x.last, last, 6) && (x.first === first || (Math.min(x.first.length, first.length) >= 3 && (x.first.startsWith(first) || first.startsWith(x.first))) || (Math.min(x.first.length, first.length) >= 4 && near(x.first, first, 5))));
    if (!g) groups.push(g = { first, last, names: new Map() });
    // a name on the FCC Info list with an email is the person's real spelling (peyton.white@...); otherwise the most used spelling wins
    g.names.set(n.trim(), (g.names.get(n.trim()) ?? 0) + (canon ? 0.5 : 1) + (sure ? 1e6 : 0));
  };
  info.forEach((x) => add(x.name, true, /@/.test((x as { email?: string }).email ?? "")));
  raws.forEach((r) => r.f.fcc && add(String(r.f.fcc), false));
  const map = new Map<string, string>();
  const title = (s: string) => s.replace(/\b[a-z]/g, (x) => x.toUpperCase());
  for (const g of groups) { const best = title([...g.names].sort((a, b) => b[1] - a[1])[0][0]); for (const n of g.names.keys()) map.set(n, best); }
  const clean = (n: string) => n.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  for (const r of raws) if (r.f.fcc) { const c = clean(String(r.f.fcc)); if (map.has(c) && c !== r.f.fcc) map.set(String(r.f.fcc), map.get(c)!); }
  for (const x of info) { const c = clean(x.name); if (map.has(c)) map.set(x.name.trim(), map.get(c)!); }
  return map;
}

const DAY = 864e5;
/** Group the rows into jobs: same street address, and the same permit # (or no permit # and dates within 45 days). */
function cluster(raws: Raw[], existing: Row[]) {
  type C = { key: string; rows: Raw[]; permits: Set<string>; dates: number[]; db?: Row };
  const byKey = new Map<string, C[]>();
  const put = (c: C) => (byKey.get(c.key) ?? byKey.set(c.key, []).get(c.key)!).push(c);
  for (const r of existing) put({ key: r.key, rows: [], permits: new Set(r.permit_no ? [permitKey(String(r.permit_no))] : []), dates: r.req_date ? [+new Date(String(r.req_date))] : [], db: r });
  const order = [...raws].sort((a, b) => +a.weak - +b.weak || (a.date || "9999").localeCompare(b.date || "9999"));
  for (const r of order) {
    if (!r.key || !/[a-z0-9]/.test(r.key)) continue;
    const list = byKey.get(r.key) ?? [], t = r.date ? +new Date(r.date) : NaN;
    let c = r.permit ? list.find((x) => x.permits.has(r.permit)) : undefined;
    if (!c && r.weak) c = list[list.length - 1];
    if (!c) {
      const fit = list.filter((x) => !(r.permit && x.permits.size)).map((x) => ({ x, gap: isNaN(t) || !x.dates.length ? 0 : Math.min(...x.dates.map((d) => Math.abs(d - t))) })).filter((y) => y.gap <= 45 * DAY).sort((a, b) => a.gap - b.gap);
      c = fit[0]?.x;
    }
    if (!c) { c = { key: r.key, rows: [], permits: new Set(), dates: [] }; put(c); }
    c.rows.push(r); if (r.permit) c.permits.add(r.permit); if (!isNaN(t)) c.dates.push(t);
  }
  return [...byKey.values()].flat().filter((c) => c.rows.length);
}

/** One permit from a job's rows: each field from the first tab that has it (to-do list, finished list, then the logs); the newest locate ticket. */
function merge(rows: Raw[], fcc: Map<string, string>, seenArea: string, cityArea: Map<string, string>) {
  const rs = [...rows].sort((a, b) => a.pri - b.pri || (b.date || "").localeCompare(a.date || ""));
  const o: Rec = {}; const first = (k: string) => { for (const r of rs) { const v = r.f[k]; if (v !== undefined && v !== "" && v !== 0) return v; } return ""; };
  for (const k of [...TEXT, ...DATES, "tcp_drawn", "tcp_used", "cut", "sent_to"]) o[k] = first(k);
  for (const k of FLAGS) o[k] = rs.some((r) => r.f[k] === 1) ? 1 : 0;
  const loc = [...rs].filter((r) => r.f.locate_no).sort((a, b) => String(b.f.locate_date || "").localeCompare(String(a.f.locate_date || "")))[0];
  if (loc) { o.locate_no = loc.f.locate_no; o.locate_date = loc.f.locate_date || ""; }
  o.req_date = rs.map((r) => r.date).filter(Boolean).sort()[0] ?? ""; // when it first came in
  o.expires = rs.map((r) => String(r.f.expires || "")).filter(Boolean).sort().pop() ?? ""; // the latest expiry (a renewed permit)
  if (o.fcc) o.fcc = fcc.get(String(o.fcc)) ?? o.fcc;
  if (!o.area && seenArea) o.area = seenArea;
  if (!o.area && o.city) { const a = cityArea.get(String(o.city).toLowerCase()); if (a) { o.area = a; o.area_guess = 1; } }
  o.notes = [...new Set(rs.flatMap((r) => r.note))].join("; ").slice(0, 2000);
  o.status = rs.some((r) => r.work) ? "open" : rs.some((r) => r.done) ? "done" : rs.some((r) => r.cancelled) ? "cancelled" : "open";
  const entered = rs.map((r) => r.f.entered_by).find(Boolean);
  // a finished job's done date: the last date on it
  const last = [o.cut_sheet_date, o.tcp_off, o.locate_date, o.issued_date, o.req_date].map(String).filter(Boolean).sort().pop() || null;
  return { o, sources: [...new Set(rs.map((r) => r.tab))].join(", "), entered: entered ? String(entered) : null, last };
}

permitsRouter.post("/import", express.raw({ type: () => true, limit: "30mb" }), handle((req) => {
  const w = who(req, true); if (!unlimited(w)) throw new HttpError(403, "Loading the workbook needs a login that sees every company");
  let wb: XLSX.WorkBook; try { wb = XLSX.read(req.body as Buffer, { type: "buffer", cellDates: true }); } catch { throw new HttpError(400, "That file could not be read as Excel"); }
  const { raws, perTab, fccInfo } = readWorkbook(wb);
  if (!raws.length) throw new HttpError(400, "No tabs with an Address column in that file");
  const fcc = fccNames(raws, fccInfo), seen = lineupSeen(), cityArea = lineupCityAreas(), existing = all(), jobs = cluster(raws, existing);
  const today = centralToday(), old = new Date(Date.now() - 90 * DAY).toISOString().slice(0, 10);
  const plans = jobs.map((c) => ({ c, m: merge(c.rows, fcc, seen.get(c.key)?.area.toUpperCase() ?? "", cityArea) }));
  const fresh = plans.filter((p) => !p.c.db), again = plans.filter((p) => p.c.db);
  const count = (f: (p: (typeof plans)[number]) => boolean) => plans.filter(f).length;
  const summary = {
    tabs: perTab, rows: raws.length, jobs: plans.length, added: fresh.length, updated: again.length, merged: plans.reduce((t, p) => t + p.c.rows.length, 0) - fresh.length, // rows that were the same job as another row
    open: count((p) => p.m.o.status === "open"), done: count((p) => p.m.o.status === "done"), cancelled: count((p) => p.m.o.status === "cancelled"),
    noArea: count((p) => !p.m.o.area && p.m.o.status === "open"), oldOpen: count((p) => p.m.o.status === "open" && !!p.m.o.req_date && String(p.m.o.req_date) < old),
    areaFromLineup: count((p) => !p.c.rows.some((r) => r.f.area) && !!p.m.o.area && !p.m.o.area_guess), areaFromCity: count((p) => !!p.m.o.area_guess && p.m.o.status === "open"),
    cityAreas: [...cityArea].map(([c, a]) => `${c.replace(/\b[a-z]/g, (x) => x.toUpperCase())} → ${a}`).sort(),
    fccSpellings: [...fcc].filter(([a, b]) => a !== b).map(([a, b]) => `${a} → ${b}`).sort(), fccContacts: fccInfo.length, today,
  };
  if (req.query.dry === "1") return { dry: true, ...summary, ...(req.query.rows === "1" ? { preview: plans.map((p) => ({ ...p.m.o, rows: p.c.rows.length, existing: p.c.db ? p.c.db.id : null })) } : {}) };
  const cols = ALL.map((k) => k);
  const ins = db.prepare(`INSERT INTO permits (key, subsidiary_id, ${cols.join(", ")}, area_guess, done_at, sources, entered_by, updated_by) VALUES (?, cur_co(), ${cols.map(() => "?").join(", ")}, ?, ?, ?, ?, ?)`);
  db.exec("BEGIN");
  try {
    for (const { c, m } of fresh) ins.run(c.key, ...cols.map((k) => m.o[k] ?? (FLAGS.includes(k as any) ? 0 : "")), m.o.area_guess ? 1 : 0, m.o.status === "done" ? m.last || today : null, m.sources, m.entered, w.name);
    // a job already here: only fill in what is blank, and mark it done if the workbook has it finished
    for (const { c, m } of again) {
      const r = c.db!, ch: Rec = {};
      for (const k of cols) { if (k === "status") continue; const v = m.o[k]; if (v !== undefined && v !== "" && v !== 0 && (r[k] === "" || r[k] === 0 || r[k] == null)) ch[k] = v; }
      if (r.status === "open" && m.o.status === "done") { ch.status = "done"; ch.done_at = today; }
      if (ch.area && m.o.area_guess) ch.area_guess = 1;
      const src = [...new Set([...String(r.sources || "").split(", ").filter(Boolean), ...m.sources.split(", ")])].join(", ");
      const before = Object.keys(ch).length ? permitBefore(r.id) : undefined;
      if (Object.keys(ch).length || src !== r.sources) db.prepare(`UPDATE permits SET ${[...Object.keys(ch).map((k) => `${k} = ?`), "sources = ?"].join(", ")} WHERE id = ?`).run(...Object.values(ch), src, r.id);
      if (before) permitAlert(r.id, before, w.name, w.id);
    }
    const fi = db.prepare("INSERT INTO fcc_contacts (name, phone, email, office) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET phone = COALESCE(NULLIF(excluded.phone, ''), phone), email = COALESCE(NULLIF(excluded.email, ''), email), office = COALESCE(NULLIF(excluded.office, ''), office)");
    for (const f of fccInfo) fi.run(fcc.get(f.name.trim()) ?? f.name, f.phone, f.email, f.office);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, ...summary };
}));

/* Compare the permit workbook with the dashboard (the owner, 2026-11-16: "a button for everyone with access to the permits page to upload
   the permit workbook and compare"): read only, nothing is saved. Any login with the Permits page, held to the areas it sees: the jobs where the
   workbook and the dashboard disagree (field by field), the workbook's jobs not on the dashboard, and the dashboard's open jobs not in the
   workbook. The jobs are matched exactly as Load matches them (cluster: same street address and permit #). */
const CMP: [string, string][] = [["status", "Status"], ["permit_no", "Permit #"], ["submitted", "Submitted"], ["issued", "Issued"], ["issued_date", "Issued on"], ["expires", "Expires"],
  ["no_permit", "Locates only"], ["locate_no", "Locate #"], ["locate_date", "Locate date"], ["cut_sheet", "Cut sheet"], ["cut_sheet_date", "Cut sheet date"], ["job_no", "Job #"], ["fcc", "FCC"], ["area", "Area"], ["kind", "Kind"]];
permitsRouter.post("/compare", express.raw({ type: () => true, limit: "30mb" }), handle((req) => {
  who(req); // (every area of the company, the owner 2026-11-18)
  let wb: XLSX.WorkBook; try { wb = XLSX.read(req.body as Buffer, { type: "buffer", cellDates: true }); } catch { throw new HttpError(400, "That file could not be read as Excel"); }
  const { raws, fccInfo } = readWorkbook(wb);
  if (!raws.length) throw new HttpError(400, "No tabs with an Address column in that file: is it the permit workbook?");
  const fcc = fccNames(raws, fccInfo), seen = lineupSeen(), cityArea = lineupCityAreas(), existing = all(), jobs = cluster(raws, existing);
  const mine = (_area: unknown) => true; // (was: only their areas)
  const show = (k: string, v: unknown) => (FLAGS.includes(k as any) ? (Number(v) ? "Yes" : "No") : k === "status" ? ({ open: "Open", done: "Done", cancelled: "Cancelled" } as Record<string, string>)[String(v)] ?? String(v ?? "") : String(v ?? ""));
  const same = (k: string, a: unknown, b: unknown) => k === "permit_no" ? permitKey(String(a || "")) === permitKey(String(b || "")) : String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
  const job = (o: Record<string, any>) => ({ address: o.address, city: o.city, area: o.area, permit_no: o.permit_no, job_no: o.job_no, status: show("status", o.status) });
  const differ: Record<string, unknown>[] = [], newer: Record<string, unknown>[] = [], matched = new Set<number>();
  for (const c of jobs) {
    const m = merge(c.rows, fcc, seen.get(c.key)?.area.toUpperCase() ?? "", cityArea).o as Record<string, any>;
    if (c.db) {
      matched.add(c.db.id); if (!mine(c.db.area)) continue;
      const d = c.db as Record<string, any>, diffs = CMP.filter(([k]) => { const v = m[k]; const has = FLAGS.includes(k as any) ? true : v !== undefined && v !== ""; return has && !same(k, d[k], v); })
        .filter(([k]) => !(FLAGS.includes(k as any) && !Number(m[k]))) // (a box the workbook doesn't tick isn't a difference: the workbook just doesn't say)
        .map(([k, l]) => [l, show(k, d[k]), show(k, m[k])]);
      if (diffs.length) differ.push({ id: d.id, ...job(d), tabs: [...new Set(c.rows.map((r) => r.tab))].join(", "), diffs });
    } else if (mine(m.area)) newer.push({ ...job(m), tabs: [...new Set(c.rows.map((r) => r.tab))].join(", "), req_date: m.req_date });
  }
  const missing = existing.filter((r) => r.status === "open" && !matched.has(r.id) && mine(r.area)).map((r) => ({ id: r.id, ...job(r as Record<string, any>), req_date: r.req_date }));
  return { rows: raws.length, jobs: jobs.length, mineOnly: false, areas: [], differ, newer, missing };
}));

/** The search bar: permits by address, city, permit #, locate #, job # or FCC, fuzzy (only the areas this login sees). */
permitsRouter.get("/search", handle((req) => {
  who(req); const q = String(req.query.q ?? "").trim(); if (q.length < 2) return [];
  return (db.prepare("SELECT id, area, address, city, permit_no, locate_no, job_no, fcc, status, submitted, issued, no_permit, rush FROM permits WHERE in_co(subsidiary_id)").all() as unknown as Record<string, any>[])
    .map((r) => ({ r, s: Math.max(fuzzy(q, r.address, r.city), fuzzy(q, r.permit_no), fuzzy(q, r.locate_no), fuzzy(q, r.job_no), fuzzy(q, r.fcc) * 0.8) + (r.status === "open" ? 2 : 0) }))
    .filter((x) => x.s >= 45).sort((a, b) => b.s - a.s).slice(0, 8).map((x) => ({ ...x.r, score: x.s }));
}));

/** The Permits home screen: counts by stage, and the jobs that need something done (expedite, new requests, old locate tickets,
 *  permits about to expire, the ones assigned to you), in the areas this login sees. */
export function permitSummary(w: Who, own = false) {
  const E = areasOf(w), A = own ? E : null, today = centralToday(); // own: just their areas (Needs your attention); the Permits home: every area (2026-11-18); new requests: the ones they can mark seen (E)
  const add = (iso: string, n: number) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const open = (db.prepare("SELECT id, area, list, kind, address, city, fcc, permit_no, submitted, issued, no_permit, locate_no, locate_date, expires, rush, reviewed, assignee, contact, action, req_date, req_by, req_at, need_by FROM permits WHERE in_co(subsidiary_id) AND status = 'open'").all() as unknown as Record<string, any>[])
    .filter((p) => !A || A.has(String(p.area).toUpperCase()));
  const stage = (p: Record<string, any>) => RULES.permitStage({ ...p, status: "open" }); // the rulebook (web/rules.js); every permit here is open
  const stages: Record<string, number> = { need: 0, city: 0, locates: 0, ready: 0 }; for (const p of open) stages[stage(p)]++;
  const me = w.name.toLowerCase(), first = me.split(" ")[0];
  const pick = (f: (p: Record<string, any>) => boolean, sort: (a: Record<string, any>, b: Record<string, any>) => number, n = 12) => { const l = open.filter(f).sort(sort); return { count: l.length, list: l.slice(0, n) }; };
  const done7 = (db.prepare("SELECT COUNT(*) AS n FROM permits WHERE in_co(subsidiary_id) AND status = 'done' AND done_at >= ?").get(add(today, -7)) as { n: number }).n;
  return {
    open: open.length, stages, done7, today,
    rush: pick((p) => !!p.rush, (a, b) => String(a.req_date).localeCompare(String(b.req_date)), 6),
    newReq: can(w, "permits", "edit") ? pick((p) => !p.reviewed && (!E || E.has(String(p.area).toUpperCase())), (a, b) => String(a.req_at || "").localeCompare(String(b.req_at || ""))) : { count: 0, list: [] },
    staleLocates: pick((p) => stage(p) === "ready" && RULES.permitLocateOld({ ...p, status: "open" }, today), (a, b) => String(a.locate_date).localeCompare(String(b.locate_date)), 8),
    expiring: pick((p) => RULES.permitExpiring({ ...p, status: "open" }, today), (a, b) => String(a.expires).localeCompare(String(b.expires)), 8),
    expSoon: open.filter((p) => !!p.expires && p.expires >= today && RULES.permitExpiring({ ...p, status: "open" }, today)).length, // not yet expired (Home's "Needs your attention")
    waitingLong: pick((p) => stage(p) === "city" && !!p.req_date && p.req_date < add(today, -21), (a, b) => String(a.req_date).localeCompare(String(b.req_date)), 8),
    mine: pick((p) => { const a = String(p.assignee || "").toLowerCase(); return !!a && (a === me || a === first); }, (a, b) => Number(b.rush) - Number(a.rush) || String(a.req_date).localeCompare(String(b.req_date)), 20),
  };
}
permitsRouter.get("/summary", handle((req) => permitSummary(who(req))));

/** A person's permits, for their Employee page: the jobs assigned to them, the ones they're the superintendent on, and the ones they
 *  asked for. Assigned to / Superintendent are typed names ("Jared", "Tapia", "Ramon Carmona"), so their full name, first name or
 *  last name counts. Only the areas this login sees. */
permitsRouter.get("/person/:id", handle((req) => {
  who(req); const uid = Number(req.params.id);
  const u = db.prepare("SELECT name FROM users WHERE id = ?").get(uid) as { name: string } | undefined; if (!u) throw new HttpError(404, "Not found");
  const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim();
  const full = norm(u.name), toks = full.split(" ").filter((t) => t.length > 2), first = toks[0] ?? "", last = toks[toks.length - 1] ?? "";
  /* A full name always counts. A first or last name alone ("Jared", "Tapia") counts only when it's clear who it means: for Assigned to,
     the only person with Permits access who has that name; for Superintendent, the only superintendent who has it. */
  const people = db.prepare("SELECT u.id, u.name, u.role, u.access, EXISTS(SELECT 1 FROM scopes s WHERE s.user_id = u.id) AS sc FROM users u WHERE u.active = 1 AND u.merged_into IS NULL").all() as unknown as { id: number; name: string; role: string; access: string | null; sc: number }[];
  const pages = (x: { id: number; access: string | null }) => (savedAccess(x)?.pages ?? {}) as Record<string, string>;
  const office = people.filter((x) => x.role === "admin" || !!pages(x).permits), supers = people.filter((x) => x.sc || !!pages(x).lineup || !!pages(x).requests);
  const shortOk = (group: typeof people, short: string) => { if (!short || !group.some((x) => x.id === uid)) return false; const same = group.filter((x) => { const t = norm(x.name).split(" ").filter((y) => y.length > 2); return t[0] === short || t[t.length - 1] === short; }); return same.length === 1; };
  const hit = (v: unknown, group: typeof people) => { const x = norm(v); if (!x || x === "none") return false;
    if (x === full || (x.split(" ").length > 1 && x.split(" ")[0] === first && toks.includes(x.split(" ").pop()!))) return true;
    return (x === first || x === last) && shortOk(group, x); };
  const since = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  const rows = (db.prepare("SELECT id, area, kind, list, address, city, permit_no, submitted, issued, no_permit, locate_no, locate_date, expires, rush, status, assignee, contact, action, req_date, req_by_id, done_at FROM permits WHERE in_co(subsidiary_id) AND (status = 'open' OR done_at >= ?)").all(since) as unknown as Record<string, any>[]);
  const take = (f: (p: Record<string, any>) => boolean) => { const l = rows.filter(f).sort((a, b) => (a.status === "open" ? 0 : 1) - (b.status === "open" ? 0 : 1) || Number(b.rush) - Number(a.rush) || String(a.req_date).localeCompare(String(b.req_date))); return { count: l.filter((p) => p.status === "open").length, list: l.slice(0, 40) }; };
  return { first, assigned: take((p) => hit(p.assignee, office)), superintendent: take((p) => hit(p.contact, supers)), requested: take((p) => p.req_by_id === uid) };
}));

/** Download reports (reportExport.ts, the owner 2026-11-16: "add the JSAs and permits"): this permit as a PDF (recordPdf.ts) and its files */
export function permitReport(id: number, by: string) {
  const p = db.prepare("SELECT * FROM permits WHERE id = ?").get(id) as Record<string, any> | undefined; if (!p) return null;
  const files = permitDocsOf(id), yn = (v: unknown) => (v ? "Yes" : ""), step = RULES.permitStage(p);
  const word = Object.fromEntries(RULES.PERMIT_STAGES)[step] || step;
  const doc = recordPdf({
    title: "Permit", footer: `Permit #${p.id}`, by, files,
    sub: [`${p.address || ""}${p.city ? ", " + p.city : ""}`, [p.kind, p.list, p.area && `area ${p.area}`].filter(Boolean).join(" · "), `Where it stands: ${word}${p.rush ? " · EXPEDITE" : ""}`],
    sections: [
      { g: "The job", rows: [["Atmos job #", p.job_no], ["Leak #", p.leak_no], ["FCC (Atmos coordinator)", p.fcc], ["Superintendent", p.contact], ["Came in", mdy(p.req_date)], ["Needed by", mdy(p.need_by)],
        ["Asked for by", p.req_by ? `${p.req_by}${p.req_at ? " on " + mdy(p.req_at) : ""}` : ""], ["Assigned to", p.assignee]] },
      { g: "City permit", rows: [["Locates only (no city permit)", yn(p.no_permit)], ["Submitted to the city", yn(p.submitted)], ["Issued", yn(p.issued)], ["Permit #", p.permit_no], ["Issued on", mdy(p.issued_date)], ["Expires", mdy(p.expires)]] },
      { g: "Locates", rows: [["Locate ticket #", p.locate_no], ["Called in", mdy(p.locate_date)], ["City locates", p.city_locates]] },
      { g: "Traffic control", rows: [["TCP drawn", p.tcp_drawn], ["TCP used", p.tcp_used], ["Closure", p.tcp_closure], ["On", mdy(p.tcp_on)], ["Off", mdy(p.tcp_off)]] },
      { g: "Pavement cut", rows: [["Cut", p.cut], ["Cut sheet", yn(p.cut_sheet)], ["Cut sheet date", mdy(p.cut_sheet_date)], ["Sent to", p.sent_to]] },
      { g: "Notes", rows: [["Next step", p.action], ["Status note", p.status_note], ["Tag", p.tag], ["Notes", p.notes], ["Came from", p.sources]] },
      { g: "Record", rows: [["Status", p.status], ["Done", p.done_at ? mdy(p.done_at) : ""], ["Entered by", p.entered_by], ["Added", mdy(p.created_at)], ["Last changed", `${p.updated_by || ""}${p.updated_at ? " · " + mdy(p.updated_at) : ""}`]] },
    ],
  });
  return { doc, pdfName: `Permit ${p.address || ""} ${p.city || ""}`.trim() + ".pdf", files }; // (the name is made safe in reportExport.ts)
}
