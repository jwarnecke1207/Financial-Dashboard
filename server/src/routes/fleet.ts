import express, { Router, Request } from "express";
import * as XLSX from "xlsx";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { db, dataDir } from "../db";
import { whoIs, can, unlimited, deniedMessage, Who, seesMoney } from "../access";
import { fuzzy } from "../fuzzy";
import { isHoursList, importHours, hoursData, setInterval_, assetHours, addService, removeService, HoursError, isIdleReport, importIdle, idleData, setFuelPrice, isFuelReport, importFuel, fuelData, isMilesReport, importMiles, assetMiles, removePeriod, isPmReport, importPm, isWoReport, importWo, assetWos, setOfficeStatus, statusLog, EMP_NO_SQL, setOfficeYard, setOfficeAssign, fleetPeople } from "../fleetHours";
import { HttpError, centralToday } from "../shared";

/*
  Fleet assets (the Fleet company's page), loaded from Tenna exports until Tenna's API is connected. Two reports are read:
  - Asset Assignee History Detail: every asset (category, status, Tenna's subsidiary/division/department) and everyone who has had it,
    with start and end. The open assignment (no end) is who has it now.
  - Active & Expired Registrations Detail: each asset's registration, inspection, cab card and permit expiration, plate, site and
    driver type (CDL / non-CDL).
  An asset is matched by its asset number (the part of Tenna's "Asset Reference" before " - "); people by employee number. Loading adds
  and updates; assets that drop out of a report are kept.
*/
export const fleetRouter = Router();

const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError || e instanceof HoursError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const who = (req: Request, edit = false): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "fleet", edit ? "edit" : "view")) throw new HttpError(403, deniedMessage("fleet", edit ? "edit" : "view"));
  return w;
};

const str = (v: unknown, n = 200) => (v == null ? "" : String(v)).replace(/\s+/g, " ").trim().slice(0, n);
/** Tenna's "1-0005 - 2024 Chevy Silverado Miguel Camargo" → asset number "1-0005" */
const refOf = (name: string) => { const i = name.indexOf(" - "); return (i > 0 ? name.slice(0, i) : name).trim(); };
/** "04/10/2025 11:18 AM" (or an Excel date) → "2025-04-10 11:18"; "" when blank */
function when(v: unknown): string {
  const two = (n: number) => String(n).padStart(2, "0");
  if (v instanceof Date && !isNaN(+v)) return `${v.getFullYear()}-${two(v.getMonth() + 1)}-${two(v.getDate())} ${two(v.getHours())}:${two(v.getMinutes())}`;
  const m = str(v).match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4}),?(?:\s+(\d{1,2}):(\d{2})(?::\d{2})?\s*([AP]M)?)?$/i); if (!m) return "";
  let h = +(m[4] ?? 0); if (m[6]) { h %= 12; if (/p/i.test(m[6])) h += 12; }
  return `${m[3].length === 2 ? "20" + m[3] : m[3]}-${two(+m[1])}-${two(+m[2])} ${two(h)}:${m[5] ?? "00"}`;
}
/** the misspellings in Tenna's document titles (Inpsection, Registraton...) put under one name */
function docTitle(v: unknown): string {
  const s = str(v, 60), k = s.toLowerCase().replace(/[^a-z ]/g, "");
  if (/^in[sp]/.test(k)) return "Inspection";
  if (/^reg/.test(k)) return "Registration";
  if (/^cab/.test(k)) return "Cab Card";
  return s.replace(/\bpemit\b/gi, "Permit").replace(/\bwaranty\b/gi, "Warranty").replace(/\b[a-z]/g, (x) => x.toUpperCase());
}

type Row = Record<string, unknown>;
function readReport(buf: unknown) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new HttpError(400, "No file received");
  let wb: XLSX.WorkBook; try { wb = XLSX.read(buf, { type: "buffer" }); } catch { throw new HttpError(400, "That file could not be read as Excel or CSV"); }
  const ws = wb.Sheets[wb.SheetNames[0]];
  const zw = (v: unknown) => (typeof v === "string" ? v.replace(/[\u200b-\u200d\ufeff]/g, "") : v); // Tenna's PM export ends every value with a zero-width space
  const rows = (XLSX.utils.sheet_to_json(ws, { defval: "", raw: false }) as Row[]).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [String(zw(k)).trim(), zw(v)])));
  const has = (h: string) => rows.length > 0 && h in rows[0];
  if (isHoursList(rows)) return { kind: "hours", rows }; // the Asset Hours List (fleetHours.ts)
  if (isIdleReport(rows)) return { kind: "idle", rows }; // the idling report (fleetHours.ts)
  if (isFuelReport(rows)) return { kind: "fuel", rows }; // the fuel consumption report (fleetHours.ts)
  if (isMilesReport(rows)) return { kind: "miles", rows }; // Mileage Readings by Asset (fleetHours.ts)
  if (isPmReport(rows)) return { kind: "pm", rows }; // Preventative Maintenance (fleetHours.ts)
  if (isWoReport(rows)) return { kind: "wo", rows }; // Work Orders (fleetHours.ts)
  if (!has("Asset Reference")) throw new HttpError(400, "That isn't a Tenna asset report: it needs an Asset Reference column");
  const kind = has("Assignment Start (CST)") ? "history" : has("Expiration Date (CST)") ? "registrations" : "";
  if (!kind) throw new HttpError(400, "Load Tenna's Asset Assignee History Detail, Active & Expired Registrations Detail, Asset Hours List, Mileage Readings, Preventative Maintenance, Work Orders, idling or fuel consumption report");
  return { kind, rows: rows.filter((r) => str(r["Asset Reference"])) };
}

const fileName = (req: Request) => { try { return decodeURIComponent(String(req.headers["x-file-name"] || "")).slice(0, 200); } catch { return ""; } };
type Asset = { id: number; ref: string; [k: string]: unknown };
const assetsByRef = () => new Map((db.prepare("SELECT * FROM fleet_assets").all() as Asset[]).map((a) => [a.ref, a]));
const knownEmp = () => new Set((db.prepare("SELECT external_id AS e FROM users WHERE external_id IS NOT NULL AND merged_into IS NULL").all() as { e: string }[]).map((r) => String(r.e)));

/** Load a Tenna report. ?dry=1 only says what would change. */
fleetRouter.post("/import", express.raw({ type: () => true, limit: "30mb" }), handle((req) => {
  const w = who(req, true); if (!unlimited(w)) throw new HttpError(403, "Loading Tenna reports needs a login that sees every company");
  return loadTennaReport(req.body, fileName(req), w.name, req.query.dry === "1", req.query.from, req.query.to);
}));
/** Which Tenna report a file is ("hours", "wo", "history"...), or null when it isn't one we read (a report emailed to the Document Inbox) */
export const tennaKind = (buf: unknown): string | null => { try { return readReport(buf).kind; } catch { return null; } };
/** Load a Tenna report: the Fleet page's Load, or one emailed to the Document Inbox (agent/reports.ts). dry: only say what would change. */
export function loadTennaReport(buf: unknown, file: string, by: string, dry: boolean, from?: unknown, to?: unknown): Record<string, unknown> {
  const { kind, rows } = readReport(buf);
  if (kind === "wo") { const r = importWo(rows, by, dry, file); return dry ? { dry: true, ...r } : r; }
  if (kind === "pm") { const r = importPm(rows, by, dry, file); return dry ? { dry: true, ...r } : r; }
  if (kind === "miles") { const r = importMiles(rows, by, dry, file); return dry ? { dry: true, ...r } : r; }
  if (kind === "fuel") { const r = importFuel(rows, by, dry, file, from, to); return dry ? { dry: true, ...r } : r; }
  if (kind === "idle") { const r = importIdle(rows, by, dry, file, from, to); return dry ? { dry: true, ...r } : r; }
  if (kind === "hours") { const r = importHours(rows, by, dry, file); return dry ? { dry: true, ...r } : r; }
  const now = new Date().toISOString().slice(0, 19).replace("T", " "), have = assetsByRef(), emps = knownEmp();
  const byRef = new Map<string, Row[]>(); for (const r of rows) { const k = refOf(str(r["Asset Reference"])); (byRef.get(k) ?? byRef.set(k, []).get(k)!).push(r); }
  const people = new Set(rows.map((r) => str(r["Employee ID"])).filter(Boolean)), unknown = [...people].filter((e) => !emps.has(e));
  const summary: Record<string, unknown> = { kind, rows: rows.length, assets: byRef.size, added: [...byRef.keys()].filter((k) => !have.has(k)).length, people: people.size, peopleNotFound: unknown.length, peopleNotFoundList: unknown.slice(0, 30) };
  const common = (r: Row) => ({ name: str(r["Asset Reference"]), designation: str(r["Asset Designation"], 40), org_sub: str(r["Asset Org Subsidiary"], 80), org_div: str(r["Asset Org Division"], 80), org_dept: str(r["Asset Org Department"], 80) });

  if (kind === "history") {
    const cur = new Map<string, Row | null>(); let open = 0;
    for (const [k, list] of byRef) {
      const o = list.filter((r) => !str(r["Assignment End (CST)"])).sort((a, b) => when(b["Assignment Start (CST)"]).localeCompare(when(a["Assignment Start (CST)"])));
      cur.set(k, o[0] ?? null); if (o[0]) open++;
    }
    const st = new Map<string, number>(); for (const list of byRef.values()) { const s = str(list[0]["Asset Status"]) || "(none)"; st.set(s, (st.get(s) ?? 0) + 1); }
    Object.assign(summary, { assignments: rows.length, assignedNow: open, statuses: [...st].sort((a, b) => b[1] - a[1]) });
    if (dry) return { dry: true, ...summary };
    db.exec("BEGIN");
    try {
      const up = db.prepare(`INSERT INTO fleet_assets (ref, name, designation, status, category, sub1, sub2, org_sub, org_div, org_dept, emp_no, emp_name, emp_title, assigned_at, seen_at, updated_at)
        VALUES (@ref, @name, @designation, @status, @category, @sub1, @sub2, @org_sub, @org_div, @org_dept, @emp_no, @emp_name, @emp_title, @assigned_at, @now, @now)
        ON CONFLICT(ref) DO UPDATE SET name = excluded.name, designation = excluded.designation, status = excluded.status, category = excluded.category, sub1 = excluded.sub1, sub2 = excluded.sub2,
          org_sub = excluded.org_sub, org_div = excluded.org_div, org_dept = excluded.org_dept, emp_no = excluded.emp_no, emp_name = excluded.emp_name, emp_title = excluded.emp_title,
          assigned_at = excluded.assigned_at, seen_at = excluded.seen_at, updated_at = excluded.updated_at`);
      const asg = db.prepare(`INSERT INTO fleet_assignments (asset_id, emp_no, emp_name, emp_title, emp_sub, emp_div, emp_dept, start_at, end_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(asset_id, emp_no, start_at) DO UPDATE SET emp_name = excluded.emp_name, emp_title = excluded.emp_title, emp_sub = excluded.emp_sub, emp_div = excluded.emp_div, emp_dept = excluded.emp_dept, end_at = excluded.end_at`);
      const idOf = db.prepare("SELECT id FROM fleet_assets WHERE ref = ?");
      let added = 0;
      for (const [ref, list] of byRef) {
        const r = list[0], c = cur.get(ref);
        up.run({ ref, ...common(r), status: str(r["Asset Status"], 40), category: str(r["Major Category"], 60), sub1: str(r["Subcategory 1"], 60), sub2: str(r["Subcategory 2"], 60),
          emp_no: c ? str(c["Employee ID"], 20) : null, emp_name: c ? str(c["Full Name"], 80) : null, emp_title: c ? str(c["Employee Title"], 60) : null, assigned_at: c ? when(c["Assignment Start (CST)"]) : null, now });
        const id = (idOf.get(ref) as { id: number }).id;
        for (const a of list) {
          const start = when(a["Assignment Start (CST)"]); if (!start) continue;
          if (Number(asg.run(id, str(a["Employee ID"], 20), str(a["Full Name"], 80), str(a["Employee Title"], 60), str(a["Subsidiary"], 80), str(a["Division"], 80), str(a["Department"], 80), start, when(a["Assignment End (CST)"]) || null).changes)) added++;
        }
      }
      db.prepare("INSERT INTO fleet_imports (by, file, kind, summary) VALUES (?, ?, ?, ?)").run(by, file, kind, JSON.stringify(summary));
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    return { ok: true, ...summary };
  }

  // registrations: one row per asset and document
  const docs = new Map<string, { title: string; expires: string }>();
  for (const r of rows) {
    const ref = refOf(str(r["Asset Reference"])), t = docTitle(r["Registration Title"]), e = when(r["Expiration Date (CST)"]).slice(0, 10), k = ref + "|" + t;
    if (t && e && (!docs.has(k) || docs.get(k)!.expires < e)) docs.set(k, { title: t, expires: e }); // the same document twice: the later date
  }
  const today = centralToday(), in30 = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10), titles = new Map<string, number>();
  for (const d of docs.values()) titles.set(d.title, (titles.get(d.title) ?? 0) + 1);
  Object.assign(summary, { documents: docs.size, expired: [...docs.values()].filter((d) => d.expires < today).length, due30: [...docs.values()].filter((d) => d.expires >= today && d.expires <= in30).length, titles: [...titles].sort((a, b) => b[1] - a[1]) });
  if (dry) return { dry: true, ...summary };
  db.exec("BEGIN");
  try {
    const hasHist = new Set((db.prepare("SELECT DISTINCT asset_id AS a FROM fleet_assignments").all() as { a: number }[]).map((r) => r.a));
    const up = db.prepare(`INSERT INTO fleet_assets (ref, name, designation, org_sub, org_div, org_dept, plate, site, driver_label, seen_at, updated_at) VALUES (@ref, @name, @designation, @org_sub, @org_div, @org_dept, @plate, @site, @driver_label, @now, @now)
      ON CONFLICT(ref) DO UPDATE SET name = excluded.name, designation = excluded.designation, org_sub = excluded.org_sub, org_div = excluded.org_div, org_dept = excluded.org_dept,
        plate = excluded.plate, site = excluded.site, driver_label = excluded.driver_label, seen_at = excluded.seen_at, updated_at = excluded.updated_at`);
    const who1 = db.prepare("UPDATE fleet_assets SET emp_no = ?, emp_name = ?, emp_title = ? WHERE id = ?"); // only for assets with no assignee history loaded
    const doc = db.prepare("INSERT INTO fleet_docs (asset_id, title, expires, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(asset_id, title) DO UPDATE SET expires = excluded.expires, updated_at = excluded.updated_at");
    const idOf = db.prepare("SELECT id FROM fleet_assets WHERE ref = ?");
    for (const [ref, list] of byRef) {
      const r = list[0], site = str(r["Site Name"], 80);
      up.run({ ref, ...common(r), plate: str(r["License Plate"], 20), site: site === "No Site" ? "" : site, driver_label: str(r["Contact Labels"], 40), now });
      const id = (idOf.get(ref) as { id: number }).id;
      if (!hasHist.has(id)) who1.run(str(r["Employee ID"], 20) || null, str(r["Full Name"], 80) || null, str(r["Employee Title"], 60) || null, id);
      for (const t of new Set(list.map((x) => docTitle(x["Registration Title"])))) { const d = docs.get(ref + "|" + t); if (d) doc.run(id, t, d.expires, now); }
    }
    db.prepare("INSERT INTO fleet_imports (by, file, kind, summary) VALUES (?, ?, ?, ?)").run(by, file, kind, JSON.stringify(summary));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, ...summary };
}

/** Every asset with its documents, and the dashboard's name for whoever has it */
fleetRouter.get("/", handle((req) => {
  const w = who(req), money = seesMoney(w); // the fuel price (idling cost) is money: only with the Money tag (the owner, 2026-11-11)
  const assets = db.prepare(`SELECT a.*, u.id AS uid, u.name AS person FROM fleet_assets a
    LEFT JOIN users u ON u.id = (SELECT id FROM users WHERE external_id = ${EMP_NO_SQL("a")} AND merged_into IS NULL ORDER BY active DESC LIMIT 1) ORDER BY a.ref`).all();
  const docs = db.prepare(`SELECT d.asset_id AS a, d.title, d.expires, d.source, i.permit_no, i.state, i.max_weight, i.notes, i.updated_by AS info_by, i.updated_at AS info_at
    FROM fleet_docs d LEFT JOIN fleet_doc_info i ON i.asset_id = d.asset_id AND i.title = d.title`).all();
  const files = db.prepare("SELECT id, asset_id AS a, title, name, size, uploaded_by AS by, uploaded_at AS at FROM fleet_doc_files WHERE removed_at IS NULL ORDER BY id DESC").all();
  const last = db.prepare("SELECT at, by, file, kind FROM fleet_imports ORDER BY id DESC LIMIT 4").all();
  const lastByKind = Object.fromEntries((db.prepare("SELECT kind, MAX(at) AS at FROM fleet_imports GROUP BY kind").all() as { kind: string; at: string }[]).map((r) => [r.kind, r.at])); // Fleet Home: how fresh each report is
  const idle = idleData();
  return { assets, docs, files, last, lastByKind, hours: hoursData(), idle: money ? idle : { ...idle, price: null }, fuel: fuelData(), money };
}));

/** Search everything: assets by asset # first ("1-4226", "4226", "2-0224a"), then plate, description and the person who has it. Best 8. */
fleetRouter.get("/search", handle((req) => {
  who(req);
  const raw = str(req.query.q, 60).toLowerCase(), q = raw.replace(/\s+/g, ""), bare = q.replace(/-/g, ""); if (!q) return [];
  const rows = db.prepare(`SELECT a.id, a.ref, a.name, a.category, a.plate, a.status, a.emp_name AS tenna, u.name AS person FROM fleet_assets a
    LEFT JOIN users u ON u.id = (SELECT id FROM users WHERE external_id = ${EMP_NO_SQL("a")} AND ${EMP_NO_SQL("a")} <> '' AND merged_into IS NULL ORDER BY active DESC LIMIT 1)`).all() as unknown as { id: number; ref: string; name: string; category: string | null; plate: string | null; status: string | null; tenna: string | null; person: string | null }[];
  const gone = (s: string | null) => /sold|disposed|returned/i.test(s || "");
  return rows.map((r) => {
    const ref = r.ref.toLowerCase().replace(/\s+/g, ""), num = ref.split("-").slice(1).join("-"), plate = (r.plate || "").toLowerCase().replace(/[\s-]+/g, "");
    const s = ref === q ? 100 : ref.replace(/-/g, "") === bare ? 98 : num === q ? 96 : plate && plate === bare ? 95 : num.startsWith(q) ? 88 : ref.startsWith(q) ? 86 : ref.includes(q) ? 75
      : Math.max(fuzzy(raw, r.name) - 6, fuzzy(raw, r.person || r.tenna || "") - 8);
    return { id: r.id, ref: r.ref, name: r.name.replace(r.ref + " - ", ""), category: r.category || "", plate: r.plate || "", person: r.person || r.tenna || "", status: r.status || "", score: s - (gone(r.status) ? 8 : 0) };
  }).filter((r) => r.score >= 45).sort((a, b) => b.score - a.score || a.ref.localeCompare(b.ref)).slice(0, 8);
}));

/** One asset's assignment history, newest first */
fleetRouter.get("/:id/history", handle((req) => {
  who(req);
  return db.prepare(`SELECT f.emp_no, f.emp_name, f.emp_title, f.emp_div, f.emp_dept, f.start_at, f.end_at, u.id AS uid, u.name AS person FROM fleet_assignments f
    LEFT JOIN users u ON u.id = (SELECT id FROM users WHERE external_id = f.emp_no AND f.emp_no <> '' AND merged_into IS NULL ORDER BY active DESC LIMIT 1)
    WHERE f.asset_id = ? ORDER BY f.start_at DESC`).all(Number(req.params.id));
}));

/** Hours and service (fleetHours.ts): one asset's readings and service records; record or take off a service; set an interval */
fleetRouter.get("/:id(\\d+)/hours", handle((req) => { const w = who(req), id = Number(req.params.id); // a work order's cost: Money tag only (the owner, 2026-11-11)
  const wos = (assetWos(id) as Record<string, unknown>[]).map((o) => (seesMoney(w) ? o : { ...o, total: null }));
  return { ...(assetHours(id) as Record<string, unknown>), miles: assetMiles(id), statusLog: statusLog(id), workOrders: wos }; }));
/** The office's status for an asset (sold, totaled, in repair...), kept apart from Tenna's; an empty status goes back to Tenna's */
fleetRouter.put("/:id(\\d+)/yard", express.json(), handle((req) => { const w = who(req, true); return setOfficeYard(Number(req.params.id), req.body?.yard, w.name); }));
fleetRouter.put("/:id(\\d+)/assign", express.json(), handle((req) => { const w = who(req, true); return setOfficeAssign(Number(req.params.id), req.body?.emp, w.name); }));
fleetRouter.get("/people", handle((req) => { who(req, true); return fleetPeople(String(req.query.q ?? "")); }));
fleetRouter.put("/:id(\\d+)/status", express.json(), handle((req) => { const w = who(req, true); return setOfficeStatus(Number(req.params.id), req.body ?? {}, w.name); }));
fleetRouter.post("/:id(\\d+)/service", express.json(), handle((req) => { const w = who(req, true); return addService(Number(req.params.id), req.body ?? {}, w.name); }));
fleetRouter.delete("/service/:sid(\\d+)", handle((req) => { const w = who(req, true); return removeService(Number(req.params.sid), w.name); }));
/** Take a fuel or idling report off for one period (copies kept), e.g. to load it again month by month */
fleetRouter.delete("/period", handle((req) => {
  const w = who(req, true); if (!unlimited(w)) throw new HttpError(403, "Taking reports off needs a login that sees every company");
  return removePeriod(String(req.query.kind ?? ""), req.query.from, req.query.to, w.name);
}));
fleetRouter.put("/fuel-price", express.json(), handle((req) => { const w = who(req, true); if (!seesMoney(w)) throw new HttpError(403, "The fuel price is money: only full access and roles with the Money tag set it."); return setFuelPrice(req.body?.price); }));
fleetRouter.put("/service-intervals", express.json(), handle((req) => {
  const w = who(req, true), b = req.body ?? {};
  return setInterval_(String(b.category ?? ""), String(b.sub1 ?? ""), b.every == null || b.every === "" ? null : Number(b.every), w.name, String(b.unit ?? "hours"));
}));

/** The office's own notes on an asset (Tenna's fields come from the reports) */
fleetRouter.put("/:id(\\d+)", express.json(), handle((req) => {
  who(req, true);
  const r = db.prepare("UPDATE fleet_assets SET notes = ? WHERE id = ?").run(str(req.body?.notes, 2000), Number(req.params.id));
  if (!r.changes) throw new HttpError(404, "Asset not found");
  return { ok: true };
}));

/*
  Permits and cab cards: Tenna only has each document's name and expiration, so the office keeps the rest here (permit #, state,
  max weight, notes) and a copy of the document. The office can also add a document Tenna doesn't have yet.
*/
const FILE_ROOT = path.join(dataDir, "fleet-files");
const MAX_BYTES = 25 * 1024 * 1024;
const FILE_TYPES: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", heic: "image/heic", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", doc: "application/msword", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
const INLINE = new Set(["pdf", "png", "jpg", "jpeg", "gif", "webp"]); // opened in the browser; the rest download
const extOf = (n: string) => (n.includes(".") ? n.split(".").pop()!.toLowerCase() : "");
const assetOf = (id: unknown) => { const a = db.prepare("SELECT id FROM fleet_assets WHERE id = ?").get(Number(id)) as { id: number } | undefined; if (!a) throw new HttpError(404, "Asset not found"); return a.id; };
const titleIn = (v: unknown) => { const t = docTitle(v); if (!t) throw new HttpError(400, "Name the document (Cab Card, Annual Permit...)"); return t; };

/** A document Tenna doesn't have yet (or a new date for one the office added) */
fleetRouter.post("/doc", express.json(), handle((req) => {
  const w = who(req, true), id = assetOf(req.body?.assetId), title = titleIn(req.body?.title), expires = str(req.body?.expires, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expires)) throw new HttpError(400, "Enter the date it runs out");
  const cur = db.prepare("SELECT source FROM fleet_docs WHERE asset_id = ? AND title = ?").get(id, title) as { source: string } | undefined;
  if (cur && cur.source !== "office") throw new HttpError(409, `This asset already has a ${title} from Tenna. Change its date in Tenna; the next report brings it in.`);
  db.prepare("INSERT INTO fleet_docs (asset_id, title, expires, source, added_by, updated_at) VALUES (?, ?, ?, 'office', ?, datetime('now')) ON CONFLICT(asset_id, title) DO UPDATE SET expires = excluded.expires, updated_at = excluded.updated_at")
    .run(id, title, expires, w.name);
  return { ok: true, title };
}));

/** The office's details on a document */
fleetRouter.put("/doc-info", express.json(), handle((req) => {
  const w = who(req, true), id = assetOf(req.body?.assetId), title = titleIn(req.body?.title), b = req.body ?? {};
  db.prepare(`INSERT INTO fleet_doc_info (asset_id, title, permit_no, state, max_weight, notes, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(asset_id, title) DO UPDATE SET permit_no = excluded.permit_no, state = excluded.state, max_weight = excluded.max_weight, notes = excluded.notes, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
    .run(id, title, str(b.permit_no, 60), str(b.state, 20).toUpperCase(), str(b.max_weight, 40), str(b.notes, 2000), w.name);
  return { ok: true };
}));

/** A copy of the document (PDF or photo): ?asset=<id>&title=<document>&name=<file name> */
fleetRouter.post("/doc-file", express.raw({ type: () => true, limit: MAX_BYTES + 1024 }), handle((req) => {
  const w = who(req, true), id = assetOf(req.query.asset), title = titleIn(req.query.title), buf = req.body as Buffer;
  if (!Buffer.isBuffer(buf) || !buf.length) throw new HttpError(400, "No file received");
  if (buf.length > MAX_BYTES) throw new HttpError(413, "That file is over 25 MB");
  const name = String(req.query.name ?? "").replace(/[\\/\u0000-\u001f]/g, " ").trim().slice(0, 150);
  if (!name) throw new HttpError(400, "The file needs a name");
  if (!FILE_TYPES[extOf(name)]) throw new HttpError(400, "Upload a PDF, a photo (JPG, PNG, HEIC), or a Word or Excel file");
  const dir = path.join(FILE_ROOT, String(id)), stored = crypto.randomUUID();
  fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, stored), buf);
  const r = db.prepare("INSERT INTO fleet_doc_files (asset_id, title, name, stored, size, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)").run(id, title, name, stored, buf.length, w.name);
  return { ok: true, id: Number(r.lastInsertRowid) };
}));

type DocFile = { id: number; asset_id: number; name: string; stored: string; size: number };
const fileRow = (id: unknown) => { const f = db.prepare("SELECT * FROM fleet_doc_files WHERE id = ? AND removed_at IS NULL").get(Number(id)) as DocFile | undefined; if (!f) throw new HttpError(404, "File not found"); return f; };
fleetRouter.get("/doc-file/:id", (req, res) => {
  try {
    who(req); const f = fileRow(req.params.id), p = path.join(FILE_ROOT, String(f.asset_id), f.stored);
    if (!fs.existsSync(p)) throw new HttpError(404, "The file is missing from the server's storage");
    const ext = extOf(f.name), inline = req.query.view === "1" && INLINE.has(ext);
    res.setHeader("Content-Type", FILE_TYPES[ext] ?? "application/octet-stream");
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
/** Remove a copy: hidden, and the file moved to _removed (not erased) */
fleetRouter.delete("/doc-file/:id", handle((req) => {
  const w = who(req, true), f = fileRow(req.params.id);
  const from = path.join(FILE_ROOT, String(f.asset_id), f.stored), to = path.join(FILE_ROOT, "_removed");
  try { fs.mkdirSync(to, { recursive: true }); if (fs.existsSync(from)) fs.renameSync(from, path.join(to, `${f.asset_id}-${f.stored}`)); } catch { /* the row is hidden either way */ }
  db.prepare("UPDATE fleet_doc_files SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(w.name, f.id);
  return { ok: true };
}));
