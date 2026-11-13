import express, { Router, Request } from "express";
import { db } from "../db";
import { whoIs, can, splitAreas, Who } from "../access";
import { logAccess } from "../accessLog";
import { HttpError } from "../shared";
import { pushTo, pushPublicKey, saveSub, dropSub, devicesOf } from "../push";

/*
  Announcements and phone notifications (the owner, 2026-11-12: "send out one message to the whole company"; "do the announcements and
  phone push").
  - An announcement goes to everyone, or to some companies, areas or roles (any of the ones picked). Who gets it is fixed when it's sent
    (announcement_to), so "who has read it" stays true. It shows at the top of Choose a company and Home until the person presses Got it
    (announcement_reads); Important ones stand out. Sending: full access, and roles with the "Send announcements" tag. Taking one down
    hides it (removed_at); nothing is deleted. Each send is in the access history.
  - Phone notifications: each device turns them on itself (push.ts). Announcements always go to the phones of the people they're for;
    "Needs your attention" lines go too unless the person turns that off (users.push_att = 0; attention.ts pushAttention).
*/
db.exec(`CREATE TABLE IF NOT EXISTS announcements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', important INTEGER NOT NULL DEFAULT 0,
  aud TEXT NOT NULL,                       -- who it's for: {"all":true} or {"cos":[names],"areas":[codes],"roles":[position ids]}
  aud_text TEXT NOT NULL DEFAULT '',       -- the same in words ("Poly Distribution; areas D01, D04")
  by_id INTEGER, by_name TEXT, at TEXT NOT NULL DEFAULT (datetime('now')),
  sent_to INTEGER NOT NULL DEFAULT 0, phones INTEGER NOT NULL DEFAULT 0,
  removed_at TEXT, removed_by TEXT);
CREATE TABLE IF NOT EXISTS announcement_to (ann_id INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY (ann_id, user_id));
CREATE INDEX IF NOT EXISTS idx_ann_to_user ON announcement_to(user_id);
CREATE TABLE IF NOT EXISTS announcement_reads (ann_id INTEGER NOT NULL, user_id INTEGER NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (ann_id, user_id));`);
try { db.exec("ALTER TABLE users ADD COLUMN push_att INTEGER NOT NULL DEFAULT 1"); } catch { /* there already */ }

export const notifyRouter = Router();
const handle = (fn: (req: Request) => unknown) => async (req: Request, res: express.Response) => {
  try { res.json(await fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const me = (req: Request): Who => { const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive"); return w; };
const maySend = (w: Who) => w.full || can(w, "announce", "edit");
/* The Safety team sends announcements too (the owner, 2026-11-13: "id also like the safety team to have the ability to send announcements"):
   once, every role with "safety" in its name gets the Send announcements tag (logged on the role; take it off in Logins > Roles). */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'safety_announce_2026'").get()) {
  const got: string[] = [];
  for (const r of db.prepare("SELECT id, name, access FROM access_positions WHERE name LIKE '%safety%'").all() as { id: number; name: string; access: string }[]) {
    try {
      const a = JSON.parse(r.access || "{}"); a.pages = a.pages || {}; if (a.pages.announce === "edit") continue;
      a.pages.announce = "edit"; db.prepare("UPDATE access_positions SET access = ?, updated_by = 'Dashboard update', updated_at = datetime('now') WHERE id = ?").run(JSON.stringify(a), r.id);
      logAccess({ id: null, name: "Dashboard update" } as never, null, `Position ${r.name}`, "Send announcements: added (the owner asked for the Safety team to send announcements)"); got.push(r.name);
    } catch (e) { console.error("safety announce", e); }
  }
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('safety_announce_2026', ?)").run(JSON.stringify({ at: new Date().toISOString(), roles: got }));
  console.log(`Send announcements given to: ${got.join(", ") || "no role with safety in its name"}`);
}
const sender = (req: Request) => { const w = me(req); if (!maySend(w)) throw new HttpError(403, "Sending announcements is for full access and roles with the Send announcements tag"); return w; };
const str = (v: unknown, n: number) => (v == null ? "" : String(v)).replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, n);

/* ---------- who an announcement is for ---------- */
type Aud = { all?: boolean; cos?: string[]; areas?: string[]; roles?: number[]; people?: number[] }; // (people: one person or a few, by login; the owner, 2026-11-12)
/** people who use the dashboard: on, not merged, sign-in not turned off, and set up to sign in (two-step codes or Microsoft) */
const USERS = "u.active = 1 AND u.merged_into IS NULL AND COALESCE(u.login_off, 0) = 0 AND (COALESCE(u.mfa_on, 0) = 1 OR COALESCE(u.ms_email, '') <> '')";
function cleanAud(b: unknown): Aud {
  const a = (b ?? {}) as Record<string, unknown>; if (a.all === true) return { all: true };
  const list = (v: unknown) => (Array.isArray(v) ? v : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 100);
  const ids = (v: unknown) => list(v).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  return { cos: list(a.cos), areas: list(a.areas).map((x) => x.toUpperCase()), roles: ids(a.roles), people: ids(a.people) };
}
const audEmpty = (a: Aud) => !a.all && !a.cos?.length && !a.areas?.length && !a.roles?.length && !a.people?.length;
function recipients(a: Aud): number[] {
  const rows = db.prepare(`SELECT u.id, u.areas, s.name AS co FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id WHERE ${USERS}`).all() as { id: number; areas: string | null; co: string | null }[];
  if (a.all) return rows.map((r) => r.id);
  const cos = new Set((a.cos || []).map((c) => c.toLowerCase())), areas = new Set(a.areas || []), people = new Set(a.people || []);
  const inRole = new Set<number>(); if (a.roles?.length) for (const r of db.prepare(`SELECT DISTINCT user_id AS u FROM user_positions WHERE pos_id IN (${a.roles.map(() => "?").join(",")})`).all(...a.roles) as { u: number }[]) inRole.add(r.u);
  return rows.filter((r) => people.has(r.id) || (r.co && cos.has(r.co.toLowerCase())) || splitAreas(r.areas).some((x) => areas.has(x)) || inRole.has(r.id)).map((r) => r.id);
}
function audText(a: Aud) {
  if (a.all) return "Everyone";
  const roleName = (id: number) => (db.prepare("SELECT name FROM access_positions WHERE id = ?").get(id) as { name: string } | undefined)?.name ?? `role ${id}`;
  const who = (id: number) => (db.prepare("SELECT name FROM users WHERE id = ?").get(id) as { name: string } | undefined)?.name ?? `#${id}`;
  return [a.people?.length ? (a.people.length > 5 ? `${a.people.slice(0, 5).map(who).join(", ")} and ${a.people.length - 5} more` : a.people.map(who).join(", ")) : "", a.cos?.length ? a.cos.join(", ") : "", a.areas?.length ? `areas ${a.areas.join(", ")}` : "", a.roles?.length ? a.roles.map(roleName).join(", ") : ""].filter(Boolean).join("; ");
}

/* ---------- reading ---------- */
/** mine: the ones not read yet, and the last 60 days' */
notifyRouter.get("/ann", handle((req) => {
  const w = me(req);
  const rows = db.prepare(`SELECT a.id, a.title, a.body, a.important, a.by_name AS by, a.at, r.at AS read FROM announcement_to t JOIN announcements a ON a.id = t.ann_id
    LEFT JOIN announcement_reads r ON r.ann_id = a.id AND r.user_id = t.user_id
    WHERE t.user_id = ? AND a.removed_at IS NULL AND (r.at IS NULL OR a.at >= datetime('now', '-60 days')) ORDER BY a.at DESC LIMIT 100`).all(w.id) as { important: number; read: string | null }[];
  return { items: rows.map((r) => ({ ...r, important: !!r.important })), maySend: maySend(w) };
}));
notifyRouter.post("/ann/:id(\\d+)/read", handle((req) => {
  const w = me(req), id = Number(req.params.id);
  if (!db.prepare("SELECT 1 AS x FROM announcement_to WHERE ann_id = ? AND user_id = ?").get(id, w.id)) throw new HttpError(404, "Not one of yours");
  db.prepare("INSERT OR IGNORE INTO announcement_reads (ann_id, user_id) VALUES (?, ?)").run(id, w.id); return { ok: true };
}));

/* ---------- sending ---------- */
/** what to pick from: companies, areas and roles */
notifyRouter.get("/ann/options", handle((req) => {
  sender(req);
  const cos = (db.prepare(`SELECT DISTINCT s.name FROM users u JOIN subsidiaries s ON s.id = u.subsidiary_id WHERE ${USERS} ORDER BY s.name`).all() as { name: string }[]).map((r) => r.name);
  const areas = [...new Set((db.prepare(`SELECT u.areas FROM users u WHERE ${USERS}`).all() as { areas: string | null }[]).flatMap((r) => splitAreas(r.areas)))].sort();
  const roles = db.prepare(`SELECT p.id, p.name, COUNT(DISTINCT u.id) AS n FROM access_positions p JOIN user_positions up ON up.pos_id = p.id JOIN users u ON u.id = up.user_id WHERE ${USERS} GROUP BY p.id ORDER BY p.sort, p.name`).all();
  const people = db.prepare(`SELECT u.id, u.name FROM users u WHERE ${USERS} ORDER BY u.name`).all();
  return { cos, areas, roles, people, everyone: recipients({ all: true }).length };
}));
notifyRouter.post("/ann/count", express.json(), handle((req) => { sender(req); const a = cleanAud(req.body?.aud); const ids = audEmpty(a) ? [] : recipients(a); return { people: ids.length, phones: ids.length ? (db.prepare(`SELECT COUNT(DISTINCT user_id) AS n FROM push_subs WHERE user_id IN (${ids.map(() => "?").join(",")})`).get(...ids) as { n: number }).n : 0 }; }));
notifyRouter.post("/ann", express.json(), handle(async (req) => {
  const w = sender(req), title = str(req.body?.title, 120), body = str(req.body?.body, 4000), important = req.body?.important === true, a = cleanAud(req.body?.aud);
  if (!title) throw new HttpError(400, "Give it a title");
  if (audEmpty(a)) throw new HttpError(400, "Pick who it's for");
  const ids = recipients(a); if (!ids.length) throw new HttpError(400, "Nobody who uses the dashboard is in that group");
  const text = audText(a);
  const id = Number(db.prepare("INSERT INTO announcements (title, body, important, aud, aud_text, by_id, by_name, sent_to) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(title, body, important ? 1 : 0, JSON.stringify(a), text, w.id, w.name, ids.length).lastInsertRowid);
  const ins = db.prepare("INSERT OR IGNORE INTO announcement_to (ann_id, user_id) VALUES (?, ?)");
  db.exec("BEGIN"); try { for (const u of ids) ins.run(id, u); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
  db.prepare("INSERT OR IGNORE INTO announcement_reads (ann_id, user_id) VALUES (?, ?)").run(id, w.id); // (the sender has read it)
  logAccess({ id: w.id, name: w.name }, null, "Announcement sent", `${title} → ${text} (${ids.length} people)`);
  // phones: in the background (the send doesn't wait on the push services)
  void pushTo(ids, { title: `${important ? "Important: " : ""}${title}`, body: body || "Open the dashboard to read it.", url: "/?ann=" + id, tag: "ann" + id, urgent: important })
    .then((n) => { db.prepare("UPDATE announcements SET phones = ? WHERE id = ?").run(n, id); console.log(`Announcement ${id}: ${ids.length} ${ids.length === 1 ? "person" : "people"}, ${n} phone${n === 1 ? "" : "s"} reached`); }).catch((e) => console.error("announcement push:", e));
  return { ok: true, id, people: ids.length };
}));
/** what was sent (everyone who sends sees all of them), with how many have read each */
notifyRouter.get("/ann/sent", handle((req) => {
  sender(req);
  return { items: db.prepare(`SELECT a.id, a.title, a.important, a.aud_text AS aud, a.by_name AS by, a.at, a.sent_to AS people, a.phones, a.removed_at AS removed,
      (SELECT COUNT(*) FROM announcement_reads r JOIN announcement_to t ON t.ann_id = r.ann_id AND t.user_id = r.user_id WHERE r.ann_id = a.id) AS reads
    FROM announcements a ORDER BY a.at DESC LIMIT 200`).all() };
}));
notifyRouter.get("/ann/:id(\\d+)/readers", handle((req) => {
  sender(req); const id = Number(req.params.id);
  const a = db.prepare("SELECT id, title, body, important, aud_text AS aud, by_name AS by, at, removed_at AS removed FROM announcements WHERE id = ?").get(id); if (!a) throw new HttpError(404, "Not found");
  const people = db.prepare(`SELECT u.name, r.at AS read FROM announcement_to t JOIN users u ON u.id = t.user_id LEFT JOIN announcement_reads r ON r.ann_id = t.ann_id AND r.user_id = t.user_id WHERE t.ann_id = ?`).all(id);
  return { ann: a, people };
}));
notifyRouter.post("/ann/:id(\\d+)/remove", handle((req) => {
  const w = sender(req), id = Number(req.params.id), back = req.query.back === "1";
  const a = db.prepare("SELECT title FROM announcements WHERE id = ?").get(id) as { title: string } | undefined; if (!a) throw new HttpError(404, "Not found");
  db.prepare(back ? "UPDATE announcements SET removed_at = NULL, removed_by = NULL WHERE id = ?" : "UPDATE announcements SET removed_at = datetime('now'), removed_by = ? WHERE id = ?").run(...(back ? [id] : [w.name, id]));
  logAccess({ id: w.id, name: w.name }, null, back ? "Announcement put back" : "Announcement taken down", a.title); return { ok: true };
}));

/* ---------- phone notifications ---------- */
notifyRouter.get("/push", handle((req) => { const w = me(req); return { key: pushPublicKey(), devices: devicesOf(w.id), att: (db.prepare("SELECT push_att AS v FROM users WHERE id = ?").get(w.id) as { v: number }).v !== 0 }; }));
notifyRouter.post("/push/sub", express.json(), handle((req) => {
  const w = me(req), ua = String(req.headers["user-agent"] || ""), device = /iphone|ipad/i.test(ua) ? "iPhone / iPad" : /android/i.test(ua) ? "Android" : /windows/i.test(ua) ? "Windows" : /mac os/i.test(ua) ? "Mac" : "Browser";
  if (!saveSub(w.id, req.body?.sub, device)) { console.log(`Phone notifications: a ${device} couldn't be turned on (details not usable)`); throw new HttpError(400, "That device's notification details weren't usable"); }
  console.log(`Phone notifications: turned on (${device})`);
  return { ok: true, devices: devicesOf(w.id) };
}));
notifyRouter.post("/push/unsub", express.json(), handle((req) => { const w = me(req); dropSub(w.id, req.body?.endpoint); return { ok: true, devices: devicesOf(w.id) }; }));
notifyRouter.put("/push/prefs", express.json(), handle((req) => { const w = me(req); db.prepare("UPDATE users SET push_att = ? WHERE id = ?").run(req.body?.att === false ? 0 : 1, w.id); return { ok: true }; }));
/** a test notification to my own devices */
notifyRouter.post("/push/test", handle(async (req) => { const w = me(req); const n = await pushTo([w.id], { title: "Bobcat dashboard", body: "Phone notifications are on for this device.", tag: "test" }); console.log(`Phone notifications: test reached ${n} device${n === 1 ? "" : "s"}`); return { ok: n > 0, devices: n }; }));
