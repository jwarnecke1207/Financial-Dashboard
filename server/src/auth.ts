import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import { AsyncLocalStorage } from "async_hooks";
import { NextFunction, Request, Response } from "express";
import { AuthedUser } from "./types";

/* The key that signs every sign-in. The live server's is made on the VM (azure/cloud-init.yaml, /srv/bobcat/.env) and never leaves it.
   The test key below is written in this code, so a server running for real (NODE_ENV=production) refuses to start without its own key
   (the security review, 2026-11-06): anyone with the code could otherwise forge a login. */
const DEV_KEY = "dev-only-secret-change-me";
const JWT_SECRET = process.env.JWT_SECRET || (process.env.NODE_ENV === "production" ? "" : DEV_KEY);
if (process.env.NODE_ENV === "production" && (!JWT_SECRET || JWT_SECRET === DEV_KEY || JWT_SECRET.length < 32))
  throw new Error("JWT_SECRET is missing or too short on this server. It must be the server's own long random key (see azure/cloud-init.yaml); refusing to start.");
const TOKEN_EXPIRY = "12h";

export function hashPassword(password: string): string {
  return bcrypt.hashSync(password, 10);
}

export function verifyPassword(password: string, hash: string): boolean {
  return bcrypt.compareSync(password, hash);
}

/** A sign-in. amr says how they proved who they are: "mfa" (password and a code, or Microsoft with its own second step or the code).
    A token without amr is from before two-step sign-in and is no longer accepted. */
export function signToken(user: AuthedUser, amr: "mfa"): string {
  return jwt.sign({ ...user, amr }, JWT_SECRET, { expiresIn: TOKEN_EXPIRY });
}
/** a signed set of claims for something other than a sign-in (a remembered device); readClaims returns null when it's forged or expired */
export const signClaims = (o: Record<string, unknown>, seconds: number) => jwt.sign(o, JWT_SECRET, { expiresIn: seconds });
export function readClaims(token: string): Record<string, unknown> | null { try { return jwt.verify(token, JWT_SECRET) as Record<string, unknown>; } catch { return null; } }

/** A short pass for one thing (the backup download link): good for a couple of minutes, and only for what it was made for. */
export function signTicket(purpose: string, userId: number, minutes = 2): { token: string; id: string } {
  const id = crypto.randomUUID();
  return { token: jwt.sign({ p: purpose, uid: userId, jti: id }, JWT_SECRET, { expiresIn: minutes * 60 }), id };
}
export function readTicket(token: string, purpose: string): { uid: number; id: string; iat: number } | null {
  try { const t = jwt.verify(token, JWT_SECRET) as { p?: string; uid?: number; jti?: string; iat?: number }; return t.p === purpose && t.uid && t.jti ? { uid: t.uid, id: t.jti, iat: Number(t.iat) || 0 } : null; } catch { return null; }
}

/* Page PINs (the owner, 2026-11-16: "PIN numbers tied to logins for certain pages ... everytime he goes to that page, he should have to type
   it in"): a page with a PIN (routes/pins.ts PIN_AREAS: Legal) answers only a request carrying a PIN pass (X-Bobcat-Pin), made when the
   person types their PIN and good for 4 hours (the page forgets it as soon as they leave). The pass is theirs only (the login that signed
   in), and stops working when their PIN is reset or locked (v = when it was set). requireAuth notes who signed in for pinUnlocked. */
const pinCtx = new AsyncLocalStorage<{ pass: string; real: number; as: number }>();
export const withPinPass = (pass: string, next: () => void) => pinCtx.run({ pass: pass.slice(0, 1000), real: 0, as: 0 }, next);
export const signPinPass = (uid: number, v: string) => jwt.sign({ p: "pin", uid, v }, JWT_SECRET, { expiresIn: 4 * 3600 });
/** did this request bring a good PIN pass for `uid` (the login that signed in, or the person the Architect is previewing)? */
export function pinUnlocked(uid: number): boolean {
  const c = pinCtx.getStore(); if (!c?.pass || !c.real || c.as !== uid) return false;
  let t: { p?: string; uid?: number; v?: string };
  try { t = jwt.verify(c.pass, JWT_SECRET) as typeof t; } catch { return false; }
  if (t.p !== "pin" || t.uid !== c.real) return false;
  const r = require("./db").db.prepare("SELECT set_at AS v, locked FROM user_pins WHERE user_id = ? AND pin_hash IS NOT NULL").get(c.real) as { v: string; locked: number } | undefined;
  return !!r && !r.locked && r.v === t.v;
}
const pinNote = (real: number, as: number) => { const c = pinCtx.getStore(); if (c) { c.real = real; c.as = as; } };

/** End every sign-in a login already has (they sign in again): after a password or two-step reset (the check-up, 2026-11-17) */
export const endSignIns = (uid: number) => { require("./db").db.prepare("UPDATE users SET tokens_after = ? WHERE id = ?").run(Math.floor(Date.now() / 1000), uid); };

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing or invalid Authorization header" });
  }
  const token = header.slice("Bearer ".length);
  try {
    const decoded = jwt.verify(token, JWT_SECRET) as AuthedUser & { amr?: string; p?: string };
    if (decoded.p || decoded.amr !== "mfa") return res.status(401).json({ error: "Please sign in again" }); // a ticket, or a sign-in from before two-step sign-in
    req.user = decoded;
    // a login turned off on Logins, or dismissed / merged away, is signed out at once (its next request), not when its sign-in runs out;
    // so is a sign-in made before the login's password or two-step sign-in was reset (the check-up, 2026-11-17: endSignIns)
    const st = require("./db").db.prepare("SELECT login_off AS off, active, merged_into AS merged, tokens_after AS after, pw_change AS pw FROM users WHERE id = ?").get(decoded.id) as { off: number; active: number; merged: number | null; after: number | null; pw: number } | undefined;
    if (!st || st.off || !st.active || st.merged) return res.status(401).json({ error: "This login is turned off. Ask an admin to turn it back on." });
    if (st.after && (Number((decoded as { iat?: number }).iat) || 0) < st.after) return res.status(401).json({ error: "Your sign-in ended because your password or two-step sign-in was reset. Please sign in again." });
    // asked to pick a new password (Logins, the Architect: everyone at once): nothing else answers until they do (the page shows the new-password screen)
    if (st.pw) { const path = String(req.originalUrl || "").split("?")[0]; if (!(path === "/dash/me" && req.method === "GET") && path !== "/dash/me/password") return res.status(428).json({ error: "Pick a new password first.", pwChange: true }); }
    // Preview: a full-access login looking at the dashboard as someone else (X-Bobcat-Preview: their user id). Everything answers as that
    // person, look only: nothing can be changed while previewing.
    const pv = Number(req.headers["x-bobcat-preview"] || 0);
    if (pv) {
      const { isArchitect, withPreview } = require("./access") as typeof import("./access");
      if (!isArchitect(decoded.id)) return res.status(403).json({ error: "Only the Architect can preview someone else" }); // previews are a Logins tool
      if (req.method !== "GET" && req.method !== "HEAD") return res.status(403).json({ error: "This is a preview, so nothing can be changed. Exit preview to make changes." });
      const t = require("./db").db.prepare("SELECT id, name, username, role, subsidiary_id FROM users WHERE id = ?").get(pv) as AuthedUser | undefined;
      if (!t) return res.status(404).json({ error: "That person's login is no longer here" });
      let access; try { const raw = req.headers["x-bobcat-preview-access"]; access = raw ? JSON.parse(decodeURIComponent(String(raw))) : undefined; } catch { access = undefined; }
      req.user = { ...t, role: access ? (access.full ? "admin" : "employee") : t.role } as AuthedUser;
      pinNote(decoded.id, t.id); // (previewing: the Architect's own PIN pass)
      return withPreview({ uid: t.id, access }, next);
    }
    pinNote(decoded.id, decoded.id);
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

