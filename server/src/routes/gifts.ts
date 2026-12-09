import { Router, Request } from "express";
import { db } from "../db";
import { whoIs, isArchitect, legalUsers, setLegalUsers } from "../access";
import { logAccess } from "../accessLog";
import { HttpError } from "../shared";
import { invoiceUsers } from "./invoices";
import { modelUsers, ROBOBID_ON } from "./models";
import { timeUploaders } from "./importTime";
import { lineupSeenUsers, setLineupSeenUsers } from "./lineup";
import "../bidBooks";

/*
  Given just to them (the owner, 2026-11-18: "give me the ability to add people and make it not hard. I want there to be a thing on the logins page
  that even for full access, gives me the option to give and take specific things"): on a person's Logins panel, the Architect ticks the things
  that are given person by person, on top of their access, full access included: each bid list (Project Management, bidBooks.ts), Legal,
  Invoices, Upload time files and RoboBid (while it's switched on). "Make a bid list for them" makes a list named after the person with them on it.
  Changes wait for Save; every one is on the person's History (logAccess). The Architect has all of them already.
*/
export const giftsRouter = Router();
const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const architect = (req: Request) => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!isArchitect(w.id)) throw new HttpError(403, "Only the Architect gives and takes these");
  return w;
};
const personOf = (req: Request) => {
  const u = db.prepare("SELECT id, name FROM users WHERE id = ? AND merged_into IS NULL").get(Number(req.params.uid)) as { id: number; name: string } | undefined;
  if (!u) throw new HttpError(404, "That person isn't on the dashboard");
  return u;
};
const setMeta = (k: string, v: unknown) => db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(k, JSON.stringify(v));

type Item = { key: string; group: string; label: string; note: string; on: (uid: number) => boolean; set: (uid: number, on: boolean, name: string) => string };
function items(): Item[] {
  const lists = db.prepare("SELECT b.id, b.name, b.auto, s.name AS co FROM bid_books b LEFT JOIN subsidiaries s ON s.id = b.subsidiary_id WHERE b.removed_at IS NULL ORDER BY b.name").all() as { id: number; name: string; auto: number; co: string | null }[];
  const inList = (b: number, uid: number) => !!db.prepare("SELECT 1 AS x FROM bid_book_people WHERE book_id = ? AND user_id = ?").get(b, uid);
  const meta = (k: string, now: number[], uid: number, on: boolean) => setMeta(k, on ? [...new Set([...now, uid])] : now.filter((x) => x !== uid));
  const out: Item[] = lists.map((b) => ({
    key: `bid:${b.id}`, group: "Bid lists (Project Management)", label: b.name, note: `Project Management${b.co ? ` in ${b.co}` : ""}: this list's bid jobs and their dollars${b.co ? `, and every ${b.co} Per Foot and Neighborhood Replacement job (weekly updates, scope footage, price list)` : ""} (no other page or tag needed)${b.auto ? ". Fills itself from Jobs (BID jobs) and the Bids page (won bids)" : ""}`,
    on: (uid) => inList(b.id, uid),
    set: (uid, on) => {
      if (on) db.prepare("INSERT OR IGNORE INTO bid_book_people (book_id, user_id) VALUES (?, ?)").run(b.id, uid);
      else db.prepare("DELETE FROM bid_book_people WHERE book_id = ? AND user_id = ?").run(b.id, uid);
      return on ? `Can see the bid list "${b.name}" on Project Management (given by the Architect)` : `The bid list "${b.name}" taken away (by the Architect)`;
    },
  }));
  out.push({ key: "legal", group: "Pages given person by person", label: "Legal", note: "Open the Legal company (with their PIN)", on: (uid) => legalUsers().includes(uid),
    set: (uid, on) => { const now = legalUsers(); setLegalUsers(on ? [...now, uid] : now.filter((x) => x !== uid)); return on ? "Can open Legal (given by the Architect)" : "Legal taken away (by the Architect)"; } });
  out.push({ key: "invoices", group: "Pages given person by person", label: "Invoices", note: "Build the Atmos man-hour invoices", on: (uid) => invoiceUsers().includes(uid),
    set: (uid, on) => { meta("invoice_users", invoiceUsers(), uid, on); return on ? "Can open Invoices (given by the Architect)" : "Invoices taken away (by the Architect)"; } });
  out.push({ key: "timeup", group: "Pages given person by person", label: "Upload time files", note: "Load the FileMaker time files on Import (check, load, undo the last one), whatever their company or areas", on: (uid) => timeUploaders().includes(uid),
    set: (uid, on) => { meta("time_upload_users", timeUploaders(), uid, on); return on ? "Can upload time files on Import (given by the Architect)" : "Upload time files taken away (by the Architect)"; } });
  out.push({ key: "luseen", group: "Pages given person by person", label: "Lineup: Seen ticks", note: "Tick each Lineup line they've looked at (Daily lineup and Calendar); their own ticks, and a line changed after it was ticked shows unseen again. They still need the Lineup page", on: (uid) => lineupSeenUsers().includes(uid),
    set: (uid, on) => { const now = lineupSeenUsers(); setLineupSeenUsers(on ? [...now, uid] : now.filter((x) => x !== uid)); return on ? "Can tick the Lineup lines they've seen (given by the Architect)" : "Lineup Seen ticks taken away (by the Architect)"; } });
  if (ROBOBID_ON) out.push({ key: "models", group: "Pages given person by person", label: "RoboBid", note: "Open the 3D job models", on: (uid) => modelUsers().includes(uid),
    set: (uid, on) => { meta("model_users", modelUsers(), uid, on); return on ? "Can open RoboBid (given by the Architect)" : "RoboBid taken away (by the Architect)"; } });
  return out;
}
const list = (uid: number) => items().map((i) => ({ key: i.key, group: i.group, label: i.label, note: i.note, on: i.on(uid) }));

/* The Architect goes to Grayson Sanders (the owner, 2026-12-09: "this is his thing now. i am handing it off. i will still have access but it is
   his now"; "yes, do all four"). One time (meta architect_grayson_2026): only when exactly one login that is on, not merged and full access is
   Grayson Sanders (by name or username gsanders); else nothing changes and it tries again at the next start. Joseph (username jwarnecke) keeps
   full access and is given, person by person, every thing the Architect had through being the Architect (each bid list, Legal, Invoices,
   Upload time files, Lineup Seen ticks, RoboBid), so he loses nothing but Logins and the Architect-only buttons. All logged on each History. */
const HANDOFF_KEY = "architect_grayson_2026";
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = ?").get(HANDOFF_KEY)) {
  const to = db.prepare(`SELECT id, name FROM users WHERE active = 1 AND merged_into IS NULL AND COALESCE(login_off, 0) = 0 AND role = 'admin'
    AND (name = 'Grayson Sanders' COLLATE NOCASE OR username = 'gsanders' COLLATE NOCASE)`).all() as { id: number; name: string }[];
  const from = db.prepare("SELECT id, name FROM users WHERE username = 'jwarnecke' COLLATE NOCASE AND merged_into IS NULL").get() as { id: number; name: string } | undefined;
  if (to.length !== 1) console.log(`Architect hand-off to Grayson Sanders: ${to.length ? "more than one matching login" : "no full-access login of his found"}; nothing changed, tried again at the next start`);
  else {
    const g = to[0], by = { id: null, name: "Dashboard update (hand-off)" } as never;
    db.exec("BEGIN");
    try {
      if (from && from.id !== g.id) {
        for (const i of items()) if (!i.on(from.id)) logAccess(by, from.id, i.key.startsWith("bid:") ? "Bid list" : i.label, `${i.set(from.id, true, from.name)} (kept when the Architect went to ${g.name})`);
        logAccess(by, from.id, "Architect", `No longer the Architect: handed to ${g.name}. Keeps full access and everything above`);
      }
      db.prepare("UPDATE users SET architect = 0").run();
      db.prepare("UPDATE users SET architect = 1 WHERE id = ?").run(g.id);
      logAccess(by, g.id, "Architect", `Made the Architect (handed over by ${from?.name || "the owner"}): the only login that opens Logins`);
      db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('architect_2026', ?)").run(JSON.stringify({ at: new Date().toISOString(), note: "superseded by the hand-off" }));
      setMeta(HANDOFF_KEY, { at: new Date().toISOString(), architect: g.name, from: from?.name || null });
      db.exec("COMMIT");
      console.log(`Architect: handed to ${g.name}`);
    } catch (e) { db.exec("ROLLBACK"); console.error("Architect hand-off failed; nothing changed", e); }
  }
}

giftsRouter.get("/:uid(\\d+)", handle((req) => {
  architect(req); const u = personOf(req);
  return { architect: isArchitect(u.id), items: list(u.id), hasOwnList: !!db.prepare("SELECT 1 AS x FROM bid_books WHERE name = ? COLLATE NOCASE AND removed_at IS NULL").get(u.name) };
}));

/** body: { on: { key: true/false, ... } } and/or { newBidList: true } (a bid list named after them, with them on it) */
giftsRouter.put("/:uid(\\d+)", handle((req) => {
  const w = architect(req), u = personOf(req), want = (req.body?.on ?? {}) as Record<string, unknown>, by = { id: w.id, name: w.name };
  if (isArchitect(u.id)) throw new HttpError(400, "The Architect has all of these already");
  const all = new Map(items().map((i) => [i.key, i]));
  for (const k of Object.keys(want)) if (!all.has(k)) throw new HttpError(400, "One of those isn't there any more. Refresh the page.");
  const done: string[] = [];
  db.exec("BEGIN");
  try {
    if (req.body?.newBidList === true) {
      if (db.prepare("SELECT 1 AS x FROM bid_books WHERE name = ? COLLATE NOCASE AND removed_at IS NULL").get(u.name)) throw new HttpError(400, `There's already a bid list called "${u.name}"`);
      const id = Number(db.prepare("INSERT INTO bid_books (name, created_by) VALUES (?, ?)").run(u.name, w.name).lastInsertRowid);
      db.prepare("INSERT INTO bid_book_people (book_id, user_id) VALUES (?, ?)").run(id, u.id);
      db.prepare("INSERT INTO bid_project_log (book_id, by_id, by_name, what) VALUES (?, ?, ?, ?)").run(id, w.id, w.name, `Made the bid list "${u.name}" with ${u.name} on it (Logins)`);
      logAccess(by, u.id, "Bid list", `A bid list "${u.name}" made for them, and they can see it (by the Architect)`); done.push(`made the bid list "${u.name}"`);
    }
    for (const [k, v] of Object.entries(want)) {
      const i = all.get(k)!, on = v === true;
      if (i.on(u.id) === on) continue;
      const what = i.set(u.id, on, u.name); logAccess(by, u.id, i.key.startsWith("bid:") ? "Bid list" : i.label, what);
      if (i.key.startsWith("bid:")) db.prepare("INSERT INTO bid_project_log (book_id, by_id, by_name, what) VALUES (?, ?, ?, ?)").run(Number(k.slice(4)), w.id, w.name, `${on ? "Gave" : "Took"} ${u.name} ${on ? "this list" : "off this list"} (Logins)`);
      done.push(`${on ? "gave" : "took away"} ${i.label}`);
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, done, items: list(u.id) };
}));
