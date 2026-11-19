import { Router, Request, Response, NextFunction } from "express";
import { booksOf } from "../bidBooks";
import { db } from "../db";
import { HttpError } from "../shared";
import { hashPassword, verifyPassword, signPinPass, pinUnlocked } from "../auth";
import { isArchitect, canLegal, whoIs, can, seesMoney } from "../access";
import { logAccess } from "../accessLog";

/*
  Page PINs (the owner, 2026-11-16: "even though only certain people have access and can see them, I want to add PIN numbers tied to logins
  for certain pages. Like on his first time entering the Legal page, Glen should have to choose his own PIN, and everytime he goes to that
  page, he should have to type it in. 4 numbers is good. Make it so that I can reset their PINs if they mess it up but i want it to lock
  after 5 wrong attempts."):
    - one PIN per login (4 numbers, kept hashed like a password), chosen the first time they open a page that needs one;
    - typed every time they go to that page: the page asks, the server gives a PIN pass (auth.ts signPinPass) and the page drops it as soon
      as they leave; the server answers a PIN page only with the pass (needPin), so it can't be skipped by going round the screen;
    - 5 wrong tries in a row locks it; only the Architect resets it (Logins, the person's panel), and they choose a new one next time;
    - every set, lock and reset goes on the person's History (logAccess). The PIN itself is never shown or logged.
  The pages with a PIN: PIN_AREAS (Legal: its own pages, and Safety's pages inside Legal, access.ts LEGAL_REACH; Bids: the owner, 2026-11-16
  "add the PIN to the Bid page"; Project Management and Job Costing: 2026-11-18). The same PIN opens each of them.
*/
export const PIN_TRIES = 5;
export const PIN_AREAS: Record<string, { label: string; who: (uid: number) => boolean }> = {
  legal: { label: "Legal", who: canLegal },
  bids: { label: "Bids", who: (uid) => { const w = whoIs(uid); return !!w && can(w, "bids") && seesMoney(w); } },
  // the owner, 2026-11-18: "put the PIN code thing on this [Project Management]. Id also like to put it on the job costing tab. If they have already
  // entered their PIN for the Bids Page, let them use the same one" (one PIN per login already opens every PIN page)
  projects: { label: "Project Management", who: (uid) => { const w = whoIs(uid); return !!w && (can(w, "projects") || booksOf(uid).length > 0); } }, // (a bid list given on Logins opens it: bidProjects.ts)
  costing: { label: "Job Costing", who: (uid) => { const w = whoIs(uid); return !!w && can(w, "costing") && seesMoney(w); } },
};
db.exec(`CREATE TABLE IF NOT EXISTS user_pins (
  user_id INTEGER PRIMARY KEY, pin_hash TEXT, fails INTEGER NOT NULL DEFAULT 0, locked INTEGER NOT NULL DEFAULT 0, set_at TEXT, locked_at TEXT
)`);

type Row = { pin_hash: string | null; fails: number; locked: number; set_at: string | null; locked_at: string | null };
const rowOf = (uid: number) => db.prepare("SELECT pin_hash, fails, locked, set_at, locked_at FROM user_pins WHERE user_id = ?").get(uid) as Row | undefined;
export function pinState(uid: number) {
  const r = rowOf(uid), set = !!r?.pin_hash;
  return { set, locked: set && !!r!.locked, left: set ? Math.max(0, PIN_TRIES - r!.fails) : PIN_TRIES, setAt: r?.set_at || null, lockedAt: r?.locked_at || null };
}
const lockedMsg = "Your PIN is locked after 5 wrong tries. Ask the owner to reset it, then choose a new one.";

/** for the routers of a page with a PIN (index.ts): no good PIN pass, no answer */
export const needPin = (area: string) => (req: Request, res: Response, next: NextFunction) => {
  if (pinUnlocked(req.user!.id)) return next();
  const st = pinState(req.user!.id);
  res.status(423).json({ error: st.locked ? lockedMsg : `${PIN_AREAS[area].label} needs your PIN.`, pin: area });
};

export const pinsRouter = Router();
const handle = (fn: (req: Request) => unknown) => (req: Request, res: Response) => {
  try { res.json(fn(req) ?? { ok: true }); }
  catch (e) {
    const err = e as { status?: number; message?: string };
    if (typeof err?.status === "number") return res.status(err.status).json({ error: err.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const me = (req: Request) => {
  const area = String(req.body?.area ?? req.query.area ?? ""), a = PIN_AREAS[area];
  if (!a) throw new HttpError(400, "That page doesn't have a PIN.");
  if (req.headers["x-bobcat-preview"]) throw new HttpError(403, "Not while previewing someone.");
  if (!a.who(req.user!.id)) throw new HttpError(403, `${a.label} isn't one of your pages.`);
  return { id: req.user!.id, name: req.user!.name || "", area, a };
};
const fourNumbers = (v: unknown) => { const p = String(v ?? ""); if (!/^\d{4}$/.test(p)) throw new HttpError(400, "A PIN is 4 numbers."); return p; };
const nowIso = () => new Date().toISOString().replace("T", " ").slice(0, 19);

/* the person's own PIN: has one? locked? tries left */
pinsRouter.get("/state", handle((req) => { const m = me(req); return { area: m.area, label: m.a.label, ...pinState(m.id), setAt: undefined, lockedAt: undefined }; }));

/* the first time (or after a reset): choose it; the answer is the pass for this visit */
pinsRouter.post("/set", handle((req) => {
  const m = me(req), pin = fourNumbers(req.body?.pin);
  if (pinState(m.id).set) throw new HttpError(409, "You already have a PIN. Type it in.");
  const at = nowIso();
  db.prepare(`INSERT INTO user_pins (user_id, pin_hash, fails, locked, set_at, locked_at) VALUES (?, ?, 0, 0, ?, NULL)
    ON CONFLICT(user_id) DO UPDATE SET pin_hash = excluded.pin_hash, fails = 0, locked = 0, set_at = excluded.set_at, locked_at = NULL`).run(m.id, hashPassword(pin), at);
  logAccess({ id: m.id, name: m.name }, m.id, "PIN", `Chose their page PIN (opening ${m.a.label})`);
  return { pass: signPinPass(m.id, at) };
}));

/* every visit: type it; 5 wrong in a row locks it */
pinsRouter.post("/check", handle((req) => {
  const m = me(req), pin = String(req.body?.pin ?? ""), r = rowOf(m.id);
  if (!r?.pin_hash) throw new HttpError(409, "Choose your PIN first.");
  if (r.locked) throw new HttpError(423, lockedMsg);
  if (/^\d{4}$/.test(pin) && verifyPassword(pin, r.pin_hash)) {
    if (r.fails) db.prepare("UPDATE user_pins SET fails = 0 WHERE user_id = ?").run(m.id);
    return { pass: signPinPass(m.id, r.set_at || "") };
  }
  const fails = r.fails + 1, lock = fails >= PIN_TRIES;
  db.prepare("UPDATE user_pins SET fails = ?, locked = ?, locked_at = ? WHERE user_id = ?").run(fails, lock ? 1 : 0, lock ? nowIso() : null, m.id);
  if (lock) { logAccess({ id: m.id, name: m.name }, m.id, "PIN", `PIN locked after ${PIN_TRIES} wrong tries (opening ${m.a.label})`); throw new HttpError(423, lockedMsg); }
  const left = PIN_TRIES - fails;
  throw new HttpError(403, `That's not your PIN. ${left} ${left === 1 ? "try" : "tries"} left before it locks.`);
}));

/* the Architect: a person's PIN (on Logins) and putting it back to "choose a new one" */
const architect = (req: Request) => { if (!isArchitect(req.user!.id) || req.headers["x-bobcat-preview"]) throw new HttpError(403, "Only the Architect can reset PINs."); return { id: req.user!.id, name: req.user!.name || "" }; };
pinsRouter.get("/of/:uid", handle((req) => { architect(req); const uid = Number(req.params.uid); return { ...pinState(uid), pages: Object.entries(PIN_AREAS).filter(([, a]) => a.who(uid)).map(([, a]) => a.label) }; }));
pinsRouter.post("/reset/:uid", handle((req) => {
  const by = architect(req), uid = Number(req.params.uid), st = pinState(uid);
  if (!st.set) return { ok: true };
  db.prepare("UPDATE user_pins SET pin_hash = NULL, fails = 0, locked = 0, set_at = NULL, locked_at = NULL WHERE user_id = ?").run(uid);
  logAccess(by, uid, "PIN", `PIN reset by the Architect${st.locked ? " (it was locked)" : ""}: they choose a new one next time`);
  return { ok: true };
}));
