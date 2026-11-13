import { toLatLon } from "./geo";

/*
  The real ground for a RoboBid model: USGS 3DEP 1-meter lidar elevation (public domain). The tiles are big (300-400 MB GeoTIFFs, 10 km
  square), but they are tiled inside (256 or 512 px blocks), so only the blocks over the job are read, by HTTP range requests (a few MB).
  Found with The National Map API by the job's box; newest survey first, older ones fill any gap. Heights come back in feet ×10 (Uint16).
*/
const TNM = "https://tnmaccess.nationalmap.gov/api/v1/products";
const UA = { "User-Agent": "RoboBid ground reader" };

async function range(url: string, a: number, b: number): Promise<Buffer> {
  const r = await fetch(url, { headers: { ...UA, Range: `bytes=${a}-${b}` }, signal: AbortSignal.timeout(120000) });
  if (r.status !== 206 && r.status !== 200) throw new Error(`USGS answered ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

function lzw(data: Buffer, expect: number): Buffer { // TIFF LZW: MSB first, early change
  const out = Buffer.alloc(expect); let o = 0;
  let table: Buffer[] = []; const reset = () => { table = []; for (let i = 0; i < 256; i++) table.push(Buffer.from([i])); table.push(Buffer.alloc(0), Buffer.alloc(0)); };
  reset(); let bits = 9, pos = 0, prev: Buffer | null = null; const n = data.length * 8;
  while (pos + bits <= n) {
    const byte = pos >> 3, chunk = ((data[byte] << 24) | ((data[byte + 1] ?? 0) << 16) | ((data[byte + 2] ?? 0) << 8) | (data[byte + 3] ?? 0)) >>> 0;
    const code = (chunk >>> (32 - (pos & 7) - bits)) & ((1 << bits) - 1); pos += bits;
    if (code === 256) { reset(); bits = 9; prev = null; continue; }
    if (code === 257) break;
    let entry: Buffer;
    if (prev === null) entry = table[code];
    else { entry = code < table.length ? table[code] : Buffer.concat([prev, prev.subarray(0, 1)]); table.push(Buffer.concat([prev, entry.subarray(0, 1)])); }
    if (o + entry.length > expect) { entry.copy(out, o, 0, expect - o); o = expect; break; }
    entry.copy(out, o); o += entry.length; prev = entry;
    if (table.length + 1 >= (1 << bits) && bits < 12) bits++;
  }
  return out;
}

type Tile = { url: string; date: string };
async function findTiles(box: { s: number; w: number; n: number; e: number }): Promise<Tile[]> {
  const q = new URLSearchParams({ datasets: "Digital Elevation Model (DEM) 1 meter", bbox: `${box.w},${box.s},${box.e},${box.n}`, outputFormat: "JSON", max: "40" });
  let r: Response | null = null;
  for (let k = 0; k < 4; k++) { // the USGS search is slow at times (504s): try again a few times
    try { r = await fetch(`${TNM}?${q}`, { headers: UA, signal: AbortSignal.timeout(60000) }); if (r.ok) break; } catch { r = null; }
    await new Promise((ok) => setTimeout(ok, 3000 * (k + 1)));
  }
  if (!r?.ok) throw new Error(`The USGS ground search isn't answering right now (${r?.status ?? "no answer"}); try Build again in a few minutes`);
  const d = (await r.json()) as { items?: { downloadURL?: string; publicationDate?: string; format?: string }[] };
  return (d.items || []).filter((i) => i.downloadURL && /tif/i.test(i.downloadURL)).map((i) => ({ url: i.downloadURL!, date: i.publicationDate || "" }))
    .sort((a, b) => b.date.localeCompare(a.date)); // newest first
}

/** read the part of one tile inside [e0, e0+W) x (n0-H, n0] (UTM metres, 1 m cells) into grid (NaN = no data yet) */
async function readInto(url: string, zone: number, e0: number, n0: number, W: number, H: number, grid: Float32Array): Promise<number> {
  const h = await range(url, 0, 262143);
  const le = h[0] === 0x49; const u16 = (o: number) => (le ? h.readUInt16LE(o) : h.readUInt16BE(o)), u32 = (o: number) => (le ? h.readUInt32LE(o) : h.readUInt32BE(o)), f64 = (o: number) => (le ? h.readDoubleLE(o) : h.readDoubleBE(o));
  const off = u32(4), cnt = u16(off), tags: Record<number, number[] | string> = {};
  for (let i = 0; i < cnt; i++) {
    const p = off + 2 + 12 * i, tag = u16(p), typ = u16(p + 2), c = u32(p + 4), size = ({ 2: 1, 3: 2, 4: 4, 12: 8, 16: 8 } as Record<number, number>)[typ] * c;
    const at = size <= 4 ? p + 8 : u32(p + 8); if (at + size > h.length) continue;
    if (typ === 2) tags[tag] = h.toString("latin1", at, at + size).replace(/\0.*$/, "");
    else tags[tag] = Array.from({ length: c }, (_, k) => (typ === 3 ? u16(at + 2 * k) : typ === 4 ? u32(at + 4 * k) : f64(at + 8 * k)));
  }
  const num = (t: number) => (tags[t] as number[] | undefined) ?? [];
  const [TW, TH, Wt, Ht] = [num(322)[0], num(323)[0], num(256)[0], num(257)[0]];
  if (num(259)[0] !== 5 || num(339)[0] !== 3 || num(258)[0] !== 32 || ![1, 3].includes(num(317)[0])) throw new Error("This USGS file is packed in a way RoboBid doesn't read yet");
  const gk = num(34735); let epsg = 0; for (let k = 0; k < (gk[3] || 0); k++) if ([3072, 2048].includes(gk[4 + 4 * k])) epsg = gk[4 + 4 * k + 3];
  if (epsg && epsg % 100 !== zone) return 0; // a tile in another UTM zone: skip it (rare; the job box is in one zone)
  const [sx, sy] = num(33550), X0 = num(33922)[3], Y0 = num(33922)[4], nodata = Number(tags[42113] ?? -999999);
  const offs = num(324), cnts = num(325), tpr = Math.ceil(Wt / TW), pred = num(317)[0];
  const c0 = Math.max(0, Math.floor((e0 - X0) / sx)), c1 = Math.min(Wt - 1, Math.floor((e0 + W - X0) / sx)), r0 = Math.max(0, Math.floor((Y0 - n0) / sy)), r1 = Math.min(Ht - 1, Math.floor((Y0 - (n0 - H)) / sy));
  if (c0 > c1 || r0 > r1) return 0;
  let filled = 0;
  for (let tr = Math.floor(r0 / TH); tr <= Math.floor(r1 / TH); tr++) for (let tc = Math.floor(c0 / TW); tc <= Math.floor(c1 / TW); tc++) {
    const k = tr * tpr + tc; if (!cnts[k]) continue;
    const raw = lzw(await range(url, offs[k], offs[k] + cnts[k] - 1), TW * TH * 4);
    let px: Float32Array;
    if (pred === 3) { // floating-point predictor: undo byte differences per row, then the bytes sit in planes, most significant first
      px = new Float32Array(TW * TH); const row = Buffer.alloc(TW * 4), dv = new DataView(new ArrayBuffer(4));
      for (let y = 0; y < TH; y++) {
        raw.copy(row, 0, y * TW * 4, (y + 1) * TW * 4); for (let i = 1; i < row.length; i++) row[i] = (row[i] + row[i - 1]) & 255;
        for (let i = 0; i < TW; i++) { dv.setUint8(0, row[i]); dv.setUint8(1, row[i + TW]); dv.setUint8(2, row[i + 2 * TW]); dv.setUint8(3, row[i + 3 * TW]); px[y * TW + i] = dv.getFloat32(0, false); }
      }
    } else { px = new Float32Array(TW * TH); for (let i = 0; i < TW * TH; i++) px[i] = le ? raw.readFloatLE(i * 4) : raw.readFloatBE(i * 4); }
    for (let y = 0; y < TH; y++) {
      const R = tr * TH + y; if (R < r0 || R > r1) continue;
      const N = Y0 - (R + 0.5) * sy, gy = Math.floor(n0 - N); if (gy < 0 || gy >= H) continue;
      for (let x = 0; x < TW; x++) {
        const Cc = tc * TW + x; if (Cc < c0 || Cc > c1) continue;
        const E = X0 + (Cc + 0.5) * sx, gx = Math.floor(E - e0); if (gx < 0 || gx >= W) continue;
        const v = px[y * TW + x]; if (!(v > -1000) || v === nodata || !Number.isNaN(grid[gy * W + gx])) continue;
        grid[gy * W + gx] = v; filled++;
      }
    }
  }
  return filled;
}

export type Ground = { e0: number; n0: number; w: number; h: number; step: number; cols: number; rows: number; b64: string; survey: string };
/** the ground over a UTM box (metres), sampled every `step` m, heights in feet ×10 */
export async function readGround(zone: number, e0: number, n0: number, W: number, H: number, step: number): Promise<Ground> {
  W = Math.ceil(W); H = Math.ceil(H);
  const ll = [[e0, n0], [e0 + W, n0], [e0, n0 - H], [e0 + W, n0 - H]].map(([E, N]) => toLatLon(E, N, zone));
  const box = { s: Math.min(...ll.map((p) => p[0])), n: Math.max(...ll.map((p) => p[0])), w: Math.min(...ll.map((p) => p[1])), e: Math.max(...ll.map((p) => p[1])) };
  const tiles = await findTiles(box); if (!tiles.length) throw new Error("There is no USGS 1-meter laser ground for this spot yet");
  const grid = new Float32Array(W * H).fill(NaN); const used: string[] = [];
  for (const t of tiles) { if (await readInto(t.url, zone, e0, n0, W, H, grid)) used.push(t.url.split("/").pop()!); if (grid.every((v) => !Number.isNaN(v))) break; }
  let have = 0; for (const v of grid) if (!Number.isNaN(v)) have++;
  if (have < W * H * 0.5) throw new Error("The USGS laser ground covers less than half of this job's area");
  // fill gaps along each row, then each column, from the nearest value
  for (let y = 0; y < H; y++) { let last = NaN; for (let x = 0; x < W; x++) { const i = y * W + x; if (Number.isNaN(grid[i])) grid[i] = last; else last = grid[i]; } last = NaN; for (let x = W - 1; x >= 0; x--) { const i = y * W + x; if (Number.isNaN(grid[i])) grid[i] = last; else last = grid[i]; } }
  for (let x = 0; x < W; x++) { let last = NaN; for (let y = 0; y < H; y++) { const i = y * W + x; if (Number.isNaN(grid[i])) grid[i] = last; else last = grid[i]; } last = NaN; for (let y = H - 1; y >= 0; y--) { const i = y * W + x; if (Number.isNaN(grid[i])) grid[i] = last; else last = grid[i]; } }
  const cols = Math.floor(W / step), rows = Math.floor(H / step), z = new Uint16Array(cols * rows);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) { // the average of the 1 m cells in each step x step block
    let t = 0, n = 0; for (let y = r * step; y < (r + 1) * step; y++) for (let x = c * step; x < (c + 1) * step; x++) { const v = grid[y * W + x]; if (!Number.isNaN(v)) { t += v; n++; } }
    z[r * cols + c] = n ? Math.round((t / n) * 3.28084 * 10) : 0;
  }
  return { e0, n0, w: cols * step, h: rows * step, step, cols, rows, b64: Buffer.from(z.buffer).toString("base64"), survey: used.join(", ") };
}
