import fs from "fs";
import path from "path";
import crypto from "crypto";
import { db, dataDir } from "./db";
import { lookUp, mapsOn } from "./maps";

/*
  One time (the owner, 2026-11-10: "draw the Major St as-built on the job map"): the hand-drawn Atmos As-Built Drawing for Major St.
  (Construction C 0825348, Atmos project 080.95666, 42 in. minimum cover, 2 pages) drawn on job 01-D01-00019's map:
  - the new main A1-T1: it starts on the Beaty St. end on the far side of Major St. (tied to the old line 01-T1), bores across the street
    to 0+50, then runs along the odd-numbered side (2805-2857) to the tie-in at Craig St. (12+28);
  - the bores, start of bore to end of bore as marked (SOB / EOB);
  - 27 service tees (one per house) and the fittings, valve and tie-in at their stations;
  - the old main marked with X's along the even-numbered side.
  Where the street is comes from Azure Maps (the two corners and one house on each side); the stations are spread along it in proportion.
  Runs once when it worked (meta asbuilt_major_st_2026, with what it did); tries again on the next start when the job or the map lookups
  aren't there. Everything it adds is an ordinary map item (it can be moved, changed or removed on the job's map).
*/
type LL = [number, number];
const FT_PER_DEG = 364567;
const toXY = (p: LL, o: LL): [number, number] => { const c = Math.cos(o[0] * Math.PI / 180); return [(p[1] - o[1]) * FT_PER_DEG * c, (p[0] - o[0]) * FT_PER_DEG]; };
const toLL = (x: number, y: number, o: LL): LL => { const c = Math.cos(o[0] * Math.PI / 180); return [+(o[0] + y / FT_PER_DEG).toFixed(7), +(o[1] + x / (FT_PER_DEG * c)).toFixed(7)]; };

const SVT = ["1+84", "1+90", "1+98", "2+74", "2+76", "3+39", "3+42", "4+12", "4+13", "4+83", "5+41", "5+59", "6+24", "6+43", "6+49", "7+31", "7+84",
  "7+99", "8+10", "8+91", "9+27", "10+05", "10+07", "10+72", "10+76", "10+90", "10+93"];
const FITTINGS: { st: string; type: "fitting" | "valve" | "tiein"; what: string; label: string }[] = [
  { st: "0+00", type: "fitting", what: "Coupling", label: "Coupling" },
  { st: "0+04", type: "fitting", what: "Cap", label: "MT / end cap" },
  { st: "0+04", type: "fitting", what: "Elbow", label: "Elbow (start of bore 1)" },
  { st: "0+48", type: "fitting", what: "Cap", label: "MT / end cap" },
  { st: "0+50", type: "fitting", what: "Elbow", label: "Elbow (end of bore 1, start of bore 2)" },
  { st: "5+55", type: "fitting", what: "Coupling", label: "Coupling (end of bore 2, start of bore 3)" },
  { st: "10+74", type: "fitting", what: "Coupling", label: "Coupling" },
  { st: "12+20", type: "valve", what: "", label: "Valve (new)" },
  { st: "12+21", type: "fitting", what: "Coupling", label: "Coupling" },
  { st: "12+28", type: "tiein", what: "", label: "Tie-in (HVTT) to 01-T1" },
];
const BORES: [string, string, string][] = [["0+04", "0+50", "Bore 1 (across Major St.)"], ["0+50", "5+55", "Bore 2"], ["5+55", "10+03", "Bore 3"], ["10+03", "12+20", "Bore 4 (end not marked; about the valve)"]];
const ft = (st: string) => { const [a, b] = st.split("+").map(Number); return a * 100 + b; };
const SRC = "From the Atmos As-Built Drawing for Major St. (Construction C 0825348, project 080.95666, 2 pages, 42 in. minimum cover). Stations are feet along the new main from 0+00 at the Beaty St. end; points are spread along the street from the map, so they're close, not surveyed.";

/** the drawing, given the two corners (Beaty, Craig) and a house on the odd side (2805) */
export function planMajor(beaty: LL, craig: LL, odd: LL) {
  const o = beaty, B = toXY(craig, o), len = Math.hypot(B[0], B[1]), ux = B[0] / len, uy = B[1] / len;
  let nx = -uy, ny = ux; const P = toXY(odd, o); if (P[0] * nx + P[1] * ny < 0) { nx = -nx; ny = -ny; } // the normal points to the odd side
  const OFF = 18, START = 40; // the main 18 ft off the middle of the street, starting about 40 ft past the corner
  const along = (s: number) => START + (s - 50) * ((len - START) / (1228 - 50)); // 0+50 .. 12+28 spread from just past Beaty to Craig
  const on = (s: number, side = 1): LL => { const a = s <= 50 ? START : along(s); const k = s <= 50 ? (-OFF + (2 * OFF) * Math.max(0, s - 4) / 46) : OFF; return toLL(ux * a + nx * k * side, uy * a + ny * k * side, o); };
  const mainPts: LL[] = [on(0), on(50), ...[200, 400, 600, 800, 1000, 1200].map((s) => on(s)), on(1228)];
  return {
    len: Math.round(len),
    main: mainPts,
    bores: BORES.map(([a, b, label]) => ({ label, pts: [ft(a), ...[100, 300, 500, 700, 900, 1100].filter((s) => s > ft(a) && s < ft(b)), ft(b)].map((s) => on(s)), a, b })),
    svt: SVT.map((s) => ({ st: s, at: on(ft(s)) })),
    fit: FITTINGS.map((f) => ({ ...f, at: on(ft(f.st)) })),
    old: [toLL(ux * 10 - nx * OFF, uy * 10 - ny * OFF, o), toLL(ux * (len - 10) - nx * OFF, uy * (len - 10) - ny * OFF, o)],
  };
}

export async function drawMajorAsBuilt(look = lookUp, on = mapsOn) {
  const KEY = "asbuilt_major_st_2026";
  if (db.prepare("SELECT 1 AS x FROM meta WHERE key = ?").get(KEY)) return;
  const job = (db.prepare("SELECT id, job_number AS n, description AS d FROM jobs WHERE job_number = '01-D01-00019'").get() as { id: number; n: string; d: string } | undefined);
  if (!job || !/major/i.test(job.d || "")) { console.log("Major St as-built: job 01-D01-00019 (Major St.) isn't on the dashboard; not drawn"); return; }
  if (!on()) { console.log("Major St as-built: no Azure Maps key here; not drawn"); return; }
  const city = { locality: "Fort Worth", adminDistrict: "TX" };
  try {
    const [b, c, odd] = [await look({ query: "Major St & Beaty St, Fort Worth, TX" }), await look({ query: "Major St & Craig St, Fort Worth, TX" }), await look({ addressLine: "2805 Major St", ...city })];
    const ok = (f: typeof b) => !!f && f.exact;
    if (!ok(b) || !ok(c) || !odd) { console.log("Major St as-built: the map couldn't place the corners", JSON.stringify({ b, c, odd })); return; }
    const plan = planMajor([b!.lat, b!.lon], [c!.lat, c!.lon], [odd.lat, odd.lon]);
    if (plan.len < 800 || plan.len > 2000) { console.log(`Major St as-built: Beaty to Craig came out ${plan.len} ft (the drawing says about 1,228); not drawn`, JSON.stringify({ b, c })); return; }
    const BY = "As-built drawing C 0825348";
    const ins = db.prepare("INSERT INTO job_map_items (job_id, kind, type, coords, label, event_date, note, details, line_id, created_by, created_by_id, src, src_ref) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, 'asbuilt:C0825348', 'Paper as-built C 0825348')");
    let n = 0;
    db.exec("BEGIN");
    try {
      const main = Number(ins.run(job.id, "line", "pipe", JSON.stringify(plan.main), "New main A1-T1 (0+00 to 12+28)", `${SRC} About 1,228 ft. Ties to the old line 01-T1 at the Beaty St. end (crossing Major St.) and at Craig St.`, JSON.stringify({ what: "New main" }), null, BY).lastInsertRowid); n++;
      for (const x of plan.bores) { ins.run(job.id, "line", "bore", JSON.stringify(x.pts), `${x.label} · ${x.a} to ${x.b}`, `${SRC} About ${ft(x.b) - ft(x.a)} ft.`, JSON.stringify({}), null, BY); n++; }
      for (const s of plan.svt) { ins.run(job.id, "event", "fitting", JSON.stringify(s.at), `Service tee · ${s.st}`, SRC, JSON.stringify({ what: "Tee" }), main, BY); n++; }
      for (const f of plan.fit) { ins.run(job.id, "event", f.type, JSON.stringify(f.at), `${f.label} · ${f.st}`, SRC, JSON.stringify(f.what ? { what: f.what } : {}), main, BY); n++; }
      ins.run(job.id, "line", "other", JSON.stringify(plan.old), "Old main (marked with X's on the as-built)", `${SRC} The as-built marks the existing main on the even-numbered side (2800-2856) with X's.`, JSON.stringify({ what: "Old main" }), null, BY); n++;
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(KEY, JSON.stringify({ at: new Date().toISOString(), job: job.n, items: n, len: plan.len, beaty: b!.found, craig: c!.found, odd: odd.found }));
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    console.log(`Major St as-built: ${n} items drawn on ${job.n}'s map (Beaty to Craig ${plan.len} ft; ${b!.found} / ${c!.found})`);
  } catch (e) { console.error("Major St as-built: not drawn", e); }
}

/*
  One time (the owner, 2026-11-10: "this is the construction order for that major st job. Can you take this and use it to give further
  context to the as built"): the Atmos Construction Order C 0825348 (project 080.95666, Major St., Fort Worth, Tarrant County; requested
  02/03/2026, construction started 07/08/2026, in service 09/24/2026) and its bill of materials, added to the as-built's map items:
  - pipe: A 1,209 ft of new 2" HDPE main (SDR 11, PE4710 Performance Pipe, made 07/04/26) bored; B 5 ft open cut; C 1,055 ft of old
    2" coated steel main abandoned; D 5 ft removed. Services: single-family residential, with excess flow valves (EFVs).
  - the red numbers on the as-built are the bill of materials items: 1 3/4"x2" tapping tee, 2 2" 90 deg elbows (2), 3 2" coupling SDR 9.33,
    4 2" valve (PolyValve USA), 5 2" couplings SDR 9.33 (4), 6 2"x4" high volume tapping tee, 7 3/4"x4" tapping tee, 8 3/4" end caps (2),
    9 3/4"x2" tapping tee, 10 3/4" end cap.
  Only items still as the as-built drew them (same label) are changed; their place on the map isn't touched. The construction order's
  GPS point (32.739458, -97.208903) is checked against the drawn main and the distance logged.
*/
const CO = "Construction order C 0825348 (Atmos project 080.95666): construction started 07/08/2026, in service 09/24/2026.";
const GF = "GF/Central";
const BOM: Record<string, { label: string; what?: string; size?: string; material?: string; note?: string }> = {
  "Coupling · 0+00": { label: "Coupling 2\" (item 5) · 0+00", what: "Coupling", size: "2\"", material: `${GF} 31000920, SDR 9.33, lot 1039225` },
  "MT / end cap · 0+04": { label: "Main tap: 3/4\" × 2\" tapping tee + 3/4\" end cap (items 1, 8) · 0+04", what: "Tee", size: "3/4\" × 2\"", material: `Tapping tee ${GF} 31009380 lot 1051819; end cap ${GF} 31000314 lot 1052468` },
  "Elbow (start of bore 1) · 0+04": { label: "Elbow 2\" 90° (item 2), start of bore 1 · 0+04", what: "Elbow", size: "2\"", material: `${GF} 31000040, SDR 11, lot 1050865` },
  "MT / end cap · 0+48": { label: "Main tap: 3/4\" × 2\" tapping tee + 3/4\" end cap (items 9, 10) · 0+48", what: "Tee", size: "3/4\" × 2\"", material: `Tapping tee ${GF} 31009380 lot 1058864; end cap ${GF} lot 1054341` },
  "Elbow (end of bore 1, start of bore 2) · 0+50": { label: "Elbow 2\" 90° (item 2), end of bore 1, start of bore 2 · 0+50", what: "Elbow", size: "2\"", material: `${GF} 31000040, SDR 11, lot 1050865` },
  "Coupling (end of bore 2, start of bore 3) · 5+55": { label: "Coupling 2\" (item 3), end of bore 2, start of bore 3 · 5+55", what: "Coupling", size: "2\"", material: `${GF}, SDR 9.33, lot 1051938` },
  "Coupling · 10+74": { label: "Coupling 2\" (item 5) · 10+74", what: "Coupling", size: "2\"", material: `${GF} 31000920, SDR 9.33, lot 1039225` },
  "Valve (new) · 12+20": { label: "Valve 2\", new (item 4) · 12+20", size: "2\"", material: "PolyValve USA 2-89111, SDR 11, lot 902794" },
  "Coupling · 12+21": { label: "Coupling 2\" (item 5) · 12+21", what: "Coupling", size: "2\"", material: `${GF} 31000920, SDR 9.33, lot 1039225` },
  "Tie-in (HVTT) to 01-T1 · 12+28": { label: "Tie-in to 01-T1: 2\" × 4\" high volume tapping tee (item 6) · 12+28", size: "2\" × 4\"", material: `${GF}, SDR 11, lot 1059037` },
  "New main A1-T1 (0+00 to 12+28)": { label: "New main A1-T1: 2\" HDPE (0+00 to 12+28)", what: "New main", size: "2\"", material: "HDPE PE4710 SDR 11 (Performance Pipe)",
    note: "Construction order: 1,209 ft of 2\" HDPE bored and 5 ft open cut (print line: 2\" Performance Pipe IPS DR11 PE4710 07/04/26)." },
  "Old main (marked with X's on the as-built)": { label: "Old main: 2\" coated steel, abandoned (1,055 ft)", what: "Old main", size: "2\"", material: "Coated steel (protected)",
    note: "Construction order: 1,055 ft of 2\" coated steel main abandoned, 5 ft of 2\" removed." },
};
/** distance (ft) from p to the closest spot on a line */
const offLine = (p: LL, cs: LL[]) => Math.min(...cs.slice(1).map((q, i) => { const a = toXY(cs[i], p), b = toXY(q, p), dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy, t = L2 ? Math.max(0, Math.min(1, -(a[0] * dx + a[1] * dy) / L2)) : 0; return Math.hypot(a[0] + dx * t, a[1] + dy * t); }));
export function addMajorConstructionOrder() {
  const KEY = "asbuilt_major_st_co_2026";
  if (db.prepare("SELECT 1 AS x FROM meta WHERE key = ?").get(KEY) || !db.prepare("SELECT 1 AS x FROM meta WHERE key = 'asbuilt_major_st_2026'").get()) return;
  const job = db.prepare("SELECT id FROM jobs WHERE job_number = '01-D01-00019'").get() as { id: number } | undefined; if (!job) return;
  const items = db.prepare("SELECT id, kind, type, label, note, details, coords FROM job_map_items WHERE job_id = ? AND created_by = 'As-built drawing C 0825348' AND removed_at IS NULL").all(job.id) as { id: number; kind: string; type: string; label: string; note: string | null; details: string; coords: string }[];
  const up = db.prepare("UPDATE job_map_items SET label = ?, note = ?, details = ?, event_date = COALESCE(?, event_date), updated_by = 'Construction order C 0825348', updated_at = datetime('now') WHERE id = ?");
  let changed = 0, skipped = 0, off = -1;
  db.exec("BEGIN");
  try {
    for (const x of items) {
      const det = JSON.parse(x.details || "{}"), b = BOM[x.label];
      let label = x.label, extra = CO, date: string | null = null;
      if (b) { label = b.label; if (b.what) det.what = b.what; if (b.size) det.size = b.size; if (b.material) det.material = b.material; if (b.note) extra = `${b.note} ${CO}`; if (x.label.startsWith("New main")) date = "2026-09-24"; }
      else if (/^Service tee · /.test(x.label)) { label = x.label.replace(/^Service tee/, "Service (SVT)"); extra = `A single-family residential service with an excess flow valve (EFV), per the construction order (its service fittings aren't on the order's bill of materials). ${CO}`; }
      else if (/^Bore \d/.test(x.label) && x.type === "bore") { det.size = "2\""; det.material = "HDPE SDR 11"; extra = `Construction order: the new 2" HDPE main was bored (1,209 ft). ${CO}`; }
      else { skipped++; continue; }
      up.run(label.slice(0, 120), `${x.note ? x.note + "\n" : ""}${extra}`.slice(0, 3000), JSON.stringify(det), date, x.id); changed++;
    }
    // the other main tap at the Craig St. end (red 7 and 8 on the as-built, on 01-T1 past Craig St.): placed at the tie-in
    const tie = items.find((x) => x.label === "Tie-in (HVTT) to 01-T1 · 12+28");
    if (tie) {
      db.prepare("INSERT INTO job_map_items (job_id, kind, type, coords, label, note, details, line_id, created_by, src, src_ref) SELECT job_id, 'event', 'fitting', coords, ?, ?, ?, line_id, 'As-built drawing C 0825348', src, src_ref FROM job_map_items WHERE id = ?")
        .run("Main tap: 3/4\" × 4\" tapping tee + 3/4\" end cap (items 7, 8) · 01-T1 at Craig St.", `On the old line 01-T1 just past Craig St. (its station 0+02 on the as-built). Placed at the tie-in; move it if needed. ${CO}`, JSON.stringify({ what: "Tee", size: "3/4\" × 4\"", material: `Tapping tee ${GF} 31009390 lot 1058580; end cap ${GF} 31000314 lot 1052468` }), tie.id);
      changed++;
    }
    // how far the construction order's GPS point is from the drawn main
    const main = items.find((x) => x.kind === "line" && x.type === "pipe");
    if (main) off = Math.round(offLine([32.739458, -97.208903], JSON.parse(main.coords) as LL[]));
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(KEY, JSON.stringify({ at: new Date().toISOString(), changed, skipped, gpsOffFt: off }));
    db.exec("COMMIT");
    console.log(`Major St construction order: ${changed} map items given its details (${skipped} left as they were); its GPS point is ${off} ft from the drawn main`);
  } catch (e) { db.exec("ROLLBACK"); console.error("Major St construction order: not added", e); }
}

/* One time (the owner, 2026-11-10: "yes, file both in the job files"): the two scans, shipped once in server/seed/major-st, go in job
   01-D01-00019's Files: the As-Built Drawing and the Construction Order (with its bill of materials). After it has run (meta
   asbuilt_major_st_files_2026) the seed folder is taken out of the code; the next deploy drops it. */
export function fileMajorDocs() {
  const KEY = "asbuilt_major_st_files_2026", dir = path.join(__dirname, "..", "seed", "major-st");
  if (db.prepare("SELECT 1 AS x FROM meta WHERE key = ?").get(KEY) || !fs.existsSync(dir)) return;
  const job = db.prepare("SELECT id FROM jobs WHERE job_number = '01-D01-00019'").get() as { id: number } | undefined; if (!job) return;
  const docs = [
    { file: "asbuilt.pdf", name: "Atmos As-Built Drawing C 0825348 - Major St.pdf", category: "As-built", desc: "Atmos As-Built Drawing, Major St. (Beaty St. to Craig St.), construction C 0825348, project 080.95666, 2 pages (hand drawn). Drawn on this job's map." },
    { file: "construction-order.pdf", name: "Atmos Construction Order C 0825348 - Major St.pdf", category: "Construction order", desc: "Atmos Construction Order C 0825348, project 080.95666, with its bill of materials: 1,209 ft 2\" HDPE bored, 1,055 ft 2\" steel abandoned; started 07/08/2026, in service 09/24/2026." },
  ];
  const to = path.join(dataDir, "job-files", String(job.id)); fs.mkdirSync(to, { recursive: true });
  let n = 0;
  for (const d of docs) {
    const src = path.join(dir, d.file); if (!fs.existsSync(src)) continue;
    if (db.prepare("SELECT 1 AS x FROM job_files WHERE job_id = ? AND name = ? AND removed_at IS NULL").get(job.id, d.name)) continue;
    const stored = crypto.randomUUID(); fs.copyFileSync(src, path.join(to, stored));
    db.prepare("INSERT INTO job_files (job_id, name, stored, category, description, size, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?)").run(job.id, d.name, stored, d.category, d.desc, fs.statSync(src).size, "Filed for the owner (2026-11-10)");
    n++;
  }
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(KEY, JSON.stringify({ at: new Date().toISOString(), filed: n }));
  console.log(`Major St: ${n} scan${n === 1 ? "" : "s"} filed in 01-D01-00019's Files`);
}
