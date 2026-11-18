import express, { Request, Response } from "express";
import { centralToday } from "../shared";
import fs from "fs";
import archiver from "archiver";
import { db } from "../db";
import { whoIs, Who } from "../access";
import { requireAuth, signTicket, readTicket } from "../auth";
import { boreReport } from "./boreLogs";
import { incidentReport } from "./incidents";
import { auditReport } from "./audits";
import { jsaReport } from "./jsas";
import { ticketReport } from "./dash";
import { permitReport } from "./permits";
import { safetyFormReport } from "./safety";

/*
  Download reports (the owner, 2026-11-16: "an admin function that pulls all of the reports added in a certain time frame ... it downloads
  all of the PDF files attached to the bore logs i selected ... every bore, or incident report, or daily safety audit that i select as a
  separate folder"). Full access only. Pick the dates (added, or the report's own date) and the kinds, tick the reports, and one .zip comes
  down: a folder per kind, in it a folder per report holding the report's PDF (the same one its page prints) and every file on it, as uploaded.
  The download goes through a short one-use ticket (like Backups), so the browser saves it straight to disk.
*/
export const reportExportRouter = express.Router();

type Kind = "bore" | "incident" | "audit" | "jsa" | "ticket" | "permit" | "safety";
type Made = { doc: PDFKit.PDFDocument; pdfName: string; files: { name: string; path: string }[] } | null;
const KINDS: Record<Kind, { folder: string; sql: string; make: (id: number, by: string) => Made }> = {
  bore: {
    folder: "Bore logs", make: boreReport as never,
    sql: `SELECT 'bore' AS k, id, log_date AS date, created_at AS added, TRIM(COALESCE(address, '') || CASE WHEN COALESCE(bore_no, '') <> '' THEN ' bore ' || bore_no ELSE '' END) AS title,
      foreman AS who, job_no AS job, status, (SELECT COUNT(*) FROM bore_log_files f WHERE f.bore_log_id = x.id AND f.removed_at IS NULL) AS files FROM bore_logs x WHERE status <> 'void'`,
  },
  incident: {
    folder: "Incident reports", make: incidentReport as never,
    sql: `SELECT 'incident' AS k, id, incident_date AS date, created_at AS added, COALESCE(emp_name, '') AS title, created_by AS who, job_no AS job, status,
      (SELECT COUNT(*) FROM incident_files f WHERE f.incident_id = x.id AND f.removed_at IS NULL) AS files FROM incidents x WHERE status <> 'void'`,
  },
  audit: {
    folder: "Daily safety audits", make: auditReport as never,
    sql: `SELECT 'audit' AS k, id, audit_date AS date, created_at AS added, COALESCE(NULLIF(crew_foreman, ''), location, '') AS title, inspector AS who, job_no AS job, status,
      (SELECT COUNT(*) FROM audit_files f WHERE f.audit_id = x.id AND f.removed_at IS NULL) AS files FROM safety_audits x WHERE status <> 'void'`,
  },
  ticket: { // (the owner, 2026-11-16: "add the field tickets to the download reports too"); a ticket whose time was all deleted is left out
    folder: "Field tickets", make: ticketReport as never,
    sql: `SELECT 'ticket' AS k, x.id, x.date AS date, x.created_at AS added, TRIM(COALESCE(json_extract(x.data, '$.address'), '') || CASE WHEN COALESCE(json_extract(x.data, '$.leakNo'), '') <> '' THEN ' leak ' || json_extract(x.data, '$.leakNo') ELSE '' END) AS title,
      COALESCE(NULLIF(json_extract(x.data, '$.foreman'), ''), u.name) AS who, j.job_number AS job, '' AS status, (SELECT COUNT(*) FROM ticket_files f WHERE f.ticket_id = x.id AND f.removed_at IS NULL) AS files
      FROM tickets x LEFT JOIN jobs j ON j.id = x.job_id LEFT JOIN users u ON u.id = x.created_by WHERE EXISTS (SELECT 1 FROM time_entries te WHERE te.ticket_id = x.id)`,
  },
  permit: { // (the owner, 2026-11-16: "add the JSAs and permits"); every company's (full access); its own date = the day it came in
    folder: "Permits", make: permitReport as never,
    sql: `SELECT 'permit' AS k, id, NULLIF(req_date, '') AS date, created_at AS added, TRIM(address || CASE WHEN city <> '' THEN ', ' || city ELSE '' END) AS title,
      COALESCE(NULLIF(contact, ''), req_by, entered_by) AS who, job_no AS job, status, (SELECT COUNT(*) FROM permit_files f WHERE f.permit_id = x.id AND f.removed_at IS NULL) AS files FROM permits x WHERE 1 = 1`,
  },
  jsa: {
    folder: "JSAs", make: jsaReport as never,
    sql: `SELECT 'jsa' AS k, id, jsa_date AS date, created_at AS added, COALESCE(NULLIF(description, ''), job, '') AS title, created_by AS who, job, status,
      (SELECT COUNT(*) FROM jsa_files f WHERE f.jsa_id = x.id AND f.removed_at IS NULL) AS files FROM jsas x WHERE status <> 'void'`,
  },
  safety: { // the safety forms turned in from the Safety documents button (routes/safety.ts, 2026-11-18)
    folder: "Safety forms", make: safetyFormReport as never,
    sql: `SELECT 'safety' AS k, id, form_date AS date, created_at AS added, TRIM(CASE form WHEN 'preexc' THEN 'Pre-Excavation Check-list' WHEN 'damage' THEN 'Utility Damage Report' WHEN 'inspect' THEN 'Excavation Inspection' WHEN 'hotwork' THEN 'Hot Work Permit' ELSE form END) AS title,
      COALESCE(submitted_by, created_by) AS who, job, status, (SELECT COUNT(*) FROM safety_form_files f WHERE f.safety_form_id = x.id AND f.removed_at IS NULL) AS files FROM safety_forms x WHERE status = 'submitted'`,
  },
};
const isKind = (k: unknown): k is Kind => typeof k === "string" && Object.prototype.hasOwnProperty.call(KINDS, k);
const ymd = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? "")) ? String(v) : "");

/** full access only (an "admin function") */
function full(req: Request, res: Response): Who | null {
  const w = req.user ? whoIs(req.user.id) : null;
  if (!w?.full) { res.status(403).json({ error: "Download reports is for full-access logins" }); return null; }
  return w;
}

/** The reports in the dates. by=added: the day it was put on the dashboard (Central time); by=date: the report's own date. */
reportExportRouter.get("/list", requireAuth, (req, res) => {
  if (!full(req, res)) return;
  const from = ymd(req.query.from), to = ymd(req.query.to); if (!from || !to) return res.status(400).json({ error: "Pick the from and to dates" });
  const by = req.query.by === "date" ? "date" : "added";
  const kinds = String(req.query.kinds || "bore,ticket,incident,audit,jsa,permit").split(",").filter(isKind);
  // by added: the day in Central time, daylight time included (review 2026-11-17: a fixed -6 hours put late-night reports on the wrong day)
  const ct = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }), dayOf = (added: string) => { const t = new Date(String(added).replace(" ", "T") + "Z"); return isNaN(+t) ? String(added).slice(0, 10) : ct.format(t); };
  const rows = by === "date"
    ? kinds.flatMap((k) => db.prepare(`SELECT * FROM (${KINDS[k].sql}) WHERE date BETWEEN ? AND ? ORDER BY date, id LIMIT 3000`).all(from, to))
    : kinds.flatMap((k) => (db.prepare(`SELECT * FROM (${KINDS[k].sql}) WHERE substr(added, 1, 10) BETWEEN date(?, '-1 day') AND date(?, '+1 day') ORDER BY added, id LIMIT 3000`).all(from, to) as { added: string }[])
      .filter((r) => { const d = dayOf(r.added); return d >= from && d <= to; }));
  res.json({ rows, by, from, to });
});

/* the picks waiting for their download (by ticket id), a few minutes at most */
const waiting = new Map<string, { uid: number; items: { k: Kind; id: number }[]; name: string; at: number }>();
reportExportRouter.post("/ticket", requireAuth, express.json({ limit: "1mb" }), (req, res) => {
  const w = full(req, res); if (!w) return;
  const items = (Array.isArray(req.body?.items) ? req.body.items : []).filter((x: any) => isKind(x?.k) && Number.isInteger(Number(x?.id))).map((x: any) => ({ k: x.k as Kind, id: Number(x.id) }));
  if (!items.length) return res.status(400).json({ error: "Tick at least one report" });
  if (items.length > 2000) return res.status(400).json({ error: "That's more than 2,000 reports. Pick fewer, or shorter dates." });
  const from = ymd(req.body?.from), to = ymd(req.body?.to);
  for (const [id, x] of waiting) if (Date.now() - x.at > 10 * 60e3) waiting.delete(id);
  const t = signTicket("reports", w.id, 5);
  waiting.set(t.id, { uid: w.id, items, name: `Bobcat reports ${from && to ? (from === to ? from : `${from} to ${to}`) : centralToday()}`, at: Date.now() });
  res.json({ url: "/dash/report-export/zip?t=" + encodeURIComponent(t.token) });
});

/** a name Windows and the zip both take */
const safe = (s: string, n = 100) => s.replace(/[\u0000-\u001f<>:"/\\|?*]+/g, " ").replace(/\s+/g, " ").replace(/[. ]+$/, "").trim().slice(0, n) || "file";
const toBuffer = (doc: PDFKit.PDFDocument) => new Promise<Buffer>((ok, bad) => {
  const parts: Buffer[] = []; doc.on("data", (c: Buffer) => parts.push(c)); doc.on("end", () => ok(Buffer.concat(parts))); doc.on("error", bad); doc.end();
});

/** The .zip: <kind>/<date> <report> #id/ with the report's PDF and its files */
reportExportRouter.get("/zip", async (req, res) => {
  const t = readTicket(String(req.query.t || ""), "reports"), job = t ? waiting.get(t.id) : undefined, w = t && job ? whoIs(t.uid) : null;
  if (!t || !job || !w?.full) return res.status(401).type("text").send("This download link has expired or was already used. Go back and press Download again.");
  waiting.delete(t.id);
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(safe(job.name) + ".zip")}`);
  res.setHeader("Cache-Control", "no-store");
  const zip = archiver("zip", { zlib: { level: 6 } });
  let gone = false;
  res.on("close", () => { if (!res.writableFinished) { gone = true; zip.abort(); } });
  zip.on("warning", (e) => console.warn("Download reports: skipped a file:", e.message));
  zip.on("error", (e) => { console.error("Download reports failed:", e); gone = true; res.destroy(e); });
  zip.pipe(res);
  // one entry at a time, so a big pick never sits in memory all at once
  const add = (src: Buffer | fs.ReadStream, name: string) => new Promise<void>((ok) => {
    const done = () => { zip.off("entry", done); zip.off("error", done); ok(); };
    zip.on("entry", done); zip.on("error", done); zip.append(src, { name });
  });
  const list: string[] = [], missing: string[] = [];
  for (const it of job.items) {
    if (gone) break;
    const kind = KINDS[it.k];
    const row = db.prepare(`SELECT * FROM (${kind.sql}) WHERE id = ?`).get(it.id) as { date: string | null; added: string; title: string | null } | undefined;
    let made: Made = null;
    try { made = row ? kind.make(it.id, w.name) : null; } catch (e) { console.error(`Download reports: ${it.k} #${it.id}`, e); }
    if (!row || !made) { missing.push(`${kind.folder} #${it.id}`); continue; }
    const folder = `${kind.folder}/${safe(`${row.date || String(row.added).slice(0, 10)} ${row.title || ""} #${it.id}`)}`;
    const used = new Set<string>(), nameIn = (n: string) => { // (two files with one name: "photo (2).jpg")
      const s = safe(n, 140), dot = s.lastIndexOf("."), base = dot > 0 ? s.slice(0, dot) : s, ext = dot > 0 ? s.slice(dot) : "";
      let x = s, i = 2; while (used.has(x.toLowerCase())) x = `${base} (${i++})${ext}`; used.add(x.toLowerCase()); return `${folder}/${x}`;
    };
    try { await add(await toBuffer(made.doc), nameIn(made.pdfName)); } catch (e) { console.error(`Download reports: ${it.k} #${it.id} PDF`, e); missing.push(`${folder} (its PDF)`); }
    let n = 0;
    for (const f of made.files) {
      if (gone) break;
      if (!fs.existsSync(f.path)) { missing.push(`${folder}/${f.name}`); continue; }
      await add(fs.createReadStream(f.path), nameIn(f.name)); n++;
    }
    list.push(`${folder}  (PDF${n ? ` + ${n} file${n === 1 ? "" : "s"}` : ""})`);
  }
  if (gone) return;
  zip.append([`${job.name}`, `Made ${new Date().toISOString().replace("T", " ").slice(0, 16)} UTC by ${w.name}`, "", `${list.length} report${list.length === 1 ? "" : "s"}, a folder each:`, ...list,
    ...(missing.length ? ["", "Not found (deleted or missing on the server):", ...missing] : [])].join("\r\n"), { name: "Contents.txt" });
  console.log(`Download reports: ${list.length} reports zipped for ${w.name}`);
  await zip.finalize();
});
