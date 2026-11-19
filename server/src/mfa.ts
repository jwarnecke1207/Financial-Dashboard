import crypto from "crypto";
import QRCode from "qrcode";
import { db } from "./db";
import { signClaims, readClaims } from "./auth";

/*
  Two-step sign-in: the password, then a 6-digit code from an authenticator app (Microsoft Authenticator, Google Authenticator...),
  the standard time-based code (RFC 6238: 30-second steps, SHA-1, 6 digits). A code is accepted once, from the step before to the step
  after now (phone clocks drift). Each login also gets 10 one-time backup codes for a lost phone.
  The authenticator key is stored encrypted with a key made from JWT_SECRET, so a copy of the database alone can't make codes. Moving to
  a server with a different JWT_SECRET means an admin resets everyone's MFA (each person sets it up again at their next sign-in).
*/
const ENC_KEY = crypto.createHash("sha256").update("bobcat-mfa:" + (process.env.JWT_SECRET || "dev-only-secret-change-me")).digest();
export function seal(text: string): string {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", ENC_KEY, iv);
  const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), body.toString("base64")].join(".");
}
export function unseal(s: string | null): string | null {
  if (!s) return null;
  try {
    const [v, iv, tag, body] = s.split("."); if (v !== "v1") return null;
    const d = crypto.createDecipheriv("aes-256-gcm", ENC_KEY, Buffer.from(iv, "base64")); d.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([d.update(Buffer.from(body, "base64")), d.final()]).toString("utf8");
  } catch { return null; }
}

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const b32encode = (buf: Buffer) => { let bits = "", out = ""; for (const b of buf) bits += b.toString(2).padStart(8, "0"); for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)]; return out; };
const b32decode = (s: string) => { let bits = ""; for (const ch of s.replace(/[\s=]/g, "").toUpperCase()) { const v = B32.indexOf(ch); if (v < 0) continue; bits += v.toString(2).padStart(5, "0"); } const out: number[] = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
function hotp(key: Buffer, counter: number): string {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac("sha1", key).update(msg).digest(), o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, "0");
}
/** the 30-second step the code belongs to (only steps after `last`, so a code can't be used twice), or null */
export function checkCode(secret: string, code: string, last: number): number | null {
  const c = String(code).replace(/\D/g, ""); if (c.length !== 6) return null;
  const key = b32decode(secret), now = Math.floor(Date.now() / 30000);
  for (const s of [now, now - 1, now + 1]) if (s > last && crypto.timingSafeEqual(Buffer.from(hotp(key, s)), Buffer.from(c))) return s;
  return null;
}
export const newSecret = () => b32encode(crypto.randomBytes(20));
export async function setupInfo(secret: string, username: string) {
  const uri = `otpauth://totp/${encodeURIComponent("Bobcat Dashboard")}:${encodeURIComponent(username)}?secret=${secret}&issuer=${encodeURIComponent("Bobcat Dashboard")}&algorithm=SHA1&digits=6&period=30`;
  return { secret: secret.replace(/(.{4})/g, "$1 ").trim(), uri, qr: await QRCode.toDataURL(uri, { margin: 1, width: 220 }) };
}

/* backup codes: shown once, each works once. Kept as "k:" + an HMAC with a key made from JWT_SECRET (the security check, 2026-11-19: a plain
   SHA-256 of a 10-character code could be cracked from a copy of the database in hours; now the copy alone isn't enough, like the
   authenticator key above). The codes made before were plain SHA-256 hashes: they are wrapped once at start (meta mfa_codes_keyed_2026). */
const CODE_KEY = crypto.createHash("sha256").update("bobcat-mfa-codes:" + (process.env.JWT_SECRET || "dev-only-secret-change-me")).digest();
const keyed = (sha256hex: string) => "k:" + crypto.createHmac("sha256", CODE_KEY).update(sha256hex).digest("hex");
const hashCode = (c: string) => keyed(crypto.createHash("sha256").update(c.replace(/[\s-]/g, "").toLowerCase()).digest("hex"));
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'mfa_codes_keyed_2026'").get()) {
  let n = 0;
  db.exec("BEGIN");
  try {
    for (const u of db.prepare("SELECT id, mfa_backup_hashes AS h FROM users WHERE mfa_backup_hashes IS NOT NULL AND mfa_backup_hashes <> ''").all() as { id: number; h: string }[]) {
      let list: unknown; try { list = JSON.parse(u.h); } catch { continue; }
      if (!Array.isArray(list)) continue;
      const out = list.map((x) => (typeof x === "string" && /^[0-9a-f]{64}$/.test(x) ? keyed(x) : x));
      if (JSON.stringify(out) !== u.h) { db.prepare("UPDATE users SET mfa_backup_hashes = ? WHERE id = ?").run(JSON.stringify(out), u.id); n++; }
    }
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('mfa_codes_keyed_2026', ?)").run(JSON.stringify({ at: new Date().toISOString(), logins: n }));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  console.log(`Two-step backup codes: ${n} login(s)' codes now kept with the server's key`);
}
export function newBackupCodes(): { codes: string[]; hashes: string } {
  const codes = Array.from({ length: 10 }, () => { const s = crypto.randomBytes(5).toString("hex"); return `${s.slice(0, 5)}-${s.slice(5)}`; });
  return { codes, hashes: JSON.stringify(codes.map(hashCode)) };
}
/** uses up a backup code; true when it was one of theirs */
export function useBackupCode(userId: number, code: string): boolean {
  const u = db.prepare("SELECT mfa_backup_hashes AS h FROM users WHERE id = ?").get(userId) as { h: string | null } | undefined;
  const list: string[] = u?.h ? JSON.parse(u.h) : [], h = hashCode(code), i = list.indexOf(h);
  if (i < 0) return false;
  list.splice(i, 1); db.prepare("UPDATE users SET mfa_backup_hashes = ? WHERE id = ?").run(JSON.stringify(list), userId);
  return true;
}

/* "remember this device for 30 days": a signed pass for this login and its current MFA setup (an admin reset ends it) */
export const deviceToken = (userId: number, version: number) => signClaims({ p: "mfa-device", uid: userId, v: version }, 30 * 86400);
export function deviceOk(token: unknown, userId: number, version: number): boolean {
  const c = typeof token === "string" ? readClaims(token) : null;
  return !!c && c.p === "mfa-device" && c.uid === userId && c.v === version;
}

/* ---- lockout: 5 wrong passwords or codes in a row lock the login for 15 minutes ---- */
export const MAX_TRIES = 5, LOCK_MINUTES = 15;
export function lockedFor(u: { locked_until: string | null }): number {
  if (!u.locked_until) return 0;
  const ms = Date.parse(u.locked_until.replace(" ", "T") + "Z") - Date.now();
  return ms > 0 ? Math.ceil(ms / 60000) : 0;
}
export function failed(userId: number): number {
  const u = db.prepare("SELECT failed_logins AS n FROM users WHERE id = ?").get(userId) as { n: number };
  const n = (u?.n ?? 0) + 1;
  if (n >= MAX_TRIES) db.prepare(`UPDATE users SET failed_logins = 0, locked_until = datetime('now', '+${LOCK_MINUTES} minutes') WHERE id = ?`).run(userId);
  else db.prepare("UPDATE users SET failed_logins = ? WHERE id = ?").run(n, userId);
  return n >= MAX_TRIES ? 0 : MAX_TRIES - n; // tries left before the lock
}
export const succeeded = (userId: number) => db.prepare("UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?").run(userId);
/* A username nobody has is kept only as its first 2 letters (the security check, 2026-11-19: people sometimes type their password in the
   username box, and the log kept it for 400 days and showed it on Sign-in security). Real usernames and Microsoft addresses are kept. */
const MASK = (s: string) => s.slice(0, 2) + "\u2022\u2022\u2022";
const known = (name: string) => !!db.prepare("SELECT 1 AS x FROM users WHERE lower(username) = lower(?)").get(name);
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'login_attempts_masked_2026'").get()) {
  const r = db.prepare(`UPDATE login_attempts SET username = substr(username, 1, 2) || '\u2022\u2022\u2022' WHERE user_id IS NULL AND what NOT LIKE 'Microsoft%'
    AND username NOT LIKE '%\u2022\u2022\u2022' AND lower(username) NOT IN (SELECT lower(username) FROM users WHERE username IS NOT NULL)`).run();
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('login_attempts_masked_2026', ?)").run(JSON.stringify({ at: new Date().toISOString(), lines: Number(r.changes) }));
  console.log(`Sign-in log: ${r.changes} line(s) with a username nobody has cut to their first 2 letters`);
}
export function logAttempt(o: { username: string; userId?: number | null; ok: boolean; what: string; ip?: string; client?: string }) {
  const name = !o.userId && !o.what.startsWith("Microsoft") && !known(o.username) ? MASK(o.username) : o.username;
  db.prepare("INSERT INTO login_attempts (username, user_id, ok, what, ip, client) VALUES (?, ?, ?, ?, ?, ?)").run(name.slice(0, 80), o.userId ?? null, o.ok ? 1 : 0, o.what, (o.ip || "").slice(0, 60), (o.client || "").slice(0, 120));
  db.prepare("DELETE FROM login_attempts WHERE at < datetime('now', '-400 days')").run();
}

