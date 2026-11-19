import crypto from "crypto";
import { db } from "./db";
import { seal, unseal } from "./mfa";

/*
  Phone notifications (the owner, 2026-11-12: "do the announcements and phone push"). Standard web push, the same a phone app gets: the
  person taps "Turn on" on a device, the browser hands us an address at its push service (Google, Apple, Mozilla, Microsoft) and two keys;
  we send each message there, encrypted so only that device can read it (RFC 8291, aes128gcm), signed with our own key (VAPID, RFC 8292).
  No outside library and no outside account. Our key pair is made once on the server and kept in meta (vapid_keys); nobody types or sees
  it. iPhones get these only from the dashboard added to the Home Screen (iOS 16.4+); Android and computers from the browser.
  Only real push services are ever sent to (PUSH_HOSTS): the address comes from the person's browser, so nothing else is accepted.
*/
db.exec(`CREATE TABLE IF NOT EXISTS push_subs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL, endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
  device TEXT, at TEXT NOT NULL DEFAULT (datetime('now')), last_ok TEXT, fails INTEGER NOT NULL DEFAULT 0)`);
db.exec("CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subs(user_id)");

const b64u = (b: Buffer) => b.toString("base64url");
const unb64u = (s: string) => Buffer.from(s, "base64url");
const hmac = (key: Buffer, data: Buffer) => crypto.createHmac("sha256", key).update(data).digest();

/** our signing key: made once, kept in meta (never shown), locked with the server's key like the authenticator keys (mfa.ts seal; the security
    check, 2026-11-19: a database copy alone could sign real-looking notifications). A key kept unlocked before is locked the first time it's read.
    If it can't be unlocked (the server's JWT_SECRET changed), a new pair is made and each phone turns notifications on again. */
let cached: { pub: string; key: crypto.KeyObject } | null = null;
function vapid(): { pub: string; key: crypto.KeyObject } {
  if (cached) return cached;
  const row = db.prepare("SELECT value FROM meta WHERE key = 'vapid_keys'").get() as { value: string } | undefined;
  if (row) {
    const v = JSON.parse(row.value) as { pub: string; jwk?: crypto.JsonWebKey; sealed?: string };
    const jwk = v.sealed ? (() => { const t = unseal(v.sealed!); return t ? JSON.parse(t) as crypto.JsonWebKey : null; })() : v.jwk ?? null;
    if (jwk) {
      if (!v.sealed) { db.prepare("UPDATE meta SET value = ? WHERE key = 'vapid_keys'").run(JSON.stringify({ pub: v.pub, sealed: seal(JSON.stringify(jwk)) })); console.log("Phone notifications: the server's push key is now kept locked"); }
      return (cached = { pub: v.pub, key: crypto.createPrivateKey({ key: jwk, format: "jwk" }) });
    }
    console.error("Phone notifications: the push key couldn't be unlocked (the server's key changed?); making a new one, so phones turn notifications on again");
    db.prepare("DELETE FROM meta WHERE key = 'vapid_keys'").run();
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" }), pj = publicKey.export({ format: "jwk" });
  const pub = b64u(Buffer.concat([Buffer.from([4]), unb64u(pj.x!), unb64u(pj.y!)]));
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('vapid_keys', ?)").run(JSON.stringify({ pub, sealed: seal(JSON.stringify(jwk)) }));
  console.log("Phone notifications: made the server's push key");
  return vapid();
}
/** the public half, which the page gives the browser when someone turns notifications on */
export const pushPublicKey = () => vapid().pub;

/** RFC 8291: encrypt a message for one device (as/salt only for the RFC's test values) */
export function encrypt(plain: Buffer, uaPublicB64: string, authB64: string, test?: { asPrivate: Buffer; salt: Buffer }) {
  const uaPublic = unb64u(uaPublicB64), authSecret = unb64u(authB64);
  const ecdh = crypto.createECDH("prime256v1"); if (test) ecdh.setPrivateKey(test.asPrivate); else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey(), shared = ecdh.computeSecret(uaPublic), salt = test?.salt ?? crypto.randomBytes(16);
  const prkKey = hmac(authSecret, shared);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic, Buffer.from([1])])).subarray(0, 32);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
  const c = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([plain, Buffer.from([2])])), c.final(), c.getAuthTag()]); // (0x02: the last record)
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return { header: Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic]), body, parts: { ikm, prk, cek, nonce } };
}

/** the push services browsers use: nothing else is ever sent to */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];
export function pushEndpointOk(endpoint: string) {
  try { const u = new URL(endpoint); return u.protocol === "https:" && !u.port && PUSH_HOSTS.some((re) => re.test(u.hostname)); } catch { return false; }
}

function vapidHeader(endpoint: string) {
  const { pub, key } = vapid(), aud = new URL(endpoint).origin;
  const sub = process.env.PUBLIC_URL || "https://bobcat-dashboard.southcentralus.cloudapp.azure.com"; // (a contact for the push service: our site, no email)
  const head = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" }))), claims = b64u(Buffer.from(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub })));
  const sig = crypto.sign("sha256", Buffer.from(`${head}.${claims}`), { key, dsaEncoding: "ieee-p1363" });
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${pub}`;
}

export type PushMsg = { title: string; body: string; url?: string; tag?: string; urgent?: boolean };
type Sub = { id: number; user_id: number; endpoint: string; p256dh: string; auth: string };
async function sendOne(s: Sub, msg: PushMsg) {
  if (!pushEndpointOk(s.endpoint)) { db.prepare("DELETE FROM push_subs WHERE id = ?").run(s.id); return false; }
  const e = encrypt(Buffer.from(JSON.stringify({ title: msg.title.slice(0, 120), body: msg.body.slice(0, 900), url: msg.url || "/", tag: msg.tag || "" })), s.p256dh, s.auth);
  try {
    const r = await fetch(s.endpoint, { method: "POST", headers: { Authorization: vapidHeader(s.endpoint), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: String(3 * 86400), Urgency: msg.urgent ? "high" : "normal" }, body: Buffer.concat([e.header, e.body]), signal: AbortSignal.timeout(15e3) });
    if (r.status === 404 || r.status === 410) { db.prepare("DELETE FROM push_subs WHERE id = ?").run(s.id); return false; } // the device turned it off or is gone
    if (r.ok) { db.prepare("UPDATE push_subs SET last_ok = datetime('now'), fails = 0 WHERE id = ?").run(s.id); return true; }
    console.error(`push: ${new URL(s.endpoint).hostname} said ${r.status}`, (await r.text().catch(() => "")).slice(0, 200));
  } catch (er) { console.error("push:", (er as Error).message); }
  const f = db.prepare("UPDATE push_subs SET fails = fails + 1 WHERE id = ? RETURNING fails").get(s.id) as { fails: number } | undefined;
  if (f && f.fails >= 20) db.prepare("DELETE FROM push_subs WHERE id = ?").run(s.id); // (a device that keeps failing is let go)
  return false;
}
/** send to every device of these people; resolves with how many devices took it */
export async function pushTo(userIds: number[], msg: PushMsg) {
  if (!userIds.length) return 0;
  const subs: Sub[] = [];
  for (let i = 0; i < userIds.length; i += 500) subs.push(...(db.prepare(`SELECT id, user_id, endpoint, p256dh, auth FROM push_subs WHERE user_id IN (${userIds.slice(i, i + 500).map(() => "?").join(",")})`).all(...userIds.slice(i, i + 500)) as Sub[]));
  let ok = 0;
  for (let i = 0; i < subs.length; i += 20) ok += (await Promise.all(subs.slice(i, i + 20).map((s) => sendOne(s, msg)))).filter(Boolean).length; // (20 at a time)
  return ok;
}
export const devicesOf = (uid: number) => (db.prepare("SELECT COUNT(*) AS n FROM push_subs WHERE user_id = ?").get(uid) as { n: number }).n;
export function saveSub(uid: number, b: { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }, device: string) {
  const endpoint = String(b?.endpoint ?? ""), p = String(b?.keys?.p256dh ?? ""), a = String(b?.keys?.auth ?? "");
  if (!pushEndpointOk(endpoint) || endpoint.length > 1000 || !/^[A-Za-z0-9_-]{80,100}$/.test(p) || !/^[A-Za-z0-9_-]{16,32}$/.test(a)) return false;
  db.prepare(`INSERT INTO push_subs (user_id, endpoint, p256dh, auth, device) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, device = excluded.device, fails = 0, at = datetime('now')`).run(uid, endpoint, p, a, device.slice(0, 120));
  return true;
}
export const dropSub = (uid: number, endpoint: unknown) => Number(db.prepare("DELETE FROM push_subs WHERE user_id = ? AND endpoint = ?").run(uid, String(endpoint ?? "")).changes) > 0;
