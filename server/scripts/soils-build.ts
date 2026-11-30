/*
  A county's soil file by hand (the dashboard's Counties panel on the soil box does the same: routes/soils.ts POST /load).
  Run from server/:  npx tsx scripts/soils-build.ts "<the USDA Web Soil Survey zip, or the unzipped folder>"
  Writes server/soils/<AREA>.json (shipped with the code; a county loaded on the dashboard is kept in the data folder instead and wins).
*/
import fs from "fs";
import path from "path";
import { buildSoilArea, soilZipFiles, SOIL_FILES } from "../src/soilsBuild";

const src = process.argv[2];
if (!src) { console.error('Usage: npx tsx scripts/soils-build.ts "<zip or unzipped folder>"'); process.exit(1); }
let get: (re: RegExp) => Uint8Array | null;
if (fs.statSync(src).isDirectory()) {
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  const files = walk(src).filter((f) => SOIL_FILES.test(path.basename(f)));
  get = (re) => { const f = files.find((x) => re.test(path.basename(x).toLowerCase())); return f ? fs.readFileSync(f) : null; };
} else get = soilZipFiles(fs.readFileSync(src));
const out = buildSoilArea(get);
const dir = path.join(__dirname, "..", "soils"); fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `${out.area}.json`); fs.writeFileSync(file, JSON.stringify(out));
console.log(`${out.area} ${out.name}: ${Object.keys(out.units).length} map units, ${out.polys.length} areas; ${(fs.statSync(file).size / 1e6).toFixed(1)} MB -> ${file}`);
