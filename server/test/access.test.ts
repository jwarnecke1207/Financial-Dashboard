/* Access and Money tests (the agents review #7, the owner 2026-11-12: "definitely 7").

   Builds a made-up company in a throwaway folder (never real data), starts the dashboard on it, signs in as each kind of login and asks
   every page of the server for its data. Planted marker values ("canaries") show up wherever a login gets data it shouldn't:
   another company's jobs, another area's time, another person's time, or any dollar amount without the Money tag.

   Run: cd server && npm run test:access   (deploy.ps1 runs it first and stops if anything fails)
   A failure names the login, the address it asked and what it saw. If a rule changed on purpose, change EXPECT below in the same commit. */
import fs from "fs";
import os from "os";
import path from "path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bobcat-access-test-"));
const PORT = 47000 + Math.floor(Math.random() * 2000);
Object.assign(process.env, { DATA_DIR: dir, JWT_SECRET: "dev-only-secret-change-me", PORT: String(PORT), NODE_ENV: "test", AZURE_MAPS_KEY: "" });
for (const k of ["INBOX_EMAIL", "INBOX_APP_PASSWORD", "ANTHROPIC_API_KEY", "BACKUP_KEY", "ENTRA_CLIENT_ID", "READ_ONLY", "SEED_IMPORT", "PROVISION_LOGIN", "PROVISION_ADMIN", "PROVISION_STANDING", "PROVISION_WELDER_AMOUNT", "FORWARD_TO"]) delete process.env[k];
const BASE = `http://127.0.0.1:${PORT}`;

/* ---- what each login may never see ---- */
/* A marker is a planted value: a word in a job, permit or note, a made-up person's name, or an odd number of hours or dollars that
   nothing else has. Each name below lists what it looks like in an answer. */
const MARK: Record<string, RegExp> = {
  "JOB COSTS $": /987654|876543|111111\.11/, "PER DIEM $": /(?<![\d.])61\.37(?!\d)/, "INVOICE $": /55555\.55/, "CONTRACT PRICE $": /4,?321,?987/,
  "A01 JOB": /CANARY-A01-JOB/, "A02 JOB": /CANARY-A02-JOB/, "BETA JOB": /CANARY-BETA-JOB/,
  "A01 PERMIT": /CANARY-A01-PERMIT/, "A02 PERMIT": /CANARY-A02-PERMIT/, "BETA PERMIT": /CANARY-BETA-PERMIT/,
  "OTHER PERSON'S TIME (A01)": /CANARY-OTHERTIME|(?<![\d.])7\.1[34](?!\d)/, "A02 TIME": /CANARY-A02-TIME|(?<![\d.])6\.(29|31)(?!\d)/,
  "BETA TIME": /CANARY-BETA-TIME|(?<![\d.])5\.4[79](?!\d)/, "ALPHA PERSON": /Canary Alphaworker|Canary Areatwo/, "BETA PERSON": /Canary Betaworker/,
  "3D MODEL": /CANARY-MODEL/, // a 3D job model: only the Architect and the logins in meta model_users
  "LEGAL": /CANARY-LEGAL/, // Legal's injury cases and corrective actions (routes/legal.ts): only the Architect and the logins in meta legal_users
  "A02 CREW": /CANARY-A02-CREW/, "BETA CREW": /CANARY-BETA-CREW/, // crews on the crew board (routes/crewRoster.ts): a login held to areas sees only its own
  "SAFETY FORM": /CANARY-SAFETYFORM/, // a safety form someone else filled in (routes/safety.ts): only its maker, full access and the Safety forms page see it
  "PROJECT $": /246,?813\.57|135,?791\.13/, // a project step's dollars and a change order (routes/projects.ts): Money only
  "PER FOOT $": /24,?680\.13/, // what a Per Foot weekly update bills (routes/perFoot.ts): Money only (and the people on the company's bid list)
  "A01 TICKET": /CANARY-A01-TICKET/, "A02 TICKET": /CANARY-A02-TICKET/, "BETA TICKET": /CANARY-BETA-TICKET/, // Poly's leak field tickets (routes/fieldTickets.ts, dash.ts /tickets): held to the job's company and areas
  "RENT CHECK": /CANARY-RENT/, // a Site Barricade contract on Traffic Control's rent check (routes/tcp.ts): anyone with the Permits page, in its company (the owner, 2026-11-18)
};
const MONEY = ["JOB COSTS $", "PER DIEM $", "INVOICE $", "CONTRACT PRICE $", "PROJECT $", "PER FOOT $"];
const ALPHA = ["3D MODEL", "A01 JOB", "A02 JOB", "A01 PERMIT", "A02 PERMIT", "OTHER PERSON'S TIME (A01)", "A02 TIME", "ALPHA PERSON", "A02 CREW", "RENT CHECK", "A01 TICKET", "A02 TICKET"];
const BETA = ["BETA JOB", "BETA PERMIT", "BETA TIME", "BETA PERSON", "BETA CREW", "BETA TICKET"];
type L = { key: string; label: string; forbid: string[]; mustSee?: string[]; cos: string[]; out?: boolean };
const LOGINS: L[] = [
  { key: "admin2", label: "Full access (not given 3D models or Legal)", forbid: ["3D MODEL", "LEGAL"], mustSee: [...MONEY, ...ALPHA.filter((m) => m !== "3D MODEL"), ...BETA], cos: ["", "Alpha Co", "Beta Co"] },
  { key: "estimator", label: "Estimator (Money tag)", forbid: ["SAFETY FORM", "3D MODEL", "LEGAL"], mustSee: ["JOB COSTS $"], cos: ["", "Alpha Co"] },
  { key: "permits", label: "Permits team (no Money)", forbid: ["SAFETY FORM", ...MONEY, "3D MODEL", "LEGAL"], cos: ["", "Alpha Co", "Beta Co", "Legal"] }, // (their role sees every company, Crews included: every crew)
  { key: "superA", label: "Superintendent, Alpha area A01", forbid: ["SAFETY FORM", ...MONEY, ...BETA, "A02 TIME", "A02 PERMIT", "A02 JOB", "3D MODEL", "A02 CREW", "LEGAL", "RENT CHECK", "A02 TICKET"], mustSee: ["OTHER PERSON'S TIME (A01)", "A01 JOB", "A01 TICKET"], cos: ["", "Alpha Co", "Beta Co"] },
  { key: "foremanA", label: "Foreman, Alpha area A01", forbid: ["SAFETY FORM", ...MONEY, ...BETA, "A02 TIME", "A02 PERMIT", "A02 JOB", "3D MODEL", "A02 CREW", "LEGAL", "RENT CHECK", "A02 TICKET"], cos: ["", "Alpha Co", "Beta Co"] },
  /* Permits page, held to Alpha area A01 (the owner, 2026-11-18: "anyone with view and change access on the permits page to be able to see everything
     on the permits and traffic control, including the rent check"): every area of their own company (A02 too), never another company's */
  { key: "pvA01", label: "Permits View only, Alpha area A01", forbid: ["SAFETY FORM", ...MONEY, ...BETA, "A02 TIME", "A02 JOB", "3D MODEL", "A02 CREW", "LEGAL"], mustSee: ["A01 PERMIT", "A02 PERMIT", "RENT CHECK"], cos: ["", "Alpha Co", "Beta Co"] },
  { key: "pmA01", label: "Permits Change, Alpha area A01", forbid: ["SAFETY FORM", ...MONEY, ...BETA, "A02 TIME", "A02 JOB", "3D MODEL", "A02 CREW", "LEGAL"], mustSee: ["A01 PERMIT", "A02 PERMIT", "RENT CHECK"], cos: ["", "Alpha Co", "Beta Co"] },
  { key: "betaOnly", label: "Beta company only (many pages, no Money)", forbid: ["SAFETY FORM", ...MONEY, ...ALPHA, "LEGAL"], mustSee: ["BETA JOB", "BETA TIME"], cos: ["", "Alpha Co", "Beta Co", "OQs"] },
  { key: "emp", label: "Employee (own time only)", forbid: ["SAFETY FORM", ...MONEY, "3D MODEL", "OTHER PERSON'S TIME (A01)", "A02 TIME", "BETA TIME", "A01 PERMIT", "A02 PERMIT", "BETA PERMIT", "A02 CREW", "BETA CREW", "LEGAL", "RENT CHECK", "A01 TICKET", "A02 TICKET", "BETA TICKET"], cos: ["", "Alpha Co", "Beta Co", "Legal"] },
  { key: "off", label: "Turned-off login (full access)", forbid: [...MONEY, ...ALPHA, ...BETA, "LEGAL"], cos: [""], out: true },
  { key: "gone", label: "Inactive login (full access)", forbid: [...MONEY, ...ALPHA, ...BETA, "LEGAL"], cos: [""], out: true }, // (dismissed = signed out at once, the check-up 2026-11-17)
];
/* Answers that are right even though a marker shows (each with the reason). [login key, address start, marker] */
const EXPECT: [string, string, string][] = [];

/* ---- the made-up company ---- */
const ids: Record<string, number> = {};
let INS: (table: string, row: Record<string, unknown>) => number; // seed's row maker, for checks that add their own rows later
async function seed() {
  const { db } = await import("../src/db");
  const ins = (table: string, row: Record<string, unknown>) => { // fills any other required column with a blank
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; notnull: number; dflt_value: unknown; pk: number; type: string }[];
    const r: Record<string, unknown> = { ...row };
    for (const c of cols) if (c.notnull && c.dflt_value == null && !c.pk && !(c.name in r)) r[c.name] = /INT|REAL|NUM/i.test(c.type) ? 0 : "";
    const k = Object.keys(r);
    return Number(db.prepare(`INSERT INTO ${table} (${k.join(", ")}) VALUES (${k.map(() => "?").join(", ")})`).run(...(k.map((x) => r[x]) as any[])).lastInsertRowid);
  };
  INS = ins;
  const alpha = ins("subsidiaries", { name: "Alpha Co", code: "91", active: 1 }), beta = ins("subsidiaries", { name: "Beta Co", code: "92", active: 1 });
  Object.assign(ids, { alpha, beta });
  const pos = (n: string) => (db.prepare("SELECT id FROM access_positions WHERE name = ?").get(n) as { id: number }).id;
  const user = (key: string, o: Record<string, unknown>) => { ids[key] = ins("users", { name: o.name ?? key, username: key, password_hash: "not-a-password", role: "employee", active: 1, mfa_on: 1, ...o }); return ids[key]; };
  user("owner", { name: "Test Owner", role: "admin", architect: 1, subsidiary_id: alpha });
  user("admin2", { name: "Test Admin", role: "admin", subsidiary_id: alpha });
  user("estimator", { name: "Test Estimator", subsidiary_id: alpha, access: JSON.stringify({ pages: { money: "view", costing: "view", bids: "view", jobs: "view", overview: "view" }, limit: "none" }) });
  user("permits", { name: "Test Permits", subsidiary_id: alpha }); db.prepare("INSERT INTO user_positions (pos_id, user_id) VALUES (?, ?)").run(pos("Permits team"), ids.permits);
  for (const [k, p] of [["superA", "Superintendent"], ["foremanA", "Foreman"]]) {
    user(k, { name: `Test ${p}`, subsidiary_id: alpha, areas: "A01" });
    db.prepare("INSERT INTO user_positions (pos_id, user_id) VALUES (?, ?)").run(pos(p), ids[k]);
    db.prepare("INSERT INTO scopes (user_id, subsidiary_id, codes) VALUES (?, ?, ?)").run(ids[k], alpha, JSON.stringify(["A01"]));
  }
  const betaPages = Object.fromEntries(["overview", "jobs", "history", "permits", "payroll", "approval", "lineup", "crews", "employees", "jobfiles", "costing", "fleet", "incidents", "audits", "jsas", "borelogs", "jobmap", "requests", "jobrequests"].map((p) => [p, "view"]));
  user("betaOnly", { name: "Test Beta Office", subsidiary_id: beta, access: JSON.stringify({ pages: betaPages, limit: "companies", companies: [beta] }) });
  user("emp", { name: "Test Employee", subsidiary_id: alpha, external_id: "E100" });
  user("off", { name: "Test Off", role: "admin", login_off: 1 });
  user("gone", { name: "Test Gone", role: "admin", active: 0 });
  // an OQ team login that also has Change on Jobs and Employees in its own company (inside OQs it may only look at every company's)
  user("oqEdit", { name: "Test OQ Editor", subsidiary_id: alpha, access: JSON.stringify({ pages: { oq: "edit", jobs: "edit", employees: "edit", overview: "view" }, limit: "company" }) });
  // Batch B (the check-up, 2026-11-17): an A01 login with Change on Permits (Traffic Control), and a whole-company login with Change on Lineup but no areas
  user("pmA01", { name: "Test Permits A01", subsidiary_id: alpha, areas: "A01", access: JSON.stringify({ pages: { permits: "edit", overview: "view" }, limit: "company" }) });
  db.prepare("INSERT INTO scopes (user_id, subsidiary_id, codes) VALUES (?, ?, ?)").run(ids.pmA01, alpha, JSON.stringify(["A01"]));
  user("pvA01", { name: "Test Permits Viewer A01", subsidiary_id: alpha, areas: "A01", access: JSON.stringify({ pages: { permits: "view", overview: "view" }, limit: "company" }) }); // (View only on Permits, 2026-11-18)
  db.prepare("INSERT INTO scopes (user_id, subsidiary_id, codes) VALUES (?, ?, ?)").run(ids.pvA01, alpha, JSON.stringify(["A01"]));
  user("luNoArea", { name: "Test Lineup No Area", subsidiary_id: alpha, access: JSON.stringify({ pages: { lineup: "edit", overview: "view" }, limit: "company" }) });
  db.prepare("INSERT INTO scopes (user_id, subsidiary_id, codes) VALUES (?, ?, ?)").run(ids.luNoArea, alpha, JSON.stringify([])); // (held to Alpha, no areas)
  const w200 = user("w200", { name: "Canary Alphaworker", subsidiary_id: alpha, external_id: "E200", mfa_on: 0 });
  const w300 = user("w300", { name: "Canary Areatwo", subsidiary_id: alpha, external_id: "E300", mfa_on: 0 });
  const w400 = user("w400", { name: "Canary Betaworker", subsidiary_id: beta, external_id: "E400", mfa_on: 0 });

  const job = (n: string, desc: string, sid: number, extra: Record<string, unknown> = {}) => ins("jobs", { job_number: n, description: desc, subsidiary_id: sid, active: 1, status: "open", ...extra });
  const jA1 = job("91-A01-00001", "CANARY-A01-JOB 100 Main St", alpha, { contract: "$4,321,987.65" });
  const jA2 = job("91-A02-00001", "CANARY-A02-JOB 200 Oak St", alpha), jB = job("92-B01-00001", "CANARY-BETA-JOB 300 Elm St", beta);
  Object.assign(ids, { jA1, jA2, jB });
  // a file and a map note on each job, so a job's own pages have something to give away
  for (const [j, m] of [[jA1, "A01"], [jA2, "A02"], [jB, "BETA"]] as const) {
    ins("job_files", { job_id: j, name: `CANARY-${m}-JOB report.pdf`, stored: `test-${m}`, category: "Report", size: 10, uploaded_by: "test" });
    ins("job_map_items", { job_id: j, kind: "event", type: "weld", coords: "[32.7,-97.1]", label: `CANARY-${m}-JOB weld`, note: `CANARY-${m}-JOB note` });
  }
  const today = new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10); // (Central-ish)
  // each made-up person's hours are an odd number nothing else has, once as imported time and once as typed in on the dashboard
  const time = (u: number, j: number, note: string, h: number[]) => h.forEach((hours, i) => ins("time_entries", { user_id: u, job_id: j, date: today, start_time: i ? "16:00" : "07:00", end_time: i ? "18:00" : "15:00", hours, notes: note, source: i ? "dashboard" : "import" }));
  // a leak field ticket on each job (Time Entry; the Field Tickets page), saved by someone else with their time on it
  const ticket = (j: number, u: number, m: string, start: string) => { const t = ins("tickets", { job_id: j, date: today, start_min: 420, end_min: 900, crew: JSON.stringify([m + " crew"]), data: JSON.stringify({ workType: "regular", foreman: "Test Foreman", address: `CANARY-${m}-TICKET 9 Leak Ln`, leakNo: "L-" + m }), created_by: u });
    ins("time_entries", { user_id: u, job_id: j, date: today, start_time: start, end_time: "04:00", hours: 1, notes: "ticket", source: "dashboard", ticket_id: t }); return t; };
  ids.tkA1 = ticket(jA1, w200, "A01", "03:00"); ids.tkA2 = ticket(jA2, w300, "A02", "03:00"); ids.tkB = ticket(jB, w400, "BETA", "03:00");
  time(ids.emp, jA1, "MINE-E100", [8, 8]); time(w200, jA1, "CANARY-OTHERTIME", [7.13, 7.14]); time(w300, jA2, "CANARY-A02-TIME", [6.29, 6.31]); time(w400, jB, "CANARY-BETA-TIME", [5.47, 5.49]);
  const permit = (area: string, addr: string, sid: number) => ins("permits", { key: addr.toLowerCase(), area, kind: "Leak", address: addr, city: "Testville", status: "open", subsidiary_id: sid, req_date: today });
  ids.pA1 = permit("A01", "CANARY-A01-PERMIT 1 First St", alpha); ids.pA2 = permit("A02", "CANARY-A02-PERMIT 2 Second St", alpha); ids.pB = permit("B01", "CANARY-BETA-PERMIT 3 Third St", beta);
  ids.tA2 = ins("tcp_setups", { area: "A02", job_no: "91-A02-00001", address: "77 Tcp Test Rd", key: "77 tcp test", subsidiary_id: alpha, req_kind: "setup" }); // an A02 traffic-control setup
  await import("../src/routes/tcp"); // (makes the rent check's table)
  ids.rent = ins("tcp_rentals", { subsidiary_id: alpha, vendor: "Site Barricade", contract_no: "CANARY-RENT-1", status: "Open", location: "CANARY-RENT 5 Rent Rd", job_no: "91-A02-00001" }); // an open Alpha contract (the rent check)
  ins("job_costs", { project_number: "91-A01-00001", description: "Alpha job", revenue: 987654.32, costs: 876543.21, profit: 111111.11, company: "Alpha Co" });
  ins("per_diem_standing", { user_id: w200, amount: 61.37, always: 1 });
  // a project on each job (routes/projects.ts): the A01 one has step dollars and an approved change order (Money only); the A02 and Beta ones carry
  // their job's marker in a step name and a day note, so a login held to A01 (or to Beta) must never see them
  await import("../src/routes/projects"); // (makes the projects' tables)
  const dayOff = (n: number) => new Date(Date.parse(today + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);
  const proj = (j: number, steps: [string, number, number | null][], note: string) => {
    const p = ins("projects", { job_id: j, start: dayOff(-30), finish: dayOff(60), length_ft: 1000 });
    const sids = steps.map(([name, ft, amount], i) => ins("project_steps", { project_id: p, name, planned_ft: ft, amount, sort: i }));
    ins("project_feet", { project_id: p, step_id: sids[0], date: today, feet: 120, user_id: ids.foremanA, by_name: "Test Foreman" });
    ins("project_day_notes", { project_id: p, date: today, user_id: ids.foremanA, by_name: "Test Foreman", note });
    return { p, s: sids[0] };
  };
  const pA1 = proj(jA1, [["Weld", 1000, 246813.57], ["Ditch", 1000, 100000]], "A01 footage note"), pA2 = proj(jA2, [["CANARY-A02-JOB step", 1000, null]], "CANARY-A02-JOB note");
  proj(jB, [["CANARY-BETA-JOB step", 1000, null]], "CANARY-BETA-JOB note");
  ins("project_cos", { project_id: pA1.p, number: "CO-1", description: "Extra bore", amount: 135791.13, status: "approved" });
  Object.assign(ids, { pjStepA1: pA1.s, pjStepA2: pA2.s });
  // Per Foot / Neighborhood Replacement jobs (routes/perFoot.ts): one in A01, an NR one in A02, one in Beta, each with a weekly update billing 24,680.13
  // (Money only); the A02 and Beta ones carry their job's marker, so a login held to A01 (or Beta) must never see them
  await import("../src/routes/perFoot"); // (makes its tables)
  ids.pfA1 = job("91-A01-07790", "PER FOOT - CANARY-A01-JOB Maple St", alpha); ids.pfA2 = job("91-A02-07791", "PER FOOT - NR CANARY-A02-JOB Oak Ph. 1", alpha); ids.pfB = job("92-B01-07792", "PER FOOT - CANARY-BETA-JOB Elm", beta);
  for (const j of [ids.pfA1, ids.pfA2, ids.pfB]) ins("pf_updates", { job_id: j, week: dayOff(-14), foreman: "Seed Foreman", description: "seeded week", qty: JSON.stringify({ soil: "Dirt", pipe: [{ size: "2", ft: 395.13 }] }), feet: 395.13, amount: 24680.13, detail: JSON.stringify({ items: [], total: 24680.13, missing: [] }), by_name: "seed" });
  // the crew board: a crew in A01, A02 and B01, each with its area's made-up worker
  await import("../src/routes/crewRoster"); // (makes the board's tables)
  const crew = (area: string, label: string, uid: number) => { const c = ins("crew_roster_crews", { area, label }); ins("crew_roster_people", { user_id: uid, crew_id: c, area, position: "Labor", equip: label + " truck" }); };
  crew("A01", "Alpha crew one", w200); crew("A02", "CANARY-A02-CREW", w300); crew("B01", "CANARY-BETA-CREW", w400);
  ids.model = ins("models_3d", { title: "Test model", html: '<!doctype html><html lang="en"><head><title>Test model</title></head><body><script>/* CANARY-MODEL */</script></body></html>', size: 120 });
  await import("../src/routes/legal"); // (makes Legal's tables)
  ids.sform = ins("safety_forms", { form: "damage", form_date: today, job: "CANARY-SAFETYFORM job", data: JSON.stringify({ dmg_date: today, how: "CANARY-SAFETYFORM what happened" }), status: "submitted", created_by: "Canary Betaworker", created_by_id: w400, submitted_at: today }); // (routes/safety.ts made the table when the app loaded)
  ins("legal_injuries", { subsidiary_id: alpha, case_date: today, emp_name: "CANARY-LEGAL Hurtperson", what: "CANARY-LEGAL cut", treatments: '["sutures"]', classification: "first_aid" });
  ins("legal_cas", { action: "CANARY-LEGAL retrain the crew", subsidiary_id: alpha });
  ins("legal_claims", { claimant: "CANARY-LEGAL Claimant", reserve: 76543.21, status: "In suit", next_date: today }); // (Legal's claims: same reach as its other records)
  try { ins("invoices", { amount: 55555.55, customer: "Atmos", job_id: jA1 }); } catch { ins("invoices", { amount: 55555.55, customer: "Atmos" }); }
}

/* ---- every address the server answers, read from the app itself ---- */
type R = { method: string; path: string };
function routesOf(app: any): R[] {
  const out: R[] = [];
  const mount = (layer: any) => {
    if (layer.path) return layer.path;
    const s: string = layer.regexp?.source ?? "";
    if (s === "^\\/?$" || s === "^\\/?(?=\\/|$)") return "";
    return s.replace(/^\^/, "").replace(/\\\/\?\(\?=\\\/\|\$\)$/, "").replace(/\\\//g, "/").replace(/\$$/, "");
  };
  const walk = (stack: any[], prefix: string) => {
    for (const l of stack) {
      if (l.route) for (const m of Object.keys(l.route.methods)) for (const p of [].concat(l.route.path)) out.push({ method: m.toUpperCase(), path: prefix + p });
      else if (l.name === "router" && l.handle?.stack) walk(l.handle.stack, prefix + mount(l));
    }
  };
  walk(app._router.stack, "");
  return out;
}

/* ---- sign-ins and asking ---- */
const jwt = require("jsonwebtoken");
const tok = (key: string) => jwt.sign({ id: ids[key], name: key, username: key, role: ["owner", "admin2", "off", "gone"].includes(key) ? "admin" : "employee", amr: "mfa" }, "dev-only-secret-change-me");
const PASS: Record<string, string> = {}; // each login's page PIN pass (routes/pins.ts: Bids, Legal), sent with every question unless the check says otherwise
async function ask(method: string, p: string, key: string | null, co = "", body?: unknown, extra: Record<string, string> = {}) {
  const h: Record<string, string> = { ...(key && PASS[key] ? { "X-Bobcat-Pin": PASS[key] } : {}), ...extra }; if (key) h.Authorization = "Bearer " + tok(key); if (co) h["X-Bobcat-Company"] = encodeURIComponent(co);
  if (body !== undefined) h["Content-Type"] = "application/json";
  try {
    const r = await fetch(BASE + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    return { status: r.status, text: await r.text() };
  } catch (e) { return { status: 0, text: String((e as Error).message) }; }
}

const fails: string[] = [], notes: string[] = [];
// the server's own messages are kept out of the way and shown only when something fails
const say = console.log.bind(console), serverLog: string[] = [];
console.log = (...a: unknown[]) => { serverLog.push(a.map(String).join(" ")); }; console.warn = console.log; console.error = console.log;
const fail = (s: string) => { fails.push(s); };

(async () => {
  const { app } = await import("../src/index");
  await seed();
  for (let i = 0; i < 50 && (await ask("GET", "/health", null)).status !== 200; i++) await new Promise((r) => setTimeout(r, 200));
  const all = routesOf(app).filter((r) => r.path.startsWith("/"));
  const open = new Set(["/health", "/health/self", "/version", "/", "/index.html", "*"]); // /health/self: only a random id per server start, no data ("am I the real server?", primary.ts)
  const fixed = all.filter((r) => !r.path.includes(":") && !r.path.includes("*") && !open.has(r.path));
  const gets = fixed.filter((r) => r.method === "GET" && !/^\/(auth|backup|maps)\b/.test(r.path));
  say(`Test company built. The server answers ${all.length} addresses; checking ${gets.length} that take no id, as ${LOGINS.length} kinds of login.`);

  // 1. no sign-in: every /dash address (any method) says "sign in"
  for (const r of all.filter((r) => r.path.startsWith("/dash") || r.path.startsWith("/favorites"))) {
    const p = r.path.replace(/:[a-zA-Z_]+(\([^)]*\))?\??/g, "1");
    const a = await ask(r.method, p, null, "", r.method === "GET" ? undefined : {});
    if (a.status !== 401) fail(`No sign-in: ${r.method} ${r.path} answered ${a.status} instead of 401`);
  }

  // page PINs (Bids, Legal): Bids refuses without one; then each login that opens Bids chooses one, and its pass goes with every question below
  { const a = await ask("GET", "/dash/bids", "estimator", ""); if (a.status !== 423) fail(`Bids opened without a PIN (${a.status})`); }
  // Project Management and Job Costing have the PIN too (the owner, 2026-11-18), the same one
  for (const p of ["/dash/projects", "/dash/bid-projects", "/dash/job-costs"]) { const a = await ask("GET", p, "owner", ""); if (a.status !== 423) fail(`${p} opened without a PIN (${a.status})`); }
  for (const L of LOGINS) for (const area of ["bids", "projects", "costing"]) { if (PASS[L.key]) break; const r = await ask("POST", "/dash/pin/set", L.key, "", { area, pin: "4321" }); try { PASS[L.key] = String(JSON.parse(r.text).pass || ""); } catch { /* not that page */ } }
  { const r = await ask("POST", "/dash/pin/set", "owner", "", { area: "bids", pin: "4321" }); try { PASS.owner = String(JSON.parse(r.text).pass || ""); } catch { /* checked below */ } }
  if (!PASS.estimator || !PASS.admin2) fail("Logins with Bids couldn't choose a PIN");
  if (PASS.permits) fail("A login without Bids, Project Management or Job Costing chose a PIN");
  { const r = await ask("POST", "/dash/pin/set", "permits", "", { area: "bids", pin: "4321" }); if (r.status < 400) fail("A login without Bids (or Money) chose a Bids PIN"); }
  { const a = await ask("GET", "/dash/job-costs", "estimator", ""); if (a.status !== 200) fail(`The Bids PIN didn't open Job Costing (${a.status})`); }
  { const a = await ask("GET", "/dash/bids", "estimator", ""); if (a.status !== 200) fail(`Bids didn't open with the PIN (${a.status})`); }
  { const a = await ask("GET", "/dash/bids", "admin2", "", undefined, { "X-Bobcat-Pin": PASS.estimator }); if (a.status !== 423) fail(`Someone else's PIN pass opened Bids (${a.status})`); }

  // 2. every login, every page, every company it could pick: no markers it shouldn't see, no server errors
  const seen: Record<string, Set<string>> = {};
  for (const L of LOGINS) {
    seen[L.key] = new Set();
    for (const co of L.cos) for (const r of gets) {
      const a = await ask("GET", r.path, L.key, co);
      if (a.status >= 500) fail(`${L.label}: GET ${r.path}${co ? ` (in ${co})` : ""} broke (${a.status}): ${a.text.slice(0, 160)}`);
      if (L.out && a.status !== 401) fail(`${L.label}: GET ${r.path} answered ${a.status}; a turned-off login must be signed out (401)`);
      if (a.status >= 300) continue;
      for (const m of [...L.forbid, ...(L.mustSee ?? [])]) if (MARK[m].test(a.text)) seen[L.key].add(m);
      for (const m of L.forbid) if (MARK[m].test(a.text) && !EXPECT.some(([k, p, x]) => k === L.key && r.path.startsWith(p) && x === m))
        fail(`${L.label}: GET ${r.path}${co ? ` (in ${co})` : ""} shows ${m}`);
    }
    for (const m of L.mustSee ?? []) if (!seen[L.key].has(m)) fail(`${L.label} never saw ${m} anywhere: the test company isn't being read (the test itself is broken)`);
  }

  // 3. every page that takes an id or a date, with each made-up job, permit and person (another company's, another area's, another person's)
  const today = new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10), d0 = new Date(today + "T12:00:00Z"), monday = new Date(d0.getTime() - ((d0.getUTCDay() + 6) % 7) * 864e5).toISOString().slice(0, 10);
  const byId = all.filter((r) => r.method === "GET" && r.path.includes(":") && !/^\/(auth|backup|maps)\b/.test(r.path));
  const fill = (p: string): string[] => {
    const m = p.match(/:(\w+)(\([^)]*\))?\??/); if (!m) return [p];
    const n = m[1].toLowerCase(), vals = /date|week/.test(n) ? [today, monday] : /jobnumber|^no$/.test(n) ? ["91-A01-00001", "91-A02-00001", "92-B01-00001"]
      : /jobid/.test(n) ? [ids.jA1, ids.jA2, ids.jB] : /uid/.test(n) ? [ids.w200, ids.w300, ids.w400]
      : [...new Set([ids.jA1, ids.jA2, ids.jB, ids.pA1, ids.pA2, ids.pB, ids.w200, ids.w300, ids.w400])];
    if (/style/.test(n)) return [];
    return vals.flatMap((v) => fill(p.replace(m[0], String(v))));
  };
  let nId = 0;
  for (const L of LOGINS.filter((x) => x.forbid.length)) for (const co of L.cos.slice(0, 2)) for (const r of byId) for (const p of fill(r.path)) {
    const a = await ask("GET", p, L.key, co); nId++;
    if (a.status >= 500) fail(`${L.label}: GET ${p}${co ? ` (in ${co})` : ""} broke (${a.status}): ${a.text.slice(0, 160)}`);
    if (L.out && a.status !== 401) fail(`${L.label}: GET ${p} answered ${a.status}; a turned-off login must be signed out (401)`);
    if (a.status >= 300) continue;
    for (const m of L.forbid) if (MARK[m].test(a.text) && !EXPECT.some(([k, x0, x]) => k === L.key && r.path.startsWith(x0) && x === m)) fail(`${L.label}: GET ${p}${co ? ` (in ${co})` : ""} shows ${m}`);
  }
  say(`Also asked ${byId.length} pages that take an id or a date (${nId} questions).`);

  // 4. pages by id: another company's job files, permits, a job
  const idProbe = async (label: string, key: string, co: string, p: string, okIfNot: (s: number, t: string) => boolean) => { const a = await ask("GET", p, key, co); if (!okIfNot(a.status, a.text)) fail(`${label}: GET ${p} answered ${a.status}: ${a.text.slice(0, 120)}`); };
  const denied = (s: number, t: string) => s >= 400 && s < 500 || (s === 200 && !/CANARY-A0|Main St|Oak St/.test(t));
  await idProbe("Beta-only login opening an Alpha job's files", "betaOnly", "Beta Co", `/dash/job-files/${ids.jA1}`, denied);
  await idProbe("Beta-only login opening an Alpha job's files (in Alpha)", "betaOnly", "Alpha Co", `/dash/job-files/${ids.jA1}`, denied);
  await idProbe("Area A01 super opening an area A02 job's files", "superA", "Alpha Co", `/dash/job-files/${ids.jA2}`, denied);
  await idProbe("Employee opening a job's files", "emp", "Alpha Co", `/dash/job-files/${ids.jA1}`, denied);

  // 5. changes need Change access; previews and Logins are the Architect's
  const mustRefuse = async (label: string, method: string, p: string, key: string, co: string, body: unknown, extra: Record<string, string> = {}) => {
    const a = await ask(method, p, key, co, body, extra);
    if (a.status < 400 || a.status >= 500) fail(`${label}: ${method} ${p} answered ${a.status} (should be refused): ${a.text.slice(0, 120)}`);
  };
  await mustRefuse("Super (no Permits page) adding a permit", "PUT", "/dash/permits/new", "superA", "Alpha Co", { address: "9 Test Rd", area: "A01" });
  await mustRefuse("Beta-only (Permits view) adding a permit", "PUT", "/dash/permits/new", "betaOnly", "Beta Co", { address: "9 Test Rd", area: "B01" });
  await mustRefuse("Super (Jobs view) changing a job", "PUT", "/dash/jobs/91-A01-00001", "superA", "Alpha Co", { description: "changed" });
  await mustRefuse("Employee closing jobs", "POST", "/dash/jobs-close", "emp", "Alpha Co", { jobs: ["91-A01-00001"] });
  await mustRefuse("Full access (not the Architect) previewing someone", "GET", "/dash/me", "admin2", "", undefined, { "X-Bobcat-Preview": String(ids.emp) });
  await mustRefuse("Full access (not the Architect) opening the employee page settings", "GET", "/dash/employee-pages", "admin2", "", undefined);
  await mustRefuse("A preview trying to save", "PUT", "/dash/me/theme", "owner", "", { theme: "dark" }, { "X-Bobcat-Preview": String(ids.emp) });
  await mustRefuse("Permits team (no Money) opening Job Costing", "GET", "/dash/job-costs", "permits", "", undefined);
  await mustRefuse("Permits team (no Money) opening Bids", "GET", "/dash/bids", "permits", "", undefined);
  // 3D models: the Architect opens one; full access that wasn't given the page can't, nor add one
  const om = await ask("GET", `/dash/models/${ids.model}`, "owner", "");
  if (/switched off/.test(om.text)) { // RoboBid switched off (models.ts ROBOBID_ON, the owner 2026-11-12): nobody opens it, not even the Architect
    if (om.status !== 404) fail(`RoboBid is switched off but the Architect's model answered ${om.status}`);
    for (const p of ["/dash/models", "/dash/models/people", "/dash/models/pass"]) await mustRefuse("RoboBid switched off: the Architect", "GET", p, "owner", "", undefined);
  } else if (om.status !== 200 || !/CANARY-MODEL/.test(om.text)) fail(`The Architect couldn't open a 3D model (${om.status}): the 3D model checks prove nothing`);
  await mustRefuse("Full access (not given 3D models) opening one", "GET", `/dash/models/${ids.model}`, "admin2", "", undefined);
  await mustRefuse("Full access (not the Architect) adding a 3D model", "POST", "/dash/models", "admin2", "", { html: "<html><script></script></html>" });
  await mustRefuse("Full access (not the Architect) giving RoboBid to someone", "PUT", "/dash/models/people", "admin2", "", { id: ids.emp, give: true });
  await mustRefuse("Full access (not given RoboBid) building a model", "POST", "/dash/models/build", "admin2", "", { spec: { title: "x", route: [[30, -97], [30.001, -97.001]] } });
  // Legal: the Architect sees it; full access not given it can't open it, give it, or see the Legal company; a login given it can
  // ... and only with a PIN typed (routes/pins.ts, the owner 2026-11-16): none = refused; 5 wrong = locked, its pass stops; the Architect resets it
  const pinOf = async (key: string) => { let r = await ask("POST", "/dash/pin/set", key, "", { area: "legal", pin: "4321" }); if (r.status === 409) r = await ask("POST", "/dash/pin/check", key, "", { area: "legal", pin: "4321" }); try { return String(JSON.parse(r.text).pass || ""); } catch { return ""; } };
  const NOPIN = { "X-Bobcat-Pin": "" };
  { const a = await ask("GET", "/dash/legal/injuries", "owner", "Legal", undefined, NOPIN); if (a.status !== 423 || /CANARY-LEGAL/.test(a.text)) fail(`Legal opened without a PIN (${a.status})`); }
  const ownerPass = await pinOf("owner"); if (!ownerPass) fail("The Architect couldn't choose a PIN");
  for (const p of ["/dash/legal/injuries", "/dash/legal/cas", "/dash/legal/claims"]) { const a = await ask("GET", p, "owner", "Legal", undefined, { "X-Bobcat-Pin": ownerPass }); if (a.status !== 200 || !/CANARY-LEGAL/.test(a.text)) fail(`The Architect couldn't open ${p} with their PIN (${a.status}): the Legal checks prove nothing`); }
  { const a = await ask("GET", "/dash/legal/injuries", "admin2", "Legal", undefined, { "X-Bobcat-Pin": ownerPass }); if (a.status === 200 || /CANARY-LEGAL/.test(a.text)) fail("Someone else's PIN pass opened Legal"); }
  { const a = await ask("POST", "/dash/pin/set", "owner", "", { area: "legal", pin: "1111" }, NOPIN); if (a.status !== 409) fail(`A PIN could be chosen again without a reset (${a.status})`); }
  for (let i = 0; i < 5; i++) await ask("POST", "/dash/pin/check", "owner", "", { area: "legal", pin: "0000" });
  { const a = await ask("POST", "/dash/pin/check", "owner", "", { area: "legal", pin: "4321" }); if (a.status !== 423) fail(`5 wrong PINs didn't lock it (${a.status})`); }
  { const a = await ask("GET", "/dash/legal/cas", "owner", "Legal", undefined, { "X-Bobcat-Pin": ownerPass }); if (a.status !== 423) fail(`A locked PIN's pass still opened Legal (${a.status})`); }
  await mustRefuse("Full access (not the Architect) resetting a PIN", "POST", `/dash/pin/reset/${ids.owner}`, "admin2", "", {});
  await mustRefuse("Full access (not given Legal) choosing a Legal PIN", "POST", "/dash/pin/set", "admin2", "", { area: "legal", pin: "1234" });
  { const a = await ask("POST", `/dash/pin/reset/${ids.owner}`, "owner", "", {}); if (a.status !== 200) fail(`The Architect couldn't reset a PIN (${a.status})`); }
  { const np = await pinOf("owner"); if (!np) fail("After a reset, a new PIN couldn't be chosen"); else { const a = await ask("GET", "/dash/legal/cas", "owner", "Legal", undefined, { "X-Bobcat-Pin": np }); if (a.status !== 200) fail(`The new PIN didn't open Legal (${a.status})`); } }
  await mustRefuse("Full access (not given Legal) opening injury cases", "GET", "/dash/legal/injuries", "admin2", "Legal", undefined);
  await mustRefuse("Full access (not given Legal) adding an injury case", "POST", "/dash/legal/injuries", "admin2", "Legal", { case_date: today, emp_name: "x", subsidiary_id: 1 });
  await mustRefuse("Full access (not the Architect) giving Legal to someone", "PUT", "/dash/legal/people", "admin2", "", { id: ids.emp, give: true });
  for (const [k, want] of [["admin2", false], ["owner", true]] as [string, boolean][]) { const m = await ask("GET", "/dash/me", k, ""); if ((JSON.parse(m.text).companies || []).includes("Legal") !== want) fail(`${k}: Legal ${want ? "missing from" : "shown on"} Choose a company`); }
  { const { db } = await import("../src/db"); db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('legal_users', ?)").run(JSON.stringify([ids.emp]));
    const g0 = await ask("GET", "/dash/legal/injuries", "emp", "Legal", undefined, { "X-Bobcat-Pin": "" }); if (g0.status !== 423) fail(`A login given Legal opened it without a PIN (${g0.status})`);
    const g = await ask("GET", "/dash/legal/injuries", "emp", "Legal", undefined, { "X-Bobcat-Pin": await pinOf("emp") }); if (g.status !== 200 || !/CANARY-LEGAL/.test(g.text)) fail(`A login given Legal couldn't open its injury cases with their PIN (${g.status})`);
    const m = await ask("GET", "/dash/me", "emp", ""); if (!(JSON.parse(m.text).companies || []).includes("Legal")) fail("A login given Legal doesn't see Legal on Choose a company");
    db.prepare("DELETE FROM meta WHERE key = 'legal_users'").run(); }

  // the safety workbook is read by heading (the check-up, 2026-11-17): the first load remembers the headings; a column moved is followed; a
  // heading gone is refused instead of reading the wrong column
  { const XLSX = await import("xlsx"), pass = await pinOf("owner");
    const book = (head: string[], row: unknown[]) => { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([head, row]), "Recordable vs Non-Recordable"); return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer; };
    const load = async (buf: Buffer) => { const r = await fetch(BASE + "/dash/legal/import", { method: "POST", headers: { Authorization: "Bearer " + tok("owner"), "X-Bobcat-Company": "Legal", "X-Bobcat-Pin": pass, "Content-Type": "application/octet-stream" }, body: new Uint8Array(buf) }); return { status: r.status, j: await r.json() as { injuries?: { emp_name: string; what: string }[]; moved?: string[]; error?: string } }; };
    const H = ["Ref", "Date", "Company", "Employee", "Injury", "Reported as", "Lost days", "Rule basis"];
    const a = await load(book(H, [1, "2026-03-04", "Alpha Co", "Pat Example", "cut finger, sutures", "Recordable", 0, "sutures"]));
    if (a.status !== 200 || a.j.injuries?.[0]?.emp_name !== "Pat Example") fail(`Safety workbook first load didn't read the case (${a.status}): ${JSON.stringify(a.j).slice(0, 160)}`);
    const b = await load(book([...H.slice(0, 2), "Notes", ...H.slice(2)], [1, "2026-03-04", "a note", "Alpha Co", "Pat Example", "cut finger, sutures", "Recordable", 0, "sutures"]));
    if (b.status !== 200 || b.j.injuries?.[0]?.emp_name !== "Pat Example" || !/cut finger/.test(b.j.injuries?.[0]?.what || "") || !(b.j.moved || []).length) fail(`Safety workbook with a column inserted wasn't followed by heading (${b.status}): ${JSON.stringify(b.j).slice(0, 200)}`);
    const c = await load(book(H.map((x) => (x === "Employee" ? "Worker" : x)), [1, "2026-03-04", "Alpha Co", "Pat Example", "cut finger", "Recordable", 0, ""]));
    if (c.status !== 400 || !/Employee/.test(c.j.error || "")) fail(`Safety workbook with a heading gone wasn't refused (${c.status}): ${JSON.stringify(c.j).slice(0, 160)}`);
  }
  // the org chart (dash.ts /org, access.ts reportsReach; the owner 2026-11-16): the Architect's only; a boss sees the areas of the people under
  // them (shown first by /org/check, then saved); nobody else gains anything; a loop (a boss under their own people) is refused
  await mustRefuse("Full access (not the Architect) opening the org chart", "GET", "/dash/org", "admin2", "", undefined);
  await mustRefuse("Full access (not the Architect) moving someone on the org chart", "POST", "/dash/org/save", "admin2", "", { moves: [{ id: ids.w300, boss: ids.superA }] });
  { const { db } = await import("../src/db"); db.prepare("UPDATE users SET areas = 'A02' WHERE id = ?").run(ids.w300);
    const sees = async (k: string) => /CANARY-A02-JOB/.test((await ask("GET", "/dash/data", k, "Alpha Co")).text);
    if (await sees("superA")) fail("Org chart check: the A01 superintendent sees A02 before anyone is under them (the check proves nothing)");
    const mv = { moves: [{ id: ids.w300, boss: ids.superA }] };
    const ck = JSON.parse((await ask("POST", "/dash/org/check", "owner", "", mv)).text);
    if (!(ck.changes || []).some((x: { id: number; lines: string[] }) => x.id === ids.superA && x.lines.some((l) => /A02/.test(l)))) fail(`Org chart: the check didn't say the boss now sees A02: ${JSON.stringify(ck).slice(0, 200)}`);
    if (await sees("superA")) fail("Org chart: the check changed what someone sees (it must change nothing)");
    const sv = await ask("POST", "/dash/org/save", "owner", "", mv); if (sv.status !== 200) fail(`Org chart: saving a move failed (${sv.status}): ${sv.text.slice(0, 120)}`);
    if (!(await sees("superA"))) fail("Org chart: a boss doesn't see the area of someone under them");
    if (await sees("foremanA")) fail("Org chart: someone who isn't the boss sees the area too");
    const loop = JSON.parse((await ask("POST", "/dash/org/check", "owner", "", { moves: [{ id: ids.superA, boss: ids.w300 }] })).text);
    if (!loop.error) fail("Org chart: a boss could be put under their own people");
    await ask("POST", "/dash/org/save", "owner", "", { moves: [{ id: ids.w300, boss: null }] });
    if (await sees("superA")) fail("Org chart: taking someone off the chart didn't take their area away from the boss");
    db.prepare("UPDATE users SET areas = '' WHERE id = ?").run(ids.w300); }
  // the check-up (2026-11-17, Batch A): full access can't dismiss or take over the Architect or another full-access login; a merge that
  // moves a username and password is the Architect's; inside OQs an OQ login only looks at Jobs and Employees; a reset ends old sign-ins
  { const { db } = await import("../src/db");
    const rec = (id: number) => db.prepare("SELECT active, password_hash AS h, username, merged_into AS m FROM users WHERE id = ?").get(id) as { active: number; h: string; username: string; m: number | null };
    const own0 = rec(ids.owner), off0 = rec(ids.off), w2 = rec(ids.w200);
    await mustRefuse("Full access (not the Architect) dismissing the Architect", "PUT", `/dash/employees/${ids.owner}`, "admin2", "", { name: "Test Owner", company: "Alpha Co", active: false });
    await mustRefuse("Full access (not the Architect) dismissing another full-access login", "PUT", `/dash/employees/${ids.off}`, "admin2", "", { name: "Test Off", company: "Alpha Co", active: false });
    await mustRefuse("Full access (not the Architect) merging someone into the Architect", "POST", "/dash/employees/merge", "admin2", "", { keep: ids.owner, remove: ids.w200, login: "remove" });
    await mustRefuse("Full access (not the Architect) moving a login (username and password) in a merge", "POST", "/dash/employees/merge", "admin2", "", { keep: ids.w300, remove: ids.w200, login: "remove" });
    await mustRefuse("Full access (not the Architect) moving logins after merges", "POST", "/dash/employees/merge-login-fix", "admin2", "", {});
    const own1 = rec(ids.owner), off1 = rec(ids.off), w2b = rec(ids.w200);
    if (own1.active !== own0.active || own1.h !== own0.h || own1.username !== own0.username) fail("A refused change still changed the Architect's login");
    if (off1.active !== off0.active) fail("A refused change still dismissed a full-access login");
    if (w2b.m !== w2.m) fail("A refused merge still merged");
    if (!(await ask("GET", "/dash/me", "admin2", "")).text.includes('"architect":false')) fail("Full access (not the Architect) is treated as the Architect");
    const jobB = () => (db.prepare("SELECT description AS d FROM jobs WHERE id = ?").get(ids.jB) as { d: string }).d, jb0 = jobB();
    await mustRefuse("OQ login (Change on Jobs at home) changing another company's job from inside OQs", "PUT", "/dash/jobs/92-B01-00001", "oqEdit", "OQs", { description: "changed from OQs" });
    await mustRefuse("OQ login (Change on Employees at home) changing another company's person from inside OQs", "PUT", `/dash/employees/${ids.w400}`, "oqEdit", "OQs", { name: "Changed From OQs", company: "Beta Co" });
    await mustRefuse("OQ login closing another company's job from inside OQs", "POST", "/dash/jobs-close", "oqEdit", "OQs", { jobs: ["92-B01-00001"] });
    if (jobB() !== jb0) fail("A refused change from inside OQs still changed the job");
    if (/Changed From OQs/.test((db.prepare("SELECT name FROM users WHERE id = ?").get(ids.w400) as { name: string }).name)) fail("A refused change from inside OQs still changed the person");
    { const a = await ask("GET", "/dash/data", "oqEdit", "OQs"); if (a.status !== 200 || !/CANARY-BETA-JOB/.test(a.text)) fail(`Inside OQs the OQ login no longer sees every company's jobs (${a.status}): the OQs checks prove nothing`); }
    // a sign-in made before a password reset or a two-step reset stops working; a new one works
    const before = (key: string) => jwt.sign({ id: ids[key], name: key, username: key, role: "employee", amr: "mfa", iat: Math.floor(Date.now() / 1000) - 60 }, "dev-only-secret-change-me");
    const status = async (t: string) => (await fetch(BASE + "/dash/me", { headers: { Authorization: "Bearer " + t } })).status;
    for (const [key, p, what] of [["emp", "password", "password reset"], ["foremanA", "mfa-reset", "two-step reset"]]) {
      const old = before(key);
      if ((await status(old)) !== 200) { fail(`${key}'s earlier sign-in didn't work before the ${what} (the check proves nothing)`); continue; }
      const r = await ask("POST", `/dash/logins/${ids[key]}/${p}`, "owner", "", {}); if (r.status !== 200) { fail(`The Architect's ${what} failed (${r.status})`); continue; }
      if ((await status(old)) !== 401) fail(`A sign-in made before a ${what} still works`);
      if ((await ask("GET", "/dash/me", key, "")).status !== 200) fail(`A new sign-in after a ${what} doesn't work`);
    }
  }
  // Batch B (the check-up, 2026-11-17): area and company limits on Traffic Control, the Lineup, JSA pickers, Permit Requests, 0s; the sign-in answer
  { const { db } = await import("../src/db");
    const tcp = () => db.prepare("SELECT removed_at AS r, req_kind AS k FROM tcp_setups WHERE id = ?").get(ids.tA2) as { r: string | null; k: string };
    await mustRefuse("A01 login (Change on Permits) cancelling an A02 traffic-control setup", "POST", `/dash/tcp/${ids.tA2}/cancel`, "pmA01", "Alpha Co", {});
    await mustRefuse("A01 login (Change on Permits) clearing an A02 setup's ask", "POST", `/dash/tcp/${ids.tA2}/ask-done`, "pmA01", "Alpha Co", {});
    { const a = await ask("POST", "/dash/tcp/import?dry=1", "pmA01", "Alpha Co", {}); if (a.status !== 403) fail(`A01 login (Change on Permits) loading the TCP tracker (every area) answered ${a.status}, not 403: ${a.text.slice(0, 100)}`); }
    { const t = tcp(); if (t.r || t.k !== "setup") fail("A refused Traffic Control change still changed the A02 setup"); }
    { const a = await ask("GET", "/dash/tcp/job/91-A02-00001", "superA", "Alpha Co"); if (/77 Tcp Test/.test(a.text)) fail("A01 superintendent (no Permits page) sees an A02 job's traffic control on a job page"); }
    /* Permits page = see every permit, setup and the rent check of their own company (the owner, 2026-11-18); changes stay in their own areas */
    for (const key of ["pvA01", "pmA01"]) {
      const lbl = key === "pvA01" ? "A01 login (View on Permits)" : "A01 login (Change on Permits)";
      { const a = await ask("GET", "/dash/permits", key, "Alpha Co"); if (a.status !== 200 || !/CANARY-A01-PERMIT/.test(a.text) || !/CANARY-A02-PERMIT/.test(a.text)) fail(`${lbl} doesn't see every Alpha permit (${a.status})`); if (/CANARY-BETA-PERMIT/.test(a.text)) fail(`${lbl} sees a Beta permit`); }
      { const a = await ask("GET", "/dash/permits", key, "Beta Co"); if (/CANARY-BETA-PERMIT/.test(a.text)) fail(`${lbl} picked Beta and saw Beta's permits`); }
      { const a = await ask("GET", "/dash/permits/search?q=CANARY-A02", key, "Alpha Co"); if (a.status !== 200 || !/CANARY-A02-PERMIT/.test(a.text)) fail(`${lbl} can't find an A02 permit by search (${a.status})`); }
      { const a = await ask("GET", "/dash/permits/summary", key, "Alpha Co"); if (a.status !== 200 || !(JSON.parse(a.text).open >= 2)) fail(`${lbl}: the Permits home doesn't count both Alpha permits (${a.status}): ${a.text.slice(0, 80)}`); }
      { const a = await ask("GET", `/dash/permits/${ids.pA2}/files`, key, "Alpha Co"); if (a.status !== 200) fail(`${lbl} can't open an A02 permit's files list (${a.status})`); }
      { const a = await ask("GET", "/dash/tcp", key, "Alpha Co"); if (a.status !== 200 || !/77 Tcp Test/.test(a.text)) fail(`${lbl} doesn't see the A02 traffic-control setup (${a.status})`);
        const rent = a.status === 200 ? (JSON.parse(a.text).rentals as { contract_no: string }[]) : []; if (!rent.some((r) => r.contract_no === "CANARY-RENT-1")) fail(`${lbl} doesn't see the rent check`); }
      { const a = await ask("GET", `/dash/tcp/${ids.tA2}/files`, key, "Alpha Co"); if (a.status !== 200) fail(`${lbl} can't open an A02 setup's files list (${a.status})`); }
      await mustRefuse(`${lbl} writing a rent check note (the office's)`, "PUT", `/dash/tcp/rentals/${ids.rent}/note`, key, "Alpha Co", { note: "changed" });
      await mustRefuse(`${lbl} changing an A02 permit`, "PUT", `/dash/permits/${ids.pA2}`, key, "Alpha Co", { address: "CANARY-A02-PERMIT 2 Second St", area: "A02", status: "done" });
      await mustRefuse(`${lbl} adding a permit in A02`, "PUT", "/dash/permits/new", key, "Alpha Co", { address: "8 Test Rd", area: "A02" });
      await mustRefuse(`${lbl} adding a file to an A02 permit`, "POST", `/dash/permits/${ids.pA2}/files?name=x.pdf`, key, "Alpha Co", {});
      await mustRefuse(`${lbl} changing an A02 setup`, "PUT", `/dash/tcp/${ids.tA2}`, key, "Alpha Co", { notes: "changed" });
      await mustRefuse(`${lbl} changing an A02 setup's status`, "POST", `/dash/tcp/${ids.tA2}/status`, key, "Alpha Co", { status: "on" });
    }
    await mustRefuse("A01 login (View on Permits) changing an A01 permit", "PUT", `/dash/permits/${ids.pA1}`, "pvA01", "Alpha Co", { address: "CANARY-A01-PERMIT 1 First St", area: "A01" });
    { const a = await ask("POST", "/dash/permits/bulk", "pmA01", "Alpha Co", { ids: [ids.pA2], set: { status: "done" } }); if (a.status === 200 && JSON.parse(a.text).changed) fail("A01 login (Change on Permits) marked an A02 permit done with a bulk change"); }
    { const p = db.prepare("SELECT status, address FROM permits WHERE id = ?").get(ids.pA2) as { status: string; address: string }; if (p.status !== "open" || !/CANARY-A02/.test(p.address)) fail("A refused Permits change still changed the A02 permit"); }
    { const r = db.prepare("SELECT note FROM tcp_rentals WHERE id = ?").get(ids.rent) as { note: string }; if (r.note) fail("A refused rent check note was still saved"); }
    { const a = await ask("GET", "/dash/tcp", "owner", "Alpha Co"); if (!/77 Tcp Test/.test(a.text)) fail(`The office doesn't see the A02 setup (${a.status}): the Traffic Control checks prove nothing`); }
    await mustRefuse("A login with no areas adding a Lineup section for an area", "PUT", `/dash/lineup/day/${today}/section/new`, "luNoArea", "Alpha Co", { area: "A02", supers: [], crews: [] });
    if (db.prepare("SELECT 1 AS x FROM lineup_sections WHERE date = ? AND area = 'A02'").get(today)) fail("A refused Lineup section was still added");
    // Lineup Seen ticks (lineup.ts, the owner 2026-12-01: "specifically myself and brett dupes"): only the Architect and the logins in meta
    // lineup_seen_users tick; each one's own; a line changed after it was ticked comes back unseen
    {
      const crew = { lv: "T9", foreman: "Test Foreman", cell: "", job: "", type: "", wtype: "", address: "1 Seen St", city: "", size: "", leak: "", proj: "", fcc: "", start: "", comp: "", tieIn: "", desc: "", date: "", newLeak: "" };
      const sec = Number(db.prepare("INSERT INTO lineup_sections (date, area, sort, supers, crews, updated_by) VALUES (?, 'A01', 99, '[]', ?, 'test')").run(today, JSON.stringify([crew])).lastInsertRowid);
      const mark = async (key: string) => { const a = await ask("GET", `/dash/lineup/day/${today}`, key, "Alpha Co"); return a.status === 200 ? JSON.parse(a.text) : null; };
      { const a = await ask("PUT", "/dash/lineup/seen", "owner", "Alpha Co", { date: today, key: "T9", on: true }); if (a.status !== 200) fail(`The Architect couldn't tick a Lineup line as seen (${a.status}): the Seen checks prove nothing`); }
      { const d = await mark("owner"); if (!d?.reviewer || !d.seen?.[today]?.T9?.me || d.seen[today].T9.me.changed) fail("The Architect's Seen tick doesn't show on the Daily lineup"); }
      await mustRefuse("Full access (not given Seen ticks) ticking a Lineup line", "PUT", "/dash/lineup/seen", "admin2", "Alpha Co", { date: today, key: "T9", on: true });
      await mustRefuse("A01 superintendent ticking a Lineup line as seen", "PUT", "/dash/lineup/seen", "superA", "Alpha Co", { date: today, key: "T9", on: true });
      { const d = await mark("admin2"); if (!d || d.reviewer || d.seen) fail("Full access not given Seen ticks still gets them (or someone's ticks) on the Daily lineup"); }
      db.prepare("UPDATE lineup_sections SET crews = ? WHERE id = ?").run(JSON.stringify([{ ...crew, address: "2 Changed St" }]), sec);
      { const d = await mark("owner"); if (!d?.seen?.[today]?.T9?.me?.changed) fail("A Lineup line changed after it was ticked still shows as seen"); }
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('lineup_seen_users', ?)").run(JSON.stringify([ids.admin2]));
      { const a = await ask("PUT", "/dash/lineup/seen", "admin2", "Alpha Co", { date: today, key: "T9", on: true }); if (a.status !== 200) fail(`A login given Seen ticks couldn't tick a line (${a.status})`); }
      { const d = await mark("admin2"); if (!d?.seen?.[today]?.T9?.me || d.seen[today].T9.me.changed) fail("A given login's own Seen tick doesn't show"); }
      db.prepare("DELETE FROM meta WHERE key = 'lineup_seen_users'").run(); db.prepare("DELETE FROM lineup_seen").run(); db.prepare("DELETE FROM lineup_sections WHERE id = ?").run(sec);
    }
    for (const p of ["/dash/jsas/jobs?q=CANARY", "/dash/jsas/people?q=Canary"]) { const a = await ask("GET", p, "emp", "Alpha Co"); if (a.status === 200 || /CANARY|Canary/.test(a.text)) fail(`Employee (no JSA access) searched ${p} (${a.status})`); }
    { const a = await ask("GET", "/dash/jsas/people?q=Canary", "superA", "Alpha Co"); if (a.status !== 200 || /Canary Betaworker/.test(a.text) || !/Canary Alphaworker/.test(a.text)) fail(`JSA people picker for an Alpha superintendent: ${a.status} ${a.text.slice(0, 120)} (should show Alpha's people only)`); }
    { const a = await ask("GET", "/dash/jsas/jobs?q=CANARY", "superA", "Alpha Co"); if (a.status !== 200 || /CANARY-BETA-JOB/.test(a.text)) fail(`JSA job picker for an Alpha superintendent shows another company's jobs (${a.status})`); }
    // safety forms (routes/safety.ts): someone else's form isn't opened or listed by a login without the Safety forms page; full access lists it
    { const a = await ask("GET", `/dash/safety/${ids.sform}`, "emp", "Alpha Co"); if (a.status !== 403) fail(`Employee opened someone else's safety form (${a.status})`); }
    { const a = await ask("GET", "/dash/safety/list?all=1", "superA", "Alpha Co"); if (a.status !== 200 || /CANARY-SAFETYFORM/.test(a.text)) fail(`Superintendent's safety form list shows someone else's form (${a.status})`); }
    { const a = await ask("GET", "/dash/safety/list?all=1", "admin2", ""); if (a.status !== 200 || !/CANARY-SAFETYFORM/.test(a.text)) fail(`Full access doesn't see a turned-in safety form on the Safety forms list (${a.status}): the safety form checks prove nothing`); }
    { const a = await ask("POST", "/dash/safety/docs?name=x.pdf", "superA", "Alpha Co"); if (a.status !== 403) fail(`A superintendent added a safety document (${a.status}); only full access does`); }
    // the forms are filled in by hand now (the owner, 2026-11-19): no new form is saved on the dashboard; anyone signed in downloads a blank one
    await mustRefuse("Filling in a new safety form (blank PDFs only now)", "POST", "/dash/safety", "admin2", "", { form: "damage", data: {}, submit: true });
    // Daily Safety Audits (the owner, 2026-11-19: "the safety guys ... edit their own entries"): the one who entered an audit changes it and its
    // files; another safety login doesn't; voiding and deleting stay full access; every change keeps the audit from before (audit_edits)
    { const { db } = await import("../src/db"), auPages = JSON.stringify({ pages: { audits: "edit", overview: "view" }, limit: "none" });
      for (const k of ["auditA", "auditB"]) ids[k] = INS("users", { name: k, username: k, password_hash: "not-a-password", role: "employee", active: 1, mfa_on: 1, access: auPages });
      const body = { audit_date: today, job_no: "01-AUD-00001", location: "Audit test", items: {} };
      const made = await ask("POST", "/dash/audits", "auditA", "", body); let aid = 0; try { aid = Number(JSON.parse(made.text).id); } catch { /* below */ }
      if (!aid) fail(`A safety login couldn't enter an audit (${made.status}): ${made.text.slice(0, 120)}`);
      else {
        { const a = await ask("PUT", `/dash/audits/${aid}`, "auditA", "", { ...body, location: "Changed by its maker" }); if (a.status !== 200) fail(`The one who entered an audit couldn't change it (${a.status}): ${a.text.slice(0, 120)}`); }
        await mustRefuse("Another safety login changing someone else's audit", "PUT", `/dash/audits/${aid}`, "auditB", "", { ...body, location: "Changed by someone else" });
        await mustRefuse("The one who entered an audit voiding it (full access only)", "POST", `/dash/audits/${aid}/status`, "auditA", "", { status: "void" });
        await mustRefuse("The one who entered an audit deleting it (full access only)", "DELETE", `/dash/audits/${aid}`, "auditA", "", undefined);
        const ed = db.prepare("SELECT before FROM audit_edits WHERE audit_id = ?").all(aid) as { before: string }[];
        if (ed.length !== 1 || !/Audit test/.test(ed[0].before)) fail(`An audit change didn't keep the audit from before (${ed.length} copies)`);
      } }
    { const r = await fetch(`${BASE}/dash/safety/blank/damage`, { headers: { Authorization: "Bearer " + tok("emp") }, signal: AbortSignal.timeout(30000) }).catch(() => null);
      const b = r && r.ok ? Buffer.from(await r.arrayBuffer()) : null;
      if (!b || b.subarray(0, 5).toString() !== "%PDF-") fail(`An employee couldn't download a blank safety form (${r?.status})`); }
    { const a = await ask("POST", "/dash/permit-requests/check", "superA", "Alpha Co", { addresses: ["CANARY-A02-PERMIT 2 Second St"] }); if (a.status !== 200 || /Second St|CANARY|"id"/.test(a.text)) fail(`Permit Requests check showed an A02 permit to an A01 super (${a.status}): ${a.text.slice(0, 120)}`); }
    { const a = await ask("POST", "/dash/permit-requests", "superA", "Alpha Co", { area: "A01", addresses: [{ address: "CANARY-A02-PERMIT 2 Second St" }] });
      const p = db.prepare("SELECT req_by_id AS r FROM permits WHERE id = ?").get(ids.pA2) as { r: number | null };
      if (a.status !== 200) fail(`Permit Requests: an A01 super couldn't send an address (${a.status}): ${a.text.slice(0, 120)}`); else if (p.r === ids.superA) fail("Asking for an A02 address made the A02 permit the A01 super's request"); }
    db.prepare("INSERT OR IGNORE INTO day_marks (user_id, date, reason, created_by) VALUES (?, ?, 'Off', 'test')").run(ids.w400, today);
    await mustRefuse("A01 superintendent taking back another company's 0", "DELETE", "/dash/day-marks", "superA", "Alpha Co", { userId: ids.w400, date: today });
    if (!db.prepare("SELECT 1 AS x FROM day_marks WHERE user_id = ? AND date = ?").get(ids.w400, today)) fail("A refused take-back still removed another company's 0");
    await ask("POST", "/favorites", "emp", "", { favoriteUserId: ids.owner });
    { const a = await ask("GET", "/favorites", "emp", ""); if (/"username"|"role"/.test(a.text)) fail("Favorites answer with a login's username or role"); }
    // the sign-in screen gives the same answer for a made-up username and a real one with a wrong password
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run((await import("../src/auth")).hashPassword("the-right-one"), ids.w300);
    const login = async (u: string) => { const r = await fetch(BASE + "/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: u, password: "wrong-one" }) }); return `${r.status} ${await r.text()}`; };
    const real = await login("w300"), fake = await login("nobody-by-this-name");
    if (real !== fake) fail(`The sign-in screen tells a real username from a made-up one: "${real}" vs "${fake}"`);
  }
  // Batch D (the check-up, 2026-11-17): the 30-second check sends only the last 6 weeks of typed time; the slow look-ups use their indexes
  { const { db } = await import("../src/db"), { addDays } = await import("../src/shared");
    const typed = (date: string, h: number) => db.prepare("INSERT INTO time_entries (user_id, job_id, date, start_time, end_time, hours, created_by) VALUES (?, ?, ?, '05:00', '06:00', ?, ?)").run(ids.w200, ids.jA1, date, h, ids.owner);
    typed(addDays(today, -60), 2.71); typed(today, 2.72);
    const win = await ask("GET", "/dash/live?win=1", "owner", "Alpha Co"), all = await ask("GET", "/dash/live", "owner", "Alpha Co");
    const w = JSON.parse(win.text), a = JSON.parse(all.text);
    if (!w.from || !w.live?.some((r: { h: number }) => r.h === 2.72) || w.live.some((r: { h: number }) => r.h === 2.71)) fail(`The 30-second check (win=1) didn't send just the recent typed time: ${win.text.slice(0, 160)}`);
    if (a.from || !a.live?.some((r: { h: number }) => r.h === 2.71)) fail("Without win=1 the live check no longer sends every typed line (older pages need it)");
    const plan = (sql: string) => (db.prepare("EXPLAIN QUERY PLAN " + sql).all() as { detail: string }[]).map((r) => r.detail).join("; ");
    for (const [sql, idx] of [["SELECT 1 FROM time_entries WHERE ticket_id = 5", "idx_time_entries_ticket"], ["SELECT id FROM deleted_entries WHERE entry_id = 5", "idx_deleted_entries_entry"],
      ["SELECT id FROM deleted_entries WHERE deleted_at >= '2026-11-01' AND deleted_at < '2026-11-03'", "idx_deleted_entries_at"], ["SELECT COUNT(*) FROM time_entries WHERE edit_review = 'pending'", "idx_time_entries_review"]])
      if (!plan(sql).includes(idx)) fail(`The database doesn't use ${idx} for: ${sql} (${plan(sql)})`);
  }
  // invoice rates by fiscal year (the check-up, 2026-11-17): saving next year's rates keeps the year before's for invoices dated in it
  { const { db } = await import("../src/db"); db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('invoice_users', ?)").run(JSON.stringify([ids.owner]));
    const a = await ask("PUT", "/dash/invoices/rates", "owner", "", { rates: { fy: 2027, mhStd: 99.5 } });
    const yrs = JSON.parse((db.prepare("SELECT value FROM meta WHERE key = 'invoice_rates_years'").get() as { value: string } | undefined)?.value || "{}");
    if (a.status !== 200 || yrs["2026"]?.mhStd !== 89.25 || JSON.parse(a.text).rates?.mhStd !== 99.5) fail(`Invoice rates: a new fiscal year didn't keep the year before's rates (${a.status}): ${JSON.stringify(yrs).slice(0, 120)}`); }
  // the page's security policy (the check-up, 2026-11-17): scripts only from the site and the page's own inline script by its hash, never
  // 'unsafe-inline'; a 3D model's own address needs its ticket
  { const r = await fetch(BASE + "/"), html = await r.text(), csp = r.headers.get("content-security-policy") || "";
    const scriptSrc = /script-src ([^;]*)/.exec(csp)?.[1] || "", crypto = await import("crypto");
    const want = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${crypto.createHash("sha256").update(m[1]).digest("base64")}'`);
    if (/unsafe-inline/.test(scriptSrc)) fail(`The page's policy still lets any inline script run: ${scriptSrc.slice(0, 120)}`);
    if (!want.length || !want.every((h) => scriptSrc.includes(h))) fail(`The page's own inline script isn't allowed by the policy (it wouldn't run): ${scriptSrc.slice(0, 160)}`);
    const v = await fetch(BASE + `/model-view/${ids.model}/not-a-ticket`); if (v.status < 400 || /CANARY-MODEL/.test(await v.text())) fail(`A 3D model's page opened without a ticket (${v.status})`);
    const other = await fetch(BASE + `/model-view/${ids.model}/${(await import("../src/auth")).signTicket(`model:${ids.model}`, ids.admin2, 5).token}`); if (other.status < 400) fail(`A 3D model's page opened for a login not given RoboBid (${other.status})`); }
  // a record's file played from the server in pieces (docFiles.ts, the owner 2026-11-18: videos on Bids): the link needs the same sign-in, PIN
  // and access as opening the file, works only for that file and login, plays a piece at a time (Range) and stops for a turned-off login
  { const nb = await ask("POST", "/dash/bids", "admin2", "", { name: "Stream test bid" }); const bid = (() => { try { return Number(JSON.parse(nb.text).id); } catch { return 0; } })();
    const body = Buffer.from("CANARY-STREAM 0123456789 a test video's bytes"), up = await fetch(BASE + `/dash/bids/${bid}/files?name=site.mp4`, { method: "POST", headers: { Authorization: "Bearer " + tok("admin2"), "X-Bobcat-Pin": PASS.admin2, "Content-Type": "application/octet-stream" }, body: new Uint8Array(body) });
    const fid = Number(((await up.json().catch(() => ({}))) as { id?: number }).id || 0);
    if (!bid || !fid) fail(`Couldn't put a test file on a bid (${nb.status}/${up.status}): the file link checks prove nothing`);
    else {
      const ln = await ask("GET", `/dash/bids/files/${fid}/link`, "estimator"); const url = (() => { try { return String(JSON.parse(ln.text).url || ""); } catch { return ""; } })();
      if (ln.status !== 200 || !url.startsWith("/file-stream/")) fail(`An estimator couldn't get a Bids file's link (${ln.status})`);
      else {
        const all = await fetch(BASE + url); if (all.status !== 200 || !(await all.text()).includes("CANARY-STREAM")) fail(`A Bids file's link didn't give the file (${all.status})`);
        const part = await fetch(BASE + url, { headers: { Range: "bytes=0-5" } }); const pt = await part.text();
        if (part.status !== 206 || pt !== "CANARY" || part.headers.get("content-range") !== `bytes 0-5/${body.length}`) fail(`A file's link doesn't play in pieces (${part.status} ${part.headers.get("content-range")} "${pt}")`);
        const dl = await fetch(BASE + url + "?dl=1"); if (!/^attachment/.test(dl.headers.get("content-disposition") || "")) fail("A file's link with ?dl=1 doesn't download");
        // a video's copy that plays everywhere (videoCopy.ts): View plays the copy, Download still gives the original
        { const { db } = await import("../src/db"), path = await import("path"), fsm = await import("fs");
          const row = db.prepare("SELECT stored FROM bid_files WHERE id = ?").get(fid) as { stored: string };
          fsm.writeFileSync(path.join(dir, "bid-files", String(bid), `${row.stored}.web.mp4`), "CANARY-WEBCOPY playable");
          db.prepare("UPDATE bid_files SET web_copy = ? WHERE id = ?").run(`${row.stored}.web.mp4`, fid);
          const v = await (await fetch(BASE + url)).text(), o = await (await fetch(BASE + url + "?dl=1")).text();
          if (!v.includes("CANARY-WEBCOPY")) fail("View didn't play a video's playable copy");
          if (!o.includes("CANARY-STREAM")) fail("Download gave a video's copy instead of the original");
          db.prepare("UPDATE bid_files SET web_copy = '../../timeentry.db' WHERE id = ?").run(fid);
          const esc = await fetch(BASE + url); if (esc.status !== 200 || !(await esc.text()).includes("CANARY-STREAM")) fail(`A made-up copy name outside the bid's folder was served (${esc.status})`); }
        const t = url.split("/").pop(); const wrong = await fetch(BASE + `/file-stream/bid-files/${fid + 1000}/${t}`); if (wrong.status !== 401) fail(`A file's link opened a different file (${wrong.status})`);
      }
      const noPin = await ask("GET", `/dash/bids/files/${fid}/link`, "estimator", "", undefined, { "X-Bobcat-Pin": "" }); if (noPin.status !== 423) fail(`A Bids file's link was given without the PIN (${noPin.status})`);
      const noBids = await ask("GET", `/dash/bids/files/${fid}/link`, "permits"); if (noBids.status < 400 || /file-stream/.test(noBids.text)) fail(`A login without Bids got a Bids file's link (${noBids.status})`);
      const bad = await fetch(BASE + `/file-stream/bid-files/${fid}/not-a-ticket`); if (bad.status !== 401 || /CANARY-STREAM/.test(await bad.text())) fail(`A file opened without a good link (${bad.status})`);
      const offT = (await import("../src/auth")).signTicket(`doc:bid-files:${fid}`, ids.off, 5).token, off = await fetch(BASE + `/file-stream/bid-files/${fid}/${offT}`);
      if (off.status !== 401 || /CANARY-STREAM/.test(await off.text())) fail(`A turned-off login's file link still worked (${off.status})`);
    } }
  // the same link on job files (the owner, 2026-11-18): Job files + the job + the file's kind (money files need Money), else no link
  { const put = async (name: string, category: string) => { const r = await fetch(BASE + `/dash/job-files/${ids.jB}?name=${name}&category=${category}`, { method: "POST", headers: { Authorization: "Bearer " + tok("admin2"), "X-Bobcat-Company": "Beta Co", "Content-Type": "application/octet-stream" }, body: new Uint8Array(Buffer.from(`CANARY-JOBSTREAM ${name}`)) }); return Number(((await r.json().catch(() => ({}))) as { id?: number }).id || 0); };
    const vid = await put("walk.mp4", "Photo"), inv = await put("bill.pdf", "Invoice");
    if (!vid || !inv) fail("Couldn't put test files on a job: the job file link checks prove nothing");
    else {
      const ln = await ask("GET", `/dash/job-files/file/${vid}/link`, "betaOnly", "Beta Co"); const url = (() => { try { return String(JSON.parse(ln.text).url || ""); } catch { return ""; } })();
      if (ln.status !== 200 || !url.startsWith("/file-stream/job-files/")) fail(`The Beta office login couldn't get a link to a Beta job's video (${ln.status} ${ln.text.slice(0, 120)})`);
      else { const part = await fetch(BASE + url, { headers: { Range: "bytes=0-6" } }); const pt = await part.text(); if (part.status !== 206 || pt !== "CANARY-") fail(`A job file's link doesn't play in pieces (${part.status} "${pt}")`); }
      for (const [key, co, why] of [["superA", "Alpha Co", "an Alpha superintendent"], ["superA", "Beta Co", "an Alpha superintendent (in Beta)"], ["emp", "Alpha Co", "an employee"]] as const) {
        const a = await ask("GET", `/dash/job-files/file/${vid}/link`, key, co); if (a.status < 400 || /file-stream/.test(a.text)) fail(`${why} got a link to a Beta job's file (${a.status})`);
      }
      const m = await ask("GET", `/dash/job-files/file/${inv}/link`, "betaOnly", "Beta Co"); if (m.status < 400 || /file-stream/.test(m.text)) fail(`A login without Money got a link to a job's invoice (${m.status})`);
      const ok = await ask("GET", `/dash/job-files/file/${inv}/link`, "admin2", "Beta Co"); if (ok.status !== 200) fail(`Full access couldn't get a link to a job's invoice (${ok.status})`);
    } }
  // Projects (Pipeline, 2026-11-17): a superintendent sets up their areas' projects, a foreman enters footage on them inside the time window,
  // change orders and step dollars stay with Money
  { const a = await ask("GET", "/dash/projects", "superA", "Alpha Co"); if (a.status !== 200 || !/91-A01-00001/.test(a.text)) fail(`An A01 superintendent can't see the A01 project (${a.status}): the Projects checks prove nothing`); }
  { const a = await ask("PUT", `/dash/projects/${ids.jA1}/day`, "foremanA", "Alpha Co", { date: today, lines: [{ stepId: ids.pjStepA1, feet: 55 }], note: "test" });
    if (a.status !== 200) fail(`A foreman couldn't enter footage on their own area's project (${a.status}): ${a.text.slice(0, 120)}`); }
  await mustRefuse("A01 foreman entering footage on an A02 project", "PUT", `/dash/projects/${ids.jA2}/day`, "foremanA", "Alpha Co", { date: today, lines: [{ stepId: ids.pjStepA2, feet: 5 }] });
  await mustRefuse("Foreman entering footage for a week long closed", "PUT", `/dash/projects/${ids.jA1}/day`, "foremanA", "Alpha Co", { date: new Date(Date.parse(today + "T12:00:00Z") - 40 * 864e5).toISOString().slice(0, 10), lines: [{ stepId: ids.pjStepA1, feet: 5 }] });
  await mustRefuse("Foreman (Projects view) changing a project's setup", "PUT", `/dash/projects/${ids.jA1}`, "foremanA", "Alpha Co", { steps: [] });
  await mustRefuse("A01 superintendent setting up an A02 job as a project", "PUT", `/dash/projects/${ids.jA2}`, "superA", "Alpha Co", { steps: [] });
  await mustRefuse("Superintendent (no Money) adding a change order", "POST", `/dash/projects/${ids.jA1}/cos`, "superA", "Alpha Co", { amount: 5 });
  await mustRefuse("Employee opening Projects", "GET", "/dash/projects", "emp", "Alpha Co", undefined);
  await mustRefuse("Beta-only login opening an Alpha project", "GET", `/dash/projects/${ids.jA1}`, "betaOnly", "Alpha Co", undefined);
  { const g = await ask("GET", `/dash/projects/${ids.jA1}`, "superA", "Alpha Co"); let p: any = null; try { p = JSON.parse(g.text).project; } catch { /* below */ }
    if (!p) fail(`An A01 superintendent couldn't open the A01 project (${g.status})`);
    else {
      const a = await ask("PUT", `/dash/projects/${ids.jA1}`, "superA", "Alpha Co", { start: p.start, finish: p.finish, lengthFt: p.lengthFt, steps: p.steps.map((s: any) => ({ id: s.id, name: s.name, plannedFt: s.plannedFt, amount: 1 })), milestones: [{ name: "Tie-in", target: today }] });
      if (a.status !== 200) fail(`An A01 superintendent couldn't save the A01 project's setup (${a.status}): ${a.text.slice(0, 120)}`);
      const b = await ask("GET", `/dash/projects/${ids.jA1}`, "admin2", "Alpha Co"); if (!/246813\.57/.test(b.text)) fail("A superintendent's project save (no Money) changed or lost the step dollars");
      if (!/Tie-in/.test(b.text)) fail("A superintendent's project save didn't keep its milestone");
    } }
  // Payroll Approval: Pipeline by customer (payTab.ts, approval.ts; the owner 2026-11-18): a Pipeline worker's hours go under the job's customer
  // (PL-PQA, named from Customers); a super held to job code PQA sees and approves only that customer; a login held to all of Pipeline sees every
  // customer; an Alpha super sees none; the payroll export takes an approved customer-week only; a week already approved on the old buttons keeps them
  { const { db } = await import("../src/db"), ap = await import("../src/routes/approval"), { payTabber } = await import("../src/payTab"), { mondayOf, addDays } = await import("../src/shared");
    db.prepare("INSERT INTO subsidiaries (name) SELECT 'Pipeline' WHERE NOT EXISTS (SELECT 1 FROM subsidiaries WHERE name = 'Pipeline')").run();
    const pl = (db.prepare("SELECT id FROM subsidiaries WHERE name = 'Pipeline'").get() as { id: number }).id;
    db.prepare("INSERT OR REPLACE INTO customers (code, name) VALUES ('PQA', 'Testco Pipeline Customer')").run();
    const jQA = INS("jobs", { job_number: "01-PQA-00001", description: "Pipeline customer A job", subsidiary_id: pl, active: 1, status: "open" });
    const jQB = INS("jobs", { job_number: "01-PQB-00001", description: "Pipeline customer B job", subsidiary_id: pl, active: 1, status: "open" });
    const pUser = (key: string, o: Record<string, unknown>) => { ids[key] = INS("users", { name: key, username: key, password_hash: "not-a-password", role: "employee", active: 1, mfa_on: 1, subsidiary_id: pl, ...o }); return ids[key]; };
    const qa = pUser("plWorkA", { name: "Pipeworker Alpha", external_id: "E810", mfa_on: 0 }), qb = pUser("plWorkB", { name: "Pipeworker Bravo", external_id: "E820", mfa_on: 0 });
    for (const [u, j, h] of [[qa, jQA, 3.17], [qb, jQB, 3.29]]) INS("time_entries", { user_id: u, job_id: j, date: today, start_time: "07:00", end_time: "10:00", hours: h, notes: "pipeline test", source: "dashboard" });
    // someone who worked for customer PQC last week and has no time in yet this week: PQC still gets its button, with them missing
    const jQC = INS("jobs", { job_number: "01-PQC-00001", description: "Pipeline customer C job", subsidiary_id: pl, active: 1, status: "open" }), qc = pUser("plWorkC", { name: "Pipeworker Charlie", external_id: "E830", mfa_on: 0 });
    INS("time_entries", { user_id: qc, job_id: jQC, date: addDays(today, -7), start_time: "07:00", end_time: "15:00", hours: 8, notes: "pipeline test", source: "dashboard" });
    pUser("plSuper", { name: "Test Pipeline Super" });
    db.prepare("INSERT INTO user_positions (pos_id, user_id) VALUES ((SELECT id FROM access_positions WHERE name = 'Superintendent'), ?)").run(ids.plSuper);
    db.prepare("INSERT INTO scopes (user_id, subsidiary_id, codes) VALUES (?, ?, ?)").run(ids.plSuper, pl, JSON.stringify(["PQA"]));
    pUser("plAll", { name: "Test Pipeline Office", access: JSON.stringify({ pages: { approval: "edit", overview: "view" }, limit: "company" }) });
    db.prepare("INSERT INTO scopes (user_id, subsidiary_id, codes) VALUES (?, ?, ?)").run(ids.plAll, pl, JSON.stringify([]));
    const week = mondayOf(today), list = async (key: string, co: string) => { const a = await ask("GET", `/dash/approval?week=${week}`, key, co); try { return (JSON.parse(a.text).areas as { area: string; label: string; approved: string }[]); } catch { fail(`Payroll Approval for ${key} answered ${a.status}: ${a.text.slice(0, 120)}`); return []; } };
    const has = (l: { area: string }[], a: string) => l.some((x) => x.area === a);
    { const l = await list("owner", "");
      if (!has(l, "PL-PQA") || !has(l, "PL-PQB")) fail(`Full access doesn't see Pipeline's customer buttons: ${l.map((x) => x.area).join(", ")} (the Pipeline checks prove nothing)`);
      if (has(l, "PIPELINE") || has(l, "PQA")) fail("Pipeline's hours still show under PIPELINE or the bare job code");
      if (l.find((x) => x.area === "PL-PQA")?.label !== "Testco Pipeline Customer") fail("A Pipeline customer button isn't named from the Customers page");
      if (l.find((x) => x.area === "PL-PQB")?.label !== "PQB") fail("A Pipeline customer with no name on Customers doesn't show its job code"); }
    if (!has(await list("owner", ""), "PL-PQC")) fail("A Pipeline customer whose people have no time in yet this week has no button (they'd be missing with nowhere to see it)");
    { const l = await list("owner", "Pipeline"); if (!has(l, "PL-PQA") || l.some((x) => !x.area.startsWith("PL-"))) fail(`Inside Pipeline, Payroll Approval shows other companies' areas: ${l.map((x) => x.area).join(", ")}`); }
    { const l = await list("owner", "Alpha Co"); if (l.some((x) => x.area.startsWith("PL-"))) fail("Inside another company, Payroll Approval shows Pipeline's customers"); }
    { const l = await list("plSuper", "Pipeline"); if (!has(l, "PL-PQA") || has(l, "PL-PQB")) fail(`A Pipeline super held to PQA sees ${l.map((x) => x.area).join(", ") || "nothing"} (should be PL-PQA only)`); }
    await mustRefuse("Pipeline super (PQA) opening customer PQB's week", "GET", `/dash/approval?week=${week}&area=PL-PQB`, "plSuper", "Pipeline", undefined);
    await mustRefuse("Pipeline super (PQA) approving customer PQB's week", "POST", "/dash/approval/approve", "plSuper", "Pipeline", { area: "PL-PQB", week, approve: false });
    { const l = await list("plAll", "Pipeline"); if (!has(l, "PL-PQA") || !has(l, "PL-PQB")) fail(`A login held to all of Pipeline doesn't see every customer: ${l.map((x) => x.area).join(", ")}`); }
    { const l = await list("superA", "Alpha Co"); if (l.some((x) => x.area.startsWith("PL-"))) fail("An Alpha superintendent sees Pipeline's customer buttons"); }
    await mustRefuse("Alpha superintendent opening a Pipeline customer's week", "GET", `/dash/approval?week=${week}&area=PL-PQA`, "superA", "", undefined);
    { const a = await ask("GET", `/dash/approval?week=${week}&area=PL-PQA`, "superA", "Alpha Co"); if (a.status === 200 && (/"area":"PL-PQA"/.test(a.text) || /Pipeworker/.test(a.text))) fail("An Alpha superintendent opened a Pipeline customer's week from inside Alpha"); }
    // the payroll export: customer PQA approved (as the Approve button would, after Friday), PQB not
    const fpNow = (area: string) => ap.areaWeek(area, week, ap.weekData(week)).fp;
    db.prepare("INSERT INTO payroll_approvals (area, week, approved_by, approved_by_id, approved_at, fingerprint) VALUES ('PL-PQA', ?, 'test', ?, datetime('now'), ?)").run(week, ids.owner, fpNow("PL-PQA"));
    { const a = await ask("GET", `/dash/payroll/approvals?from=${week}&to=${addDays(week, 6)}`, "owner", ""); let rows: { area: string; status: string }[] = []; try { rows = JSON.parse(a.text).rows; } catch { /* below */ }
      if (rows.find((r) => r.area === "PL-PQA")?.status !== "approved" || rows.find((r) => r.area === "PL-PQB")?.status !== "no") fail(`Payroll's approvals don't match the customer buttons (${a.status}): ${a.text.slice(0, 200)}`); }
    { const a = await ask("GET", `/dash/payroll/export-time?from=${week}&to=${addDays(week, 6)}`, "owner", "");
      if (!/,E810,01-PQA-00001,/.test(a.text)) fail(`The payroll export left out an approved Pipeline customer-week (${a.status}): ${a.text.slice(0, 200)}`);
      if (/E820/.test(a.text)) fail("The payroll export took a Pipeline customer-week that isn't approved"); }
    db.prepare("DELETE FROM payroll_approvals WHERE area = 'PL-PQA'").run();
    // a week already approved on the old buttons when the change came in keeps them (plTabsOnce): nothing approved is lost
    const oldFp = ap.areaWeek("PQA", week, ap.weekData(week, payTabber({ old: true }))).fp;
    db.prepare("INSERT INTO payroll_approvals (area, week, approved_by, approved_by_id, approved_at, fingerprint) VALUES ('PQA', ?, 'test', ?, datetime('now'), ?)").run(week, ids.owner, oldFp);
    db.prepare("DELETE FROM meta WHERE key = 'pl_customer_tabs'").run(); ap.plTabsOnce();
    { const l = await list("owner", "");
      if (l.find((x) => x.area === "PQA")?.approved !== "yes" || has(l, "PL-PQA")) fail(`A week approved before Pipeline went by customer lost its approval: ${l.map((x) => `${x.area} ${x.approved}`).join(", ")}`); }
    db.prepare("DELETE FROM payroll_approvals WHERE area = 'PQA'").run(); db.prepare("UPDATE meta SET value = '[]' WHERE key = 'pl_customer_keep_weeks'").run();
  }
  // Bid jobs on Project Management (routes/bidProjects.ts, src/bidBooks.ts; the owner 2026-11-18: "this is David Latimer's sheet ... he is the only
  // person who should see them"): a bid list is seen only by the Architect and the people on it, whatever their job codes (full access too is left
  // out); the workbook load takes rows awarded to Bobcat with a number in Bid Price; target cost = bid price less the target profit; cost used =
  // Job Costing's cost / target cost; the footage project on a bid job follows the list; a new project only on a bid job
  { const { db } = await import("../src/db"), XLSX = await import("xlsx");
    const alphaId = (db.prepare("SELECT id FROM subsidiaries WHERE name = 'Alpha Co'").get() as { id: number }).id;
    const jB = INS("jobs", { job_number: "01-BQZ-04029", description: "Test bid job", subsidiary_id: alphaId, active: 1, status: "open" });
    const jN = INS("jobs", { job_number: "01-BQY-00001", description: "Test job that isn't a bid", subsidiary_id: alphaId, active: 1, status: "open" });
    db.prepare("INSERT OR REPLACE INTO job_costs (project_number, description, revenue, costs, profit, company) VALUES ('01-BQZ-04029', 'Test bid job', 250000, 194280.85, 55719.15, 'Alpha Co')").run();
    for (const key of ["bidPerson", "bidOther"]) {
      ids[key] = INS("users", { name: key, username: key, password_hash: "not-a-password", role: "employee", active: 1, mfa_on: 1, subsidiary_id: alphaId, access: JSON.stringify({ pages: { projects: "edit", money: "view", overview: "view" }, limit: "company" }) });
      db.prepare("INSERT INTO scopes (user_id, subsidiary_id, codes) VALUES (?, ?, ?)").run(ids[key], alphaId, JSON.stringify(["A01"]));
      const r = await ask("POST", "/dash/pin/set", key, "", { area: "projects", pin: "4321" }); try { PASS[key] = String(JSON.parse(r.text).pass || ""); } catch { /* below */ }
      if (!PASS[key]) fail(`A login with Project Management couldn't choose a PIN (${r.status}): ${r.text.slice(0, 120)}`);
    }
    { db.prepare("DELETE FROM user_pins WHERE user_id = ?").run(ids.owner); const r = await ask("POST", "/dash/pin/set", "owner", "", { area: "projects", pin: "4321" }); try { PASS.owner = String(JSON.parse(r.text).pass || ""); } catch { fail("The Architect couldn't choose a PIN again"); } } // (a fresh pass: the PIN checks above reset it)
    await mustRefuse("Full access (not the Architect) making a bid list", "POST", "/dash/bid-projects/books", "admin2", "", { name: "Not allowed" });
    const mk = await ask("POST", "/dash/bid-projects/books", "owner", "", { name: "Test Bid List" }); let book = 0; try { book = JSON.parse(mk.text).id; } catch { /* below */ }
    if (!book) fail(`The Architect couldn't make a bid list (${mk.status}): ${mk.text.slice(0, 120)}`);
    { const a = await ask("PUT", `/dash/bid-projects/books/${book}`, "owner", "", { people: [ids.bidPerson] }); if (a.status !== 200) fail(`The Architect couldn't put a person on a bid list (${a.status}): ${a.text.slice(0, 120)}`); }
    // the person's workbook: a bid row awarded to Bobcat (taken), a T&M row and another company's win (left out)
    const ws = XLSX.utils.aoa_to_sheet([["Due Date", "Project Name", "Location", "Bid Price", "Awarded to", "Awarded $", "Job Number", "Sup/Forman"],
      [new Date("2026-05-01"), "Test bid line", "Testville", 777123.4, "Bobcat ", 777123.4, "BQZ4029", "Test Super"], [new Date("2026-05-02"), "Test T&M job", "Testville", "T&M", "Bobcat", 5000, "BQZ4030", ""],
      [new Date("2026-05-03"), "Someone else's", "Testville", 9000, "Capco", 9000, "BQZ4031", ""]]);
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "Atmos"); const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
    const load = async (key: string, dry: boolean) => { const r = await fetch(`${BASE}/dash/bid-projects/books/${book}/import${dry ? "?dry=1" : ""}`, { method: "POST", headers: { Authorization: "Bearer " + tok(key), "Content-Type": "application/octet-stream", ...(PASS[key] ? { "X-Bobcat-Pin": PASS[key] } : {}) }, body: new Uint8Array(buf) }); return { status: r.status, text: await r.text() }; };
    { const a = await load("bidOther", true); if (a.status < 400 || a.status >= 500) fail(`Someone not on a bid list loaded its workbook (${a.status})`); }
    { const a = await load("owner", true); let j: { add?: unknown[] } = {}; try { j = JSON.parse(a.text); } catch { /* below */ }
      if (j.add?.length !== 1) fail(`The bid workbook preview should take only the priced row awarded to Bobcat (${a.status}): ${a.text.slice(0, 200)}`); }
    { const a = await load("bidPerson", false); if (a.status !== 200) fail(`Someone on the list (Change, Money) couldn't load its workbook (${a.status}): ${a.text.slice(0, 120)}`); }
    const mine = async (key: string) => { const a = await ask("GET", "/dash/bid-projects", key, ""); try { return (JSON.parse(a.text).projects ?? []) as { id: number; jobNumber: string; bidPrice?: number; targetCost?: number; used?: number }[]; } catch { fail(`Bid jobs for ${key} answered ${a.status}: ${a.text.slice(0, 120)}`); return []; } };
    const own = (await mine("bidPerson")).find((p) => p.jobNumber === "01-BQZ-04029");
    if (!own || own.bidPrice !== 777123.4) fail(`The person on the bid list doesn't see its bid job with its bid price: ${JSON.stringify(own)}`);
    if ((await mine("owner")).every((p) => p.jobNumber !== "01-BQZ-04029")) fail("The Architect doesn't see every bid list");
    for (const key of ["bidOther", "admin2"]) { const a = await ask("GET", "/dash/bid-projects", key, ""); if (/BQZ|777,?123/.test(a.text)) fail(`${key} (not on the bid list) sees its bid job`); }
    // the target profit and cost used: 50% of 777,123.40 = target cost 388,561.70; cost 194,280.85 = half of it used
    if (own) {
      // one target profit % for the whole list (the owner, 2026-11-18: "apply to the whole page")
      await mustRefuse("Someone not on the bid list setting its target profit", "PUT", `/dash/bid-projects/books/${book}/target`, "bidOther", "", { pct: 40 });
      const a = await ask("PUT", `/dash/bid-projects/books/${book}/target`, "bidPerson", "", { pct: 50 }); if (a.status !== 200) fail(`Someone on the list couldn't set its target profit (${a.status}): ${a.text.slice(0, 120)}`);
      const p = (await mine("bidPerson")).find((x) => x.id === own.id) as { targetCost?: number; used?: number; revenue?: number } | undefined;
      if (p?.targetCost !== 388561.7 || Math.abs((p?.used ?? 0) - 0.5) > 1e-9 || p?.revenue !== 250000) fail(`Target cost / cost used / revenue worked out wrong: ${JSON.stringify(p)}`);
    }
    // Logins' "Given just to them" (routes/gifts.ts, the owner 2026-11-18): only the Architect gives or takes; ticking a bid list gives it, unticking takes it
    await mustRefuse("Full access (not the Architect) giving a bid list", "PUT", `/dash/gifts/${ids.bidOther}`, "admin2", "", { on: { [`bid:${book}`]: true } });
    await mustRefuse("Full access (not the Architect) seeing what's given person by person", "GET", `/dash/gifts/${ids.bidOther}`, "admin2", "", undefined);
    { const a = await ask("PUT", `/dash/gifts/${ids.bidOther}`, "owner", "", { on: { [`bid:${book}`]: true } }); if (a.status !== 200) fail(`The Architect couldn't give a bid list on Logins (${a.status}): ${a.text.slice(0, 120)}`); }
    if (!(await mine("bidOther")).some((p) => p.jobNumber === "01-BQZ-04029")) fail("A bid list given on Logins doesn't show for them");
    await ask("PUT", `/dash/gifts/${ids.bidOther}`, "owner", "", { on: { [`bid:${book}`]: false } });
    if ((await mine("bidOther")).some((p) => p.jobNumber === "01-BQZ-04029")) fail("A bid list taken away on Logins still shows for them");
    { const a = await ask("PUT", `/dash/gifts/${ids.admin2}`, "owner", "", { newBidList: true }); let it: { key: string; label: string; on: boolean }[] = []; try { it = JSON.parse(a.text).items; } catch { /* below */ }
      if (!it.some((i) => i.key.startsWith("bid:") && i.on && i.label === "Test Admin")) fail(`"Make a bid list for them" didn't make a list with them on it (${a.status}): ${a.text.slice(0, 160)}`); }
    // Upload time files (gifts.ts "timeup", the owner 2026-11-19: Hannah Perkins couldn't load the FileMaker time files): ticked on Logins, a login
    // held to one company checks and loads time files on Import; loading jobs or team members still needs full reach
    { INS("jobs", { job_number: "01-TUP-00001", description: "Time upload test job", subsidiary_id: (db.prepare("SELECT id FROM subsidiaries WHERE name = 'Beta Co'").get() as { id: number }).id, active: 1, status: "open" });
      const csv = "TDate,_fkEmpListID,EmpName,_fkJobsID,TStart,TEnd,TTotalHours\n2026-11-16,E400,Canary Betaworker,01-TUP-00001,07:00,15:00,8\n";
      const up = (kind: string) => fetch(`${BASE}/dash/import/${kind}?dry=1`, { method: "POST", headers: { Authorization: "Bearer " + tok("betaOnly"), "Content-Type": "application/octet-stream", "X-Bobcat-Company": "Beta%20Co" }, body: csv, signal: AbortSignal.timeout(30000) }).then((r) => r.status).catch(() => 0);
      if ((await up("time")) !== 403) fail("A login held to one company (not ticked) could check a time file on Import");
      await mustRefuse("Full access (not the Architect) giving Upload time files", "PUT", `/dash/gifts/${ids.betaOnly}`, "admin2", "", { on: { timeup: true } });
      { const a = await ask("PUT", `/dash/gifts/${ids.betaOnly}`, "owner", "", { on: { timeup: true } }); if (a.status !== 200) fail(`The Architect couldn't tick Upload time files (${a.status}): ${a.text.slice(0, 120)}`); }
      { const s = await up("time"); if (s !== 200) fail(`Ticked Upload time files, a login still couldn't check a time file (${s})`); }
      if ((await up("jobs")) !== 403) fail("Upload time files let a login held to one company load a jobs file");
      { const a = await ask("GET", "/dash/me", "betaOnly", "Beta Co"); if (!/"timeUpload":true/.test(a.text)) fail("The page isn't told a login has Upload time files (so Import wouldn't show)"); }
      // the Import log (owner 2026-11-19): a failed check is logged; a login given only Upload time files sees only the time files' lines
      { const bad = await fetch(`${BASE}/dash/import/time?dry=1`, { method: "POST", headers: { Authorization: "Bearer " + tok("betaOnly"), "Content-Type": "application/octet-stream", "X-File-Name": "CANARY-ILOG.csv" }, body: "nothing,useful\n1,2\n", signal: AbortSignal.timeout(30000) }).then((r) => r.status).catch(() => 0);
        if (bad < 400 || bad >= 500) fail(`A time file without its columns wasn't refused (${bad})`);
        const lg = await ask("GET", "/dash/import/log", "betaOnly", "Beta Co"); let L: { kinds: string[]; rows: { ok: number; file: string; kind: string }[] } = { kinds: [], rows: [] }; try { L = JSON.parse(lg.text); } catch { /* below */ }
        if (lg.status !== 200 || !L.rows.some((r) => !r.ok && r.file === "CANARY-ILOG.csv")) fail(`The failed time file check isn't on the Import log (${lg.status}): ${lg.text.slice(0, 160)}`);
        if (L.kinds.join() !== "time" || L.rows.some((r) => r.kind !== "time")) fail("A login given only Upload time files sees jobs or team member loads on the Import log");
        const full = await ask("GET", "/dash/import/log", "owner", ""); if (!/"kinds":\["time","jobs","team"\]/.test(full.text)) fail("Full access doesn't see every kind on the Import log"); }
      await ask("PUT", `/dash/gifts/${ids.betaOnly}`, "owner", "", { on: { timeup: false } });
      await mustRefuse("Upload time files taken away, reading the Import log", "GET", "/dash/import/log", "betaOnly", "Beta Co", undefined);
      if ((await up("time")) !== 403) fail("Upload time files taken away on Logins, the login could still check a time file"); }
    // won bids are company by company (the owner, 2026-11-18: "The poly bids should not carry over to the pipeline page"): a Beta job's won bid
    // shows inside Beta Co, not inside Alpha Co
    { const betaId = (db.prepare("SELECT id FROM subsidiaries WHERE name = 'Beta Co'").get() as { id: number }).id;
      const jW = INS("jobs", { job_number: "01-BQW-00001", description: "Beta won bid job", subsidiary_id: betaId, active: 1, status: "open" });
      INS("bids", { name: "Test Beta won bid", status: "won", amount: 4321, job_id: jW, job_number: "01-BQW-00001" });
      const won = async (co: string) => { const a = await ask("GET", "/dash/bid-projects", "owner", co); try { return (JSON.parse(a.text).won ?? []) as { name: string }[]; } catch { return []; } };
      if ((await won("Alpha Co")).some((b) => b.name === "Test Beta won bid")) fail("Another company's won bid shows on Project Management");
      if (!(await won("Beta Co")).some((b) => b.name === "Test Beta won bid")) fail("A company's own won bid doesn't show on its Project Management"); }
    // the footage project on a bid job follows the list; a new project only on a bid job
    { const a = await ask("PUT", `/dash/projects/${jB}`, "owner", "Alpha Co", { start: "2026-05-01", finish: "2026-12-01", steps: [{ name: "Weld", plannedFt: 1000 }] }); if (a.status !== 200) fail(`The Architect couldn't set up footage on a bid job (${a.status}): ${a.text.slice(0, 120)}`); }
    await mustRefuse("A project on a job that isn't a bid", "PUT", `/dash/projects/${jN}`, "owner", "Alpha Co", { start: "2026-05-01" });
    { const a = await ask("GET", `/dash/projects/${jB}`, "bidPerson", "Alpha Co"); if (a.status !== 200) fail(`Someone on the bid list (job codes A01 only) can't open the bid job's project (${a.status})`); }
    await mustRefuse("Someone not on the bid list opening the bid job's project", "GET", `/dash/projects/${jB}`, "bidOther", "Alpha Co", undefined);
    await mustRefuse("Full access (not the Architect, not on the list) opening the bid job's project", "GET", `/dash/projects/${jB}`, "admin2", "Alpha Co", undefined);
    for (const key of ["bidOther", "admin2"]) { const a = await ask("GET", "/dash/projects", key, "Alpha Co"); if (a.text.includes("01-BQZ-04029")) fail(`${key} sees the bid job's project on the Projects list`); }
    /* ---- the security check, 2026-11-19 (Batch A) ---- */
    const betaId = (db.prepare("SELECT id FROM subsidiaries WHERE name = 'Beta Co'").get() as { id: number }).id;
    // a bid list's person loading a workbook takes only their own company's jobs (bidBooks.ts keyAllowed); the Architect takes any
    { INS("jobs", { job_number: "01-BQV-00007", description: "Beta job someone tries to load", subsidiary_id: betaId, active: 1, status: "open" });
      db.prepare("INSERT OR REPLACE INTO job_costs (project_number, description, revenue, costs, profit, company) VALUES ('01-BQV-00007', 'Beta job', 999001, 500, 998501, 'Beta Co')").run();
      db.prepare("INSERT OR REPLACE INTO job_costs (project_number, description, revenue, costs, profit, company) VALUES ('03-BQU-00008', 'Beta job not on the dashboard', 999002, 500, 998502, 'Beta Co')").run();
      const ws2 = XLSX.utils.aoa_to_sheet([["Due Date", "Project Name", "Location", "Bid Price", "Awarded to", "Awarded $", "Job Number", "Sup/Forman"],
        [new Date("2026-05-01"), "Test bid line", "Testville", 777123.4, "Bobcat ", 777123.4, "BQZ4029", "Test Super"], [new Date("2026-05-04"), "Another company's job", "Testville", 5000, "Bobcat", 5000, "BQV7", ""],
        [new Date("2026-05-05"), "Another company's costs", "Testville", 6000, "Bobcat", 6000, "BQU8", ""]]);
      const wb2 = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb2, ws2, "Atmos"); const buf2 = XLSX.write(wb2, { type: "buffer", bookType: "xlsx" }) as Buffer;
      const load2 = (key: string, dry: boolean) => fetch(`${BASE}/dash/bid-projects/books/${book}/import${dry ? "?dry=1" : ""}`, { method: "POST", headers: { Authorization: "Bearer " + tok(key), "Content-Type": "application/octet-stream", ...(PASS[key] ? { "X-Bobcat-Pin": PASS[key] } : {}) }, body: buf2, signal: AbortSignal.timeout(30000) }).then(async (r) => ({ status: r.status, text: await r.text() }));
      { const a = await load2("bidPerson", false); let j: { notYours?: { job: string }[] } = {}; try { j = JSON.parse(a.text); } catch { /* below */ }
        if (a.status !== 200 || !j.notYours?.some((x) => x.job === "01-BQV-00007") || !j.notYours?.some((x) => x.job === "BQU8")) fail(`A bid list's person loading another company's jobs: not left out (${a.status}): ${a.text.slice(0, 200)}`); }
      if (db.prepare("SELECT 1 AS x FROM bid_projects WHERE book_id = ? AND job_key IN ('BQV-7', 'BQU-8') AND removed_at IS NULL").get(book)) fail("A bid list's person put another company's job on their list");
      { const a = await ask("GET", "/dash/bid-projects", "bidPerson", ""); if (/BQV|BQU|99900[12]/.test(a.text)) fail("A bid list's person sees another company's job (or its costs) after loading it"); }
      if ((await mine("bidPerson")).every((p) => p.jobNumber !== "01-BQZ-04029")) fail("The bid list's own job came off when another company's rows were left out");
      { const a = await load2("owner", true); let j: { add?: { job: string }[] } = {}; try { j = JSON.parse(a.text); } catch { /* below */ }
        if (!j.add?.some((x) => x.job === "01-BQV-00007")) fail(`The Architect's workbook load can't take another company's job (${a.status}): ${a.text.slice(0, 200)}`); } }
    // Ask the dashboard's job costing: only with the Job Costing PIN typed (agent/ask.ts)
    { const acc = (db.prepare("SELECT access FROM users WHERE id = ?").get(ids.estimator) as { access: string }).access, o = JSON.parse(acc);
      db.prepare("UPDATE users SET access = ? WHERE id = ?").run(JSON.stringify({ ...o, pages: { ...o.pages, ask: "view" } }), ids.estimator);
      const look = async (extra: Record<string, string>) => { const a = await ask("GET", "/dash/ask", "estimator", "", undefined, extra); try { return { s: a.status, l: (JSON.parse(a.text).lookups ?? []) as string[] }; } catch { return { s: a.status, l: [] as string[] }; } };
      const no = await look({ "X-Bobcat-Pin": "" }), yes = await look({});
      if (no.s !== 200 || no.l.includes("job_costing")) fail(`Ask the dashboard offers job costing without the Job Costing PIN (${no.s}: ${no.l.join(",")})`);
      if (yes.s !== 200 || !yes.l.includes("job_costing")) fail(`Ask the dashboard doesn't offer job costing with the PIN typed (${yes.s}: ${yes.l.join(",")}): the check above proves nothing`);
      db.prepare("UPDATE users SET access = ? WHERE id = ?").run(acc, ids.estimator); }
    // safety forms (routes/safety.ts): a form never turned in is its maker's (and full access's) only; a turned-in form's PDF goes only into a
    // job its maker may see; a library link stops after a forced sign-out
    { ids.sfTeam = INS("users", { name: "Safety Teamer", username: "sfTeam", password_hash: "not-a-password", role: "employee", active: 1, mfa_on: 1, subsidiary_id: alphaId, access: JSON.stringify({ pages: { safetyforms: "edit", jsas: "edit", overview: "view" }, limit: "none" }) });
      const today = new Date().toISOString().slice(0, 10);
      const draft = INS("safety_forms", { form: "damage", form_date: today, job: "", data: JSON.stringify({ dmg_date: today, how: "CANARY-DRAFT not turned in" }), status: "draft", created_by: "Test Employee", created_by_id: ids.emp });
      { const a = await ask("GET", `/dash/safety/${draft}`, "sfTeam", ""); if (a.status !== 403 || /CANARY-DRAFT/.test(a.text)) fail(`The Safety forms team opened someone's draft that was never turned in (${a.status})`); }
      await mustRefuse("The Safety forms team changing someone's draft", "PUT", `/dash/safety/${draft}`, "sfTeam", "", { data: { dmg_date: today, how: "changed" } });
      await mustRefuse("The Safety forms team voiding someone's draft", "POST", `/dash/safety/${draft}/status`, "sfTeam", "", { status: "void" });
      { const a = await ask("GET", "/dash/safety/list?all=1", "sfTeam", ""); if (/CANARY-DRAFT/.test(a.text)) fail("The Safety forms list shows someone's draft"); }
      { const a = await ask("GET", `/dash/safety/${draft}`, "emp", ""); if (a.status !== 200) fail(`A form's maker can't open their own draft (${a.status})`); }
      { const a = await ask("GET", `/dash/safety/${draft}`, "admin2", ""); if (a.status !== 200) fail(`Full access can't open a draft (${a.status})`); }
      { const a = await ask("GET", `/dash/safety/${ids.sform}`, "sfTeam", ""); if (a.status !== 200) fail(`The Safety forms team can't open a turned-in form (${a.status})`); }
      const jBeta = INS("jobs", { job_number: "02-SFB-00001", description: "Beta job for a safety form", subsidiary_id: betaId, active: 1, status: "open" });
      const jOwn = INS("jobs", { job_number: "01-A01-77001", description: "Alpha A01 job for a safety form", subsidiary_id: alphaId, active: 1, status: "open" });
      // (new forms can't be made since 2026-11-19, the Safety button gives blank PDFs; a draft saved before can still be turned in)
      const turnIn = async (job: string) => { const id = INS("safety_forms", { form: "damage", form_date: today, job: "", data: JSON.stringify({ dmg_date: today }), status: "draft", created_by: "Test Super", created_by_id: ids.superA });
        const a = await ask("PUT", `/dash/safety/${id}`, "superA", "Alpha Co", { submit: true, data: { dmg_date: today, job, how: "test" } }); if (a.status !== 200) { fail(`A superintendent couldn't turn in a saved safety form (${a.status}): ${a.text.slice(0, 120)}`); return 0; } return id; };
      const filedIn = (form: number) => (db.prepare("SELECT job_id AS j FROM job_files WHERE safety_form_id = ? AND removed_at IS NULL").get(form) as { j: number } | undefined)?.j ?? null;
      const f1 = await turnIn("02-SFB-00001"); if (f1 && filedIn(f1) === jBeta) fail("A safety form put its PDF into another company's job's Files");
      const f2 = await turnIn("01-A01-77001"); if (f2 && filedIn(f2) !== jOwn) fail("A turned-in safety form's PDF didn't go into its own job's Files: the check above proves nothing");
      ids.sdUser = INS("users", { name: "Safety Linker", username: "sdUser", password_hash: "not-a-password", role: "employee", active: 1, mfa_on: 1, subsidiary_id: alphaId, access: JSON.stringify({ pages: { overview: "view" }, limit: "own" }) });
      const doc = INS("safety_docs", { title: "Test manual", name: "manual.pdf", stored: "nothing-here", size: 1 });
      const o = await ask("GET", `/dash/safety/docs/${doc}/open`, "sdUser", ""); let url = ""; try { url = JSON.parse(o.text).url; } catch { fail(`A safety library link couldn't be made (${o.status})`); }
      if (url) { const before = (await fetch(BASE + url)).status; if (before === 401) fail("A fresh safety library link was refused");
        db.prepare("UPDATE users SET tokens_after = ? WHERE id = ?").run(Math.floor(Date.now() / 1000) + 5, ids.sdUser);
        const after = (await fetch(BASE + url)).status; if (after !== 401) fail(`A safety library link kept working after a forced sign-out (${after})`); } }
    // a Pipeline day's ticket is changed by its maker, a superintendent or the office, not by anyone else on the job (pipeTime.ts)
    { const today = new Date().toISOString().slice(0, 10);
      const t = INS("pipe_tickets", { job_id: ids.jA1, date: today, data: JSON.stringify({ crew: [], desc: "CANARY-TICKET" }), created_by: ids.emp });
      // a crew lead with Time Entry (Change) on the job's area, kept on through the Time Entry roll-out pause for this check
      ids.pipeHand = INS("users", { name: "Pipe Hand", username: "pipeHand", password_hash: "not-a-password", role: "employee", active: 1, mfa_on: 1, subsidiary_id: alphaId, access: JSON.stringify({ pages: { entry: "edit", overview: "view" }, limit: "company" }) });
      db.prepare("INSERT INTO scopes (user_id, subsidiary_id, codes) VALUES (?, ?, ?)").run(ids.pipeHand, alphaId, JSON.stringify(["A01"]));
      const ro = (db.prepare("SELECT value FROM meta WHERE key = 'entry_rollout'").get() as { value: string } | undefined)?.value ?? null, R = ro ? JSON.parse(ro) : { paused: true, keep: [] };
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('entry_rollout', ?)").run(JSON.stringify({ ...R, keep: [...(R.keep ?? []), ids.pipeHand] }));
      { const a = await ask("PUT", `/dash/pipe-time/ticket/${t}`, "pipeHand", "Alpha Co", { desc: "rewritten" }); if (a.status < 400 || !/someone else/.test(a.text)) fail(`Someone else on the job changed a Pipeline ticket (${a.status}): ${a.text.slice(0, 120)}`); }
      { const a = await ask("PUT", `/dash/pipe-time/ticket/${t}`, "admin2", "Alpha Co", { desc: "office fix" }); if (a.status !== 200) fail(`The office couldn't change a Pipeline ticket (${a.status}): ${a.text.slice(0, 120)}`); }
      if (ro == null) db.prepare("DELETE FROM meta WHERE key = 'entry_rollout'").run(); else db.prepare("UPDATE meta SET value = ? WHERE key = 'entry_rollout'").run(ro); }
    // Field Tickets (the owner, 2026-11-30: "a form like the bore logs page but it has the field tickets from the time entry page"; answers:
    // superintendents see their areas and approve, foremen only the tickets they saved or were on, the office everything; routes/fieldTickets.ts)
    { const list = async (key: string) => { const a = await ask("GET", "/dash/field-tickets", key, "Alpha Co"); return { s: a.status, t: a.text }; };
      { const r = await list("foremanA"); if (r.s !== 200) fail(`A foreman couldn't open Field Tickets (${r.s}): the Foreman role should have been given View`);
        else if (/CANARY-A01-TICKET/.test(r.t)) fail("A foreman saw a field ticket in their area that they didn't save and weren't on"); }
      const own = INS("tickets", { job_id: ids.jA1, date: new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10), crew: "[]", data: JSON.stringify({ workType: "other", address: "FOREMAN-OWN 1 Own St" }), created_by: ids.foremanA });
      { const r = await list("foremanA"); if (!/FOREMAN-OWN/.test(r.t)) fail("A foreman didn't see the field ticket they saved"); }
      { const r = await list("superA"); if (r.s !== 200 || !/CANARY-A01-TICKET/.test(r.t) || !/FOREMAN-OWN/.test(r.t) || /CANARY-A02-TICKET/.test(r.t)) fail(`An A01 superintendent's Field Tickets should show the A01 tickets and not A02's (${r.s}): ${r.t.slice(0, 160)}`); }
      await mustRefuse("A foreman approving a field ticket", "POST", `/dash/field-tickets/${own}/approve`, "foremanA", "Alpha Co", {});
      // (a foreman fixes their OWN ticket until it's approved: the owner, 2026-11-30; never someone else's)
      await mustRefuse("A foreman fixing someone else's field ticket", "PUT", `/dash/field-tickets/${ids.tkA1}`, "foremanA", "Alpha Co", { values: { leakNo: "X" } });
      await mustRefuse("An A01 superintendent approving an A02 field ticket", "POST", `/dash/field-tickets/${ids.tkA2}/approve`, "superA", "Alpha Co", {});
      await mustRefuse("The employee opening Field Tickets", "GET", "/dash/field-tickets", "emp", "Alpha Co", undefined);
      { const a = await ask("GET", "/dash/attention", "superA", "Alpha Co"); if (!/ftkok/.test(a.text)) fail(`A superintendent's Needs your attention has no "field tickets waiting for approval" line: ${a.text.slice(0, 200)}`); }
      { const a = await ask("POST", `/dash/field-tickets/${ids.tkA1}/approve`, "superA", "Alpha Co", {}); if (a.status !== 200) fail(`An A01 superintendent couldn't approve an A01 field ticket (${a.status}): ${a.text.slice(0, 120)}`); }
      await mustRefuse("A superintendent fixing an approved field ticket", "PUT", `/dash/field-tickets/${ids.tkA1}`, "superA", "Alpha Co", { values: { leakNo: "L-9" } });
      { const a = await ask("POST", `/dash/field-tickets/${ids.tkA1}/undo`, "superA", "Alpha Co", {}); if (a.status !== 200) fail(`Undo approval didn't work (${a.status})`); }
      await mustRefuse("A made-up answer on a field ticket", "PUT", `/dash/field-tickets/${ids.tkA1}`, "superA", "Alpha Co", { values: { workType: "nonsense" } });
      { const a = await ask("PUT", `/dash/field-tickets/${ids.tkA1}`, "superA", "Alpha Co", { values: { leakNo: "L-9", platesQty: "3" } });
        const g = await ask("GET", `/dash/field-tickets/${ids.tkA1}`, "superA", "Alpha Co"), t = JSON.parse(g.text || "{}");
        if (a.status !== 200 || t.values?.leakNo !== "L-9" || t.values?.platesQty !== 3 || !(t.log || []).some((l: { what: string; before?: { leakNo?: string } }) => l.what === "Fixed" && l.before?.leakNo === "L-A01"))
          fail(`A superintendent's fix to a field ticket didn't save with its before and after (${a.status}): ${g.text.slice(0, 200)}`); }
      { const a = await ask("GET", `/dash/field-tickets/${ids.tkA1}/pdf`, "superA", "Alpha Co"); if (a.status !== 200) fail(`A field ticket's PDF didn't come down (${a.status})`); }
      // the round New button's New field ticket and Home's My field tickets (the owner, 2026-11-30): foremen send one on their own jobs, see and fix
      // their own until it's approved; paper tickets go through the same reach
      const nv = { workType: "other", foreman: "Test Foreman", supervisor: "Test Super", address: "NEWBTN-1 Button St", projectNo: "P-1", third: "no", fccName: "Pat" }, day = new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10);
      await mustRefuse("The employee (no New field ticket button) sending a field ticket", "POST", "/dash/field-tickets/new", "emp", "Alpha Co", { job: "91-A01-00001", date: day, values: nv });
      await mustRefuse("A foreman sending a field ticket on another area's job", "POST", "/dash/field-tickets/new", "foremanA", "Alpha Co", { job: "91-A02-00001", date: day, values: nv });
      await mustRefuse("A foreman sending a field ticket with a required answer missing", "POST", "/dash/field-tickets/new", "foremanA", "Alpha Co", { job: "91-A01-00001", date: day, values: { ...nv, fccName: "" } });
      await mustRefuse("A foreman loading a paper ticket on another area's job", "POST", "/dash/field-tickets/paper", "foremanA", "Alpha Co", { job: "91-A02-00001", date: day, values: nv });
      await mustRefuse("The employee reading a paper ticket", "POST", "/dash/field-tickets/paper/turn?deg=90", "emp", "Alpha Co", {});
      { const a = await ask("POST", "/dash/field-tickets/new", "foremanA", "Alpha Co", { job: "91-A01-00001", date: day, values: nv, again: true }); // (they saved one that day above)
        if (a.status !== 200) fail(`A foreman couldn't send a field ticket from the New button (${a.status}): ${a.text.slice(0, 160)}`);
        else { const nid = JSON.parse(a.text).id;
          { const m = await ask("GET", "/dash/field-tickets/mine", "foremanA", "Alpha Co"); if (!/NEWBTN-1/.test(m.text)) fail("A foreman's My field tickets doesn't show the ticket they just sent"); }
          { const m = await ask("GET", "/dash/field-tickets/mine", "emp", "Alpha Co"); if (/NEWBTN-1|CANARY-A0/.test(m.text)) fail("Someone else's field ticket showed in the employee's My field tickets"); }
          { const f = await ask("PUT", `/dash/field-tickets/${nid}`, "foremanA", "Alpha Co", { values: { leakNo: "L-77" } }); if (f.status !== 200) fail(`A foreman couldn't fix their own field ticket before it's approved (${f.status})`); }
          await mustRefuse("The employee opening a foreman's field ticket", "GET", `/dash/field-tickets/${nid}`, "emp", "Alpha Co", undefined);
          { const x = await ask("POST", `/dash/field-tickets/${nid}/approve`, "superA", "Alpha Co", {}); if (x.status !== 200) fail(`The superintendent couldn't approve the foreman's ticket (${x.status})`); }
          await mustRefuse("A foreman fixing their own field ticket after it's approved", "PUT", `/dash/field-tickets/${nid}`, "foremanA", "Alpha Co", { values: { leakNo: "L-78" } }); }
        const again = await ask("POST", "/dash/field-tickets/new", "foremanA", "Alpha Co", { job: "91-A01-00001", date: day, values: nv });
        if (again.status !== 409) fail(`A second field ticket for the same job and day wasn't questioned (${again.status})`); }
    }
    // Poly Distribution's Project Management (the owner, 2026-11-19: "a project management tab for Poly Distribution ... only need the bid jobs ...
    // Use the bids page and the job costing"; owner's answers: one Poly list the Architect picks people for, filled by itself from the won bids with
    // a price; the money view only). Marker: the won bid CANARY-POLYBID at 654,321.98 on Poly job 01-D04-07777 (a Poly area code: D04)
    { const polyId = (db.prepare("SELECT id FROM subsidiaries WHERE name = 'Poly Distribution'").get() as { id: number }).id;
      const pBook = (db.prepare("SELECT id FROM bid_books WHERE auto = 1 AND subsidiary_id = ? AND removed_at IS NULL").get(polyId) as { id: number } | undefined)?.id ?? 0;
      if (!pBook) fail("Poly Distribution's bid list wasn't made at start");
      const jP = INS("jobs", { job_number: "01-D04-07777", description: "Poly bid job", subsidiary_id: polyId, active: 1, status: "open" });
      const bidP = INS("bids", { name: "CANARY-POLYBID", status: "won", amount: 654321.98, job_id: jP, job_number: "01-D04-07777" });
      db.prepare("INSERT OR REPLACE INTO job_costs (project_number, description, revenue, costs, profit, company) VALUES ('01-D04-07777', 'Poly bid job', 100000, 200000, -100000, 'Poly Distribution')").run();
      ids.polyPerson = INS("users", { name: "polyPerson", username: "polyPerson", password_hash: "not-a-password", role: "employee", active: 1, mfa_on: 1, subsidiary_id: polyId, access: JSON.stringify({ pages: { projects: "edit", money: "view", overview: "view" }, limit: "company" }) });
      { const r = await ask("POST", "/dash/pin/set", "polyPerson", "", { area: "projects", pin: "4321" }); try { PASS.polyPerson = String(JSON.parse(r.text).pass || ""); } catch { fail("A Poly login with Project Management couldn't choose a PIN"); } }
      const POLYMARK = /CANARY-POLYBID|654,?321/;
      const polyRows = async (key: string, co = "Poly Distribution") => { const a = await ask("GET", "/dash/bid-projects", key, co); try { return JSON.parse(a.text) as { books: { id: number; auto?: boolean; canLoad?: boolean }[]; projects: { id: number; jobNumber: string; bidPrice?: number; revenue?: number; cost?: number; targetCost?: number; used?: number }[] }; } catch { return { books: [], projects: [], status: a.status } as never; } };
      // the Architect sees it inside Poly, with Job Costing's numbers; the list isn't loadable from a workbook
      { const r = await polyRows("owner"), p = r.projects.find((x) => x.jobNumber === "01-D04-07777");
        if (!p || p.bidPrice !== 654321.98 || p.revenue !== 100000 || p.cost !== 200000) fail(`The Architect doesn't see Poly's won bid on Poly's Project Management with its bid price, revenue and cost: ${JSON.stringify(p)}`);
        const bk = r.books.find((b) => b.id === pBook); if (!bk?.auto || bk.canLoad) fail(`Poly's bid list should say it fills itself and take no workbook: ${JSON.stringify(bk)}`); }
      // nobody else until the Architect puts them on the list: the Poly login, someone on another list, full access that isn't the Architect
      for (const key of ["polyPerson", "bidPerson", "admin2"]) { const a = await ask("GET", "/dash/bid-projects", key, "Poly Distribution"); if (POLYMARK.test(a.text)) fail(`${key} (not on Poly's bid list) sees Poly's bid job`); }
      { const a = await ask("GET", "/dash/me", "polyPerson", ""); if (/"bidCos":\[[^\]]*Poly/.test(a.text)) fail("A login not on Poly's list is told it has Poly's bid list (the page would show it Project Management)"); }
      // Poly's bid job never shows inside another company, even to the Architect
      { const a = await ask("GET", "/dash/bid-projects", "owner", "Alpha Co"); if (POLYMARK.test(a.text)) fail("Poly's bid job shows on another company's Project Management"); }
      { const a = await ask("GET", "/dash/bid-projects", "owner", "Poly Distribution"); if (a.text.includes("01-BQZ-04029")) fail("Another company's bid job shows on Poly's Project Management"); }
      await mustRefuse("Full access (not the Architect) putting someone on Poly's bid list", "PUT", `/dash/bid-projects/books/${pBook}`, "admin2", "Poly Distribution", { people: [ids.polyPerson] });
      { const a = await ask("PUT", `/dash/bid-projects/books/${pBook}`, "owner", "Poly Distribution", { people: [ids.polyPerson] }); if (a.status !== 200) fail(`The Architect couldn't put someone on Poly's bid list (${a.status}): ${a.text.slice(0, 120)}`); }
      { const a = await ask("GET", "/dash/me", "polyPerson", ""); if (!/"bidCos":\[[^\]]*"Poly Distribution"/.test(a.text)) fail("Someone on Poly's list isn't told so (the page wouldn't show Project Management in Poly)"); }
      const own = (await polyRows("polyPerson")).projects.find((x) => x.jobNumber === "01-D04-07777");
      if (!own) fail("Someone put on Poly's bid list doesn't see its bid job");
      for (const key of ["bidPerson", "admin2"]) { const a = await ask("GET", "/dash/bid-projects", key, "Poly Distribution"); if (POLYMARK.test(a.text)) fail(`${key} sees Poly's bid job once someone else is on its list`); }
      // one target profit % for the list: 40% of 654,321.98 = target cost 392,593.19; cost 200,000 of it used
      await mustRefuse("Someone not on Poly's bid list setting its target profit", "PUT", `/dash/bid-projects/books/${pBook}/target`, "bidPerson", "", { pct: 10 });
      { const a = await ask("PUT", `/dash/bid-projects/books/${pBook}/target`, "polyPerson", "Poly Distribution", { pct: 40 }); if (a.status !== 200) fail(`Someone on Poly's list couldn't set its target profit (${a.status}): ${a.text.slice(0, 120)}`); }
      { const p = (await polyRows("polyPerson")).projects.find((x) => x.jobNumber === "01-D04-07777");
        if (p?.targetCost !== 392593.19 || Math.abs((p?.used ?? 0) - 200000 / 392593.19) > 1e-9) fail(`Poly's target cost / cost used worked out wrong: ${JSON.stringify(p)}`); }
      // no workbook into the list that fills itself
      { const r = await fetch(`${BASE}/dash/bid-projects/books/${pBook}/import?dry=1`, { method: "POST", headers: { Authorization: "Bearer " + tok("owner"), "Content-Type": "application/octet-stream", "X-Bobcat-Pin": PASS.owner, "X-Bobcat-Company": "Poly%20Distribution" }, body: new Uint8Array(buf) });
        if (r.status !== 400) fail(`A workbook was taken into Poly's list, which fills itself from the Bids page (${r.status})`); }
      // it follows the Bids page: a bid no longer won comes off (kept), won again comes back; taken off by hand stays off
      db.prepare("UPDATE bids SET status = 'lost' WHERE id = ?").run(bidP);
      if ((await polyRows("polyPerson")).projects.some((x) => x.jobNumber === "01-D04-07777")) fail("A bid no longer won still shows on Poly's Project Management");
      db.prepare("UPDATE bids SET status = 'won' WHERE id = ?").run(bidP);
      const back = (await polyRows("polyPerson")).projects.find((x) => x.jobNumber === "01-D04-07777");
      if (!back) fail("A bid won again didn't come back on Poly's Project Management");
      if (back) { const a = await ask("PUT", `/dash/bid-projects/${back.id}/list`, "owner", "Poly Distribution", { remove: true }); if (a.status !== 200) fail(`The Architect couldn't take a bid job off Poly's list (${a.status})`); }
      if ((await polyRows("owner")).projects.some((x) => x.jobNumber === "01-D04-07777")) fail("A bid job the Architect took off Poly's list came back by itself");
      // a won bid with no price and not made a job yet is on Poly's list too; anyone who sees the line fills in its bid price and job number, logged
      // (the owner, 2026-11-19: "theres nothing on it ... any project that doesnt have a bid price, it can be edited by anyone who has access to this
      // page but keep a log")
      { const jQ = INS("jobs", { job_number: "01-D04-07778", description: "Poly job typed on a bid", subsidiary_id: polyId, active: 1, status: "open" });
        db.prepare("INSERT OR REPLACE INTO job_costs (project_number, description, revenue, costs, profit, company) VALUES ('01-D04-07778', 'Poly job typed on a bid', 10000, 30000, -20000, 'Poly Distribution')").run();
        INS("bids", { name: "CANARY-POLYNOPRICE", status: "won" });
        type PR = { id: number; name: string; jobNumber: string; bidPrice?: number; priceTyped?: boolean; cost?: number; targetCost?: number; fill?: { price: boolean; job: boolean } | null };
        const find = async (key: string) => ((await polyRows(key)).projects as PR[]).find((x) => x.name === "CANARY-POLYNOPRICE");
        const np = await find("polyPerson");
        if (!np || !np.fill?.price || !np.fill?.job || np.jobNumber) fail(`A won bid with no price and no job isn't on Poly's list to fill in: ${JSON.stringify(np)}`);
        { const a = await ask("GET", "/dash/bid-projects", "owner", "Alpha Co"); if (a.text.includes("CANARY-POLYNOPRICE")) fail("A won bid not made a job yet shows on another company's Project Management"); }
        if (np) {
          for (const key of ["bidOther", "admin2"]) await mustRefuse(`${key} (not on Poly's list) filling in a Poly bid job`, "PUT", `/dash/bid-projects/${np.id}/fill`, key, "Poly Distribution", { price: 1 });
          await mustRefuse("A job number in another company typed on Poly's bid", "PUT", `/dash/bid-projects/${np.id}/fill`, "polyPerson", "Poly Distribution", { job: "01-BQY-00001" });
          await mustRefuse("A bid price of nothing", "PUT", `/dash/bid-projects/${np.id}/fill`, "polyPerson", "Poly Distribution", { price: "-5" });
          const a = await ask("PUT", `/dash/bid-projects/${np.id}/fill`, "polyPerson", "Poly Distribution", { price: "$50,000", job: "01-d04-07778" });
          if (a.status !== 200) fail(`Someone on Poly's list couldn't fill in a won bid's price and job (${a.status}): ${a.text.slice(0, 160)}`);
          const f = await find("polyPerson");
          if (f?.bidPrice !== 50000 || !f.priceTyped || f.jobNumber !== "01-D04-07778" || f.cost !== 30000 || f.targetCost !== 30000 || f.fill?.price !== true) fail(`The filled-in bid job didn't take its price, job and Job Costing numbers: ${JSON.stringify(f)}`);
          const lg = await ask("GET", `/dash/bid-projects/${f?.id ?? np.id}/log`, "polyPerson", "Poly Distribution");
          if (!/Filled in on Project Management.*\$50,000.*01-D04-07778/.test(lg.text) || !lg.text.includes("polyPerson")) fail(`Filling in a bid job isn't in its log with who did it: ${lg.text.slice(0, 200)}`);
          // the Bids page's price wins once it has one, and then it isn't typed here any more
          db.prepare("UPDATE bids SET amount = 60000 WHERE name = 'CANARY-POLYNOPRICE'").run();
          const g = await find("polyPerson");
          if (g?.bidPrice !== 60000 || g.priceTyped || g.fill?.price) fail(`The Bids page's price didn't take over from the typed one: ${JSON.stringify(g)}`);
          await mustRefuse("Typing a bid price the Bids page already has", "PUT", `/dash/bid-projects/${np.id}/fill`, "polyPerson", "Poly Distribution", { price: 1 });
        }
        void jQ; }
      // Poly's BID jobs from Jobs (the owner, 2026-11-19: "Please pull all of the Poly Distribution Bid Jobs into here ... their Job costing info + a
      // place for the user to enter the bid price"), a won bid's job suggested from its address ("give suggestions of what job it belongs to"), a
      // job marked complete ("a way to notate when the job is complete"), and the list given on Logins as the whole access ("an easy way to give access")
      { INS("jobs", { job_number: "01-D04-07779", description: "BID - CANARY Elm Street - Ennis", subsidiary_id: polyId, active: 1, status: "open" });
        INS("jobs", { job_number: "01-D04-07780", description: "HOURLY - Oak Street - Ennis", subsidiary_id: polyId, active: 1, status: "open" });
        db.prepare("INSERT OR REPLACE INTO job_costs (project_number, description, revenue, costs, profit, company) VALUES ('01-D04-07779', 'BID job', 5000, 7000, -2000, 'Poly Distribution')").run();
        type PJ = { id: number; name: string; jobNumber: string; source: string; bidPrice?: number; priceTyped?: boolean; cost?: number; done?: string | null; fill?: { price: boolean; job: boolean } | null; suggest?: { n: string; score: number }[] };
        const all = async (key: string) => (await polyRows(key)).projects as PJ[];
        const bj = (await all("polyPerson")).find((x) => x.jobNumber === "01-D04-07779");
        if (!bj || bj.source !== "job" || bj.cost !== 7000 || !bj.fill?.price) fail(`An open Poly BID job isn't on Poly's list with its Job Costing numbers and a bid price to type: ${JSON.stringify(bj)}`);
        if ((await all("polyPerson")).some((x) => x.jobNumber === "01-D04-07780")) fail("A Poly job that isn't a BID job is on Poly's bid list");
        { const a = await ask("GET", "/dash/bid-projects", "bidOther", "Poly Distribution"); if (/CANARY Elm/.test(a.text)) fail("Someone not on Poly's list sees its BID jobs from Jobs"); }
        if (bj) { const a = await ask("PUT", `/dash/bid-projects/${bj.id}/fill`, "polyPerson", "Poly Distribution", { price: 90000 }); if (a.status !== 200) fail(`Couldn't type a BID job's bid price (${a.status}): ${a.text.slice(0, 120)}`);
          const g = (await all("polyPerson")).find((x) => x.jobNumber === "01-D04-07779"); if (g?.bidPrice !== 90000 || !g.priceTyped) fail(`A BID job's typed bid price didn't take: ${JSON.stringify(g)}`);
          await mustRefuse("A job number typed on a BID job from Jobs", "PUT", `/dash/bid-projects/${bj.id}/fill`, "polyPerson", "Poly Distribution", { job: "01-D04-07778" }); }
        // a won bid not made a job: its name and address suggest the BID job; nothing close = no suggestions (the page offers Request a job number)
        INS("bids", { name: "Elm Street gas main", location: "Ennis", status: "won" }); INS("bids", { name: "Zzyzx Road", location: "Nowhere", status: "won" });
        const wb = (await all("polyPerson")).find((x) => x.name === "Elm Street gas main"), wz = (await all("polyPerson")).find((x) => x.name === "Zzyzx Road");
        if (!wb?.suggest?.length || wb.suggest[0].n !== "01-D04-07779") fail(`A won bid's address didn't suggest the BID job it matches: ${JSON.stringify(wb?.suggest)}`);
        if (!wz || (wz.suggest ?? []).length) fail(`A won bid matching no job got suggestions: ${JSON.stringify(wz?.suggest)}`);
        if (wb) { const a = await ask("PUT", `/dash/bid-projects/${wb.id}/fill`, "polyPerson", "Poly Distribution", { job: "01-D04-07779" }); if (a.status !== 200) fail(`Couldn't put the suggested job on a won bid (${a.status}): ${a.text.slice(0, 120)}`);
          const lines = (await all("polyPerson")).filter((x) => x.jobNumber === "01-D04-07779");
          if (lines.length !== 1 || lines[0].bidPrice !== 90000) fail(`A won bid put on a BID job didn't become one line keeping the typed price: ${JSON.stringify(lines)}`); }
        // marked complete, by anyone who sees it; not by someone off the list; taken back
        const line = (await all("polyPerson")).find((x) => x.jobNumber === "01-D04-07779");
        if (line) {
          await mustRefuse("Someone not on Poly's list marking a job complete", "PUT", `/dash/bid-projects/${line.id}/done`, "bidOther", "Poly Distribution", { done: true });
          await mustRefuse("A job marked complete on a day still to come", "PUT", `/dash/bid-projects/${line.id}/done`, "polyPerson", "Poly Distribution", { done: true, date: "2999-01-01" });
          const a = await ask("PUT", `/dash/bid-projects/${line.id}/done`, "polyPerson", "Poly Distribution", { done: true, date: "2026-11-02" });
          if (a.status !== 200 || (await all("polyPerson")).find((x) => x.id === line.id)?.done !== "2026-11-02") fail(`Couldn't mark a bid job complete (${a.status}): ${a.text.slice(0, 120)}`);
          const lg = await ask("GET", `/dash/bid-projects/${line.id}/log`, "polyPerson", "Poly Distribution"); if (!/Marked 01-D04-07779 complete \(11\/2\/2026\)/.test(lg.text)) fail(`Marking complete isn't in the job's log: ${lg.text.slice(0, 200)}`);
          await ask("PUT", `/dash/bid-projects/${line.id}/done`, "polyPerson", "Poly Distribution", { done: false });
          if ((await all("polyPerson")).find((x) => x.id === line.id)?.done) fail("The complete mark didn't come off");
        }
        // the list given on Logins is the whole access: a login with no page and no Money tag sees Poly's bid jobs and their dollars, nothing else
        ids.polyGift = INS("users", { name: "polyGift", username: "polyGift", password_hash: "not-a-password", role: "employee", active: 1, mfa_on: 1, subsidiary_id: polyId, access: JSON.stringify({ pages: { overview: "view" }, limit: "company" }) });
        { const r = await ask("POST", "/dash/pin/set", "polyGift", "", { area: "projects", pin: "4321" }); try { PASS.polyGift = String(JSON.parse(r.text).pass || ""); } catch { /* below */ } }
        await mustRefuse("A login with no Project Management and no bid list opening it", "GET", "/dash/bid-projects", "polyGift", "Poly Distribution", undefined);
        { const a = await ask("PUT", `/dash/gifts/${ids.polyGift}`, "owner", "", { on: { [`bid:${pBook}`]: true } }); if (a.status !== 200) fail(`The Architect couldn't give Poly's bid list on Logins (${a.status}): ${a.text.slice(0, 120)}`); }
        { const r = await ask("POST", "/dash/pin/set", "polyGift", "", { area: "projects", pin: "4321" }); try { PASS.polyGift = String(JSON.parse(r.text).pass || "") || PASS.polyGift; } catch { /* below */ } }
        { const g = (await all("polyGift")).find((x) => x.jobNumber === "01-D04-07779"); if (g?.bidPrice !== 90000) fail(`Poly's bid list given on Logins (no page, no Money tag) doesn't show its bid jobs with their dollars: ${JSON.stringify(g)}`); }
        { const a = await ask("GET", "/dash/bid-projects", "polyGift", "Alpha Co"); if (/BQZ|777,?123/.test(a.text)) fail("A login given only Poly's list sees another list's bid jobs"); }
        { const a = await ask("GET", "/dash/me", "polyGift", ""); if (!/"bidCos":\[[^\]]*"Poly Distribution"/.test(a.text)) fail("A login given Poly's list isn't told so (no menu item)"); }
        await mustRefuse("A login given only a bid list opening the footage projects", "GET", "/dash/projects", "polyGift", "Poly Distribution", undefined);
        await ask("PUT", `/dash/gifts/${ids.polyGift}`, "owner", "", { on: { [`bid:${pBook}`]: false } });
        await mustRefuse("Poly's bid list taken away on Logins, opening it", "GET", "/dash/bid-projects", "polyGift", "Poly Distribution", undefined);
      }
    }
  }
  /* ---- Per Foot and Neighborhood Replacement (routes/perFoot.ts; the owner, 2026-11-19: "tabs on the Poly Project Management page called Per Foot
     and Neighborhood Replacement ... we charge by foot of pipe laid. They have this weekly update template"; the field fills it, the form's past
     updates load once, footage = that week's feet, NR in the name, same prices). The sweep above checks the A02/Beta jobs and the dollars. ---- */
  { const { mondayOf, centralToday, addDays } = await import("../src/shared"), XLSX = await import("xlsx"), { db } = await import("../src/db");
    const mon = mondayOf(centralToday()), old = addDays(mon, -21);
    type PJ = { jobId: number; tab: string; feet: number; scopeFt: number | null; earned?: number };
    const pfJobs = async (key: string) => { const a = await ask("GET", "/dash/per-foot", key, "Alpha Co"); try { return JSON.parse(a.text).jobs as PJ[]; } catch { return [] as PJ[]; } };
    { const j = await pfJobs("foremanA"), a1 = j.find((x) => x.jobId === ids.pfA1);
      if (!a1 || a1.tab !== "pf" || a1.feet !== 395.13 || a1.earned !== undefined) fail(`The A01 foreman doesn't see the A01 Per Foot job with its feet (and no dollars): ${JSON.stringify(a1)}`);
      if (j.some((x) => x.jobId === ids.pfA2)) fail("The A01 foreman sees an A02 Per Foot job"); }
    { const j = await pfJobs("owner"); if (j.find((x) => x.jobId === ids.pfA2)?.tab !== "nr") fail("A PER FOOT job with NR in the name isn't on Neighborhood Replacement"); }
    await mustRefuse("A login without Project Management opening Per Foot", "GET", "/dash/per-foot", "estimator", "Alpha Co", undefined);
    // the weekly update: the foreman enters this week; not a closed week, not another area's job, not the scope footage, not someone else's update
    const body = (week: string, ft: number) => ({ week, sup: "Test Super", foreman: "Test Foreman", soil: "Dirt", pipe: [{ size: "2", ft }], slShort: 1, plates: [1, 1, 1, 1, 1, 0, 0], description: "laid pipe", pct: 40 });
    { const a = await ask("POST", `/dash/per-foot/${ids.pfA1}/updates`, "foremanA", "Alpha Co", body(mon, 100)); if (a.status !== 200) fail(`The foreman couldn't enter this week's update (${a.status}): ${a.text.slice(0, 160)}`); }
    await mustRefuse("A foreman entering a weekly update for a closed week", "POST", `/dash/per-foot/${ids.pfA1}/updates`, "foremanA", "Alpha Co", body(old, 50));
    await mustRefuse("A foreman entering a weekly update on another area's job", "POST", `/dash/per-foot/${ids.pfA2}/updates`, "foremanA", "Alpha Co", body(mon, 50));
    await mustRefuse("A foreman setting the scope footage", "PUT", `/dash/per-foot/${ids.pfA1}/scope`, "foremanA", "Alpha Co", { ft: 5000 });
    const seeded = (db.prepare("SELECT id FROM pf_updates WHERE job_id = ? AND by_name = 'seed'").get(ids.pfA1) as { id: number }).id;
    await mustRefuse("A foreman changing someone else's weekly update", "PUT", `/dash/per-foot/updates/${seeded}`, "foremanA", "Alpha Co", body(mon, 1));
    { const a = await ask("POST", `/dash/per-foot/${ids.pfA1}/updates`, "superA", "Alpha Co", body(old, 50)); if (a.status !== 200) fail(`The superintendent couldn't enter an older week (${a.status}): ${a.text.slice(0, 160)}`); }
    { const a = await ask("PUT", `/dash/per-foot/${ids.pfA1}/scope`, "superA", "Alpha Co", { ft: 5000 }); if (a.status !== 200) fail(`The superintendent couldn't set the scope footage (${a.status})`); }
    // the dollars: priced with the list when saved (100 ft of 2" in dirt + a short service line + 5 plate-days = 8,491.87); the field never gets them
    { const a = await ask("GET", `/dash/per-foot/${ids.pfA1}`, "owner", "Alpha Co"), d = JSON.parse(a.text), u = d.updates.find((x: { week: string; feet: number }) => x.week === mon && x.feet === 100);
      if (u?.amount !== 8491.87) fail(`A weekly update isn't billed at the price list: ${JSON.stringify(u)}`);
      if (d.job.scopeFt !== 5000 || !d.changes.some((c: { what: string }) => /Scope footage set to 5,000 ft/.test(c.what))) fail(`The scope footage isn't saved and logged: ${JSON.stringify(d.changes).slice(0, 200)}`); }
    { const a = await ask("GET", `/dash/per-foot/${ids.pfA1}`, "superA", "Alpha Co"); if (/8491\.87|"amount"|"prices":\{/.test(a.text)) fail("The superintendent (no Money) gets a weekly update's dollars or the price list"); }
    await mustRefuse("A superintendent (no Money) changing the price list", "PUT", "/dash/per-foot/prices", "superA", "Alpha Co", { prices: {} });
    // taking an update off keeps it (Change puts it back)
    { const id = (db.prepare("SELECT id FROM pf_updates WHERE job_id = ? AND week = ? AND feet = 50").get(ids.pfA1, old) as { id: number }).id;
      await ask("DELETE", `/dash/per-foot/updates/${id}`, "superA", "Alpha Co");
      if (!(db.prepare("SELECT removed_at FROM pf_updates WHERE id = ?").get(id) as { removed_at: string | null }).removed_at) fail("Taking a weekly update off didn't mark it (or erased it)");
      await ask("POST", `/dash/per-foot/updates/${id}/back`, "superA", "Alpha Co");
      if ((db.prepare("SELECT removed_at FROM pf_updates WHERE id = ?").get(id) as { removed_at: string | null }).removed_at) fail("A taken-off weekly update couldn't be put back"); }
    // the form's Submissions sheet: the newest revision only, no test entries, only Per Foot / NR jobs, 1 ft = none; a second load adds nothing
    const pl = (job: string, week: string, foot: number) => JSON.stringify({ jobNumber: job, weekOf: week, superintendent: "Sheet Super", foreman: "Sheet Foreman", description: "from the sheet", completionPct: "30", perFoot: { soil: "Dirt", pipeSize: "2", footage: foot, replSlShort: 0, steelPlatesByDay: [0, 0, 0, 0, 0, 0, 0] } });
    const sh = XLSX.utils.aoa_to_sheet([["Timestamp", "Project / Job", "Project Type", "Job #", "Week Of", "Superintendent", "Foreman", "Description of Work", "Submission ID", "Revision Of", "Payload"],
      [null, "PER FOOT - Maple", "Per Foot", "91-A01-07790", addDays(mon, -28), "Sheet Super", "Sheet Foreman", "from the sheet", "sub-1", null, pl("91-A01-07790", addDays(mon, -28), 210)],
      [null, "PER FOOT - Maple", "Per Foot", "91-A01-07790", addDays(mon, -35), "Sheet Super", "Sheet Foreman", "older", "sub-old", null, pl("91-A01-07790", addDays(mon, -35), 999)],
      [null, "PER FOOT - Maple", "Per Foot", "91-A01-07790", addDays(mon, -35), "Sheet Super", "Sheet Foreman", "newer", "sub-new", "sub-old", pl("91-A01-07790", addDays(mon, -35), 1)],
      [null, "PER FOOT - Maple", "Per Foot", "91-A01-07790", addDays(mon, -35), "TEST", "TEST", "TEST", "sub-test", null, pl("91-A01-07790", addDays(mon, -35), 5)],
      [null, "Main St", "BID", "91-A01-00001", addDays(mon, -35), "S", "F", "bid job", "sub-bid", null, "{}"],
      [null, "Nowhere", "Per Foot", "91-ZZZ-99999", addDays(mon, -35), "S", "F", "x", "sub-none", null, "{}"]]);
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, sh, "Submissions"); const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
    const load = (key: string, dry: boolean) => fetch(`${BASE}/dash/per-foot/load${dry ? "?dry=1" : ""}`, { method: "POST", headers: { Authorization: "Bearer " + tok(key), "Content-Type": "application/octet-stream", "X-Bobcat-Company": "Alpha%20Co", ...(PASS[key] ? { "X-Bobcat-Pin": PASS[key] } : {}) }, body: new Uint8Array(buf) }).then(async (r) => ({ status: r.status, text: await r.text() }));
    { const a = await load("superA", true); if (a.status !== 403) fail(`A superintendent (not full reach) loaded the weekly update sheet (${a.status})`); }
    { const a = await load("owner", true), r = JSON.parse(a.text);
      if (r.load !== 2 || r.skip.older !== 1 || r.skip.test !== 1 || r.skip.other !== 1 || r.skip.notOnDash?.[0] !== "91-ZZZ-99999" || r.ones !== 1) fail(`The weekly update sheet's preview is wrong: ${a.text.slice(0, 300)}`); }
    { const a = await load("owner", false); if (a.status !== 200) fail(`The Architect couldn't load the weekly update sheet (${a.status}): ${a.text.slice(0, 160)}`); }
    { const r = JSON.parse((await load("owner", true)).text); if (r.load !== 0 || r.skip.already !== 2) fail(`Loading the weekly update sheet again would add rows twice: ${JSON.stringify(r).slice(0, 200)}`); }
    { const j = (await pfJobs("owner")).find((x) => x.jobId === ids.pfA1); if (j?.feet !== Math.round((395.13 + 100 + 50 + 210 + 0) * 100) / 100) fail(`Feet laid doesn't add up every week's footage (the 1 ft placeholder as 0): ${JSON.stringify(j)}`); }
  }
  /* ---- OQ dates typed on the dashboard (routes/oq.ts PUT /dates, src/oqEdits.ts; the owner, 2026-11-20: "on the OQs page, i need the user to be able
     to edit the dates"; Change on the OQ pages; the next upload: the newer date wins) ---- */
  { const { db } = await import("../src/db"), XLSX = await import("xlsx");
    const book = (atmos: string) => { const ws = XLSX.utils.aoa_to_sheet([["Name", "Emp #", "Atmos"], ["Oq Testperson", "E777", atmos]]); const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, "Master"); return new Uint8Array(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer); };
    const load = (atmos: string) => fetch(`${BASE}/dash/oq/import`, { method: "POST", headers: { Authorization: "Bearer " + tok("owner"), "Content-Type": "application/octet-stream" }, body: book(atmos) }).then(async (r) => ({ status: r.status, text: await r.text() }));
    { const a = await load("12/01/2026"); if (a.status !== 200) fail(`The OQ workbook didn't load for the typed-dates check (${a.status}): ${a.text.slice(0, 160)}`); }
    const pid = (db.prepare("SELECT id FROM oq_people WHERE pkey = 'E777'").get() as { id: number } | undefined)?.id ?? 0;
    const atmos = () => (db.prepare("SELECT atmos FROM oq_people WHERE pkey = 'E777'").get() as { atmos: string | null }).atmos;
    await mustRefuse("A login without Change on the OQ pages typing an OQ date", "PUT", "/dash/oq/dates", "permits", "OQs", { kind: "person", id: pid, field: "atmos", value: "2027-05-01" });
    { const a = await ask("PUT", "/dash/oq/dates", "oqEdit", "OQs", { kind: "person", id: pid, field: "atmos", value: "2027-05-01" }); if (a.status !== 200 || atmos() !== "2027-05-01") fail(`The OQ team couldn't type an OQ date (${a.status}): ${a.text.slice(0, 120)}`); }
    { const a = await ask("PUT", "/dash/oq/dates", "oqEdit", "OQs", { kind: "person", id: pid, field: "atmos", value: "not a date" }); if (a.status !== 400) fail(`Something that isn't a date was taken as an OQ date (${a.status})`); }
    // the same workbook again: the typed date stays; a workbook with a later date: that date wins
    await load("12/01/2026"); if (atmos() !== "2027-05-01") fail(`An upload with the old date replaced a typed OQ date (now ${atmos()})`);
    await load("01/15/2028"); if (atmos() !== "2028-01-15") fail(`An upload with a later date didn't win over the typed one (now ${atmos()})`);
    await load("12/01/2026"); if (atmos() !== "2026-12-01") fail(`After the upload won, the typed date still held on (now ${atmos()}); the edit should be closed`);
    if (!(db.prepare("SELECT COUNT(*) AS n FROM oq_changes WHERE person_id = ? AND by LIKE '%(typed)'").get(pid) as { n: number }).n) fail("A typed OQ date isn't in the person's history");
  }
  /* ---- everyone picks a new password (dash.ts /logins/new-passwords, auth.ts requireAuth; the owner, 2026-11-20): only the Architect presses it; everyone
     else is signed out at once and answers nothing but /dash/me until they pick a new one; the Architect isn't touched; taking it back clears it ---- */
  { const { db } = await import("../src/db");
    await mustRefuse("Full access (not the Architect) asking everyone for new passwords", "POST", "/dash/logins/new-passwords", "admin2", "", { confirm: "NEW PASSWORDS" });
    await mustRefuse("Asking everyone for new passwords without typing the confirm words", "POST", "/dash/logins/new-passwords", "owner", "", {});
    const old = jwt.sign({ id: ids.emp, name: "emp", username: "emp", role: "employee", amr: "mfa", iat: Math.floor(Date.now() / 1000) - 120 }, "dev-only-secret-change-me");
    { const a = await ask("POST", "/dash/logins/new-passwords", "owner", "", { confirm: "NEW PASSWORDS" }); if (a.status !== 200 || !(JSON.parse(a.text).asked > 3)) fail(`The Architect couldn't ask everyone for new passwords (${a.status}): ${a.text.slice(0, 120)}`); }
    { const r = await fetch(`${BASE}/dash/me`, { headers: { Authorization: "Bearer " + old } }); if (r.status !== 401) fail(`A sign-in from before "everyone picks a new password" still works (${r.status})`); }
    { const a = await ask("GET", "/dash/data", "emp", ""); if (a.status !== 428) fail(`Someone asked to pick a new password could still open the dashboard (${a.status})`); }
    { const a = await ask("GET", "/dash/me", "emp", ""); if (a.status !== 200 || !/"pwChange":true/.test(a.text)) fail(`Someone asked to pick a new password isn't told so by /dash/me (${a.status})`); }
    { const a = await ask("GET", "/dash/data", "owner", ""); if (a.status !== 200) fail(`The Architect who pressed it was asked for a new password too (${a.status})`); }
    for (const [next, why] of [["short", "under 8 characters"], ["emp", "the username"]]) { const a = await ask("POST", "/dash/me/password", "emp", "", { next }); if (a.status !== 400) fail(`A new password ${why} was taken (${a.status})`); }
    { const a = await ask("POST", "/dash/me/password", "emp", "", { next: "Long enough password 1" }); if (a.status !== 200 || !JSON.parse(a.text).token) fail(`Picking a new password didn't work (${a.status}): ${a.text.slice(0, 120)}`); }
    { const a = await ask("GET", "/dash/data", "emp", ""); if (a.status !== 200) fail(`After picking a new password the dashboard still doesn't open (${a.status})`); }
    // Change my password any time: the current one first
    { const a = await ask("POST", "/dash/me/password", "emp", "", { current: "wrong one", next: "Another long password 2" }); if (a.status !== 403) fail(`Change my password took a wrong current password (${a.status})`); }
    { const a = await ask("POST", "/dash/me/password", "emp", "", { current: "Long enough password 1", next: "Another long password 2" }); if (a.status !== 200) fail(`Change my password with the right current password didn't work (${a.status}): ${a.text.slice(0, 120)}`); }
    // taking it back: nobody is still asked
    { const a = await ask("POST", "/dash/logins/new-passwords/cancel", "owner", "", {}); if (a.status !== 200) fail(`Taking back "everyone picks a new password" didn't work (${a.status})`); }
    if ((db.prepare("SELECT COUNT(*) AS n FROM users WHERE pw_change = 1").get() as { n: number }).n) fail("Logins are still asked for a new password after it was taken back");
  }
  /* ---- the security check, 2026-11-19 (Batch C: what's stored) ---- */
  { const { db } = await import("../src/db");
    // backups: only the Architect downloads one (routes/backup.ts); other full access still sees the page
    { const a = await ask("POST", "/backup/ticket", "admin2", ""); if (a.status !== 403) fail(`Full access (not the Architect) got a backup download link (${a.status})`); }
    { const a = await ask("GET", "/backup/status", "admin2", ""); if (a.status !== 200 || !/"canDownload":false/.test(a.text)) fail(`Full access (not the Architect) can't see the Backups page, or is offered the download (${a.status})`); }
    { const a = await ask("POST", "/backup/ticket", "owner", ""); if (a.status !== 200 || !/download\?t=/.test(a.text)) fail(`The Architect can't get a backup download link (${a.status}): the check above proves nothing`); }
    // the sign-in log keeps only the first 2 letters of a username nobody has (a password typed in the username box), real ones whole (mfa.ts)
    await fetch(`${BASE}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "CANARY-PW-Typed!", password: "x" }) });
    await fetch(`${BASE}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "emp", password: "wrong" }) });
    const names = (db.prepare("SELECT username FROM login_attempts ORDER BY id DESC LIMIT 20").all() as { username: string }[]).map((r) => r.username);
    if (names.some((n) => /CANARY-PW/.test(n)) || !names.includes("CA•••")) fail(`A username nobody has is kept whole in the sign-in log: ${names.slice(0, 4).join(", ")}`);
    if (!names.includes("emp")) fail(`A real username isn't kept in the sign-in log: ${names.slice(0, 4).join(", ")}`);
    // two-step backup codes are kept with the server's key, and each works once (mfa.ts)
    { const { newBackupCodes, useBackupCode } = await import("../src/mfa"), c = newBackupCodes();
      if (!(JSON.parse(c.hashes) as string[]).every((h) => /^k:[0-9a-f]{64}$/.test(h))) fail("Two-step backup codes aren't kept with the server's key");
      db.prepare("UPDATE users SET mfa_backup_hashes = ? WHERE id = ?").run(c.hashes, ids.emp);
      if (!useBackupCode(ids.emp, c.codes[3])) fail("A two-step backup code didn't work");
      if (useBackupCode(ids.emp, c.codes[3])) fail("A two-step backup code worked twice");
      if (useBackupCode(ids.emp, "00000-00000")) fail("A made-up two-step backup code worked");
      db.prepare("UPDATE users SET mfa_backup_hashes = NULL WHERE id = ?").run(ids.emp); }
    // the phone-notification key is kept locked (push.ts)
    { const { pushPublicKey } = await import("../src/push"); pushPublicKey();
      const v = (db.prepare("SELECT value FROM meta WHERE key = 'vapid_keys'").get() as { value: string } | undefined)?.value ?? "";
      if (!/"sealed":"v1\./.test(v) || /"jwk"|"d":/.test(v)) fail("The phone-notification key is kept unlocked"); } }
  const pv = await ask("GET", "/dash/me", "owner", "", undefined, { "X-Bobcat-Preview": String(ids.emp) });
  if (pv.status !== 200) fail(`The Architect's preview didn't open (${pv.status}): the preview check above proves nothing`);
  const jobAfter = (await import("../src/db")).db.prepare("SELECT description FROM jobs WHERE id = ?").get(ids.jA1) as { description: string };
  if (jobAfter.description !== "CANARY-A01-JOB 100 Main St") fail("A refused change still changed the job");

  /* The page itself starts without a script error (the check-up, 2026-11-17: a line used the permit rule before the page had set it up, and the
     page stopped on "Loading" for everyone; these tests only asked the server). The page is loaded in a simulated browser (jsdom), signed in
     as full access, and opens a company's Home; any error its script throws fails the deploy. */
  { const { JSDOM, VirtualConsole, ResourceLoader } = await import("jsdom");
    const errs: string[] = [], vc = new VirtualConsole();
    vc.on("jsdomError", (e: Error) => { if (!/Not implemented|Could not load (link|img)/i.test(e.message)) errs.push(e.message + (e.stack ? " " + String((e as { detail?: unknown }).detail ?? "").slice(0, 200) : "")); });
    class SiteOnly extends ResourceLoader { fetch(url: string, o: Parameters<ResourceLoader["fetch"]>[1]) { return url.startsWith(BASE) ? super.fetch(url, o) : null; } } // (no Google Fonts from a test)
    const dom = await JSDOM.fromURL(BASE + "/", { runScripts: "dangerously", resources: new SiteOnly(), pretendToBeVisual: true, virtualConsole: vc,
      beforeParse(win: any) {
        win.localStorage.setItem("bobcat-token", tok("admin2"));
        win.fetch = (u: string, o: RequestInit) => fetch(new URL(String(u), BASE), o);
        win.matchMedia = win.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
        win.CSS = win.CSS || { escape: (v: string) => String(v).replace(/[^a-zA-Z0-9_-]/g, (c) => "\\" + c), supports: () => false }; // (not in jsdom; every browser has it)
        for (const k of ["ResizeObserver", "IntersectionObserver", "MutationObserver"]) if (!win[k]) win[k] = class { observe() {} unobserve() {} disconnect() {} };
        win.addEventListener("error", (e: { message?: string }) => errs.push(String(e.message)));
        win.addEventListener("unhandledrejection", (e: { reason?: { message?: string } }) => errs.push("unhandled: " + String(e.reason?.message ?? e.reason)));
      } });
    const win = dom.window as any, wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const shown = () => { const b = win.document.body?.cloneNode(true); if (!b) return ""; b.querySelectorAll("script, style").forEach((x: any) => x.remove()); return String(b.textContent || "").replace(/\s+/g, " "); }; // what's on screen, not the script's own text
    for (let i = 0; i < 40 && !/Choose a company|Needs your attention/.test(shown()); i++) await wait(250);
    if (!/Choose a company|Needs your attention/.test(shown())) fail(`The page didn't get past loading in a browser: ${shown().slice(0, 160)}`);
    const co = [...win.document.querySelectorAll("button, [data-co], .co-card, a")].find((b: any) => /Alpha Co/.test(b.textContent || ""));
    if (co) { co.click(); for (let i = 0; i < 40 && !/Needs your attention|Hours this week/.test(shown()); i++) await wait(250); if (!/Needs your attention|Hours this week/.test(shown())) fail(`A company's Home didn't open in a browser: ${shown().slice(0, 160)}`); }
    else fail(`The page in a browser has no company to open: ${shown().slice(0, 160)}`);
    if (errs.length) fail(`The page's script failed in a browser: ${errs.slice(0, 3).join(" | ").slice(0, 400)}`);
    win.close(); }

  if (fails.length) say(`\nThe server's own messages:\n${serverLog.slice(-40).join("\n")}`);
  say(fails.length ? `\n${fails.length} problem${fails.length === 1 ? "" : "s"}:\n- ${fails.join("\n- ")}` : "All access and Money checks passed.");
  for (const n of notes) say("Note: " + n);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the server still has it open; the OS clears its temp folder */ }
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { say("The test itself broke:", e); process.exit(2); });
