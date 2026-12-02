/* The rulebook test (the owner, 2026-11-12: fix "the same rule written in two or three places").

   Business rules the page and the server share live in ONE file, web/rules.js (the page loads it as window.RULES; the server through
   src/rules.ts). This test fails the deploy when:
     1. a rule from the rulebook shows up written again anywhere else (index.html or the server code), so the copies can't drift apart;
     2. the page stops loading the rulebook before its own script;
     3. a rule stops giving the answers the owner decided (the examples below). A rule changed on purpose: change its example here.
   Run: cd server && npm run test:access   (runs this first, then the access tests; deploy.ps1 runs both) */
import fs from "fs";
import path from "path";
import { RULES } from "../src/rules";

const root = path.join(__dirname, "..");
const fails: string[] = [];
const fail = (m: string) => fails.push(m);
const same = (got: unknown, want: unknown, what: string) => { if (JSON.stringify(got) !== JSON.stringify(want)) fail(`${what}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`); };

/* ---- 1. no copies: a telltale piece of each rule, found anywhere but the rulebook ---- */
const TELLTALE: [string, RegExp][] = [
  ["permit steps (permitStage)", /!\s*p\.submitted\s*&&\s*!\s*p\.issued/],
  ["positions together (combinePositions)", /eff\(p\)\s*===\s*["']company["']\)\s*&&\s*ownCo/],
  ["OQ rank from position (oqRank)", /\/weld\/\.test\(t\)\s*&&\s*\/help\/\.test\(t\)/],
  ["OQ usual Matrix role (oqRoleDefault)", /supt\|superintend\|coordinator\|manager/],
  ["OQ Matrix role names (oqRoleName)", /skilled labor poly/i],
  ["OQ Poly counts Atmos only (oqPolyOnly)", /\^poly distribution\$/],
  ["OQ who needs none (oqNoneFor)", /custom\s*\?\s*!\s*(\w+\.)?req(\.length)?\s*:\s*[\w.]+\(p\)\s*===\s*["']Superintendent["']/],
  ["OQ Fusion tasks (oqFusionTask)", /\/\^F\\d\/i/],
  ["OQ name capitals (oqCap)", /\(de\|del\|la\|las\|los\|y\|van\|von\)/],
  ["foremen's time entry window (entryWindow)", /back\s*===\s*0\s*&&\s*hour\s*<\s*9/],
  ["which jobs take the leak field ticket (ticketFor)", /!\s*\/\^pipeline\$\/i\.test\(/],
  ["the field ticket form (TICKET_FORM)", /k:\s*['"]calledOffTime['"]/],
  ["OSHA recordable treatments (OSHA_TREATMENTS)", /k:\s*['"]sutures['"]/],
  ["incident Safety review choices (INC_REVIEW)", /['"]Probe Rod Contact['"]/],
  ["permit locate over 14 days (permitLocateOld)", /locate_date\s*<\s*\w+\(\s*\w+\s*,\s*-\s*(14|R\.PERMIT_WARN_DAYS)\s*\)/],
  ["kinds of jobs from the description's code (JOB_KIND_RE)", /PER\\s\+FOOT\|MAN\\s\+HOUR\|BID\|HOURLY/],
  ["Per Foot or Neighborhood Replacement tab (perFootTab)", /\(\^\|\[\^a-z\]\)NR\(\?!\[a-z\]\)/],
  ["a weekly update's billed items (pfAmount)", /Repl SL Insertion \(\$\{/],
  ["the 4th Thursday of November (paidHolidays)", /\(\s*11\s*-\s*\w+\s*\)\s*%\s*7/],
  ["permit expiring within 14 days (permitExpiring)", /expires\s*<=\s*\w+\(\s*\w+\s*,\s*(14|R\.PERMIT_WARN_DAYS)\s*\)/],
];
const files: string[] = [path.join(root, "web", "index.html")];
const walk = (d: string) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (/\.(ts|js)$/.test(f.name)) files.push(p); } };
walk(path.join(root, "src"));
for (const f of fs.readdirSync(path.join(root, "web"))) if (/\.js$/.test(f) && f !== "rules.js") files.push(path.join(root, "web", f));
const book = fs.readFileSync(path.join(root, "web", "rules.js"), "utf8");
for (const [name, re] of TELLTALE) {
  if (!re.test(book)) fail(`the rulebook no longer has "${name}" (or this test's telltale for it is out of date)`);
  for (const f of files) {
    const lines = fs.readFileSync(f, "utf8").split("\n");
    lines.forEach((l, i) => { if (re.test(l)) fail(`"${name}" is written again in ${path.relative(root, f)}:${i + 1}; use RULES from web/rules.js instead of a copy`); });
  }
}

/* ---- 2. the page loads the rulebook before its own script ---- */
const page = fs.readFileSync(path.join(root, "web", "index.html"), "utf8"), at = page.indexOf('<script src="/rules.js"></script>'), own = page.indexOf("<script>");
if (at < 0 || own < 0 || at > own) fail('index.html must load <script src="/rules.js"></script> before its own <script>');

/* ---- 3. the rules give the answers the owner decided ---- */
const P = (x: Record<string, unknown>) => RULES.permitStage({ status: "open", ...x });
same(P({}), "need", "a new permit request");
same(P({ submitted: 1 }), "city", "submitted to the city");
same(P({ submitted: 1, issued: 1 }), "locates", "permit issued, no locate ticket yet");
same(P({ submitted: 1, issued: 1, locate_no: "L1" }), "ready", "permit issued and locates called in");
same(P({ no_permit: 1 }), "locates", "locates only (no city permit), no ticket yet");
same(P({ no_permit: 1, locate_no: "L1" }), "ready", "locates only, ticket in");
same(RULES.permitStage({ status: "done", submitted: 1 }), "done", "a finished permit");
same(RULES.permitStage({ status: "cancelled" }), "cancelled", "a cancelled permit");

const pos = (pages: Record<string, "view" | "edit">, limit: string, extra: Record<string, unknown> = {}) => ({ pages, limit, companies: [] as number[], mva: false, ownCo: false, ...extra });
same(RULES.combinePositions([pos({ jobs: "view" }, "company"), pos({ jobs: "edit", oq: "view" }, "own")], 5),
  { pages: { jobs: "edit", oq: "view" }, limit: "company" }, "two positions: Change beats View, the widest whose-data");
same(RULES.combinePositions([pos({ jobs: "view" }, "companies", { companies: [2] }), pos({}, "company")], 5).companies, [2, 5],
  "some companies plus their own company");
same(RULES.combinePositions([pos({ incidents: "view" }, "none", { mva: true }), pos({ incidents: "view" }, "none")], null).mva, undefined,
  "MVA only when every position with Incident Reports is MVA only");

const m = { client: "Atmos", roles: [{ name: "General Labor", items: [{ id: "A1" }, { id: "A2" }, { label: "If leaks" }, { id: "L9" }] }, { name: "Skilled Labor", items: [{ id: "S1" }] }] };
const person = (x: Record<string, unknown>) => ({ list: "Bobcat", title: "", company: "Pipeline", rank: null, pkey: "p1", ...x });
same(RULES.oqReqFor({}, m, person({ title: "General Laborer" })).req, ["A1", "A2"], "a laborer needs the General Labor list up to the extras");
same(RULES.oqReqFor({}, m, person({ title: "Foreman" })).req, ["S1"], "a foreman needs the Skilled list");
same(RULES.oqNoneFor(RULES.oqReqFor({}, m, person({ title: "Superintendent" })), person({ title: "Superintendent" })), true, "a superintendent needs no OQs");
const T = { personTasks: { "Atmos|p1": { add: ["X1"] } } };
same(RULES.oqNoneFor(RULES.oqReqFor(T, m, person({ title: "Superintendent" })), person({ title: "Superintendent" })), false, "a superintendent with a task added for them needs it");
same(RULES.oqReqFor({ rankTasks: { "Atmos|Pipeline|General Labor": ["R1"] } }, m, person({ rank: "LAB" })).req, ["R1"], "a rank's ticked list beats the Matrix role");
same(RULES.oqCustOk(person({ list: "Poly" }), "enterprise"), false, "Poly people count Atmos only");
same(RULES.oqCustOk(person({ list: "Poly" }), "fusion"), true, "Poly people count Fusion");

// a foreman enters this week's time, and last week's until 9:00 AM Central on Monday (the owner, 2026-11-13)
same(RULES.entryWindow("2026-11-13", 10), { from: "2026-11-09", to: "2026-11-15" }, "Friday: this week only");
same(RULES.entryWindow("2026-11-15", 23), { from: "2026-11-09", to: "2026-11-15" }, "Sunday night: still this week");
same(RULES.entryWindow("2026-11-16", 8), { from: "2026-11-09", to: "2026-11-22" }, "Monday 8 AM: last week still open");
same(RULES.entryWindow("2026-11-16", 9), { from: "2026-11-16", to: "2026-11-22" }, "Monday 9 AM: last week closed");
same(RULES.entryOpen("2026-11-08", RULES.entryWindow("2026-11-13", 10)), false, "the week before is closed");
same(RULES.ticketLines({ workType: "regular", leakNo: "123", bore: "yes", boreSoil: "rock", foreman: "" }), [{ g: "Ticket", rows: [["Type of work", "Regular leak"], ["Leak #", "123"]] }, { g: "Bore", rows: [["Bore used?", "Yes"], ["Soil type", "Rock"]] }], "a field ticket's printed lines");
same([RULES.ticketFor("Pipeline"), RULES.ticketFor("Poly Distribution"), RULES.ticketFor(""), RULES.ticketFor(" pipeline ")], [false, true, true, false], "the leak field ticket: never on a Pipeline job");
same([RULES.ticketWhen("leak", { workType: "grade1" }, false), RULES.ticketWhen("reg", { workType: "grade1" }, false), RULES.ticketWhen("staff", {}, false), RULES.ticketWhen("yes:bore", { bore: "yes" }, false)], [true, false, false, true], "when field ticket questions show");
// OSHA recordable or not, 29 CFR 1904.7 (Legal, the owner 2026-11-16): stitches and prescriptions are medical treatment; a tetanus shot,
// bandages and X-rays alone are first aid; the most serious outcome wins
same(RULES.oshaRule({ treatments: ["sutures", "tetanus"] }).says, "other", "stitches + tetanus: recordable (other)");
same(RULES.oshaRule({ treatments: ["rx"] }).says, "other", "a prescription: recordable");
same(RULES.oshaRule({ treatments: ["tetanus", "bandage", "tests"] }).says, "first_aid", "tetanus, bandage, X-ray: first aid");
same(RULES.oshaRule({ treatments: ["sutures"], days_restricted: 3 }).says, "restricted", "restricted days beat treatment");
same(RULES.oshaRule({ treatments: [], days_away: 2, days_restricted: 5 }).says, "days_away", "days away beat restricted");
same(RULES.oshaRule({}).says, "", "nothing known: no answer");
same([RULES.oshaGap({ treatments: ["sutures"], classification: "first_aid" }), RULES.oshaGap({ treatments: ["sutures"], classification: "other" }), RULES.oshaGap({ treatments: ["sutures"], classification: "not_work" }), RULES.oshaGap({ treatments: ["tetanus"], classification: "first_aid" })], [true, false, false, false], "the gap: rule says recordable, marked first aid");
// the Safety review on incident reports (Legal step 3, the owner 2026-11-16): fault and DOT are fixed choices
same([RULES.INC_REVIEW.fault, RULES.INC_REVIEW.dot], [["At-fault", "Non-fault", "Contributory", "Not established", "Not applicable"], ["No", "Yes", "Potential"]], "Safety review: fault and DOT choices");

// permits that need a look (the check-up, 2026-11-17, moved here from the page and the server): 14 days either way
same([RULES.permitLocateOld({ status: "open", locate_date: "2026-11-02" }, "2026-11-17"), RULES.permitLocateOld({ status: "open", locate_date: "2026-11-03" }, "2026-11-17"), RULES.permitLocateOld({ status: "done", locate_date: "2026-10-01" }, "2026-11-17")], [true, false, false], "permit locate over 14 days old");
same([RULES.permitExpiring({ status: "open", expires: "2026-12-01" }, "2026-11-17"), RULES.permitExpiring({ status: "open", expires: "2026-12-02" }, "2026-11-17"), RULES.permitExpiring({ status: "open", expires: "2026-11-01" }, "2026-11-17")], [true, false, true], "permit expires within 14 days (or has)");
// kinds of jobs from the description's code (the user, 2026-11-06); Poly's bid jobs on Project Management are the BID ones (owner, 2026-11-19)
same([["01-D04-00123", "BID - Power Way - Midlothian"], ["01-D04-00123", "01-D04-00123 VAC&BID - Main St"], ["x", "BIDDING Ave"], ["x", "PER FOOT Griggs Ave"], ["x", "Man hour job"]].map(([n, d]) => RULES.jobKindCodes(n, d)),
  [["BID"], ["VAC", "BID"], [], ["PER FOOT"], ["MAN HOUR"]], "job kind codes");
// Per Foot and Neighborhood Replacement tabs (the owner, 2026-11-19: NR in the name = Neighborhood Replacement, same prices) and a weekly update's dollars
same([["01-D06-00003", "PER FOOT - NR 401 AAE Ph. 3 - Terrell, TX"], ["01-D01-00019", "PER FOOT - Major St. - Ft. Worth, TX"], ["x", "PER FOOT - Monroe St"], ["x", "BID - NR 12 - Waco"], ["x", "NR 003L Ph. 13"], ["x", "Phase 13"]].map(([n, d]) => RULES.perFootTab(n, d)),
  ["nr", "pf", "pf", null, "nr", null], "Per Foot / Neighborhood Replacement tab");
{ const prices = { pipe: { "6": { Dirt: 115.46, Rock: 139.52 } }, sl: { Dirt: 2195.87, Rock: 2774.78 }, slIns: { Dirt: 1986.31, Rock: 2347.29 }, plate: 10, tr: null };
  // the template's row: 6" pipe (Rock) x555 = $77433.60 | Repl SL (Rock) x1 = $2774.78 | Steel Plates x2 (plates) x7 (days) = $140.00 -> $80,348.38
  const a = RULES.pfAmount({ soil: "Rock", pipe: [{ size: "6", ft: 555 }], sl: 1, plateDays: 14 }, prices);
  same([a.total, a.items.map((i) => i.label), a.missing], [80348.38, ['6" pipe (Rock)', "Repl SL (Rock)", "Steel Plates"], []], "a weekly update's dollars");
  same(RULES.pfAmount({ soil: "Dirt", pipe: [{ size: "8", ft: 10 }], tr: 2 }, prices).missing, ['8" pipe (Dirt)', "T&R"], "a weekly update item with no price yet"); }
same([RULES.isBidJob("01-D04-00123", "BID - Power Way"), RULES.isBidJob("01-D04-00123", "HOURLY - Power Way"), RULES.jobKindLess("01-D04-00123", "BID - Power Way - Midlothian")], [true, false, "Power Way - Midlothian"], "a bid job and its description");

// paid holidays (the owner, 2026-12-02): Thanksgiving, Christmas Eve, Christmas, New Year's Day; from Thanksgiving 2026; a Saturday or Sunday one isn't paid
same(RULES.paidHolidays(2026), [{ date: "2026-11-26", name: "Thanksgiving" }, { date: "2026-12-24", name: "Christmas Eve" }, { date: "2026-12-25", name: "Christmas" }], "2026: from Thanksgiving on");
same(RULES.paidHolidays(2027).map((h) => h.date), ["2027-01-01", "2027-11-25", "2027-12-24"], "2027: Christmas is a Saturday, not paid");
same(RULES.paidHolidays(2028).map((h) => h.date), ["2028-11-23", "2028-12-25"], "2028: New Year's Day a Saturday, Christmas Eve a Sunday");
same([RULES.paidHoliday("2026-11-26"), RULES.paidHoliday("2025-12-25"), RULES.paidHoliday("2026-11-27"), RULES.HOLIDAY_HOURS], ["Thanksgiving", "", "", 8], "a paid holiday by date");

/* ---- 4. today is Central time (the check-up, 2026-11-17): the server's clock is UTC, so these were TOMORROW from 6 or 7 PM Central on
   (a fixed 6-hour shift is an hour off in summer). "Today" on the server is shared.ts centralToday(). ---- */
{
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith(".ts") ? [path.join(d, e.name)] : []);
  const BAD: [RegExp, string][] = [[/new Date\(\)\.toISOString\(\)\.slice\(0, ?10\)/, "UTC date used as today"], [/Date\.now\(\) - [56] \* 3600e3/, "a fixed 5/6-hour shift used as Central time"], [/date\('now'\)/i, "SQLite's UTC date('now') used as today"]];
  for (const f of walk(path.join(root, "src"))) fs.readFileSync(f, "utf8").split("\n").forEach((line, i) => {
    for (const [re, why] of BAD) if (re.test(line)) fail(`${path.relative(root, f)}:${i + 1}: ${why}; use centralToday() from shared.ts`);
  });
  // and the helper itself: 11:30 PM Central on June 30 (daylight time) and on Dec 31 is still that day
  const ct = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
  same([ct("2026-07-01T04:30:00Z"), ct("2027-01-01T05:30:00Z"), ct("2026-07-01T05:30:00Z")], ["2026-06-30", "2026-12-31", "2026-07-01"], "Central today, evenings and daylight time");
}

if (fails.length) { console.log(`The rulebook test found ${fails.length} problem${fails.length > 1 ? "s" : ""}:`); for (const f of fails) console.log("- " + f); process.exit(1); }
console.log("Rulebook: every shared rule is written once (web/rules.js), the page loads it, and the rules give the decided answers.");
