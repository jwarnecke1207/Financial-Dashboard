import express, { Router, Request } from "express";
import { db } from "../db";
import { whoIs, can, unlimited, deniedMessage, Who } from "../access";
import { lineupAreas } from "./lineup";
import { permitFileCounts } from "./permits";
import { addrKey, splitAddr, cityName } from "../addr";
import { HttpError } from "../shared";

/*
  Permit requests: the page where superintendents send in addresses that need a permit. Each address becomes a permit on the
  Permits page (the office's page), marked as a new request until the office has looked at it. An address that already has an open
  permit isn't added twice: the request is noted on that permit instead. Here they can also follow their requests and the permits
  in their areas (read only): permit issued, locate ticket, ready to work.
  Page access: "requests" (view to look, change to send). A login limited to areas sends for its own areas (its job codes and the
  areas it is on in the Lineup); with no area yet it can still send, and the office sets the area.
*/
export const permitRequestsRouter = Router();

const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const who = (req: Request, edit = false): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "requests", edit ? "edit" : "view")) throw new HttpError(403, deniedMessage("requests", edit ? "edit" : "view"));
  return w;
};
const str = (v: unknown, n = 200) => (v == null ? "" : String(v)).replace(/\s+/g, " ").trim().slice(0, n);
const isIso = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
const today = () => new Date().toISOString().slice(0, 10);
export const REQUEST_TYPES = ["Leak", "Cathodic Protection", "Copper Service", "Valve Maintenance", "Line Verification", "Replace/Retire", "Bore", "Other"];

/** What a superintendent sees of a permit: where it stands, not the office's notes. */
const COLS = "id, area, list, kind, address, city, fcc, job_no, leak_no, req_date, need_by, rush, submitted, issued, no_permit, permit_no, issued_date, expires, locate_no, locate_date, status, done_at, req_by, req_by_id, req_at, reviewed, updated_at";

permitRequestsRouter.get("/", handle((req) => {
  const w = who(req), all = unlimited(w), A = all ? null : lineupAreas(w);
  // a login limited to areas: its own requests, and every permit in its areas that is open or finished in the last 30 days.
  // The office: the requests sent in the last 90 days.
  const rows = all
    ? db.prepare(`SELECT ${COLS} FROM permits WHERE in_co(subsidiary_id) AND req_by_id IS NOT NULL AND req_at >= ? ORDER BY req_at DESC`).all(new Date(Date.now() - 90 * 864e5).toISOString())
    : (db.prepare(`SELECT ${COLS} FROM permits WHERE in_co(subsidiary_id) AND (req_by_id = ? OR status = 'open' OR (status = 'done' AND done_at >= ?)) ORDER BY id DESC`).all(w.id, new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10)) as unknown as { area: string; req_by_id: number | null }[])
      .filter((r) => r.req_by_id === w.id || A!.has(String(r.area).toUpperCase()));
  const nf = permitFileCounts(); for (const r of rows as { id: number; nfiles?: number }[]) r.nfiles = nf.get(r.id) ?? 0; // attachments on each
  const areas = all ? (db.prepare("SELECT DISTINCT area FROM permits WHERE in_co(subsidiary_id) AND area <> '' ORDER BY area").all() as unknown as { area: string }[]).map((r) => r.area) : [...A!].sort();
  const fcc = (db.prepare("SELECT DISTINCT fcc FROM permits WHERE in_co(subsidiary_id) AND fcc <> '' AND req_date >= ? ORDER BY fcc").all(new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10)) as unknown as { fcc: string }[]).map((r) => r.fcc);
  return { rows, areas, limited: !all, fcc, types: REQUEST_TYPES, me: w.id, edit: can(w, "requests", "edit") };
}));

/** Updates on the requests this person sent in (permitAlerts.ts): the ones not seen yet, and the last two weeks' */
permitRequestsRouter.get("/alerts", handle((req) => {
  const w = who(req);
  const list = db.prepare(`SELECT a.id, a.permit_id AS pid, a.text, a.by, a.at, a.seen_at AS seen, p.address, p.city, p.area FROM permit_alerts a LEFT JOIN permits p ON p.id = a.permit_id
    WHERE a.user_id = ? AND (a.seen_at IS NULL OR a.at >= datetime('now', '-14 day')) ORDER BY a.id DESC LIMIT 60`).all(w.id) as unknown as { seen: string | null }[];
  return { unseen: (db.prepare("SELECT COUNT(*) AS n FROM permit_alerts WHERE user_id = ? AND seen_at IS NULL").get(w.id) as { n: number }).n, list };
}));
/** Mark updates seen: the ones listed, or all of this person's */
permitRequestsRouter.post("/alerts/seen", express.json(), handle((req) => {
  const w = who(req), ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger).slice(0, 500);
  const r = ids.length ? db.prepare(`UPDATE permit_alerts SET seen_at = datetime('now') WHERE user_id = ? AND seen_at IS NULL AND id IN (${ids.map(() => "?").join(",")})`).run(w.id, ...ids)
    : db.prepare("UPDATE permit_alerts SET seen_at = datetime('now') WHERE user_id = ? AND seen_at IS NULL").run(w.id);
  return { ok: true, seen: Number(r.changes) };
}));

/** may this login follow this permit (see its details, have it counted as their request)? the office, its own areas, or its own request
    (the check-up, 2026-11-17: asking again for another area's address made it theirs, files included) */
const mayFollow = (w: Who) => { const A = unlimited(w) ? null : lineupAreas(w); return (p: { area: string; req_by_id: number | null }) => !A || p.req_by_id === w.id || A.has(String(p.area || "").toUpperCase()); };

/** Is there already an open permit at these addresses? (checked as they type) */
permitRequestsRouter.post("/check", express.json(), handle((req) => {
  const w = who(req), mine = mayFollow(w);
  const list = (Array.isArray(req.body?.addresses) ? req.body.addresses : []).slice(0, 200).map((a: unknown) => str(a, 200));
  const find = db.prepare("SELECT id, address, city, area, submitted, issued, locate_no, permit_no, req_by, req_by_id, req_at FROM permits WHERE in_co(subsidiary_id) AND key = ? AND status = 'open' ORDER BY id DESC LIMIT 1");
  return list.map((a: string) => {
    const k = addrKey(splitAddr(a).street), p = k && /\d/.test(k) ? (find.get(k) as { area: string; req_by_id: number | null } | undefined) : undefined;
    if (!p) return null;
    return mine(p) ? p : { other: 1 }; // another area's permit: only that it's already on the list (the check-up, 2026-11-17)
  });
}));

/** Send addresses in. Shared details (area, type, FCC, needed by, expedite, traffic control) apply to every address. */
permitRequestsRouter.post("/", express.json({ limit: "1mb" }), handle((req) => {
  const w = who(req, true), all = unlimited(w), A = all ? null : lineupAreas(w), b = req.body ?? {};
  const area = str(b.area, 20).toUpperCase();
  if (A && A.size && !A.has(area)) throw new HttpError(403, `Pick one of your areas (${[...A].sort().join(", ")})`);
  const kind = REQUEST_TYPES.includes(str(b.kind, 40)) ? str(b.kind, 40) : "";
  const fcc = str(b.fcc, 80), job = str(b.job_no, 40), need = isIso(str(b.need_by, 10)) ? str(b.need_by, 10) : "", rush = b.rush === true ? 1 : 0;
  const tcp = ["Yes", "No", "Not sure"].includes(str(b.tcp, 10)) ? str(b.tcp, 10) : "";
  const shared = str(b.notes, 500);
  const rows = (Array.isArray(b.addresses) ? b.addresses : []).slice(0, 200).map((x: any) => ({ address: str(x?.address, 200), city: str(x?.city, 60), leak: str(x?.leak, 40), notes: str(x?.notes, 300) })).filter((x: { address: string }) => x.address);
  if (!rows.length) throw new HttpError(400, "Type at least one address");
  const now = new Date().toISOString(), stamp = `${w.name} ${today()}`;
  const find = db.prepare("SELECT id, notes, rush, area, req_by_id FROM permits WHERE in_co(subsidiary_id) AND key = ? AND status = 'open' ORDER BY id DESC LIMIT 1"), mine = mayFollow(w);
  // another area's permit: the note goes on, but it doesn't become this person's request (and their attachments don't go on it)
  const noteOnly = db.prepare("UPDATE permits SET notes = ?, rush = MAX(rush, ?), need_by = CASE WHEN need_by = '' THEN ? ELSE need_by END, reviewed = 0, updated_by = ?, updated_at = datetime('now') WHERE id = ?");
  const ins = db.prepare(`INSERT INTO permits (key, area, list, kind, address, city, fcc, job_no, leak_no, req_date, need_by, rush, contact, notes, status, sources, entered_by, updated_by,
    req_by, req_by_id, req_emp, req_at, reviewed, subsidiary_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'Request', ?, ?, ?, ?, ?, ?, 0, cur_co())`); // in the company the page is in (permitCo.ts)
  // asked for again: noted on it, and if nobody had asked for it through here it shows in this person's requests
  const again = db.prepare(`UPDATE permits SET notes = ?, rush = MAX(rush, ?), need_by = CASE WHEN need_by = '' THEN ? ELSE need_by END, reviewed = 0, updated_by = ?, updated_at = datetime('now'),
    req_by = COALESCE(req_by, ?), req_by_id = COALESCE(req_by_id, ?), req_emp = COALESCE(req_emp, ?), req_at = COALESCE(req_at, ?) WHERE id = ?`);
  const added: number[] = [], already: { address: string; id: number }[] = [], others: string[] = [];
  db.exec("BEGIN");
  try {
    for (const r of rows) {
      const sp = splitAddr(r.address), street = sp.street, city = r.city ? cityName(r.city) : sp.city, key = addrKey(street);
      const note = [tcp && `Traffic control needed: ${tcp}`, shared, r.notes].filter(Boolean).join("; ");
      const old = key && /\d/.test(key) ? (find.get(key) as { id: number; notes: string; rush: number; area: string; req_by_id: number | null } | undefined) : undefined;
      if (old && !mine(old)) { noteOnly.run([old.notes, `Requested again by ${stamp}${note ? ": " + note : ""}`].filter(Boolean).join("; ").slice(0, 2000), rush, need, w.name, old.id); others.push(street); continue; }
      if (old) { again.run([old.notes, `Requested again by ${stamp}${note ? ": " + note : ""}`].filter(Boolean).join("; ").slice(0, 2000), rush, need, w.name, w.name, w.id, w.ext || null, now, old.id); already.push({ address: street, id: old.id }); continue; }
      const res = ins.run(key, area, kind === "Bore" ? "Bore" : "", kind === "Bore" ? "" : kind, street, city, fcc, job, r.leak, today(), need, rush, w.name, note, w.name, w.name, w.name, w.id, w.ext || null, now);
      added.push(Number(res.lastInsertRowid));
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, added: added.length, already, others, ids: [...added, ...already.map((a) => a.id)] }; // ids: where the request's attachments go
}));
