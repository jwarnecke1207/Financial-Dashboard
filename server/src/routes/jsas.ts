import express, { Router, Request } from "express";
import { db } from "../db";
import { findJobs } from "../jobSearch";
import { whoIs, can, deniedMessage, Who, unlimited } from "../access";
import { JSA_REV, JSA_PERMITS, JSA_HAZARDS, JSA_HAZARD_LIST } from "../jsaForm";
import { addDocRoutes, DocError } from "../docFiles";
import { jsaPdf } from "../jsaPdf";

/*
  Job safety analyses (the Safety company): the Job Safety Analysis form filled in on the dashboard, with the crew's and the competent
  person's signatures drawn on screen, and its documents. Its own access page (JSAs). Nothing is erased: a JSA entered by mistake is voided.
*/
export const jsasRouter = Router();

const handle = (fn: (req: Request) => unknown) => (req: Request, res: any) => {
  try { res.json(fn(req)); } catch (e) {
    if (e instanceof DocError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
};
const who = (req: Request, edit = false): Who => {
  const w = whoIs(req.user!.id); if (!w) throw new DocError(401, "Account is inactive");
  if (!can(w, "jsas", edit ? "edit" : "view")) throw new DocError(403, deniedMessage("jsas", edit ? "edit" : "view"));
  return w;
};
/** anyone signed in can start a JSA (the "+ New JSA" button is everyone's); the list and changes need the JSAs page */
const anyone = (req: Request): Who => { const w = whoIs(req.user!.id); if (!w) throw new DocError(401, "Account is inactive"); return w; };
const str = (v: unknown, n = 200) => (v == null ? "" : String(v)).replace(/[ \t]+/g, " ").trim().slice(0, n);
/** a drawn signature: a PNG data URL, at most about 150 KB */
const sig = (v: unknown) => (typeof v === "string" && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(v) && v.length < 200_000 ? v : null);

function clean(b: Record<string, any>) {
  const date = str(b.jsa_date, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new DocError(400, "Enter the date");
  const permits: Record<string, { on: boolean; no: string }> = {};
  for (const p of JSA_PERMITS) { const x = b.permits?.[p.key] || {}; if (x.on || str(x.no)) permits[p.key] = { on: !!x.on, no: str(x.no, 60) }; }
  const hazards: Record<string, "y" | "n"> = {};
  for (const h of JSA_HAZARD_LIST) { const v = b.hazards?.[h.key]; if (v === "y" || v === "n") hazards[h.key] = v; }
  const tasks = (Array.isArray(b.tasks) ? b.tasks : []).map((t: any) => ({ task: str(t?.task, 1000), hazards: str(t?.hazards, 1000), mitigation: str(t?.mitigation, 1000) })).filter((t: any) => t.task || t.hazards || t.mitigation).slice(0, 40);
  const crew = (Array.isArray(b.crew) ? b.crew : []).map((c: any) => ({ name: str(c?.name, 100), emp_no: str(c?.emp_no, 20), company: str(c?.company, 100), sig: sig(c?.sig) })).filter((c: any) => c.name || c.sig).slice(0, 60);
  return {
    form_rev: JSA_REV, jsa_date: date, job: str(b.job, 200) || null, emz: str(b.emz, 200) || null, description: str(b.description, 3000) || null,
    wind_speed: str(b.wind_speed, 20) || null, wind_dir: str(b.wind_dir, 20) || null, temp_low: str(b.temp_low, 10) || null, temp_high: str(b.temp_high, 10) || null, weather: str(b.weather, 100) || null,
    permits: JSON.stringify(permits), hazards: JSON.stringify(hazards), tasks: JSON.stringify(tasks), other_companies: str(b.other_companies, 500) || null, crew: JSON.stringify(crew),
    competent_name: str(b.competent_name, 100) || null, competent_emp_no: str(b.competent_emp_no, 20) || null, competent_sig: sig(b.competent_sig),
  };
}
const parse = (r: Record<string, any>): Record<string, any> => ({ ...r, permits: JSON.parse(r.permits || "{}"), hazards: JSON.parse(r.hazards || "{}"), tasks: JSON.parse(r.tasks || "[]"), crew: JSON.parse(r.crew || "[]") });

/** every JSA (signatures left out of the list; GET /:id has them), its documents, and the form */
jsasRouter.get("/", handle((req) => {
  who(req);
  const jsas = (db.prepare("SELECT * FROM jsas ORDER BY jsa_date DESC, id DESC").all() as Record<string, any>[]).map((r) => {
    const x = parse(r); return { ...x, competent_sig: !!x.competent_sig, crew: x.crew.map((c: any) => ({ ...c, sig: !!c.sig })) };
  });
  const files = db.prepare("SELECT id, jsa_id AS j, name, size, uploaded_by AS by, uploaded_at AS at FROM jsa_files WHERE removed_at IS NULL ORDER BY id").all();
  return { jsas, files, form: { rev: JSA_REV, permits: JSA_PERMITS, hazards: JSA_HAZARDS } };
}));
jsasRouter.get("/:id(\\d+)", handle((req) => {
  who(req);
  const r = db.prepare("SELECT * FROM jsas WHERE id = ?").get(Number(req.params.id)) as Record<string, any> | undefined;
  if (!r) throw new DocError(404, "JSA not found");
  return parse(r);
}));
/** the blank form, for anyone starting a JSA */
jsasRouter.get("/form", handle((req) => { anyone(req); return { rev: JSA_REV, permits: JSA_PERMITS, hazards: JSA_HAZARDS }; }));

/* the job and people pickers on the JSA form (the check-up, 2026-11-17: these answered any signed-in login, for every company): for those who
   start JSAs or change them, and held to their own company unless they see every company */
const picker = (req: Request) => {
  const w = anyone(req); if (!can(w, "jsanew") && !can(w, "jsas", "edit")) throw new DocError(403, "Only foremen and superintendents start JSAs here. Ask an admin if you need to.");
  return { w, co: unlimited(w) ? null : (w.company ?? w.subsidiaryId ?? -1) };
};
jsasRouter.get("/jobs", handle((req) => {
  const { co } = picker(req), list = findJobs(str(req.query.q, 80), co == null ? 12 : 60);
  if (co == null) return list;
  const coOf = db.prepare("SELECT subsidiary_id AS s FROM jobs WHERE job_number = ?");
  return list.filter((j) => (coOf.get(j.job) as { s: number | null } | undefined)?.s === co).slice(0, 12);
}));

/** people to pick a crew member or the competent person from: name or employee # (own company unless they see every company) */
jsasRouter.get("/people", handle((req) => {
  const { co } = picker(req);
  const q = str(req.query.q, 60); if (!q) return [];
  return /^\d+$/.test(q)
    ? db.prepare("SELECT u.id, u.name, u.external_id AS ext, s.name AS comp, u.active FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id WHERE u.merged_into IS NULL AND u.active = 1 AND (? IS NULL OR u.subsidiary_id = ?) AND u.external_id LIKE ? ORDER BY u.external_id = ? DESC LIMIT 12").all(co, co, q + "%", q)
    : db.prepare("SELECT u.id, u.name, u.external_id AS ext, s.name AS comp, u.active FROM users u LEFT JOIN subsidiaries s ON s.id = u.subsidiary_id WHERE u.merged_into IS NULL AND u.active = 1 AND (? IS NULL OR u.subsidiary_id = ?) AND u.name LIKE ? ORDER BY u.name LIMIT 12").all(co, co, `%${q}%`);
}));

/** submit a new JSA: the New JSA button (foremen and superintendents), the JSAs page with Change, or full access. Once submitted, only a
    full-access (admin) login can change it. */
jsasRouter.post("/", express.json({ limit: "8mb" }), handle((req) => {
  const w = anyone(req);
  if (!can(w, "jsanew") && !can(w, "jsas", "edit")) throw new DocError(403, "Only foremen and superintendents start JSAs here. Ask an admin if you need to.");
  const o: Record<string, string | number | null> = clean(req.body ?? {});
  o.created_by_id = w.id;
  const cols = Object.keys(o);
  const r = db.prepare(`INSERT INTO jsas (${cols.join(", ")}, created_by, updated_by, updated_at) VALUES (${cols.map(() => "?").join(", ")}, ?, ?, datetime('now'))`)
    .run(...cols.map((k) => o[k]), w.name, w.name);
  return { ok: true, id: Number(r.lastInsertRowid), canList: can(w, "jsas") };
}));
jsasRouter.put("/:id(\\d+)", express.json({ limit: "8mb" }), handle((req) => {
  const w = anyone(req); if (!w.full) throw new DocError(403, "This JSA was submitted. Only an admin can change it.");
  const o = clean(req.body ?? {}), cols = Object.keys(o);
  const r = db.prepare(`UPDATE jsas SET ${cols.map((k) => `${k} = ?`).join(", ")}, updated_by = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(...cols.map((k) => (o as Record<string, string | null>)[k]), w.name, Number(req.params.id));
  if (!r.changes) throw new DocError(404, "JSA not found");
  return { ok: true };
}));
jsasRouter.post("/:id(\\d+)/status", express.json(), handle((req) => {
  const w = anyone(req), s = String(req.body?.status);
  if (!w.full) throw new DocError(403, "Only an admin can void or restore a submitted JSA.");
  if (s !== "open" && s !== "void") throw new DocError(400, "Unknown status");
  const r = db.prepare("UPDATE jsas SET status = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(s, w.name, Number(req.params.id));
  if (!r.changes) throw new DocError(404, "JSA not found");
  return { ok: true };
}));

/* documents: seen with the JSAs page; added by an admin, or for a day by whoever submitted the JSA; removed by an admin only */
const docWho = (req: Request, edit = false, id?: number, act?: string): Who => {
  const w = anyone(req);
  if (!edit) { if (can(w, "jsas", "view")) return w; throw new DocError(403, deniedMessage("jsas", "view")); }
  if (w.full) return w;
  if (act === "upload" && id != null && db.prepare("SELECT 1 AS x FROM jsas WHERE id = ? AND created_by_id = ? AND created_at > datetime('now', '-1 day')").get(id, w.id)) return w;
  throw new DocError(403, act === "remove" ? "Only an admin can remove a document from a submitted JSA." : "This JSA was submitted. Only an admin can add to it now.");
};
const docsOf = addDocRoutes(jsasRouter, { table: "jsa_files", fk: "jsa_id", parent: "jsas", folder: "jsa-files", who: docWho });

/** the JSA as a PDF laid out like the form, with the signatures */
jsasRouter.get("/:id(\\d+)/pdf", (req, res) => {
  try {
    const w = who(req), id = Number(req.params.id);
    const r = db.prepare("SELECT * FROM jsas WHERE id = ?").get(id) as Record<string, any> | undefined;
    if (!r) throw new DocError(404, "JSA not found");
    const doc = jsaPdf(parse(r), docsOf(id), w.name);
    const name = `JSA ${r.jsa_date || ""} ${r.job || ""}`.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) + ".pdf";
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    doc.pipe(res); doc.end();
  } catch (e) {
    if (e instanceof DocError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: "Server error" });
  }
});

/** Download reports (reportExport.ts, the owner 2026-11-16): this JSA's PDF and its files, for a folder of its own */
export function jsaReport(id: number, by: string) {
  const r = db.prepare("SELECT * FROM jsas WHERE id = ?").get(id) as Record<string, any> | undefined; if (!r) return null;
  const files = docsOf(id);
  return { doc: jsaPdf(parse(r) as never, files, by), pdfName: `JSA ${r.jsa_date || ""} ${r.job || ""}`.trim() + ".pdf", files }; // (the name is made safe in reportExport.ts)
}
