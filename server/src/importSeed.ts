import fs from "fs";
import path from "path";
import crypto from "crypto";
import { db, dataDir } from "./db";
import { hashPassword } from "./auth";

// Loads the dashboard data (companies, customers, jobs, employees, time history) from
// seed/seed.json. This REPLACES the existing jobs and time entries; it keeps every existing
// login (users) so nobody is locked out, links them to the employee list, and adds the rest of
// the employee list as people without a login. A full copy of the database is saved first.
//
// Runs once automatically at boot when SEED_IMPORT=1 is set (see index.ts), or by hand:
//   npm run import-seed

interface Seed {
  companies: { name: string; code: string | null }[];
  emps: [string, string, string, number][]; // externalId, name, company, terminated
  jobs: [string, string, string, string, string, string, string][]; // number, desc, contract, contact, afe, company, custCode
  ranks: string[];
  time: [string, number, number, number, number, number, number][]; // date, emp, job, rank, startMin, endMin, hours
  customers: {
    byCode: Record<string, { name: string; address: string; city: string }>;
    amb: Record<string, string[]>;
    extra: { key: string; name: string; address: string; city: string }[];
  };
}

const hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

export function importSeed() {
  const seedPath = path.join(__dirname, "..", "seed", "seed.json");
  const seed: Seed = JSON.parse(fs.readFileSync(seedPath, "utf8"));

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = path.join(dataDir, `backup-before-dashboard-${stamp}.db`);
  db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  console.log(`Backup saved: ${backup}`);

  const summary = { jobs: 0, customers: 0, employeesLinked: 0, employeesAdded: 0, entries: 0, skippedEntries: 0, backup };
  const placeholderHash = hashPassword(crypto.randomBytes(24).toString("base64url")); // nobody knows this password

  db.exec("BEGIN IMMEDIATE");
  try {
    // companies
    const subId = new Map<string, number>();
    for (const c of seed.companies) {
      let row = db.prepare("SELECT id, code FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(c.name) as { id: number; code: string | null } | undefined;
      if (!row && c.code) row = db.prepare("SELECT id, code FROM subsidiaries WHERE code = ?").get(c.code) as typeof row;
      if (!row) {
        const r = db.prepare("INSERT INTO subsidiaries (code, name) VALUES (?, ?)").run(c.code, c.name);
        subId.set(c.name, Number(r.lastInsertRowid));
      } else {
        db.prepare("UPDATE subsidiaries SET name = ?, active = 1 WHERE id = ?").run(c.name, row.id);
        subId.set(c.name, row.id);
      }
    }

    // customers
    db.exec("DELETE FROM customers");
    const addr = (b: { address: string; city: string }) => [b.address, b.city].filter(Boolean).join(", ");
    const insCust = db.prepare("INSERT OR REPLACE INTO customers (code, name, address, hint) VALUES (?, ?, ?, ?)");
    for (const [code, b] of Object.entries(seed.customers.byCode)) { insCust.run(code, b.name, addr(b), null); summary.customers++; }
    for (const [code, names] of Object.entries(seed.customers.amb)) { insCust.run(code, "", "", JSON.stringify(names)); summary.customers++; }
    for (const x of seed.customers.extra) { insCust.run(x.key, x.name, addr(x), null); summary.customers++; }

    // wipe jobs and time entries (replace mode); logins and favorites stay
    db.exec("DELETE FROM time_entry_equipment");
    db.exec("DELETE FROM tickets");
    db.exec("DELETE FROM time_entries");
    db.exec("DELETE FROM jobs");

    const jobId: number[] = [];
    const insJob = db.prepare("INSERT INTO jobs (job_number, description, active, subsidiary_id, contract, contact, afe) VALUES (?, ?, 1, ?, ?, ?, ?)");
    const seen = new Map<string, number>();
    for (const j of seed.jobs) {
      let id = seen.get(j[0]);
      if (id == null) {
        const sid = j[5] ? subId.get(j[5]) ?? null : null;
        id = Number(insJob.run(j[0], j[1] || "", sid, j[2] || null, j[3] || null, j[4] || null).lastInsertRowid);
        seen.set(j[0], id);
        summary.jobs++;
      }
      jobId.push(id);
    }

    // employees: link existing logins, add the rest without a login
    const byExt = db.prepare("SELECT id FROM users WHERE external_id = ?");
    const byName = db.prepare("SELECT id, external_id FROM users WHERE name = ? COLLATE NOCASE");
    const usedNames = new Set((db.prepare("SELECT username FROM users").all() as { username: string }[]).map((u) => u.username));
    const userId: number[] = [];
    for (const [ext, name, company, term] of seed.emps) {
      const sid = subId.get(company) ?? null;
      let id: number | undefined = (byExt.get(ext) as { id: number } | undefined)?.id;
      if (id == null) {
        const same = byName.all(name) as { id: number; external_id: string | null }[];
        const free = same.filter((u) => !u.external_id);
        if (free.length === 1) id = free[0].id;
      }
      if (id != null) {
        db.prepare("UPDATE users SET external_id = ?, subsidiary_id = COALESCE(?, subsidiary_id) WHERE id = ?").run(ext, sid, id);
        summary.employeesLinked++;
      } else {
        let username = `emp${ext}`;
        while (usedNames.has(username)) username += "x";
        usedNames.add(username);
        id = Number(db.prepare("INSERT INTO users (name, username, password_hash, role, active, subsidiary_id, external_id) VALUES (?, ?, ?, 'employee', ?, ?, ?)")
          .run(name, username, placeholderHash, term ? 0 : 1, sid, ext).lastInsertRowid);
        summary.employeesAdded++;
      }
      userId.push(id);
    }

    // time history
    const insTe = db.prepare("INSERT OR IGNORE INTO time_entries (user_id, job_id, date, start_time, end_time, hours, rank, created_by, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'import')");
    const lastRank = new Map<number, string>();
    for (const [date, e, j, r, s, f, h] of seed.time) {
      if (j < 0) { summary.skippedEntries++; continue; }
      const uid = userId[e], rank = r >= 0 ? seed.ranks[r] : null;
      const res = insTe.run(uid, jobId[j], date, hm(s), hm(f), h, rank, uid);
      if (Number(res.changes) > 0) { summary.entries++; if (rank) lastRank.set(uid, rank); } else summary.skippedEntries++;
    }
    for (const [uid, rank] of lastRank) db.prepare("UPDATE users SET rank = ? WHERE id = ?").run(rank, uid);

    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('seed_imported', ?)").run(new Date().toISOString());
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  console.log("Import finished:", JSON.stringify(summary));
  return summary;
}

if (require.main === module) {
  importSeed();
}
