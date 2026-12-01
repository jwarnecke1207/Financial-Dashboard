import express, { Router, Request } from "express";
import * as XLSX from "xlsx";
import { db } from "../db";
import { createHash } from "node:crypto";
import { whoIs, can, unlimited, deniedMessage, Who, isArchitect } from "../access";
import { logAccess } from "../accessLog";
import { addrKey, cityName } from "../addr";
import { mapsOn, lineupPoints, geocodePermits, tilePass } from "../maps";
import { HttpError, addDays, centralToday, mondayOf } from "../shared";

/*
  The daily lineup (what the "Distribution Lineup" workbook held). Each day has area sections (D01, D02... with the area's
  superintendents and their cell numbers) and under each section its crews, with the Daily Crew Line-Up's columns: LV # (the crew
  name), foreman, phone, job #, type (MH, BID, PF, RATE...), work type, city, address, crew size, Atmos FCC, Atmos project #, start
  and completion dates; and the older columns leak #, description, date and whether it is a new leak. Bore rigs have a weekly grid: projects and leaks by day.
  Each section and each rig is saved on its own, so two people can work on different areas at once.
  Lineup access: view to look, change to edit. A superintendent (a login that doesn't see every company) sees and changes only their
  own areas: the areas where they are listed as a superintendent that day, plus their job codes. Superintendents of the same area
  work together, so both see every section of that area. Each crew row is submitted on its own once it is filled in; changing a
  submitted row takes the submit off until it is submitted again.
  People are kept by employee number: each foreman and superintendent is saved with their employee # (emp), and the name shown is
  always the current name for that number, so renaming someone in Employees changes it here too. A superintendent's own areas are
  found by their employee #; a name with no employee # (someone not in the employee list) is matched by name.
*/
export const lineupRouter = Router();

const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const who = (req: Request, edit = false): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "lineup", edit ? "edit" : "view")) throw new HttpError(403, deniedMessage("lineup", edit ? "edit" : "view"));
  if (edit && !unlimited(w) && w.limit !== "company") throw new HttpError(403, "Changing the lineup needs a login for a company or every company");
  return w;
};
const nameToks = (s: string) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z ]+/g, " ").split(" ").filter((t) => t.length > 1);
/** The same person? First names match and the shorter name's last name is part of the longer one (Reji Huerta / Reji Huerta Gomez). */
const sameName = (a: string, b: string) => { const x = nameToks(a), y = nameToks(b); if (x.length < 2 || y.length < 2 || x[0] !== y[0]) return false; const [s, l] = x.length <= y.length ? [x, y] : [y, x]; return l.includes(s[s.length - 1]); };
/** Is this superintendent the login? By employee number; by name only when the row or the login has no employee #. */
const isMe = (w: Who, p: Super) => (p.emp && w.ext ? p.emp === w.ext : sameName(p.name, w.name));
/** A login's areas on a day: its job codes and assigned areas, plus every area where it is listed as a superintendent that day. */
const areasOf = (w: Who, secs: { area: string; supers: Super[] }[]) => new Set([...w.codes.map((c) => c.toUpperCase()), ...w.areas, ...secs.filter((s) => s.supers.some((p) => isMe(w, p))).map((s) => String(s.area).toUpperCase())]);
/** A section is this login's when its area is one of the login's areas. A login that sees every company has them all. */
const mine = (w: Who, s: { area: string }, areas: Set<string>) => unlimited(w) || areas.has(String(s.area).toUpperCase());
/** Seeing a section = their own areas only (the owner, 2026-11-17: "I only want them seeing their own area"; this undoes 2026-11-16's
    "every superintendent needs to see everyone on the lineup", asked the morning D01 was missing: that was the Saturday problem, fixed in
    latestByArea). Day, Map and Calendar all use it; a login that sees every company still sees every area. */
const sees = (w: Who, s: { area: string }, areas: Set<string>) => mine(w, s, areas) || can(w, "luall");
/* (the switch "Lineup: every area", luall; the owner, 2026-11-18: the Locusview login sees every area's crews on the Lineup and the Home map.
   Seeing only: changing a section still needs it to be theirs, mine()) */
/** A new section a superintendent adds lists them. */
const keepSelf = (w: Who, s: { supers: Super[] }) => { if (!unlimited(w) && !s.supers.some((p) => isMe(w, p))) s.supers.unshift({ name: w.name, cell: "", emp: w.ext }); };
const isDate = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
const monday = mondayOf;
const str = (v: unknown, n = 200) => (v == null ? "" : String(v)).replace(/\s+/g, " ").trim().slice(0, n);

export const CREW_FIELDS = ["lv", "foreman", "cell", "job", "type", "wtype", "address", "city", "size", "leak", "proj", "fcc", "start", "comp", "tieIn", "desc", "date", "newLeak"] as const;
const YN_FIELDS = new Set(["newLeak", "tieIn"]); // Y, N or blank
const DATE_FIELDS = new Set(["date", "start", "comp"]);
type Crew = Record<(typeof CREW_FIELDS)[number], string> & { emp?: string; sub?: string; subBy?: string }; // emp: the foreman's employee #
type Super = { name: string; cell: string; emp?: string };
const empNo = (v: unknown) => str(v, 20).replace(/[^A-Za-z0-9-]/g, "");
const cleanCrew = (c: any): Crew => {
  const o = Object.fromEntries(CREW_FIELDS.map((k) => [k, YN_FIELDS.has(k) ? (/^y/i.test(str(c?.[k])) ? "Y" : /^n/i.test(str(c?.[k])) ? "N" : "") : DATE_FIELDS.has(k) ? (isDate(str(c?.[k])) ? str(c?.[k]) : "") : k === "size" ? str(c?.[k], 4).replace(/[^\d]/g, "") : str(c?.[k])])) as Crew;
  // submitted: "now" (stamped when saved) or the time it was submitted
  const sub = str(c?.sub, 40); if (sub === "now" || /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(sub)) { o.sub = sub; o.subBy = str(c?.subBy, 80); }
  const e = empNo(c?.emp); if (e) o.emp = e;
  return o;
};
const cleanSection = (b: any) => ({
  area: str(b?.area, 20).toUpperCase().replace(/:$/, ""),
  supers: (Array.isArray(b?.supers) ? b.supers : []).slice(0, 10).map((s: any): Super => { const p: Super = { name: str(s?.name, 80), cell: str(s?.cell, 40) }, e = empNo(s?.emp); if (e) p.emp = e; return p; }).filter((s: Super) => s.name || s.cell || s.emp),
  crews: (Array.isArray(b?.crews) ? b.crews : []).slice(0, 200).map(cleanCrew).filter((c: Crew) => CREW_FIELDS.some((k) => c[k])),
});

/* ---- people by employee number ---- */
type Person = { id: number; name: string; ext: string; active: number };
/** Everyone with an employee number (merged-away records left out), by number; and active people by lower-case name. */
function people() {
  const rows = db.prepare("SELECT id, name, external_id AS ext, active FROM users WHERE merged_into IS NULL AND external_id IS NOT NULL AND external_id <> '' ORDER BY active DESC, id").all() as unknown as Person[];
  const byExt = new Map<string, Person>(), byName = new Map<string, Person[]>();
  for (const p of rows) { if (!byExt.has(p.ext)) byExt.set(p.ext, p); if (p.active) { const k = p.name.replace(/\s+/g, " ").trim().toLowerCase(); (byName.get(k) ?? byName.set(k, []).get(k)!).push(p); } }
  return { byExt, byName, active: rows.filter((p) => p.active) };
}
type People = ReturnType<typeof people>;
/** Link a name to an employee: a known employee # wins and brings the current name; a number typed as the name is looked up;
 *  otherwise the one active person with that exact name (or, failing that, the one whose name matches, as with "Reji Huerta" for
 *  "Reji Huerta Gomez"). No match leaves the name as typed, with no employee #. */
function link(P: People, o: { name: string; emp?: string }) {
  const typed = o.name.trim();
  let p = o.emp ? P.byExt.get(o.emp) : undefined;
  if (!p && /^\d+$/.test(typed)) p = P.byExt.get(typed);
  if (!p && typed) { const same = P.byName.get(typed.replace(/\s+/g, " ").toLowerCase()); if (same && same.length === 1) p = same[0]; }
  if (!p && typed && !o.emp) { const near = P.active.filter((x) => sameName(x.name, typed)); if (near.length === 1) p = near[0]; }
  if (p) { o.name = p.name; o.emp = p.ext; } else delete o.emp;
}
/** Link every foreman and superintendent in these sections to their employee # (and current name). */
function linkAll<T extends { supers: Super[]; crews: Crew[] }>(secs: T[], P: People = people()): T[] {
  for (const s of secs) {
    for (const p of s.supers) if (p.name || p.emp) link(P, p);
    for (const c of s.crews) if (c.foreman || c.emp) { const o = { name: c.foreman, emp: c.emp }; link(P, o); c.foreman = o.name; if (o.emp) c.emp = o.emp; else delete c.emp; }
  }
  return secs;
}
/** Show each saved person under their current name (someone renamed in Employees shows the new name). */
function freshNames<T extends { supers: Super[]; crews: Crew[] }>(secs: T[], P: People): T[] {
  for (const s of secs) {
    for (const p of s.supers) { const x = p.emp && P.byExt.get(p.emp); if (x) p.name = x.name; }
    for (const c of s.crews) { const x = c.emp && P.byExt.get(c.emp); if (x) c.foreman = x.name; }
  }
  return secs;
}

type SecRow = { id: number; date: string; area: string; sort: number; supers: string; crews: string; updated_by: string | null; updated_at: string };
const sectionsOf = (date: string, P?: People) => {
  const secs = (db.prepare("SELECT * FROM lineup_sections WHERE date = ? ORDER BY sort, id").all(date) as unknown as SecRow[])
    .map((r) => ({ id: r.id, area: r.area, sort: r.sort, supers: JSON.parse(r.supers) as Super[], crews: JSON.parse(r.crews) as Crew[], by: r.updated_by, at: r.updated_at }));
  return P ? freshNames(secs, P) : secs;
};
/** Each area as it was on the latest day before `date` that had it (last 21 days), every section of it that day. A day with only some
    areas (a Saturday) no longer hides the others: the owner, 2026-11-16, D01's superintendents couldn't start Monday's lineup because Saturday
    had only D03 and D06 ("Francisco Garcia and Antonio Tapia Rios both couldnt see D01 in the lineup this morning"). */
function latestByArea(date: string, P?: People) {
  const days = (db.prepare("SELECT DISTINCT date FROM lineup_sections WHERE date < ? AND date >= ? ORDER BY date DESC").all(date, addDays(date, -21)) as unknown as { date: string }[]).map((r) => r.date);
  const seen = new Set<string>(), out: (ReturnType<typeof sectionsOf>[number] & { from: string })[] = [];
  for (const d of days) {
    const secs = sectionsOf(d, P);
    for (const x of secs) if (!seen.has(String(x.area).toUpperCase())) out.push({ ...x, from: d });
    for (const x of secs) seen.add(String(x.area).toUpperCase());
  }
  return out;
}
/** The key a crew is followed by from day to day: its LV #, or with no LV # its foreman's employee # (or name). */
const crewKey = (c: Crew) => (c.lv ? lvKey(c.lv) : c.emp ? "e:" + c.emp : c.foreman ? "f:" + c.foreman.toLowerCase() : "");

lineupRouter.get("/day/:date", handle((req) => {
  const w = who(req); const date = String(req.params.date);
  if (!isDate(date)) throw new HttpError(400, "Pick a day");
  const prev = (db.prepare("SELECT DISTINCT date FROM lineup_sections WHERE date < ? ORDER BY date DESC LIMIT 3").all(date) as unknown as { date: string }[]).map((r) => r.date);
  const P = people(), day = sectionsOf(date, P), A = areasOf(w, day), sections = day.filter((s) => sees(w, s, A)).map((s) => ({ ...s, own: mine(w, s, A) })), prior = priorRows(date); // own: theirs to change
  for (const v of Object.values(prior)) freshNames([{ supers: [], crews: [v.crew] }], P);
  if (!unlimited(w)) { const keys = new Set(sections.flatMap((s) => s.crews.map(crewKey))); for (const k of Object.keys(prior)) if (!keys.has(k)) delete prior[k]; }
  // the login's areas on the last lineup that this day doesn't have yet (someone else started first: Start the other areas)
  const have = new Set(day.map((s) => String(s.area).toUpperCase())), lastDay = day.length ? latestByArea(date, P) : [], LA = areasOf(w, lastDay); // (each area's own latest day; only needed when the day has started)
  const missing = day.length ? [...new Set(lastDay.filter((s) => mine(w, s, LA) && !have.has(String(s.area).toUpperCase())).map((s) => s.area))] : [];
  return { date, sections, prev, prior, codes: unlimited(w) ? null : w.codes, me: w.name, all: unlimited(w), missing, phones: phonesAll(), ...seenFor(w, [{ date, sections }]) };
}));

/** The Map tab (the user asked 2026-11-06): the day's crews the login may see, at their lineup address, for the map. */
lineupRouter.get("/map/:date", handle((req) => {
  const w = who(req); const date = String(req.params.date);
  if (!isDate(date)) throw new HttpError(400, "Pick a day");
  if (!mapsOn()) return { on: false };
  const day = sectionsOf(date), A = areasOf(w, day), mineSecs = day.filter((s) => sees(w, s, A)), areas = new Set(mineSecs.map((s) => String(s.area).toUpperCase()));
  const crews = lineupPoints(date).filter((c) => unlimited(w) || areas.has(String(c.area).toUpperCase()));
  if (crews.some((c) => c.waiting)) void geocodePermits(400, date); // new addresses: look them up now
  return { on: true, pass: tilePass(w.id), date, crews, total: mineSecs.reduce((t, s) => t + (s.crews as Crew[]).filter((c) => c.lv || c.foreman).length, 0) };
}));

/** A week of lineups (Monday to Sunday) for the calendar: each day's sections the login may see. */
lineupRouter.get("/week/:date", handle((req) => {
  const w = who(req); const date = String(req.params.date);
  if (!isDate(date)) throw new HttpError(400, "Pick a week");
  const wk = monday(date);
  const P = people(), days = Array.from({ length: 7 }, (_, i) => { const d = addDays(wk, i), all = sectionsOf(d, P), A = areasOf(w, all); return { date: d, sections: all.filter((s) => sees(w, s, A)) }; });
  // each crew's last filled-in row before Monday, for the calendar's "changed from the day before" on Monday
  const prior = priorRows(wk), keys = new Set(days.flatMap((d) => d.sections.flatMap((s) => s.crews.map(crewKey))));
  for (const k of Object.keys(prior)) if (!keys.has(k)) delete prior[k];
  for (const v of Object.values(prior)) freshNames([{ supers: [], crews: [v.crew] }], P);
  return { week: wk, days, prior, all: unlimited(w), ...seenFor(w, days) };
}));

const DETAIL = ["job", "type", "wtype", "address", "city", "size", "leak", "proj", "fcc", "start", "comp", "tieIn", "desc", "date", "newLeak"] as const;
const lvKey = (lv: string) => lv.toUpperCase().replace(/\s+/g, "");
/** For each crew, its most recent filled-in row before this day (looking back 30 days): keyed by LV #, and by the foreman's employee # (or name) for rows with no LV #. */
function priorRows(date: string) {
  const out: Record<string, { date: string; crew: Crew }> = {};
  const rows = db.prepare("SELECT date, crews FROM lineup_sections WHERE date < ? AND date >= ? ORDER BY date DESC, sort").all(date, addDays(date, -30)) as unknown as { date: string; crews: string }[];
  for (const r of rows) for (const c of JSON.parse(r.crews) as Crew[]) {
    if (!DETAIL.some((k) => c[k])) continue;
    if (/^(off|sod)$/i.test(String(c.address || "").trim())) continue; // an Off / Sod day: ↺ brings the last day the crew worked (the user, 2026-11-09)
    const k = crewKey(c); if (k && !out[k]) out[k] = { date: r.date, crew: c };
  }
  return out;
}

/** Start a day's lineup: every area, its superintendents and each crew's LV #, foreman and cell from the latest day before it, and each
 *  crew's job details (job #, address, city, type...) from the last day they were filled in (the user, 2026-11-06: "the crews are in there
 *  but the info is not"), so only what changed needs typing; changes are highlighted against the day before. With no earlier day, the
 *  crews come from the crew lineup on the Crews page. */
lineupRouter.post("/day/:date/start", handle((req) => {
  const w = who(req, true); const date = String(req.params.date);
  if (!isDate(date)) throw new HttpError(400, "Pick a day");
  const today = sectionsOf(date), have = new Set(today.map((s) => String(s.area).toUpperCase()));
  const prevSecs = latestByArea(date); // each area from the latest day that had it (not just the latest day: a Saturday with fewer areas)
  let src: { area: string; supers: Super[]; crews: Crew[]; from?: string }[];
  /* only the crews come over, never their jobs (the user asked 2026-11-09: "i dont want the info to flow over day to day, unless they hit
     that button... The foreman info can flow over but i want them to be forced to bring in the info from the day before"): each crew's
     LV #, foreman and phone; ↺ on a row (or "Fill empty rows from the day before") brings its job, address, leak and project */
  if (prevSecs.length) {
    src = prevSecs.map((s) => ({ area: s.area, supers: s.supers, from: s.from, crews: (s.crews as Crew[]).map((c) => cleanCrew({ lv: c.lv, foreman: c.foreman, emp: c.emp, cell: c.cell })) }));
  }
  else {
    const defs = db.prepare("SELECT d.code, d.area, d.foreman_name AS f, u.name AS m, u.external_id AS ext FROM crew_defs d LEFT JOIN users u ON u.id = d.user_id ORDER BY d.sort").all() as unknown as { code: string; area: string | null; f: string; m: string | null; ext: string | null }[];
    const by = new Map<string, Crew[]>(); for (const d of defs) { const a = d.area || ""; (by.get(a) ?? by.set(a, []).get(a)!).push(cleanCrew({ lv: d.code, foreman: d.m || d.f, emp: d.ext })); }
    src = [...by].map(([area, crews]) => ({ area, supers: [], crews }));
  }
  linkAll(src); const SA = areasOf(w, src); src = src.filter((s) => mine(w, s, SA));
  if (src.length && today.length) { src = src.filter((s) => !have.has(String(s.area).toUpperCase())); if (!src.length) throw new HttpError(409, "Every one of your areas is already in this day's lineup"); }
  if (!src.length) throw new HttpError(404, unlimited(w) ? "There is no earlier lineup or crew list to start from. Add an area by hand." : "You aren't listed as the superintendent on an earlier lineup. Add your area by hand, or ask the office to add you.");
  const ins = db.prepare("INSERT INTO lineup_sections (date, area, sort, supers, crews, updated_by) VALUES (?, ?, ?, ?, ?, ?)");
  const base = today.length ? ((db.prepare("SELECT MAX(sort) AS m FROM lineup_sections WHERE date = ?").get(date) as { m: number | null }).m ?? -1) + 1 : 0;
  db.exec("BEGIN"); try { src.forEach((s, i) => ins.run(date, s.area, base + i, JSON.stringify(s.supers), JSON.stringify(s.crews), w.name)); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, areas: src.length, crews: src.reduce((t, s) => t + s.crews.length, 0), from: src.map((s) => s.from || "").sort().pop() || null };
}));

lineupRouter.put("/day/:date/section/:sid", express.json({ limit: "1mb" }), handle((req) => {
  const w = who(req, true); const date = String(req.params.date), sid = String(req.params.sid);
  if (!isDate(date)) throw new HttpError(400, "Pick a day");
  const s = cleanSection(req.body), A = areasOf(w, sectionsOf(date)); linkAll([s]);
  const now = new Date().toISOString(); for (const c of s.crews) if (c.sub === "now") { c.sub = now; c.subBy = w.name; }
  // (no areas at all = no sections: the check-up, 2026-11-17; a section would otherwise make that area theirs for approvals and time fixes)
  if (!unlimited(w) && !A.has(s.area)) throw new HttpError(403, A.size ? `You can only use your own areas (${[...A].join(", ")})` : "You have no areas on the Lineup yet. Ask the office to give you your areas.");
  rememberPhones([s], w.name);
  if (sid === "new") {
    keepSelf(w, s);
    const sort = Number.isInteger(req.body?.sort) ? req.body.sort : ((db.prepare("SELECT MAX(sort) AS m FROM lineup_sections WHERE date = ?").get(date) as { m: number | null }).m ?? -1) + 1;
    const r = db.prepare("INSERT INTO lineup_sections (date, area, sort, supers, crews, updated_by) VALUES (?, ?, ?, ?, ?, ?)").run(date, s.area, sort, JSON.stringify(s.supers), JSON.stringify(s.crews), w.name);
    return { ok: true, id: Number(r.lastInsertRowid), crews: s.crews };
  }
  const old = db.prepare("SELECT area, supers, crews FROM lineup_sections WHERE id = ? AND date = ?").get(Number(sid), date) as { area: string; supers: string; crews: string } | undefined;
  if (!old) throw new HttpError(404, "That section was removed. Refresh the page.");
  if (!mine(w, old, A)) throw new HttpError(403, "You can only change your own areas");
  db.prepare("UPDATE lineup_sections SET area = ?, supers = ?, crews = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(s.area, JSON.stringify(s.supers), JSON.stringify(s.crews), w.name, Number(sid));
  keepMySeen(w.id, date, JSON.parse(old.crews) as Crew[], s.crews);
  return { ok: true, id: Number(sid), crews: s.crews };
}));

lineupRouter.delete("/day/:date/section/:sid", handle((req) => {
  const w = who(req, true);
  const old = db.prepare("SELECT area, supers FROM lineup_sections WHERE id = ? AND date = ?").get(Number(req.params.sid), String(req.params.date)) as { area: string; supers: string } | undefined;
  if (!old) return { ok: true };
  if (!mine(w, old, areasOf(w, sectionsOf(String(req.params.date))))) throw new HttpError(403, "You can only change your own areas");
  db.prepare("DELETE FROM lineup_sections WHERE id = ?").run(Number(req.params.sid));
  return { ok: true };
}));

/** Start a day from another day's lineup (only into an empty day; a login limited to job codes copies only its own areas). */
lineupRouter.post("/day/:date/copy", express.json(), handle((req) => {
  const w = who(req, true); const date = String(req.params.date), from = String(req.body?.from ?? "");
  if (!isDate(date) || !isDate(from)) throw new HttpError(400, "Pick the days");
  const today = sectionsOf(date); if (today.some((s) => mine(w, s, areasOf(w, today)))) throw new HttpError(409, "This day already has your lineup");
  const fromDay = linkAll(sectionsOf(from)), FA = areasOf(w, fromDay);
  const src = fromDay.filter((s) => mine(w, s, FA)).map((s) => ({ ...s, crews: (s.crews as Crew[]).map((c) => { const { sub, subBy, ...rest } = c; return rest; }) }));
  const ins = db.prepare("INSERT INTO lineup_sections (date, area, sort, supers, crews, updated_by) VALUES (?, ?, ?, ?, ?, ?)");
  db.exec("BEGIN"); try { for (const s of src) ins.run(date, s.area, s.sort, JSON.stringify(s.supers), JSON.stringify(s.crews), w.name); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, copied: src.length };
}));

/* ---- bore rigs: one grid per rig per week: Projects and Leak 1-5, Monday to Saturday ---- */
export const BORE_ROWS = ["Projects", "Leak 1", "Leak 2", "Leak 3", "Leak 4", "Leak 5"];
const cleanCells = (c: any) => BORE_ROWS.map((_, i) => Array.from({ length: 6 }, (_, d) => str(c?.[i]?.[d], 300)));
lineupRouter.get("/bore/:week", handle((req) => {
  who(req); const week = String(req.params.week); if (!isDate(week)) throw new HttpError(400, "Pick a week");
  const wk = monday(week);
  const rows = db.prepare("SELECT id, name, sort, cells, updated_by AS by, updated_at AS at FROM lineup_bore WHERE week = ? ORDER BY sort, id").all(wk) as unknown as { id: number; name: string; sort: number; cells: string; by: string; at: string }[];
  const prev = db.prepare("SELECT MAX(week) AS w FROM lineup_bore WHERE week < ?").get(wk) as { w: string | null };
  return { week: wk, rows: BORE_ROWS, rigs: rows.map((r) => ({ ...r, cells: JSON.parse(r.cells) })), prev: prev.w };
}));
lineupRouter.put("/bore/:week/:rid", express.json({ limit: "1mb" }), handle((req) => {
  const w = who(req, true); if (!unlimited(w) && !w.codes.includes("DRL")) throw new HttpError(403, "Bore rigs are for the Drilling area (DRL)");
  const week = String(req.params.week); if (!isDate(week)) throw new HttpError(400, "Pick a week");
  const wk = monday(week), name = str(req.body?.name, 120), cells = JSON.stringify(cleanCells(req.body?.cells));
  if (req.params.rid === "new") {
    const sort = ((db.prepare("SELECT MAX(sort) AS m FROM lineup_bore WHERE week = ?").get(wk) as { m: number | null }).m ?? -1) + 1;
    return { ok: true, id: Number(db.prepare("INSERT INTO lineup_bore (week, name, sort, cells, updated_by) VALUES (?, ?, ?, ?, ?)").run(wk, name, sort, cells, w.name).lastInsertRowid) };
  }
  const r = db.prepare("UPDATE lineup_bore SET name = ?, cells = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ? AND week = ?").run(name, cells, w.name, Number(req.params.rid), wk);
  if (!r.changes) throw new HttpError(404, "That rig was removed. Refresh the page.");
  return { ok: true, id: Number(req.params.rid) };
}));
lineupRouter.delete("/bore/:week/:rid", handle((req) => {
  const w = who(req, true); if (!unlimited(w) && !w.codes.includes("DRL")) throw new HttpError(403, "Bore rigs are for the Drilling area (DRL)");
  db.prepare("DELETE FROM lineup_bore WHERE id = ? AND week = ?").run(Number(req.params.rid), monday(String(req.params.week)));
  return { ok: true };
}));
/** Start a week's rigs from another week (names only, empty grids). */
lineupRouter.post("/bore/:week/copy", express.json(), handle((req) => {
  const w = who(req, true); const wk = monday(String(req.params.week)), from = String(req.body?.from ?? "");
  if (!isDate(from)) throw new HttpError(400, "Pick the week");
  if ((db.prepare("SELECT COUNT(*) AS n FROM lineup_bore WHERE week = ?").get(wk) as { n: number }).n) throw new HttpError(409, "This week already has rigs");
  const src = db.prepare("SELECT name, sort FROM lineup_bore WHERE week = ? ORDER BY sort, id").all(monday(from)) as unknown as { name: string; sort: number }[];
  const ins = db.prepare("INSERT INTO lineup_bore (week, name, sort, cells, updated_by) VALUES (?, ?, ?, ?, ?)");
  for (const s of src) ins.run(wk, s.name, s.sort, JSON.stringify(cleanCells([])), w.name);
  return { ok: true, copied: src.length };
}));

/* ---- Excel: load a lineup workbook into a week, and download a week in the same layout ---- */
const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const HEAD: Record<string, (typeof CREW_FIELDS)[number]> = {
  "lv #": "lv", "lv": "lv", foreman: "foreman", "cell #": "cell", cell: "cell", address: "address", city: "city", "leak #": "leak", "proj #": "proj",
  "leak #/ proj. #": "leak", fcc: "fcc", "desc. (optional)": "desc", desc: "desc", date: "date", "new leak? y/n": "newLeak",
  "phone #": "cell", phone: "cell", "job#": "job", "job #": "job", type: "type", "work type": "wtype", "crew size": "size", "atmos fcc": "fcc",
  "atmos project #": "proj", "atmos proj #": "proj", "start date": "start", "comp. date": "comp", "comp date": "comp", "completion date": "comp", "tie-in": "tieIn", "tie in": "tieIn", "tie-in? y/n": "tieIn", "tie-in y/n": "tieIn",
};
/** a column heading to its field: the exact names above, else by its words ("Job Address", "Street", "Town", "Cell Phone"...) */
const HEAD_LIKE: [RegExp, (typeof CREW_FIELDS)[number]][] = [
  [/new\s*leak/, "newLeak"], [/tie\s*-?\s*in/, "tieIn"], [/work\s*type/, "wtype"], [/fcc/, "fcc"], [/proj/, "proj"], [/leak/, "leak"], [/start/, "start"], [/comp/, "comp"],
  [/address|street|location/, "address"], [/city|town/, "city"], [/phone|cell/, "cell"], [/foreman/, "foreman"], [/^lv\b/, "lv"], [/job/, "job"], [/crew\s*size|size/, "size"],
  [/type/, "type"], [/desc/, "desc"], [/date/, "date"],
];
const headOf = (v: unknown) => { const h = String(v ?? "").trim().toLowerCase().replace(/\s+/g, " "); if (!h) return null; return HEAD[h] ?? HEAD_LIKE.find(([re]) => re.test(h))?.[1] ?? null; };
function excelDate(v: unknown): string {
  if (v instanceof Date && !isNaN(+v)) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
  if (typeof v === "number" && v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
  const m = String(v ?? "").match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/); if (m) return `${m[3].length === 2 ? "20" + m[3] : m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  return "";
}
function readDaySheet(ws: XLSX.WorkSheet) {
  const rows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, blankrows: false, defval: null, raw: true });
  const hi = rows.findIndex((r) => r.some((v) => /^lv\s*#?$/i.test(String(v ?? "").trim())));
  if (hi < 0) return [];
  const cols = rows[hi].map(headOf); // the first column of each field wins
  cols.forEach((k, i) => { if (k && cols.indexOf(k) !== i) cols[i] = null; });
  const sections: ReturnType<typeof cleanSection>[] = [];
  let cur: ReturnType<typeof cleanSection> | null = null;
  for (const r of rows.slice(hi + 1)) {
    const a = str(r[0]), b = str(r[1]), c = str(r[2]);
    const sec = a.toUpperCase().match(/^([A-Z]+\d*)\s*:$/);
    if (sec) {
      if (!cur || cur.crews.length || cur.area !== sec[1]) { cur = { area: sec[1], supers: [], crews: [] }; sections.push(cur); }
      if ((b || c) && !cur.supers.some((s: Super) => s.name === b)) cur.supers.push({ name: b, cell: c });
      continue;
    }
    if (!r.some((v) => str(v))) continue;
    if (/^lv\s*#?$/i.test(a) || /^foreman$/i.test(b)) continue; // the header row repeated further down
    const crew: any = {}; cols.forEach((k, i) => { if (k) crew[k] = DATE_FIELDS.has(k) ? excelDate(r[i]) : str(r[i]); });
    crew.lv = crew.lv ? crew.lv.toUpperCase().replace(/\s+/g, "") : "";
    if (!cur) { cur = { area: "", supers: [], crews: [] }; sections.push(cur); }
    cur.crews.push(cleanCrew(crew));
  }
  return sections;
}
function readBoreSheet(ws: XLSX.WorkSheet) {
  const rows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, blankrows: false, defval: null, raw: false });
  const rigs: { name: string; cells: string[][] }[] = []; let cur: { name: string; cells: string[][] } | null = null;
  for (const r of rows) {
    const a = str(r[0]), b = str(r[1]);
    if (!a && /week of/i.test(b)) { cur = { name: b.replace(/^week of\s*[\d.\/-]+\s*-\s*/i, "").trim(), cells: cleanCells([]) }; rigs.push(cur); continue; }
    if (!cur) continue;
    const i = BORE_ROWS.findIndex((x) => x.toLowerCase() === a.toLowerCase()); if (i < 0) continue;
    for (let d = 0; d < 6; d++) cur.cells[i][d] = str(r[d + 1], 300);
  }
  return rigs;
}
lineupRouter.post("/import", express.raw({ type: () => true, limit: "20mb" }), handle((req) => {
  const w = who(req, true); if (!unlimited(w)) throw new HttpError(403, "Loading a workbook needs a login that sees every company");
  const week = String(req.query.week ?? ""); if (!isDate(week)) throw new HttpError(400, "Pick the week (its Monday)");
  const wk = monday(week);
  let wb: XLSX.WorkBook; try { wb = XLSX.read(req.body as Buffer, { type: "buffer", cellDates: true }); } catch { throw new HttpError(400, "That file could not be read as Excel"); }
  const days: { date: string; sheet: string; sections: ReturnType<typeof cleanSection>[] }[] = [];
  for (const sn of wb.SheetNames) { const i = DAYS.indexOf(sn.trim().toLowerCase()); if (i >= 0) { const s = readDaySheet(wb.Sheets[sn]); if (s.length) days.push({ date: addDays(wk, i), sheet: sn, sections: s }); } }
  const boreName = wb.SheetNames.find((n) => /^bore$/i.test(n.trim())), rigs = boreName ? readBoreSheet(wb.Sheets[boreName]) : [];
  if (!days.length && !rigs.length) throw new HttpError(400, "No Monday to Sunday sheets with an LV # column, and no Bore sheet, in that file");
  const P = people(); for (const d of days) linkAll(d.sections, P);
  /* the user asked 2026-11-05: pick which days of the file to load (?days=2026-11-02,2026-11-04; default every day in it), and keep the
     crews already entered (?keep=1): a day that has a lineup then only gets the file's crews it doesn't have yet (by LV #, or foreman with
     no LV #), added to the same area (or a new area); every crew and superintendent already entered stays exactly as it is. */
  const pick = typeof req.query.days === "string" && req.query.days ? new Set(String(req.query.days).split(",").filter(isDate)) : null;
  const keep = req.query.keep === "1", withBore = req.query.bore !== "0";
  const keysOf = (secs: { crews: Crew[] }[]) => new Set(secs.flatMap((s) => s.crews.map(crewKey)).filter(Boolean));
  const summary = { week: wk, rigs: rigs.length, rigsHave: (db.prepare("SELECT COUNT(*) AS n FROM lineup_bore WHERE week = ?").get(wk) as { n: number }).n,
    days: days.map((d) => { const old = sectionsOf(d.date), have = keysOf(old), file = d.sections.flatMap((s) => s.crews as Crew[]).filter((c) => crewKey(c));
      return { date: d.date, sheet: d.sheet, sections: d.sections.length, crews: d.sections.reduce((t, s) => t + s.crews.length, 0), replaces: old.length,
        haveCrews: have.size, already: file.filter((c) => have.has(crewKey(c))).length }; }) };
  const named = days.flatMap((d) => d.sections.flatMap((s) => [...(s.supers as Super[]).map((p) => ({ name: p.name, emp: p.emp })), ...(s.crews as Crew[]).filter((c) => c.foreman).map((c) => ({ name: c.foreman, emp: c.emp }))]));
  const unmatched = [...new Set(named.filter((x) => x.name && !x.emp).map((x) => x.name))].sort();
  Object.assign(summary, { people: new Set(named.filter((x) => x.emp).map((x) => x.emp)).size, unmatched });
  if (req.query.dry === "1") return { dry: true, ...summary };
  const load = days.filter((d) => !pick || pick.has(d.date));
  if (!load.length && !(withBore && rigs.length)) throw new HttpError(400, "Pick at least one day to load");
  let added = 0, kept = 0, filled = 0;
  db.exec("BEGIN");
  try {
    const ins = db.prepare("INSERT INTO lineup_sections (date, area, sort, supers, crews, updated_by) VALUES (?, ?, ?, ?, ?, ?)");
    const upd = db.prepare("UPDATE lineup_sections SET crews = ?, supers = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?");
    for (const d of load) {
      const old = sectionsOf(d.date);
      if (!keep || !old.length) { // replace the day (or fill an empty one)
        db.prepare("DELETE FROM lineup_sections WHERE date = ?").run(d.date);
        d.sections.forEach((s, i) => ins.run(d.date, s.area, i, JSON.stringify(s.supers), JSON.stringify(s.crews), w.name)); added += d.sections.reduce((t, s) => t + s.crews.length, 0);
        continue;
      }
      const have = keysOf(old); let sort = Math.max(-1, ...old.map((s) => s.sort)) + 1;
      /* a crew already entered keeps everything typed in, and its blank boxes are filled in from the file (the user, 2026-11-06: "I loaded
         the spreadsheet from Excel and it won't load the addresses": the crews had been started with only LV # and foreman) */
      const byKey = new Map<string, { sec: (typeof old)[number]; crew: Crew }>(); for (const o of old) for (const c of o.crews as Crew[]) { const k = crewKey(c); if (k && !byKey.has(k)) byKey.set(k, { sec: o, crew: c }); }
      const changed = new Set<(typeof old)[number]>();
      for (const s of d.sections) for (const c of s.crews as Crew[]) {
        const at = byKey.get(crewKey(c)); if (!at) continue; let any = false;
        for (const k of CREW_FIELDS) if (k !== "lv" && k !== "foreman" && !at.crew[k] && c[k]) { (at.crew as any)[k] = c[k]; any = true; }
        if (!at.crew.emp && c.emp) at.crew.emp = c.emp;
        if (any) { filled++; changed.add(at.sec); }
      }
      for (const o of changed) upd.run(JSON.stringify(o.crews), JSON.stringify(o.supers), w.name, o.id);
      for (const s of d.sections) {
        const fresh = (s.crews as Crew[]).filter((c) => { const k = crewKey(c); if (k && have.has(k)) { kept++; return false; } if (k) have.add(k); return true; });
        if (!fresh.length) continue;
        const into = old.find((o) => String(o.area).toUpperCase() === String(s.area).toUpperCase());
        if (into) { into.crews.push(...fresh); upd.run(JSON.stringify(into.crews), JSON.stringify(into.supers.length ? into.supers : s.supers), w.name, into.id); }
        else { ins.run(d.date, s.area, sort++, JSON.stringify(s.supers), JSON.stringify(fresh), w.name); }
        added += fresh.length;
      }
    }
    if (withBore && rigs.length) {
      const ib = db.prepare("INSERT INTO lineup_bore (week, name, sort, cells, updated_by) VALUES (?, ?, ?, ?, ?)");
      if (!keep) { db.prepare("DELETE FROM lineup_bore WHERE week = ?").run(wk); rigs.forEach((r, i) => ib.run(wk, r.name, i, JSON.stringify(r.cells), w.name)); }
      else { // keep the rigs already entered: only add the ones the week doesn't have
        const names = new Set((db.prepare("SELECT name FROM lineup_bore WHERE week = ?").all(wk) as { name: string }[]).map((r) => r.name.trim().toLowerCase()));
        let sort = ((db.prepare("SELECT MAX(sort) AS m FROM lineup_bore WHERE week = ?").get(wk) as { m: number | null }).m ?? -1) + 1;
        for (const r of rigs) if (!names.has(r.name.trim().toLowerCase())) ib.run(wk, r.name, sort++, JSON.stringify(r.cells), w.name);
      }
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, ...summary, loaded: load.map((d) => d.date), added, kept, filled };
}));

lineupRouter.get("/export", (req, res) => {
  try {
    who(req); const week = String(req.query.week ?? ""); if (!isDate(week)) throw new HttpError(400, "Pick a week");
    const P = people(), wk = monday(week), wb = XLSX.utils.book_new(), md = (iso: string) => `${+iso.slice(5, 7)}/${+iso.slice(8)}/${iso.slice(0, 4)}`;
    const heads = ["LV #", "Foreman", "Phone #", "Job #", "Type", "Work Type", "City", "Address", "Crew Size", "Atmos FCC", "Atmos Project #", "Start Date", "Comp. Date", "Tie-In", "Leak #", "Desc. (optional)", "Date"]; // (New Leak? Y/N taken off: the owner, 2026-12-01)
    DAYS.forEach((dn, i) => {
      const date = addDays(wk, i), aoa: (string | null)[][] = [[null, null, null, `${dn.toUpperCase()} ${md(date)}`], [], heads];
      for (const s of sectionsOf(date, P)) {
        (s.supers.length ? s.supers : [{ name: "", cell: "" }]).forEach((p: Super) => aoa.push([s.area ? s.area + ":" : "", p.name, p.cell]));
        for (const c of s.crews as Crew[]) aoa.push([c.lv, c.foreman, c.cell, c.job, c.type, c.wtype, c.city, c.address, c.size, c.fcc, c.proj, c.start ? md(c.start) : "", c.comp ? md(c.comp) : "", c.tieIn, c.leak, c.desc, c.date ? md(c.date) : ""]);
        aoa.push([]);
      }
      const ws = XLSX.utils.aoa_to_sheet(aoa); ws["!cols"] = [10, 22, 14, 10, 7, 20, 14, 30, 8, 16, 14, 11, 11, 7, 10, 18, 11].map((wch) => ({ wch }));
      XLSX.utils.book_append_sheet(wb, ws, dn[0].toUpperCase() + dn.slice(1));
    });
    const rigs = db.prepare("SELECT name, cells FROM lineup_bore WHERE week = ? ORDER BY sort, id").all(wk) as unknown as { name: string; cells: string }[];
    const ba: (string | null)[][] = [];
    for (const r of rigs) { const cells = JSON.parse(r.cells) as string[][]; ba.push([null, `Week of ${+wk.slice(5, 7)}.${+wk.slice(8)} - ${r.name}`], ["", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]); BORE_ROWS.forEach((lbl, i) => ba.push([lbl, ...cells[i]])); ba.push([]); }
    const bws = XLSX.utils.aoa_to_sheet(ba.length ? ba : [["No bore rigs this week"]]); bws["!cols"] = [10, 34, 34, 34, 34, 34, 34].map((wch) => ({ wch }));
    XLSX.utils.book_append_sheet(wb, bws, "Bore");
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename=lineup-week-of-${wk}.xlsx`);
    res.send(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer);
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
});

/** Lineups saved before people were kept by employee number: link each foreman and superintendent to their employee # (run at start;
 *  rows already linked, or with no match, are left as they are). */
function linkSaved() {
  const rows = db.prepare("SELECT id, supers, crews FROM lineup_sections").all() as unknown as { id: number; supers: string; crews: string }[];
  if (!rows.length) return;
  const P = people(), upd = db.prepare("UPDATE lineup_sections SET supers = ?, crews = ? WHERE id = ?");
  let n = 0;
  db.exec("BEGIN");
  try {
    for (const r of rows) {
      const s = { supers: JSON.parse(r.supers) as Super[], crews: JSON.parse(r.crews) as Crew[] };
      if (!s.supers.some((p) => p.name && !p.emp) && !s.crews.some((c) => c.foreman && !c.emp)) continue;
      linkAll([s], P); const a = JSON.stringify(s.supers), b = JSON.stringify(s.crews);
      if (a !== r.supers || b !== r.crews) { upd.run(a, b, r.id); n++; }
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); console.error("Linking lineup people failed", e); return; }
  if (n) console.log(`Lineup: linked people to employee numbers in ${n} sections`);
}
linkSaved();

/*
  Phone numbers (the user asked 2026-11-05): the phone typed for a foreman (or a superintendent) is remembered for that person, by
  employee # (or name when there's none), and filled in the next time they're put on a lineup with the phone box empty. The latest
  number typed wins; clearing the box doesn't forget it. At first start, the phones already on saved lineups are remembered, oldest first.
*/
db.exec(`CREATE TABLE IF NOT EXISTS lineup_phones (who TEXT PRIMARY KEY, name TEXT, phone TEXT NOT NULL, by TEXT, at TEXT NOT NULL DEFAULT (datetime('now')))`);
const phoneKey = (emp: string | undefined, name: string) => (emp ? "e:" + emp : name ? "n:" + name.replace(/\s+/g, " ").trim().toLowerCase() : "");
function rememberPhones(secs: { supers: Super[]; crews: Crew[] }[], by: string) {
  const put = db.prepare("INSERT INTO lineup_phones (who, name, phone, by) VALUES (?, ?, ?, ?) ON CONFLICT(who) DO UPDATE SET name = excluded.name, phone = excluded.phone, by = excluded.by, at = datetime('now') WHERE lineup_phones.phone <> excluded.phone");
  for (const s of secs) for (const [emp, name, phone] of [...s.crews.map((c) => [c.emp, c.foreman, c.cell] as const), ...s.supers.map((p) => [p.emp, p.name, p.cell] as const)]) {
    const k = phoneKey(emp, String(name || "")), ph = String(phone || "").trim(); if (k && ph) put.run(k, String(name || "").slice(0, 120), ph.slice(0, 40), by);
  }
}
/** every remembered phone (who -> phone): small (one row per foreman and superintendent), and a row can be given anyone */
const phonesAll = () => Object.fromEntries((db.prepare("SELECT who, phone FROM lineup_phones").all() as { who: string; phone: string }[]).map((r) => [r.who, r.phone]));

/** A login's areas for other pages (Permits): its job codes, plus the areas it was listed as a superintendent on in the last 30 days. */
export function lineupAreas(w: Who): Set<string> {
  const rows = db.prepare("SELECT area, supers FROM lineup_sections WHERE date >= ?").all(addDays(centralToday(), -30)) as unknown as { area: string; supers: string }[];
  return new Set([...w.codes.map((c) => c.toUpperCase()), ...w.areas, ...rows.filter((r) => r.area && (JSON.parse(r.supers) as Super[]).some((p) => isMe(w, p))).map((r) => r.area.toUpperCase())]);
}
/** Where each address was last on the lineup (last 90 days): the day, the crew and its area, by street address. */
export function lineupSeen(): Map<string, { date: string; lv: string; foreman: string; area: string }> {
  const out = new Map<string, { date: string; lv: string; foreman: string; area: string }>();
  const rows = db.prepare("SELECT date, area, crews FROM lineup_sections WHERE date >= ? ORDER BY date").all(addDays(centralToday(), -90)) as unknown as { date: string; area: string; crews: string }[];
  for (const r of rows) for (const c of JSON.parse(r.crews) as Crew[]) { const k = addrKey(c.address); if (k && /\d/.test(k)) out.set(k, { date: r.date, lv: c.lv, foreman: c.foreman, area: r.area }); }
  return out;
}
/** The area a city's crews are nearly always in on the lineup (at least 3 crews, 75% of them in one area), by city name. */
export function lineupCityAreas(): Map<string, string> {
  const by = new Map<string, Map<string, number>>();
  for (const r of db.prepare("SELECT area, crews FROM lineup_sections WHERE area <> '' AND date >= ?").all(addDays(centralToday(), -180)) as unknown as { area: string; crews: string }[])
    for (const c of JSON.parse(r.crews) as Crew[]) { const k = cityName(c.city).toLowerCase(); if (!k) continue; const m = by.get(k) ?? by.set(k, new Map()).get(k)!; m.set(r.area.toUpperCase(), (m.get(r.area.toUpperCase()) ?? 0) + 1); }
  const out = new Map<string, string>();
  for (const [c, m] of by) { const tot = [...m.values()].reduce((a, b) => a + b, 0), [a, n] = [...m].sort((x, y) => y[1] - x[1])[0]; if (tot >= 3 && n / tot >= 0.75) out.set(c, a); }
  return out;
}

/*
  Seen ticks (the owner, 2026-12-01: "for the review side, specifically myself and brett dupes, I want like a checkbox type situation that allows
  us to notate which ones weve already seen"; answers: on the Daily lineup and the Calendar, each person's own ticks, a line changed after it was
  ticked shows unseen again). One row per reviewer, day and crew (its LV #, or foreman), with a fingerprint of the crew's line as it was when
  ticked: the line differs now = "changed since you saw it". Who: the Architect and the logins in meta lineup_seen_users (Logins > Given just
  to them; Brett Dupes added once by name). They still need the Lineup page, and tick only crews they can see there.
*/
db.exec(`CREATE TABLE IF NOT EXISTS lineup_seen (user_id INTEGER NOT NULL, date TEXT NOT NULL, crew_key TEXT NOT NULL, sig TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (user_id, date, crew_key))`);
const metaGet = (k: string) => (db.prepare("SELECT value FROM meta WHERE key = ?").get(k) as { value: string } | undefined)?.value;
const metaSet = (k: string, v: unknown) => db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(k, JSON.stringify(v));
export const lineupSeenUsers = (): number[] => { try { const v = JSON.parse(metaGet("lineup_seen_users") || "[]"); return Array.isArray(v) ? v.map(Number) : []; } catch { return []; } };
export const setLineupSeenUsers = (ids: number[]) => metaSet("lineup_seen_users", [...new Set(ids)]);
export const reviewsLineup = (uid: number) => isArchitect(uid) || lineupSeenUsers().includes(uid);
/* given once by name (meta lineup_seen_added:<name>, logged); tried again at each start until the login is found. Only a login someone
   signs in with (two-step on or a Microsoft sign-in), never a plain employee record with the same name. */
(function giveSeen() {
  for (const g of [{ name: "brett dupes", why: "the owner asked for Brett Dupes and themself to tick the lineup lines they've seen" }]) {
    const key = `lineup_seen_added:${g.name}`; if (metaGet(key)) continue;
    const ids = (db.prepare(`SELECT id FROM users WHERE lower(trim(name)) = ? AND active = 1 AND merged_into IS NULL AND COALESCE(login_off, 0) = 0
      AND (COALESCE(mfa_on, 0) = 1 OR COALESCE(ms_email, '') <> '')`).all(g.name) as { id: number }[]).map((r) => r.id);
    if (ids.length !== 1) { console.log(ids.length ? `Lineup seen ticks: ${ids.length} logins named ${g.name}; none given (ask the owner which)` : `Lineup seen ticks: no login named ${g.name} yet (tried again at the next start)`); continue; }
    const now = lineupSeenUsers(); setLineupSeenUsers([...now, ...ids]); metaSet(key, { at: new Date().toISOString(), ids });
    if (!now.includes(ids[0])) logAccess({ id: 0, name: "Dashboard" }, ids[0], "Lineup seen ticks", `Can tick the Lineup lines they've seen (${g.why})`);
  }
})();
/** the line as the reviewer saw it: every box of the crew's row (not when it was submitted: that changes nothing on the line) */
const crewSig = (c: Crew) => createHash("sha1").update(JSON.stringify([...CREW_FIELDS.map((k) => String(c[k] ?? "")), String(c.emp ?? "")])).digest("hex").slice(0, 16);
type SeenMark = { me?: { at: string; changed: boolean }; others: { name: string; at: string; changed: boolean }[] };
/** For a reviewer: { reviewer: true, seen: { date: { crewKey: SeenMark } } } for the days and sections given (already held to what they see). */
function seenFor(w: Who, days: { date: string; sections: { crews: Crew[] }[] }[]) {
  if (!reviewsLineup(w.id) || !days.length) return {};
  const ds = days.map((d) => d.date), rows = db.prepare(`SELECT s.user_id, s.date, s.crew_key, s.sig, s.at, u.name FROM lineup_seen s LEFT JOIN users u ON u.id = s.user_id
    WHERE s.date >= ? AND s.date <= ?`).all(ds[0], ds[ds.length - 1]) as unknown as { user_id: number; date: string; crew_key: string; sig: string; at: string; name: string | null }[];
  const given = new Set(lineupSeenUsers()), now = new Map<string, string>();
  for (const d of days) for (const s of d.sections) for (const c of s.crews) { const k = crewKey(c); if (k && !now.has(d.date + "|" + k)) now.set(d.date + "|" + k, crewSig(c)); }
  const seen: Record<string, Record<string, SeenMark>> = {};
  for (const r of rows) {
    const cur = now.get(r.date + "|" + r.crew_key); if (cur == null) continue; // a crew this login doesn't see (or no longer on the day)
    if (r.user_id !== w.id && !given.has(r.user_id) && !isArchitect(r.user_id)) continue; // someone whose tick was taken away
    const m = ((seen[r.date] ??= {})[r.crew_key] ??= { others: [] }), x = { at: r.at, changed: r.sig !== cur };
    if (r.user_id === w.id) m.me = x; else m.others.push({ name: r.name || "Someone", ...x });
  }
  return { reviewer: true, seen };
}
/** A reviewer changing a line they had seen (and that hadn't changed since) keeps it seen: their own change isn't news to them. */
function keepMySeen(uid: number, date: string, before: Crew[], after: Crew[]) {
  const mine = db.prepare("SELECT crew_key, sig FROM lineup_seen WHERE user_id = ? AND date = ?").all(uid, date) as { crew_key: string; sig: string }[]; if (!mine.length) return;
  const P = people(), sigs = (cs: Crew[]) => { const m = new Map<string, string>(); for (const c of freshNames([{ supers: [], crews: cs.map((x) => ({ ...x })) }], P)[0].crews) { const k = crewKey(c); if (k && !m.has(k)) m.set(k, crewSig(c)); } return m; };
  const was = sigs(before), now = sigs(after), upd = db.prepare("UPDATE lineup_seen SET sig = ? WHERE user_id = ? AND date = ? AND crew_key = ?");
  for (const r of mine) { const n = now.get(r.crew_key); if (n && was.get(r.crew_key) === r.sig && n !== r.sig) upd.run(n, uid, date, r.crew_key); }
}
/** Tick or untick a line: body { date, key, on }. The line must be one this login sees on the Lineup that day. */
lineupRouter.put("/seen", express.json(), handle((req) => {
  const w = who(req); const date = String(req.body?.date ?? ""), key = str(req.body?.key, 120), on = req.body?.on === true;
  if (!reviewsLineup(w.id)) throw new HttpError(403, "Ticking lineup lines as seen is only for the people it was given to");
  if (!isDate(date) || !key) throw new HttpError(400, "Pick a line");
  if (!on) { db.prepare("DELETE FROM lineup_seen WHERE user_id = ? AND date = ? AND crew_key = ?").run(w.id, date, key); return { ok: true, date, key, mark: null }; }
  const day = sectionsOf(date, people()), A = areasOf(w, day), c = day.filter((s) => sees(w, s, A)).flatMap((s) => s.crews as Crew[]).find((x) => crewKey(x) === key);
  if (!c) throw new HttpError(404, "That line isn't on the lineup any more. Refresh the page.");
  db.prepare("INSERT INTO lineup_seen (user_id, date, crew_key, sig) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, date, crew_key) DO UPDATE SET sig = excluded.sig, at = datetime('now')").run(w.id, date, key, crewSig(c));
  return { ok: true, date, key, mark: { at: new Date().toISOString().replace("T", " ").slice(0, 19), changed: false } };
}));
