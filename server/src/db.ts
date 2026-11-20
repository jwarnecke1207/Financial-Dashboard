import { DatabaseSync } from "node:sqlite";
import path from "path";
import fs from "fs";

export const dataDir = process.env.DATA_DIR || path.join(__dirname, "..", "data");
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

export const db = new DatabaseSync(path.join(dataDir, "timeentry.db"));
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");

// One-time schema upgrade: the jobs table originally had a single `name` column.
// It's now `job_number` + `description`. No migration framework exists yet, and no
// production data predates this change, so just drop and let CREATE TABLE below
// rebuild it - time_entries is dropped too since it references job_id by FK.
const jobsColumns = db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[];
if (jobsColumns.length > 0 && !jobsColumns.some((c) => c.name === "job_number")) {
  db.exec("DROP TABLE IF EXISTS time_entries");
  db.exec("DROP TABLE IF EXISTS jobs");
}

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('employee', 'admin')),
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_number TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_jobs_job_number ON jobs(job_number);

  CREATE TABLE IF NOT EXISTS time_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    job_id INTEGER NOT NULL REFERENCES jobs(id),
    date TEXT NOT NULL,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    hours REAL NOT NULL,
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_time_entries_user ON time_entries(user_id);
  CREATE INDEX IF NOT EXISTS idx_time_entries_job ON time_entries(job_id);
  CREATE INDEX IF NOT EXISTS idx_time_entries_date ON time_entries(date);

  CREATE TABLE IF NOT EXISTS favorites (
    user_id INTEGER NOT NULL REFERENCES users(id),
    favorite_user_id INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, favorite_user_id)
  );

  CREATE TABLE IF NOT EXISTS equipment (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS time_entry_equipment (
    time_entry_id INTEGER NOT NULL REFERENCES time_entries(id),
    equipment_id INTEGER NOT NULL REFERENCES equipment(id),
    PRIMARY KEY (time_entry_id, equipment_id)
  );
`);

// Seed the fixed equipment list from the Poly Field Ticket template (column I).
// Idempotent - only inserts names not already present, so re-running is harmless.
const EQUIPMENT_NAMES = [
  "Welding Rig",
  "Haul Truck",
  "Truck w/ Float",
  "Rubber Tire Loader",
  "Backhoe",
  "35 Mini Ex.",
  "315 Excavator",
  "Tapping Trailer",
  "16' Trailer",
  "Dump Truck - 5 yd.",
  "Air Compressor",
  "Big Vac. Truck",
  "Bumper Pull Vac.",
  "Light Plant",
  "Crew Truck w/ Tools",
];
const insertEquipment = db.prepare("INSERT OR IGNORE INTO equipment (name) VALUES (?)");
for (const name of EQUIPMENT_NAMES) {
  insertEquipment.run(name);
}

// time_entries gained `created_by` (who submitted the entry, distinct from user_id -
// whose hours it is, once one employee could log time for another). Backfill existing
// rows so created_by = user_id; this UPDATE is a no-op once every row has a value.
const timeEntryColumns = db.prepare("PRAGMA table_info(time_entries)").all() as { name: string }[];
if (!timeEntryColumns.some((c) => c.name === "created_by")) {
  db.exec("ALTER TABLE time_entries ADD COLUMN created_by INTEGER REFERENCES users(id)");
}
db.exec("UPDATE time_entries SET created_by = user_id WHERE created_by IS NULL");

// Multi-subsidiary support: every user and job belongs to exactly one subsidiary.
// `code` is the short prefix used in job numbers (e.g. "01-D02-00117" -> code "01"),
// which lets job imports auto-detect the right subsidiary with no manual tagging.
// The FK columns below are nullable purely to make this migration safe on existing
// data - application code (routes) requires a subsidiary_id for new rows.
// code is nullable and separately UNIQUE (SQLite allows multiple NULLs in a UNIQUE
// column) - a subsidiary created by hand in the app may not have a known
// job-number-prefix code yet, only one discovered later via importJobs.ts.
db.exec(`
  CREATE TABLE IF NOT EXISTS subsidiaries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT UNIQUE,
    name TEXT NOT NULL UNIQUE,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

const DEFAULT_SUBSIDIARY_CODE = "01";
const DEFAULT_SUBSIDIARY_NAME = "Poly Distribution";
db.prepare("INSERT OR IGNORE INTO subsidiaries (code, name) VALUES (?, ?)").run(
  DEFAULT_SUBSIDIARY_CODE,
  DEFAULT_SUBSIDIARY_NAME
);
const defaultSubsidiaryId = (
  db.prepare("SELECT id FROM subsidiaries WHERE code = ?").get(DEFAULT_SUBSIDIARY_CODE) as { id: number }
).id;
// companies added by name (no job-number code yet); never re-added under another spelling
// OQs: the OQ Department's pages (routes/oq.ts), admins only for now
// Legal (the owner, 2026-11-16): Safety's pages + injury rates (OSHA 300) and corrective actions, only for the logins it's given to (routes/legal.ts)
for (const name of ["Fleet", "Safety", "OQs", "Legal"])
  db.prepare("INSERT INTO subsidiaries (name) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM subsidiaries WHERE name = ? COLLATE NOCASE)").run(name, name);

const usersColumnsForSubsidiary = db.prepare("PRAGMA table_info(users)").all() as { name: string }[];
if (!usersColumnsForSubsidiary.some((c) => c.name === "subsidiary_id")) {
  db.exec("ALTER TABLE users ADD COLUMN subsidiary_id INTEGER REFERENCES subsidiaries(id)");
}
if (!usersColumnsForSubsidiary.some((c) => c.name === "external_id")) {
  db.exec("ALTER TABLE users ADD COLUMN external_id TEXT");
}
db.exec("CREATE INDEX IF NOT EXISTS idx_users_subsidiary ON users(subsidiary_id)");
db.prepare("UPDATE users SET subsidiary_id = ? WHERE subsidiary_id IS NULL").run(defaultSubsidiaryId);

const jobsColumnsForSubsidiary = db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[];
if (!jobsColumnsForSubsidiary.some((c) => c.name === "subsidiary_id")) {
  db.exec("ALTER TABLE jobs ADD COLUMN subsidiary_id INTEGER REFERENCES subsidiaries(id)");
}
db.exec("CREATE INDEX IF NOT EXISTS idx_jobs_subsidiary ON jobs(subsidiary_id)");
db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)");

// Guards against duplicate historical-timesheet imports (re-running the same weekly
// export file, or overlapping weeks, would otherwise double-insert). Wrapped because
// it can fail if genuine duplicates already exist in current data - that's a data
// issue to resolve by hand, not a reason to crash the server on every boot.
try {
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_time_entries_dedupe ON time_entries(user_id, job_id, date, start_time, end_time)"
  );
} catch (err) {
  console.warn(
    "Could not create idx_time_entries_dedupe - likely duplicate (user_id, job_id, date, start_time, end_time) rows already exist:",
    err instanceof Error ? err.message : err
  );
}

// ---- Dashboard additions (company pages, field tickets, superintendent scopes) ----
function addColumn(table: string, column: string, ddl: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}
addColumn("jobs", "contract", "TEXT");
// where the job is, placed by hand on its map (the owner, 2026-11-10: "make it able to drop a pin"); used before the address lookup
addColumn("jobs", "pin_lat", "REAL"); addColumn("jobs", "pin_lon", "REAL"); addColumn("jobs", "pin_by", "TEXT"); addColumn("jobs", "pin_at", "TEXT");
addColumn("jobs", "contact", "TEXT");
addColumn("jobs", "afe", "TEXT");
addColumn("jobs", "cust", "TEXT"); // customer code override; default is the middle part of the job number
addColumn("jobs", "status", "TEXT");
addColumn("jobs", "notes", "TEXT");
db.exec(`CREATE TABLE IF NOT EXISTS lineup_sections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,              -- the day of the lineup
  area TEXT NOT NULL DEFAULT '',   -- D01, D02, DRL...
  sort INTEGER NOT NULL DEFAULT 0,
  supers TEXT NOT NULL DEFAULT '[]',   -- [{name, cell}] the area's superintendents
  crews TEXT NOT NULL DEFAULT '[]',    -- [{lv, foreman, cell, address, city, leak, proj, fcc, desc, date, newLeak}]
  updated_by TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
db.exec("CREATE INDEX IF NOT EXISTS idx_lineup_sections_date ON lineup_sections(date)");
db.exec(`CREATE TABLE IF NOT EXISTS lineup_bore (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  week TEXT NOT NULL,              -- Monday of the week
  name TEXT NOT NULL DEFAULT '',   -- e.g. Crew 1 - Oscar - DW AT-32
  sort INTEGER NOT NULL DEFAULT 0,
  cells TEXT NOT NULL DEFAULT '[]',    -- 6 rows (Projects, Leak 1-5) x 6 days (Mon-Sat)
  updated_by TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
db.exec(`CREATE TABLE IF NOT EXISTS dup_dismissed (
  a INTEGER NOT NULL, b INTEGER NOT NULL,   -- two employee ids (a < b) someone checked and marked as two different people
  by TEXT, at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (a, b)
)`);
db.exec(`CREATE TABLE IF NOT EXISTS crew_defs (
  code TEXT PRIMARY KEY,           -- the crew name from the lineup's LV # column, e.g. BC37
  area TEXT,                       -- D01, D02... from the lineup
  foreman_name TEXT NOT NULL,      -- as written in the lineup
  user_id INTEGER,                 -- the employee that foreman is (matched by name, or set by an admin)
  sort INTEGER NOT NULL DEFAULT 0
)`);
db.exec(`CREATE TABLE IF NOT EXISTS crew_moves (
  week TEXT NOT NULL,              -- Monday of the week the move applies to
  user_id INTEGER NOT NULL,
  crew_key TEXT NOT NULL,          -- the crew's foreman id as found automatically, or 'none' for not in a crew
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (week, user_id)
)`);
db.exec(`CREATE TABLE IF NOT EXISTS crew_names (
  key TEXT PRIMARY KEY,            -- the id of the crew's anchor person (its foreman), so a crew keeps its name from week to week
  name TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
addColumn("jobs", "closed_at", "TEXT");
addColumn("users", "access", "TEXT");
addColumn("users", "own_co", "INTEGER");
addColumn("users", "full_cos", "TEXT"); // full access in these companies only: [subsidiary ids] (the owner, 2026-11-09: "Full access is given on a company by company basis")
addColumn("users", "co_grants", "TEXT"); // access in other companies: [{c: subsidiary id, pages}] (the owner, 2026-11-09) // a project manager held to their own company (the owner, 2026-11-09)
addColumn("users", "merged_into", "INTEGER"); // set when this record was merged into another (the same person twice); the record is kept, turned off
db.exec(`CREATE TABLE IF NOT EXISTS employee_merges (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kept INTEGER NOT NULL, removed INTEGER NOT NULL, removed_name TEXT, removed_ext TEXT,
  moved INTEGER, dropped INTEGER, by TEXT, at TEXT NOT NULL DEFAULT (datetime('now'))
)`); // pages this login can view or change, and its data limit (see access.ts); NULL = as before // when an admin closed (archived) the job
addColumn("jobs", "closed_by", "TEXT");
addColumn("jobs", "opened", "TEXT"); // the day the job was really made (YYYY-MM-DD), from the jobs file (zzDateCreated / Date Created)
addColumn("users", "rank", "TEXT");
addColumn("users", "home_tiles", "TEXT");
addColumn("users", "theme", "TEXT"); // Light/Dark/Auto picked on the Edit button, kept on the login so every device opens that way (dash.ts /me/theme); NULL = never picked
addColumn("users", "tile_prefs", "TEXT"); // each page's tiles as the person arranged them: {"<page>#<row>": {order, hidden}} (dash.ts /me/tile-prefs)
addColumn("users", "home_att_off", "INTEGER"); // 1: the Daily time entry card on Home is turned off for this (every-company) login // the tiles a person picked for their Home (JSON list of tile ids; NULL = the standard ones)
// A job position that carries a named level of access. "PM" = project manager: an admin login with a project-manager label.
addColumn("users", "position", "TEXT");
// When the person started (from the HR export).
addColumn("users", "start_date", "TEXT");
addColumn("time_entries", "rank", "TEXT");
addColumn("time_entries", "block", "INTEGER");
addColumn("time_entries", "ticket_id", "INTEGER");
addColumn("time_entries", "source", "TEXT"); // 'import' for loaded history, NULL for entries made in the app

db.exec(`
  CREATE TABLE IF NOT EXISTS customers (
    code TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    contact TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    hint TEXT
  );

  CREATE TABLE IF NOT EXISTS tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER REFERENCES jobs(id),
    date TEXT NOT NULL,
    start_min INTEGER,
    end_min INTEGER,
    crew TEXT NOT NULL DEFAULT '[]',
    data TEXT NOT NULL DEFAULT '{}',
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- A superintendent is an employee login limited to one company and a list of job codes
  -- (the middle part of the job number, e.g. D04 in 01-D04-00123). Empty codes = whole company.
  CREATE TABLE IF NOT EXISTS scopes (
    user_id INTEGER PRIMARY KEY REFERENCES users(id),
    subsidiary_id INTEGER NOT NULL REFERENCES subsidiaries(id),
    codes TEXT NOT NULL DEFAULT '[]'
  );

  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

  -- a copy of every time entry an admin deletes, so a mistake can be put back
  CREATE TABLE IF NOT EXISTS deleted_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_id INTEGER NOT NULL,
    snapshot TEXT NOT NULL,
    deleted_by TEXT,
    deleted_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
db.exec("CREATE INDEX IF NOT EXISTS idx_time_entries_source ON time_entries(source)");

// Job costing: the latest NetSuite "Job Profit" report, uploaded by an admin (replaced on every upload).
db.exec(`
  CREATE TABLE IF NOT EXISTS job_costs (
    project_number TEXT PRIMARY KEY,
    description TEXT NOT NULL DEFAULT '',
    last_update TEXT,
    revenue REAL NOT NULL DEFAULT 0,
    costs REAL NOT NULL DEFAULT 0,
    profit REAL NOT NULL DEFAULT 0,
    manager TEXT NOT NULL DEFAULT '',
    work_order TEXT NOT NULL DEFAULT '',
    department TEXT NOT NULL DEFAULT '',
    inactive INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT '',
    class TEXT NOT NULL DEFAULT '',
    company TEXT NOT NULL DEFAULT ''
  );
`);

// Weekly billing checklist: which jobs have been billed for which week (week = the Monday that starts it).
db.exec(`
  CREATE TABLE IF NOT EXISTS billing_marks (
    week TEXT NOT NULL,
    job_number TEXT NOT NULL,
    marked_by TEXT NOT NULL DEFAULT '',
    marked_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (week, job_number)
  );
`);

// Poly Distribution only owns jobs in these areas (the code inside the job number, e.g. D04 in 01-D04-00123).
// Everything else that was filed under Poly belongs to Pipeline. Runs once; later jobs follow the same rule in the importers.
export const POLY_AREAS = new Set(["ATD", "D01", "D02", "D03", "D04", "D05", "D06", "DRL", "FTW", "NCH"]);
export const jobArea = (jobNumber: string, override?: string | null) => {
  if (override) return override.toUpperCase();
  const p = jobNumber.split("-");
  return (p.length >= 3 && /^\d+$/.test(p[0]) ? p[1] : p[0]).toUpperCase();
};

// Jobs an admin has switched out of the job-costing calculations. Kept separately so a new NetSuite upload does not clear it.
db.exec(`
  CREATE TABLE IF NOT EXISTS cost_exclusions (
    project_number TEXT PRIMARY KEY,
    marked_by TEXT NOT NULL DEFAULT '',
    marked_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Per diem: rules by job area code or by words in the job name, a welder rate, and one-off amounts entered by an admin.
db.exec(`
  CREATE TABLE IF NOT EXISTS per_diem_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('area', 'text')),
    pattern TEXT NOT NULL,
    amount REAL NOT NULL
  );
  CREATE TABLE IF NOT EXISTS per_diem_extra (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    date TEXT NOT NULL,
    amount REAL NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'per_diem_seeded'").get()) {
  const ins = db.prepare("INSERT INTO per_diem_rules (kind, pattern, amount) VALUES (?, ?, ?)");
  ins.run("area", "ATM", 140);
  for (const w of ["Longview", "Whitehouse", "White House", "Tyler", "Chapel Hill", "Waco", "Gladewater"]) ins.run("text", w, 120);
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('per_diem_welder', ?)").run(JSON.stringify({ amount: 50, ranks: ["WR"] }));
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('per_diem_seeded', datetime('now'))").run();
}

// Payroll additions: one-off amounts can be a Per Diem or a Welders Rig Reimbursement, and an employee can have a standing daily per diem.
addColumn("per_diem_extra", "pay_type", "TEXT NOT NULL DEFAULT 'Per Diem'");
db.exec(`
  CREATE TABLE IF NOT EXISTS per_diem_standing (
    user_id INTEGER PRIMARY KEY REFERENCES users(id),
    amount REAL NOT NULL
  );
`);

// Standing daily per diem: an extra amount paid every day the person works (shown as its own Per Diem line). "always" pays it
// every weekday even with no time entered; job_number is the job it is shown on when there is no time that day.
addColumn("per_diem_standing", "always", "INTEGER NOT NULL DEFAULT 0");
addColumn("per_diem_standing", "job_number", "TEXT");

// Corrections from the Payroll page keep the original times so nothing is lost.
addColumn("time_entries", "orig_start", "TEXT");
addColumn("time_entries", "orig_end", "TEXT");
addColumn("time_entries", "orig_hours", "REAL");
addColumn("time_entries", "edited_by", "TEXT");
addColumn("time_entries", "edited_at", "TEXT");
addColumn("time_entries", "orig_job_id", "INTEGER");
addColumn("time_entries", "orig_date", "TEXT"); // the date it had before it was moved on Payroll / Payroll Approval (2026-11-09)

// Special payroll areas that cut across the job areas: a named list of employees (Drilling) or everyone with a rank (Welders).
// Their time still shows in the area of each job, and also under their own area.
db.exec(`
  CREATE TABLE IF NOT EXISTS pay_groups (code TEXT PRIMARY KEY, name TEXT NOT NULL, rank TEXT);
  CREATE TABLE IF NOT EXISTS pay_group_members (code TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id), PRIMARY KEY (code, user_id));
`);
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'pay_groups_seeded'").get()) {
  db.prepare("INSERT OR IGNORE INTO pay_groups (code, name, rank) VALUES ('DRL', 'Drilling', NULL)").run();
  db.prepare("INSERT OR IGNORE INTO pay_groups (code, name, rank) VALUES ('WR', 'Welders', 'WR')").run();
  const addMember = db.prepare("INSERT OR IGNORE INTO pay_group_members (code, user_id) SELECT 'DRL', id FROM users WHERE external_id = ?");
  for (const no of ["4799", "4158", "4877", "4773", "4560", "4663", "4157", "4559", "4876", "4459"]) addMember.run(no);
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('pay_groups_seeded', datetime('now'))").run();
}

// Notes that come with an imported time file: a row with a job, a day and notes but no employee. They are shown on that job's time entries
// (same day, or else the same week). entered_by is who typed the time in (zzCreatedby in the old system's export).
addColumn("time_entries", "entered_by", "TEXT");
db.exec(`
  CREATE TABLE IF NOT EXISTS entry_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL REFERENCES jobs(id),
    date TEXT NOT NULL, week_of TEXT, start_time TEXT, end_time TEXT, hours REAL,
    notes TEXT NOT NULL, created_by TEXT, created_src TEXT,
    added_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS ux_entry_notes ON entry_notes(job_id, date, IFNULL(start_time, ''), IFNULL(end_time, ''), notes);
  CREATE INDEX IF NOT EXISTS idx_entry_notes_date ON entry_notes(date);
`);

// Files kept with a job (invoices and such). The files themselves are on the data volume; see routes/jobFiles.ts.
db.exec(`
  CREATE TABLE IF NOT EXISTS job_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL REFERENCES jobs(id),
    name TEXT NOT NULL, stored TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'Other', description TEXT,
    size INTEGER NOT NULL, uploaded_by TEXT, uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
    removed_at TEXT, removed_by TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_job_files_job ON job_files(job_id);
`);

// Permits: one row per job (an address) from the Atmos permit tracker, followed from the request to the cut sheet. See routes/permits.ts.
db.exec(`
  CREATE TABLE IF NOT EXISTS permits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL DEFAULT '',          -- the street address made comparable (addr.ts), to find the same job again
    area TEXT NOT NULL DEFAULT '',         -- D01, D02... (who works it)
    list TEXT NOT NULL DEFAULT '',         -- '' (regular), Project, Bore, Grade 1
    kind TEXT NOT NULL DEFAULT '',         -- Leak, Cathodic Protection, Copper Service...
    address TEXT NOT NULL DEFAULT '', city TEXT NOT NULL DEFAULT '',
    fcc TEXT NOT NULL DEFAULT '',          -- the Atmos field coordinator who sent it
    job_no TEXT NOT NULL DEFAULT '',       -- Atmos job #, e.g. 01-D04-00961
    req_date TEXT NOT NULL DEFAULT '',     -- when it came in
    submitted INTEGER NOT NULL DEFAULT 0, issued INTEGER NOT NULL DEFAULT 0,
    permit_no TEXT NOT NULL DEFAULT '', issued_date TEXT NOT NULL DEFAULT '', expires TEXT NOT NULL DEFAULT '',
    locate_no TEXT NOT NULL DEFAULT '', locate_date TEXT NOT NULL DEFAULT '', city_locates TEXT NOT NULL DEFAULT '',
    tcp_drawn TEXT NOT NULL DEFAULT '', tcp_used TEXT NOT NULL DEFAULT '', tcp_closure TEXT NOT NULL DEFAULT '',
    tcp_on TEXT NOT NULL DEFAULT '', tcp_off TEXT NOT NULL DEFAULT '',
    cut TEXT NOT NULL DEFAULT '',          -- pavement cut: Yes / No
    cut_sheet INTEGER NOT NULL DEFAULT 0, cut_sheet_date TEXT NOT NULL DEFAULT '',
    sent_to TEXT NOT NULL DEFAULT '',      -- Boardwalk / Driver
    rush INTEGER NOT NULL DEFAULT 0,       -- expedite
    contact TEXT NOT NULL DEFAULT '',      -- the superintendent
    assignee TEXT NOT NULL DEFAULT '',     -- who in the office is on it
    action TEXT NOT NULL DEFAULT '', status_note TEXT NOT NULL DEFAULT '', tag TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open',   -- open, done, cancelled
    done_at TEXT, sources TEXT NOT NULL DEFAULT '', entered_by TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_by TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_permits_key ON permits(key);
  CREATE TABLE IF NOT EXISTS fcc_contacts (name TEXT PRIMARY KEY, phone TEXT, email TEXT, office TEXT);
`);
addColumn("permits", "area_guess", "INTEGER NOT NULL DEFAULT 0"); // 1: the area was filled in from the city when the workbook was loaded; cleared when someone saves the permit
// Permit requests sent in by superintendents (routes/permitRequests.ts): who asked, when, by when it's needed; reviewed = 0 until the office has seen it.
addColumn("permits", "req_by", "TEXT");
addColumn("permits", "req_by_id", "INTEGER");
addColumn("permits", "req_emp", "TEXT");
addColumn("permits", "req_at", "TEXT");
addColumn("permits", "need_by", "TEXT NOT NULL DEFAULT ''");
addColumn("permits", "leak_no", "TEXT NOT NULL DEFAULT ''");
addColumn("permits", "no_permit", "INTEGER NOT NULL DEFAULT 0"); // 1: only locates needed, no city permit (the leak sheet's Locates box, 2026-11-12): starts at Needs locates
addColumn("permits", "reviewed", "INTEGER NOT NULL DEFAULT 1");

// Document inbox: PDFs that came in by email (or were dropped on the Document Inbox page), read and filed by the inbox agent (agent/inbox.ts).
db.exec(`
  CREATE TABLE IF NOT EXISTS inbox_docs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    msg_id TEXT,                          -- the email's Message-ID (one email can carry several PDFs)
    from_addr TEXT, subject TEXT, received_at TEXT,
    name TEXT NOT NULL, stored TEXT NOT NULL, size INTEGER NOT NULL, sha TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'other',   -- invoice, permit, other
    status TEXT NOT NULL DEFAULT 'review',-- filed, review, ignored
    data TEXT,                            -- what was read from it (JSON)
    note TEXT,                            -- why it went to review, or what filing it did
    job_id INTEGER, permit_id INTEGER,
    filed_by TEXT, filed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_inbox_status ON inbox_docs(status);
  CREATE UNIQUE INDEX IF NOT EXISTS ux_inbox_sha ON inbox_docs(sha);
  -- invoices we sent (billing), one row per job on the invoice; adds to the job's revenue until the next NetSuite report has it
  CREATE TABLE IF NOT EXISTS invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_id INTEGER, job_number TEXT NOT NULL, invoice_no TEXT NOT NULL DEFAULT '', invoice_date TEXT NOT NULL DEFAULT '',
    amount REAL NOT NULL DEFAULT 0, customer TEXT NOT NULL DEFAULT '', period_from TEXT NOT NULL DEFAULT '', period_to TEXT NOT NULL DEFAULT '',
    weeks TEXT NOT NULL DEFAULT '[]',     -- billing weeks this invoice marked billed
    created_by TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), removed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_invoices_job ON invoices(job_number);
`);
addColumn("job_files", "doc_id", "INTEGER"); // the inbox document a filed PDF came from
addColumn("users", "isn", "TEXT"); // their ISN # (isnSync.ts: from the OQs page by employee number; owner 2026-11-13)
addColumn("job_files", "ticket_file_id", "INTEGER"); // a field ticket's photo, copied into its job's Files (owner, 2026-11-13)
// Deleting an inbox document moves it to Deleted (status 'deleted'); the PDF is kept and it can be restored.
addColumn("inbox_docs", "deleted_by", "TEXT");
addColumn("inbox_docs", "deleted_at", "TEXT");
addColumn("inbox_docs", "prev_status", "TEXT");

// The areas a person works in or runs (D01, D04, DRL...), comma separated. A superintendent's areas decide which Lineup sections,
// permits and permit requests are theirs (with their job codes and the Lineup). Set on the Employees page by an office login.
addColumn("users", "areas", "TEXT NOT NULL DEFAULT ''");

// Each update of the team from a file, with what it changed, so the last one can be reverted (routes/importTime.ts).
db.exec(`
  CREATE TABLE IF NOT EXISTS team_imports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL DEFAULT (datetime('now')), by TEXT, file TEXT,
    summary TEXT NOT NULL DEFAULT '{}',     -- updated / added / turned off counts
    snapshot TEXT NOT NULL DEFAULT '{}',    -- {changed: [{id, before}], turnedOff: [ids], added: [ids]}
    reverted_at TEXT, reverted_by TEXT
  );
`);

// The day someone was dismissed (their employee file says Dismissed, or someone marked them so). A dismissed person is turned off
// (active = 0): kept on the Employees page, never offered for time entry, and left out of the people lists.
addColumn("users", "dismissed_at", "TEXT");

// The Home screen a person opens to: '' (picked from their access), general, permits, billing or field. Set on Logins, or by them on Home.
addColumn("users", "home", "TEXT NOT NULL DEFAULT ''");

// Payroll approval (routes/approval.ts): a 0 for a day someone didn't work, and each area's approved weeks.
db.exec(`
  CREATE TABLE IF NOT EXISTS day_marks (
    user_id INTEGER NOT NULL, date TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT 'Off',      -- Off, Rain day, Sick, No show, Vacation, Holiday, Other
    created_by TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, date)
  );
  CREATE INDEX IF NOT EXISTS idx_day_marks_date ON day_marks(date);
  CREATE TABLE IF NOT EXISTS payroll_approvals (
    area TEXT NOT NULL, week TEXT NOT NULL,   -- the job-number area (D04) and the Monday of the week
    approved_by TEXT, approved_by_id INTEGER, approved_at TEXT,
    fingerprint TEXT NOT NULL,                -- the week's time and 0s when approved: any change after that undoes the approval
    PRIMARY KEY (area, week)
  );
`);

// Time import: employees in a time file the office matched by hand to someone already in the app (routes/importTime.ts).
// file_key is "#<employee number>" or "n:<name in lower case>" when the file has no number. Used again on every later import.
db.exec(`
  CREATE TABLE IF NOT EXISTS import_matches (
    file_key TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    file_name TEXT,
    created_by TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Backups (routes/backup.ts): each one made, by the Download backup button or the nightly copy on the office PC.
db.exec(`
  CREATE TABLE IF NOT EXISTS backup_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    kind TEXT NOT NULL,            -- 'download' or 'nightly'
    by_name TEXT,
    bytes INTEGER, files INTEGER,
    ok INTEGER NOT NULL DEFAULT 0, -- 1 when the whole zip went out
    note TEXT
  );
`);

// Find duplicates (routes/timeDupes.ts): groups someone marked "not a duplicate", and deleted time put back from its kept copy.
db.exec(`
  CREATE TABLE IF NOT EXISTS time_dupe_ok (
    key TEXT PRIMARY KEY,          -- 's:<entry ids>' (one person's overlapping entries) or 'n:<user id>-<user id>' (two people, not the same person)
    by_name TEXT, at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
addColumn("deleted_entries", "restored_at", "TEXT");
addColumn("deleted_entries", "restored_by", "TEXT");

// Salaried employees (an Employees checkbox, office logins): not on Payroll Approval, so their days never block a week (routes/approval.ts).
addColumn("users", "salaried", "INTEGER NOT NULL DEFAULT 0");

// Time file imports (routes/importTime.ts), so the last one can be shown on Payroll and reverted: what it added and moved.
db.exec(`
  CREATE TABLE IF NOT EXISTS time_imports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL DEFAULT (datetime('now')), by TEXT, file TEXT,
    date_from TEXT, date_to TEXT,
    summary TEXT NOT NULL DEFAULT '{}',   -- {added, moved, notesAdded, newJobs, newEmployees, backfilled}
    snapshot TEXT NOT NULL DEFAULT '{}',  -- {added: [entry ids], moved: [[entry id, user id before]], notes: [note ids], users: [people it created]}
    reverted_at TEXT, reverted_by TEXT
  );
`);

// Fleet (routes/fleet.ts): company assets loaded from Tenna exports. One row per asset (keyed by its Tenna asset number, the part of
// "1-0005 - 2024 Chevy Silverado..." before " - "), who has had it (the Assignee History report), and its registration, inspection,
// cab card and permit expirations (the Registrations report). Loading a report adds and updates; nothing is deleted.
db.exec(`
  CREATE TABLE IF NOT EXISTS fleet_assets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ref TEXT NOT NULL UNIQUE,      -- asset number: 1-0005, 2-0224A, 1-2535 50-3
    name TEXT NOT NULL,            -- Tenna's full asset reference
    designation TEXT, status TEXT, -- Owned / Disposed; In Use, Available, Sold, Lease Returned...
    category TEXT, sub1 TEXT, sub2 TEXT,
    org_sub TEXT, org_div TEXT, org_dept TEXT, -- Tenna's subsidiary, division (superintendents), department (crew)
    plate TEXT, site TEXT, driver_label TEXT,  -- driver_label: CDL Driver, NONCDL Driver...
    emp_no TEXT, emp_name TEXT, emp_title TEXT, assigned_at TEXT, -- who has it now (Tenna's name; the dashboard's name is looked up by emp_no)
    notes TEXT,
    seen_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS fleet_assignments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    asset_id INTEGER NOT NULL REFERENCES fleet_assets(id),
    emp_no TEXT NOT NULL DEFAULT '', emp_name TEXT, emp_title TEXT, emp_sub TEXT, emp_div TEXT, emp_dept TEXT,
    start_at TEXT NOT NULL, end_at TEXT,   -- 2026-04-10 11:18; end_at NULL: still has it
    UNIQUE (asset_id, emp_no, start_at)
  );
  CREATE INDEX IF NOT EXISTS fleet_assignments_emp ON fleet_assignments (emp_no);
  CREATE TABLE IF NOT EXISTS fleet_docs (
    asset_id INTEGER NOT NULL REFERENCES fleet_assets(id),
    title TEXT NOT NULL,           -- Registration, Inspection, Cab Card, Annual Permit, Weight Permit
    expires TEXT,                  -- 2026-11-30
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (asset_id, title)
  );
  CREATE TABLE IF NOT EXISTS fleet_imports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL DEFAULT (datetime('now')), by TEXT, file TEXT, kind TEXT,
    summary TEXT NOT NULL DEFAULT '{}'
  );
`);

// Fleet permits and cab cards (routes/fleet.ts): what Tenna's report doesn't have (permit #, state, max weight, notes) and copies of the
// documents (files in <data folder>/fleet-files/<asset id>/; a removed copy is hidden and moved to _removed, not erased). A document the
// office adds by hand is marked source 'office'; Tenna's reports never remove one.
addColumn("fleet_docs", "source", "TEXT NOT NULL DEFAULT 'tenna'");
addColumn("fleet_docs", "added_by", "TEXT");
db.exec(`
  CREATE TABLE IF NOT EXISTS fleet_doc_info (
    asset_id INTEGER NOT NULL REFERENCES fleet_assets(id),
    title TEXT NOT NULL,
    permit_no TEXT, state TEXT, max_weight TEXT, notes TEXT,
    updated_by TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (asset_id, title)
  );
  CREATE TABLE IF NOT EXISTS fleet_doc_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    asset_id INTEGER NOT NULL REFERENCES fleet_assets(id),
    title TEXT NOT NULL,
    name TEXT NOT NULL, stored TEXT NOT NULL, size INTEGER NOT NULL,
    uploaded_by TEXT, uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
    removed_at TEXT, removed_by TEXT
  );
`);
// Tenna titles typed two ways, put under one (the import does the same from now on)
for (const [from, to] of [["Annual Pemit", "Annual Permit"], ["Waranty", "Warranty"]]) db.prepare("UPDATE OR IGNORE fleet_docs SET title = ? WHERE title = ?").run(to, from);

// Incident reports (routes/incidents.ts): the Safety department's First Call for Incident/Accident Reporting form, one row per report,
// with its documents (police and MVA reports, claim papers, photos) in <data folder>/incident-files/<report id>/. Nothing is erased:
// a report can be closed or voided, and a removed document moves to _removed.
db.exec(`
  CREATE TABLE IF NOT EXISTS incidents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    status TEXT NOT NULL DEFAULT 'open',            -- open, closed, void
    date_reported TEXT, job_no TEXT, customer TEXT, job_name TEXT, county_state TEXT,
    highway TEXT,                                   -- MVA only
    completed_by TEXT, reported_to_safety TEXT,     -- 2026-01-07T15:35
    medical_needed TEXT, medical_where TEXT,        -- yes / no / ''
    classes TEXT NOT NULL DEFAULT '[]',             -- ["PD", "ED", ...] the boxes ticked on the form
    damage_desc TEXT,
    emp_no TEXT, emp_name TEXT, emp_position TEXT, exp_bobcat TEXT, exp_industry TEXT,
    incident_date TEXT, incident_time TEXT,
    other_personnel TEXT, yard_location TEXT,
    super_notified TEXT, foreman_reporting TEXT, foreman_present TEXT, supervisor_on_duty TEXT,
    customer_notified TEXT, customer_rep TEXT,
    ua_collected TEXT,
    description TEXT,
    asset_ref TEXT,                                 -- the Fleet # involved, if any
    follow_up TEXT,                                 -- the safety department's notes after the first call
    created_by TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_by TEXT, updated_at TEXT,
    closed_by TEXT, closed_at TEXT
  );
  CREATE TABLE IF NOT EXISTS incident_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id INTEGER NOT NULL REFERENCES incidents(id),
    name TEXT NOT NULL, stored TEXT NOT NULL, size INTEGER NOT NULL, category TEXT,
    uploaded_by TEXT, uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
    removed_at TEXT, removed_by TEXT
  );
`);
// The current First Call form (from fall 2026) asks more than the first version: ambulance and 3rd-party medical, ISN #, GPS, another
// employee involved, 811 / dig-up #, vehicle, trailer and equipment IDs, towing, why no UA, product release, and the 3rd-party vehicle and
// contractor. Yes/no questions are "yes", "no", "na" or "". source_folder: the incident folder a report was loaded from.
for (const c of ["location", "gps", "isn_no", "other_involved", "other_name", "ticket_811", "dig_up_no", "vehicle_id", "trailer_id", "equipment_id", "vehicle_towed",
  "ambulance_emp", "med_3p_vehicle", "ambulance_3p_vehicle", "med_3p_contractor", "ambulance_3p_contractor", "ua_why_not",
  "pipe_diameter", "pipe_depth", "located_marked", "release_duration", "dig_method",
  "tp_vehicle_plate", "tp_trailer_plate", "tp_dashcam", "tp_towed", "tp_insurance", "tp_witnesses",
  "tc_vehicle_plate", "tc_trailer_plate", "tc_dashcam", "tc_towed", "tc_insurance", "tc_witnesses", "source_folder"]) addColumn("incidents", c, "TEXT");

// Sign-in security (src/mfa.ts, routes/auth.ts): every login uses a code from an authenticator app after the password. mfa_secret is the
// authenticator key, encrypted with a key made from JWT_SECRET; mfa_pending holds a new key until its first code is entered; mfa_backup_hashes
// are the one-time backup codes (SHA-256, never readable); mfa_version goes up when an admin resets MFA, which ends every "remembered device".
// failed_logins / locked_until: 5 wrong passwords or codes lock the login for 15 minutes. login_attempts logs every try.
for (const [c, d] of [["mfa_secret", "TEXT"], ["mfa_pending", "TEXT"], ["mfa_on", "INTEGER NOT NULL DEFAULT 0"], ["mfa_at", "TEXT"], ["mfa_last_step", "INTEGER NOT NULL DEFAULT 0"],
  ["mfa_backup_hashes", "TEXT"], ["mfa_version", "INTEGER NOT NULL DEFAULT 0"], ["failed_logins", "INTEGER NOT NULL DEFAULT 0"], ["locked_until", "TEXT"]] as const) addColumn("users", c, d);
// Sign in with Microsoft (routes/auth.ts): ms_email is the work email of the Microsoft account linked to the login (set on Logins); ms_only turns
// the username and password off, so the login only opens through Microsoft (disabling the Microsoft account then shuts them out)
addColumn("users", "ms_email", "TEXT");
// a login turned off on Logins: they can't sign in (password or Microsoft) and are signed out, but stay an employee (active is the employee's
// own status, dismissed on Employees, which also takes them off time entry, crews and payroll)
addColumn("users", "login_off", "INTEGER NOT NULL DEFAULT 0");
addColumn("users", "login_off_by", "TEXT");
addColumn("users", "login_off_at", "TEXT");
addColumn("users", "ms_only", "INTEGER NOT NULL DEFAULT 0");
addColumn("users", "architect", "INTEGER NOT NULL DEFAULT 0"); // the Architect: the only login that opens Logins (access.ts isArchitect); set by code only
addColumn("users", "tokens_after", "INTEGER");
// everyone picks a new password (the owner, 2026-11-20: "if i need to change everyone's password at once"): set by the Architect's button on Logins
// (dash.ts /logins/new-passwords); while it's on, the login answers only /dash/me and /dash/me/password (auth.ts requireAuth) until they pick one
addColumn("users", "pw_change", "INTEGER NOT NULL DEFAULT 0");
addColumn("users", "pw_change_at", "TEXT");
addColumn("users", "pw_changed_at", "TEXT"); // sign-ins made before this (unix seconds) no longer work: set on a password or two-step reset (auth.ts endSignIns)
// Positions (access.ts, the Logins page): page boxes shared by everyone in the position; user_positions are the ones a login is in
// (one or more). users.access_pos held a single one before 2026-11-04 and is no longer used.
db.exec(`CREATE TABLE IF NOT EXISTS access_positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  access TEXT NOT NULL,          -- {pages, limit, companies, mva}, the same shape as users.access
  home TEXT NOT NULL DEFAULT '', -- the Home screen for people in it who haven't picked their own
  sort INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
db.exec(`CREATE TABLE IF NOT EXISTS user_positions (
  user_id INTEGER NOT NULL REFERENCES users(id),
  pos_id INTEGER NOT NULL REFERENCES access_positions(id),
  PRIMARY KEY (user_id, pos_id)
)`);
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_ms_email ON users(lower(ms_email)) WHERE ms_email IS NOT NULL AND ms_email <> '' AND merged_into IS NULL");
db.exec(`
  CREATE TABLE IF NOT EXISTS login_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    username TEXT, user_id INTEGER,
    ok INTEGER NOT NULL DEFAULT 0,
    what TEXT,                     -- password, code, backup code, remembered device, setup, Microsoft; or why it failed
    ip TEXT, client TEXT
  );
  CREATE INDEX IF NOT EXISTS login_attempts_at ON login_attempts (at);
`);
// Product release (incident reports): "Was there a product release?" yes / no. Reports saved before the question count as yes when their
// release details are filled in (pipe size, depth or how long the release was).
addColumn("incidents", "product_release", "TEXT");
addColumn("incidents", "line_marked", "TEXT"); // Product release: "Line marked?" yes / no, and the depth of cover in feet (the owner, 2026-11-16)
addColumn("incidents", "cover_depth", "TEXT");
// the Safety review (the owner, 2026-11-16, Legal step 3): division, event type, cause, fault (+ a note), DOT recordable, police / case #, evidence
// held; register_ref = the safety workbook's incident register Ref it was matched to or loaded from (set by the loader only, routes/legal.ts)
for (const c of ["division", "event_type", "cause", "fault", "fault_note", "dot_recordable", "police_no", "evidence_hold", "register_ref"]) addColumn("incidents", c, "TEXT");
db.prepare(`UPDATE incidents SET product_release = 'yes' WHERE product_release IS NULL AND (
  (COALESCE(pipe_diameter, '') <> '' AND lower(pipe_diameter) NOT IN ('n/a', 'na', 'none', 'no', '0')) OR (COALESCE(pipe_depth, '') <> '' AND lower(pipe_depth) NOT IN ('n/a', 'na', 'none', 'no', '0'))
  OR (COALESCE(release_duration, '') <> '' AND lower(release_duration) NOT IN ('n/a', 'na', 'none', 'no', '0')))`).run();

// Daily safety audits (routes/audits.ts): the Daily Safety Inspection Form, one row per inspection. items holds each item's mark and comment
// (src/auditForm.ts); the score columns are worked out on every save so the list can sort and count them. Documents (the signed PDF,
// photos) are in <data folder>/audit-files/<audit id>/; a removed one is hidden and moved to _removed.
db.exec(`
  CREATE TABLE IF NOT EXISTS safety_audits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    form_rev TEXT,
    job_no TEXT, location TEXT, audit_date TEXT, inspector TEXT, crew_foreman TEXT, foreman_emp_no TEXT, crew_size INTEGER, entity TEXT,
    items TEXT NOT NULL DEFAULT '{}',
    job_notes TEXT, corrected_on_site INTEGER, open_items INTEGER, signature TEXT, completed_at TEXT,
    observed INTEGER, na INTEGER, deviations INTEGER, lc_unsat INTEGER, lc_status TEXT, score REAL,
    status TEXT NOT NULL DEFAULT 'open',          -- open (follow-up items), closed, void
    created_by TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_by TEXT, updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS audit_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    audit_id INTEGER NOT NULL REFERENCES safety_audits(id),
    name TEXT NOT NULL, stored TEXT NOT NULL, size INTEGER NOT NULL,
    uploaded_by TEXT, uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
    removed_at TEXT, removed_by TEXT
  );
`);
// Daily Safety Audits deleted by an admin (audits.ts DELETE): what the audit was, its files' names, who and when. The audit is gone from the
// dashboard (a re-loaded PDF of it can be loaded again); its files move to audit-files/_removed.
db.exec(`CREATE TABLE IF NOT EXISTS deleted_audits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  audit_id INTEGER NOT NULL,
  snapshot TEXT NOT NULL,
  deleted_by TEXT,
  deleted_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
// the PDF an audit was loaded from (Load audit PDFs), so the same file isn't loaded twice
addColumn("safety_audits", "source_file", "TEXT");

// Job safety analyses (routes/jsas.ts): the Job Safety Analysis form, one row per JSA. hazards holds each hazard's Y or N (src/jsaForm.ts),
// tasks the task / hazards / mitigation rows, crew each person's name, employee # and drawn signature (a small PNG). Documents are in
// <data folder>/jsa-files/<jsa id>/; a removed one is hidden and moved to _removed.
db.exec(`
  CREATE TABLE IF NOT EXISTS jsas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    form_rev TEXT, jsa_date TEXT, job TEXT, emz TEXT, description TEXT,
    wind_speed TEXT, wind_dir TEXT, temp_low TEXT, temp_high TEXT, weather TEXT,
    permits TEXT NOT NULL DEFAULT '{}', hazards TEXT NOT NULL DEFAULT '{}', tasks TEXT NOT NULL DEFAULT '[]',
    other_companies TEXT, crew TEXT NOT NULL DEFAULT '[]',
    competent_name TEXT, competent_emp_no TEXT, competent_sig TEXT,
    status TEXT NOT NULL DEFAULT 'open',          -- open, void
    created_by TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_by TEXT, updated_at TEXT
  );
  -- the access change log (accessLog.ts): who changed whose access, when, and what; kept for good
  CREATE TABLE IF NOT EXISTS access_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    by_id INTEGER, by_name TEXT,
    user_id INTEGER, user_name TEXT,
    what TEXT NOT NULL, detail TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_access_log_user ON access_log(user_id, id);
  -- what a login's access settings were before each change (role, pages, company and areas, full access companies, extras), so nothing
  -- is lost for good: put back from their History on Logins (dash.ts accessCopy / keepCopy, 2026-11-11)
  CREATE TABLE IF NOT EXISTS access_copies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    user_id INTEGER NOT NULL, by_name TEXT, why TEXT, snap TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_access_copies_user ON access_copies(user_id, id);
  -- updates for the person who sent a permit request in (permitAlerts.ts)
  CREATE TABLE IF NOT EXISTS permit_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    permit_id INTEGER NOT NULL,
    text TEXT NOT NULL,
    by TEXT,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    seen_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_permit_alerts_user ON permit_alerts(user_id, seen_at);
  -- a deleted permit, kept whole (the row and its attachment records) so it can be brought back; its files stay on disk
  -- jobs deleted for good from the Jobs page (dash.ts /jobs-delete): a record of what was deleted, by whom and when (not brought back)
  CREATE TABLE IF NOT EXISTS deleted_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_number TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    deleted_by TEXT,
    deleted_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS deleted_permits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    permit_id INTEGER NOT NULL,
    snapshot TEXT NOT NULL,
    deleted_by TEXT,
    deleted_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  -- PDFs and pictures on a permit: sent with a permit request, or added on the Permits page
  CREATE TABLE IF NOT EXISTS permit_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    permit_id INTEGER NOT NULL REFERENCES permits(id),
    name TEXT NOT NULL, stored TEXT NOT NULL, size INTEGER NOT NULL,
    uploaded_by TEXT, uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
    removed_at TEXT, removed_by TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_permit_files_permit ON permit_files(permit_id);
  CREATE TABLE IF NOT EXISTS jsa_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    jsa_id INTEGER NOT NULL REFERENCES jsas(id),
    name TEXT NOT NULL, stored TEXT NOT NULL, size INTEGER NOT NULL,
    uploaded_by TEXT, uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
    removed_at TEXT, removed_by TEXT
  );
  -- photos and files kept with a field ticket from Time Entry (the owner, 2026-11-13: the bore log style, with photos)
  CREATE TABLE IF NOT EXISTS ticket_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id),
    name TEXT NOT NULL, stored TEXT NOT NULL, size INTEGER NOT NULL,
    uploaded_by TEXT, uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
    removed_at TEXT, removed_by TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_ticket_files_ticket ON ticket_files(ticket_id);
`);
// the 3rd party inspector's signature on a daily safety audit, drawn or typed (a small PNG); signature keeps the typed name
addColumn("safety_audits", "signature_img", "TEXT");
// who submitted a JSA (anyone signed in can; they may add its photos for a day after)
addColumn("jsas", "created_by_id", "INTEGER");
// who submitted a daily safety audit (they may add its photos for a day after; changing it after that is for admins)
addColumn("safety_audits", "created_by_id", "INTEGER");

// Areas inside a customer (Customers page): the code in the middle of an Atmos job number (D02 in 01-D02-00559) is the area, not the
// customer. customers.parent = the customer code it's an area of (D01-D06 are areas of ATMOS, Atmos Energy; the user asked 2026-11-04).
addColumn("customers", "parent", "TEXT");
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'customer_areas_seeded'").get()) {
  if (db.prepare("SELECT 1 AS x FROM customers WHERE code = 'ATMOS'").get())
    db.prepare("UPDATE customers SET parent = 'ATMOS' WHERE code IN ('D01', 'D02', 'D03', 'D04', 'D05', 'D06') AND parent IS NULL").run();
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('customer_areas_seeded', datetime('now'))").run();
}
/* Areas can sit inside other areas (2026-11-04, the user asked): Atmos Energy > Atmos Distribution (ATMOS-DIST, a heading, not a job code) >
   the Poly Distribution areas: ATD (the general code before the split into areas, now called "Poly"), D01-D06, DRL, NCH, FTW. */
/** The codes above this one, nearest first (D02 -> ATMOS-DIST, ATMOS). */
export function customerChain(code: string): { code: string; name: string }[] {
  const out: { code: string; name: string }[] = []; let cur = code;
  for (let i = 0; i < 6; i++) {
    const c = db.prepare("SELECT code, name, parent FROM customers WHERE code = ? COLLATE NOCASE").get(cur) as { code: string; name: string; parent: string | null } | undefined;
    if (!c?.parent || out.some((x) => x.code === c.parent)) break;
    const p = db.prepare("SELECT code, name FROM customers WHERE code = ?").get(c.parent) as { code: string; name: string } | undefined; if (!p) break;
    out.push(p); cur = p.code;
  }
  return out;
}
/* Look-ups by employee number (Fleet, Safety, OQs, imports) and by job or person over a date range (crews, maps, Payroll Approval)
   had no index (efficiency audit, 2026-11-10). */
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_users_ext ON users(external_id, active);
  CREATE INDEX IF NOT EXISTS idx_time_entries_job_date ON time_entries(job_id, date);
  CREATE INDEX IF NOT EXISTS idx_time_entries_user_date ON time_entries(user_id, date);
`);
/* Look-ups that read the whole table every time (the check-up, 2026-11-17): time by field ticket (Download reports, ticket access) and the
   kept copies of deleted time by entry and by day (undoing an import, the duplicate-time finder, Time changes). */
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_time_entries_ticket ON time_entries(ticket_id) WHERE ticket_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_deleted_entries_entry ON deleted_entries(entry_id);
  CREATE INDEX IF NOT EXISTS idx_deleted_entries_at ON deleted_entries(deleted_at);
`);

/* The live-time version: a number that goes up whenever time entered on the dashboard changes (an entry, its equipment, or a job or
   person that decides who sees it). Open pages check it every 30 seconds and download the time again only when it moved
   (dash.ts /live ?v=), instead of re-downloading every entry each time (efficiency audit, 2026-11-10). Triggers catch every writer. */
{
  const bump = "UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'live_rev';";
  db.exec(`
    INSERT OR IGNORE INTO meta (key, value) VALUES ('live_rev', '0');
    CREATE TRIGGER IF NOT EXISTS live_rev_te_i AFTER INSERT ON time_entries WHEN NEW.source IS NULL BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS live_rev_te_u AFTER UPDATE ON time_entries WHEN NEW.source IS NULL OR OLD.source IS NULL BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS live_rev_te_d AFTER DELETE ON time_entries WHEN OLD.source IS NULL BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS live_rev_tee_i AFTER INSERT ON time_entry_equipment BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS live_rev_tee_d AFTER DELETE ON time_entry_equipment BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS live_rev_eq_u AFTER UPDATE OF name ON equipment BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS live_rev_jobs_i AFTER INSERT ON jobs BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS live_rev_jobs_u AFTER UPDATE ON jobs BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS live_rev_jobs_d AFTER DELETE ON jobs BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS live_rev_users_u AFTER UPDATE OF subsidiary_id, areas, merged_into, active ON users BEGIN ${bump} END;
  `);
}
const BOOT = Date.now().toString(36); // a restart (deploy, restore) makes every open page download once
const liveRevQ = db.prepare("SELECT value FROM meta WHERE key = 'live_rev'");
export const liveRev = () => `${BOOT}.${(liveRevQ.get() as { value: string } | undefined)?.value ?? "0"}`;
/* The time-history version (the owner, 2026-11-13: faster on phones): goes up whenever imported time, the day's job notes, the 0-hr marks,
   a job, or a person's company changes. /dash/data ?tv= sends the time history again only when it moved; the page keeps its copy on the
   device (IndexedDB), so picking a company again downloads only the lists. Measured 2026-11-13: the time was ~60% of 577 KB. */
{
  const bump = "UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'hist_rev';";
  db.exec(`
    INSERT OR IGNORE INTO meta (key, value) VALUES ('hist_rev', '0');
    CREATE TRIGGER IF NOT EXISTS hist_rev_te_i AFTER INSERT ON time_entries WHEN NEW.source IS NOT NULL BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS hist_rev_te_u AFTER UPDATE ON time_entries WHEN NEW.source IS NOT NULL OR OLD.source IS NOT NULL BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS hist_rev_te_d AFTER DELETE ON time_entries WHEN OLD.source IS NOT NULL BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS hist_rev_en_i AFTER INSERT ON entry_notes BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS hist_rev_en_u AFTER UPDATE ON entry_notes BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS hist_rev_en_d AFTER DELETE ON entry_notes BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS hist_rev_dm_i AFTER INSERT ON day_marks BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS hist_rev_dm_u AFTER UPDATE ON day_marks BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS hist_rev_dm_d AFTER DELETE ON day_marks BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS hist_rev_jobs_i AFTER INSERT ON jobs BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS hist_rev_jobs_u AFTER UPDATE OF subsidiary_id, job_number, cust ON jobs BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS hist_rev_jobs_d AFTER DELETE ON jobs BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS hist_rev_users_i AFTER INSERT ON users BEGIN ${bump} END;
    CREATE TRIGGER IF NOT EXISTS hist_rev_users_u AFTER UPDATE OF subsidiary_id, merged_into, active ON users BEGIN ${bump} END;
  `);
}
const histRevQ = db.prepare("SELECT value FROM meta WHERE key = 'hist_rev'");
export const histRev = () => `${BOOT}.${(histRevQ.get() as { value: string } | undefined)?.value ?? "0"}`;

/** A job's customer by its code: the top of its areas (D02 -> Atmos Energy), or the code's own name. */
export function customerName(code: string): string {
  const top = customerChain(code).pop(); if (top) return top.name;
  return (db.prepare("SELECT name FROM customers WHERE code = ? COLLATE NOCASE").get(code) as { name: string } | undefined)?.name ?? "";
}
