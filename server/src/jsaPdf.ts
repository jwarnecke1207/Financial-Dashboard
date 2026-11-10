import PDFDocument from "pdfkit";
import path from "path";
import fs from "fs";
import { JSA_PERMITS, JSA_HAZARDS } from "./jsaForm";

/* A JSA as a PDF laid out like the Job Safety Analysis form: the job, conditions, permits, the 27-hazard assessment, tasks, the crew's
   drawn signatures and the competent person's, then the photos (JPG and PNG) one to a page. */
type J = Record<string, any>;
const INK = "#17140e", MUTE = "#6b665a", RULE = "#d9d4c5", BAND = "#e9e4d6";
const PAGE = { w: 612, h: 792, m: 34 };
const LOGO = [path.join(__dirname, "../web/logo.png"), path.join(__dirname, "../../web/logo.png"), path.join(process.cwd(), "web/logo.png")].find((p) => fs.existsSync(p));
const md = (iso?: string | null) => { if (!iso) return ""; const [y, m, d] = iso.slice(0, 10).split("-"); return `${+m}/${+d}/${y}`; };
const PHOTO = /\.(jpe?g|png)$/i;
const png = (s: unknown) => (typeof s === "string" && s.startsWith("data:image/png;base64,") ? Buffer.from(s.split(",")[1], "base64") : null);

export function jsaPdf(j: J, files: { name: string; size: number; at: string; path: string }[], by: string): InstanceType<typeof PDFDocument> {
  const doc = new PDFDocument({ size: "LETTER", margin: PAGE.m, bufferPages: true, info: { Title: `JSA ${md(j.jsa_date)} ${j.job || ""}`.trim(), Author: "Bobcat Contracting LLC" } });
  const W = PAGE.w - PAGE.m * 2, X = PAGE.m, bottom = PAGE.h - PAGE.m - 14;
  const band = (t: string, sub?: string) => {
    if (doc.y + 40 > bottom) doc.addPage();
    const y = doc.y + 4; doc.rect(X, y, W, 15).fill(BAND); doc.fillColor(INK).font("Helvetica-Bold").fontSize(9.5).text(t, X, y + 3.5, { width: W, align: "center" }); doc.y = y + 18;
    if (sub) doc.fillColor(MUTE).font("Helvetica").fontSize(7.5).text(sub, X, doc.y, { width: W, align: "center" });
  };
  const field = (l: string, v: unknown, x: number, y: number, w: number) => {
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(8).text(l, x, y, { width: w, lineBreak: false });
    const lw = doc.widthOfString(l) + 6; doc.font("Helvetica").fontSize(9).text(String(v ?? ""), x + lw, y - 0.5, { width: w - lw, lineBreak: false, ellipsis: true });
    doc.moveTo(x + lw - 2, y + 10).lineTo(x + w, y + 10).lineWidth(0.4).strokeColor(RULE).stroke();
  };
  const box = (on: boolean, x: number, y: number) => { doc.rect(x, y, 7, 7).lineWidth(0.6).strokeColor(INK).stroke(); if (on) doc.fillColor(INK).font("Helvetica-Bold").fontSize(8).text("X", x + 1.1, y - 0.2, { lineBreak: false }); };

  if (LOGO) doc.image(LOGO, X, PAGE.m - 4, { height: 30 });
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(17).text("JOB SAFETY ANALYSIS", X, PAGE.m + 4, { width: W, align: "right" });
  doc.fillColor(MUTE).font("Helvetica").fontSize(7.5).text(`Revision ${j.form_rev || ""} · JSA #${j.id}${j.status === "void" ? " · VOIDED" : ""}`, X, doc.y, { width: W, align: "right" });
  let y = PAGE.m + 44;
  field("Date", md(j.jsa_date), X, y, 120); field("Facility, Job Name and/or Job Number", j.job, X + 130, y, W - 130); y += 16;
  field("(EMZ) Emergency Muster Zone Location", j.emz, X, y, W); y += 16;
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(8).text("Description of Work Being Performed", X, y); doc.font("Helvetica").fontSize(9).text(j.description || "", X, doc.y + 1, { width: W }); doc.y += 2;

  band("Environmental Conditions"); y = doc.y + 2;
  field("Wind Speed and Direction", `${j.wind_speed ? j.wind_speed + " mph" : ""}${j.wind_dir ? " / " + j.wind_dir : ""}`, X, y, 200);
  field("Temperature Range", `${j.temp_low ? j.temp_low + " °F" : ""}${j.temp_high ? " / " + j.temp_high + " °F" : ""}`, X + 210, y, 170); field("Weather Climate", j.weather, X + 390, y, W - 390); doc.y = y + 16;

  band("Permit Required Work"); y = doc.y + 2;
  JSA_PERMITS.forEach((p, i) => { const v = j.permits?.[p.key] || {}, x = X + i * (W / 3); box(!!v.on, x, y + 1); field(p.label, v.no, x + 11, y, W / 3 - 16); }); doc.y = y + 16;

  band("Safety Equipment Required to Perform Work", "*** Required PPE for All Work Zones *** (Hard Hat, Safety Glasses, Leather Gloves, Steel Toe Boots). Additional PPE required per task is written in as mitigation of hazards associated with the task.");

  band("Pre-Job Hazard Assessment"); y = doc.y + 2;
  const cw = W / 3;
  JSA_HAZARDS.forEach((col, ci) => {
    const x = X + ci * cw;
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(7.5).text("Y", x + cw - 34, y, { width: 10, align: "center" }).text("N", x + cw - 20, y, { width: 10, align: "center" });
    col.forEach((h, ri) => {
      const ry = y + 11 + ri * 11, v = j.hazards?.[h.key];
      doc.fillColor(INK).font("Helvetica").fontSize(7.5).text(h.label, x + 2, ry, { width: cw - 40, lineBreak: false, ellipsis: true });
      box(v === "y", x + cw - 33, ry); box(v === "n", x + cw - 19, ry);
    });
  });
  doc.y = y + 11 + 9 * 11 + 3;
  doc.fillColor(MUTE).font("Helvetica-Oblique").fontSize(7.5).text("All checked hazards and the mitigation of the hazards will be discussed as they apply to each task outlined below.", X, doc.y, { width: W, align: "center" });
  band("Personal Electronic Device Use", "Use of personal electronic devices (cell phones, tablets, etc.) while operating equipment is strictly prohibited. Excessive use of personal electronic devices is also prohibited.");

  // tasks
  doc.y += 6; const tw = W / 3, th = () => { const ty = doc.y; doc.fillColor(INK).font("Helvetica-Bold").fontSize(8.5); ["Task Description", "Hazards Associated with Tasks", "Mitigation of Hazards (List Additional PPE)"].forEach((t, i) => doc.text(t, X + i * tw + 3, ty, { width: tw - 6, align: "center", lineBreak: false })); doc.y = ty + 13; };
  th();
  const tasks: J[] = (j.tasks || []).length ? j.tasks : [{}, {}, {}];
  for (const t of tasks) {
    const hh = Math.max(14, ...["task", "hazards", "mitigation"].map((k) => doc.font("Helvetica").fontSize(8.5).heightOfString(t[k] || "", { width: tw - 8 }) + 5));
    if (doc.y + hh > bottom) { doc.addPage(); th(); }
    const ty = doc.y;
    ["task", "hazards", "mitigation"].forEach((k, i) => doc.fillColor(INK).font("Helvetica").fontSize(8.5).text(t[k] || "", X + i * tw + 4, ty + 2, { width: tw - 8 }));
    doc.moveTo(X, ty + hh).lineTo(X + W, ty + hh).lineWidth(0.4).strokeColor(RULE).stroke(); doc.y = ty + hh + 1;
  }
  doc.y += 6; if (doc.y + 20 > bottom) doc.addPage();
  field("List Additional Service Companies Performing Work", j.other_companies, X, doc.y, W); doc.y += 16;

  // signatures: four to a row
  band("Crew Members / Company Representatives and Third Party Signatures");
  const crew: J[] = j.crew || [], sw = W / 4, sh = 46;
  for (let i = 0; i < Math.max(crew.length, 4); i += 4) {
    if (doc.y + sh + 4 > bottom) doc.addPage();
    const ry = doc.y;
    for (let k = 0; k < 4; k++) {
      const c = crew[i + k], x = X + k * sw; doc.rect(x, ry, sw, sh).lineWidth(0.5).strokeColor(RULE).stroke(); if (!c) continue;
      const img = png(c.sig); if (img) try { doc.image(img, x + 4, ry + 2, { fit: [sw - 8, sh - 16], align: "center" }); } catch { /* the name is still there */ }
      doc.fillColor(INK).font("Helvetica").fontSize(7.5).text(`${c.name || ""}${c.emp_no ? " #" + c.emp_no : ""}${c.company ? " · " + c.company : ""}`, x + 3, ry + sh - 11, { width: sw - 6, lineBreak: false, ellipsis: true });
    }
    doc.y = ry + sh + 2;
  }
  if (doc.y + 70 > bottom) doc.addPage();
  doc.y += 8; doc.fillColor(INK).font("Helvetica-Bold").fontSize(8.5).text("(Responsible Competent Person): I have inspected the worksite & confirm the worksite is safe for work described.", X, doc.y, { width: W });
  y = doc.y + 8; field("Print Name", `${j.competent_name || ""}${j.competent_emp_no ? " #" + j.competent_emp_no : ""}`, X, y + 20, W / 2 - 10);
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(8).text("Signature:", X + W / 2, y + 20, { lineBreak: false });
  const cs = png(j.competent_sig); if (cs) try { doc.image(cs, X + W / 2 + 50, y, { fit: [W / 2 - 50, 34] }); } catch { /* none */ }
  doc.moveTo(X + W / 2 + 48, y + 30).lineTo(X + W, y + 30).lineWidth(0.4).strokeColor(RULE).stroke(); doc.y = y + 40;

  const photos = files.filter((f) => PHOTO.test(f.name) && fs.existsSync(f.path) && f.size < 30e6).slice(0, 40);
  photos.forEach((f, i) => {
    doc.addPage();
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(10).text(`Photo ${i + 1} of ${photos.length}: ${f.name}`, X, PAGE.m, { width: W });
    try { doc.image(f.path, X, doc.y + 8, { fit: [W, PAGE.h - PAGE.m * 2 - 40], align: "center" }); } catch { doc.fillColor(MUTE).fontSize(9).text("This photo couldn't be placed in the PDF; it's on the dashboard.", X, doc.y + 12, { width: W }); }
  });
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i); doc.page.margins.bottom = 0;
    doc.fillColor(MUTE).font("Helvetica").fontSize(7).text(`Bobcat Contracting LLC · JSA #${j.id} · printed ${md(new Date().toISOString())} by ${by} · page ${i + 1} of ${range.count}`, X, PAGE.h - PAGE.m + 8, { width: W, align: "center", lineBreak: false });
  }
  return doc;
}
