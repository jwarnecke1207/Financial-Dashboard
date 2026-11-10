import { db } from "./db";

// Case-insensitive find-or-create by name, used when a human names a subsidiary
// for a whole import file (importEmployees.ts's --subsidiary flag / Subsidiary
// column). Repeated runs with different casing resolve to the same row instead of
// creating near-duplicate subsidiaries. Leaves `code` unset - if this subsidiary's
// jobs get imported later, importJobs.ts's code-based lookup won't find this row
// and will create a separate one; rename/consolidate via Admin > Subsidiaries if
// that happens (known gap - there's no way to know the code in advance here).
export function findOrCreateSubsidiaryId(name: string): number {
  const trimmed = name.trim();
  const existing = db
    .prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE")
    .get(trimmed) as { id: number } | undefined;
  if (existing) return existing.id;
  const result = db.prepare("INSERT INTO subsidiaries (name) VALUES (?)").run(trimmed);
  return Number(result.lastInsertRowid);
}

// Find-or-create by the short code prefix embedded in job numbers (e.g. the "01" in
// "01-D02-00117"). Used by importJobs.ts, which has no human-provided name to go
// on - a newly-created subsidiary gets a placeholder name the admin can rename
// later via the Admin > Subsidiaries screen.
export function findOrCreateSubsidiaryByCode(code: string): number {
  const trimmed = code.trim();
  const existing = db.prepare("SELECT id FROM subsidiaries WHERE code = ?").get(trimmed) as
    | { id: number }
    | undefined;
  if (existing) return existing.id;
  const result = db
    .prepare("INSERT INTO subsidiaries (code, name) VALUES (?, ?)")
    .run(trimmed, `Subsidiary ${trimmed}`);
  return Number(result.lastInsertRowid);
}
