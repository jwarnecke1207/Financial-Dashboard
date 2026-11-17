import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { addDoc, enqueue, mailState } from "./inbox";
import { takeReport, isSpreadsheet } from "./reports";

/*
  Checks the documents Gmail account every few minutes for new mail and hands each PDF attachment to the inbox agent, and each
  spreadsheet (a scheduled Tenna or NetSuite report) to the reports reader (reports.ts, 2026-11-11).
  Off until these are set on the server (Railway variables; never in the code):
    INBOX_EMAIL         the Gmail address, e.g. bobcat.documents@gmail.com
    INBOX_APP_PASSWORD  a Gmail "app password" for it (Google Account → Security → 2-Step Verification → App passwords)
  Optional: INBOX_IMAP_HOST (default imap.gmail.com), INBOX_CHECK_MINUTES (default 5).
  Mail it has read is marked read in Gmail; nothing is deleted. The same PDF sent twice is only taken once.
*/
// a Gmail app password is 16 letters; Google shows it with spaces ("abcd efgh ijkl mnop"), so spaces are taken out (2026-11-09)
const user = (process.env.INBOX_EMAIL || "").trim(), pass = (process.env.INBOX_APP_PASSWORD || "").replace(/\s+/g, "");
let running = false;

async function check() {
  if (running) return; running = true;
  const client = new ImapFlow({ host: process.env.INBOX_IMAP_HOST || "imap.gmail.com", port: 993, secure: true, auth: { user, pass }, logger: false });
  // a dropped connection is an 'error' event; with nobody listening Node stops the whole server (the check-up, 2026-11-17)
  client.on("error", (e: Error) => { console.error("Inbox mail connection:", e?.message || e); mailState.lastError = `Gmail connection dropped: ${String(e?.message || e).slice(0, 200)}`; });
  const skipped: string[] = [];
  try {
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");
    try {
      const uids = (await client.search({ seen: false }, { uid: true })) || [];
      for (const uid of uids.slice(0, 50)) {
        /* each email on its own (the check-up, 2026-11-17): one that can't be read is set aside (marked read and starred in Gmail, so it
           stays findable) instead of stopping the check, where it was first in line again every 5 minutes and nothing after it was filed */
        let mail: Awaited<ReturnType<typeof simpleParser>>;
        try {
          const m = await client.fetchOne(String(uid), { source: true }, { uid: true });
          if (!m || !m.source) continue;
          mail = await simpleParser(m.source);
        } catch (e) {
          console.error("Inbox: couldn't read an email; starred it in Gmail and went on:", (e as Error).message);
          skipped.push((e as Error).message.slice(0, 80));
          try { await client.messageFlagsAdd(String(uid), ["\\Seen", "\\Flagged"], { uid: true }); } catch { /* the connection itself is gone: the outer catch says so */ }
          continue;
        }
        // the sender's address and the topmost Authentication-Results (Gmail's own check of who really sent it): kept with each PDF too,
        // so a document only files by itself when it came from a listed sender Gmail confirmed (inbox.ts senderHold)
        const ar = mail.headers.get("authentication-results"), auth = String(Array.isArray(ar) ? ar[0] ?? "" : ar ?? "");
        const meta = { from: mail.from?.text ?? "", subject: mail.subject ?? "", received: (mail.date ?? new Date()).toISOString(), msgId: mail.messageId ?? "", auth };
        const fromAddr = mail.from?.value?.[0]?.address ?? "";
        for (const a of mail.attachments || []) {
          if (a.content?.length && isSpreadsheet(a.filename || "", a.contentType || "")) {
            const truncated = /TRUNCATED\s*-\s*LIMIT REACHED/i.test(`${mail.text ?? ""} ${typeof mail.html === "string" ? mail.html : ""}`); // NetSuite's note on a cut-off search
            try { takeReport(a.content, a.filename || "report.xlsx", { from: fromAddr, subject: meta.subject, received: meta.received, auth, truncated }); }
            catch (e) { console.error("Inbox: couldn't take the report", a.filename, (e as Error).message); }
            continue;
          }
          const isPdf = /pdf/i.test(a.contentType || "") || /\.pdf$/i.test(a.filename || "");
          if (!isPdf || !a.content?.length) continue;
          try { const id = addDoc(a.content, a.filename || "attachment.pdf", meta); if (id != null) enqueue(id); }
          catch (e) { console.error("Inbox: couldn't take", a.filename, (e as Error).message); }
        }
        await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
      }
    } finally { lock.release(); }
    await client.logout();
    mailState.lastError = skipped.length ? `${skipped.length} email${skipped.length === 1 ? "" : "s"} couldn't be read; ${skipped.length === 1 ? "it's" : "they're"} starred in Gmail (${skipped[0]})` : "";
  } catch (e) {
    /* say what Gmail said, in words (the user saw only "Command failed", 2026-11-09) */
    const x = e as Error & { authenticationFailed?: boolean; serverResponseCode?: string; response?: string; responseText?: string; code?: string };
    const said = String(x.responseText || x.response || "").replace(/\s+/g, " ").trim();
    mailState.lastError = (x.authenticationFailed || /AUTHENTICATIONFAILED|Invalid credentials/i.test(said + x.serverResponseCode)
      ? `Gmail turned down the sign-in for ${user}: the app password isn't right for this account${said ? ` (Gmail said: ${said})` : ""}. Make a new app password for ${user} and set INBOX_APP_PASSWORD again.`
      : /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN/.test(String(x.code)) ? `Couldn't reach Gmail (${x.code})`
      : [x.message, x.serverResponseCode, said].filter(Boolean).join(" · ")).slice(0, 300);
    console.error("Inbox mail check failed:", mailState.lastError);
    try { await client.logout(); } catch { /* already closed */ }
  } finally { mailState.lastCheck = new Date().toISOString(); running = false; }
}

export function startMailAgent() {
  mailState.configured = !!(user && pass); mailState.account = user;
  if (!mailState.configured) { console.log("Inbox agent: email not set up (INBOX_EMAIL / INBOX_APP_PASSWORD); PDFs can still be dropped on the Document Inbox page"); return; }
  const every = Math.max(1, Number(process.env.INBOX_CHECK_MINUTES) || 5) * 60_000;
  setTimeout(check, 10_000); setInterval(check, every);
  console.log(`Inbox agent: checking ${user} every ${every / 60_000} minutes`);
}
export const checkNow = () => (mailState.configured ? check() : Promise.resolve());
