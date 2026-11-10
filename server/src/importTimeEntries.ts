import path from "path";
import * as XLSX from "xlsx";
import { db } from "./db";

// Imports historical timesheets from a weekly export (e.g. "Time 8.4.xlsx") with
// columns _fkJobsID, _fkEmpListID, EmpName, TDate, TStart, TEnd, TTotalHours
// (matched case-insensitively). This is a pure archival store: hours/start/end are
// taken exactly as given, with NO recomputation and NO billing-boundary splitting -
// that logic is specific to how new entries get created through the app today.
//
// Usage:
//   npm run import-time-entries -- path/to/Time 8.4.xlsx
const filePath = process.argv[2];
if (!filePath) {
  console.error("Usage: npm run import-time-entries -- <path-to-timesheet.xlsx>");
  process.exit(1);
}

function getField(row: Record<string, unknown>, fieldLower: string): string {
  const key = Object.keys(row).find((k) => k.trim().toLowerCase() === fieldLower);
  return key ? String(row[key] ?? "").trim() : "";
}

// Excel serial date (days since 1899-12-30) -> "YYYY-MM-DD", computed in UTC so
// there's no timezone-dependent off-by-one.
function excelSerialToYmd(serial: number): string {
  const utcDays = Math.floor(serial) - 25569;
  const date = new Date(utcDays * 86400 * 1000);
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

// Excel fractional-day time (e.g. 0.270833 = 6:30 AM) -> "HH:MM".
function fractionalDayToHm(fraction: number): string {
  const totalMinutes = Math.round(fraction * 24 * 60);
  const hh = Math.floor(totalMinutes / 60) % 24;
  const mm = totalMinutes % 60;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

const workbook = XLSX.readFile(path.resolve(filePath));
const sheet = workbook.Sheets[workbook.SheetNames[0]];
const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: "" });

const jobByNumber = db.prepare("SELECT id FROM jobs WHERE job_number = ?");
const userByExternalId = db.prepare("SELECT id FROM users WHERE external_id = ?");
const usersByName = db.prepare("SELECT id, external_id FROM users WHERE name = ? COLLATE NOCASE");
const backfillExternalId = db.prepare("UPDATE users SET external_id = ? WHERE id = ?");
const insert = db.prepare(`
  INSERT OR IGNORE INTO time_entries (user_id, job_id, date, start_time, end_time, hours, created_by)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);

let created = 0;
let duplicates = 0;
const unresolvedJobs = new Map<string, number>();
const unresolvedEmployees = new Map<string, number>();

for (const row of rows) {
  const jobNumber = getField(row, "_fkjobsid");
  const empListId = getField(row, "_fkemplistid");
  const empName = getField(row, "empname");
  const tDate = getField(row, "tdate");
  const tStart = getField(row, "tstart");
  const tEnd = getField(row, "tend");
  const tHours = getField(row, "ttotalhours");
  if (!jobNumber || !empName || !tDate || !tStart || !tEnd || !tHours) continue;

  const job = jobByNumber.get(jobNumber) as { id: number } | undefined;
  if (!job) {
    unresolvedJobs.set(jobNumber, (unresolvedJobs.get(jobNumber) ?? 0) + 1);
    continue;
  }

  let userId: number | null = null;
  if (empListId) {
    const byExternalId = userByExternalId.get(empListId) as { id: number } | undefined;
    if (byExternalId) userId = byExternalId.id;
  }
  if (userId === null) {
    const nameMatches = usersByName.all(empName) as { id: number; external_id: string | null }[];
    if (nameMatches.length === 1) {
      userId = nameMatches[0].id;
      if (empListId && !nameMatches[0].external_id) {
        backfillExternalId.run(empListId, userId);
      }
    } else {
      const key = `${empName} (external id: ${empListId || "none"})`;
      unresolvedEmployees.set(key, (unresolvedEmployees.get(key) ?? 0) + 1);
      continue;
    }
  }

  const date = excelSerialToYmd(Number(tDate));
  const startTime = fractionalDayToHm(Number(tStart));
  const endTime = fractionalDayToHm(Number(tEnd));
  const hours = Number(tHours);

  const result = insert.run(userId, job.id, date, startTime, endTime, hours, userId);
  if (result.changes > 0) {
    created++;
  } else {
    duplicates++;
  }
}

console.log(`Created ${created} time entries, ${duplicates} already existed (skipped as duplicates).`);
if (unresolvedJobs.size > 0) {
  console.log(`\nUnresolved job numbers (run importJobs.ts first, ${unresolvedJobs.size} distinct):`);
  for (const [jobNumber, count] of unresolvedJobs) {
    console.log(`  ${jobNumber}: ${count} row(s)`);
  }
}
if (unresolvedEmployees.size > 0) {
  console.log(`\nUnresolved employees (${unresolvedEmployees.size} distinct - fix name/create account, then re-run):`);
  for (const [key, count] of unresolvedEmployees) {
    console.log(`  ${key}: ${count} row(s)`);
  }
}
