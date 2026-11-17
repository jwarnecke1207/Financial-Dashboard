import "../permitCo"; // permits.subsidiary_id
import express, { Router, Request } from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { PDFDocument } from "pdf-lib";
import { db, dataDir } from "../db";
import { whoIs, can, unlimited, allAreas, Who, jobAllowed } from "../access";
import { addrKey, cityName } from "../addr";
import Anthropic from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import { HttpError } from "../shared";
// pdf-parse's index runs a self-test when loaded directly; its library file doesn't
const pdfParse = require("pdf-parse/lib/pdf-parse.js") as (buf: Buffer, o?: { pagerender?: (p: any) => Promise<string> }) => Promise<{ numpages: number; text: string }>;

/*
  Atmos leak sheets to jobs (Jobs page, Load leak sheets). The office uploads the PDF (one leak per page: leak #, town, address, date found,
  probable source, grade, survey job #, mapsco...). POST /read reads every leak and suggests for each: the area (from jobs already in that
  town), the next job number in that area, the company, and anything already there (a job at that address, a permit with that leak #).
  The office checks the list, changes any job number or area, ticks "Needs Permits/Locates" where it does, and POST /create makes the jobs
  (description "address - Town, TX", the leak details in the job's notes, that leak's page of the PDF in its Job files) and, where ticked, a
  Leak job on Permits. Office only: change access to Jobs and every company.
*/
export const leaksRouter = Router();
const handle = (fn: (req: Request) => unknown) => async (req: Request, res: any) => {
  try { res.json(await fn(req)); } catch (e) { if (e instanceof HttpError) return res.status(e.status).json({ error: e.message }); console.error(e); res.status(500).json({ error: "Server error" }); }
};
/* Who may load leak sheets: change access to Jobs. A login that sees every company picks any company; a login held to a company (2026-11-05,
   the user asked so Hannah Perkins, Poly only, can load Poly's sheets) loads them for its own company only: its areas (and job codes, if it
   has them), and every job it makes is that company's (checked again in /create). */
const office = (req: Request): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "jobs", "edit") || (!unlimited(w) && (w.limit !== "company" || w.company == null))) throw new HttpError(403, "Loading leak sheets needs change access to Jobs");
  return w;
};
/** the company a held-to-a-company login works in ("" for every company) */
const ownCo = (w: Who) => unlimited(w) || w.company == null ? "" : ((db.prepare("SELECT name FROM subsidiaries WHERE id = ?").get(w.company) as { name: string } | undefined)?.name ?? "");
const upDir = path.join(dataDir, "leak-uploads"); // the uploaded PDF, kept a day between reading it and creating the jobs
const iso = (mdy: string) => { const m = mdy.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/); return m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : ""; };
const townKey = (s: string) => cityName(s).toLowerCase().replace(/\bft\.?\s*/g, "fort ").replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim();

/** Each page's text, lines kept (pdf-parse's own way of joining a page's text). */
async function pagesOf(buf: Buffer) {
  // a plain copy (not a Node Buffer): the PDF reader copies what it's given with the same kind of object, and a Buffer copy can land
  // inside a shared memory block it then reads from the start of ("bad XRef entry" on a good PDF)
  const own = new Uint8Array(new ArrayBuffer(buf.length)); own.set(buf);
  const pages: string[] = [];
  await pdfParse(own as unknown as Buffer, { pagerender: (p: any) => p.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false }).then((tc: any) => {
    let last: number | undefined, t = "";
    for (const it of tc.items) { t += last === undefined || last === it.transform[5] ? it.str : "\n" + it.str; last = it.transform[5]; }
    pages.push(t); return t;
  }) });
  return pages;
}
/* ---- leak sheets that are pictures (the owner, 2026-11-10: a file made with "Microsoft Print to PDF" has no text, so nothing was found):
   pages with text are read as before; pages with no text go to Claude (the same reader as the paper field tickets), up to 20 pages a call,
   and come back as the same "Label: value" lines the text pages have, so the rest works the same. Those leaks are marked to be checked. ---- */
const LEAK_FIELDS: [string, string][] = [["town", "Town"], ["address", "Address"], ["date_found", "Date Found"], ["probable_source", "Probable Source"], ["gas_detected", "Gas Detected"],
  ["cgi_test", "CGI Test"], ["meter", "Meter #"], ["surface_over_leak", "Surface Over Leak"], ["surface_over_main", "Surface Over Main"], ["pipe_type", "Probable Pipe Type"], ["county", "County"],
  ["survey_job", "Survey Job #"], ["grade", "Grade"], ["mapsheet", "Mapsheet"], ["mapsco", "Mapsco"], ["technician", "Technician"], ["repair_tech", "Tech Assigned to Repair Leak"]];
const LEAK_SCHEMA = { type: "object", additionalProperties: false, required: ["pages"], properties: { pages: { type: "array", items: { type: "object", additionalProperties: false,
  required: ["page", "leak_no", ...LEAK_FIELDS.map(([k]) => k)], properties: { page: { type: "integer" }, leak_no: { type: "string" }, ...Object.fromEntries(LEAK_FIELDS.map(([k]) => [k, { type: "string" }])) } } } } };
const LEAK_PROMPT = `These are Atmos Energy leak sheets (FORM 1879), scanned or printed as pictures. Each leak starts on a new page; a page may also be a second page of the leak before it (a sketch or the repair part only), with no leak number at the top.
For EVERY page, in order, return one item: page = its page number in this PDF (1 = first), leak_no = the large 6 to 9 digit number centered at the very top (digits only; "" if the page has none), and these values from the block at the top left of the page, copied exactly as printed (not the checkboxes further down):
${LEAK_FIELDS.map(([k, l]) => `${k} = "${l}:"`).join("; ")}.
date_found as MM/DD/YYYY. Use "" for anything blank or not on the page. Do not guess or fill in anything that is not printed.`;
async function readPictures(buf: Buffer, idx: number[]): Promise<Map<number, string>> { // (the leak sheets reader: readLeakSheets)
  const out = new Map<number, string>(); if (!idx.length) return out;
  if (!process.env.ANTHROPIC_API_KEY) throw new HttpError(503, "These leak sheets are pictures (printed to PDF), and reading pictures needs the server's Anthropic key. Load the original PDF from Atmos instead.");
  const src = await PDFDocument.load(buf, { ignoreEncryption: true }), client = new Anthropic();
  for (let at = 0; at < idx.length; at += 20) {
    const part = idx.slice(at, at + 20), doc = await PDFDocument.create(); (await doc.copyPages(src, part)).forEach((p) => doc.addPage(p));
    let msg;
    try {
      msg = await client.beta.messages.parse({
        model: process.env.BORE_MODEL || "claude-opus-5-5", max_tokens: 16000, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
        output_config: { format: jsonSchemaOutputFormat(LEAK_SCHEMA as any) },
        messages: [{ role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: Buffer.from(await doc.save()).toString("base64") } }, { type: "text", text: LEAK_PROMPT }] }],
      });
    } catch (e) {
      if (e instanceof Anthropic.RateLimitError) throw new HttpError(429, "The reader is busy. Try again in a minute.");
      console.error("Leak sheet pictures", e); throw new HttpError(502, "The leak sheet pictures couldn't be read just now. Try again, or load the original PDF from Atmos.");
    }
    console.log(`Leak sheet pictures: ${part.length} pages, ${msg.usage.input_tokens} in / ${msg.usage.output_tokens} out tokens (${msg.model})`);
    const r = msg.parsed_output as { pages: Record<string, unknown>[] } | null;
    if (msg.stop_reason === "refusal" || !r) throw new HttpError(422, "The leak sheet pictures couldn't be read. Try a clearer copy, or load the original PDF from Atmos.");
    const one = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
    for (const p of r.pages) {
      const i = part[Number(p.page) - 1]; if (i === undefined) continue;
      const no = one(p.leak_no).replace(/\D/g, "");
      out.set(i, /^\d{6,9}$/.test(no) ? [no, ...LEAK_FIELDS.map(([k, l]) => `${l}: ${one(p[k])}`)].join("\n") : "");
    }
  }
  return out;
}
type Leak = { leakNo: string; town: string; address: string; found: string; source: string; gas: string; cgi: string; meter: string; surfaceLeak: string; surfaceMain: string;
  pipe: string; county: string; surveyJob: string; grade: string; mapsheet: string; mapsco: string; technician: string; repairTech: string; pages: number[] };
export type { Leak };
function readLeak(text: string): Omit<Leak, "pages"> | null {
  const leakNo = (text.match(/^\s*(\d{6,9})\s*$/m) || [])[1]; if (!leakNo || !/Town:/.test(text)) return null;
  const f = (label: string) => ((text.match(new RegExp(`^\\s*${label}:[ \\t]*(.*)$`, "mi")) || [])[1] || "").replace(/\s+/g, " ").trim();
  return { leakNo, town: f("Town"), address: f("Address"), found: iso(f("Date Found")), source: f("Probable Source"), gas: f("Gas Detected"), cgi: f("CGI Test"),
    meter: f("Meter #").replace(/^NA$/i, ""), surfaceLeak: f("Surface Over Leak"), surfaceMain: f("Surface Over Main"), pipe: f("Probable Pipe Type").replace(/^Not Applicable$/i, ""),
    county: ((text.match(/County:[ \t]*(.*)$/mi) || [])[1] || "").trim(), surveyJob: f("Survey Job #"), grade: f("Grade"), mapsheet: f("Mapsheet"), mapsco: f("Mapsco"),
    technician: f("Technician"), repairTech: f("Tech Assigned to Repair Leak") };
}
/** The FCC (the job's contact): "Tech Assigned to Repair Leak" is "Last, First M" ("Avila, Edward N") -> "Edward Avila", spelled as on the
    FCC list when it's there. A name in parentheses is the one they go by and wins (the user asked 2026-11-05): "Posey, William (Hunter)"
    -> "Hunter Posey"; a whole name there ("(Hunter Posey)") is used as it is. */
export function fccOf(raw: string) {
  const nick = ((raw.match(/\(([^)]+)\)/) || [])[1] || "").replace(/-[A-Z]{2,4}\b/g, "").replace(/\s+/g, " ").trim();
  const [last = "", rest = ""] = raw.replace(/\([^)]*\)/g, " ").replace(/-[A-Z]{2,4}\b/g, "").split(",").map((x) => x.trim());
  const first = nick && !/\s/.test(nick) ? nick : rest.split(/\s+/).filter((w) => w.replace(/\./g, "").length > 1)[0] || rest.split(/\s+/)[0] || "";
  const name = (nick && /\s/.test(nick) ? nick : [first, last].filter(Boolean).join(" ")).replace(/\s+/g, " ").trim(); if (!name) return "";
  const known = db.prepare("SELECT name FROM fcc_contacts WHERE lower(name) = lower(?)").get(name) as { name: string } | undefined;
  return known?.name ?? name.toLowerCase().replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}
/** The job's notes: the leak's details, one line */
export const notesOf = (l: Leak) => [`Leak ${l.leakNo}`, l.found && `found ${l.found.slice(5, 7)}/${l.found.slice(8)}/${l.found.slice(0, 4)}`, l.source && `source: ${l.source}`, l.grade && `grade ${l.grade}`, l.cgi && `CGI ${l.cgi}`,
  (l.surfaceLeak || l.surfaceMain) && `surface over leak/main: ${l.surfaceLeak || "?"}/${l.surfaceMain || "?"}`, l.pipe && `pipe: ${l.pipe}`, l.meter && `meter ${l.meter}`, l.surveyJob && `survey job ${l.surveyJob}`,
  l.mapsco && `mapsco ${l.mapsco}`, l.mapsheet && `mapsheet ${l.mapsheet}`, l.county && `${l.county} County`, l.technician && `found by ${l.technician}`, l.repairTech && `repair tech ${l.repairTech}`].filter(Boolean).join(" · ");

/* What the jobs already say about each area: the job number pattern (01-D02-00558), its next number, its company; and each town's usual area.
   co (the company the sheets are loaded in, 2026-11-05): the areas and towns come only from that company's jobs (Arlington's jobs are mostly
   US HydroX's ATM, but loaded in Poly Distribution its leaks belong in D02). Jobs already at an address are still found in every company. */
export function areaInfo(co = "") {
  const jobs = db.prepare("SELECT j.job_number AS n, j.description AS d, s.name AS comp FROM jobs j LEFT JOIN subsidiaries s ON s.id = j.subsidiary_id").all() as unknown as { n: string; d: string; comp: string | null }[];
  const mine = (j: { comp: string | null }) => !co || (j.comp || "").toLowerCase() === co.toLowerCase();
  const byArea = new Map<string, { prefixes: Map<string, number>; nums: Map<string, number[]>; width: number; comps: Map<string, number>; count: number }>();
  const town = new Map<string, Map<string, number>>(), streets = new Map<string, string>(), all = new Set(jobs.map((j) => j.n.toUpperCase()));
  for (const j of jobs) {
    const m = j.n.match(/^(\d{2})-([A-Z0-9]+)-(\d+)$/i); if (!m) continue;
    const parts0 = (j.d || "").replace(/\([^)]*\)/g, " ").split(/\s+-\s+/).map((x) => x.trim()).filter(Boolean), st0 = parts0.find((x) => /^\d/.test(x));
    if (!mine(j)) { if (st0) { const k = addrKey(st0); if (k && !streets.has(k)) streets.set(k, j.n); } continue; } // another company's job: only its address counts
    const area = m[2].toUpperCase(), a = byArea.get(area) ?? byArea.set(area, { prefixes: new Map(), nums: new Map(), width: m[3].length, comps: new Map(), count: 0 }).get(area)!;
    a.count++; a.prefixes.set(m[1], (a.prefixes.get(m[1]) ?? 0) + 1); if (j.comp) a.comps.set(j.comp, (a.comps.get(j.comp) ?? 0) + 1);
    if ((j.d || "").trim()) (a.nums.get(m[1]) ?? a.nums.set(m[1], []).get(m[1])!).push(Number(m[3])); // a job with no description (made by hand, maybe by mistake) doesn't count
    const parts = (j.d || "").replace(/\([^)]*\)/g, " ").split(/\s+-\s+/).map((x) => x.trim()).filter(Boolean);
    const tm = parts.length ? parts[parts.length - 1].match(/^([A-Za-z .']+?),?\s+TX\b/i) : null;
    if (tm) { const t = townKey(tm[1]), c = town.get(t) ?? town.set(t, new Map()).get(t)!; c.set(area, (c.get(area) ?? 0) + 1); }
    const st = parts.find((x) => /^\d/.test(x)); if (st) { const k = addrKey(st); if (k && !streets.has(k)) streets.set(k, j.n); }
  }
  const top = (m: Map<string, number>) => [...m].sort((x, y) => y[1] - x[1])[0]?.[0] ?? "";
  // the next number: one past the end of the numbers in use. Numbers 500+ apart are separate runs; a run of one or two (01-D04-90001 above
  // 01-D04-014xx, or 01-ATD-00000 below the rest) is an odd one out, so the last run with 3 or more sets it
  const nextOf = (nums: number[]) => {
    const n = [...nums].sort((x, y) => x - y), runs: number[][] = [];
    for (const x of n) { const r = runs[runs.length - 1]; if (r && x - r[r.length - 1] <= 500) r.push(x); else runs.push([x]); }
    const run = [...runs].reverse().find((r) => r.length >= 3) ?? runs[runs.length - 1] ?? [0];
    return run[run.length - 1] + 1;
  };
  // numbers already used past that point (a job with no description, or made by hand) are skipped when numbering (taken)
  const areas = [...byArea].filter(([, a]) => a.count >= 3).map(([area, a]) => {
    const prefix = top(a.prefixes), next = nextOf(a.nums.get(prefix) ?? []);
    const taken = jobs.map((j) => j.n.match(/^(\d{2})-([A-Z0-9]+)-(\d+)$/i)).filter((m): m is RegExpMatchArray => !!m && m[1] === prefix && m[2].toUpperCase() === area && Number(m[3]) >= next).map((m) => Number(m[3])).filter((n) => n < next + 2000);
    return { area, prefix, next, taken, width: a.width, company: top(a.comps), jobs: a.count };
  })
    .sort((x, y) => x.area.localeCompare(y.area));
  // a town's area: the one most of its jobs are in, when it has at least `min` of them (one or two jobs aren't enough to go by)
  const townArea = (t: string, min = 1) => { const m = town.get(townKey(t)) ?? new Map<string, number>(), a = top(m); return a && (m.get(a) ?? 0) >= min ? a : ""; };
  return { areas, townArea, streets, all };
}

/* ---- leak timing (the owner, 2026-11-10: "keep track of how long it takes Atmos to get us the leaks after they find it and then how long
   it takes for us to complete the leak once we receive it"): every job made from a leak sheet. Found = the sheet's Date Found (kept in
   the job's notes); received = the day the sheet was loaded (its copy in the job's Files, else the day the job was made); finished = the
   last day anyone has time on the job (the owner chose that). Atmos days = found to received; our days = received to finished. A leak
   with no time yet is waiting. Anyone who can see Jobs sees the leaks in the jobs they can see; ?job= one job. ---- */
/* one time: the owner asked for the tile, and his Home has its own saved layout (new standard tiles don't reach a saved one): it goes at the top */
if (!db.prepare("SELECT 1 AS x FROM meta WHERE key = 'home_tile_lk_days'").get()) {
  for (const u of db.prepare("SELECT id, home_tiles AS t FROM users WHERE lower(username) = 'jwarnecke' AND home_tiles IS NOT NULL").all() as { id: number; t: string }[]) {
    try { const L = JSON.parse(u.t); if (Array.isArray(L) && !L.some((x: { i?: string }) => x?.i === "lk_days")) db.prepare("UPDATE users SET home_tiles = ? WHERE id = ?").run(JSON.stringify([{ i: "lk_days", w: 3, h: 1, x: 0, y: 0 }, ...L.map((x: { y?: number }) => (typeof x?.y === "number" ? { ...x, y: x.y + 1 } : x))]), u.id); } catch { /* left as it is */ }
  }
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('home_tile_lk_days', datetime('now'))").run();
}
// the finish date set by hand (the owner, 2026-11-10: "give admin the ability to override the finish date"): full access only; blank = last day worked
try { db.exec("ALTER TABLE jobs ADD COLUMN leak_done TEXT"); } catch { /* already there */ }
try { db.exec("ALTER TABLE jobs ADD COLUMN leak_done_by TEXT"); } catch { /* already there */ }
leaksRouter.put("/timing/:jobId", express.json(), handle((req) => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!w.full) throw new HttpError(403, "Only full access can change a leak's finish date");
  const id = Number(req.params.jobId), done = String(req.body?.done ?? "");
  if (!Number.isInteger(id) || !db.prepare("SELECT 1 AS x FROM jobs WHERE id = ?").get(id)) throw new HttpError(404, "Job not found");
  if (done && !/^\d{4}-\d{2}-\d{2}$/.test(done)) throw new HttpError(400, "Pick the date");
  db.prepare("UPDATE jobs SET leak_done = ?, leak_done_by = ? WHERE id = ?").run(done || null, done ? w.name : null, id);
  return { ok: true };
}));
const dayDiff = (a: string, b: string) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 864e5);
leaksRouter.get("/timing", handle((req) => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!can(w, "jobs", "view")) throw new HttpError(403, "Leak timing needs the Jobs page");
  const one = Number(req.query.job) || 0;
  const rows = db.prepare(`SELECT j.id, j.job_number AS job, j.description AS descr, j.notes, substr(j.created_at, 1, 10) AS made, s.name AS comp, j.active, j.leak_done AS done, j.leak_done_by AS doneBy,
      (SELECT f.description FROM job_files f WHERE f.job_id = j.id AND f.description LIKE 'Atmos leak sheet (loaded %' ORDER BY f.id LIMIT 1) AS sheet,
      (SELECT MIN(t.date) FROM time_entries t WHERE t.job_id = j.id) AS first, (SELECT MAX(t.date) FROM time_entries t WHERE t.job_id = j.id) AS last,
      (SELECT ROUND(SUM(t.hours), 2) FROM time_entries t WHERE t.job_id = j.id) AS hours
    FROM jobs j LEFT JOIN subsidiaries s ON s.id = j.subsidiary_id WHERE j.notes LIKE 'Leak %found %'${one ? " AND j.id = ?" : ""} ORDER BY j.id DESC`).all(...(one ? [one] : [])) as { id: number; job: string; descr: string; notes: string; made: string; comp: string | null; active: number; done: string | null; doneBy: string | null; sheet: string | null; first: string | null; last: string | null; hours: number | null }[];
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
  const out = [];
  for (const r of rows) {
    if (!jobAllowed(w, r.id)) continue;
    const fm = /found (\d{2})\/(\d{2})\/(\d{4})/.exec(r.notes || ""), found = fm ? `${fm[3]}-${fm[1]}-${fm[2]}` : "";
    const received = (/loaded (\d{4}-\d{2}-\d{2})/.exec(r.sheet || "") || [])[1] || r.made;
    const fin = r.done || r.last, atmos = found ? dayDiff(found, received) : null, ours = fin ? Math.max(0, dayDiff(received, fin)) : null;
    out.push({ id: r.id, job: r.job, descr: r.descr, comp: r.comp || "", area: (r.job.split("-")[1] || "").toUpperCase(), leakNo: (/^Leak (\S+)/.exec(r.notes || "") || [])[1] || "",
      grade: (/grade ([\w.]+)/.exec(r.notes || "") || [])[1] || "", found, received, first: r.first || "", last: fin || "", worked: r.last || "", set: r.done ? { by: r.doneBy || "" } : null, hours: r.hours || 0,
      atmos: atmos != null && atmos >= 0 ? atmos : null, ours, waiting: fin ? null : Math.max(0, dayDiff(received, today)), closed: !r.active });
  }
  return { today, rows: out };
}));

/** Read a PDF of Atmos leak sheets: every leak, with its page(s) (0 = first). Text pages are read here; picture pages (printed to PDF,
    scanned) go to Claude, up to maxPics of them (more: a PDF this size isn't read). Also used by Job Requests (a superintendent's upload). */
export async function readLeakSheets(buf: Buffer, maxPics = 60): Promise<{ leaks: (Leak & { pic?: boolean })[]; pics: number }> {
  if (buf.subarray(0, 5).toString() !== "%PDF-") throw new HttpError(400, "That isn't a PDF. Upload the leak sheets as a PDF.");
  let pages: string[]; try { pages = await pagesOf(buf); } catch (e) { console.error("Leak sheets: couldn't open the PDF", e); throw new HttpError(400, "That PDF couldn't be opened. It needs to be the leak sheets as a PDF."); }
  // pages with (almost) no text are pictures: Claude reads those
  const pics = pages.map((t, i) => (t.replace(/\s+/g, "").length < 40 ? i : -1)).filter((i) => i >= 0);
  if (pics.length > maxPics) throw new HttpError(400, `That PDF has ${pics.length} picture pages. Load ${maxPics} or fewer at a time.`);
  const read = await readPictures(buf, pics); for (const [i, t] of read) pages[i] = t;
  const leaks: (Leak & { pic?: boolean })[] = [];
  pages.forEach((t, i) => { const l = readLeak(t); if (l) leaks.push({ ...l, pages: [i], ...(read.has(i) ? { pic: true } : {}) }); else if (leaks.length) leaks[leaks.length - 1].pages.push(i); }); // a page with no leak # belongs to the leak before it (its sketch)
  return { leaks, pics: pics.length };
}

leaksRouter.post("/read", express.raw({ type: () => true, limit: "40mb" }), handle(async (req) => {
  const w = office(req);
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, "No file received");
  const { leaks, pics: npics } = await readLeakSheets(req.body), pics = { length: npics };
  if (!leaks.length) throw new HttpError(400, pics.length ? "No leak sheets found in those pictures. Check it's the Atmos leak sheets, or load the original PDF from Atmos." : "No leak sheets found in that PDF (each page starts with the leak # and Town:)");
  fs.mkdirSync(upDir, { recursive: true });
  for (const f of fs.readdirSync(upDir)) { const p = path.join(upDir, f); if (Date.now() - fs.statSync(p).mtimeMs > 864e5) fs.rmSync(p, { force: true }); }
  const upload = crypto.randomUUID(); fs.writeFileSync(path.join(upDir, upload + ".pdf"), req.body);
  // loaded inside a company (the page sends the one it's in): that company's areas and towns
  let co = ""; try { co = decodeURIComponent(String(req.headers["x-bobcat-company"] || "")).slice(0, 80); } catch { /* none */ }
  const own = ownCo(w); if (own) co = own; // held to a company: always theirs
  if (co && !(db.prepare("SELECT 1 AS x FROM jobs j JOIN subsidiaries s ON s.id = j.subsidiary_id WHERE s.name = ? COLLATE NOCASE LIMIT 1").get(co))) co = ""; // Fleet, Safety, OQs: no jobs of their own
  let info = areaInfo(co); if (co && !info.areas.length && !own) { info = areaInfo(); co = ""; }
  if (own && w.codes.length && !allAreas(w)) info.areas = info.areas.filter((a) => w.codes.includes(a.area)); // held to job codes: only those areas (DRL: all)
  // that leak's permit, in this login's company unless it sees every company (the check-up, 2026-11-17)
  const permitCo = unlimited(w) ? null : w.company, permitQ = db.prepare("SELECT id, status, job_no FROM permits WHERE leak_no = ? AND (? IS NULL OR subsidiary_id = ?) ORDER BY id DESC LIMIT 1");
  const permitOf = { get: (leak: string) => permitQ.get(leak, permitCo, permitCo) };
  // each town's area when it has 3+ jobs there; a town with fewer (or none) gets the area most of this file's other leaks are in (a file of
  // leak sheets is usually one area's), and only when nothing in the file is sure, its own thin guess
  const townOf = (l: Leak) => cityName(l.town) || l.town;
  const guessed = leaks.map((l) => info.townArea(townOf(l), 3)), weak = leaks.map((l) => info.townArea(townOf(l), 1));
  const most = (xs: string[]) => { const c = new Map<string, number>(); xs.forEach((a) => a && c.set(a, (c.get(a) ?? 0) + 1)); return [...c].sort((x, y) => y[1] - x[1])[0]?.[0] ?? ""; };
  const fileArea = most(guessed) || most(weak);
  return {
    upload, name: String(req.headers["x-file-name"] ?? "").slice(0, 200), areas: info.areas, company: co, pictures: pics.length,
    leaks: leaks.map((l, i) => {
      const city = cityName(l.town) || l.town, job = info.streets.get(addrKey(l.address)), permit = permitOf.get(l.leakNo) as { id: number; status: string; job_no: string } | undefined;
      return { ...l, city, fcc: fccOf(l.repairTech), area: guessed[i] || fileArea || weak[i], areaGuess: !guessed[i] && !!(fileArea || weak[i]), desc: `${l.address} - ${city}, TX`, notes: notesOf(l), already: job || "", permit: permit ? { id: permit.id, status: permit.status, job: permit.job_no } : null };
    }),
  };
}));

leaksRouter.post("/create", express.json({ limit: "2mb" }), handle(async (req) => {
  const w = office(req), b = req.body ?? {}, own = ownCo(w);
  const upload = String(b.upload ?? ""); if (!/^[0-9a-f-]{36}$/.test(upload)) throw new HttpError(400, "Upload the leak sheets again");
  const file = path.join(upDir, upload + ".pdf"); if (!fs.existsSync(file)) throw new HttpError(410, "That upload is more than a day old. Upload the leak sheets again.");
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 300) as any[];
  if (!items.length) throw new HttpError(400, "Tick at least one leak to create");
  const s = (v: unknown, n: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
  const rows = items.map((x) => ({ job: s(x.job, 40).toUpperCase(), area: s(x.area, 10).toUpperCase(), company: s(x.company, 80), leakNo: s(x.leakNo, 20), address: s(x.address, 200), city: s(x.city, 60),
    found: /^\d{4}-\d{2}-\d{2}$/.test(String(x.found)) ? String(x.found) : "", desc: s(x.desc, 300), fcc: s(x.fcc, 80), notes: s(x.notes, 2000), permits: x.permits === true, locates: x.locates === true, pages: (Array.isArray(x.pages) ? x.pages : []).map(Number).filter((n: number) => Number.isInteger(n) && n >= 0).slice(0, 10) }));
  // check everything before making anything
  const seen = new Set<string>();
  for (const r of rows) {
    if (!/^\d{2}-[A-Z0-9]+-\d+$/.test(r.job)) throw new HttpError(400, `Job number "${r.job || "(blank)"}" for ${r.address} doesn't look like 01-D02-00559`);
    if (r.job.split("-")[1] !== r.area) throw new HttpError(400, `${r.job} isn't in area ${r.area} (the middle part of the job number is the area)`);
    if (seen.has(r.job)) throw new HttpError(400, `${r.job} is used twice`); seen.add(r.job);
    if (db.prepare("SELECT 1 AS x FROM jobs WHERE job_number = ? COLLATE NOCASE").get(r.job)) throw new HttpError(409, `${r.job} is already a job. Pick another number for ${r.address}.`);
    if (!r.address) throw new HttpError(400, "A leak has no address");
    if (!db.prepare("SELECT 1 AS x FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(r.company)) throw new HttpError(400, `Pick the company for ${r.job}`);
    if (own && r.company.toLowerCase() !== own.toLowerCase()) throw new HttpError(403, `You can only make ${own} jobs`);
    if (own && w.codes.length && !allAreas(w) && !w.codes.includes(r.area)) throw new HttpError(403, `${r.area} isn't one of your areas (${w.codes.join(", ")})`);
    if ((r.permits || r.locates) && !can(w, "permits", "edit")) r.permits = r.locates = false; // adding to Permits needs change access to Permits
  }
  const src = await PDFDocument.load(fs.readFileSync(file));
  const sheets = await Promise.all(rows.map(async (r) => { // that leak's page(s) of the PDF, for its Job files
    const idx = r.pages.filter((i: number) => i < src.getPageCount()); if (!idx.length) return null;
    const out = await PDFDocument.create(); (await out.copyPages(src, idx)).forEach((p) => out.addPage(p)); return Buffer.from(await out.save());
  }));
  const made: string[] = [], permits: { job: string; id: number; added: boolean }[] = [], filesDir = path.join(dataDir, "job-files"), today = new Date().toISOString().slice(0, 10);
  const findPermit = db.prepare("SELECT id, job_no, leak_no, notes FROM permits WHERE key = ? AND status = 'open' AND subsidiary_id = ? ORDER BY id DESC LIMIT 1"); // that company's (permitCo.ts)
  db.exec("BEGIN");
  try {
    rows.forEach((r, i) => {
      const sid = (db.prepare("SELECT id FROM subsidiaries WHERE name = ? COLLATE NOCASE").get(r.company) as { id: number }).id;
      const jid = Number(db.prepare("INSERT INTO jobs (job_number, description, active, subsidiary_id, status, contact, notes) VALUES (?, ?, 1, ?, 'open', ?, ?)").run(r.job, r.desc || `${r.address} - ${r.city}, TX`, sid, r.fcc || null, r.notes || null).lastInsertRowid);
      made.push(r.job);
      const pdf = sheets[i];
      if (pdf) {
        const dir = path.join(filesDir, String(jid)); fs.mkdirSync(dir, { recursive: true });
        const stored = crypto.randomUUID(); fs.writeFileSync(path.join(dir, stored), pdf);
        db.prepare("INSERT INTO job_files (job_id, name, stored, category, description, size, uploaded_by) VALUES (?, ?, ?, 'Report', ?, ?, ?)").run(jid, `Leak sheet ${r.leakNo || r.job}.pdf`, stored, `Atmos leak sheet (loaded ${today})`, pdf.length, w.name);
      }
      if (r.permits || r.locates) { // a Leak job on Permits (Locates only: no city permit, starts at Needs locates); one already open at that address gets the job and leak # instead
        const key = addrKey(r.address), old = key && /\d/.test(key) ? findPermit.get(key, sid) as { id: number; job_no: string; leak_no: string; notes: string } | undefined : undefined;
        if (old) {
          db.prepare("UPDATE permits SET job_no = CASE WHEN job_no = '' THEN ? ELSE job_no END, leak_no = CASE WHEN leak_no = '' THEN ? ELSE leak_no END, fcc = CASE WHEN fcc = '' THEN ? ELSE fcc END, notes = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
            .run(r.job, r.leakNo, r.fcc, [old.notes, `Job ${r.job} made from the leak sheet ${today}`].filter(Boolean).join("; ").slice(0, 2000), w.name, old.id);
          permits.push({ job: r.job, id: old.id, added: false });
        } else {
          const only = r.locates && !r.permits ? 1 : 0;
          const id = Number(db.prepare(`INSERT INTO permits (key, area, kind, address, city, fcc, job_no, leak_no, req_date, notes, status, sources, entered_by, updated_by, reviewed, subsidiary_id, no_permit)
            VALUES (?, ?, 'Leak', ?, ?, ?, ?, ?, ?, ?, 'open', 'Leak sheet', ?, ?, 1, ?, ?)`).run(key, r.area, r.address, r.city, r.fcc, r.job, r.leakNo, r.found || today, only ? "Needs locates only, no city permit (from the leak sheet)" : "Needs permits/locates (from the leak sheet)", w.name, w.name, sid, only).lastInsertRowid);
          permits.push({ job: r.job, id, added: true });
        }
      }
    });
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  console.log(`Leak sheets: ${made.length} jobs made by ${w.name} (${made.join(", ")})`);
  return { ok: true, jobs: made, permits };
}));
