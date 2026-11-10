import { db } from "./db";

/*
  Fleet hours and service (routes/fleet.ts). Tenna's Asset Hours List: each asset's hours now, year, make, model, the Tenna tracker on it
  and the yard it's at. Only assets with "ECU Hours Available" (and not "Ignore ECU Hours") report real engine hours from the engine
  computer; the rest are Tenna's estimate from its tracker (it counts trailers moving, and some are plainly wrong), so each reading is
  marked engine or estimate. Every upload is kept (fleet_hours, one reading per asset per day), so hours used over time and idle
  equipment show once there are two uploads. Service: an interval in hours per category (and subcategory), and the services the office
  records (date and hours); the next service is due at the last service's hours plus the interval.
*/
const addColumn = (table: string, column: string, ddl: string) => {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
};
for (const [c, t] of [["year", "TEXT"], ["make", "TEXT"], ["model", "TEXT"], ["tracker", "TEXT"], ["hours", "REAL"], ["hours_ecu", "INTEGER"], ["hours_at", "TEXT"], ["yard", "TEXT"],
  ["miles", "REAL"], ["miles_ecu", "INTEGER"], ["miles_at", "TEXT"]]) addColumn("fleet_assets", c, t); // miles: Tenna's Mileage Readings by Asset (pickups and CDL trucks)
db.exec(`
  CREATE TABLE IF NOT EXISTS fleet_hours (
    asset_id INTEGER NOT NULL REFERENCES fleet_assets(id),
    day TEXT NOT NULL,              -- the date of the Tenna list (from its file name, else the upload day)
    hours REAL NOT NULL, ecu INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (asset_id, day)
  );
  CREATE TABLE IF NOT EXISTS fleet_miles (
    asset_id INTEGER NOT NULL REFERENCES fleet_assets(id),
    day TEXT NOT NULL, miles REAL NOT NULL, ecu INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (asset_id, day)
  );
  CREATE TABLE IF NOT EXISTS fleet_service_intervals (
    category TEXT NOT NULL, sub1 TEXT NOT NULL DEFAULT '',   -- sub1 '' = the whole category
    every REAL NOT NULL,                                     -- hours between services
    updated_by TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (category, sub1)
  );
  CREATE TABLE IF NOT EXISTS fleet_service (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    asset_id INTEGER NOT NULL REFERENCES fleet_assets(id),
    date TEXT NOT NULL, hours REAL, what TEXT, notes TEXT,
    by TEXT, at TEXT NOT NULL DEFAULT (datetime('now')),
    removed_at TEXT, removed_by TEXT                         -- taken off by mistake: kept, hidden
  );
  CREATE INDEX IF NOT EXISTS idx_fleet_service_asset ON fleet_service(asset_id, date);
`);
// 2026-11-05: an interval can be in miles (pickups are serviced by miles); a service keeps the miles it was done at
addColumn("fleet_service_intervals", "unit", "TEXT NOT NULL DEFAULT 'hours'");
addColumn("fleet_service", "miles", "REAL");

export class HoursError extends Error { constructor(public status: number, message: string) { super(message); } }
type Row = Record<string, unknown>;
const str = (v: unknown, n = 200) => (v == null ? "" : String(v)).replace(/\s+/g, " ").trim().slice(0, n);
const num = (v: unknown) => { const s = str(v).replace(/,/g, ""); if (!s) return null; const n = Number(s); return Number.isFinite(n) ? Math.round(n * 10) / 10 : null; };

/** Tenna's Asset Hours List: has Fleet No. and Hours as of Now */
export const isHoursList = (rows: Row[]) => rows.length > 0 && "Fleet No." in rows[0] && "Hours as of Now" in rows[0];

/** Load an Asset Hours List (dry: only say what it would do). Assets not on Fleet yet are added. */
export function importHours(rows: Row[], by: string, dry: boolean, file: string) {
  const fm = file.match(/(\d{4})-(\d{2})-(\d{2})/), day = fm ? `${fm[1]}-${fm[2]}-${fm[3]}` : new Date().toISOString().slice(0, 10);
  const byRef = new Map<string, Row[]>(); for (const r of rows) { const k = str(r["Fleet No."], 40); if (k) (byRef.get(k) ?? byRef.set(k, []).get(k)!).push(r); }
  // the same asset # twice: the row with the most hours
  const pick = new Map<string, Row>(), dupes: string[] = [];
  for (const [k, list] of byRef) { if (list.length > 1) dupes.push(`${k} (${list.map((r) => str(r["Asset Name"], 40)).join(" / ")})`); pick.set(k, list.slice().sort((a, b) => (num(b["Hours as of Now"]) ?? -1) - (num(a["Hours as of Now"]) ?? -1))[0]); }
  const have = new Map((db.prepare("SELECT id, ref, hours FROM fleet_assets").all() as { id: number; ref: string; hours: number | null }[]).map((a) => [a.ref, a]));
  const ecu = (r: Row) => /^yes$/i.test(str(r["ECU Hours Available"])) && !/^yes$/i.test(str(r["Ignore ECU Hours"]));
  const prev = (db.prepare("SELECT MAX(day) AS d FROM fleet_hours WHERE day < ?").get(day) as { d: string | null }).d;
  const yards = new Map<string, number>(); for (const r of pick.values()) { const s = str(r["Site"], 80); if (s && s !== "No Site") yards.set(s, (yards.get(s) ?? 0) + 1); }
  const rose = [...pick].filter(([k, r]) => { const a = have.get(k), h = num(r["Hours as of Now"]); return a && a.hours != null && h != null && h > a.hours; }).length;
  const summary = {
    kind: "hours", day, rows: rows.length, assets: pick.size, matched: [...pick.keys()].filter((k) => have.has(k)).length, added: [...pick.keys()].filter((k) => !have.has(k)).length,
    withHours: [...pick.values()].filter((r) => num(r["Hours as of Now"]) != null).length, ecu: [...pick.values()].filter(ecu).length, dupes: dupes.slice(0, 40), dupeCount: dupes.length,
    yards: [...yards].sort((a, b) => b[1] - a[1]), prev, rose,
  };
  if (dry) return summary;
  const now = new Date().toISOString().slice(0, 19).replace("T", " ");
  db.exec("BEGIN");
  try {
    const add = db.prepare("INSERT INTO fleet_assets (ref, name, status, category, sub1, sub2, seen_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    // the list's In Use / Available is Tenna's status now (a sold or returned asset keeps that); category only where there's none yet
    const up = db.prepare(`UPDATE fleet_assets SET year = ?, make = ?, model = ?, tracker = ?, hours = ?, hours_ecu = ?, hours_at = ?, yard = ?, seen_at = ?,
      status = CASE WHEN ? <> '' AND (status IS NULL OR status = '' OR status IN ('In Use', 'Available')) THEN ? ELSE status END,
      category = COALESCE(NULLIF(category, ''), ?), sub1 = CASE WHEN category IS NULL OR category = '' THEN ? ELSE sub1 END, sub2 = CASE WHEN category IS NULL OR category = '' THEN ? ELSE sub2 END WHERE ref = ?`);
    const rd = db.prepare("INSERT INTO fleet_hours (asset_id, day, hours, ecu) VALUES (?, ?, ?, ?) ON CONFLICT(asset_id, day) DO UPDATE SET hours = excluded.hours, ecu = excluded.ecu");
    const idOf = db.prepare("SELECT id FROM fleet_assets WHERE ref = ?");
    for (const [ref, r] of pick) {
      if (!have.has(ref)) add.run(ref, `${ref} - ${str(r["Asset Name"], 120)}`, str(r["Status"], 40) || null, str(r["Major Category"], 60) || null, str(r["Subcategory 1"], 60) || null, str(r["Subcategory 2"], 60) || null, now, now);
      const h = num(r["Hours as of Now"]), site = str(r["Site"], 80);
      const st = str(r["Status"], 40), cat = str(r["Major Category"], 60) || null;
      up.run(str(r["Year"], 6) || null, str(r["Make"], 60) || null, str(r["Model"], 60) || null, str(r["Tracker Type"], 40) || null, h, ecu(r) ? 1 : 0, day, site === "No Site" ? "" : site, now,
        st, st, cat, str(r["Subcategory 1"], 60) || null, str(r["Subcategory 2"], 60) || null, ref);
      if (h != null) rd.run((idOf.get(ref) as { id: number }).id, day, h, ecu(r) ? 1 : 0);
    }
    db.prepare("INSERT INTO fleet_imports (by, file, kind, summary) VALUES (?, ?, ?, ?)").run(by, file, "hours", JSON.stringify(summary));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, ...summary };
}

/** For Fleet: each asset's hours used between its latest reading and one about 30 days before it (or its first, if that's newer),
    the intervals, and each asset's last service. */
function usedFrom(sql: string) {
  const reads = new Map<number, { day: string; v: number }[]>();
  for (const r of db.prepare(sql).all() as unknown as { a: number; day: string; v: number }[]) (reads.get(r.a) ?? reads.set(r.a, []).get(r.a)!).push({ day: r.day, v: r.v });
  const used: Record<number, { since: string; days: number; used: number }> = {};
  const dayN = (d: string) => Date.parse(d + "T00:00:00Z") / 864e5;
  for (const [a, list] of reads) {
    if (list.length < 2) continue;
    const last = list[list.length - 1], target = dayN(last.day) - 30;
    const base = list.slice(0, -1).filter((x) => dayN(x.day) <= target).pop() ?? list[0];
    used[a] = { since: base.day, days: Math.round(dayN(last.day) - dayN(base.day)), used: Math.max(0, Math.round((last.v - base.v) * 10) / 10) };
  }
  return used;
}
export function hoursData() {
  const used = usedFrom("SELECT asset_id AS a, day, hours AS v FROM fleet_hours ORDER BY day");
  const milesUsed = usedFrom("SELECT asset_id AS a, day, miles AS v FROM fleet_miles ORDER BY day");
  const md = db.prepare("SELECT COUNT(DISTINCT day) AS n, MAX(day) AS last FROM fleet_miles").get() as { n: number; last: string | null };
  const intervals = db.prepare("SELECT category, sub1, every, unit, updated_by AS by, updated_at AS at FROM fleet_service_intervals ORDER BY category, sub1").all();
  const last = db.prepare(`SELECT s.asset_id AS a, s.id, s.date, s.hours, s.miles, s.what FROM fleet_service s WHERE s.removed_at IS NULL AND s.id = (
    SELECT s2.id FROM fleet_service s2 WHERE s2.asset_id = s.asset_id AND s2.removed_at IS NULL ORDER BY s2.date DESC, s2.hours DESC, s2.id DESC LIMIT 1)`).all();
  const days = (db.prepare("SELECT COUNT(DISTINCT day) AS n, MAX(day) AS last FROM fleet_hours").get() as { n: number; last: string | null });
  return { used, intervals, last, uploads: days.n, lastDay: days.last, milesUsed, milesUploads: md.n, milesDay: md.last, ...pmData() };
}

export function setInterval_(category: string, sub1: string, every: number | null, by: string, unit = "hours") {
  const c = str(category, 60), s = str(sub1, 60), u = unit === "miles" ? "miles" : "hours"; if (!c) throw new HoursError(400, "Pick a category");
  if (every == null || !(every > 0)) db.prepare("DELETE FROM fleet_service_intervals WHERE category = ? AND sub1 = ?").run(c, s);
  else { if (every > (u === "miles" ? 1000000 : 100000)) throw new HoursError(400, "That interval is too big"); db.prepare("INSERT INTO fleet_service_intervals (category, sub1, every, unit, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, datetime('now')) ON CONFLICT(category, sub1) DO UPDATE SET every = excluded.every, unit = excluded.unit, updated_by = excluded.updated_by, updated_at = excluded.updated_at").run(c, s, Math.round(every), u, by); }
  return { ok: true };
}

/** One asset's hour readings and service records, newest first */
export function assetHours(id: number) {
  return {
    readings: db.prepare("SELECT day, hours, ecu FROM fleet_hours WHERE asset_id = ? ORDER BY day DESC LIMIT 60").all(id),
    service: db.prepare("SELECT id, date, hours, miles, what, notes, by, at FROM fleet_service WHERE asset_id = ? AND removed_at IS NULL ORDER BY date DESC, id DESC").all(id),
  };
}
export function addService(id: number, b: { date?: unknown; hours?: unknown; miles?: unknown; what?: unknown; notes?: unknown }, by: string) {
  if (!db.prepare("SELECT 1 AS x FROM fleet_assets WHERE id = ?").get(id)) throw new HoursError(404, "Asset not found");
  const date = str(b.date, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HoursError(400, "Pick the date it was serviced");
  const hours = num(b.hours); if (hours != null && (hours < 0 || hours > 1e6)) throw new HoursError(400, "Those hours don't look right");
  const miles = num(b.miles); if (miles != null && (miles < 0 || miles > 5e6)) throw new HoursError(400, "Those miles don't look right");
  const r = db.prepare("INSERT INTO fleet_service (asset_id, date, hours, miles, what, notes, by) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, date, hours, miles, str(b.what, 120) || "Service", str(b.notes, 1000) || null, by);
  return { ok: true, id: Number(r.lastInsertRowid) };
}
export function removeService(sid: number, by: string) {
  const r = db.prepare("UPDATE fleet_service SET removed_at = datetime('now'), removed_by = ? WHERE id = ? AND removed_at IS NULL").run(by, sid);
  if (!r.changes) throw new HoursError(404, "Service record not found");
  return { ok: true };
}

/*
  Idling (Tenna's idling report): each asset's total idle hours, % of running time idling, average idle per trip and fuel burned
  idling, over the dates the report was run for (the file doesn't say, so the upload asks). Tenna's Org Sublevels 1-3 come with it
  (company, superintendent, crew). Each period is kept (fleet_idle), so periods can be compared.
*/
db.exec(`
  CREATE TABLE IF NOT EXISTS fleet_idle (
    asset_id INTEGER NOT NULL REFERENCES fleet_assets(id),
    dfrom TEXT NOT NULL, dto TEXT NOT NULL,
    idle_hours REAL, idle_pct REAL, per_trip REAL, fuel REAL, ecu INTEGER NOT NULL DEFAULT 0,
    org1 TEXT, org2 TEXT, org3 TEXT,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (asset_id, dfrom, dto)
  );
`);
export const isIdleReport = (rows: Row[]) => rows.length > 0 && "Fleet No." in rows[0] && "Total Idle Time" in rows[0];
const isDay = (s: unknown) => /^\d{4}-\d{2}-\d{2}$/.test(String(s ?? ""));

/** Load an idling report for the dates it covers (dry: only say what it would do; the dates come with the real load). */
export function importIdle(rows: Row[], by: string, dry: boolean, file: string, from: unknown, to: unknown) {
  const byRef = new Map<string, Row>();
  for (const r of rows) { const k = str(r["Fleet No."], 40), h = num(r["Total Idle Time"]); if (!k || h == null) continue; const o = byRef.get(k); if (!o || (num(o["Total Idle Time"]) ?? 0) < h) byRef.set(k, r); }
  const have = new Set((db.prepare("SELECT ref FROM fleet_assets").all() as { ref: string }[]).map((a) => a.ref));
  const list = [...byRef.values()], idle = list.filter((r) => (num(r["Total Idle Time"]) ?? 0) > 0);
  const ecu = (r: Row) => /^yes$/i.test(str(r["ECU Idle Hours Available"])) && !/^yes$/i.test(str(r["Ignore ECU Idle Hours"]));
  const sum = (k: string) => Math.round(idle.reduce((t, r) => t + (num(r[k]) ?? 0), 0) * 10) / 10;
  const summary = {
    kind: "idle", rows: rows.length, assets: byRef.size, matched: [...byRef.keys()].filter((k) => have.has(k)).length, added: [...byRef.keys()].filter((k) => !have.has(k)).length,
    idling: idle.length, ecu: idle.filter(ecu).length, idleHours: sum("Total Idle Time"), fuel: sum("Idling Fuel Consumed"),
    top: idle.slice().sort((a, b) => (num(b["Total Idle Time"]) ?? 0) - (num(a["Total Idle Time"]) ?? 0)).slice(0, 5).map((r) => [str(r["Fleet No."], 40), str(r["Asset Name"], 60), num(r["Total Idle Time"]), num(r["% Idle"])]),
    periods: allPeriods(),
  };
  if (dry) return summary;
  if (!isDay(from) || !isDay(to) || String(from) > String(to)) throw new HoursError(400, "Pick the dates the idling report covers (From and To)");
  const now = new Date().toISOString().slice(0, 19).replace("T", " ");
  db.exec("BEGIN");
  try {
    const add = db.prepare("INSERT INTO fleet_assets (ref, name, status, category, sub1, sub2, seen_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    const idOf = db.prepare("SELECT id FROM fleet_assets WHERE ref = ?");
    const put = db.prepare(`INSERT INTO fleet_idle (asset_id, dfrom, dto, idle_hours, idle_pct, per_trip, fuel, ecu, org1, org2, org3) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(asset_id, dfrom, dto) DO UPDATE SET idle_hours = excluded.idle_hours, idle_pct = excluded.idle_pct, per_trip = excluded.per_trip, fuel = excluded.fuel, ecu = excluded.ecu,
        org1 = excluded.org1, org2 = excluded.org2, org3 = excluded.org3, at = datetime('now')`);
    for (const [ref, r] of byRef) {
      if (!have.has(ref)) add.run(ref, `${ref} - ${str(r["Asset Name"], 120)}`, str(r["Status"], 40) || null, str(r["Major Category"], 60) || null, str(r["Subcategory 1"], 60) || null, str(r["Subcategory 2"], 60) || null, now, now);
      put.run((idOf.get(ref) as { id: number }).id, String(from), String(to), num(r["Total Idle Time"]), num(r["% Idle"]), num(r["Avg Idle Time per Trip"]), num(r["Idling Fuel Consumed"]), ecu(r) ? 1 : 0,
        str(r["Org Sublevel 1"], 80) || null, str(r["Org Sublevel 2"], 120) || null, str(r["Org Sublevel 3"], 120) || null);
    }
    db.prepare("INSERT INTO fleet_imports (by, file, kind, summary) VALUES (?, ?, ?, ?)").run(by, file, "idle", JSON.stringify({ ...summary, from, to }));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, ...summary, from, to };
}

/** Idling for Fleet: the periods loaded (newest first), every asset's numbers in the last six, and the fuel price set for costs */
export function idleData() {
  const periods = db.prepare("SELECT dfrom AS pfrom, dto AS pto, COUNT(*) AS n, MAX(at) AS at FROM fleet_idle GROUP BY dfrom, dto ORDER BY dto DESC, dfrom DESC").all() as { pfrom: string; pto: string }[];
  const rows = db.prepare(`SELECT asset_id AS a, dfrom AS pfrom, dto AS pto, idle_hours AS h, idle_pct AS pct, per_trip AS trip, fuel, ecu, org1, org2, org3 FROM fleet_idle ORDER BY dto DESC`).all(); // every period (All time adds them up)
  const price = Number((db.prepare("SELECT value FROM meta WHERE key = 'fleet_fuel_price'").get() as { value: string } | undefined)?.value) || null;
  return { periods, rows, price };
}
/*
  Fuel (Tenna's Fuel Consumption report): each asset's gallons used, gallons pumped (fuel cards), average MPG (trucks) or GPH
  (equipment) and fuel burned idling, over the dates it was run for (the file doesn't say, so the upload asks, like the idling report;
  the two usually cover the same dates and show together on Fuel & Idling). Each period is kept (fleet_fuel).
*/
db.exec(`
  CREATE TABLE IF NOT EXISTS fleet_fuel (
    asset_id INTEGER NOT NULL REFERENCES fleet_assets(id),
    dfrom TEXT NOT NULL, dto TEXT NOT NULL,
    gallons REAL, pumped REAL, mpg REAL, gph REAL, idle_fuel REAL,
    org1 TEXT, org2 TEXT, org3 TEXT,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (asset_id, dfrom, dto)
  );
`);
export const isFuelReport = (rows: Row[]) => rows.length > 0 && "Fleet No." in rows[0] && "Gallons Used" in rows[0];
/** every period loaded from either report, newest first (the upload offers them, so the two reports can share dates) */
const allPeriods = () => db.prepare(`SELECT pfrom, pto, SUM(n) AS n FROM (SELECT dfrom AS pfrom, dto AS pto, COUNT(*) AS n FROM fleet_idle GROUP BY dfrom, dto
  UNION ALL SELECT dfrom, dto, COUNT(*) FROM fleet_fuel GROUP BY dfrom, dto) GROUP BY pfrom, pto ORDER BY pto DESC, pfrom DESC LIMIT 8`).all();
export function importFuel(rows: Row[], by: string, dry: boolean, file: string, from: unknown, to: unknown) {
  const byRef = new Map<string, Row>();
  for (const r of rows) { const k = str(r["Fleet No."], 40); if (!k) continue; const o = byRef.get(k); if (!o || (num(o["Gallons Used"]) ?? 0) < (num(r["Gallons Used"]) ?? 0)) byRef.set(k, r); }
  const have = new Set((db.prepare("SELECT ref FROM fleet_assets").all() as { ref: string }[]).map((a) => a.ref));
  const used = [...byRef.values()].filter((r) => (num(r["Gallons Used"]) ?? 0) > 0), sum = (k: string) => Math.round(used.reduce((t, r) => t + (num(r[k]) ?? 0), 0) * 10) / 10;
  const withMpg = used.filter((r) => num(r["Average MPG"]) != null && (num(r["Average MPG"]) as number) > 0), galMpg = withMpg.reduce((t, r) => t + (num(r["Gallons Used"]) ?? 0), 0);
  const summary = {
    kind: "fuel", rows: rows.length, assets: byRef.size, matched: [...byRef.keys()].filter((k) => have.has(k)).length, added: [...byRef.keys()].filter((k) => !have.has(k)).length,
    using: used.length, gallons: sum("Gallons Used"), pumped: sum("Total Gallons Pumped"), idleFuel: sum("Idling Fuel Consumed"),
    mpg: galMpg ? Math.round(withMpg.reduce((t, r) => t + (num(r["Average MPG"]) ?? 0) * (num(r["Gallons Used"]) ?? 0), 0) / galMpg * 10) / 10 : null,
    top: used.slice().sort((a, b) => (num(b["Gallons Used"]) ?? 0) - (num(a["Gallons Used"]) ?? 0)).slice(0, 5).map((r) => [str(r["Fleet No."], 40), str(r["Asset Name"], 60), num(r["Gallons Used"]), num(r["Average MPG"])]),
    periods: allPeriods(),
  };
  if (dry) return summary;
  if (!isDay(from) || !isDay(to) || String(from) > String(to)) throw new HoursError(400, "Pick the dates the fuel report covers (From and To)");
  const now = new Date().toISOString().slice(0, 19).replace("T", " ");
  db.exec("BEGIN");
  try {
    const add = db.prepare("INSERT INTO fleet_assets (ref, name, status, category, sub1, sub2, seen_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    const idOf = db.prepare("SELECT id FROM fleet_assets WHERE ref = ?");
    const put = db.prepare(`INSERT INTO fleet_fuel (asset_id, dfrom, dto, gallons, pumped, mpg, gph, idle_fuel, org1, org2, org3) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(asset_id, dfrom, dto) DO UPDATE SET gallons = excluded.gallons, pumped = excluded.pumped, mpg = excluded.mpg, gph = excluded.gph, idle_fuel = excluded.idle_fuel,
        org1 = excluded.org1, org2 = excluded.org2, org3 = excluded.org3, at = datetime('now')`);
    for (const [ref, r] of byRef) {
      if (num(r["Gallons Used"]) == null && num(r["Total Gallons Pumped"]) == null) continue; // sold / disposed: nothing to keep
      if (!have.has(ref)) add.run(ref, `${ref} - ${str(r["Asset Name"], 120)}`, str(r["Status"], 40) || null, str(r["Major Category"], 60) || null, str(r["Subcategory 1"], 60) || null, str(r["Subcategory 2"], 60) || null, now, now);
      put.run((idOf.get(ref) as { id: number }).id, String(from), String(to), num(r["Gallons Used"]), num(r["Total Gallons Pumped"]), num(r["Average MPG"]), num(r["Average GPH"]), num(r["Idling Fuel Consumed"]),
        str(r["Org Sublevel 1"], 80) || null, str(r["Org Sublevel 2"], 120) || null, str(r["Org Sublevel 3"], 120) || null);
    }
    db.prepare("INSERT INTO fleet_imports (by, file, kind, summary) VALUES (?, ?, ?, ?)").run(by, file, "fuel", JSON.stringify({ ...summary, from, to }));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, ...summary, from, to };
}
export function fuelData() {
  const periods = db.prepare("SELECT dfrom AS pfrom, dto AS pto, COUNT(*) AS n FROM fleet_fuel GROUP BY dfrom, dto ORDER BY dto DESC, dfrom DESC").all() as { pfrom: string; pto: string }[];
  const rows = db.prepare(`SELECT asset_id AS a, dfrom AS pfrom, dto AS pto, gallons AS gal, pumped, mpg, gph, idle_fuel AS ifuel, org1, org2, org3 FROM fleet_fuel ORDER BY dto DESC`).all();
  return { periods, rows };
}

export function setFuelPrice(v: unknown) {
  const n = v == null || v === "" ? null : Number(v);
  if (n != null && !(n > 0 && n < 50)) throw new HoursError(400, "Enter the price per gallon, like 3.50");
  if (n == null) db.prepare("DELETE FROM meta WHERE key = 'fleet_fuel_price'").run(); else db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('fleet_fuel_price', ?)").run(String(n));
  return { ok: true, price: n };
}

/*
  Mileage (Tenna's Mileage Readings by Asset): each pickup's and CDL truck's odometer, read by Tenna on the day in Reading (CST).
  "ECU Odometer Available" (and not "Ignore ECU Odometer") means it comes from the truck's computer; otherwise it's Tenna's estimate.
  Each upload is kept (fleet_miles), so miles driven lately show from the second upload on.
*/
export const isMilesReport = (rows: Row[]) => rows.length > 0 && "Asset Reference" in rows[0] && "Mileage Reading" in rows[0];
const refOf = (name: string) => { const i = name.indexOf(" - "); return (i > 0 ? name.slice(0, i) : name).trim(); };
const mdy = (v: unknown) => { const m = str(v).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); return m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : ""; };
export function importMiles(rows: Row[], by: string, dry: boolean, file: string) {
  const fm = file.match(/(\d{4})-(\d{2})-(\d{2})/), fallback = fm ? `${fm[1]}-${fm[2]}-${fm[3]}` : new Date().toISOString().slice(0, 10);
  const pick = new Map<string, Row>();
  for (const r of rows) { const k = refOf(str(r["Asset Reference"], 160)); if (!k) continue; const o = pick.get(k); if (!o || (num(o["Mileage Reading"]) ?? -1) < (num(r["Mileage Reading"]) ?? -1)) pick.set(k, r); }
  const have = new Map((db.prepare("SELECT id, ref, miles FROM fleet_assets").all() as { id: number; ref: string; miles: number | null }[]).map((a) => [a.ref, a]));
  const ecu = (r: Row) => /^yes$/i.test(str(r["ECU Odometer Available"])) && !/^yes$/i.test(str(r["Ignore ECU Odometer"]));
  const days = [...new Set([...pick.values()].map((r) => mdy(r["Reading (CST)"]) || fallback))].sort(), day = days[days.length - 1] || fallback;
  const prev = (db.prepare("SELECT MAX(day) AS d FROM fleet_miles WHERE day < ?").get(day) as { d: string | null }).d;
  const cats = new Map<string, number>(); for (const r of pick.values()) { const c = str(r["Major Category"], 60) || "Other"; cats.set(c, (cats.get(c) ?? 0) + 1); }
  const summary = {
    kind: "miles", day, rows: rows.length, assets: pick.size, matched: [...pick.keys()].filter((k) => have.has(k)).length, added: [...pick.keys()].filter((k) => !have.has(k)).length,
    withMiles: [...pick.values()].filter((r) => num(r["Mileage Reading"]) != null).length, ecu: [...pick.values()].filter(ecu).length, cats: [...cats], prev,
    rose: [...pick].filter(([k, r]) => { const a = have.get(k), m = num(r["Mileage Reading"]); return a && a.miles != null && m != null && m > a.miles; }).length,
  };
  if (dry) return summary;
  const now = new Date().toISOString().slice(0, 19).replace("T", " ");
  db.exec("BEGIN");
  try {
    const add = db.prepare("INSERT INTO fleet_assets (ref, name, category, sub1, sub2, seen_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    const up = db.prepare("UPDATE fleet_assets SET miles = ?, miles_ecu = ?, miles_at = ?, category = COALESCE(NULLIF(category, ''), ?) WHERE ref = ?");
    const rd = db.prepare("INSERT INTO fleet_miles (asset_id, day, miles, ecu) VALUES (?, ?, ?, ?) ON CONFLICT(asset_id, day) DO UPDATE SET miles = excluded.miles, ecu = excluded.ecu");
    const idOf = db.prepare("SELECT id FROM fleet_assets WHERE ref = ?");
    for (const [ref, r] of pick) {
      if (!have.has(ref)) add.run(ref, str(r["Asset Reference"], 160), str(r["Major Category"], 60) || null, str(r["Subcategory 1"], 60) || null, str(r["Subcategory 2"], 60) || null, now, now);
      const m = num(r["Mileage Reading"]), d = mdy(r["Reading (CST)"]) || fallback; if (m == null) continue;
      up.run(m, ecu(r) ? 1 : 0, d, str(r["Major Category"], 60) || null, ref);
      rd.run((idOf.get(ref) as { id: number }).id, d, m, ecu(r) ? 1 : 0);
    }
    db.prepare("INSERT INTO fleet_imports (by, file, kind, summary) VALUES (?, ?, ?, ?)").run(by, file, "miles", JSON.stringify(summary));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, ...summary };
}
export const assetMiles = (id: number) => db.prepare("SELECT day, miles, ecu FROM fleet_miles WHERE asset_id = ? ORDER BY day DESC LIMIT 60").all(id);

/*
  The office's own status for an asset (the user asked 2026-11-05): sold, totaled, in the shop, back in use... It's kept apart from
  Tenna's status, so loading Tenna's reports never undoes it; "Use Tenna's status" clears it. Every change is kept in fleet_status_log.
*/
for (const [c, t] of [["office_status", "TEXT"], ["office_status_at", "TEXT"], ["office_status_note", "TEXT"], ["office_status_by", "TEXT"]]) addColumn("fleet_assets", c, t);
db.exec(`
  CREATE TABLE IF NOT EXISTS fleet_status_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    asset_id INTEGER NOT NULL REFERENCES fleet_assets(id),
    before TEXT, after TEXT, date TEXT, note TEXT,
    by TEXT, at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_fleet_status_log_asset ON fleet_status_log(asset_id, id);
`);
export const OFFICE_STATUSES = ["In Use", "Available", "In Repair", "Out of Service", "Totaled", "Sold", "Stolen", "Lease Returned", "Disposed"];
export function setOfficeStatus(id: number, b: { status?: unknown; date?: unknown; note?: unknown }, by: string) {
  const a = db.prepare("SELECT id, status, office_status FROM fleet_assets WHERE id = ?").get(id) as { id: number; status: string | null; office_status: string | null } | undefined;
  if (!a) throw new HoursError(404, "Asset not found");
  const st = str(b.status, 40), date = str(b.date, 10), note = str(b.note, 500);
  if (st && !OFFICE_STATUSES.includes(st)) throw new HoursError(400, "Pick a status from the list");
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HoursError(400, "Pick a date");
  const before = a.office_status || (a.status ? `${a.status} (Tenna)` : "");
  db.exec("BEGIN");
  try {
    if (st) db.prepare("UPDATE fleet_assets SET office_status = ?, office_status_at = ?, office_status_note = ?, office_status_by = ? WHERE id = ?").run(st, date || new Date().toISOString().slice(0, 10), note || null, by, id);
    else db.prepare("UPDATE fleet_assets SET office_status = NULL, office_status_at = NULL, office_status_note = NULL, office_status_by = NULL WHERE id = ?").run(id);
    db.prepare("INSERT INTO fleet_status_log (asset_id, before, after, date, note, by) VALUES (?, ?, ?, ?, ?, ?)").run(id, before || null, st || `${a.status || "blank"} (Tenna)`, date || null, note || null, by);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true };
}
export const statusLog = (id: number) => db.prepare("SELECT field, before, after, date, note, by, at FROM fleet_status_log WHERE asset_id = ? ORDER BY id DESC LIMIT 50").all(id);

/*
  The office's own yard and "who has it" for an asset (the user asked 2026-11-05), kept apart from Tenna's like the status:
  NULL = use Tenna's, "-" = none (in the field / nobody), otherwise the yard name or the employee number.
*/
for (const [c, t] of [["office_yard", "TEXT"], ["office_emp_no", "TEXT"], ["office_emp_name", "TEXT"], ["office_assign_at", "TEXT"]]) addColumn("fleet_assets", c, t);
addColumn("fleet_status_log", "field", "TEXT NOT NULL DEFAULT 'status'");
/** who has an asset, in SQL: the office's choice, else Tenna's ("-" = nobody) */
export const EMP_NO_SQL = (a: string) => `(CASE WHEN ${a}.office_emp_no IS NOT NULL THEN NULLIF(${a}.office_emp_no, '-') ELSE ${a}.emp_no END)`;
const logChange = (id: number, field: string, before: string | null, after: string | null, by: string) =>
  db.prepare("INSERT INTO fleet_status_log (asset_id, field, before, after, by) VALUES (?, ?, ?, ?, ?)").run(id, field, before, after, by);
export function setOfficeYard(id: number, yard: unknown, by: string) {
  const a = db.prepare("SELECT yard, office_yard FROM fleet_assets WHERE id = ?").get(id) as { yard: string | null; office_yard: string | null } | undefined;
  if (!a) throw new HoursError(404, "Asset not found");
  const y = yard == null || yard === "" ? null : str(yard, 80) === "-" ? "-" : str(yard, 80);
  const show = (v: string | null, t: string | null) => v == null ? `${t || "no yard"} (Tenna)` : v === "-" ? "In the field (no yard)" : v;
  db.prepare("UPDATE fleet_assets SET office_yard = ? WHERE id = ?").run(y, id);
  logChange(id, "yard", show(a.office_yard, a.yard), show(y, a.yard), by);
  return { ok: true };
}
export function setOfficeAssign(id: number, emp: unknown, by: string) {
  const a = db.prepare("SELECT emp_no, emp_name, office_emp_no, office_emp_name FROM fleet_assets WHERE id = ?").get(id) as { emp_no: string | null; emp_name: string | null; office_emp_no: string | null; office_emp_name: string | null } | undefined;
  if (!a) throw new HoursError(404, "Asset not found");
  let no: string | null = null, name: string | null = null;
  if (emp === "-") { no = "-"; }
  else if (emp != null && emp !== "") {
    const u = db.prepare("SELECT name, external_id AS e FROM users WHERE external_id = ? AND merged_into IS NULL ORDER BY active DESC LIMIT 1").get(str(emp, 20)) as { name: string; e: string } | undefined;
    if (!u) throw new HoursError(400, "Pick the person from the list (they need an employee number)");
    no = String(u.e); name = u.name;
  }
  const show = (n: string | null, nm: string | null, tn: string | null, tnm: string | null) => n == null ? `${tnm || tn || "nobody"} (Tenna)` : n === "-" ? "Nobody" : `${nm || ""} #${n}`;
  db.prepare("UPDATE fleet_assets SET office_emp_no = ?, office_emp_name = ?, office_assign_at = ? WHERE id = ?").run(no, name, no ? new Date().toISOString().slice(0, 10) : null, id);
  logChange(id, "assigned", show(a.office_emp_no, a.office_emp_name, a.emp_no, a.emp_name), show(no, name, a.emp_no, a.emp_name), by);
  return { ok: true };
}
/** people to pick for "who has it": active employees with an employee number, by name or number */
export function fleetPeople(q: string) {
  const s = str(q, 60); if (s.length < 2) return [];
  const like = `%${s}%`;
  return db.prepare(`SELECT u.id, u.name, u.external_id AS ext, s.name AS company FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id
    WHERE u.active = 1 AND u.merged_into IS NULL AND u.external_id IS NOT NULL AND u.external_id <> '' AND (u.name LIKE ? OR u.external_id LIKE ?) ORDER BY u.name LIMIT 12`).all(like, like);
}

/*
  Taking a fuel or idling report off (the user asked 2026-11-05, to replace a 3-month fuel report with one per month): its rows for that
  period are copied to fleet_fuel_removed / fleet_idle_removed (with who and when) and then taken off the pages. Loading it again puts it back.
*/
db.exec(`
  CREATE TABLE IF NOT EXISTS fleet_fuel_removed AS SELECT *, '' AS removed_by, '' AS removed_at FROM fleet_fuel WHERE 0;
  CREATE TABLE IF NOT EXISTS fleet_idle_removed AS SELECT *, '' AS removed_by, '' AS removed_at FROM fleet_idle WHERE 0;
`);
export function removePeriod(kind: string, from: unknown, to: unknown, by: string) {
  const t = kind === "fuel" ? "fleet_fuel" : kind === "idle" ? "fleet_idle" : ""; if (!t) throw new HoursError(400, "Pick fuel or idling");
  if (!isDay(from) || !isDay(to)) throw new HoursError(400, "Pick the period");
  const n = (db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE dfrom = ? AND dto = ?`).get(String(from), String(to)) as { n: number }).n;
  if (!n) throw new HoursError(404, "That period isn't loaded");
  db.exec("BEGIN");
  try {
    db.prepare(`INSERT INTO ${t}_removed SELECT *, ?, datetime('now') FROM ${t} WHERE dfrom = ? AND dto = ?`).run(by, String(from), String(to));
    db.prepare(`DELETE FROM ${t} WHERE dfrom = ? AND dto = ?`).run(String(from), String(to));
    db.prepare("INSERT INTO fleet_imports (by, file, kind, summary) VALUES (?, ?, ?, ?)").run(by, "", kind + "-removed", JSON.stringify({ from, to, assets: n }));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, removed: n };
}

/*
  Preventative maintenance (Tenna's PreventativeMaintenance export; the user asked 2026-11-05): each asset's service plans in Tenna, e.g.
  "500 Oil & Filter Service Heavy Equipment", due at 4,639.9 hours, every 450 hours. Where an asset has a Tenna plan, Hours & Service and
  Fleet Home go by it (hours left = due at minus the latest hours reading, so it stays current between uploads); assets without one keep
  the intervals set on the page. Tenna's exports can come in parts (the first was cut off at 100 rows), so an upload adds and updates
  plans (asset + service title) and never takes any off; a plan Tenna moves on after a service just gets its new due-at.
  Tenna puts a zero-width space after every value (readReport strips them).
*/
db.exec(`
  CREATE TABLE IF NOT EXISTS fleet_pm (
    asset_id INTEGER NOT NULL REFERENCES fleet_assets(id),
    title TEXT NOT NULL,
    request_type TEXT, trigger TEXT,
    unit TEXT NOT NULL DEFAULT 'hours',     -- hours | miles | date
    due_at REAL, due_date TEXT,             -- the hours/miles it's due at, or the date
    left_then REAL, pct REAL,               -- what Tenna said was left (negative = overdue) and % of the interval left, on the day
    every REAL, start_at REAL, end_at REAL, rule TEXT, reminder TEXT,
    cur_hours REAL, cur_miles REAL,         -- the asset's hours and miles on Tenna's export
    day TEXT NOT NULL, by TEXT, at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (asset_id, title)
  );
`);
export const isPmReport = (rows: Row[]) => rows.length > 0 && "Fleet No." in rows[0] && "Service Title" in rows[0] && "Service Due At" in rows[0];
const pmUnit = (r: Row) => { const t = str(r["Service Trigger"]) + " " + str(r["Next Service"]) + " " + str(r["Trigger Variable"]); return /mile/i.test(t) ? "miles" : /hour/i.test(t) ? "hours" : /day|week|month|year|date|time/i.test(t) ? "date" : "hours"; };
const pmDate = (v: unknown) => { const s = str(v); let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); if (m) return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`; m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[1]}-${m[2]}-${m[3]}` : ""; };
function pmPlan(r: Row) {
  const unit = pmUnit(r), next = str(r["Next Service"]), rule = str(r["Trigger Variable"], 200);
  const lm = next.match(/(-?[\d,.]+)\s*(hours?|hrs?|miles?|mi|days?)\s*(remaining|left|overdue|past)/i);
  const left = lm ? Number(lm[1].replace(/,/g, "")) * (/overdue|past/i.test(lm[3]) ? -1 : 1) : null;
  const ev = rule.match(/every\s+([\d,.]+)/i), st = rule.match(/starting at\s+([\d,.]+)/i), en = rule.match(/ending at\s+([\d,.]+)/i);
  const n = (m: RegExpMatchArray | null) => (m ? num(m[1]) : null);
  return {
    title: str(r["Service Title"], 160), request_type: str(r["Request Type"], 60) || null, trigger: str(r["Service Trigger"], 60) || null, unit,
    due_at: unit === "date" ? null : num(r["Service Due At"]), due_date: unit === "date" ? pmDate(r["Service Due At"]) || null : null,
    left_then: left != null && Number.isFinite(left) ? Math.round(left * 10) / 10 : null, pct: num(str(r["Percent Remaining"]).replace("%", "")),
    every: n(ev), start_at: n(st), end_at: n(en), rule: rule || null, reminder: str(r["Reminder"], 40) || null,
    cur_hours: num(r["Current Hours"]), cur_miles: num(r["Current Miles"]),
  };
}
export function importPm(rows: Row[], by: string, dry: boolean, file: string) {
  const fm = file.match(/(\d{4})-(\d{2})-(\d{2})/), day = fm ? `${fm[1]}-${fm[2]}-${fm[3]}` : new Date().toISOString().slice(0, 10);
  const plans = new Map<string, { ref: string; r: Row; p: ReturnType<typeof pmPlan> }>();
  for (const r of rows) { const ref = str(r["Fleet No."], 40), p = pmPlan(r); if (!ref || !p.title) continue; plans.set(ref + "|" + p.title, { ref, r, p }); }
  const have = new Set((db.prepare("SELECT ref FROM fleet_assets").all() as { ref: string }[]).map((a) => a.ref));
  const old = new Set((db.prepare("SELECT a.ref || '|' || p.title AS k FROM fleet_pm p JOIN fleet_assets a ON a.id = p.asset_id").all() as { k: string }[]).map((x) => x.k));
  const refs = new Set([...plans.values()].map((x) => x.ref)), count = (f: (x: { p: ReturnType<typeof pmPlan> }) => boolean) => [...plans.values()].filter(f).length;
  const titles = new Map<string, number>(); for (const { p } of plans.values()) titles.set(p.title, (titles.get(p.title) ?? 0) + 1);
  const units = new Map<string, number>(); for (const { p } of plans.values()) units.set(p.unit, (units.get(p.unit) ?? 0) + 1);
  const summary = {
    kind: "pm", day, rows: rows.length, plans: plans.size, assets: refs.size, matched: [...refs].filter((k) => have.has(k)).length, added: [...refs].filter((k) => !have.has(k)).length,
    newPlans: [...plans.keys()].filter((k) => !old.has(k)).length, updated: [...plans.keys()].filter((k) => old.has(k)).length, before: old.size,
    overdue: count(({ p }) => p.left_then != null && p.left_then < 0), titles: [...titles].sort((a, b) => b[1] - a[1]), units: [...units],
    cutOff: rows.length >= 100 && rows.length % 100 === 0, // Tenna stopped at a round number: probably not every plan
  };
  if (dry) return summary;
  const now = new Date().toISOString().slice(0, 19).replace("T", " ");
  db.exec("BEGIN");
  try {
    const add = db.prepare("INSERT INTO fleet_assets (ref, name, status, category, sub1, sub2, seen_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    const idOf = db.prepare("SELECT id FROM fleet_assets WHERE ref = ?");
    const put = db.prepare(`INSERT INTO fleet_pm (asset_id, title, request_type, trigger, unit, due_at, due_date, left_then, pct, every, start_at, end_at, rule, reminder, cur_hours, cur_miles, day, by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(asset_id, title) DO UPDATE SET request_type = excluded.request_type, trigger = excluded.trigger, unit = excluded.unit, due_at = excluded.due_at, due_date = excluded.due_date,
        left_then = excluded.left_then, pct = excluded.pct, every = excluded.every, start_at = excluded.start_at, end_at = excluded.end_at, rule = excluded.rule, reminder = excluded.reminder,
        cur_hours = excluded.cur_hours, cur_miles = excluded.cur_miles, day = excluded.day, by = excluded.by, at = datetime('now')
      WHERE excluded.day >= fleet_pm.day`); // an older export never undoes a newer one
    for (const { ref, r, p } of plans.values()) {
      if (!have.has(ref)) { add.run(ref, `${ref} - ${str(r["Asset Name"], 120)}`, str(r["Status"], 40) || null, str(r["Major Category"], 60) || null, str(r["Subcategory 1"], 60) || null, str(r["Subcategory 2"], 60) || null, now, now); have.add(ref); }
      put.run((idOf.get(ref) as { id: number }).id, p.title, p.request_type, p.trigger, p.unit, p.due_at, p.due_date, p.left_then, p.pct, p.every, p.start_at, p.end_at, p.rule, p.reminder, p.cur_hours, p.cur_miles, day, by);
    }
    db.prepare("INSERT INTO fleet_imports (by, file, kind, summary) VALUES (?, ?, ?, ?)").run(by, file, "pm", JSON.stringify(summary));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, ...summary };
}
/** every Tenna plan, for Hours & Service and Fleet Home */
const pmData = () => ({
  pm: db.prepare("SELECT asset_id AS a, title, unit, due_at, due_date, left_then, pct, every, start_at, end_at, rule, cur_hours, cur_miles, day FROM fleet_pm").all(),
  pmDay: (db.prepare("SELECT MAX(day) AS d FROM fleet_pm").get() as { d: string | null }).d,
});

/*
  Work orders (Tenna's WorkOrders export; the user asked 2026-11-05 for them as each asset's documentation, no page of their own): filed on
  the asset by Fleet No. and shown in its panel. The number is in the Title ("WO-02151 - bad vibration and bad exhaust fumes"; Work Order
  No. is blank). The file has two Status columns: the first is the work order's (Not Started / In Progress / Completed), the second the
  asset's (the reader names it Status_1). Exports can be partial (the first stopped at 100 rows), so an upload adds and updates work
  orders by number and never takes any off; an older export never undoes a newer one.
*/
db.exec(`
  CREATE TABLE IF NOT EXISTS fleet_wo (
    wo_no TEXT PRIMARY KEY,
    asset_id INTEGER NOT NULL REFERENCES fleet_assets(id),
    title TEXT, status TEXT, type TEXT, priority TEXT,
    sched_start TEXT, sched_end TEXT, completed TEXT, overdue_by REAL,
    created TEXT, created_by TEXT, approved_by TEXT, approvers TEXT, mechanics TEXT, vendors TEXT,
    hours_open REAL, hours_done REAL, miles_open REAL, miles_done REAL,
    bill_to TEXT, parts REAL, labor REAL, total REAL,
    day TEXT NOT NULL, by TEXT, at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_fleet_wo_asset ON fleet_wo(asset_id);
`);
export const isWoReport = (rows: Row[]) => rows.length > 0 && "Fleet No." in rows[0] && "Work Order No." in rows[0] && "Title" in rows[0];
/** "11/05/2026 - 07:42 AM (CST)" -> "2026-11-05 07:42" */
const woWhen = (v: unknown) => {
  const m = str(v).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s*-\s*(\d{1,2}):(\d{2})\s*(AM|PM))?/i); if (!m) return null;
  const d = `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`; if (!m[4]) return d;
  let h = Number(m[4]) % 12; if (/pm/i.test(m[6])) h += 12; return `${d} ${String(h).padStart(2, "0")}:${m[5]}`;
};
function woOf(r: Row) {
  const title = str(r["Title"], 300), m = title.match(/^(WO-?\d+)\s*-?\s*(.*)$/i);
  const no = str(r["Work Order No."], 40) || (m ? m[1].toUpperCase() : "");
  return {
    no, title: m ? m[2] || title : title, status: str(r["Status"], 40) || null, type: str(r["Work Order Type"], 60) || null, priority: str(r["Priority"], 30) || null,
    sched_start: woWhen(r["Scheduled Start"]), sched_end: woWhen(r["Scheduled End"]), completed: woWhen(r["Completed"]), overdue_by: num(r["Overdue By"]),
    created: woWhen(r["Created"]), created_by: str(r["Created By"], 80) || null, approved_by: str(r["Approved By"], 80) || null, approvers: str(r["Approvers"], 300) || null,
    mechanics: str(r["Mechanics"], 300) || null, vendors: str(r["Vendors"], 300) || null,
    hours_open: num(r["Hours at Creation"]), hours_done: num(r["Hours at Completion"]), miles_open: num(r["Miles at Creation"]), miles_done: num(r["Miles at Completion"]),
    bill_to: str(r["Bill to"], 60) || null, parts: num(r["Parts Cost Subtotal"]), labor: num(r["Labor Cost Subtotal"]), total: num(r["Work Order Total Cost"]),
  };
}
export function importWo(rows: Row[], by: string, dry: boolean, file: string) {
  const fm = file.match(/(\d{4})-(\d{2})-(\d{2})/), day = fm ? `${fm[1]}-${fm[2]}-${fm[3]}` : new Date().toISOString().slice(0, 10);
  const wos = new Map<string, { ref: string; r: Row; w: ReturnType<typeof woOf> }>();
  for (const r of rows) { const ref = str(r["Fleet No."], 40), w = woOf(r); if (ref && w.no) wos.set(w.no, { ref, r, w }); }
  const have = new Set((db.prepare("SELECT ref FROM fleet_assets").all() as { ref: string }[]).map((a) => a.ref));
  const old = new Map((db.prepare("SELECT wo_no, status FROM fleet_wo").all() as { wo_no: string; status: string }[]).map((x) => [x.wo_no, x.status]));
  const refs = new Set([...wos.values()].map((x) => x.ref)), st = new Map<string, number>();
  for (const { w } of wos.values()) st.set(w.status || "(none)", (st.get(w.status || "(none)") ?? 0) + 1);
  const dates = [...wos.values()].map((x) => (x.w.created || "").slice(0, 10)).filter(Boolean).sort();
  const summary = {
    kind: "wo", day, rows: rows.length, workOrders: wos.size, assets: refs.size, matched: [...refs].filter((k) => have.has(k)).length, added: [...refs].filter((k) => !have.has(k)).length,
    newWos: [...wos.keys()].filter((k) => !old.has(k)).length, updated: [...wos.keys()].filter((k) => old.has(k)).length,
    nowDone: [...wos.values()].filter(({ w }) => old.has(w.no) && old.get(w.no) !== "Completed" && w.status === "Completed").length, before: old.size,
    statuses: [...st].sort((a, b) => b[1] - a[1]), from: dates[0] || null, to: dates[dates.length - 1] || null,
    noNumber: rows.length - [...rows].filter((r) => woOf(r).no).length, cutOff: rows.length >= 100 && rows.length % 100 === 0,
  };
  if (dry) return summary;
  const now = new Date().toISOString().slice(0, 19).replace("T", " ");
  db.exec("BEGIN");
  try {
    const add = db.prepare("INSERT INTO fleet_assets (ref, name, status, category, sub1, sub2, seen_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    const idOf = db.prepare("SELECT id FROM fleet_assets WHERE ref = ?");
    const cols = ["asset_id", "title", "status", "type", "priority", "sched_start", "sched_end", "completed", "overdue_by", "created", "created_by", "approved_by", "approvers", "mechanics", "vendors",
      "hours_open", "hours_done", "miles_open", "miles_done", "bill_to", "parts", "labor", "total", "day", "by"];
    const put = db.prepare(`INSERT INTO fleet_wo (wo_no, ${cols.join(", ")}) VALUES (?, ${cols.map(() => "?").join(", ")})
      ON CONFLICT(wo_no) DO UPDATE SET ${cols.map((c) => `${c} = excluded.${c}`).join(", ")}, at = datetime('now') WHERE excluded.day >= fleet_wo.day`);
    for (const { ref, r, w } of wos.values()) {
      if (!have.has(ref)) { add.run(ref, `${ref} - ${str(r["Asset Name"], 120)}`, str(r["Status_1"], 40) || null, str(r["Major Category"], 60) || null, str(r["Subcategory 1"], 60) || null, str(r["Subcategory 2"], 60) || null, now, now); have.add(ref); }
      put.run(w.no, (idOf.get(ref) as { id: number }).id, w.title, w.status, w.type, w.priority, w.sched_start, w.sched_end, w.completed, w.overdue_by, w.created, w.created_by, w.approved_by, w.approvers,
        w.mechanics, w.vendors, w.hours_open, w.hours_done, w.miles_open, w.miles_done, w.bill_to, w.parts, w.labor, w.total, day, by);
    }
    db.prepare("INSERT INTO fleet_imports (by, file, kind, summary) VALUES (?, ?, ?, ?)").run(by, file, "wo", JSON.stringify(summary));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, ...summary };
}
/** one asset's work orders: open ones first, then newest */
export const assetWos = (id: number) => db.prepare(`SELECT wo_no, title, status, type, sched_end, completed, overdue_by, created, created_by, approved_by, mechanics, vendors,
  hours_open, hours_done, miles_open, miles_done, bill_to, total, day FROM fleet_wo WHERE asset_id = ? ORDER BY (status = 'Completed'), created DESC`).all(id);
