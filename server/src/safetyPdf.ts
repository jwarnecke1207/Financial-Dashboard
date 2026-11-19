import PDFDocument from "pdfkit";
import fs from "fs";
import { LOGO, centralToday } from "./shared";
import { LAYOUTS, Op } from "./safetyLayouts";
import { SafetyForm, Field, Place, fieldsOf } from "./safetyForms";

/*
  A safety form as a PDF that looks like the paper (owner, 2026-11-18): the paper page drawn from its measured layout (safetyLayouts.ts), the
  answers written on it in blue where a pen would put them (safetyForms.ts says where), the Excavation Inspection's back page (soil types and
  tests), anything too long for the paper's lines on a "continued" page, then the photos one to a page. A small line at the foot of each page
  says which form, the job and who printed it.
*/
type Doc = InstanceType<typeof PDFDocument>;
type V = Record<string, any>;
const FONT: Record<string, string> = { R: "Helvetica", B: "Helvetica-Bold", I: "Helvetica-Oblique", BI: "Helvetica-BoldOblique", N: "Helvetica", NB: "Helvetica-Bold", TR: "Times-Roman", TB: "Times-Bold" };
const INK = "#1b3a8f", MUTE = "#6b665a", PHOTO = /\.(jpe?g|png)$/i;
const opt = (o: object) => o as never; // (pdfkit's types don't list horizontalScaling)
const mdy = (iso?: string | null) => { const m = String(iso ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${+m[2]}/${+m[3]}/${m[1]}` : String(iso ?? ""); };
const png = (s: unknown) => (typeof s === "string" && s.startsWith("data:image/png;base64,") ? Buffer.from(s.split(",")[1], "base64") : null);

/** draws a paper form's page from its measured layout: the words where they were, squeezed to the width they had */
export function drawLayout(doc: Doc, key: string) {
  for (const o of LAYOUTS[key] ?? []) {
    const k = o[0] as string, n = (i: number) => o[i] as number;
    if (k === "t") {
      const text = o[5] as string, w = n(6);
      doc.font(FONT[o[4] as string] ?? "Helvetica").fontSize(n(3));
      const nat = doc.widthOfString(text), sc = nat > 0 && w > 0 ? (w / nat) * 100 : 100;
      doc.fillColor((o[7] as string) || "#000").text(text, n(1), n(2), opt({ lineBreak: false, baseline: "alphabetic", horizontalScaling: Math.abs(sc - 100) > 3 ? Math.max(50, Math.min(125, sc)) : 100 }));
    } else if (k === "l") doc.moveTo(n(1), n(2)).lineTo(n(3), n(4)).lineWidth(n(5)).strokeColor("#000").stroke();
    else if (k === "r") doc.rect(n(1), n(2), n(3), n(4)).lineWidth(n(5)).strokeColor("#000").stroke();
    else if (k === "f") { const g = Math.round(n(5) * 255).toString(16).padStart(2, "0"); doc.rect(n(1), n(2), n(3), n(4)).fill(`#${g}${g}${g}`); }
    else if (k === "dia") { const cx = n(1), cy = n(2), s = n(3) / 2; doc.polygon([cx, cy - s], [cx + s, cy], [cx, cy + s], [cx - s, cy]).fill("#000"); }
    else if (k === "dot") doc.circle(n(1), n(2), n(3)).fill("#000");
    else if (k === "logo") { if (LOGO) try { doc.image(LOGO, n(1), n(2), { fit: [n(3), n(4)], align: "center", valign: "center" }); } catch { /* the form still prints */ } }
    else if (k === "811") { // the 811 "Call before you dig" mark, in words
      const x = n(1), y = n(2), w = n(3);
      doc.font("Helvetica-Bold").fontSize(22).fillColor("#000").text("811", x, y + 2, { width: w, align: "center", lineBreak: false });
      doc.fontSize(7).text("Know what's below.", x, y + 26, { width: w, align: "center", lineBreak: false }).text("Call before you dig.", x, y + 34, { width: w, align: "center", lineBreak: false });
    }
  }
  doc.fillColor("#000");
}

/** where printed words sit: the layout's text at (x, baseline) and how wide its letters are drawn */
function spanAt(doc: Doc, key: string, x: number, base: number) {
  const o = (LAYOUTS[key] ?? []).find((p) => p[0] === "t" && Math.abs((p[1] as number) - x) < 0.8 && Math.abs((p[2] as number) - base) < 1.5);
  return o ? measure(doc, o) : null;
}
function spanStarting(doc: Doc, key: string, start: string) {
  const o = (LAYOUTS[key] ?? []).find((p) => p[0] === "t" && String(p[5]).trim().startsWith(start));
  return o ? measure(doc, o) : null;
}
function measure(doc: Doc, o: Op) {
  const text = o[5] as string, size = o[3] as number; doc.font(FONT[o[4] as string] ?? "Helvetica").fontSize(size);
  const nat = doc.widthOfString(text), w = o[6] as number, sc = nat > 0 && w > 0 && Math.abs(w / nat - 1) > 0.03 ? w / nat : 1;
  return { text, x: o[1] as number, base: o[2] as number, size, off: (i: number) => doc.widthOfString(text.slice(0, i)) * sc, wid: (s: string) => doc.widthOfString(s) * sc };
}

const ink = (doc: Doc, size = 10) => doc.font("Helvetica").fontSize(size).fillColor(INK);
/** one line of an answer at [x, baseline, width]: shrunk (down to 6 pt) to fit, else cut */
function line(doc: Doc, text: string, p: number[], size = 10, right = false) {
  let s = size; ink(doc, s); while (s > 6 && doc.widthOfString(text) > p[2]) ink(doc, (s -= 0.5));
  let t = text; while (t.length > 1 && doc.widthOfString(t) > p[2]) t = t.slice(0, -2) + "…"; // still too long: cut (never wrapped onto the next line)
  doc.text(t, right ? p[0] + p[2] - doc.widthOfString(t) : p[0], p[1], opt({ lineBreak: false, baseline: "alphabetic" }));
}
/** an X: in a box, or on the printed character / at the spot */
function mark(doc: Doc, key: string, p: Place) {
  doc.save().strokeColor(INK).fillColor(INK);
  if (p.box) { const [x, y] = p.box, s = p.box[2] ?? 11.6, i = 2.4; doc.lineWidth(1.4).moveTo(x + i, y + i).lineTo(x + s - i, y + s - i).moveTo(x + s - i, y + i).lineTo(x + i, y + s - i).stroke(); }
  else if (p.ch) { const sp = spanAt(doc, key, p.ch[0], p.ch[1]); if (sp) { const i = p.ch[2], cx = sp.x + sp.off(i) + sp.wid(sp.text[i] || "_") / 2; doc.font("Helvetica-Bold").fontSize(11).fillColor(INK).text("X", cx - 3.7, sp.base - 1.5, opt({ lineBreak: false, baseline: "alphabetic" })); } }
  else if (p.word) { const sp = spanStarting(doc, key, p.word[0]); const i = sp ? sp.text.indexOf(p.word[1]) : -1; if (sp && i >= 0) { const x = sp.x + sp.off(i), w = sp.wid(p.word[1]); doc.lineWidth(1.2).ellipse(x + w / 2, sp.base - sp.size * 0.33, w / 2 + 5, sp.size * 0.78).stroke(); } }
  else if (p.circle) { const [x, y, w, h] = p.circle; doc.lineWidth(1.2).ellipse(x + w / 2, y + h / 2, w / 2, h / 2).stroke(); }
  else if (p.at) doc.font("Helvetica-Bold").fontSize(11).text("X", p.at[0], p.at[1], opt({ width: p.at[2], align: "center", lineBreak: false, baseline: "alphabetic" }));
  doc.restore();
}
/** text wrapped over the form's lines; what doesn't fit is returned (it goes on the continued page) */
function wrap(doc: Doc, text: string, lines: number[][], size = 10): string {
  ink(doc, size);
  const words = text.replace(/\r/g, "").split(/(\n| +)/).filter((w) => w && w !== " " && !/^ +$/.test(w));
  let li = 0, cur = "", i = 0;
  const flush = () => { if (li < lines.length) { const [x, b, w] = lines[li]; doc.text(cur, x, b, opt({ width: w, lineBreak: false, ellipsis: true, baseline: "alphabetic" })); } li++; cur = ""; };
  for (; i < words.length && li < lines.length; i++) {
    const w = words[i];
    if (w === "\n") { if (cur) flush(); else if (li > 0) li++; continue; }
    const next = cur ? cur + " " + w : w;
    if (doc.widthOfString(next) <= lines[li][2] || !cur) cur = next; else { flush(); i--; }
  }
  if (cur && li < lines.length) { flush(); cur = ""; }
  return (cur + " " + words.slice(i).join(" ")).replace(/ \n /g, "\n").trim();
}
const imgIn = (doc: Doc, data: unknown, r: number[]) => { const b = png(data); if (b) try { doc.image(b, r[0], r[1], { fit: [r[2], r[3]], align: "center", valign: "center" }); } catch { /* left blank */ } };

/** writes the answers onto the paper page; returns the long answers that ran over */
function fill(doc: Doc, f: SafetyForm, v: V, layout: string): { l: string; text: string }[] {
  const over: { l: string; text: string }[] = [];
  for (const fd of fieldsOf(f) as Field[]) {
    const val = v[fd.k], p = fd.pdf;
    switch (fd.t) {
      case "text": if (p?.at && val) line(doc, String(val), p.at, p.size, p.right); break;
      case "job": if (p?.at && val) line(doc, String(val).trim().split(/\s+/)[0], p.at, p.size); break; // (the job #; the picker adds the job's name after it)
      case "date": if (p?.at && val) line(doc, mdy(val), p.at, p.size); break;
      case "note": if (p?.lines && val) { const rest = wrap(doc, String(val), p.lines, p.size); if (rest) over.push({ l: fd.l, text: String(val) }); } break;
      case "tick": if (p && val) mark(doc, layout, p); break;
      case "yn": if (val === "y" && fd.y) mark(doc, layout, fd.y); if (val === "n" && fd.n) mark(doc, layout, fd.n); break;
      case "ynna": {
        const at = val === "y" ? fd.y : val === "n" ? fd.n : val === "na" ? fd.na : null; if (at?.at) { doc.font("Helvetica-Bold").fontSize(10).fillColor(INK).text("X", at.at[0], at.at[1], opt({ width: at.at[2], align: "center", lineBreak: false, baseline: "alphabetic" })); }
        const nm = v[fd.k + "_name"]; if (fd.other?.at && nm) line(doc, String(nm), fd.other.at, fd.other.size, fd.other.right);
        break;
      }
      case "one": { const o = fd.opts?.find((x) => x.k === val); if (o?.pdf) mark(doc, layout, o.pdf); break; }
      case "many": for (const o of fd.opts ?? []) if (Array.isArray(val) && val.includes(o.k) && o.pdf) mark(doc, layout, o.pdf); break;
      case "sig": if (p?.img) imgIn(doc, val, p.img); if (fd.nameAt?.at && fd.nameKey && v[fd.nameKey]) line(doc, String(v[fd.nameKey]), fd.nameAt.at, fd.nameAt.size ?? 9); break;
      case "draw": if (p?.img) imgIn(doc, val, p.img); break;
      case "names": (fd.cells ?? []).forEach((c, i) => { const n = Array.isArray(val) ? val[i] : ""; if (n) line(doc, String(n), c, 9); }); break;
      case "grid": for (const c of fd.cols ?? []) {
        const cv = (val && typeof val === "object" ? val[c.k] : null) || {};
        if (c.named && cv.name && fd.nameBase) line(doc, String(cv.name), [c.x + 3, fd.nameBase, c.w - 6], 8);
        for (const r of fd.rows ?? []) if (cv[r.k]) line(doc, String(cv[r.k]), [c.x + 3, r.base, c.w - 6], 9);
      } break;
    }
  }
  doc.fillColor("#000");
  return over;
}

/* The back of the Excavation Safety Inspection Checklist: soil types and the visual and manual tests (OSHA 1926 Subpart P, Appendix A), with
   the visual and manual tests the competent person wrote down. */
const SOIL: [string, string][] = [
  ["Type A Soil", "means cohesive soils with an unconfined compressive strength of 1.5 tsf or greater. Examples of cohesive soils are clay, silty clay, sandy clay, clay loam and, in some cases, silty clay loam and sandy clay loam. Cemented soils such as caliche hardpan are also considered Type A. However, no soil is Type A if: the soil is fissured, or the soil is subject to vibration from heavy traffic, pile driving, or similar effects, or the soil has been previously disturbed or the soil is part of a sloped, layered system where the layers dip into the excavation on a slope of four horizontal to one vertical or greater, or the material is subject to other factors that would require it to be classified as a less stable material."],
  ["Type B Soil", "means cohesive soil with an unconfined compressive strength greater than 0.5 tsf but less than 1.5 tsf; or granular cohesionless soils including: angular gravel (similar to crushed rock), silt, silt loam, sandy loam and, in some cases, silty clay loam and sandy clay loam; previously disturbed soils except those which would otherwise be classed as Type C soil; soil that meets the unconfined compressive strength or cementation requirements for Type A, but is fissured or subject to vibration; or dry rock that is not stable; or material that is part of a sloped, layered system where the layers dip into the excavation on a slope less steep than four horizontal to one vertical, but only if the material would otherwise be classified as type B."],
  ["Type C Soil", "cohesive soil with an unconfined compressive strength of 0.5 tsf or less; or granular soils including gravel, sand, and loamy sand; or submerged soil or soil from which water is freely seeping; or submerged rock that isn't stable, or material in a sloped, layered system where the layers dip into the excavation or a slope of four horizontal to one vertical or steeper."],
  ["Unconfined Compressive Strength", "means the load per unit area at which a soil will fail in compression. It can be determined by laboratory testing, or estimated in the field using a pocket penetrometer, by thumb penetration tests, and other methods."],
  ["Cohesive Soil", "means clay (fine grained soil), or soil with a high clay content, which has cohesive strength. Cohesive soil does not crumble, can be excavated with vertical sideslopes, and is plastic when moist. Cohesive soil is hard to break up when dry, and exhibits significant cohesion when submerged. Cohesive soils include clayey silt, sandy clay, silty clay, clay and organic clay."],
  ["Granular Soil", "means gravel, sand, or silt, (coarse grained soil) with little or no clay content. Granular soil has no cohesive strength. Some moist granular soil exhibit apparent cohesion. Granular soil cannot be molded when moist and crumbles easily when dry."],
];
const VISUAL = [
  "Observe samples of soil that are excavated and soil in the sides of the excavation. Estimate the range of particle sizes and the relative amounts of the particle sizes. Soil that is primarily composed of fine-grained material is cohesive material. Soil composed primarily of coarse-grained sand or gravel is granular material.",
  "Observe soil as it is excavated. Soil that remains in clumps when excavated is cohesive. Soil that breaks up easily and does not stay in clumps is granular.",
  "Observe the side of the opened excavation and the surface area adjacent to the excavation. Crack-like openings such as tension cracks could indicate fissured material. If chunks of soil spall off a vertical side, the soil could be fissured. Small spalls are evidence of moving ground and are indications of potentially hazardous situations.",
  "Observe the area adjacent to the excavation and the excavation itself for evidence of existing utility and other underground structures and to identify previously disturbed soil.",
  "Observe the opened side of the excavation to identify if layers slope toward the excavation. Estimate the degree of slope of the layers.",
  "Observe the area adjacent to the excavation and the side of the opened excavation for evidence of surface water, water seeping from the sides of the excavation, or the level of the water table.",
  "Observe the area adjacent to the excavation and the area within the excavation for sources of vibration that may affect the stability of the excavation face.",
];
const MANUAL: [string, string][] = [
  ["Plasticity:", "Mold a moist or wet sample of soil into a ball and attempt to roll it into threads as thin as 1/8-inch in diameter. Cohesive material can be successfully rolled into threads without crumbling. For example, if at least a two inch length of 1/8-inch thread can be held on one end without tearing, the soil is cohesive."],
  ["Dry Strength:", "If the soil is dry and crumbles on its own or with moderate pressure into individual grains or fine powder, it is granular (any combination of gravel, sand or silt). If the soil is dry and falls into clumps which break up into smaller clumps, but the smaller clumps can only be broken up with difficulty, it may be clay in any combination with gravel, sand or silt. If the dry soil breaks into clumps which do not break up into small clumps and which can only be broken with difficulty, and there is no visual indication the soil is fissured, the soil may be considered unfissured."],
  ["Thumb Penetration:", "The thumb penetration test can be used to estimate the unconfined compressive strength of cohesive soils. (This test is based on the thumb penetration test described in American Society for Testing and Materials (ASTM) Standard designation D2488 - \"Standard Recommended Practice for Description of Soils (Visual - Manual Procedure).\") Type A soils with an unconfined compressive strength of 1.5 tsf can be readily indented by the thumb; however, they can be penetrated by the thumb only with very great effort. Type C soils with an unconfined compressive strength of 0-.5 tsf can be easily penetrated several inches by the thumb, and can be molded by light finger pressure. This test should be conducted on an undisturbed soil sample, such as a large clump of spoil, as soon as practicable after excavation to keep to a minimum the effects of exposure to drying influences (rain, flooding), the classification of the soil must be changed accordingly."],
  ["Other Strength Tests:", "Estimates of unconfined compressive strength of soils can also be obtained by use of a pocket penetrometer or by using a hand-operated shearvane."],
  ["Drying Test:", "The basic purpose of the drying test is to differentiate between cohesive material with fissures, unfissured cohesive material, and granular material. The procedure for the drying test involves drying a sample of soil that is approximately one inch thick and six inches in diameter until it is thoroughly dry:"],
];
const DRYING = [
  "If the sample develops cracks as it dries, significant fissures are indicated.",
  "Samples that dry without cracking are to be broken by hand. If considerable force is necessary to break a sample, the soil has significant cohesive material content. The soil can be classified as an unfissured cohesive material and the unconfined compressive strength should be determined.",
  "If a sample breaks easily by hand, it is either a fissured cohesive material or a granular material. To distinguish between the two, pulverize the dried clumps of the sample by hand or by stepping on them. If the clumps do not pulverize easily, the material is cohesive with fissures. If they pulverize easily into very small fragments, the material is granular.",
];
function soilPage(doc: Doc, v: V) {
  const X = 40, W = 532, G = "#3a3a3a", S = 7.6;
  doc.y = 36;
  const para = (b: string, t: string) => { doc.font("Helvetica-Bold").fontSize(S).fillColor(G).text(b + " ", X, doc.y, { width: W, continued: true }).font("Helvetica").text(t, { width: W, align: "justify" }); doc.y += 5; };
  for (const [b, t] of SOIL) para(b, t);
  doc.y += 2; doc.font("Helvetica-Bold").fontSize(S + 0.5).fillColor(G).text("ACCEPTABLE VISUAL AND MANUAL TESTS", X, doc.y); doc.y += 5;
  para("VISUAL:", "Visual analysis is conducted to determine qualitative information regarding the excavation site in general, the soil adjacent to the excavation, the soil forming the sides of the open excavation and the soil taken as samples from excavated material.");
  doc.y -= 4;
  const num = (n: string, t: string, ind = 0) => { const y = doc.y; doc.font("Helvetica").fontSize(S).fillColor(G).text(n, X + 4 + ind, y, { width: 14 }); doc.text(t, X + 22 + ind, y, { width: W - 22 - ind, align: "justify" }); doc.y += 0.5; };
  VISUAL.forEach((t, i) => num(`${i + 1}.`, t)); doc.y += 5;
  para("MANUAL TESTS:", "Manual analysis of soil samples is conducted to determine quantitative as well as qualitative properties of soil and to provide more information in order to classify soil properly.");
  doc.y -= 4;
  MANUAL.forEach(([b, t], i) => num(`${i + 1}.`, `${b} ${t}`));
  DRYING.forEach((t, i) => num(`${"abc"[i]}.`, t, 22));
  // what the competent person wrote down
  let y = Math.max(doc.y + 8, 660);
  doc.moveTo(X, y).lineTo(X + W, y).lineWidth(0.6).strokeColor("#000").stroke(); y += 6;
  const room = (774 - y) / 2 - 4; // two boxes between the line and the foot of the page
  for (const [l, k] of [["Visual test performed:", "visual_note"], ["Manual test performed:", "manual_note"]]) {
    doc.font("Helvetica-Bold").fontSize(9).fillColor("#000").text(l, X, y, { lineBreak: false });
    const t = String(v[k] ?? "").trim();
    ink(doc, 9).text(t || " ", X + 112, y - 0.5, { width: W - 112, height: room, ellipsis: true });
    y += room + 4;
  }
}

export function safetyFormPdf(f: SafetyForm, r: { id: number; status: string; data: V; job?: string | null; created_by?: string | null }, files: { name: string; size: number; path: string }[], by: string): Doc {
  const blank = r.status === "blank"; // (a blank one to print and fill in by hand: the owner, 2026-11-19)
  const doc = new PDFDocument({ size: "LETTER", margin: 0, autoFirstPage: false, bufferPages: true, info: { Title: blank ? f.title : `${f.title} #${r.id}`, Author: "Bobcat Contracting LLC" } });
  const v = r.data || {}, over: { l: string; text: string }[] = [];
  for (const k of f.layouts) { doc.addPage({ size: "LETTER", margin: 0 }); drawLayout(doc, k); over.push(...fill(doc, f, v, k)); }
  if (f.back === "soil") { doc.addPage({ size: "LETTER", margin: 0 }); soilPage(doc, v); }
  if (over.length) {
    doc.addPage({ size: "LETTER", margin: 36 }); doc.font("Helvetica-Bold").fontSize(13).fillColor("#000").text(`${f.title}: continued`, 36, 40);
    for (const o of over) { doc.moveDown(0.6).font("Helvetica-Bold").fontSize(10).fillColor("#000").text(o.l); ink(doc, 10).text(o.text, { width: 540 }); }
  }
  const photos = files.filter((x) => PHOTO.test(x.name) && fs.existsSync(x.path) && x.size < 30e6).slice(0, 40);
  photos.forEach((x, i) => {
    doc.addPage({ size: "LETTER", margin: 36 });
    doc.font("Helvetica-Bold").fontSize(10).fillColor("#000").text(`Photo ${i + 1} of ${photos.length}: ${x.name}`, 36, 36, { width: 540 });
    try { doc.image(x.path, 36, doc.y + 8, { fit: [540, 680], align: "center" }); } catch { doc.fillColor(MUTE).fontSize(9).text("This photo couldn't be placed in the PDF; it's on the dashboard.", 36, doc.y + 12, { width: 540 }); }
  });
  const range = doc.bufferedPageRange(), state = r.status === "void" ? "VOIDED" : r.status === "draft" ? "DRAFT, not submitted" : "submitted";
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i); doc.page.margins.bottom = 0; // (the foot line sits below the margin; without this pdfkit starts a new page)
    if (blank) { doc.fillOpacity(1).font("Helvetica").fontSize(6.5).fillColor(MUTE).text(`Bobcat Contracting LLC · ${f.title} · page ${i + 1} of ${range.count}`, 30, 781, { width: 552, lineBreak: false }); continue; }
    if (r.status !== "submitted") doc.save().rotate(-35, { origin: [306, 396] }).font("Helvetica-Bold").fontSize(90).fillColor(r.status === "void" ? "#c0392b" : "#999").fillOpacity(0.13).text(r.status === "void" ? "VOID" : "DRAFT", 0, 350, { width: 612, align: "center", lineBreak: false }).restore();
    doc.fillOpacity(1).font("Helvetica").fontSize(6.5).fillColor(MUTE).text([`Bobcat Contracting LLC · ${f.title} #${r.id}`, v.job ? `Job ${v.job}` : "", state, r.created_by ? `by ${r.created_by}` : "", `printed ${mdy(centralToday())} by ${by}`, `page ${i + 1} of ${range.count}`].filter(Boolean).join(" · "), 30, 781, { width: 552, align: "center", lineBreak: false });
  }
  return doc;
}
