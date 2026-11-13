import { db } from "./db";
import { Who, splitAreas, unlimited } from "./access";
import { taskData } from "./oqIsn";
import { addDays } from "./shared";
import { RULES } from "./rules";

/*
  OQs running out, for the people a superintendent or foreman is over (the owner, 2026-11-12: "allowing notifications from other subsidiaries
  ... giving them a heads up if someones OQs are expiring this week"; superintendents and foremen, the next 7 days plus the last 30).
  The OQ data lives in the OQs company; the heads-up reaches the field without the OQ pages. Only what the OQ pages count: a person's
  REQUIRED tasks (their rank's list on the OQ Matrix, else their position's, else their Matrix role; their own added / taken-off tasks;
  Poly people count Atmos only; superintendents need none unless ticked). Who needs what is the rulebook's (web/rules.js: oqReqFor,
  oqNoneFor...), the same rules the OQ pages use.
  Who: a superintendent, the people in their company and areas (lineupAreas; no areas = their whole company); a foreman, their crew
  (people on the same job and day on 2+ days in the 14 days up to their last time entry: oq.ts crewOf). Name, customer, task, date and
  the OQ team's status only: no IDs, phones or notes.
*/
type TaskRow = [string, string];
type TPerson = { client: string; ext: string; name: string; pid: number | null; uid: number | null; tasks: TaskRow[] };
type Role = { name: string; items: { id?: string; desc?: string; label?: string }[] };
type Client = { client: string; source: string; col: string | null; roles: Role[]; desc: Record<string, string>; by: Map<number, TPerson> };
type P = { id: number; pkey: string; list: string; name: string; emp_no: string | null; title: string; rawTitle: string; company: string | null; rank: string | null;
  uid: number | null; areas: string[]; active: boolean; isnOnly: boolean; contacted: number; in_sheet: number; [col: string]: unknown };
export type Due = { uid: number; name: string; tasks: { client: string; task: string; desc: string; expires: string }[]; status: string[] };

const CUST = RULES.OQ_CUST, cap = RULES.oqCap, polyOnly = RULES.oqPolyOnly, custOk = RULES.oqCustOk; // the rulebook (web/rules.js)

type Data = { people: P[]; clients: Client[]; T: ReturnType<typeof taskData>; lists: { kind: string; emp_no: string | null; data: Record<string, unknown> }[] };
let cache: { at: number; d: Data } | null = null;
function load(): Data {
  if (cache && Date.now() - cache.at < 60e3) return cache.d;
  const T = taskData();
  const emps = db.prepare(`SELECT u.id, u.name, u.external_id AS e, u.active, u.rank, u.areas, s.name AS company FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id
    WHERE u.external_id IS NOT NULL AND u.external_id <> '' AND u.merged_into IS NULL ORDER BY u.active`).all() as { id: number; name: string; e: string; active: number; rank: string | null; areas: string | null; company: string | null }[];
  const byNo = new Map(emps.map((u) => [String(u.e).trim(), u])), byId = new Map(emps.map((u) => [u.id, u]));
  const posMerge = (T as unknown as { posMerge: Record<string, string> }).posMerge || {};
  const people: P[] = (db.prepare("SELECT * FROM oq_people ORDER BY name").all() as Record<string, unknown>[]).map((r) => {
    const u = r.emp_no ? byNo.get(String(r.emp_no)) : undefined, raw = String(r.title || "").replace(/\s+/g, " ").trim();
    return { ...r, id: r.id as number, pkey: String(r.pkey), list: String(r.list), name: cap(String(r.name)), emp_no: (r.emp_no as string) ?? null, rawTitle: raw, title: posMerge[`${r.list}|${raw}`] || raw,
      company: u?.company ?? null, rank: u?.rank ?? null, uid: u?.id ?? null, areas: u ? splitAreas(u.areas) : [], active: u ? !!u.active : false, isnOnly: false, contacted: Number(r.contacted || 0), in_sheet: Number(r.in_sheet || 0) } as P;
  });
  let matrix: { name: string; roles: Role[] }[] = []; try { matrix = JSON.parse((db.prepare("SELECT value FROM meta WHERE key = 'oq_matrix'").get() as { value: string } | undefined)?.value || "[]"); } catch { /* none */ }
  const custom = ((T as unknown as { customTasks?: Record<string, Record<string, { desc?: string }>> }).customTasks) || {};
  const clients: Client[] = (T.metas as { source: string; client: string; col?: string | null }[]).filter((m) => m.source === "ISN").sort((a, b) => RULES.oqClientOrder(a.client) - RULES.oqClientOrder(b.client) || a.client.localeCompare(b.client)).map((m) => {
    const mx = RULES.oqMatrixFor(matrix, m.client), roles = mx ? mx.roles : [];
    const desc: Record<string, string> = {}; for (const r of roles) for (const i of r.items) if (i.id && i.desc && !desc[i.id]) desc[i.id] = i.desc;
    for (const [id, x] of Object.entries(custom[m.client] || {})) if (x.desc) desc[id] = x.desc;
    return { client: m.client, source: m.source, col: m.col || RULES.OQ_CLIENT_COL[m.client] || null, roles, desc, by: new Map<number, TPerson>() };
  });
  const cl = (c: string) => clients.find((m) => m.client === c);
  let neg = 0; const solo = new Map<string, number>();
  for (const t of T.people as unknown as TPerson[]) {
    const m = cl(t.client); if (!m) continue;
    if (t.pid) { m.by.set(t.pid, t); continue; }
    let id = solo.get(t.ext); if (id != null) { m.by.set(id, t); continue; }
    id = --neg; solo.set(t.ext, id); m.by.set(id, t); const e = t.uid ? byId.get(t.uid) : undefined;
    people.push({ id, isnOnly: true, pkey: "isn:" + t.ext, list: "ISN", name: cap(t.name), emp_no: e?.e ?? null, title: "", rawTitle: "", company: null, rank: null, uid: t.uid, areas: e ? splitAreas(e.areas) : [], active: !!t.uid && (e ? !!e.active : true), contacted: 0, in_sheet: 0 });
  }
  const lists = (db.prepare("SELECT kind, emp_no, data FROM oq_lists").all() as { kind: string; emp_no: string | null; data: string }[]).map((l) => { let data = {}; try { data = JSON.parse(l.data); } catch { /* none */ } return { kind: l.kind, emp_no: l.emp_no, data }; });
  cache = { at: Date.now(), d: { people, clients, T, lists } }; return cache.d;
}

/** a person's required tasks running out between `from` and `to` (and their workbook dates where there's no task list) */
function dueOf(d: Data, p: P, from: string, to: string) {
  const T = d.T as unknown as { roles: Record<string, string>; posTasks: Record<string, string[]>; rankTasks: Record<string, string[]>; personTasks?: Record<string, { add?: string[]; drop?: string[] }> };
  const out: Due["tasks"] = [], none = new Set<string>(), haveTasks = new Set<string>(), noneFlags: boolean[] = [];
  const inWin = (x: string) => !!x && x >= from && x <= to;
  for (const m of d.clients) {
    const t = m.by.get(p.id) || null;
    // required: the rulebook's (rank's list > position's list > Matrix role; then their own added / taken-off tasks)
    const rf = RULES.oqReqFor(T, m, p), req = rf.req, col = m.col || "x:" + m.client, isNone = RULES.oqNoneFor(rf, p);
    noneFlags.push(isNone);
    if (isNone) { none.add(col); if (col === "atmos" && polyOnly(p)) none.add("fusion"); continue; }
    if (!t || !custOk(p, col)) continue;
    haveTasks.add(col); if (col === "atmos" && polyOnly(p)) haveTasks.add("fusion");
    const cnt = RULES.oqCounted(req, t.tasks);
    for (const [c, x] of cnt) if (inWin(x)) out.push({ client: col === "atmos" && polyOnly(p) && RULES.oqFusionTask(c) ? "Fusion" : m.client, task: c, desc: m.desc[c] || "", expires: x });
  }
  if (RULES.oqNoneAtAll(noneFlags, p)) return null; // needs no OQs at all
  for (const [k, label] of CUST) { // a customer with no task list for them: the workbook's soonest date
    if (haveTasks.has(k) || none.has(k) || !custOk(p, k)) continue;
    const x = String(p[k] || ""); if (inWin(x)) out.push({ client: label, task: "", desc: "", expires: x });
  }
  return out.sort((a, b) => a.expires.localeCompare(b.expires) || a.task.localeCompare(b.task, undefined, { numeric: true }));
}
function statusOf(d: Data, p: P) {
  const s: string[] = [];
  for (const l of d.lists) if (p.emp_no && l.emp_no === p.emp_no) {
    const v = l.data as { test?: string; evaluated?: unknown; done?: unknown };
    if (l.kind === "sched") s.push("Testing " + (/^\d{4}-/.test(v.test || "") ? `${+v.test!.slice(5, 7)}/${+v.test!.slice(8, 10)}` : v.test || "scheduled"));
    if (l.kind === "evals" && !v.evaluated) s.push(v.done ? "Test done, eval pending" : "Eval pending");
    if (l.kind === "hires") s.push("New hire");
  }
  if (p.contacted) s.push("Contacted");
  return [...new Set(s)];
}

const isRole = (uid: number, re: string) => !!db.prepare("SELECT 1 AS x FROM user_positions up JOIN access_positions a ON a.id = up.pos_id WHERE up.user_id = ? AND lower(a.name) LIKE ? LIMIT 1").get(uid, re);
export const isSuperRole = (w: Who) => isRole(w.id, "%superintendent%");
export const isForemanRole = (w: Who) => isRole(w.id, "%foreman%");
/** the people a login is over: a superintendent's company and areas, a foreman's crew (both, when they're both) */
export function myPeople(w: Who, areasOf: (w: Who) => Set<string>, crewOf: (uid: number) => { id: number }[], given = false) {
  const sup = isSuperRole(w) || given, fore = isForemanRole(w), ids = new Set<number>();
  if (fore) for (const c of crewOf(w.id)) ids.add(c.id);
  let area: { co: string | null; areas: Set<string> | null } | null = null;
  if (sup) {
    const co = w.company ?? w.subsidiaryId, coName = co != null ? (db.prepare("SELECT name FROM subsidiaries WHERE id = ?").get(co) as { name: string } | undefined)?.name ?? null : null;
    const A = areasOf(w); area = { co: unlimited(w) && !w.areas.length ? null : coName, areas: A.size ? A : null };
  }
  return { ids, area, fore, sup };
}
/** OQs running out (next 7 days) or run out (last 30 days) for the people this login is over */
export function oqDueFor(w: Who, areasOf: (w: Who) => Set<string>, crewOf: (uid: number) => { id: number }[], given = false): { who: "crew" | "areas" | "both"; people: Due[] } {
  const d = load(), today = new Date().toISOString().slice(0, 10), from = addDays(today, -30), to = addDays(today, 7);
  const me = myPeople(w, areasOf, crewOf, given), out: Due[] = [], seen = new Set<number>();
  for (const p of d.people) {
    if (!p.uid || !p.active || p.uid === w.id || seen.has(p.uid) || (!p.in_sheet && !p.isnOnly)) continue;
    const mine = me.ids.has(p.uid) || (!!me.area && (!me.area.co || p.company === me.area.co) && (!me.area.areas || p.areas.some((a) => me.area!.areas!.has(a))));
    if (!mine) continue;
    const tasks = dueOf(d, p, from, to); if (!tasks?.length) continue;
    seen.add(p.uid); out.push({ uid: p.uid, name: p.name, tasks, status: statusOf(d, p) });
  }
  out.sort((a, b) => a.tasks[0].expires.localeCompare(b.tasks[0].expires) || a.name.localeCompare(b.name));
  return { who: me.sup && me.fore ? "both" : me.fore ? "crew" : "areas", people: out };
}
