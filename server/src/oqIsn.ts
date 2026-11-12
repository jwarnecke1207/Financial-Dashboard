import * as XLSX from "xlsx";
import { db } from "./db";
import { norm } from "./fuzzy";

/*
  OQ task exports (routes/oq.ts): ISN's Qualification Summary for Atmos ("Project Requirement Report Details", Owner Client Atmos Energy
  Corporation), one row per person, one column per task, each cell the date that task's qualification EXPIRES. ISN lists only tasks a
  person is qualified on now: an expired task drops off, so a task that isn't listed is expired or was never held. The same tables can
  take EWN / Veriforce exports later (source, client). Every owner client's ISN report loads the same way (Atmos, Enterprise Products...):
  each is kept under its client (CLIENTS: the name used on the OQ pages and the tracker's date column it stands for).
  - oq_tasks: every task each person holds, from the latest export of that source and client (each upload replaces it).
  - oq_task_people: the people in that export (their ISN ID is how they're matched to the OQ tracker; else their name to Employees).
  - oq_task_log: what each upload changed (a task renewed, a new task, a task that dropped off), kept from the second upload on.
*/
db.exec(`
  CREATE TABLE IF NOT EXISTS oq_task_people (
    source TEXT NOT NULL, client TEXT NOT NULL, ext_id TEXT NOT NULL,   -- ISN, Atmos, ISN-02741380
    name TEXT NOT NULL, location TEXT, qualified TEXT, tasks_text TEXT, -- "Allen, Jackson", CONTRACTING, Yes, "4 of 56"
    PRIMARY KEY (source, client, ext_id)
  );
  CREATE TABLE IF NOT EXISTS oq_tasks (
    source TEXT NOT NULL, client TEXT NOT NULL, ext_id TEXT NOT NULL,
    task TEXT NOT NULL, expires TEXT NOT NULL,                           -- M14, 2029-06-08
    PRIMARY KEY (source, client, ext_id, task)
  );
  CREATE TABLE IF NOT EXISTS oq_task_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL, client TEXT NOT NULL, ext_id TEXT NOT NULL, name TEXT,
    task TEXT NOT NULL, before TEXT, after TEXT,                         -- before NULL: a new task; after NULL: it dropped off
    by TEXT, at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_oq_task_log_ext ON oq_task_log(ext_id, id);
`);
// the "as of" date of the ISN export each person was last in (ISN's export only saves the page on screen, so uploads add up; 2026-11-12)
try { db.exec("ALTER TABLE oq_task_people ADD COLUMN as_of TEXT"); } catch { /* there already */ }

export class TaskError extends Error { constructor(public status: number, message: string) { super(message); } }
type Cell = string | number | boolean | Date | null;
const text = (v: Cell) => (v == null ? "" : String(v)).replace(/\s+/g, " ").trim();
const two = (n: number) => String(n).padStart(2, "0");
/** a date cell: an Excel date number, or (ISN's newer export is a web page saved as .xls) the date as shown, 06/05/2027 */
const dateOf = (v: Cell, shown?: Cell) => {
  if (typeof v === "number") { if (v < 20000 || v > 80000) return ""; const d = XLSX.SSF.parse_date_code(v); return d ? `${d.y}-${two(d.m)}-${two(d.d)}` : ""; }
  const s = text(shown ?? (v instanceof Date ? null : v));
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\b/); if (m) return `${m[3]}-${two(+m[1])}-${two(+m[2])}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  if (v instanceof Date && !isNaN(+v)) { const d = new Date(+v + 12 * 3600e3); return `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`; }
  return "";
};
const sheetRows = (wb: XLSX.WorkBook, name: string, raw: boolean) => XLSX.utils.sheet_to_json<Cell[]>(wb.Sheets[name], { header: 1, defval: null, raw });
const isHead = (r: Cell[] | undefined) => /^employee$/i.test(text(r?.[0] ?? null)) && /^isn_?id$/i.test(text(r?.[1] ?? null));
/** the sheet with the people (ISN's newer export has the report's heading on Sheet1 and the people on Sheet2) */
const peopleSheet = (wb: XLSX.WorkBook) => wb.SheetNames.find((n) => sheetRows(wb, n, true).slice(0, 25).some(isHead));
export const isnKey = (s: unknown) => String(s ?? "").toUpperCase().replace(/\s+/g, "");
/** "Allen, Jackson" → "Jackson Allen" */
export const firstLast = (s: string) => { const m = s.match(/^([^,]+),\s*(.+)$/); return m ? `${m[2]} ${m[1]}`.replace(/\s+/g, " ").trim() : s.trim(); };

/** an ISN Qualification Summary: has an Employee / ISN_ID heading row */
export function isIsnExport(wb: XLSX.WorkBook) { return !!peopleSheet(wb); }

/** an ISN Owner Client to the name the OQ pages use and the workbook column it stands for (Energy Transfer is ETC on the workbook) */
export const CLIENTS: [RegExp, string, string][] = [[/atmos/i, "Atmos", "atmos"], [/enterprise/i, "Enterprise", "enterprise"], [/energy transfer|\betc\b|sunoco|panhandle/i, "ETC", "etc"], [/oneok/i, "OneOK", "oneok"], [/explorer/i, "Explorer", ""]];
export const clientOf = (name: string) => { const c = CLIENTS.find(([re]) => re.test(name)); return c ? { key: c[1], col: c[2] || null } : { key: name.replace(/\s+/g, " ").trim().slice(0, 60) || "Unknown", col: null as string | null }; };
type Row = { ext: string; name: string; location: string; qualified: string; tasksText: string; tasks: Map<string, string> };
function readIsn(wb: XLSX.WorkBook) {
  const ps = peopleSheet(wb)!, rows = sheetRows(wb, ps, true);
  // task numbers and dates as ISN shows them (Enterprise's 7.10 stays 7.10, not the number 7.1)
  const shown = sheetRows(wb, ps, false);
  // the report's heading (Owner Client, Project, as of): on any sheet, above the people or on a sheet of its own
  const label = (re: RegExp): [Cell, Cell] => {
    for (const n of wb.SheetNames) { const R = sheetRows(wb, n, true), V = sheetRows(wb, n, false); const i = R.slice(0, 15).findIndex((x) => re.test(text(x?.[0] ?? null))); if (i < 0) continue; const j = R[i].findIndex((v, k) => k > 0 && v != null && text(v)); if (j > 0) return [R[i][j], V[i]?.[j] ?? null]; }
    return [null, null];
  };
  const client = text(label(/^owner client$/i)[0]), project = text(label(/^project$/i)[0]), asOf = dateOf(...label(/qualification status as of/i));
  if (!client) throw new TaskError(400, "That ISN report has no Owner Client");
  const h = rows.findIndex((r) => isHead(r)); const hdr = (shown[h] ?? rows[h]).map((v) => text(v));
  const first = hdr.findIndex((v) => /^tasks qualified$/i.test(v)) + 1; if (first <= 0) throw new TaskError(400, "That ISN report has no Tasks Qualified column");
  const codes = hdr.slice(first).map((c, i) => [c, first + i] as const).filter(([c]) => c);
  const socRow = rows.slice(h + 1, h + 4).find((r) => /span of control/i.test(text(r?.[0] ?? null))) ?? [];
  const soc: Record<string, string> = {}; for (const [c, i] of codes) { const s = text(socRow[i] ?? null).replace(/^(\d+)\s*to\s*(\d+)$/i, "$1:$2"); if (s) soc[c] = s; }
  const people: Row[] = [], seen = new Set<string>();
  for (let j = h + 1; j < rows.length; j++) {
    const r = rows[j], sr = shown[j] ?? [];
    const name = text(r?.[0] ?? null), ext = isnKey(r?.[1]);
    if (!name || /^(site summary|span of control)$/i.test(name) || /^please note/i.test(name)) continue;
    if (!/^ISN-/.test(ext) || seen.has(ext)) continue; seen.add(ext);
    const tasks = new Map<string, string>(); for (const [c, i] of codes) { const d = dateOf(r[i] ?? null, sr[i] ?? null); if (d) tasks.set(c, d); }
    people.push({ ext, name, location: text(r[2] ?? null).replace(/^-$/, ""), qualified: text(r[3] ?? null), tasksText: text(r[4] ?? null), tasks });
  }
  const c = clientOf(client);
  return { client: c.key, col: c.col, clientName: client, project, asOf, codes: codes.map((c) => c[0]), soc, people };
}

/* matching: ISN ID to the OQ tracker; otherwise the name to Employees ("Allen, Jackson" → Jackson Allen; first and last word if that's unique) */
export function matchers() {
  const byIsn = new Map<string, { id: number; emp_no: string | null; name: string; [col: string]: string | number | null }>();
  for (const p of db.prepare("SELECT id, emp_no, atmos, enterprise, etc, oneok, name, isn FROM oq_people WHERE isn IS NOT NULL AND isn <> ''").all() as unknown as { id: number; emp_no: string | null; name: string; isn: string }[]) byIsn.set(isnKey(p.isn), p);
  const full = new Map<string, number[]>(), fl = new Map<string, number[]>();
  for (const u of db.prepare("SELECT id, name FROM users WHERE merged_into IS NULL AND active = 1").all() as unknown as { id: number; name: string }[]) {
    const t = norm(u.name).split(" ").filter(Boolean); if (!t.length) continue;
    (full.get(t.join(" ")) ?? full.set(t.join(" "), []).get(t.join(" "))!).push(u.id);
    const k = t[0] + " " + t[t.length - 1]; (fl.get(k) ?? fl.set(k, []).get(k)!).push(u.id);
  }
  const byName = (name: string) => { const t = norm(firstLast(name)).split(" ").filter(Boolean); if (!t.length) return null; const a = full.get(t.join(" ")); if (a?.length === 1) return a[0]; const b = fl.get(t[0] + " " + t[t.length - 1]); return b?.length === 1 ? b[0] : null; };
  return { byIsn, byName };
}

/** Load an ISN export (dry: only say what it would change). */
export function importIsn(wb: XLSX.WorkBook, by: string, dry: boolean, file: string) {
  const x = readIsn(wb), source = "ISN", { byIsn, byName } = matchers();
  const before = new Map<string, Map<string, string>>();
  for (const t of db.prepare("SELECT ext_id, task, expires FROM oq_tasks WHERE source = ? AND client = ?").all(source, x.client) as unknown as { ext_id: string; task: string; expires: string }[]) (before.get(t.ext_id) ?? before.set(t.ext_id, new Map()).get(t.ext_id)!).set(t.task, t.expires);
  const first = before.size === 0, log: [string, string, string, string | null, string | null][] = [];
  let renewed = 0, added = 0, dropped = 0;
  for (const p of x.people) {
    const was = before.get(p.ext) ?? new Map<string, string>();
    for (const [t, d] of p.tasks) { const o = was.get(t); if (o === d) continue; if (!o) added++; else if (d > o) renewed++; log.push([p.ext, p.name, t, o ?? null, d]); }
    for (const [t, o] of was) if (!p.tasks.has(t)) { dropped++; log.push([p.ext, p.name, t, o, null]); }
  }
  /* ISN's export only saves the page that's on screen (200 people at a time, or one letter), so an upload updates the people in it and
     everyone already loaded from other pages keeps what they had (the owner's upload of 2026-11-12 had only last names starting with G; a
     replace would have wiped the rest). A task gone from someone who IS in the file is still a drop. */
  const inFile = new Set(x.people.map((p) => p.ext));
  const kept = (db.prepare("SELECT ext_id AS e FROM oq_task_people WHERE source = ? AND client = ?").all(source, x.client) as { e: string }[]).filter((r) => !inFile.has(r.e)).length;
  const names = x.people.map((p) => p.name).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  const tracker = x.people.filter((p) => byIsn.has(p.ext)), named = x.people.filter((p) => !byIsn.has(p.ext) && byName(p.name) != null), none = x.people.filter((p) => !byIsn.has(p.ext) && byName(p.name) == null);
  const soonest = (p: Row) => [...p.tasks.values()].sort()[0] ?? "";
  const book = (p: Row) => (x.col ? String(byIsn.get(p.ext)![x.col] ?? "") : ""); // the workbook's date for this customer
  const differ = x.col ? tracker.filter((p) => book(p) !== soonest(p)) : [];
  const summary = {
    kind: "isn", clientKey: x.client, col: x.col, client: x.clientName, project: x.project, asOf: x.asOf, people: x.people.length, tasks: x.people.reduce((t, p) => t + p.tasks.size, 0), codes: x.codes.length,
    qualified: x.people.filter((p) => /^yes$/i.test(p.qualified)).length, notQualified: x.people.filter((p) => /^no$/i.test(p.qualified)).length,
    onTracker: tracker.length, byName: named.length, unmatched: none.length, unmatchedList: none.slice(0, 40).map((p) => `${firstLast(p.name)} (${p.ext})`),
    differ: differ.length, differList: differ.slice(0, 10).map((p) => `${firstLast(p.name)}: workbook ${book(p) || "blank"}, ISN ${soonest(p) || "no tasks"}`),
    first, renewed, added: first ? 0 : added, dropped, kept, fromName: names[0] ? firstLast(names[0]) : "", toName: names.length ? firstLast(names[names.length - 1]) : "", total: kept + x.people.length,
  };
  if (dry) return summary;
  db.exec("BEGIN");
  try {
    const dt = db.prepare("DELETE FROM oq_tasks WHERE source = ? AND client = ? AND ext_id = ?"), dp = db.prepare("DELETE FROM oq_task_people WHERE source = ? AND client = ? AND ext_id = ?");
    const pp = db.prepare("INSERT INTO oq_task_people (source, client, ext_id, name, location, qualified, tasks_text, as_of) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"), tt = db.prepare("INSERT INTO oq_tasks (source, client, ext_id, task, expires) VALUES (?, ?, ?, ?, ?)");
    for (const p of x.people) { dt.run(source, x.client, p.ext); dp.run(source, x.client, p.ext); pp.run(source, x.client, p.ext, p.name, p.location || null, p.qualified || null, p.tasksText || null, x.asOf || null); for (const [t, d] of p.tasks) tt.run(source, x.client, p.ext, t, d); }
    // the task list and spans of control: every page's, the latest winning
    const old = (() => { try { return JSON.parse((db.prepare("SELECT value FROM meta WHERE key = ?").get(`oq_tasks_${source}_${x.client}`) as { value: string } | undefined)?.value || "{}"); } catch { return {}; } })() as { codes?: string[]; soc?: Record<string, string> };
    x.codes = [...new Set([...(old.codes ?? []), ...x.codes])]; x.soc = { ...(old.soc ?? {}), ...x.soc };
    if (!first) { const l = db.prepare("INSERT INTO oq_task_log (source, client, ext_id, name, task, before, after, by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"); for (const r of log) l.run(source, x.client, ...r, by); }
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(`oq_tasks_${source}_${x.client}`, JSON.stringify({ source, client: x.client, col: x.col, clientName: x.clientName, project: x.project, asOf: x.asOf, soc: x.soc, codes: x.codes, at: new Date().toISOString(), by, file }));
    db.prepare("INSERT INTO oq_imports (by, file, summary) VALUES (?, ?, ?)").run(by, file, JSON.stringify(summary));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  console.log(`ISN ${x.client} OQ tasks loaded by ${by}: ${summary.people} people, ${summary.tasks} tasks`);
  return summary;
}

/** Every task export loaded: its people (matched to the tracker and Employees) and their tasks, for the OQ pages */
export function taskData() {
  const { byIsn, byName } = matchers();
  const metas = (db.prepare("SELECT value FROM meta WHERE key LIKE 'oq_tasks_%'").all() as { value: string }[]).map((m) => { try { return JSON.parse(m.value); } catch { return null; } }).filter(Boolean);
  const tasks = new Map<string, [string, string][]>();
  for (const t of db.prepare("SELECT source, client, ext_id, task, expires FROM oq_tasks ORDER BY expires").all() as unknown as { source: string; client: string; ext_id: string; task: string; expires: string }[]) {
    const k = `${t.source}|${t.client}|${t.ext_id}`; (tasks.get(k) ?? tasks.set(k, []).get(k)!).push([t.task, t.expires]);
  }
  const people = (db.prepare("SELECT * FROM oq_task_people ORDER BY name").all() as unknown as { source: string; client: string; ext_id: string; name: string; location: string | null; qualified: string | null; tasks_text: string | null }[]).map((p) => {
    const t = byIsn.get(p.ext_id);
    return { source: p.source, client: p.client, ext: p.ext_id, name: firstLast(p.name), location: p.location || "", qualified: p.qualified || "", tq: p.tasks_text || "", pid: t?.id ?? null, uid: t ? null : byName(p.name), tasks: tasks.get(`${p.source}|${p.client}|${p.ext_id}`) ?? [] };
  });
  let roles: Record<string, string> = {}; try { roles = JSON.parse((db.prepare("SELECT value FROM meta WHERE key = 'oq_roles'").get() as { value: string } | undefined)?.value || "{}"); } catch { /* none */ }
  return { metas, people, roles, posTasks: metaJson<Record<string, string[]>>("oq_pos_tasks", {}), posMerge: metaJson<Record<string, string>>("oq_pos_merge", {}), rankTasks: metaJson<Record<string, string[]>>("oq_rank_tasks", {}), customTasks: customTasks(), personTasks: personTasks(),
    reprints: db.prepare("SELECT id, client, company, rank, task, isn_ext AS ext, emp_no, name, expires, dropped_at, by FROM oq_reprints WHERE done_at IS NULL ORDER BY expires").all() };
}

/*
  Required tasks ticked by position (OQ Matrix, the user asked 2026-11-05: tasks were dropping off because a role's required list stopped at
  the first heading in the workbook's Matrix, e.g. "If Working on Leaks", "Poly GL", and Enterprise Welder had none). oq_pos_tasks:
  {"<customer>|<Bobcat|Poly>|<position>": [task ids]}: when a position has a list for a customer, those are its required tasks there;
  without one, its Matrix role's tasks as before. Kept on the dashboard, so re-uploading the workbook doesn't change them.
  Merged positions (like Employees' duplicates): oq_pos_merge {"<Bobcat|Poly>|<position as typed on the workbook>": "<position kept>"};
  "Poly Skilled Labor - Fusion 12/3" counts as Poly Skilled Labor everywhere on the OQ pages; the workbook's text stays on the person.
*/
function metaJson<T>(key: string, empty: T): T { try { return JSON.parse((db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value || "") as T; } catch { return empty; } }
const putMeta = (key: string, v: unknown) => db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, JSON.stringify(v));
const posStr = (v: unknown, n = 160) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
export function setPosTasks(client: unknown, list: unknown, title: unknown, tasks: unknown) {
  const c = posStr(client, 60), l = posStr(list, 10), t = posStr(title);
  if (!c || !/^(Bobcat|Poly)$/.test(l)) throw new TaskError(400, "Pick the customer and position");
  const all = metaJson<Record<string, string[]>>("oq_pos_tasks", {}), key = `${c}|${l}|${t}`;
  if (tasks == null) delete all[key];
  else { if (!Array.isArray(tasks)) throw new TaskError(400, "Tick the tasks"); all[key] = [...new Set(tasks.map((x) => posStr(x, 30)).filter(Boolean))].slice(0, 300); }
  putMeta("oq_pos_tasks", all);
  return { ok: true, posTasks: all };
}
/* Required tasks by company and rank (the user asked 2026-11-05: "General Labor, Skilled Labor, Operator and Foreman in each of the
   companies... company, then rank, then the required tasks"). oq_rank_tasks {"<customer>|<company>|<rank>": [task ids]}; it wins over a
   position's ticks and its Matrix role. */
/*
  Re-prints (the user asked 2026-11-05): when a task comes off a rank's required list (a customer stops requiring it), everyone in that rank
  who holds it is noted with the date it expires; from that date the OQ pages tag them "<task> Re-print" until it's marked done. Kept here,
  because once it expires ISN stops listing it. Ticking the task again takes back the ones not done yet.
*/
db.exec(`
  CREATE TABLE IF NOT EXISTS oq_reprints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client TEXT NOT NULL, company TEXT, rank TEXT, task TEXT NOT NULL,
    isn_ext TEXT, emp_no TEXT, name TEXT, expires TEXT NOT NULL,
    dropped_at TEXT NOT NULL DEFAULT (datetime('now')), by TEXT,
    done_at TEXT, done_by TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_oq_reprints_open ON oq_reprints(done_at, expires);
`);
type Drop = { task?: unknown; holders?: { ext?: unknown; emp_no?: unknown; name?: unknown; expires?: unknown }[] };
function noteDrops(c: string, co: string, r: string, drops: unknown, adds: unknown, by: string) {
  const day = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? "")) ? String(v) : "");
  const had = db.prepare("SELECT 1 AS x FROM oq_reprints WHERE client = ? AND task = ? AND COALESCE(isn_ext, '') = ? AND COALESCE(emp_no, '') = ? AND expires = ? AND done_at IS NULL");
  const ins = db.prepare("INSERT INTO oq_reprints (client, company, rank, task, isn_ext, emp_no, name, expires, by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  let n = 0;
  for (const d of (Array.isArray(drops) ? drops : []).slice(0, 300) as Drop[]) {
    const task = posStr(d?.task, 30); if (!task) continue;
    for (const h of (Array.isArray(d.holders) ? d.holders : []).slice(0, 2000)) {
      const ext = posStr(h?.ext, 40), emp = posStr(h?.emp_no, 20), exp = day(h?.expires); if (!exp || (!ext && !emp)) continue;
      if (had.get(c, task, ext, emp, exp)) continue;
      ins.run(c, co, r, task, ext || null, emp || null, posStr(h?.name, 120) || null, exp, by); n++;
    }
  }
  const back = (Array.isArray(adds) ? adds : []).map((x) => posStr(x, 30)).filter(Boolean);
  if (back.length) db.prepare(`DELETE FROM oq_reprints WHERE done_at IS NULL AND client = ? AND company = ? AND rank = ? AND task IN (${back.map(() => "?").join(",")})`).run(c, co, r, ...back);
  return n;
}
/* Tasks the OQ team adds by hand (the owner, 2026-11-12: "i need the OQ team to be able to add individual tasks"), per customer:
   meta oq_custom_tasks {"<customer>": {"<task id>": {desc, soc, by, at}}}. A task the workbook or ISN already has can be given (or have
   corrected) its description and SOC the same way. They go in the OQ Matrix's whole task list, to tick for each company and rank. */
type CustomTask = { desc: string; soc: string; by: string; at: string };
export const customTasks = () => metaJson<Record<string, Record<string, CustomTask>>>("oq_custom_tasks", {});
export function setCustomTask(client: unknown, id: unknown, desc: unknown, soc: unknown, remove: unknown, by: string) {
  const c = posStr(client, 60), t = posStr(id, 30).toUpperCase();
  if (!c) throw new TaskError(400, "Pick the customer");
  if (!t || !/^[A-Z0-9][A-Z0-9.\- ]*$/i.test(t)) throw new TaskError(400, "Give the task ID (letters and numbers, like M14 or 7.10)");
  const all = customTasks(), list = (all[c] ||= {});
  if (remove === true) { if (!list[t]) throw new TaskError(404, "That task isn't one added here"); delete list[t]; }
  else {
    const d = posStr(desc, 200); if (!d) throw new TaskError(400, "Give the task a description");
    list[t] = { desc: d, soc: posStr(soc, 10).replace(/^(\d+)\s*(to|:)\s*(\d+)$/i, "$1:$3"), by, at: new Date().toISOString().slice(0, 10) };
  }
  if (!Object.keys(list).length) delete all[c];
  putMeta("oq_custom_tasks", all);
  console.log(`OQ task ${remove === true ? "removed" : "saved"}: ${c} ${t} by ${by}`);
  return { ok: true, customTasks: all };
}
/* One person's own changes to their required tasks (the owner, 2026-11-12, on the person's OQ panel: "if certain individuals need one
   specific task added or removed"): meta oq_person_tasks {"<customer>|<person key>": {add: [ids], drop: [ids], by, at}}, on top of
   what their rank (or position) requires. Kept by the person's key on the tracker, so a re-upload or a rank change doesn't lose them. */
type PersonTasks = { add: string[]; drop: string[]; by: string; at: string };
export const personTasks = () => metaJson<Record<string, PersonTasks>>("oq_person_tasks", {});
export function setPersonTasks(client: unknown, pkey: unknown, add: unknown, drop: unknown, by: string) {
  const c = posStr(client, 60), k = posStr(pkey, 120);
  if (!c || !k) throw new TaskError(400, "Pick the person and customer");
  if (!db.prepare("SELECT 1 AS x FROM oq_people WHERE pkey = ?").get(k)) throw new TaskError(404, "That person isn't on the OQ tracker");
  const list = (v: unknown) => (Array.isArray(v) ? [...new Set(v.map((x) => posStr(x, 30)).filter(Boolean))].slice(0, 200) : []);
  const all = personTasks(), key = `${c}|${k}`, a = list(add), d = list(drop).filter((x) => !a.includes(x));
  if (!a.length && !d.length) delete all[key]; else all[key] = { add: a, drop: d, by, at: new Date().toISOString().slice(0, 10) };
  putMeta("oq_person_tasks", all);
  console.log(`OQ person tasks: ${key} +[${a.join(",")}] -[${d.join(",")}] by ${by}`);
  return { ok: true, personTasks: all };
}
export function reprintDone(id: number, by: string) {
  const r = db.prepare("UPDATE oq_reprints SET done_at = datetime('now'), done_by = ? WHERE id = ? AND done_at IS NULL").run(by, id);
  if (!r.changes) throw new TaskError(404, "That re-print isn't open");
  return { ok: true };
}
export function setRankTasks(client: unknown, company: unknown, rank: unknown, tasks: unknown, drops?: unknown, adds?: unknown, by = "") {
  const c = posStr(client, 60), co = posStr(company, 80), r = posStr(rank, 80);
  if (!c || !co || !r) throw new TaskError(400, "Pick the customer, company and rank");
  const all = metaJson<Record<string, string[]>>("oq_rank_tasks", {}), key = `${c}|${co}|${r}`;
  if (tasks == null) delete all[key];
  else { if (!Array.isArray(tasks)) throw new TaskError(400, "Tick the tasks"); all[key] = [...new Set(tasks.map((x) => posStr(x, 30)).filter(Boolean))].slice(0, 300); }
  putMeta("oq_rank_tasks", all);
  const reprints = tasks == null ? 0 : noteDrops(c, co, r, drops, adds, by);
  return { ok: true, rankTasks: all, reprints };
}
export function setPosMerge(list: unknown, froms: unknown, to: unknown) {
  const l = posStr(list, 10); if (!/^(Bobcat|Poly)$/.test(l)) throw new TaskError(400, "Pick Bobcat or Poly");
  const F = (Array.isArray(froms) ? froms : []).map((x) => posStr(x)).filter((x) => x != null).slice(0, 200);
  if (!F.length) throw new TaskError(400, "Tick the positions to merge");
  const all = metaJson<Record<string, string>>("oq_pos_merge", {});
  if (to == null) { for (const f of F) delete all[`${l}|${f}`]; } // undo
  else {
    const T = posStr(to); if (!T) throw new TaskError(400, "Pick the name to keep");
    delete all[`${l}|${T}`]; // the name kept is its own
    for (const f of F) if (f !== T) all[`${l}|${f}`] = T;
    for (const [k, v] of Object.entries(all)) if (k.startsWith(l + "|") && F.includes(v) && v !== T) all[k] = T; // merged before into one of these: now into the kept name
  }
  putMeta("oq_pos_merge", all);
  return { ok: true, posMerge: all };
}

/** The required-task role for a position (Matrix page): key "<Bobcat|Poly>|<position>", role a Matrix role name, or "" for none. */
export function setRole(key: string, role: string | null) {
  let roles: Record<string, string> = {}; try { roles = JSON.parse((db.prepare("SELECT value FROM meta WHERE key = 'oq_roles'").get() as { value: string } | undefined)?.value || "{}"); } catch { /* none */ }
  if (role == null) delete roles[key]; else roles[key] = role;
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('oq_roles', ?)").run(JSON.stringify(roles));
  return roles;
}

/** What ISN uploads changed for one ISN ID, newest first */
export const taskLog = (ext: string) => db.prepare("SELECT client, task, before, after, by, at FROM oq_task_log WHERE ext_id = ? ORDER BY id DESC LIMIT 200").all(isnKey(ext));
