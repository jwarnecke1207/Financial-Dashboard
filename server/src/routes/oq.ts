import { rosterCrewOf } from "./crewRoster";
import { syncIsnQuiet } from "../isnSync";
import express, { Router, Request } from "express";
import * as XLSX from "xlsx";
import { db } from "../db";
import { whoIs, positionsOf, splitAreas, Who, can, deniedMessage, Level } from "../access";
import { isIsnExport, importIsn, taskData, taskLog, setRole, setPosMerge, setRankTasks, reprintDone, setCustomTask, setPersonTasks, TaskError } from "../oqIsn";
import { HttpError } from "../shared";
import { incoming, setDate, openEdits, listRef, LIST_DATES, PERSON_DATES } from "../oqEdits";

/*
  OQs (the OQs company's pages): operator qualifications, from the OQ Department's "Bobcat Master OQ Tracker" workbook. The workbook stays
  the master for now (the user, 2026-11-04): each upload of it updates the dashboard. Dates can be typed on the dashboard (2026-11-20, src/oqEdits.ts):
  they stay through later uploads unless an upload has a later date.
  - Master (Bobcat people) and Poly (Poly people): one row per person, ID numbers (ISN, EWN, NCCER, Veriforce) and the soonest expiration
    for each customer (Atmos, Enterprise, ETC, OneOK; Poly also Fusion). People are matched to Employees by employee number. An upload
    adds and updates; someone who drops off the workbook is kept, marked as not on the latest one. Every change an upload makes to a
    person (a renewed date, a new EWN ID) is kept in oq_changes.
  - Evaluations, Orientations, Atmos / Poly New Hires and Schedule: small working lists, replaced whole by each upload.
  - Matrix: the OQ tasks each customer requires for each role, kept as read (meta oq_matrix).
  The workbook's Dashboard, Contracting Exp. and Poly Exp. tabs are formulas over these, so the pages work them out instead; Crew Lists
  isn't read (crews come from the Crews page).
  Admins only for now (the user asked, 2026-11-04). Later: superintendents and foremen get their own people's dates on Home.
*/
db.exec(`
  CREATE TABLE IF NOT EXISTS oq_people (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pkey TEXT NOT NULL UNIQUE,       -- the employee # (or n:<list>:<name> for someone with none)
    list TEXT NOT NULL,              -- Bobcat (the Master tab) or Poly
    name TEXT NOT NULL, emp_no TEXT, title TEXT, phone TEXT,
    isn TEXT, ewn TEXT, nccer TEXT, veriforce TEXT,
    atmos TEXT, enterprise TEXT, etc TEXT, oneok TEXT, fusion TEXT,  -- soonest expiration for each customer, YYYY-MM-DD
    contacted INTEGER NOT NULL DEFAULT 0, evals_ready INTEGER, isn_photo INTEGER, notes TEXT,
    in_sheet INTEGER NOT NULL DEFAULT 1,  -- 0: not on the latest upload
    created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS oq_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person_id INTEGER NOT NULL,
    field TEXT NOT NULL, before TEXT, after TEXT,
    by TEXT, at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_oq_changes_person ON oq_changes(person_id, id);
  CREATE TABLE IF NOT EXISTS oq_lists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,              -- evals, orient, hires, sched
    emp_no TEXT, name TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}',
    sort INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS oq_imports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL DEFAULT (datetime('now')), by TEXT, file TEXT,
    summary TEXT NOT NULL DEFAULT '{}'
  );
`);

export const oqRouter = Router();

const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError || e instanceof TaskError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
/** the OQs page (Logins): View opens every OQ page; Change also loads the workbook and ISN exports and sets the Matrix roles (2026-11-05;
    before that, admins only). OQ data isn't held to a company. */
const admin = (req: Request, level: Level = "view"): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "oq", level)) throw new HttpError(403, deniedMessage("oq", level));
  return w;
};

/* ---- reading the workbook ---- */
type Cell = string | number | boolean | null;
const text = (v: Cell, n = 300) => {
  if (v == null || v === false || v === true) return "";
  if (typeof v === "number" && v > 0 && v < 1) { const m = Math.round(v * 1440), h = Math.floor(m / 60), mm = m % 60; return `${h % 12 || 12}:${String(mm).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`; } // a time of day
  return String(v).replace(/\s+/g, " ").trim().slice(0, n);
};
const two = (n: number) => String(n).padStart(2, "0");
/** an Excel date (or 1/20/2027) → 2027-01-20; "" when it isn't one */
function dateOf(v: Cell): string {
  if (typeof v === "number" && v > 20000 && v < 80000) { const d = XLSX.SSF.parse_date_code(v); if (d) return `${d.y}-${two(d.m)}-${two(d.d)}`; }
  const m = text(v).match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/); if (m) return `${m[3].length === 2 ? "20" + m[3] : m[3]}-${two(+m[1])}-${two(+m[2])}`;
  const iso = text(v).match(/^(\d{4})-(\d{2})-(\d{2})/); return iso ? `${iso[1]}-${iso[2]}-${iso[3]}` : "";
}
/** a date, or what was written ("10/1 & 10/2") */
const dateOrText = (v: Cell) => dateOf(v) || text(v, 80);
const yes = (v: Cell) => v === true || /^(true|yes|y|x|✓)$/i.test(text(v));
const empOf = (v: Cell) => (typeof v === "number" ? String(Math.round(v)) : text(v, 20).replace(/^#/, "").replace(/\.0+$/, "")).trim();
/** a name written all in capitals (the Orientations tab) in normal case: ABRAHAM ONTIVEROS to Abraham Ontiveros; II, III and IV stay */
const nameOf = (v: Cell) => { const s = text(v, 120); return /[a-z]/.test(s) ? s : s.replace(/\b([A-Z])([A-Z']+)\b/g, (w, a, b) => (/^(II|III|IV)$/.test(w) ? w : a + b.toLowerCase())); };

type Sheet = { hdr: string[]; rows: Cell[][] };
/** a tab's table: the header row is the one starting with Name (the row above fills in blank headings, e.g. Poly's "Fusion Exp.") */
function table(wb: XLSX.WorkBook, re: RegExp): Sheet | null {
  const n = wb.SheetNames.find((s) => re.test(s.trim())); if (!n) return null;
  const all = XLSX.utils.sheet_to_json<Cell[]>(wb.Sheets[n], { header: 1, defval: null, raw: true, blankrows: false });
  const at = all.slice(0, 8).findIndex((r) => /^(first )?name$/i.test(text(r?.[0] ?? null))); if (at < 0) return null;
  const above = at > 0 ? all[at - 1] : [], width = Math.max(all[at].length, above.length);
  const hdr = Array.from({ length: width }, (_, i) => text(all[at][i] ?? null) || text(above[i] ?? null));
  return { hdr, rows: all.slice(at + 1).filter((r) => r && (text(r[0] ?? null) || empOf(r[1] ?? null))) };
}
const colOf = (s: Sheet, re: RegExp, from = 0) => s.hdr.findIndex((h, i) => i >= from && re.test(h));

const DATE_KEYS = ["atmos", "enterprise", "etc", "oneok", "fusion"] as const;
const FIELDS = ["list", "name", "emp_no", "title", "phone", "isn", "ewn", "nccer", "veriforce", ...DATE_KEYS, "contacted", "evals_ready", "isn_photo", "notes"] as const;
type Person = Record<(typeof FIELDS)[number], string | number | null> & { pkey: string };

function readPeople(s: Sheet, list: "Bobcat" | "Poly") {
  const c = {
    name: 0, emp: colOf(s, /^emp/i), title: colOf(s, /position|title/i), phone: colOf(s, /phone/i), isn: colOf(s, /^isn( id)?$/i), ewn: colOf(s, /^ewn/i),
    nccer: colOf(s, /nccer/i), veriforce: colOf(s, /veriforce/i), atmos: colOf(s, /^atmos$/i), enterprise: colOf(s, /^enterprise$/i), etc: colOf(s, /^(etc|energy transfer)$/i),
    oneok: colOf(s, /^oneok$/i), fusion: colOf(s, /fusion/i), contacted: colOf(s, /^contacted/i), notes: colOf(s, /^notes?$/i), evals: colOf(s, /evals?\.? ready/i), photo: colOf(s, /isn photo/i),
  };
  if (c.emp < 0) throw new HttpError(400, `The ${list === "Bobcat" ? "Master" : "Poly"} tab needs an Emp # column`);
  if (list === "Poly" && c.title < 0 && c.photo >= 0) c.title = s.hdr.findIndex((h, i) => i > c.photo && !h); // Poly's position column has no heading
  const at = (r: Cell[], i: number) => (i >= 0 ? r[i] ?? null : null);
  const out: Person[] = [], seen = new Map<string, string>(), dupes: string[] = [];
  for (const r of s.rows) {
    const name = nameOf(at(r, c.name)), emp = empOf(at(r, c.emp)); if (!name && !emp) continue;
    const pkey = emp || `n:${list}:${name.toLowerCase()}`;
    if (seen.has(pkey)) { dupes.push(`#${emp} ${seen.get(pkey)} / ${name}`); continue; } // the first row is used
    seen.set(pkey, name);
    out.push({
      pkey, list, name: name || `#${emp}`, emp_no: emp || null, title: text(at(r, c.title), 80) || null, phone: text(at(r, c.phone), 40) || null,
      isn: text(at(r, c.isn), 40) || null, ewn: text(at(r, c.ewn), 40) || null, nccer: text(at(r, c.nccer), 40) || null, veriforce: text(at(r, c.veriforce), 40) || null,
      atmos: dateOf(at(r, c.atmos)) || null, enterprise: dateOf(at(r, c.enterprise)) || null, etc: dateOf(at(r, c.etc)) || null, oneok: dateOf(at(r, c.oneok)) || null, fusion: dateOf(at(r, c.fusion)) || null,
      contacted: yes(at(r, c.contacted)) ? 1 : 0, evals_ready: c.evals >= 0 ? (yes(at(r, c.evals)) ? 1 : 0) : null, isn_photo: c.photo >= 0 ? (yes(at(r, c.photo)) ? 1 : 0) : null,
      notes: text(at(r, c.notes), 1000) || null,
    });
  }
  return { people: out, dupes };
}

/* the working lists: [field, heading, kind]. bool = a tick box; date = a date; when = a date or what was written */
type F = [string, RegExp, "text" | "date" | "when" | "bool"];
const LISTS: { kind: string; tab: RegExp; label: string; fields: F[]; extra?: string }[] = [
  { kind: "evals", tab: /^evaluations?$/i, label: "Evaluations", fields: [["foreman", /^foreman/i, "text"], ["test", /test date/i, "when"], ["Atmos", /^atmos$/i, "bool"], ["Poly", /^poly$/i, "bool"], ["ETC", /^etc$/i, "bool"], ["Enterprise", /^enterprise$/i, "bool"], ["OneOK", /^oneok$/i, "bool"], ["Explorer", /^explorer$/i, "bool"], ["done", /test complete/i, "bool"], ["evaluated", /^evaluated$/i, "bool"], ["evalDate", /eval date/i, "when"], ["jkm", /j\s*\/\s*k/i, "text"], ["notes", /^notes?$/i, "text"]] },
  { kind: "orient", tab: /^orientations?$/i, label: "Orientations", fields: [["council", /council/i, "text"], ["phone", /phone/i, "text"], ["email", /email/i, "text"], ["expires", /expir/i, "date"], ["scheduled", /^scheduled$/i, "bool"], ["date", /^date$/i, "when"], ["notes", /^notes?$/i, "text"]] },
  { kind: "hires", tab: /^atmos new hires?$/i, label: "Atmos New Hires", extra: "Atmos", fields: [["title", /position|title/i, "text"], ["foreman", /^foreman/i, "text"], ["phone", /phone/i, "text"], ["hired", /hire date/i, "date"], ["due", /oqs? required/i, "date"], ["isn", /^isn/i, "text"], ["ewn", /^ewn/i, "text"]] },
  { kind: "hires", tab: /^poly new hires?$/i, label: "Poly New Hires", extra: "Poly", fields: [["title", /position|title/i, "text"], ["foreman", /^foreman/i, "text"], ["phone", /phone/i, "text"], ["hired", /hire date/i, "date"], ["due", /oqs? required/i, "date"], ["isn", /^isn/i, "text"], ["ewn", /^ewn/i, "text"]] },
  { kind: "sched", tab: /^schedule$/i, label: "Schedule", fields: [["foreman", /^foreman/i, "text"], ["test", /testing date/i, "when"], ["EWN", /^ewn$/i, "bool"], ["Veriforce", /^veriforce$/i, "bool"], ["Orientations", /^orientations?$/i, "bool"], ["Enterprise", /^enterprise$/i, "bool"], ["evaluator", /evaluator/i, "text"], ["notes", /^notes?$/i, "text"]] },
];
function readList(s: Sheet, l: (typeof LISTS)[number]) {
  const emp = colOf(s, /^emp/i), cols = l.fields.map(([k, re, t]) => [k, colOf(s, re), t] as const), used = new Set([0, emp, ...cols.map((c) => c[1])]);
  return s.rows.map((r) => {
    const data: Record<string, unknown> = l.extra ? { list: l.extra } : {};
    for (const [k, i, t] of cols) { if (i < 0) continue; const v = r[i] ?? null; const x = t === "bool" ? yes(v) : t === "date" ? dateOf(v) : t === "when" ? dateOrText(v) : text(v, 1000); if (x) data[k] = x; }
    const more = r.map((v, i) => (used.has(i) || s.hdr[i] ? "" : typeof v === "boolean" ? "" : dateOf(v) || text(v, 80))).filter(Boolean); // unlabeled cells someone wrote in
    if (more.length) data.more = more.join(" · ");
    return { emp_no: empOf(emp >= 0 ? r[emp] ?? null : null) || null, name: nameOf(r[0] ?? null) || "(no name)", data };
  }).filter((x) => x.name !== "(no name)" || x.emp_no);
}

/* Matrix: three side-by-side columns of tasks (Task ID, SOC, Task Description). A company heading spans the sheet; a role heading sits over
   a "Task ID" row; a line with only a first cell inside a list ("If Working on Leaks", "Poly GL") starts a group of extra tasks. */
type Task = { id?: string; soc?: string; desc?: string; label?: string };
type Company = { name: string; notes: string[]; roles: { name: string; items: Task[] }[] };
function readMatrix(wb: XLSX.WorkBook): Company[] {
  const n = wb.SheetNames.find((s) => /^matrix$/i.test(s.trim())); if (!n) return [];
  const raw = XLSX.utils.sheet_to_json<Cell[]>(wb.Sheets[n], { header: 1, defval: null, raw: false, blankrows: true });
  const t = (r: number, c: number) => text(raw[r]?.[c] ?? null, 300);
  const out: Company[] = []; let co: Company | null = null; const cur: ({ name: string; items: Task[] } | null)[] = [null, null, null];
  for (let r = 1; r < raw.length; r++) {
    const filled = [0, 1, 2, 3, 4, 5, 6, 7, 8].filter((c) => t(r, c));
    if (!filled.length) continue;
    if (filled.length === 1 && filled[0] === 0 && t(r + 1, 0) !== "Task ID") { // a company, or a line under it
      const s = t(r, 0);
      if (s.length <= 30 && !/^(workers|these|only)/i.test(s)) { co = { name: s, notes: [], roles: [] }; out.push(co); cur.fill(null); } else co?.notes.push(s);
      continue;
    }
    if (!co) continue;
    for (let g = 0; g < 3; g++) {
      const a = t(r, g * 3), b = t(r, g * 3 + 1), c = t(r, g * 3 + 2); if (!a && !b && !c) continue;
      if (a === "Task ID") continue;
      if (t(r + 1, g * 3) === "Task ID") { cur[g] = { name: a, items: [] }; co.roles.push(cur[g]!); continue; }
      if (!cur[g]) continue;
      if (a && !b && !c) cur[g]!.items.push({ label: a }); else cur[g]!.items.push({ id: a, soc: b, desc: c });
    }
  }
  return out.filter((c) => c.roles.length || c.notes.length);
}

function readWorkbook(wb: XLSX.WorkBook) {
  const master = table(wb, /^master$/i), poly = table(wb, /^poly$/i);
  if (!master && !poly) throw new HttpError(400, "That isn't the OQ tracker: it needs a Master or Poly tab with Name and Emp # columns");
  const a = master ? readPeople(master, "Bobcat") : { people: [], dupes: [] }, b = poly ? readPeople(poly, "Poly") : { people: [], dupes: [] };
  const lists: { kind: string; label: string; rows: ReturnType<typeof readList> }[] = [];
  for (const l of LISTS) { const s = table(wb, l.tab); if (s) lists.push({ kind: l.kind, label: l.label, rows: readList(s, l) }); }
  // someone on both tabs: the Master row is used
  const ids = new Set(a.people.map((p) => p.pkey)), both = b.people.filter((p) => ids.has(p.pkey));
  return { people: [...a.people, ...b.people.filter((p) => !ids.has(p.pkey))], dupes: [...a.dupes, ...b.dupes, ...both.map((p) => `#${p.emp_no} ${p.name} is on Master and Poly (Master used)`)], tabs: { master: !!master, poly: !!poly }, lists, matrix: readMatrix(wb) };
}

const LABEL: Record<string, string> = { list: "Tracker", name: "Name", emp_no: "Emp #", title: "Position", phone: "Phone", isn: "ISN ID", ewn: "EWN ID", nccer: "NCCER #", veriforce: "Veriforce ID", atmos: "Atmos", enterprise: "Enterprise", etc: "ETC", oneok: "OneOK", fusion: "Fusion", contacted: "Contacted", evals_ready: "Evals ready", isn_photo: "ISN photo", notes: "Notes" };
const fileName = (req: Request) => { try { return decodeURIComponent(String(req.headers["x-file-name"] || "")).slice(0, 200); } catch { return ""; } };
const empIndex = () => {
  const m = new Map<string, { id: number; name: string; active: number }>();
  for (const u of db.prepare("SELECT id, name, external_id AS e, active FROM users WHERE external_id IS NOT NULL AND external_id <> '' AND merged_into IS NULL ORDER BY active").all() as unknown as { id: number; name: string; e: string; active: number }[]) m.set(String(u.e).trim(), u); // an active record wins
  return m;
};

/** Load the workbook. ?dry=1 only says what would change. */
oqRouter.post("/import", express.raw({ type: () => true, limit: "30mb" }), handle((req) => {
  const w = admin(req, "edit"), dry = req.query.dry === "1";
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, "No file received");
  let book: XLSX.WorkBook; try { book = XLSX.read(req.body, { type: "buffer" }); } catch { throw new HttpError(400, "That file could not be read as Excel"); }
  if (isIsnExport(book)) return importIsn(book, w.name, dry, fileName(req)); // ISN's Qualification Summary: every task's date (oqIsn.ts)
  const wb = readWorkbook(book), emps = empIndex();
  // dates typed on the dashboard (oqEdits.ts): they stay unless this workbook has a later date for them (the owner, 2026-11-20: "newer date wins")
  const inc = incoming();
  for (const p of wb.people) for (const f of DATE_KEYS) p[f] = inc.take("person", p.pkey, f, (p[f] as string | null) ?? null);
  for (const l of wb.lists) for (const r of l.rows) for (const f of LIST_DATES[l.kind] ?? []) { const v = inc.take("list", listRef(l.kind, r.emp_no, r.name), f, (r.data[f] as string | undefined) ?? null); if (v) r.data[f] = v; else delete r.data[f]; }
  const have = new Map((db.prepare("SELECT * FROM oq_people").all() as unknown as (Person & { id: number; in_sheet: number })[]).map((p) => [p.pkey, p]));
  const inFile = new Set(wb.people.map((p) => p.pkey));
  let added = 0, changed = 0, same = 0, renewed = 0; const samples: string[] = [], changes: [number | null, string, string, unknown, unknown][] = [];
  for (const p of wb.people) {
    const o = have.get(p.pkey);
    if (!o) { added++; continue; }
    const diff = FIELDS.filter((f) => String(o[f] ?? "") !== String(p[f] ?? ""));
    if (!o.in_sheet) changes.push([o.id, p.pkey, "in_sheet", "not on the workbook", "back on the workbook"]);
    if (!diff.length) { if (o.in_sheet) same++; else changed++; continue; }
    changed++;
    for (const f of diff) {
      changes.push([o.id, p.pkey, f, o[f], p[f]]);
      if ((DATE_KEYS as readonly string[]).includes(f) && p[f] && (!o[f] || String(p[f]) > String(o[f]))) renewed++;
    }
    if (samples.length < 12) samples.push(`${p.name}: ${diff.slice(0, 3).map((f) => `${LABEL[f]} ${o[f] ?? "blank"} → ${p[f] ?? "blank"}`).join(", ")}${diff.length > 3 ? "…" : ""}`);
  }
  const dropped = [...have.values()].filter((p) => p.in_sheet && !inFile.has(p.pkey));
  const notFound = wb.people.filter((p) => p.emp_no && !emps.has(String(p.emp_no))), noNumber = wb.people.filter((p) => !p.emp_no);
  const summary = {
    tabs: wb.tabs, people: wb.people.length, bobcat: wb.people.filter((p) => p.list === "Bobcat").length, poly: wb.people.filter((p) => p.list === "Poly").length,
    added, changed, same, renewed, samples, dropped: dropped.length, droppedList: dropped.slice(0, 20).map((p) => p.name),
    notFound: notFound.length, notFoundList: notFound.slice(0, 30).map((p) => `${p.name} #${p.emp_no}`), noNumber: noNumber.length, noNumberList: noNumber.slice(0, 20).map((p) => p.name),
    typedWon: inc.won.map((x) => `${x.e.label || x.e.ref}: ${x.e.field} ${x.e.value || "blank"} typed, the workbook's ${x.to} is later`).slice(0, 20),
    dupes: wb.dupes.slice(0, 20), lists: wb.lists.map((l) => [l.label, l.rows.length]), matrix: wb.matrix.map((c) => [c.name, c.roles.length, c.roles.reduce((t, r) => t + r.items.filter((i) => i.id).length, 0)]),
  };
  if (dry) return summary;
  db.exec("BEGIN");
  try {
    const cols = ["pkey", ...FIELDS];
    const ins = db.prepare(`INSERT INTO oq_people (${cols.join(", ")}, in_sheet, updated_at) VALUES (${cols.map(() => "?").join(", ")}, 1, datetime('now'))`);
    const upd = db.prepare(`UPDATE oq_people SET ${FIELDS.map((f) => `${f} = ?`).join(", ")}, in_sheet = 1, updated_at = datetime('now') WHERE pkey = ?`);
    const log = db.prepare("INSERT INTO oq_changes (person_id, field, before, after, by) VALUES (?, ?, ?, ?, ?)"), by = `${w.name} (workbook upload)`;
    for (const p of wb.people) {
      const vals = FIELDS.map((f) => p[f] ?? null);
      if (!have.has(p.pkey)) { const id = Number(ins.run(p.pkey, ...vals).lastInsertRowid); log.run(id, "added", null, p.list, by); } else upd.run(...vals, p.pkey);
    }
    for (const [id, , f, b, a] of changes) log.run(id, f, b == null ? null : String(b), a == null ? null : String(a), by);
    for (const p of dropped) { db.prepare("UPDATE oq_people SET in_sheet = 0, updated_at = datetime('now') WHERE id = ?").run(p.id); log.run(p.id, "in_sheet", "on the workbook", "not on the workbook", by); }
    for (const l of wb.lists) { // each list on the workbook replaces what was loaded before (the two New Hires tabs are one list)
      const extra = LISTS.find((x) => x.label === l.label)?.extra;
      if (extra) db.prepare("DELETE FROM oq_lists WHERE kind = ? AND json_extract(data, '$.list') = ?").run(l.kind, extra); else db.prepare("DELETE FROM oq_lists WHERE kind = ?").run(l.kind);
      const put = db.prepare("INSERT INTO oq_lists (kind, emp_no, name, data, sort) VALUES (?, ?, ?, ?, ?)");
      l.rows.forEach((r, i) => put.run(l.kind, r.emp_no, r.name, JSON.stringify(r.data), i));
    }
    if (wb.matrix.length) db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('oq_matrix', ?)").run(JSON.stringify(wb.matrix));
    db.prepare("INSERT INTO oq_imports (by, file, summary) VALUES (?, ?, ?)").run(w.name, fileName(req), JSON.stringify(summary));
    inc.done(`${w.name} (workbook upload)`);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  console.log(`OQ workbook loaded by ${w.name}: ${summary.people} people (${added} new, ${changed} changed)`);
  syncIsnQuiet("workbook upload"); // each employee's ISN # comes from here
  return summary;
}));

/** A foreman's crew: the people on the same job on the same days in the two weeks up to the foreman's last day of time, on at least
    two of those days (or the one, if the foreman only has one or two days). */
export function crewOf(uid: number): { id: number; days: number }[] {
  const board = rosterCrewOf(uid); if (board) return board.map((id) => ({ id, days: 0 })); // a foreman on the crew board: that crew is the final word (the owner, 2026-11-13)
  const last = (db.prepare("SELECT MAX(date) AS d FROM time_entries WHERE user_id = ?").get(uid) as { d: string | null }).d; if (!last) return [];
  const mine = (db.prepare("SELECT COUNT(DISTINCT date) AS n FROM time_entries WHERE user_id = ? AND date > date(?, '-14 days')").get(uid, last) as { n: number }).n;
  const rows = db.prepare(`SELECT b.user_id AS id, COUNT(DISTINCT b.date) AS days FROM time_entries a JOIN time_entries b ON b.job_id = a.job_id AND b.date = a.date AND b.user_id <> a.user_id
    WHERE a.user_id = ? AND a.date > date(?, '-14 days') GROUP BY b.user_id ORDER BY days DESC`).all(uid, last) as unknown as { id: number; days: number }[];
  return rows.filter((r) => r.days >= Math.min(2, mine)).slice(0, 12);
}

/** Everyone on the OQ tracker with who they are in Employees, the working lists, the Matrix, the last uploads, and the superintendents
    and foremen (for Supers & foremen: who would be told about whom). */
oqRouter.get("/", handle((req) => {
  admin(req);
  const emps = db.prepare(`SELECT u.id, u.name, u.external_id AS e, u.active, u.rank, u.areas, s.name AS company FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id
    WHERE u.external_id IS NOT NULL AND u.external_id <> '' AND u.merged_into IS NULL ORDER BY u.active`).all() as unknown as { id: number; name: string; e: string; active: number; rank: string | null; areas: string | null; company: string | null }[];
  const byNo = new Map(emps.map((u) => [String(u.e).trim(), u]));
  const people = (db.prepare("SELECT * FROM oq_people ORDER BY name").all() as unknown as (Person & { id: number; in_sheet: number; updated_at: string })[]).map((p) => {
    const u = p.emp_no ? byNo.get(String(p.emp_no)) : undefined;
    return { ...p, uid: u?.id ?? null, ename: u?.name ?? null, company: u?.company ?? null, areas: u ? splitAreas(u.areas) : [], active: u ? !!u.active : null, rank: u?.rank ?? null };
  });
  const lists = (db.prepare("SELECT id, kind, emp_no, name, data FROM oq_lists ORDER BY kind, sort").all() as unknown as { id: number; kind: string; emp_no: string | null; name: string; data: string }[])
    .map((l) => { const u = l.emp_no ? byNo.get(l.emp_no) : undefined; return { ...l, data: JSON.parse(l.data), uid: u?.id ?? null }; });
  let matrix: Company[] = []; try { matrix = JSON.parse((db.prepare("SELECT value FROM meta WHERE key = 'oq_matrix'").get() as { value: string } | undefined)?.value || "[]"); } catch { /* none */ }
  const last = db.prepare("SELECT at, by, file FROM oq_imports WHERE json_extract(summary, '$.kind') IS NULL ORDER BY id DESC LIMIT 1").get() ?? null; // the last workbook upload (an ISN one has kind isn)
  // superintendents and foremen: the logins in those positions, with the company and areas their data is held to
  const leads = (db.prepare(`SELECT DISTINCT u.id, u.name, u.subsidiary_id AS sub, sc.subsidiary_id AS scSub, sc.codes FROM users u JOIN user_positions up ON up.user_id = u.id JOIN access_positions p ON p.id = up.pos_id
    LEFT JOIN scopes sc ON sc.user_id = u.id WHERE u.active = 1 AND u.merged_into IS NULL AND (p.name LIKE 'Superintendent%' OR p.name LIKE 'Foreman%')`).all() as unknown as { id: number; name: string; sub: number | null; scSub: number | null; codes: string | null }[])
    .map((u) => {
      const ps = positionsOf(u.id).map((p) => p.name), sid = u.scSub ?? u.sub;
      let codes: string[] = []; try { codes = (JSON.parse(u.codes || "[]") as string[]).map((c) => c.toUpperCase()); } catch { /* none */ }
      const foreman = ps.some((p) => /^foreman/i.test(p));
      return { id: u.id, name: u.name, super: ps.some((p) => /^superintendent/i.test(p)), foreman, company: sid != null ? (db.prepare("SELECT name FROM subsidiaries WHERE id = ?").get(sid) as { name: string } | undefined)?.name ?? null : null, codes, crew: foreman ? crewOf(u.id) : [] };
    });
  return { people, lists, matrix, last, leads, tasks: taskData(), typed: openEdits() };
}));

/** type an OQ date (the owner, 2026-11-20: "on the OQs page, i need the user to be able to edit the dates"): Change on the OQ pages. person {id, field}
    (an expiration by customer), task {source, client, ext, task}, list {id, field} (Evaluations, Orientations, Testing Schedule); value '' = blank */
oqRouter.put("/dates", handle((req) => {
  const w = admin(req, "edit"), b = req.body ?? {}, value = String(b.value ?? "").trim();
  if (b.kind === "person") {
    const p = db.prepare("SELECT pkey, name FROM oq_people WHERE id = ?").get(Number(b.id)) as { pkey: string; name: string } | undefined; if (!p) throw new HttpError(404, "That person isn't on the OQ tracker");
    if (!(PERSON_DATES as readonly string[]).includes(String(b.field))) throw new HttpError(400, "Not an OQ expiration");
    return setDate(w.name, "person", p.pkey, String(b.field), value, p.name);
  }
  if (b.kind === "task") return setDate(w.name, "task", [b.source, b.client, b.ext].map((x) => String(x ?? "")).join("|"), String(b.task ?? ""), value, String(b.name ?? ""));
  if (b.kind === "list") {
    const l = db.prepare("SELECT kind, emp_no, name FROM oq_lists WHERE id = ?").get(Number(b.id)) as { kind: string; emp_no: string | null; name: string } | undefined; if (!l) throw new HttpError(404, "That line isn't on the list any more");
    return setDate(w.name, "list", listRef(l.kind, l.emp_no, l.name), String(b.field), value, l.name);
  }
  throw new HttpError(400, "Which date?");
}));

/** What uploads have changed for one person, newest first */
oqRouter.get("/people/:id(\\d+)/changes", handle((req) => {
  admin(req);
  const p = db.prepare("SELECT isn FROM oq_people WHERE id = ?").get(Number(req.params.id)) as { isn: string | null } | undefined;
  return { changes: db.prepare("SELECT field, before, after, by, at FROM oq_changes WHERE person_id = ? ORDER BY id DESC LIMIT 200").all(Number(req.params.id)), tasks: p?.isn ? taskLog(p.isn) : [] };
}));

/** Which Matrix role's tasks a position needs (Matrix page): {key: "Bobcat|Skilled Labor", role: "Skilled Labor" | "" (none) | null (back to the usual)} */
oqRouter.put("/roles", handle((req) => {
  admin(req, "edit");
  const key = String(req.body?.key ?? "").slice(0, 200), role = req.body?.role == null ? null : String(req.body.role).slice(0, 120);
  if (!/^([^|]{1,60}\|)?(Bobcat|Poly)\|/.test(key)) throw new HttpError(400, "Pick a position"); // Atmos: "Bobcat|Foreman"; another customer: "Enterprise|Bobcat|Foreman"
  return setRole(key, role);
}));

/** A company's rank's required tasks for a customer (OQ Matrix): {client, company, rank, tasks: [ids] | null (back to each position's role)} */
/** add, change or remove a task added by hand (OQ Matrix's whole task list) */
oqRouter.put("/custom-task", handle((req) => { const w = admin(req, "edit"), b = req.body ?? {}; return setCustomTask(b.client, b.id, b.desc, b.soc, b.remove, w.name); }));
/** one person's own required-task changes (their OQ panel) */
oqRouter.put("/person-tasks", handle((req) => { const w = admin(req, "edit"), b = req.body ?? {}; return setPersonTasks(b.client, b.pkey, b.add, b.drop, w.name); }));
oqRouter.put("/rank-tasks", handle((req) => { const w = admin(req, "edit"), b = req.body ?? {}; return setRankTasks(b.client, b.company, b.rank, b.tasks, b.drops, b.adds, w.name); }));
/** A re-print is done (OQ person's record) */
oqRouter.put("/reprints/:id(\\d+)/done", handle((req) => { const w = admin(req, "edit"); return reprintDone(Number(req.params.id), w.name); }));
/** Merge positions that are the same (OQ Matrix): {list, froms: [positions as on the workbook], to: the name kept | null (undo)} */
oqRouter.put("/pos-merge", handle((req) => { admin(req, "edit"); const b = req.body ?? {}; return setPosMerge(b.list, b.froms, b.to); }));

/** An employee's OQs, for their Employee page */
oqRouter.get("/employee/:id(\\d+)", handle((req) => {
  admin(req);
  const u = db.prepare("SELECT external_id AS e FROM users WHERE id = ?").get(Number(req.params.id)) as { e: string | null } | undefined;
  const no = String(u?.e ?? "").trim(); if (!no) return { person: null, lists: [], tasks: [], metas: [] };
  const person = db.prepare("SELECT * FROM oq_people WHERE emp_no = ?").get(no) ?? null;
  const lists = (db.prepare("SELECT kind, data FROM oq_lists WHERE emp_no = ? ORDER BY kind, sort").all(no) as unknown as { kind: string; data: string }[]).map((l) => ({ kind: l.kind, data: JSON.parse(l.data) }));
  const pid = (person as { id?: number } | null)?.id, td = taskData();
  return { person, lists, tasks: td.people.filter((t) => (pid != null && t.pid === pid) || t.uid === Number(req.params.id)), metas: td.metas };
}));
syncIsnQuiet("start"); // (the OQ tables exist from here)
