import PDFDocument from "pdfkit";
import path from "path";
import fs from "fs";
import { AUDIT_SECTIONS, AUDIT_ITEMS, AUDIT_GOAL } from "./auditForm";

/* A daily safety audit as a PDF laid out like the Daily Safety Inspection Form: the header, each item's mark and comment (LC items marked),
   job notes, the score, the signature, then the photos (JPG and PNG) one to a page. */
type A = Record<string, any>;
const INK = "#17140e", MUTE = "#6b665a", GOLD = "#b6934a", RULE = "#d9d4c5", BAD = "#b42318", GOOD = "#2b7a3d", BAND = "#f3eee2";
const PAGE = { w: 612, h: 792, m: 36 };
const LOGO = [path.join(__dirname, "../web/logo.png"), path.join(__dirname, "../../web/logo.png"), path.join(process.cwd(), "web/logo.png")].find((p) => fs.existsSync(p));
const md = (iso?: string | null) => { if (!iso) return ""; const [y, m, d] = iso.slice(0, 10).split("-"); return `${+m}/${+d}/${y}`; };
const PHOTO = /\.(jpe?g|png)$/i;

export function auditPdf(a: A, files: { name: string; size: number; at: string; path: string }[], by: string): InstanceType<typeof PDFDocument> {
  const doc = new PDFDocument({ size: "LETTER", margin: PAGE.m, bufferPages: true, info: { Title: `Daily safety audit ${md(a.audit_date)} ${a.crew_foreman || ""}`.trim(), Author: "Bobcat Contracting LLC" } });
  const W = PAGE.w - PAGE.m * 2, X = PAGE.m, bottom = PAGE.h - PAGE.m - 16;
  const cols = { item: 250, sat: 34, unsat: 40, na: 30 }, cx = { sat: X + cols.item, unsat: X + cols.item + cols.sat, na: X + cols.item + cols.sat + cols.unsat, c: X + cols.item + cols.sat + cols.unsat + cols.na };
  const cw = W - (cx.c - X);

  if (LOGO) doc.image(LOGO, X, PAGE.m - 4, { height: 30 });
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(14).text("DAILY SAFETY INSPECTION FORM", X, PAGE.m + 2, { width: W, align: "right" });
  doc.fillColor(MUTE).font("Helvetica").fontSize(8).text(`Bobcat Contracting, LLC · Rev ${a.form_rev || ""} · Audit #${a.id}`, X, doc.y, { width: W, align: "right" });
  doc.y = PAGE.m + 40;
  // header boxes
  const head: [string, string][] = [["Project / Job No.", a.job_no], ["Project Location", a.location], ["Date", md(a.audit_date)], ["3rd Party Inspector", a.inspector],
    ["Crew / Foreman", a.crew_foreman], ["Foreman Emp #", a.foreman_emp_no], ["Crew Size", a.crew_size == null ? "" : String(a.crew_size)], ["Entity", a.entity]];
  const bw = W / 4, hy = doc.y; // two rows of four boxes, all placed from the same top
  head.forEach(([l, v], i) => {
    const x = X + (i % 4) * bw, y = hy + Math.floor(i / 4) * 28;
    doc.fillColor(MUTE).font("Helvetica").fontSize(7).text(l, x + 2, y, { width: bw - 4, lineBreak: false });
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(9).text(v || "", x + 2, y + 9, { width: bw - 4, lineBreak: false, ellipsis: true });
  });
  doc.y = hy + 60;

  const headRow = () => {
    const y = doc.y; doc.rect(X, y, W, 14).fill(INK);
    doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(7.5);
    doc.text("INSPECTION ITEM", X + 4, y + 4, { width: cols.item - 8, lineBreak: false });
    doc.text("SAT", cx.sat, y + 4, { width: cols.sat, align: "center", lineBreak: false }); doc.text("UNSAT", cx.unsat, y + 4, { width: cols.unsat, align: "center", lineBreak: false });
    doc.text("N/A", cx.na, y + 4, { width: cols.na, align: "center", lineBreak: false }); doc.text("COMMENTS / CORRECTIVE ACTION", cx.c + 4, y + 4, { width: cw - 8, lineBreak: false });
    doc.y = y + 16;
  };
  headRow();
  for (const s of AUDIT_SECTIONS) {
    if (doc.y + 30 > bottom) { doc.addPage(); headRow(); }
    const y0 = doc.y; doc.rect(X, y0, W, 13).fill(BAND);
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(8).text(s.title.toUpperCase(), X + 4, y0 + 3, { width: W - 8, lineBreak: false }); doc.y = y0 + 14;
    for (const it of s.items) {
      const m = a.items?.[it.key] || {}, c = m.c || "";
      const h = Math.max(13, c ? doc.font("Helvetica").fontSize(7.5).heightOfString(c, { width: cw - 8 }) + 5 : 13);
      if (doc.y + h > bottom) { doc.addPage(); headRow(); }
      const y = doc.y;
      if (it.lc) doc.rect(X, y, 3, h - 1).fill(GOLD);
      doc.fillColor(INK).font(it.lc ? "Helvetica-Bold" : "Helvetica").fontSize(8).text(`${it.lc ? "LC " : ""}${it.label}`, X + 7, y + 3, { width: cols.item - 10, lineBreak: false, ellipsis: true });
      for (const [k, x, w] of [["sat", cx.sat, cols.sat], ["unsat", cx.unsat, cols.unsat], ["na", cx.na, cols.na]] as [string, number, number][]) {
        const on = m.r === k, r = 3.6, ccx = x + w / 2, ccy = y + 6.5;
        doc.circle(ccx, ccy, r).lineWidth(0.7).strokeColor(on && k === "unsat" ? BAD : MUTE).stroke();
        if (on) doc.circle(ccx, ccy, 2).fill(k === "unsat" ? BAD : INK);
      }
      if (c) doc.fillColor(m.r === "unsat" ? BAD : INK).font("Helvetica").fontSize(7.5).text(c, cx.c + 4, y + 3, { width: cw - 8 });
      doc.moveTo(X, y + h).lineTo(X + W, y + h).lineWidth(0.4).strokeColor(RULE).stroke();
      doc.y = y + h + 1;
    }
  }
  // notes and score
  if (doc.y + 150 > bottom) doc.addPage();
  const y = doc.y + 8, half = W / 2 - 6;
  doc.rect(X, y, half, 14).fill(INK); doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(8).text("JOB NOTES", X + 4, y + 4, { lineBreak: false });
  doc.fillColor(INK).font("Helvetica").fontSize(8.5).text(a.job_notes || "", X + 4, y + 18, { width: half - 8, height: 120 });
  const sx = X + half + 12; doc.rect(sx, y, half, 14).fill(INK); doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(8).text("SCORING", sx + 4, y + 4, { lineBreak: false });
  const rows: [string, string, string?][] = [["Applicable items observed (of " + AUDIT_ITEMS.length + ")", String(a.observed ?? "")], ["Marked Not Applicable", String(a.na ?? "")],
    ["Deviations found (Unsatisfactory)", String(a.deviations ?? "")], ["Life-critical status (" + AUDIT_ITEMS.filter((i) => i.lc).length + " LC items)", a.lc_status ? `${a.lc_status}${a.lc_unsat ? ` (${a.lc_unsat})` : ""}` : "", a.lc_status === "FAIL" ? BAD : a.lc_status === "PASS" ? GOOD : INK],
    [`COMPLIANCE SCORE / 100  (goal ${AUDIT_GOAL})`, a.score == null ? "" : String(a.score), a.score != null && a.score < AUDIT_GOAL ? BAD : GOOD], ["Deviations corrected on site", a.corrected_on_site == null ? "" : String(a.corrected_on_site)],
    ["Open items requiring follow-up", a.open_items == null ? "" : String(a.open_items)]];
  rows.forEach(([l, v, col], i) => {
    const ry = y + 18 + i * 15;
    doc.fillColor(INK).font(i === 4 ? "Helvetica-Bold" : "Helvetica").fontSize(8).text(l, sx + 4, ry, { width: half - 60, lineBreak: false });
    doc.fillColor(col || INK).font("Helvetica-Bold").fontSize(9).text(v, sx + half - 56, ry, { width: 52, align: "right", lineBreak: false });
  });
  doc.y = y + 18 + rows.length * 15 + 10;
  doc.fillColor(MUTE).font("Helvetica").fontSize(7.5).text("3rd Party Inspector signature", X, doc.y);
  const simg = typeof a.signature_img === "string" && a.signature_img.startsWith("data:image/png;base64,") ? Buffer.from(a.signature_img.split(",")[1], "base64") : null, sy = doc.y + 1;
  if (simg) { try { doc.image(simg, X, sy, { fit: [half, 30] }); } catch { /* the typed name below */ } doc.y = sy + 30; }
  else doc.fillColor(INK).font("Helvetica-Oblique").fontSize(11).text(a.signature || "", X, sy, { width: half });
  doc.fillColor(MUTE).font("Helvetica").fontSize(7.5).text("Date / time completed", sx, doc.y - 21); doc.fillColor(INK).font("Helvetica").fontSize(9).text(a.completed_at ? `${md(a.completed_at)} ${a.completed_at.slice(11)}` : "", sx, doc.y + 1, { width: half });
  doc.moveDown(0.8).fillColor(MUTE).font("Helvetica").fontSize(6.8).text(`LC = life-critical. One Unsatisfactory on any LC item sets Life-Critical Status to FAIL regardless of the score, and counts triple in the weighted total. Score = weighted Satisfactory points / weighted applicable points x 100; N/A items are excluded from both; no deviations = 100.`, X, doc.y, { width: W });

  const photos = files.filter((f) => PHOTO.test(f.name) && fs.existsSync(f.path) && f.size < 30e6).slice(0, 40);
  photos.forEach((f, i) => {
    doc.addPage();
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(10).text(`Photo ${i + 1} of ${photos.length}: ${f.name}`, X, PAGE.m, { width: W });
    try { doc.image(f.path, X, doc.y + 8, { fit: [W, PAGE.h - PAGE.m * 2 - 40], align: "center" }); } catch { doc.fillColor(MUTE).fontSize(9).text("This photo couldn't be placed in the PDF; it's on the dashboard.", X, doc.y + 12, { width: W }); }
  });
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i); doc.page.margins.bottom = 0;
    doc.fillColor(MUTE).font("Helvetica").fontSize(7).text(`Bobcat Contracting LLC · Daily safety audit #${a.id} · printed ${md(new Date().toISOString())} by ${by} · page ${i + 1} of ${range.count}`, X, PAGE.h - PAGE.m + 8, { width: W, align: "center", lineBreak: false });
  }
  return doc;
}
