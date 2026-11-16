import crypto from "crypto";
import express from "express";
import compression from "compression";
import path from "path";
import fs from "fs";
import "./db";
import { requireAuth, withPinPass } from "./auth";
import { pinsRouter, needPin } from "./routes/pins";
import { withRequestCompany, whoIs, seesMoney } from "./access";
import { authRouter } from "./routes/auth";
import { favoritesRouter } from "./routes/favorites";
import { dashRouter } from "./routes/dash";
import { jobCostsRouter } from "./routes/jobCosts";
import { importTimeRouter } from "./routes/importTime";
import { payrollRouter, forgetPayroll } from "./routes/payroll";
import { jobFilesRouter } from "./routes/jobFiles";
import { crewLineupRouter } from "./routes/crewLineup";
import { crewRosterRouter } from "./routes/crewRoster";
import { lineupRouter } from "./routes/lineup";
import { permitsRouter } from "./routes/permits";
import { permitCoScope } from "./permitCo";
import { tcpRouter } from "./routes/tcp";
import { permitRequestsRouter } from "./routes/permitRequests";
import { jobRequestsRouter } from "./routes/jobRequests";
import { attentionRouter } from "./routes/attention";
import { reportsRouter } from "./agent/reports";
import { bidsRouter } from "./routes/bids";
import { inboxRouter, resumePending } from "./agent/inbox";
import { askRouter } from "./agent/ask";
import { startMailAgent } from "./agent/mail";
import { startPayrollChecker } from "./payrollCheck";
import { notifyRouter } from "./routes/notify";
import { startAttentionPush } from "./routes/attention";
import { addSelfCheck, whenPrimary } from "./primary";
import { approvalRouter, marksRouter } from "./routes/approval";
import { backupRouter } from "./routes/backup";
import { reportExportRouter } from "./routes/reportExport";
import { timeChangesRouter } from "./entryChanges";
import { timeDupesRouter } from "./routes/timeDupes";
import { fleetRouter } from "./routes/fleet";
import { incidentsRouter } from "./routes/incidents";
import { auditsRouter } from "./routes/audits";
import { jsasRouter } from "./routes/jsas";
import { boreLogsRouter } from "./routes/boreLogs";
import { jobMapsRouter } from "./routes/jobMaps";
import { invoicesRouter } from "./routes/invoices";
import { leaksRouter } from "./routes/leaks";
import { oqRouter } from "./routes/oq";
import { modelsRouter } from "./routes/models";
import { legalRouter } from "./routes/legal";
import { mapsRouter, startGeocoder } from "./maps";
import { drawMajorAsBuilt, addMajorConstructionOrder, fileMajorDocs } from "./asbuiltMajor";
import { db } from "./db";
import { importSeed } from "./importSeed";
import { hashPassword } from "./auth";

const app = express();
/* Security headers on everything the server sends (the security review, 2026-11-06). Pages only run code from this site (the page's own
   script is inline), styles and fonts also from Google Fonts, pictures from here or made in the page (data:/blob:), and nothing can show
   this site inside another one. File downloads set their own stricter policy, which replaces this one. On the live server, browsers are
   also told to always use HTTPS. Cross-site requests aren't allowed (no CORS headers): only this site's own pages talk to it. */
const LIVE = process.env.NODE_ENV === "production";
const CSP = [
  "default-src 'self'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com", "img-src 'self' data: blob:", "media-src 'self' blob:", "connect-src 'self'",
  "frame-src 'self' blob:", "worker-src 'self' blob:", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
  ...(LIVE ? ["upgrade-insecure-requests"] : []),
].join("; ");
app.use((_req, res, next) => {
  res.setHeader("Content-Security-Policy", CSP);
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "microphone=(), payment=(), usb=()");
  if (LIVE) res.setHeader("Strict-Transport-Security", "max-age=31536000");
  next();
});
app.disable("x-powered-by");
app.use(compression());
const jsonBody = express.json({ limit: "10mb" }); // a JSA with its drawn signatures runs to a few hundred KB
app.use((req, res, next) => (req.path === "/dash/bids/read" ? next() : jsonBody(req, res, next))); // a bid packet to read can be bigger: bids.ts reads its own body (45 MB)
// a payroll build is reused for a few seconds (payroll.ts); any change anywhere (every request that isn't a read) throws them away
app.use((req, _res, next) => { if (req.method !== "GET" && req.method !== "HEAD") forgetPayroll(); next(); });

app.get("/health", (_req, res) => res.json({ ok: true }));
addSelfCheck(app); // "am I the real server?" (primary.ts)
// the company the page is showing, for logins held to some companies (access.ts)
app.use((req, _res, next) => { let n = ""; try { n = decodeURIComponent(String(req.headers["x-bobcat-company"] || "")); } catch { /* none */ } withRequestCompany(n.slice(0, 80), () => withPinPass(String(req.headers["x-bobcat-pin"] || ""), next)); }); // (and the page PIN pass: auth.ts, routes/pins.ts)

// READ_ONLY=1 while the data is being copied to a new server: pages and reports still open and sign-in and backups work,
// but nothing can be saved, so nothing entered during the copy is lost.
const readOnly = process.env.READ_ONLY === "1";
if (readOnly) app.use((req, res, next) => {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS" || req.path.startsWith("/auth") || req.path.startsWith("/backup")) return next();
  res.status(503).json({ error: "The dashboard is moving to its new server. Nothing can be saved for the next few minutes; try again shortly." });
});

app.use("/auth", authRouter);
app.use("/backup", backupRouter); // checks its own sign-in: a full-access login, or the nightly copy's BACKUP_KEY
app.use("/favorites", requireAuth, favoritesRouter);
/* Job Costing, the Document Inbox, Invoices and Bids (prices; the owner, 2026-11-11: "If they dont have access to the money, they shouldnt see the bid page at all") are all money: closed at the door for a login without the Money tag (full access or a role
   with it), whatever each route checks (the owner, 2026-11-11: "The only people that should be able to see anything with money are full access,
   estimator, and eventually accounting roles"). Areas with some money (Payroll, Payroll Approval, Fleet) check it per answer. */
const requireMoney: express.RequestHandler = (req, res, next) => (seesMoney(req.user ? whoIs(req.user.id) : null) ? next()
  : res.status(403).json({ error: "This shows money (costs, pay, invoices or bid amounts). Only full access and roles with the Money tag see it." }));
app.use("/dash/job-costs", requireAuth, requireMoney, jobCostsRouter);
app.use("/dash/import", requireAuth, importTimeRouter);
app.use("/dash/job-files", requireAuth, jobFilesRouter);
app.use("/dash/crew-lineup", requireAuth, crewLineupRouter);
app.use("/dash/crew-roster", requireAuth, crewRosterRouter); // the crew board: who is on which crew now, moved by hand (routes/crewRoster.ts)
app.use("/dash/lineup", requireAuth, lineupRouter);
app.use("/dash/permits", requireAuth, permitCoScope, permitsRouter); // each company's own permits (permitCo.ts)
app.use("/maps", mapsRouter); // map pictures for the Permits map: checks its own pass (see maps.ts)
app.use("/dash/permit-requests", requireAuth, permitCoScope, permitRequestsRouter);
app.use("/dash/notify", requireAuth, notifyRouter); // announcements and phone notifications (routes/notify.ts, push.ts)
app.use("/dash/tcp", requireAuth, permitCoScope, tcpRouter); // Traffic Control: setups, asks, the barricade rent check (routes/tcp.ts)
app.use("/dash/time-changes", requireAuth, timeChangesRouter); // every change to a time line: who, when, from/to (entryChanges.ts; full access)
app.use("/dash/report-export", reportExportRouter); // Download reports (full access): checks its own sign-in; the .zip goes by a one-use ticket like Backups
app.use("/dash/job-requests", requireAuth, permitCoScope, jobRequestsRouter); // new jobs sent in by supers, entered by the office (2026-11-10)
app.use("/dash/email-reports", requireAuth, reportsRouter); // reports emailed to the Document Inbox (its Reports tab, 2026-11-11)
app.use("/dash/attention", requireAuth, permitCoScope, attentionRouter); // "Needs your attention" on Home (2026-11-11); in the page's company like permits
app.use("/dash/bids", requireAuth, requireMoney, needPin("bids"), bidsRouter); // the bid schedule and job packets (2026-11-10)
app.use("/dash/inbox", requireAuth, requireMoney, inboxRouter);
app.use("/dash/ask", requireAuth, askRouter); // Ask the dashboard (agent/ask.ts): each look-up checks the asker's own access
app.use("/dash/approval", requireAuth, approvalRouter);
app.use("/dash/day-marks", requireAuth, marksRouter);
if (!readOnly) whenPrimary(() => { resumePending(); startMailAgent(); startPayrollChecker(); startAttentionPush(); startGeocoder(); setTimeout(() => { fileMajorDocs(); void drawMajorAsBuilt().then(addMajorConstructionOrder); }, 20e3); }); // only on the real server, not a restored copy (primary.ts) // the Major St. as-built on its job's map, once (2026-11-10)
app.use("/dash/payroll", requireAuth, payrollRouter);
app.use("/dash/time-dupes", requireAuth, timeDupesRouter);
app.use("/dash/fleet", requireAuth, fleetRouter);
app.use("/dash/incidents", requireAuth, incidentsRouter);
app.use("/dash/audits", requireAuth, auditsRouter);
app.use("/dash/jsas", requireAuth, jsasRouter);
app.use("/dash/invoices", requireAuth, requireMoney, invoicesRouter); // the owner's own invoice builder (only the logins in meta invoice_users)
app.use("/dash/job-map", requireAuth, jobMapsRouter); // pipe routes and welds / tie-ins drawn on each job's map
app.use("/dash/bore-logs", requireAuth, boreLogsRouter); // the drilling team's bore logs (Poly Distribution)
app.use("/dash/leaks", requireAuth, leaksRouter); // Atmos leak sheets to jobs (office)
app.use("/dash/pin", requireAuth, pinsRouter); // page PINs: choose, type, the Architect resets (routes/pins.ts)
app.use("/dash/legal", requireAuth, needPin("legal"), legalRouter); // Legal: injury rates (OSHA 300) and corrective actions (the Architect and the logins given it: access.ts canLegal)
app.use("/dash/models", requireAuth, modelsRouter); // 3D job models (the Architect and the logins in meta model_users)
app.use("/dash/oq", requireAuth, oqRouter); // the OQ tracker (admins only for now)
app.use("/dash", requireAuth, dashRouter);

// The web dashboard lives in ../web (plain files, no build step).
const publicDir = path.join(__dirname, "..", "web");
if (fs.existsSync(publicDir)) {
  /* The page's version (the user asked 2026-11-05 for an end to Ctrl+F5 after each update): a hash of index.html, written into the page
     (__BOBCAT_VERSION__) and sent by /version. An open page asks every few minutes and, when it differs, offers a Refresh. */
  const indexFile = path.join(publicDir, "index.html"), raw = fs.readFileSync(indexFile, "utf8");
  const rulebook = fs.readFileSync(path.join(publicDir, "rules.js"), "utf8"); // the shared rules the page loads (web/rules.js): a change to them is a new version too
  const version = crypto.createHash("sha1").update(raw).update(rulebook).digest("hex").slice(0, 12), page = raw.replace("__BOBCAT_VERSION__", version);
  app.get("/version", (_req, res) => { res.set("Cache-Control", "no-store"); res.json({ v: version }); });
  const sendPage = (_req: express.Request, res: express.Response) => { res.set({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", ETag: `"${version}"` }); res.send(page); };
  app.get(["/", "/index.html"], sendPage);
  app.use(express.static(publicDir, { setHeaders: (res, f) => { if (path.basename(f) === "rules.js") res.setHeader("Cache-Control", "no-cache"); } })); // the rulebook: always checked for a newer copy
  app.use("/vendor/gridstack", express.static(path.dirname(require.resolve("gridstack")), { maxAge: "30d" })); // Home's drag-and-resize grid (npm gridstack)
  app.use("/vendor/leaflet", express.static(path.dirname(require.resolve("leaflet/dist/leaflet.js")), { maxAge: "30d" })); // the map library (npm leaflet)
  app.get("*", sendPage);
}

// One-time data load for the web dashboard (set SEED_IMPORT=1 on the first deploy). It backs the database up,
// replaces jobs and time entries, keeps every login, and never runs twice.
if (process.env.SEED_IMPORT === "1") {
  const done = db.prepare("SELECT value FROM meta WHERE key = 'seed_imported'").get();
  if (!done) importSeed(); else console.log("Dashboard data already imported; skipping.");
}

// One-time login creation. Set PROVISION_LOGIN to a JSON list of {name, username, password, role}; each login is created
// only if the username is free (never overwrites), and passwords are never written to the log. Remove the variable afterwards.
if (process.env.PROVISION_LOGIN) {
  try {
    const list = JSON.parse(process.env.PROVISION_LOGIN) as { name: string; username: string; password: string; role: "admin" | "employee" }[];
    const poly = db.prepare("SELECT id FROM subsidiaries WHERE name = 'Poly Distribution' COLLATE NOCASE").get() as { id: number } | undefined;
    for (const l of list) {
      if (!l.name || !l.username || !l.password || l.password.length < 6 || (l.role !== "admin" && l.role !== "employee")) { console.log("Login skipped: missing or invalid details"); continue; }
      if (db.prepare("SELECT 1 AS x FROM users WHERE username = ?").get(l.username)) { console.log(`Login ${l.username} already exists; left unchanged.`); continue; }
      db.prepare("INSERT INTO users (name, username, password_hash, role, active, subsidiary_id) VALUES (?, ?, ?, ?, 1, ?)").run(l.name, l.username, hashPassword(l.password), l.role, poly?.id ?? null);
      console.log(`Login ${l.username} created (${l.role}).`);
    }
  } catch { console.log("PROVISION_LOGIN could not be read; nothing created."); }
}

// One-time standing per diem amounts. Set PROVISION_STANDING to a JSON list of {empNo, amount, always, job}; empNo is the employee
// number from the time system. Existing standing amounts for those people are replaced. Remove the variable afterwards.
if (process.env.PROVISION_STANDING) {
  try {
    const list = JSON.parse(process.env.PROVISION_STANDING) as { empNo: string; amount: number; always?: boolean; job?: string }[];
    for (const x of list) {
      const u = db.prepare("SELECT id FROM users WHERE external_id = ?").get(String(x.empNo)) as { id: number } | undefined;
      if (!u || !(x.amount > 0)) { console.log(`Standing amount for ${x.empNo} skipped: employee not found or no amount.`); continue; }
      const job = x.job && db.prepare("SELECT 1 AS y FROM jobs WHERE job_number = ?").get(x.job) ? x.job : null;
      db.prepare("INSERT INTO per_diem_standing (user_id, amount, always, job_number) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET amount = excluded.amount, always = excluded.always, job_number = excluded.job_number").run(u.id, x.amount, x.always ? 1 : 0, job);
      console.log(`Standing per diem set for employee ${x.empNo}.`);
    }
  } catch { console.log("PROVISION_STANDING could not be read; nothing changed."); }
}

// One-time welder per diem amount (per day). Remove the variable afterwards.
if (process.env.PROVISION_WELDER_AMOUNT) {
  const amount = Number(process.env.PROVISION_WELDER_AMOUNT);
  if (amount >= 0) {
    const cur = db.prepare("SELECT value FROM meta WHERE key = 'per_diem_welder'").get() as { value: string } | undefined;
    const ranks = cur ? (JSON.parse(cur.value) as { ranks: string[] }).ranks : ["WR"];
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('per_diem_welder', ?)").run(JSON.stringify({ amount, ranks }));
    console.log(`Welder per diem set to ${amount} a day.`);
  }
}

// One-time: make the listed usernames full admins and remove any company or job-code limits on them (comma separated). Remove the variable afterwards.
if (process.env.PROVISION_ADMIN) {
  for (const username of process.env.PROVISION_ADMIN.split(",").map((x) => x.trim()).filter(Boolean)) {
    const u = db.prepare("SELECT id, role, active FROM users WHERE username = ?").get(username) as { id: number; role: string; active: number } | undefined;
    if (!u) { console.log(`Admin access: ${username} was not found.`); continue; }
    const hadLimit = !!db.prepare("SELECT 1 AS x FROM scopes WHERE user_id = ?").get(u.id);
    db.prepare("DELETE FROM scopes WHERE user_id = ?").run(u.id);
    db.prepare("UPDATE users SET role = 'admin', active = 1 WHERE id = ?").run(u.id);
    console.log(`Admin access: ${username} is now a full admin (was ${u.role}${hadLimit ? ", with limits removed" : ""}${u.active ? "" : ", was inactive"}).`);
  }
}

const PORT = Number(process.env.PORT) || 4000;
export { app }; // the access tests read every address from it (test/access.test.ts)
app.listen(PORT, "0.0.0.0", () => {
  console.log(`Time entry API listening on http://0.0.0.0:${PORT}`);
});
