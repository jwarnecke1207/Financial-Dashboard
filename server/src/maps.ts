import { Router } from "express";
import { centralToday } from "./shared";
import { db } from "./db";
import { signClaims, readClaims } from "./auth";
import { addrKey } from "./addr";

/*
  Azure Maps (the Permits map). AZURE_MAPS_KEY is set on the server with azure\set-secret.ps1 and never goes to the browser:
    - map pictures (tiles) come through this server: GET /maps/tile/:style/:z/:x/:y?t=, where t is a short-lived pass from
      GET /dash/maps/pass (signed in). The browser keeps each tile for a day, so a map costs little after the first look.
    - addresses are turned into map points here, once each, and kept in the geocodes table: permits and today's lineup crews by
      "address|city", jobs by the address in their description ("q|..."). The geocoder runs a minute after start, then every 10 minutes
      and whenever a map finds addresses waiting: today's lineup first, then open permits, recent jobs, recently finished permits.
  No key: the map says so and nothing is looked up.
*/
export const mapsOn = () => !!(process.env.AZURE_MAPS_KEY || "").trim();
const KEY = () => (process.env.AZURE_MAPS_KEY || "").trim();
const API = "https://atlas.microsoft.com";

db.exec(`
  CREATE TABLE IF NOT EXISTS geocodes (
    key TEXT PRIMARY KEY,                  -- the permit's address key | city
    lat REAL, lon REAL,                    -- null: couldn't be found
    exact INTEGER NOT NULL DEFAULT 0,      -- 1: the house address; 0: only the street or town
    found TEXT NOT NULL DEFAULT '',        -- what Azure Maps matched, for checking
    at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
export const geoKey = (key: string, city: string) => `${key}|${String(city || "").trim().toLowerCase()}`;

/* ---- map pictures ---- */
const STYLES: Record<string, string> = { road: "microsoft.base.road", satellite: "microsoft.imagery", dark: "microsoft.base.darkgrey", hybrid: "microsoft.base.hybrid.road" }; // hybrid: road lines and names, see-through, laid over satellite (3D models)
export const mapsRouter = Router(); // /maps (the pass is checked here, since <img> tiles can't send the sign-in header)
mapsRouter.get("/tile/:style/:z(\\d+)/:x(\\d+)/:y(\\d+)", async (req, res) => {
  const c = readClaims(String(req.query.t || ""));
  if (!c || c.p !== "tiles") return res.status(401).end();
  const set = STYLES[req.params.style]; const z = Number(req.params.z), x = Number(req.params.x), y = Number(req.params.y);
  if (!set || !mapsOn() || z > 20 || x >= 2 ** z || y >= 2 ** z) return res.status(404).end();
  try {
    const r = await fetch(`${API}/map/tile?api-version=2024-04-01&tilesetId=${set}&zoom=${z}&x=${x}&y=${y}&tileSize=256&language=en-US&view=Auto`, { headers: { "subscription-key": KEY() }, signal: AbortSignal.timeout(15000) }); // (a hung call can't hold the map lookups: the check-up, 2026-11-17)
    if (!r.ok) return res.status(r.status === 404 ? 404 : 502).end();
    res.setHeader("Content-Type", r.headers.get("content-type") || "image/png");
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.end(Buffer.from(await r.arrayBuffer()));
  } catch { res.status(502).end(); }
});
/** A pass for the map pictures, good for 12 hours. */
export const tilePass = (userId: number) => signClaims({ p: "tiles", uid: userId }, 12 * 3600);

/* ---- permit addresses to map points ---- */
const AREA = { s: 25.8, n: 37.1, w: -106.7, e: -89.6 }; // Texas and the states around it
let running = false, stopUntil = 0, warned = "";
type Found = { lat: number; lon: number; exact: boolean; found: string } | null;
export async function lookUp(params: Record<string, string>): Promise<Found> {
  // a typed address ("query", for jobs) can't be sent with the structured parts, so it's kept to this part of the country with bbox instead
  const q = new URLSearchParams({ "api-version": "2023-06-01", top: "1", ...(params.query ? { bbox: `${AREA.w},${AREA.s},${AREA.e},${AREA.n}` } : { countryRegion: "US" }), ...params });
  const r = await fetch(`${API}/geocode?${q}`, { headers: { "subscription-key": KEY() }, signal: AbortSignal.timeout(15000) }); // (a hung call can't hold the map lookups: the check-up, 2026-11-17)
  if (r.status === 401 || r.status === 403) throw Object.assign(new Error("Azure Maps turned the key down"), { stop: 6 * 3600e3 });
  if (r.status === 429) throw Object.assign(new Error("Azure Maps asked to slow down"), { stop: 15 * 60e3 });
  if (r.status === 400) { const e = ((await r.json().catch(() => ({}))) as { error?: { message?: string } }).error?.message || ""; throw Object.assign(new Error(`Azure Maps turned one address down (${e.slice(0, 160)})`), { one: true }); }
  if (!r.ok) throw Object.assign(new Error(`Azure Maps answered ${r.status}`), { stop: 30 * 60e3 });
  const f = ((await r.json()) as { features?: { geometry?: { coordinates?: number[] }; properties?: { type?: string; matchCodes?: string[]; address?: { formattedAddress?: string } } }[] }).features?.[0];
  const [lon, lat] = f?.geometry?.coordinates ?? [];
  if (typeof lat !== "number" || typeof lon !== "number" || lat < AREA.s || lat > AREA.n || lon < AREA.w || lon > AREA.e) return null;
  const t = f!.properties?.type || "", up = (f!.properties?.matchCodes || []).includes("UpHierarchy");
  return { lat, lon, exact: !up && ["Address", "RoadBlock", "RoadIntersection"].includes(t), found: `${f!.properties?.address?.formattedAddress || ""} (${t || "?"})`.slice(0, 200) };
}
const street = (address: string, city: string) => { const p: Record<string, string> = { addressLine: address, adminDistrict: "TX" }; if (city.trim()) p.locality = city.trim(); return p; };

/* Only permits worth a lookup: open ones, and ones finished in the last 90 days (done: the day it was done; cancelled ones have no
   such date, so the day it came in). Older finished permits aren't looked up (the user asked, 2026-11-03); ones already looked up stay. */
type Dated = { status: string; done_at: string | null; req_date: string; updated_at: string };
export const DATED = "status, done_at, req_date, updated_at";
const ago90 = () => new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
export const worthLookUp = (r: Dated) => r.status === "open" || (r.done_at || r.req_date || r.updated_at || "") >= ago90();

/* Jobs: the address in the description, e.g. "HOUR - 1100 W Richardson St. - Longview, TX (D04-01184)" -> "1100 W Richardson St., Longview, TX".
   No town and state in it ("TM Ranger 8" Caliper", "Non-billable"): no place, so it isn't looked up. Only the town: placed at the town. */
const ST = "TX|OK|LA|NM|AR|Texas";
export function jobPlace(desc: string) {
  const parts = String(desc || "").replace(/\([^)]*\)?/g, " ").split(/\s*-\s+|\s+-\s*/).map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean);
  const st = (x: string) => (x.length === 2 ? x.toUpperCase() : "TX");
  for (let i = parts.length - 1; i >= 0; i--) {
    const both = parts[i].match(new RegExp(`^(.*\\d.*?),\\s*([A-Za-z][A-Za-z .']*?),?\\s+(${ST})\\b`, "i")); // "1100 W Richardson St, Longview, TX"
    if (both) return `${both[1].trim()}, ${both[2].trim()}, ${st(both[3])}`;
    const town = parts[i].match(new RegExp(`^([A-Za-z][A-Za-z .']*?),?\\s+(${ST})\\b`, "i"));
    if (!town) continue;
    const before = i > 0 && /\d|\b(st|rd|dr|ave|ln|blvd|hwy|fm|pkwy|cir|ct|way|trl|pl)\b/i.test(parts[i - 1]) ? parts[i - 1] + ", " : "";
    return `${before}${town[1].trim()}, ${st(town[2])}`;
  }
  return "";
}
const jobKey = (place: string) => "q|" + place.toLowerCase().replace(/\s+/g, " ");
/** Jobs worth a lookup: open, and worked in the last 90 days (every job was added when the job list was loaded in October 2026, so the
    day a job was added says nothing). A new job is looked up once time goes on it. job number -> place */
function recentJobs() {
  const cut = ago90();
  const last = new Map((db.prepare("SELECT job_id AS j, max(date) AS d FROM time_entries GROUP BY job_id").all() as unknown as { j: number; d: string }[]).map((x) => [x.j, x.d]));
  const out = new Map<string, string>();
  for (const j of db.prepare("SELECT id, job_number AS n, description AS d FROM jobs WHERE closed_at IS NULL AND COALESCE(status, '') <> 'closed'").all() as unknown as { id: number; n: string; d: string }[])
    if ((last.get(j.id) || "") >= cut) { const p = jobPlace(j.d); if (p) out.set(j.n, p); }
  return out;
}

/* Today's lineup (Central time): each crew with a street address, where it's working today. */
export { centralToday }; // (now in shared.ts)
type Crew = { lv?: string; foreman?: string; job?: string; address?: string; city?: string; type?: string };
export function lineupCrews(date = centralToday()) {
  const out: { area: string; lv: string; foreman: string; job: string; address: string; city: string; type: string; key: string }[] = [];
  for (const s of db.prepare("SELECT area, crews FROM lineup_sections WHERE date = ? ORDER BY sort, id").all(date) as unknown as { area: string; crews: string }[])
    for (const c of JSON.parse(s.crews || "[]") as Crew[]) {
      const address = String(c.address || "").trim(), city = String(c.city || "").trim();
      if (!/\d/.test(address) || !/[a-z]{2}/i.test(address)) continue; // a real street address only
      out.push({ area: s.area, lv: c.lv || "", foreman: c.foreman || "", job: String(c.job || "").trim(), address, city, type: c.type || "", key: geoKey(addrKey(address), city) });
    }
  return out;
}

/** Look up addresses that aren't on a map yet (up to `max`): today's lineup, open permits, recent jobs, then recently finished permits. */
export async function geocodePermits(max = 400, lineupDate?: string) {
  if (running || !mapsOn() || Date.now() < stopUntil) return;
  running = true;
  try {
    const have = new Set((db.prepare("SELECT key FROM geocodes").all() as unknown as { key: string }[]).map((g) => g.key));
    const todo = new Map<string, Record<string, string>>(), add = (k: string, p: Record<string, string>) => { if (todo.size < max && !have.has(k) && !todo.has(k)) todo.set(k, p); };
    for (const c of lineupCrews(lineupDate)) add(c.key, street(c.address, c.city)); // the lineup day being looked at (else today's) first
    const permits = db.prepare(`SELECT key, address, city, ${DATED} FROM permits WHERE address <> '' ORDER BY id DESC`).all() as unknown as ({ key: string; address: string; city: string } & Dated)[];
    for (const p of permits) if (p.status === "open") add(geoKey(p.key, p.city), street(p.address, p.city));
    const gAll = allPoints();
    for (const place of recentJobs().values()) { add(jobKey(place), { query: place }); const t = townToCheck(place, gAll.get(jobKey(place))); if (t) add(jobKey(t), { query: t }); }
    for (const p of permits) if (p.status !== "open" && worthLookUp(p)) add(geoKey(p.key, p.city), street(p.address, p.city));
    const put = db.prepare("INSERT OR REPLACE INTO geocodes (key, lat, lon, exact, found) VALUES (?, ?, ?, ?, ?)");
    let n = 0, bad = 0;
    for (const [k, p] of todo) {
      let g: Found;
      try { g = await lookUp(p); bad = 0; }
      catch (e) { // one address turned down: skip it (tried again next round); several in a row means something's wrong with the asking, so stop
        if (!(e as { one?: boolean }).one || ++bad >= 5) throw e;
        if (bad === 1) console.log(`Maps: ${(e as Error).message}`); continue;
      }
      put.run(k, g?.lat ?? null, g?.lon ?? null, g?.exact ? 1 : 0, g?.found ?? "not found"); n++;
      await new Promise((r) => setTimeout(r, 250)); // about 4 a second
    }
    if (n) console.log(`Maps: ${n} address${n === 1 ? "" : "es"} looked up.`);
    warned = "";
  } catch (e) {
    const er = e as Error & { stop?: number }; stopUntil = Date.now() + (er.stop ?? 30 * 60e3); // (5 turned down in a row: 30 minutes)
    if (warned !== er.message) console.log(`Maps: ${er.message}; trying again later.`); warned = er.message;
  } finally { running = false; }
}
/** A job's map was opened and its address was never looked up (not worked in 90 days): look it up now, and its town for the check.
    At most two lookups, each kept for good; gives up after a few seconds (the map then shows it next time). */
export async function lookUpJob(place: string) {
  if (!place || !mapsOn() || Date.now() < stopUntil) return;
  const put = db.prepare("INSERT OR REPLACE INTO geocodes (key, lat, lon, exact, found) VALUES (?, ?, ?, ?, ?)");
  const one = async (q: string) => {
    if (db.prepare("SELECT 1 AS x FROM geocodes WHERE key = ?").get(jobKey(q))) return;
    const g = await lookUp({ query: q }); put.run(jobKey(q), g?.lat ?? null, g?.lon ?? null, g?.exact ? 1 : 0, g?.found ?? "not found");
  };
  try {
    await one(place);
    const t = townToCheck(place, allPoints().get(jobKey(place))); if (t) await one(t);
  } catch (e) { const er = e as Error & { stop?: number; one?: boolean }; if (!er.one) stopUntil = Date.now() + (er.stop ?? 30 * 60e3); console.log(`Maps: ${er.message}`); }
}
export function startGeocoder() {
  setTimeout(() => void geocodePermits(), 60e3);
  setInterval(() => void geocodePermits(), 10 * 60e3).unref();
}
type Pt = [number, number, number];
type Geo = { key: string; lat: number | null; lon: number | null; exact: number; found: string };
const allPoints = () => new Map((db.prepare("SELECT key, lat, lon, exact, found FROM geocodes").all() as unknown as Geo[]).map((x) => [x.key, x]));

/* A job's pin has to be in (or near) the town its description names (the owner, 2026-11-10, after "Power Way, Midlothian, TX" was put by
   Krum): kept when what Azure Maps matched names that town, or when it's within 20 miles of the town's own point (each town looked up
   once). Further away: no pin ("far"). Not known yet (the town not looked up): kept. */
const townOf = (place: string) => { const p = place.split(",").map((x) => x.trim()).filter(Boolean); return p.length >= 3 ? `${p[p.length - 2]}, ${p[p.length - 1]}` : ""; };
const miles = (a: { lat: number; lon: number }, b: { lat: number; lon: number }) => {
  const r = (d: number) => (d * Math.PI) / 180, dLat = r(b.lat - a.lat), dLon = r(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 3959 * 2 * Math.asin(Math.sqrt(h));
};
/** the town to look up so a job's pin can be checked ("" when there's nothing to check) */
const townToCheck = (place: string, x: Geo | undefined) => { const t = townOf(place); if (!t || !x || x.lat == null) return ""; const town = t.split(",")[0].toLowerCase(); return x.found.toLowerCase().includes(town) ? "" : t; };
function farFromTown(place: string, x: Geo, g: Map<string, Geo>): boolean {
  const t = townToCheck(place, x); if (!t) return false;
  const c = g.get(jobKey(t)); if (!c || c.lat == null || c.lon == null) return false;
  return miles({ lat: x.lat!, lon: x.lon! }, { lat: c.lat, lon: c.lon }) > 20;
}
const pt = (x: { lat: number | null; lon: number | null; exact: number }): Pt | null => (x.lat == null || x.lon == null ? null : [Math.round(x.lat * 1e6) / 1e6, Math.round(x.lon * 1e6) / 1e6, x.exact]);
/** Typed places (a bid's location: routes/bids.ts) looked up like a job's, kept for good in geocodes (shared with jobs). At most `max` new
    lookups per call, for `ms` at most; the rest wait for the next call. place -> [lat, lon, exact], null (not found) or undefined (not yet). */
export async function placePoints(places: string[], max = 8, ms = 6000): Promise<Map<string, Pt | null | undefined>> {
  const uniq = [...new Set(places.map((x) => x.trim()).filter(Boolean))], g = allPoints();
  const todo = uniq.filter((q) => !g.has(jobKey(q))).slice(0, max);
  if (todo.length && mapsOn() && Date.now() >= stopUntil) {
    const put = db.prepare("INSERT OR REPLACE INTO geocodes (key, lat, lon, exact, found) VALUES (?, ?, ?, ?, ?)"), until = Date.now() + ms;
    for (const q of todo) {
      if (Date.now() > until) break;
      try { const f = await lookUp({ query: q }); put.run(jobKey(q), f?.lat ?? null, f?.lon ?? null, f?.exact ? 1 : 0, f?.found ?? "not found"); }
      catch (e) { const er = e as Error & { stop?: number; one?: boolean }; if (er.one) { put.run(jobKey(q), null, null, 0, "not found"); continue; } stopUntil = Date.now() + (er.stop ?? 30 * 60e3); console.log(`Maps: ${er.message}`); break; }
    }
  }
  const g2 = todo.length ? allPoints() : g;
  return new Map(uniq.map((q) => { const x = g2.get(jobKey(q)); return [q, x ? pt(x) : undefined]; }));
}
/** The map points for these permits: id -> [lat, lon, exact]; plus the ones still waiting to be looked up and the ones that couldn't be found. */
export function permitPoints(rows: ({ id: number; key: string; city: string } & Dated)[]) {
  const g = allPoints();
  const pts: Record<number, Pt> = {}, waiting: number[] = [], missing: number[] = [], old: number[] = [];
  for (const r of rows) {
    const x = g.get(geoKey(r.key, r.city)), p = x && pt(x);
    if (!x) (worthLookUp(r) ? waiting : old).push(r.id); else if (!p) missing.push(r.id); else pts[r.id] = p;
  }
  return { pts, waiting, missing, old };
}
/** The Lineup page's map: a day's crews with a street address, each with its point (or waiting to be looked up). */
export function lineupPoints(date: string) {
  const g = allPoints();
  return lineupCrews(date).map(({ key, ...c }) => { const x = g.get(key); return { ...c, pt: x ? pt(x) : null, waiting: !x }; });
}
/** The Jobs map: for these jobs, job number -> point; waiting (recent, not looked up yet), missing (looked up, not found),
    noPlace (no town in the description), old (not worked in 90 days, never looked up). Plus today's lineup crews with their points. */
export function jobPoints(jobs: { job_number: string; description: string; pin_lat?: number | null; pin_lon?: number | null }[]) {
  const g = allPoints(), recent = recentJobs();
  const pts: Record<string, Pt> = {}, waiting: string[] = [], missing: string[] = [], noPlace: string[] = [], old: string[] = [], far: string[] = [];
  for (const j of jobs) {
    if (j.pin_lat != null && j.pin_lon != null) { pts[j.job_number] = [j.pin_lat, j.pin_lon, 1]; continue; } // placed by hand on its map
    const place = jobPlace(j.description); if (!place) { noPlace.push(j.job_number); continue; }
    const x = g.get(jobKey(place)), p = x && pt(x);
    if (!x) (recent.has(j.job_number) ? waiting : old).push(j.job_number); else if (!p) missing.push(j.job_number); else if (farFromTown(place, x, g)) far.push(j.job_number); else pts[j.job_number] = p;
  }
  const crews = lineupCrews().map(({ key, ...c }) => { const x = g.get(key); return { ...c, pt: x ? pt(x) : null, waiting: !x }; });
  return { pts, waiting, missing, noPlace, old, far, lineup: { date: centralToday(), crews } };
}
