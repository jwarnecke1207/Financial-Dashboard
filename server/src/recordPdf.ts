import PDFDocument from "pdfkit";
import fs from "fs";
import { LOGO } from "./shared";

/* A plain record as a PDF (a permit for Download reports; the owner, 2026-11-16: "add the JSAs and permits to the download reports"): a title,
   a few lines under it, then sections of label / value rows (empty ones left out), a list of the other files, and the photos (JPG and PNG)
   one to a page. For a record that has no form of its own to copy. */
const INK = "#17140e", MUTE = "#6b665a", RULE = "#d9d4c5", BAND = "#e9e4d6";
const PAGE = { w: 612, h: 792, m: 34 };
const PHOTO = /\.(jpe?g|png)$/i;
export const mdy = (iso?: string | null) => { if (!iso) return ""; const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${+m[2]}/${+m[3]}/${m[1]}` : String(iso); };

export function recordPdf(o: { title: string; sub: string[]; sections: { g: string; rows: [string, unknown][] }[]; files: { name: string; size: number; path: string }[]; by: string; footer: string }): InstanceType<typeof PDFDocument> {
  const doc = new PDFDocument({ size: "LETTER", margin: PAGE.m, bufferPages: true, info: { Title: o.footer, Author: "Bobcat Contracting LLC" } });
  const W = PAGE.w - PAGE.m * 2, X = PAGE.m, bottom = PAGE.h - PAGE.m - 14;
  const band = (txt: string) => {
    if (doc.y + 40 > bottom) doc.addPage();
    const y = doc.y + 6; doc.rect(X, y, W, 15).fill(BAND); doc.fillColor(INK).font("Helvetica-Bold").fontSize(9.5).text(txt, X + 6, y + 3.5, { width: W - 12 }); doc.y = y + 19;
  };
  if (LOGO) doc.image(LOGO, X, PAGE.m - 4, { height: 30 });
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(17).text(o.title.toUpperCase(), X, PAGE.m + 4, { width: W, align: "right" });
  doc.y = PAGE.m + 40;
  for (const s of o.sub.filter(Boolean)) doc.fillColor(INK).font("Helvetica").fontSize(10).text(s, X, doc.y + 1, { width: W });
  const lw = W * 0.38;
  for (const sec of o.sections) {
    const rows = sec.rows.filter(([, v]) => v != null && String(v).trim() !== ""); if (!rows.length) continue;
    band(sec.g);
    for (const [l, v0] of rows) {
      const v = String(v0), h = Math.max(doc.font("Helvetica").fontSize(9).heightOfString(l, { width: lw - 8 }), doc.font("Helvetica-Bold").fontSize(9).heightOfString(v, { width: W - lw - 8 })) + 5;
      if (doc.y + h > bottom) doc.addPage();
      const ry = doc.y;
      doc.fillColor(MUTE).font("Helvetica").fontSize(9).text(l, X + 4, ry + 2, { width: lw - 8 });
      doc.fillColor(INK).font("Helvetica-Bold").text(v, X + lw, ry + 2, { width: W - lw - 4 });
      doc.moveTo(X, ry + h).lineTo(X + W, ry + h).lineWidth(0.4).strokeColor(RULE).stroke(); doc.y = ry + h + 1;
    }
  }
  const others = o.files.filter((f) => !PHOTO.test(f.name));
  if (others.length) { band("Other files (in the folder with this PDF)"); doc.fillColor(INK).font("Helvetica").fontSize(9).text(others.map((f) => f.name).join("\n"), X + 4, doc.y + 2, { width: W - 8 }); }
  const photos = o.files.filter((f) => PHOTO.test(f.name) && fs.existsSync(f.path) && f.size < 30e6).slice(0, 40);
  photos.forEach((f, i) => {
    doc.addPage();
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(10).text(`Photo ${i + 1} of ${photos.length}: ${f.name}`, X, PAGE.m, { width: W });
    try { doc.image(f.path, X, doc.y + 8, { fit: [W, PAGE.h - PAGE.m * 2 - 40], align: "center" }); } catch { doc.fillColor(MUTE).fontSize(9).text("This photo couldn't be placed in the PDF; it's in the folder with this PDF.", X, doc.y + 12, { width: W }); }
  });
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i); doc.page.margins.bottom = 0;
    doc.fillColor(MUTE).font("Helvetica").fontSize(7).text(`Bobcat Contracting LLC · ${o.footer} · printed ${mdy(new Date().toISOString())} by ${o.by} · page ${i + 1} of ${range.count}`, X, PAGE.h - PAGE.m + 8, { width: W, align: "center", lineBreak: false });
  }
  return doc;
}
