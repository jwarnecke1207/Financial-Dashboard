import PDFDocument from "pdfkit";
import fs from "fs";
import { LOGO } from "./shared";
import { RULES } from "./rules";

/* A field ticket (Time Entry) as a PDF, for Download reports (the owner, 2026-11-16: "add the field tickets to the download reports too"):
   the job, date, hours and crew, then every answered question by section (the rulebook's ticketLines: what the ticket's panel shows), then
   the photos (JPG and PNG) one to a page. */
type T = { id: number; date: string; start_min: number | null; end_min: number | null; crew: string; data: string; job_number: string | null; description: string | null; approved_by?: string | null; approved_at?: string | null };
const INK = "#17140e", MUTE = "#6b665a", RULE = "#d9d4c5", BAND = "#e9e4d6";
const PAGE = { w: 612, h: 792, m: 34 };
const md = (iso?: string | null) => { if (!iso) return ""; const [y, m, d] = iso.slice(0, 10).split("-"); return `${+m}/${+d}/${y}`; };
const hm = (n: number | null) => n == null ? "" : `${((Math.floor(n / 60) + 11) % 12) + 1}:${String(n % 60).padStart(2, "0")} ${n >= 720 && n < 1440 ? "PM" : "AM"}`;
const PHOTO = /\.(jpe?g|png)$/i;

export function ticketPdf(t: T, files: { name: string; size: number; path: string }[], by: string): InstanceType<typeof PDFDocument> {
  const doc = new PDFDocument({ size: "LETTER", margin: PAGE.m, bufferPages: true, info: { Title: `Field ticket ${md(t.date)} ${t.job_number || ""}`.trim(), Author: "Bobcat Contracting LLC" } });
  const W = PAGE.w - PAGE.m * 2, X = PAGE.m, bottom = PAGE.h - PAGE.m - 14;
  const field = (l: string, v: unknown, x: number, y: number, w: number) => {
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(8).text(l, x, y, { width: w, lineBreak: false });
    const lw = doc.widthOfString(l) + 6; doc.font("Helvetica").fontSize(9).text(String(v ?? ""), x + lw, y - 0.5, { width: w - lw, lineBreak: false, ellipsis: true });
    doc.moveTo(x + lw - 2, y + 10).lineTo(x + w, y + 10).lineWidth(0.4).strokeColor(RULE).stroke();
  };
  const band = (txt: string) => {
    if (doc.y + 40 > bottom) doc.addPage();
    const y = doc.y + 6; doc.rect(X, y, W, 15).fill(BAND); doc.fillColor(INK).font("Helvetica-Bold").fontSize(9.5).text(txt, X + 6, y + 3.5, { width: W - 12 }); doc.y = y + 19;
  };
  let values: Record<string, unknown> = {}, crew: string[] = [];
  try { values = JSON.parse(t.data || "{}"); } catch { /* none */ }
  try { crew = JSON.parse(t.crew || "[]"); } catch { /* none */ }

  if (LOGO) doc.image(LOGO, X, PAGE.m - 4, { height: 30 });
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(17).text("FIELD TICKET", X, PAGE.m + 4, { width: W, align: "right" });
  doc.fillColor(MUTE).font("Helvetica").fontSize(7.5).text(`Field ticket #${t.id}${t.approved_by ? ` · approved by ${t.approved_by} ${md(t.approved_at)}` : ""}`, X, doc.y, { width: W, align: "right" }); // (Field Tickets page, 2026-11-30)
  let y = PAGE.m + 44;
  field("Date", md(t.date), X, y, 140); field("Job #", t.job_number || "", X + 150, y, 160); field("Hours", t.start_min != null ? `${hm(t.start_min)} – ${hm(t.end_min)}` : "", X + 320, y, W - 320); y += 16;
  field("Job", t.description || "", X, y, W); y += 16;
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(8).text("Crew", X, y); doc.font("Helvetica").fontSize(9).text(crew.join(", ") || "—", X, doc.y + 1, { width: W }); doc.y += 2;

  const lines = RULES.ticketLines(values);
  if (!lines.length) { doc.y += 8; doc.fillColor(MUTE).font("Helvetica-Oblique").fontSize(9).text("No questions answered on this ticket.", X, doc.y, { width: W }); }
  const lw = W * 0.62;
  for (const g of lines) {
    band(g.g);
    for (const [l, v] of g.rows) {
      const h = Math.max(doc.font("Helvetica").fontSize(9).heightOfString(l, { width: lw - 8 }), doc.font("Helvetica-Bold").fontSize(9).heightOfString(v, { width: W - lw - 8 })) + 5;
      if (doc.y + h > bottom) doc.addPage();
      const ry = doc.y;
      doc.fillColor(INK).font("Helvetica").fontSize(9).text(l, X + 4, ry + 2, { width: lw - 8 });
      doc.font("Helvetica-Bold").text(v, X + lw, ry + 2, { width: W - lw - 4 });
      doc.moveTo(X, ry + h).lineTo(X + W, ry + h).lineWidth(0.4).strokeColor(RULE).stroke(); doc.y = ry + h + 1;
    }
  }
  const others = files.filter((f) => !PHOTO.test(f.name));
  if (others.length) { band("Other files on this ticket (in the folder with this PDF)"); doc.fillColor(INK).font("Helvetica").fontSize(9).text(others.map((f) => f.name).join("\n"), X + 4, doc.y + 2, { width: W - 8 }); }

  const photos = files.filter((f) => PHOTO.test(f.name) && fs.existsSync(f.path) && f.size < 30e6).slice(0, 40);
  photos.forEach((f, i) => {
    doc.addPage();
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(10).text(`Photo ${i + 1} of ${photos.length}: ${f.name}`, X, PAGE.m, { width: W });
    try { doc.image(f.path, X, doc.y + 8, { fit: [W, PAGE.h - PAGE.m * 2 - 40], align: "center" }); } catch { doc.fillColor(MUTE).fontSize(9).text("This photo couldn't be placed in the PDF; it's in the folder with this PDF.", X, doc.y + 12, { width: W }); }
  });
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i); doc.page.margins.bottom = 0;
    doc.fillColor(MUTE).font("Helvetica").fontSize(7).text(`Bobcat Contracting LLC · Field ticket #${t.id} · printed ${md(new Date().toISOString())} by ${by} · page ${i + 1} of ${range.count}`, X, PAGE.h - PAGE.m + 8, { width: W, align: "center", lineBreak: false });
  }
  return doc;
}
