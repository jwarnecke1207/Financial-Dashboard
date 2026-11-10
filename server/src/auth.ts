import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "crypto";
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
export function readTicket(token: string, purpose: string): { uid: number; id: string } | null {
  try { const t = jwt.verify(token, JWT_SECRET) as { p?: string; uid?: number; jti?: string }; return t.p === purpose && t.uid && t.jti ? { uid: t.uid, id: t.jti } : null; } catch { return null; }
}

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
    // a login turned off on Logins is signed out at once (its next request), not when its sign-in runs out
    const st = require("./db").db.prepare("SELECT login_off AS off FROM users WHERE id = ?").get(decoded.id) as { off: number } | undefined;
    if (st?.off) return res.status(401).json({ error: "This login is turned off. Ask an admin to turn it back on." });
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
      return withPreview({ uid: t.id, access }, next);
    }
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (req.user?.role !== "admin") {
    return res.status(403).json({ error: "Admin access required" });
  }
  next();
}
