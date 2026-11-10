import path from "path";
import * as XLSX from "xlsx";
import { db } from "./db";
import { hashPassword } from "./auth";
import { findOrCreateSubsidiaryId } from "./subsidiaries";

// Bulk-create employee accounts from an Excel file. Columns (case-insensitive):
// Name, Username, Password, and optionally External ID and/or Subsidiary.
// Existing usernames are left untouched (their password is not reset).
//
// Subsidiary is resolved either from the --subsidiary flag (applies to every row
// in the file) or, if omitted, from a per-row Subsidiary column. Rows with neither
// are skipped - every employee needs a subsidiary.
//
// Rows with no Password value are skipped (not every employee gets app access yet;
// logins for those get sorted out separately) rather than generating one.
//
// Usage:
//   npm run import-employees -- path/to/employees.xlsx [--subsidiary "Subsidiary Name"]
const args = process.argv.slice(2);
const subsidiaryFlagIndex = args.indexOf("--subsidiary");
let flagSubsidiaryName: string | null = null;
if (subsidiaryFlagIndex >= 0) {
  flagSubsidiaryName = args[subsidiaryFlagIndex + 1];
  args.splice(subsidiaryFlagIndex, 2);
}
const filePath = args[0];
if (!filePath) {
  console.error('Usage: npm run import-employees -- <path-to-employees.xlsx> [--subsidiary "Name"]');
  process.exit(1);
}

function getField(row: Record<string, unknown>, fieldLower: string): string {
  const key = Object.keys(row).find((k) => k.trim().toLowerCase() === fieldLower);
  return key ? String(row[key] ?? "").trim() : "";
}

const workbook = XLSX.readFile(path.resolve(filePath));
const sheet = workbook.Sheets[workbook.SheetNames[0]];
const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: "" });

const insert = db.prepare(`
  INSERT INTO users (name, username, password_hash, role, active, subsidiary_id, external_id)
  VALUES (@name, @username, @passwordHash, 'employee', 1, @subsidiaryId, @externalId)
`);
const exists = db.prepare("SELECT id FROM users WHERE username = ?");

let created = 0;
let skippedExisting = 0;
let skippedNoSubsidiary = 0;
let skippedNoPassword = 0;

for (const row of rows) {
  const name = getField(row, "name");
  const username = getField(row, "username");
  if (!name || !username) continue;

  if (exists.get(username)) {
    skippedExisting++;
    continue;
  }

  const subsidiaryName = flagSubsidiaryName ?? getField(row, "subsidiary");
  if (!subsidiaryName) {
    console.warn(`Skipping ${username}: no subsidiary (no --subsidiary flag and no Subsidiary column value).`);
    skippedNoSubsidiary++;
    continue;
  }

  const password = getField(row, "password");
  if (!password) {
    console.warn(`Skipping ${username}: no password provided.`);
    skippedNoPassword++;
    continue;
  }

  const subsidiaryId = findOrCreateSubsidiaryId(subsidiaryName);
  const externalId = getField(row, "external id") || null;

  insert.run({
    name,
    username,
    passwordHash: hashPassword(password),
    subsidiaryId,
    externalId,
  });
  created++;
}

console.log(
  `Created ${created} employee accounts, skipped ${skippedExisting} (username existed), ${skippedNoSubsidiary} (no subsidiary), ${skippedNoPassword} (no password).`
);
