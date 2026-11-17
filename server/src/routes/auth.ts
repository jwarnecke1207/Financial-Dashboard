import express, { Router, Request, Response } from "express";
import crypto from "crypto";
import { db } from "../db";
import { signToken, verifyPassword, hashPassword, signTicket, readTicket } from "../auth";
import { UserRow } from "../types";
import { seal, unseal, checkCode, newSecret, setupInfo, newBackupCodes, useBackupCode, deviceToken, deviceOk, lockedFor, failed, succeeded, logAttempt, LOCK_MINUTES, MAX_TRIES } from "../mfa";

/*
  Sign in, in two steps (src/mfa.ts):
  1. POST /auth/login {username, password, device?}: a right password answers {mfa: "code", ticket}, or {mfa: "setup", ticket, qr, secret}
     the first time (scan the QR code into an authenticator app). A device remembered in the last 30 days skips step 2.
  2. POST /auth/mfa {ticket, code, remember}: the 6-digit code (or a backup code) finishes the sign-in. The first time, it also turns MFA on
     and answers the 10 backup codes, shown once.
  Five wrong passwords or codes in a row lock the login for 15 minutes; every try is logged (login_attempts). The web page sends
  X-Bobcat-MFA: 1; a sign-in without it (an out-of-date page, or anything else) is refused. There is no phone app.
  Sign in with Microsoft (Entra ID), next to the password, for logins with a Microsoft account set on Logins: see the end of this file.
*/
export const authRouter = Router();

type U = UserRow & { mfa_on: number; mfa_secret: string | null; mfa_pending: string | null; mfa_last_step: number; mfa_version: number; locked_until: string | null };
const who = (u: U) => ({ id: u.id, name: u.name, username: u.username, role: u.role, subsidiary_id: u.subsidiary_id });
const ipOf = (req: Request) => String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
/* Wrong passwords per internet address (the check-up, 2026-11-17): after IP_MAX wrong tries in IP_MINUTES from one address, that address
   waits, so someone can't lock everyone's login from outside by guessing. The address is the one the HTTPS proxy (Caddy) adds last to
   X-Forwarded-For, which a browser can't fake. Kept in memory (a restart clears it). The office shares one address, so the limit is generous. */
const IP_MAX = 30, IP_MINUTES = 15, ipFails = new Map<string, number[]>();
const realIp = (req: Request) => String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",").pop()!.trim();
const ipBlocked = (ip: string) => { const t = (ipFails.get(ip) ?? []).filter((x) => x > Date.now() - IP_MINUTES * 60e3); ipFails.set(ip, t); return t.length >= IP_MAX; };
const ipFailed = (ip: string) => { ipFails.set(ip, [...(ipFails.get(ip) ?? []), Date.now()].slice(-IP_MAX)); if (ipFails.size > 5000) ipFails.clear(); };
// a made-up username takes as long to answer as a real one (the same bcrypt work), so the timing doesn't tell which usernames exist
const DUMMY_HASH = hashPassword(crypto.randomBytes(12).toString("hex"));
const WRONG = `Invalid username or password. After ${MAX_TRIES} wrong tries in a row a login is locked for ${LOCK_MINUTES} minutes.`;
const clientOf = (req: Request) => (req.headers["x-bobcat-mfa"] === "1" ? "web" : "not the web page");
const locked = (mins: number) => `Too many wrong tries. This login is locked for ${mins} more minute${mins === 1 ? "" : "s"}; try again then, or ask an admin to unlock it.`;
const left = (n: number) => (n ? ` ${n} more wrong ${n === 1 ? "try locks" : "tries lock"} this login for ${LOCK_MINUTES} minutes.` : ` This login is now locked for ${LOCK_MINUTES} minutes.`);

authRouter.post("/login", async (req, res) => {
  const { username, password } = req.body ?? {};
  if (typeof username !== "string" || typeof password !== "string") return res.status(400).json({ error: "username and password are required" });
  const name = username.trim(), log = { username: name, ip: ipOf(req), client: clientOf(req) }, ip = realIp(req);
  if (ipBlocked(ip)) { logAttempt({ ...log, ok: false, what: "too many wrong tries from this address" }); return res.status(429).json({ error: `Too many wrong tries from this network. Wait ${IP_MINUTES} minutes and try again.` }); }

  // capitals and stray spaces in the username don't matter; an exact match wins if two logins differ only by case
  const user = db.prepare("SELECT * FROM users WHERE lower(username) = lower(?) ORDER BY (username = ?) DESC, active DESC").get(name, name) as unknown as U | undefined;
  if (user) { const m = lockedFor(user); if (m) { logAttempt({ ...log, userId: user.id, ok: false, what: "locked" }); return res.status(429).json({ error: locked(m) }); } }
  if (!user || !verifyPassword(password, user.password_hash)) {
    // the same answer for a made-up username and a wrong password (the check-up, 2026-11-17: it used to tell them apart)
    ipFailed(ip);
    if (!user) { verifyPassword(password, DUMMY_HASH); logAttempt({ ...log, ok: false, what: "unknown username" }); return res.status(401).json({ error: WRONG }); }
    failed(user.id); logAttempt({ ...log, userId: user.id, ok: false, what: "wrong password" });
    return res.status(401).json({ error: WRONG });
  }
  // the password was right, so it is safe to say why they cannot get in
  if (!user.active) return res.status(401).json({ error: "This login is turned off. Ask an admin to turn it back on." });
  if ((user as unknown as { login_off: number }).login_off) { logAttempt({ ...log, userId: user.id, ok: false, what: "login turned off" }); return res.status(401).json({ error: "This login is turned off. Ask an admin to turn it back on." }); }
  if ((user as unknown as { ms_only: number }).ms_only) { logAttempt({ ...log, userId: user.id, ok: false, what: "password on a Microsoft-only login" }); return res.status(403).json({ error: "This login signs in with Microsoft. Use the Sign in with Microsoft button." }); }

  if (req.headers["x-bobcat-mfa"] !== "1") { // a browser tab still showing the page from before two-step sign-in, or something that isn't the web page
    logAttempt({ ...log, userId: user.id, ok: false, what: "not the web page" });
    if (req.headers.origin || req.headers["sec-fetch-mode"]) return res.status(409).json({ error: "This page is out of date. Press Ctrl+F5 (or close the tab and open the dashboard again), then sign in." });
    return res.status(403).json({ error: "Sign in on the dashboard website." });
  }
  await secondStep(req, res, user, log);
});
/** After the password (or a Microsoft sign-in without Microsoft's own second step): a remembered device, the code, or setting the code up */
async function secondStep(req: Request, res: Response, user: U, log: { username: string; ip: string; client: string }) {
  if (user.mfa_on) {
    if (deviceOk(req.body?.device, user.id, user.mfa_version)) { succeeded(user.id); logAttempt({ ...log, userId: user.id, ok: true, what: "remembered device" }); return res.json({ token: signToken(who(user), "mfa"), user: who(user) }); }
    if (!unseal(user.mfa_secret)) return res.status(409).json({ error: "Your two-step sign-in needs to be set up again. Ask an admin to reset MFA on your login." });
    return res.json({ mfa: "code", ticket: signTicket("mfa", user.id, 10).token, name: user.name, username: user.username });
  }
  // first time: a new authenticator key, kept as "pending" until its first code is entered
  const secret = newSecret();
  db.prepare("UPDATE users SET mfa_pending = ? WHERE id = ?").run(seal(secret), user.id);
  res.json({ mfa: "setup", ticket: signTicket("mfa", user.id, 15).token, name: user.name, username: user.username, ...(await setupInfo(secret, user.username)) });
}

authRouter.post("/mfa", (req, res) => {
  const t = readTicket(String(req.body?.ticket ?? ""), "mfa");
  if (!t) return res.status(401).json({ error: "That took too long. Sign in again." });
  const user = db.prepare("SELECT * FROM users WHERE id = ? AND active = 1 AND login_off = 0").get(t.uid) as unknown as U | undefined;
  if (!user) return res.status(401).json({ error: "Sign in again." });
  const log = { username: user.username, userId: user.id, ip: ipOf(req), client: clientOf(req) };
  const m = lockedFor(user); if (m) { logAttempt({ ...log, ok: false, what: "locked" }); return res.status(429).json({ error: locked(m) }); }
  const code = String(req.body?.code ?? "").trim(), setup = !user.mfa_on;
  const secret = unseal(setup ? user.mfa_pending : user.mfa_secret);
  if (!secret) return res.status(409).json({ error: setup ? "Sign in again to get a new QR code." : "Your two-step sign-in needs to be set up again. Ask an admin to reset MFA on your login." });

  let step = checkCode(secret, code, user.mfa_last_step), how = setup ? "set up MFA" : "code";
  if (step == null && !setup && code.replace(/[\s-]/g, "").length === 10 && useBackupCode(user.id, code)) { step = user.mfa_last_step; how = "backup code"; }
  if (step == null) {
    const n = failed(user.id); logAttempt({ ...log, ok: false, what: setup ? "wrong code (setup)" : "wrong code" });
    return res.status(401).json({ error: "That code didn't match. Use the newest 6-digit code in your authenticator app." + (n <= 2 ? left(n) : "") });
  }
  let backupCodes: string[] | undefined, version = user.mfa_version;
  if (setup) {
    const b = newBackupCodes(); backupCodes = b.codes;
    db.prepare("UPDATE users SET mfa_secret = mfa_pending, mfa_pending = NULL, mfa_on = 1, mfa_at = datetime('now'), mfa_backup_hashes = ?, mfa_last_step = ? WHERE id = ?").run(b.hashes, step, user.id);
  } else db.prepare("UPDATE users SET mfa_last_step = ? WHERE id = ?").run(step, user.id);
  succeeded(user.id); logAttempt({ ...log, ok: true, what: how });
  const left_ = how === "backup code" ? (JSON.parse((db.prepare("SELECT mfa_backup_hashes AS h FROM users WHERE id = ?").get(user.id) as { h: string }).h || "[]") as string[]).length : undefined;
  res.json({ token: signToken(who(user), "mfa"), user: who(user), backupCodes, backupLeft: left_, device: req.body?.remember === true ? deviceToken(user.id, version) : undefined });
});

/* ---- Sign in with Microsoft (Entra ID: OpenID Connect, authorization code flow with PKCE) ----
   Set up on the server with ENTRA_TENANT_ID, ENTRA_CLIENT_ID and ENTRA_CLIENT_SECRET (azure/set-secret.ps1); the button shows only then.
   1. GET /auth/microsoft/start: off to Microsoft's sign-in, remembering a random state, nonce and PKCE verifier (state also in a cookie, so
      the answer must come back to the same browser).
   2. Microsoft sends the browser to GET /auth/microsoft/callback?code&state. The server trades the code with Microsoft directly (with the
      secret) for the person's ID token, checks it's for this app and this directory, and finds the login whose Microsoft account (set on
      Logins) is that email. The person is identified by email, so the directory can change later by swapping the three settings.
   3. The browser comes back to the dashboard with a one-time pass (#ms=...) that POST /auth/microsoft/claim turns into a sign-in. If
      Microsoft already did its second step (amr has "mfa"), that's the two-step sign-in; if not, the dashboard's own code step follows.
   Every try goes in the sign-in log as "Microsoft". Microsoft-only logins can't use the password (above). */
const MS_REDIRECT = "https://bobcat-dashboard.southcentralus.cloudapp.azure.com/auth/microsoft/callback";
const ms = () => {
  const tenant = process.env.ENTRA_TENANT_ID, client = process.env.ENTRA_CLIENT_ID, secret = process.env.ENTRA_CLIENT_SECRET;
  return tenant && client && secret ? { tenant, client, secret, redirect: process.env.ENTRA_REDIRECT_URI || MS_REDIRECT } : null;
};
const b64url = (b: Buffer) => b.toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const pendingMs = new Map<string, { verifier: string; nonce: string; at: number }>();   // state -> the start of a Microsoft sign-in
const passes = new Map<string, { uid: number; mfa: boolean; email: string; at: number }>(); // one-time passes back into the dashboard
const sweep = () => { const old = Date.now() - 10 * 60e3; for (const m of [pendingMs, passes] as Map<string, { at: number }>[]) for (const [k, v] of m) if (v.at < old) m.delete(k); };
const cookieOf = (req: Request, name: string) => (String(req.headers.cookie || "").split(/;\s*/).find((c) => c.startsWith(name + "=")) || "").slice(name.length + 1);

/** For the sign-in page: whether the Microsoft button shows, and where it starts (the dashboard's own address, where Microsoft answers) */
authRouter.get("/config", (_req, res) => { const m = ms(); res.json({ microsoft: !!m, microsoftStart: m ? new URL("/auth/microsoft/start", m.redirect).toString() : null }); });

authRouter.get("/microsoft/start", (req, res) => {
  const m = ms(); if (!m) return res.redirect("/#ms-error=" + encodeURIComponent("Sign in with Microsoft isn't set up on the server yet."));
  sweep();
  const state = b64url(crypto.randomBytes(24)), nonce = b64url(crypto.randomBytes(24)), verifier = b64url(crypto.randomBytes(48));
  pendingMs.set(state, { verifier, nonce, at: Date.now() });
  res.setHeader("Set-Cookie", `bobcat_ms=${state}; Path=/auth/microsoft; Max-Age=600; HttpOnly; Secure; SameSite=Lax`);
  const q = new URLSearchParams({ client_id: m.client, response_type: "code", redirect_uri: m.redirect, response_mode: "query", scope: "openid profile email",
    state, nonce, code_challenge: b64url(crypto.createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", prompt: "select_account" });
  res.redirect(`https://login.microsoftonline.com/${encodeURIComponent(m.tenant)}/oauth2/v2.0/authorize?${q}`);
});

authRouter.get("/microsoft/callback", async (req, res) => {
  const m = ms(), log = { username: "", ip: ipOf(req), client: "Microsoft" };
  const fail = (msg: string, what?: string, userId?: number) => { if (what) logAttempt({ ...log, userId, ok: false, what: "Microsoft: " + what }); res.setHeader("Set-Cookie", "bobcat_ms=; Path=/auth/microsoft; Max-Age=0; HttpOnly; Secure; SameSite=Lax"); res.redirect("/#ms-error=" + encodeURIComponent(msg)); };
  if (!m) return fail("Sign in with Microsoft isn't set up on the server yet.");
  if (req.query.error) return fail(/cancel|access_denied/i.test(String(req.query.error)) ? "Microsoft sign-in was cancelled, or your Microsoft account isn't allowed into the dashboard. Ask an admin to add you." : "Microsoft couldn't sign you in. Try again.", `refused (${String(req.query.error).slice(0, 40)})`);
  const state = String(req.query.state || ""), started = pendingMs.get(state); pendingMs.delete(state);
  if (!started || state !== cookieOf(req, "bobcat_ms") || Date.now() - started.at > 10 * 60e3) return fail("That sign-in took too long or was started in another browser. Try again.");
  try {
    const r = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(m.tenant)}/oauth2/v2.0/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: m.client, client_secret: m.secret, grant_type: "authorization_code", code: String(req.query.code || ""), redirect_uri: m.redirect, code_verifier: started.verifier }), signal: AbortSignal.timeout(20000) }); // (no endless wait: the check-up, 2026-11-17)
    const j = await r.json() as { id_token?: string; error?: string; error_description?: string };
    if (!r.ok || !j.id_token) { console.error("Microsoft sign-in: token exchange failed", j.error, String(j.error_description || "").slice(0, 160)); return fail("Microsoft couldn't sign you in. Try again; if it keeps happening, tell the office.", `token exchange failed (${j.error || r.status})`); }
    // the ID token came straight from Microsoft over HTTPS for this app's code and secret; its fields are still checked
    const c = JSON.parse(Buffer.from(j.id_token.split(".")[1] || "", "base64url").toString("utf8")) as { iss?: string; aud?: string; tid?: string; exp?: number; nonce?: string; email?: string; preferred_username?: string; upn?: string; amr?: string[] };
    if (c.aud !== m.client || c.tid !== m.tenant || c.iss !== `https://login.microsoftonline.com/${m.tenant}/v2.0` || c.nonce !== started.nonce || !c.exp || c.exp * 1000 < Date.now()) return fail("Microsoft's answer didn't check out. Try again.", "ID token didn't check out");
    const email = String(c.email || c.preferred_username || c.upn || "").trim().toLowerCase(); log.username = email;
    if (!email) return fail("Microsoft didn't say which email this is. Tell the office.", "no email in the ID token");
    const user = db.prepare("SELECT * FROM users WHERE lower(ms_email) = ? AND merged_into IS NULL").get(email) as unknown as U | undefined;
    if (!user) return fail(`${email} isn't linked to a dashboard login. Ask an admin to put it in your login's Microsoft account box on Logins.`, "no login with this Microsoft account");
    if (!user.active || (user as unknown as { login_off: number }).login_off) return fail("This login is turned off. Ask an admin to turn it back on.", "login turned off", user.id);
    const mins = lockedFor(user); if (mins) return fail(locked(mins), "locked", user.id);
    sweep();
    const pass = b64url(crypto.randomBytes(24)), mfa = Array.isArray(c.amr) && c.amr.includes("mfa");
    passes.set(pass, { uid: user.id, mfa, email, at: Date.now() });
    res.setHeader("Set-Cookie", "bobcat_ms=; Path=/auth/microsoft; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
    res.redirect("/#ms=" + pass);
  } catch (e) { console.error("Microsoft sign-in failed", e); fail("Microsoft sign-in failed. Try again.", "error"); }
});

/** The one-time pass from the callback: signed in (Microsoft did its second step), or on to the dashboard's own code step */
authRouter.post("/microsoft/claim", express.json(), async (req, res) => {
  const p = passes.get(String(req.body?.pass || "")); passes.delete(String(req.body?.pass || ""));
  if (!p || Date.now() - p.at > 2 * 60e3) return res.status(401).json({ error: "That sign-in took too long. Try Sign in with Microsoft again." });
  const user = db.prepare("SELECT * FROM users WHERE id = ? AND active = 1 AND login_off = 0").get(p.uid) as unknown as U | undefined;
  if (!user) return res.status(401).json({ error: "This login is turned off. Ask an admin to turn it back on." });
  const log = { username: p.email, ip: ipOf(req), client: "Microsoft" };
  if (p.mfa) { succeeded(user.id); logAttempt({ ...log, userId: user.id, ok: true, what: "Microsoft (with Microsoft's two-step)" }); return res.json({ token: signToken(who(user), "mfa"), user: who(user) }); }
  logAttempt({ ...log, userId: user.id, ok: true, what: "Microsoft password, then the dashboard's code" });
  await secondStep(req, res, user, log);
});
