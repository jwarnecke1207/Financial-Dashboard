import { Router, Request } from "express";
import { db, jobArea } from "../db";
import { whoIs, can, jobAllowed, deniedMessage, seesMoney, unlimited, positionsOf, Who } from "../access";
import { splitIntoBillingSegments } from "../hours";
import { checkEntryDays } from "../entryWindow";
import { reviewsPay } from "../editReview";
import { RULES } from "../rules";
import { HttpError } from "../shared";

/*
  Pipeline's week calendar on Time Entry (the owner, 2026-11-18: the paper "Daily Timesheet" crews fill out by hand, circling a letter for
  each man's job title; "a weekly view that looks like a calendar that they can just tap the days ... They are usually in the same crew the
  whole time and these projects last for weeks so just being able to tap the days and add the same hours for everyone").
  One save = one job, the days tapped, the crew (each with their letter, start and end, per diem ticked or not) and the ticket's parts the
  owner kept: the daily job description (it is also each time line's note), the equipment used (number of units, miles or hours) and
  materials / outside services. "Hours billed" and the customer signature were left off (owner).
  - Time: one line per person per day (split at the billing blocks like every entry). Someone who already has time that day overlapping
    those hours is skipped and named back. The letter is saved as the time's rank (the rulebook's PIPE_LETTERS).
  - Ticket: one per job, day and person who saved it (pipe_tickets); the crew merges into it on a later save. Its parts can be changed
    later (PUT /ticket/:id). Nothing is erased: a ticket taken off keeps removed_at.
  - Per diem: ticking it asks payroll ("the recommendation thing ... the payroll person will have to approve the per diem"):
    per_diem_asks, pending until the person doing payroll (reviewsPay) approves it with an amount (it becomes a per diem line added by
    hand, per_diem_extra) or denies it. Amounts are only for Money (seesMoney). Needs your attention: key pdask (attention.ts).
  Who: Time Entry (view to look, change to save), on jobs the login can see (jobAllowed); foremen held to the entry window like any time.
*/
export const pipeTimeRouter = Router();

db.exec(`
  CREATE TABLE IF NOT EXISTS pipe_tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL REFERENCES jobs(id),
    date TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}', -- { crew: [{ uid, letter, s, e }], desc, equipment: { name: { units, mh } }, materials: [{ vendor, desc }] }
    created_by INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_by INTEGER, updated_at TEXT,
    removed_at TEXT, removed_by INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_pipe_tickets_job ON pipe_tickets(job_id, date);
  CREATE TABLE IF NOT EXISTS per_diem_asks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    date TEXT NOT NULL,
    job_id INTEGER REFERENCES jobs(id),
    ticket_id INTEGER,
    asked_by INTEGER NOT NULL,
    asked_at TEXT NOT NULL DEFAULT (datetime('now')),
    status TEXT NOT NULL DEFAULT 'pending', -- pending / approved / denied / withdrawn
    amount REAL, decided_by TEXT, decided_at TEXT, extra_id INTEGER,
    UNIQUE (user_id, date)
  );
`);

const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
/** who changes a saved day's ticket (the security check, 2026-11-19: anyone with the job could rewrite another person's ticket and its per diem
    asks): the person who saved it, superintendents (a role whose name says superintendent) and the office (full access or every company) */
const editsTicket = (w: Who, createdBy: number) => createdBy === w.id || !!w.full || unlimited(w) || positionsOf(w.id).some((p) => /superintendent/i.test(p.name));
const me = (req: Request, level: "view" | "edit" = "view"): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "entry", level)) throw new HttpError(403, deniedMessage("entry", level));
  return w;
};
type JobRow = { id: number; jn: string; jd: string | null; status: string | null; active: number };
function jobOf(w: Who, jobNumber: unknown): JobRow {
  if (typeof jobNumber !== "string" || !jobNumber.trim()) throw new HttpError(400, "Pick a job");
  const j = db.prepare("SELECT id, job_number AS jn, description AS jd, status, active FROM jobs WHERE job_number = ?").get(jobNumber.trim()) as unknown as JobRow | undefined;
  if (!j || !jobAllowed(w, j.id)) throw new HttpError(404, "Job not found");
  return j;
}
const mins = (hm: string) => { const [h, m] = hm.split(":").map(Number); return h * 60 + (m || 0); };
const hmOf = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const blockOf = (s: number) => (s >= 1140 ? 2 : s >= 420 ? 1 : 3); // (the same billing blocks as every entry, dash.ts)
const isDate = (d: unknown): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d);
const LETTERS = new Set(RULES.PIPE_LETTERS.map((x) => x[0])), EQUIP = new Set(RULES.PIPE_EQUIPMENT);

/** the ticket's parts as sent: kept to the sheet's equipment, short text, numbers */
function parts(b: Record<string, unknown>) {
  const desc = String(b.desc ?? "").trim().slice(0, 2000);
  const equipment: Record<string, { units: number | null; mh: number | null }> = {};
  const num = (v: unknown) => { const n = Number(v); return v === "" || v == null || !Number.isFinite(n) || n < 0 ? null : Math.min(n, 100000); };
  if (b.equipment && typeof b.equipment === "object") for (const [k, v] of Object.entries(b.equipment as Record<string, { units?: unknown; mh?: unknown }>)) {
    if (!EQUIP.has(k) || !v) continue;
    const units = num(v.units), mh = num(v.mh); if (units || mh) equipment[k] = { units, mh };
  }
  const materials = (Array.isArray(b.materials) ? b.materials : []).slice(0, 30)
    .map((m: { vendor?: unknown; desc?: unknown }) => ({ vendor: String(m?.vendor ?? "").trim().slice(0, 120), desc: String(m?.desc ?? "").trim().slice(0, 300) }))
    .filter((m: { vendor: string; desc: string }) => m.vendor || m.desc);
  return { desc, equipment, materials };
}
type Crew = { uid: number; letter: string; s: number; e: number; pd?: boolean };
type TicketData = { crew: Crew[]; desc: string; equipment: Record<string, { units: number | null; mh: number | null }>; materials: { vendor: string; desc: string }[] };
const readData = (s: string): TicketData => { try { const d = JSON.parse(s); return { crew: d.crew ?? [], desc: d.desc ?? "", equipment: d.equipment ?? {}, materials: d.materials ?? [] }; } catch { return { crew: [], desc: "", equipment: {}, materials: [] }; } };

/** per diem ticked on the ticket: ask payroll; unticked: a pending ask is withdrawn (one already decided stays as payroll left it) */
function setAsk(uid: number, date: string, on: boolean, jobId: number, ticketId: number, by: number) {
  const a = db.prepare("SELECT id, status FROM per_diem_asks WHERE user_id = ? AND date = ?").get(uid, date) as { id: number; status: string } | undefined;
  if (on) {
    if (!a) db.prepare("INSERT INTO per_diem_asks (user_id, date, job_id, ticket_id, asked_by) VALUES (?, ?, ?, ?, ?)").run(uid, date, jobId, ticketId, by);
    else if (a.status === "withdrawn") db.prepare("UPDATE per_diem_asks SET status = 'pending', job_id = ?, ticket_id = ?, asked_by = ?, asked_at = datetime('now') WHERE id = ?").run(jobId, ticketId, by, a.id);
  } else if (a?.status === "pending") db.prepare("UPDATE per_diem_asks SET status = 'withdrawn' WHERE id = ?").run(a.id);
}

/* a job's tickets (the last 120 days), the per diem asks on them, and the crew to start from (this login's latest ticket here, else anyone's) */
pipeTimeRouter.get("/job/:job", handle((req) => {
  const w = me(req), j = jobOf(w, req.params.job);
  const rows = db.prepare(`SELECT t.id, t.date, t.data, t.created_by AS byId, u.name AS by FROM pipe_tickets t LEFT JOIN users u ON u.id = t.created_by
    WHERE t.job_id = ? AND t.removed_at IS NULL AND t.date >= date((SELECT MAX(date) FROM pipe_tickets WHERE job_id = ?), '-120 days') ORDER BY t.date, t.id`).all(j.id, j.id) as unknown as { id: number; date: string; data: string; byId: number; by: string | null }[];
  const ids = new Set<number>(); const tickets = rows.map((r) => { const d = readData(r.data); d.crew.forEach((c) => ids.add(c.uid)); return { id: r.id, date: r.date, by: r.by ?? "", mine: r.byId === w.id, canEdit: editsTicket(w, r.byId), ...d }; });
  const last = [...tickets].reverse().find((t) => t.mine) ?? tickets[tickets.length - 1] ?? null;
  const people = ids.size ? db.prepare(`SELECT id, name, external_id AS ext, active, rank FROM users WHERE id IN (${[...ids].map(() => "?").join(",")})`).all(...ids) as unknown as { id: number; name: string; ext: string | null; active: number; rank: string | null }[] : [];
  const dates = [...new Set(tickets.map((t) => t.date))];
  const asks = ids.size && dates.length ? db.prepare(`SELECT user_id AS uid, date, status FROM per_diem_asks WHERE status <> 'withdrawn' AND date IN (${dates.map(() => "?").join(",")}) AND user_id IN (${[...ids].map(() => "?").join(",")})`).all(...dates, ...ids) : [];
  return { job: j.jn, tickets, lastId: last?.id ?? null, people, asks };
}));

/* the week save: time for every person on every day tapped, the day's ticket, per diem asks */
pipeTimeRouter.post("/week", handle((req) => {
  const w = me(req, "edit"), b = (req.body ?? {}) as Record<string, unknown>, j = jobOf(w, b.job);
  if (j.status === "closed") throw new HttpError(400, "That job is closed. An admin can reopen it from the Jobs tab.");
  if (!j.active) throw new HttpError(400, "That job is inactive");
  const dates = [...new Set(Array.isArray(b.dates) ? b.dates : [])];
  if (!dates.length || !dates.every(isDate) || dates.length > 31) throw new HttpError(400, "Tap at least one day");
  const crewIn = Array.isArray(b.crew) ? b.crew as Record<string, unknown>[] : [];
  const crew: Crew[] = [], seen = new Set<number>();
  for (const c of crewIn) {
    const uid = Number(c.uid), s = Number(c.s), e = Number(c.e), letter = String(c.letter ?? "");
    if (!Number.isInteger(uid) || seen.has(uid)) continue; seen.add(uid);
    if (!LETTERS.has(letter)) throw new HttpError(400, "Pick a letter (S, F, O, L or W) for everyone");
    if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e > 1440 || e <= s) throw new HttpError(400, "Each person needs a start and an end time on the same day");
    crew.push({ uid, letter, s, e, pd: !!c.pd });
  }
  if (!crew.length) throw new HttpError(400, "Add at least one person");
  // each day's ticket (the owner, 2026-11-18: it "possibly changes" day to day): days[date] = { desc, equipment, materials }, else the one sent for all
  const perDay = (b.days && typeof b.days === "object" ? b.days : {}) as Record<string, Record<string, unknown>>, one = parts(b);
  const partsOf = new Map((dates as string[]).map((d) => [d, perDay[d] && typeof perDay[d] === "object" ? parts(perDay[d]) : one]));
  const noDesc = [...partsOf].find(([, x]) => !x.desc); if (noDesc) throw new HttpError(400, `The daily job description is required (${+noDesc[0].slice(5, 7)}/${+noDesc[0].slice(8)})`);
  checkEntryDays(w, dates as string[]); // foremen: this week, and last week until 9 AM Monday
  const users = db.prepare(`SELECT id, name, active, subsidiary_id AS sid FROM users WHERE id IN (${crew.map(() => "?").join(",")})`).all(...crew.map((c) => c.uid)) as unknown as { id: number; name: string; active: number; sid: number | null }[];
  if (users.length !== crew.length) throw new HttpError(400, "One of those people isn't in the app");
  const off = users.filter((u) => !u.active); if (off.length) throw new HttpError(400, `${off.map((u) => u.name).join(", ")} ${off.length === 1 ? "is" : "are"} dismissed, so time can't be entered for them`);
  if (!unlimited(w) && users.some((u) => u.sid !== w.company)) throw new HttpError(403, "You can only enter time for your own company");
  const nameOf = new Map(users.map((u) => [u.id, u.name]));

  const has = db.prepare("SELECT start_time AS s, end_time AS f FROM time_entries WHERE user_id = ? AND date = ?");
  const ins = db.prepare("INSERT INTO time_entries (user_id, job_id, date, start_time, end_time, hours, notes, created_by, rank, block) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const skipped: { name: string; date: string }[] = [];
  let created = 0, hours = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const date of (dates as string[]).sort()) {
      const saved: Crew[] = [], p = partsOf.get(date)!;
      for (const c of crew) {
        const clash = (has.all(c.uid, date) as unknown as { s: string; f: string }[]).some((x) => mins(x.s) < c.e && c.s < (mins(x.f) || 1440));
        if (clash) { skipped.push({ name: nameOf.get(c.uid)!, date }); continue; }
        for (const sg of splitIntoBillingSegments(hmOf(c.s), hmOf(c.e))) {
          ins.run(c.uid, j.id, date, sg.startTime, sg.endTime, sg.hours, p.desc, w.id, RULES.pipeRank(c.letter), blockOf(mins(sg.startTime)));
          created++; hours += sg.hours;
        }
        saved.push(c);
      }
      if (!saved.length) continue;
      const t = db.prepare("SELECT id, data FROM pipe_tickets WHERE job_id = ? AND date = ? AND created_by = ? AND removed_at IS NULL ORDER BY id DESC LIMIT 1").get(j.id, date, w.id) as { id: number; data: string } | undefined;
      let tid: number;
      if (t) {
        const d = readData(t.data), byUid = new Map(d.crew.map((c) => [c.uid, c]));
        for (const c of saved) byUid.set(c.uid, { uid: c.uid, letter: c.letter, s: c.s, e: c.e });
        db.prepare("UPDATE pipe_tickets SET data = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify({ ...p, crew: [...byUid.values()] }), w.id, t.id);
        tid = t.id;
      } else {
        tid = Number(db.prepare("INSERT INTO pipe_tickets (job_id, date, data, created_by) VALUES (?, ?, ?, ?)").run(j.id, date, JSON.stringify({ ...p, crew: saved.map(({ pd: _pd, ...c }) => c) }), w.id).lastInsertRowid);
      }
      for (const c of saved) if (c.pd) setAsk(c.uid, date, true, j.id, tid, w.id);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    if (String((e as Error).message).includes("UNIQUE")) throw new HttpError(409, "One of those entries already exists (same person, job, date and times)");
    throw e;
  }
  return { created, hours: Math.round(hours * 100) / 100, skipped };
}));

/* a saved day's ticket: change its description, equipment, materials and who asks for per diem (the time itself is changed on Time History) */
pipeTimeRouter.put("/ticket/:id(\\d+)", handle((req) => {
  const w = me(req, "edit"), b = (req.body ?? {}) as Record<string, unknown>;
  const t = db.prepare("SELECT t.id, t.job_id AS jid, t.date, t.data, t.created_by AS byId, j.job_number AS jn FROM pipe_tickets t JOIN jobs j ON j.id = t.job_id WHERE t.id = ? AND t.removed_at IS NULL").get(Number(req.params.id)) as { id: number; jid: number; date: string; data: string; byId: number; jn: string } | undefined;
  if (!t || !jobAllowed(w, t.jid)) throw new HttpError(404, "Ticket not found");
  if (!editsTicket(w, t.byId)) throw new HttpError(403, "This ticket was saved by someone else. They, a superintendent or the office can change it.");
  checkEntryDays(w, [t.date]);
  const p = parts(b); if (!p.desc) throw new HttpError(400, "The daily job description is required");
  const d = readData(t.data), pd = (b.pd && typeof b.pd === "object" ? b.pd : {}) as Record<string, unknown>;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE pipe_tickets SET data = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify({ ...d, ...p }), w.id, t.id);
    for (const c of d.crew) if (String(c.uid) in pd) setAsk(c.uid, t.date, !!pd[String(c.uid)], t.jid, t.id, w.id);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true };
}));

/* ---- per diem asks, for the person doing payroll ---- */
const payer = (req: Request): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!reviewsPay(w) || !seesMoney(w)) throw new HttpError(403, "Only payroll decides per diem asks");
  return w;
};
export const pendingPdAsks = () => (db.prepare("SELECT COUNT(*) AS n FROM per_diem_asks WHERE status = 'pending'").get() as { n: number }).n;
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
pipeTimeRouter.get("/pd-asks", handle((req) => {
  payer(req);
  const rows = db.prepare(`SELECT a.id, a.date, a.status, a.amount, a.asked_at AS askedAt, a.decided_by AS decidedBy, a.decided_at AS decidedAt, u.name AS employee, u.external_id AS empNo,
      j.job_number AS job, j.description AS jobDesc, b.name AS askedBy, (SELECT te.rank FROM time_entries te WHERE te.user_id = a.user_id AND te.date = a.date AND te.job_id = a.job_id LIMIT 1) AS rank
    FROM per_diem_asks a JOIN users u ON u.id = a.user_id LEFT JOIN jobs j ON j.id = a.job_id LEFT JOIN users b ON b.id = a.asked_by
    WHERE a.status = 'pending' OR (a.status IN ('approved', 'denied') AND a.decided_at >= datetime('now', '-14 days')) ORDER BY a.status <> 'pending', a.date, u.name LIMIT 500`).all() as unknown as { job: string | null; jobDesc: string | null; rank: string | null; [k: string]: unknown }[];
  // what payroll already pays that day without the ask: the town rule on the job, and the welder per diem (so it isn't paid twice)
  const rules = (db.prepare("SELECT kind, pattern, amount FROM per_diem_rules").all() as unknown as { kind: string; pattern: string; amount: number }[]);
  const wm = db.prepare("SELECT value FROM meta WHERE key = 'per_diem_welder'").get() as { value: string } | undefined;
  const welder = wm ? JSON.parse(wm.value) as { amount: number; ranks: string[] } : { amount: 0, ranks: [] };
  const last = db.prepare("SELECT amount FROM per_diem_asks WHERE status = 'approved' ORDER BY decided_at DESC LIMIT 1").get() as { amount: number } | undefined;
  return { last: last?.amount ?? null, asks: rows.map((r) => {
    let rule = 0; for (const x of rules) { const hit = x.kind === "area" ? jobArea(r.job || "") === x.pattern.toUpperCase() : new RegExp("\\b" + escRe(x.pattern) + "\\b", "i").test(r.jobDesc || ""); if (hit && x.amount > rule) rule = x.amount; }
    return { ...r, rule, welder: welder.ranks.map((x) => x.toUpperCase()).includes(String(r.rank || "").toUpperCase()) ? welder.amount : 0 };
  }) };
}));
pipeTimeRouter.post("/pd-asks/:id(\\d+)/:act(approve|deny)", handle((req) => {
  const w = payer(req);
  const a = db.prepare("SELECT a.id, a.user_id AS uid, a.date, a.status, j.job_number AS jn, b.name AS askedBy FROM per_diem_asks a LEFT JOIN jobs j ON j.id = a.job_id LEFT JOIN users b ON b.id = a.asked_by WHERE a.id = ?").get(Number(req.params.id)) as { id: number; uid: number; date: string; status: string; jn: string | null; askedBy: string | null } | undefined;
  if (!a) throw new HttpError(404, "Not found");
  if (a.status !== "pending") throw new HttpError(409, "That ask was already decided or taken back");
  if (req.params.act === "deny") { db.prepare("UPDATE per_diem_asks SET status = 'denied', decided_by = ?, decided_at = datetime('now') WHERE id = ?").run(w.name, a.id); return { ok: true }; }
  const amount = Number(req.body?.amount); if (!(amount > 0) || amount > 1000) throw new HttpError(400, "Type the per diem amount to pay");
  db.exec("BEGIN IMMEDIATE");
  try {
    const x = db.prepare("INSERT INTO per_diem_extra (user_id, date, amount, note, pay_type, created_by) VALUES (?, ?, ?, ?, 'Per Diem', ?)")
      .run(a.uid, a.date, amount, `Asked on the Pipeline ticket${a.askedBy ? " by " + a.askedBy : ""}${a.jn ? " (" + a.jn + ")" : ""}`.slice(0, 200), w.name);
    db.prepare("UPDATE per_diem_asks SET status = 'approved', amount = ?, decided_by = ?, decided_at = datetime('now'), extra_id = ? WHERE id = ?").run(amount, w.name, Number(x.lastInsertRowid), a.id);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true };
}));
