import path from "path";
import * as XLSX from "xlsx";
import { db } from "./db";
import { findOrCreateSubsidiaryByCode } from "./subsidiaries";

// Bulk-import/update jobs from an Excel file: columns (case-insensitive) "Job
// Number" and "Description". The subsidiary is auto-detected from each job
// number's prefix - job numbers are formatted "<code>-<rest>" (e.g.
// "01-D02-00117"), and that leading code IS the subsidiary code. A code seen for
// the first time gets a placeholder subsidiary name ("Subsidiary 02") - rename it
// via Admin > Subsidiaries in the app after the import.
// Usage:
//   npm run import-jobs -- path/to/jobs.xlsx
const filePath = process.argv[2];
if (!filePath) {
  console.error("Usage: npm run import-jobs -- <path-to-jobs.xlsx>");
  process.exit(1);
}

function getField(row: Record<string, unknown>, fieldLower: string): string {
  const key = Object.keys(row).find((k) => k.trim().toLowerCase() === fieldLower);
  return key ? String(row[key] ?? "").trim() : "";
}

const workbook = XLSX.readFile(path.resolve(filePath));
const sheet = workbook.Sheets[workbook.SheetNames[0]];
const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: "" });

const upsert = db.prepare(`
  INSERT INTO jobs (job_number, description, active, subsidiary_id)
  VALUES (@jobNumber, @description, 1, @subsidiaryId)
  ON CONFLICT(job_number) DO UPDATE SET description = excluded.description, active = 1, subsidiary_id = excluded.subsidiary_id
`);

let processed = 0;
let skippedNoSubsidiary = 0;
const countBefore = (db.prepare("SELECT COUNT(*) AS c FROM jobs").get() as { c: number }).c;

for (const row of rows) {
  const jobNumber = getField(row, "job number");
  const description = getField(row, "description");
  if (!jobNumber || !description) continue;

  const dashIndex = jobNumber.indexOf("-");
  if (dashIndex <= 0) {
    console.warn(`Skipping ${jobNumber}: can't determine subsidiary code (no "-" separator).`);
    skippedNoSubsidiary++;
    continue;
  }
  const code = jobNumber.slice(0, dashIndex);
  const subsidiaryId = findOrCreateSubsidiaryByCode(code);

  upsert.run({ jobNumber, description, subsidiaryId });
  processed++;
}

const countAfter = (db.prepare("SELECT COUNT(*) AS c FROM jobs").get() as { c: number }).c;
const inserted = countAfter - countBefore;
console.log(
  `Imported ${processed} rows: ${inserted} new jobs, ${processed - inserted} existing jobs updated, ${skippedNoSubsidiary} skipped (no subsidiary code).`
);
console.log(`Total jobs in database: ${countAfter}`);
