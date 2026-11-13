import express, { Router, Request } from "express";
import fs from "fs";
import path from "path";
import { db } from "../db";
import { whoIs, isArchitect } from "../access";
import { logAccess } from "../accessLog";
import { HttpError } from "../shared";
import { mapsOn, tilePass } from "../maps";

/*
  3D job models (the owner, 2026-11-12: "how hard would this be to add to the dashboard and make it a page him and i could see"). A model is
  one self-contained page (the Gregg Manor 3D model: drawings + USGS laser ground + aerial photo, built by Claude) uploaded by the
  Architect and shown in a sandboxed frame. Only the Architect and the logins in meta model_users can open the page or any model
  (not every admin): the models are built from customer drawings marked confidential.
  The model pages load three.js from a CDN when opened on their own; here the server puts the dashboard's own copy (npm three 0.128.0)
  inside the page instead, because the dashboard only runs code from itself (CSP).
*/
export const modelsRouter = Router();
db.exec(`
  CREATE TABLE IF NOT EXISTS models_3d (
    id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, html TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0,
    added_by TEXT, added_at TEXT NOT NULL DEFAULT (datetime('now')), removed_at TEXT, removed_by TEXT
  );
`);
const meta = (k: string) => (db.prepare("SELECT value FROM meta WHERE key = ?").get(k) as { value: string } | undefined)?.value;
const setMeta = (k: string, v: unknown) => db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(k, JSON.stringify(v));
export const modelUsers = (): number[] => { try { const v = JSON.parse(meta("model_users") || "[]"); return Array.isArray(v) ? v.map(Number) : []; } catch { return []; } };
export const canModels = (uid: number) => isArchitect(uid) || modelUsers().includes(uid);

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
  const rows = db.prepare("SELECT id, title, size, added_by AS by, added_at AS at FROM models_3d WHERE removed_at IS NULL ORDER BY id DESC").all();
  return { models: rows, architect: isArchitect(w.id) };
}));

/** one model, ready to show: its own three.js script tags (any CDN) swapped for the dashboard's copy */
modelsRouter.get("/:id(\\d+)", handle((req) => {
  const w = who(req);
  const m = db.prepare("SELECT id, title, html FROM models_3d WHERE id = ? AND removed_at IS NULL").get(Number(req.params.id)) as { id: number; title: string; html: string } | undefined;
  if (!m) throw new HttpError(404, "That model isn't here any more.");
  let html = m.html.replace(/<script\b[^>]*\bsrc=["'][^"']*(three(\.min)?\.js|OrbitControls\.js)["'][^>]*>\s*<\/script>/gi, "");
  html = html.replace(/<script>/i, threeInline() + "\n<script>");
  return { id: m.id, title: m.title, html, pass: mapsOn() ? tilePass(w.id) : null }; // pass: Azure Maps satellite pictures, laid on the model by the page
}));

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

/** take a model off the page (kept, restorable: removed_at) */
modelsRouter.post("/:id(\\d+)/remove", handle((req) => {
  const w = architect(req);
  const r = db.prepare("UPDATE models_3d SET removed_at = datetime('now'), removed_by = ? WHERE id = ? AND removed_at IS NULL").run(w.name, Number(req.params.id));
  if (!r.changes) throw new HttpError(404, "That model isn't here any more.");
  return { ok: true };
}));
