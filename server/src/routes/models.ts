import express, { Router, Request, Response } from "express";
import { signTicket, readTicket } from "../auth";
import fs from "fs";
import path from "path";
import { db } from "../db";
import { whoIs, isArchitect } from "../access";
import { logAccess } from "../accessLog";
import { HttpError } from "../shared";
import { mapsOn, tilePass } from "../maps";
import { buildAssets, routeBox, LatLon } from "../robobid/build";
import { dataDir } from "../db";

/*
  3D job models (the owner, 2026-11-12: "how hard would this be to add to the dashboard and make it a page him and i could see"). A model is
  one self-contained page (the Gregg Manor 3D model: drawings + USGS laser ground + aerial photo, built by Claude) uploaded by the
  Architect and shown in a sandboxed frame. Only the Architect and the logins in meta model_users can open the page or any model
  (not every admin): the models are built from customer drawings marked confidential.
  The model pages load three.js from a CDN when opened on their own; here the server puts the dashboard's own copy (npm three 0.128.0)
  inside the page instead, because the dashboard only runs code from itself (CSP).
*/
export const modelsRouter = Router();
/* RoboBid is SWITCHED OFF (the owner, 2026-11-12: "take it off the dashboard for now ... hide it from everybody, including me"). Nothing
   is deleted: the models, their built data and who was given it all stay. To bring it back exactly as it was: ROBOBID_ON = true, deploy. */
export const ROBOBID_ON = false;
modelsRouter.use((_req, res, next) => { if (ROBOBID_ON) return next(); res.status(404).json({ error: "RoboBid is switched off for now." }); });
db.exec(`
  CREATE TABLE IF NOT EXISTS models_3d (
    id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, html TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0,
    added_by TEXT, added_at TEXT NOT NULL DEFAULT (datetime('now')), removed_at TEXT, removed_by TEXT
  );
`);
// RoboBid (the owner, 2026-11-12: a loader): a model can also be BUILT here from a route drawn on the map, the cover, bores and features
// entered for it (spec), and public map data (robobid/build.ts, kept in <data>/models/<id>.json). kind: 'page' (an uploaded page) or 'built'.
try { db.exec("ALTER TABLE models_3d ADD COLUMN kind TEXT NOT NULL DEFAULT 'page'"); } catch { /* there already */ }
try { db.exec("ALTER TABLE models_3d ADD COLUMN spec TEXT"); } catch { /* there already */ }
try { db.exec("ALTER TABLE models_3d ADD COLUMN built_at TEXT"); } catch { /* there already */ }
const modelDir = path.join(dataDir, "models"); fs.mkdirSync(modelDir, { recursive: true });
const meta = (k: string) => (db.prepare("SELECT value FROM meta WHERE key = ?").get(k) as { value: string } | undefined)?.value;
const setMeta = (k: string, v: unknown) => db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(k, JSON.stringify(v));
export const modelUsers = (): number[] => { try { const v = JSON.parse(meta("model_users") || "[]"); return Array.isArray(v) ? v.map(Number) : []; } catch { return []; } };
export const canModels = (uid: number) => ROBOBID_ON && (isArchitect(uid) || modelUsers().includes(uid)); // off: nobody, not even the Architect

/* the logins given the page, each added once (meta model_user_added:<name>, logged); tried again at each start until the login is found.
   Only a login someone signs in with (two-step on or a Microsoft sign-in), never a plain employee record with the same name. */
const GIVE: { name: string; why: string }[] = [{ name: "jeremy christian", why: "the owner asked to share the 3D job models with him" }];
(function giveModels() {
  for (const g of GIVE) {
    const key = `model_user_added:${g.name}`; if (meta(key)) continue;
    const ids = (db.prepare(`SELECT id FROM users WHERE lower(trim(name)) = ? AND active = 1 AND merged_into IS NULL AND COALESCE(login_off, 0) = 0
      AND (COALESCE(mfa_on, 0) = 1 OR COALESCE(ms_email, '') <> '')`).all(g.name) as { id: number }[]).map((r) => r.id);
    if (ids.length !== 1) { console.log(ids.length ? `3D models: ${ids.length} logins named ${g.name}; none given (ask the owner which)` : `3D models: no login named ${g.name} yet (tried again at the next start)`); continue; }
    const now = modelUsers(); setMeta("model_users", [...new Set([...now, ...ids])]); setMeta(key, { at: new Date().toISOString(), ids });
    if (!now.includes(ids[0])) logAccess({ id: 0, name: "Dashboard" }, ids[0], "3D models page", `Can open 3D models (${g.why})`);
  }
})();

const handle = (fn: (req: Request) => unknown) => async (req: Request, res: any) => {
  try { res.json(await fn(req)); } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const who = (req: Request) => {
  const w = whoIs(req.user!.id); if (!w) throw new HttpError(401, "Account is inactive");
  if (!canModels(w.id)) throw new HttpError(403, "3D models is only for the logins the owner gave it to.");
  return w;
};
const architect = (req: Request) => { const w = who(req); if (!isArchitect(w.id)) throw new HttpError(403, "Only the Architect can add or remove models."); return w; };

/* the dashboard's own three.js, read once, ready to go inside a model page */
let three: string | null = null;
const threeInline = () => {
  if (three == null) {
    const dir = path.dirname(require.resolve("three/build/three.min.js"));
    const core = fs.readFileSync(path.join(dir, "three.min.js"), "utf8"), orbit = fs.readFileSync(path.join(dir, "..", "examples", "js", "controls", "OrbitControls.js"), "utf8");
    three = `<script>${core.replace(/<\/script/gi, "<\\/script")}</script>\n<script>${orbit.replace(/<\/script/gi, "<\\/script")}</script>`;
  }
  return three;
};
const titleOf = (html: string) => (/<title>([^<]{1,120})<\/title>/i.exec(html)?.[1] || "").trim();

modelsRouter.get("/", handle((req) => {
  const w = who(req);
  const rows = db.prepare("SELECT id, title, size, kind, added_by AS by, added_at AS at, built_at AS built FROM models_3d WHERE removed_at IS NULL ORDER BY id DESC").all();
  return { models: rows, architect: isArchitect(w.id) };
}));

/** one model's page, ready to show: its own three.js script tags (any CDN) swapped for the dashboard's copy */
function modelPage(id: number) {
  const m = db.prepare("SELECT id, title, html, kind, spec FROM models_3d WHERE id = ? AND removed_at IS NULL").get(id) as { id: number; title: string; html: string; kind: string; spec: string | null } | undefined;
  if (!m) throw new HttpError(404, "That model isn't here any more.");
  let html = (m.kind === "built" ? builtPage(m.id, m.spec) : m.html).replace(/<script\b[^>]*\bsrc=["'][^"']*(three(\.min)?\.js|OrbitControls\.js)["'][^>]*>\s*<\/script>/gi, "");
  html = html.replace(/<script>/i, threeInline() + "\n<script>");
  return { m, html };
}
/* The model is shown from its own address, /model-view/<id>/<ticket>, not written into the page (the check-up, 2026-11-17: the dashboard's
   security policy no longer runs inline scripts, and a model is all inline scripts). The ticket is the viewer's, for that model, 30 minutes;
   the frame stays sandboxed (no access to the dashboard or its sign-in), and the model page gets its own policy: its scripts, nothing fetched. */
modelsRouter.get("/:id(\\d+)", handle((req) => {
  const w = who(req), { m, html } = modelPage(Number(req.params.id));
  return { id: m.id, title: m.title, html, view: `/model-view/${m.id}/${signTicket(`model:${m.id}`, w.id, 30).token}`, pass: mapsOn() ? tilePass(w.id) : null }; // pass: Azure Maps satellite pictures, laid on the model by the page
}));
export function modelView(req: Request, res: Response) {
  const id = Number(req.params.id), t = readTicket(String(req.params.t || ""), `model:${id}`);
  const page = (status: number, text: string) => res.status(status).type("text/plain").send(text);
  if (!t || !Number.isInteger(id)) return page(401, "This model link ran out. Open the model again from RoboBid.");
  if (!canModels(t.uid) || !whoIs(t.uid)) return page(403, "3D models is only for the logins the owner gave it to.");
  let html: string; try { html = modelPage(id).html; } catch { return page(404, "That model isn't here any more."); }
  const theme = req.query.theme === "dark" || req.query.theme === "light" ? String(req.query.theme) : ""; // the dashboard's Light/Dark goes into the model
  if (theme) html = html.replace(/<html\b([^>]*)>/i, (_all, rest: string) => `<html${rest.replace(/\sdata-theme="[^"]*"/, "")} data-theme="${theme}">`);
  res.set({
    "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; worker-src blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
    "X-Frame-Options": "SAMEORIGIN", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
  });
  res.type("html").send(html);
}

modelsRouter.post("/", express.json({ limit: "12mb" }), handle((req) => {
  const w = architect(req);
  const html = String(req.body?.html ?? "");
  if (!/<html[\s>]/i.test(html) || !/<script>/i.test(html)) throw new HttpError(400, "That isn't a 3D model page (an .html file made for this).");
  if (html.length > 10_000_000) throw new HttpError(413, "That model is over 10 MB.");
  const title = String(req.body?.title || titleOf(html) || "3D model").replace(/\s+/g, " ").trim().slice(0, 120);
  const id = Number(db.prepare("INSERT INTO models_3d (title, html, size, added_by) VALUES (?, ?, ?, ?)").run(title, html, html.length, w.name).lastInsertRowid);
  console.log(`3D models: "${title}" added by ${w.name} (${Math.round(html.length / 1024)} KB)`);
  return { ok: true, id, title };
}));

/* ---- RoboBid: building a model ---- */
const FEATURES = ["tiein", "valve", "cap", "tee", "crossing", "creek", "road", "note"];
const num = (v: unknown, lo: number, hi: number, def: number) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def; };
const txt = (v: unknown, n: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
export type Spec = { title: string; eyebrow: string; pipe: { size: string; desc: string; od: number }; startSta: number; route: LatLon[]; cover: { def: number; pts: [number, number][] };
  bores: { s0: number; s1: number; angle: number; depth: number; label: string }[]; features: { type: string; sta: number; label: string; depth?: number; size?: number }[]; notes: string[] };
function cleanSpec(b: any): Spec {
  const route = (Array.isArray(b?.route) ? b.route : []).slice(0, 500).map((p: any) => [num(p?.[0], -90, 90, NaN), num(p?.[1], -180, 180, NaN)] as LatLon).filter((p: LatLon) => p.every(Number.isFinite));
  if (route.length < 2) throw new HttpError(400, "Draw the route on the map first (at least two points)");
  const title = txt(b?.title, 120); if (!title) throw new HttpError(400, "Give the model a name");
  return {
    title, eyebrow: txt(b?.eyebrow, 160), startSta: num(b?.startSta, -1e6, 1e7, 0),
    pipe: { size: txt(b?.pipe?.size, 20), desc: txt(b?.pipe?.desc, 60), od: num(b?.pipe?.od, 0.5, 60, 8.625) }, route,
    cover: { def: num(b?.cover?.def, 0.5, 40, 4), pts: (Array.isArray(b?.cover?.pts) ? b.cover.pts : []).slice(0, 200).map((p: any) => [num(p?.[0], -1e6, 1e7, 0), num(p?.[1], 0, 80, 4)] as [number, number]) },
    bores: (Array.isArray(b?.bores) ? b.bores : []).slice(0, 30).map((x: any) => ({ s0: num(x?.s0, -1e6, 1e7, 0), s1: num(x?.s1, -1e6, 1e7, 0), angle: num(x?.angle, 2, 30, 10), depth: num(x?.depth, 1, 80, 10), label: txt(x?.label, 60) })),
    features: (Array.isArray(b?.features) ? b.features : []).slice(0, 300).filter((f: any) => FEATURES.includes(f?.type)).map((f: any) => ({ type: f.type, sta: num(f?.sta, -1e6, 1e7, 0), label: txt(f?.label, 80),
      ...(f?.depth != null && f.depth !== "" ? { depth: num(f.depth, 0, 80, 4) } : {}), ...(f?.size != null && f.size !== "" ? { size: num(f.size, 0.5, 60, 4) } : {}) })),
    notes: (Array.isArray(b?.notes) ? b.notes : []).slice(0, 40).map((n: unknown) => txt(n, 300)).filter(Boolean),
  };
}
const assetFile = (id: number) => path.join(modelDir, `${id}.json`);
let template: string | null = null;
const viewer = () => (template ??= fs.readFileSync(path.join(__dirname, "..", "..", "web", "robobid", "viewer.html"), "utf8"));
function builtPage(id: number, specJson: string | null): string {
  if (!specJson || !fs.existsSync(assetFile(id))) throw new HttpError(409, "This model hasn't been built yet. Open it in the builder and press Build.");
  const spec = JSON.parse(specJson) as Spec, a = JSON.parse(fs.readFileSync(assetFile(id), "utf8"));
  const box = routeBox(spec.route);
  const model = { ...spec, route: box.en.map(([e, n]) => [Math.round(e * 100) / 100, Math.round(n * 100) / 100]), zone: a.zone, ground: a.ground, photo: a.photo, roads: a.roads, credits: a.credits, builtAt: a.builtAt };
  return viewer().replace("/*__MODEL__*/", `window.MODEL = ${JSON.stringify(model).replace(/</g, "\\u003c")};`);
}
const building = new Set<number>();

/** a pass for the builder's map (Azure Maps pictures) */
modelsRouter.get("/pass", handle((req) => { const w = who(req); return { pass: mapsOn() ? tilePass(w.id) : null }; }));
/** a built model's inputs, for the builder */
modelsRouter.get("/:id(\\d+)/spec", handle((req) => {
  who(req);
  const m = db.prepare("SELECT id, title, kind, spec, built_at AS built FROM models_3d WHERE id = ? AND removed_at IS NULL").get(Number(req.params.id)) as { id: number; title: string; kind: string; spec: string | null; built: string | null } | undefined;
  if (!m) throw new HttpError(404, "That model isn't here any more.");
  if (m.kind !== "built") throw new HttpError(400, "This model was uploaded as a page; it can't be changed in the builder.");
  return { id: m.id, built: m.built, spec: m.spec ? JSON.parse(m.spec) : null };
}));
/** build (or rebuild) a model: save the inputs, fetch the ground, photo and roads when the route moved (30-90 seconds), keep them */
modelsRouter.post("/build", express.json({ limit: "2mb" }), handle(async (req) => {
  const w = who(req), spec = cleanSpec(req.body?.spec), id0 = Number(req.body?.id) || 0;
  let id = id0;
  if (id) {
    const m = db.prepare("SELECT kind, spec FROM models_3d WHERE id = ? AND removed_at IS NULL").get(id) as { kind: string; spec: string | null } | undefined;
    if (!m) throw new HttpError(404, "That model isn't here any more.");
    if (m.kind !== "built") throw new HttpError(400, "This model was uploaded as a page; it can't be changed in the builder.");
    const same = m.spec && JSON.stringify((JSON.parse(m.spec) as Spec).route) === JSON.stringify(spec.route) && fs.existsSync(assetFile(id));
    db.prepare("UPDATE models_3d SET title = ?, spec = ? WHERE id = ?").run(spec.title, JSON.stringify(spec), id);
    if (same) { db.prepare("UPDATE models_3d SET built_at = datetime('now') WHERE id = ?").run(id); return { ok: true, id, title: spec.title, refetched: false }; }
  } else id = Number(db.prepare("INSERT INTO models_3d (title, html, size, kind, spec, added_by) VALUES (?, '', 0, 'built', ?, ?)").run(spec.title, JSON.stringify(spec), w.name).lastInsertRowid);
  if (building.has(id)) throw new HttpError(409, "This model is already being built; give it a minute.");
  building.add(id);
  try {
    const a = await buildAssets(spec.route), body = JSON.stringify(a);
    fs.writeFileSync(assetFile(id), body);
    db.prepare("UPDATE models_3d SET built_at = datetime('now'), size = ? WHERE id = ?").run(body.length, id);
    console.log(`RoboBid: "${spec.title}" built by ${w.name} (${Math.round(body.length / 1024)} KB, ${a.ground.cols}x${a.ground.rows} ground)`);
    return { ok: true, id, title: spec.title, refetched: true };
  } catch (e) {
    if (e instanceof HttpError) throw e;
    console.log(`RoboBid: building "${spec.title}" failed: ${(e as Error).message}`);
    throw new HttpError(502, `The inputs are saved, but the map data couldn't be fetched: ${(e as Error).message}`);
  } finally { building.delete(id); }
}));

/* ---- who can open RoboBid: the Architect gives it to people or takes it away (the owner, 2026-11-12: "give me the ability to give
   individuals that page ... only the architect"); every change logged on the person's History ---- */
const LOGINS = "active = 1 AND merged_into IS NULL AND COALESCE(login_off, 0) = 0 AND (COALESCE(mfa_on, 0) = 1 OR COALESCE(ms_email, '') <> '')";
modelsRouter.get("/people", handle((req) => {
  architect(req);
  const given = new Set(modelUsers());
  const all = db.prepare(`SELECT id, name FROM users WHERE ${LOGINS} ORDER BY name`).all() as { id: number; name: string }[];
  return { given: all.filter((u) => given.has(u.id)), logins: all.filter((u) => !given.has(u.id) && !isArchitect(u.id)) };
}));
modelsRouter.put("/people", handle((req) => {
  const w = architect(req), id = Number(req.body?.id), give = req.body?.give === true;
  const u = db.prepare(`SELECT id, name FROM users WHERE id = ? AND ${LOGINS}`).get(id) as { id: number; name: string } | undefined;
  if (!u) throw new HttpError(404, "That login isn't here (or is turned off).");
  const now = modelUsers(), has = now.includes(u.id);
  if (give === has) return { ok: true };
  setMeta("model_users", give ? [...now, u.id] : now.filter((x) => x !== u.id));
  logAccess({ id: w.id, name: w.name }, u.id, "RoboBid page", give ? "Can open RoboBid (given by the Architect)" : "RoboBid taken away (by the Architect)");
  return { ok: true };
}));

/** take a model off the page (kept, restorable: removed_at) */
modelsRouter.post("/:id(\\d+)/remove", handle((req) => {
  const w = architect(req);
  const r = db.prepare("UPDATE models_3d SET removed_at = datetime('now'), removed_by = ? WHERE id = ? AND removed_at IS NULL").run(w.name, Number(req.params.id));
  if (!r.changes) throw new HttpError(404, "That model isn't here any more.");
  return { ok: true };
}));
