import { readGround, Ground } from "./dem";
import { toUtm, toLatLon, zoneOf } from "./geo";

/*
  What a RoboBid model is built from (all public, stored with the model so it opens without asking anyone again):
    - the ground: USGS 1-meter lidar (dem.ts)
    - an aerial photo: USDA NAIP through the USGS image service (public domain)
    - road lines and names: OpenStreetMap through the Overpass API (© OpenStreetMap contributors, credited on the model)
  The Azure Maps satellite and street pictures are not stored: the dashboard lays them on when the model is opened (index.html m3dSatellite).
*/
export type LatLon = [number, number];
export type Assets = { zone: number; ground: Ground; photo: string; roads: { name: string; kind: string; en: [number, number][] }[]; credits: string[]; builtAt: string };

const MARGIN = 120; // metres of ground around the route

export function routeBox(route: LatLon[]) {
  if (route.length < 2) throw new Error("Draw the route with at least two points");
  const zone = zoneOf(route.reduce((t, p) => t + p[1], 0) / route.length);
  const en = route.map(([la, lo]) => toUtm(la, lo, zone));
  const e0 = Math.floor(Math.min(...en.map((p) => p[0])) - MARGIN), e1 = Math.ceil(Math.max(...en.map((p) => p[0])) + MARGIN);
  const n0 = Math.ceil(Math.max(...en.map((p) => p[1])) + MARGIN), n1 = Math.floor(Math.min(...en.map((p) => p[1])) - MARGIN);
  const W = e1 - e0, H = n0 - n1;
  if (W > 6000 || H > 6000) throw new Error("That route covers more than about 3.5 miles across; split it into smaller models");
  const step = Math.max(2, Math.ceil(Math.max(W, H) / 420)); // ~420 points across at most, so it stays quick on a phone
  return { zone, en, e0, n0, W, H, step };
}

async function photo(zone: number, g: Ground): Promise<string> {
  const k = Math.min(1, 2048 / Math.max(g.w, g.h) * 0.5), pw = Math.round(g.w / 0.5 * k), ph = Math.round(g.h / 0.5 * k);
  const q = new URLSearchParams({ bbox: `${g.e0},${g.n0 - g.h},${g.e0 + g.w},${g.n0}`, bboxSR: String(26900 + zone), imageSR: String(26900 + zone), size: `${pw},${ph}`, format: "jpg", f: "image" });
  const r = await fetch(`https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer/exportImage?${q}`, { signal: AbortSignal.timeout(120000) });
  if (!r.ok || !/image/.test(r.headers.get("content-type") || "")) throw new Error(`The aerial photo service answered ${r.status}`);
  return "data:image/jpeg;base64," + Buffer.from(await r.arrayBuffer()).toString("base64");
}

async function roads(zone: number, g: Ground) {
  const ll = [[g.e0, g.n0], [g.e0 + g.w, g.n0 - g.h]].map(([E, N]) => toLatLon(E, N, zone));
  const [s, n] = [Math.min(ll[0][0], ll[1][0]), Math.max(ll[0][0], ll[1][0])], [w, e] = [Math.min(ll[0][1], ll[1][1]), Math.max(ll[0][1], ll[1][1])];
  const body = new URLSearchParams({ data: `[out:json][timeout:60];way["highway"](${s},${w},${n},${e});out geom tags;` });
  const r = await fetch("https://overpass-api.de/api/interpreter", { method: "POST", body, headers: { "User-Agent": "RoboBid road lines" }, signal: AbortSignal.timeout(90000) });
  if (!r.ok) return [];
  const d = (await r.json()) as { elements?: { tags?: Record<string, string>; geometry?: { lat: number; lon: number }[] }[] };
  return (d.elements || []).filter((x) => x.geometry?.length).map((x) => ({
    name: x.tags?.name || x.tags?.ref || "", kind: x.tags?.highway || "",
    en: x.geometry!.map((p) => toUtm(p.lat, p.lon, zone).map((v) => Math.round(v * 10) / 10) as [number, number]),
  }));
}

/** everything the model needs from outside, for a route drawn on the map */
export async function buildAssets(route: LatLon[]): Promise<Assets> {
  const b = routeBox(route);
  const ground = await readGround(b.zone, b.e0, b.n0, b.W, b.H, b.step);
  const [pic, rd] = await Promise.all([photo(b.zone, ground), roads(b.zone, ground).catch(() => [])]);
  return {
    zone: b.zone, ground, photo: pic, roads: rd, builtAt: new Date().toISOString(),
    credits: [`Ground: USGS 3DEP 1-meter lidar (${ground.survey}).`, "Aerial photo: USDA NAIP via the USGS.", "Road lines © OpenStreetMap contributors."],
  };
}
