import PDFDocument from "pdfkit";
import path from "path";
import fs from "fs";

/*
  One incident report as a PDF: the First Call for Incident / Accident Reporting form (the current layout, with the first form's answers
  where a report has them), the safety department's follow-up, a list of every document attached, and the photos (JPG and PNG) one to a
  page. Videos and other files are listed by name; they stay on the dashboard.
*/
type R = Record<string, any>;
export interface PdfFile { name: string; category: string | null; size: number; at: string; path: string }

const INK = "#17140e", MUTE = "#6b665a", GOLD = "#b6934a", RULE = "#d9d4c5";
const PAGE = { w: 612, h: 792, m: 46 };
const LOGO = [path.join(__dirname, "../web/logo.png"), path.join(__dirname, "../../web/logo.png"), path.join(process.cwd(), "web/logo.png")].find((p) => fs.existsSync(p));
const md = (iso?: string | null) => { if (!iso) return ""; const [y, m, d] = iso.slice(0, 10).split("-"); return `${+m}/${+d}/${y}`; };
const time = (t?: string | null) => { if (!t) return ""; const [h, m] = t.split(":").map(Number); return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`; };
const box = (on: boolean) => (on ? "[X]" : "[  ]");
const tri = (v: string | null, na = true) => `${box(v === "yes")} Yes   ${box(v === "no")} No${na ? `   ${box(v === "na")} N/A` : ""}`;
const size = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const CLASS_LABEL: [string, string][] = [
  ["NMT", "NMT - Near Miss / No Medical Treatment"], ["MVA", "MVA - Motor Vehicle Accident"], ["FA Only by Physician", "FA - First Aid Only by Physician"],
  ["Beyond FA Only", "Beyond FA - Medical Treatment"], ["PD", "PD - Property Damage"], ["ED", "ED - Environmental Damage / Release"],
  ["3rd Party", "3rd Party Involved"], ["Spill", "Spill"], ["Personal-Non-Job Related", "Personal-Non-Job Related"],
];
const PHOTO = /\.(jpe?g|png)$/i;

export function incidentPdf(r: R, files: PdfFile[], by: string): InstanceType<typeof PDFDocument> {
  const who = r.emp_name || "";
  const doc = new PDFDocument({ size: "LETTER", margin: PAGE.m, bufferPages: true, info: { Title: `Incident report ${md(r.incident_date)} ${who}`.trim(), Author: "Bobcat Contracting LLC" } });
  const width = PAGE.w - PAGE.m * 2, bottom = PAGE.h - PAGE.m - 14;
  const ensure = (need: number) => { if (doc.y + need > bottom) doc.addPage(); };
  // a section title with a rule under it
  const h = (t: string) => {
    ensure(40); doc.moveDown(0.6);
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(10).text(t.toUpperCase(), PAGE.m, doc.y, { width, characterSpacing: 0.6 });
    const y = doc.y + 2; doc.moveTo(PAGE.m, y).lineTo(PAGE.m + width, y).lineWidth(0.8).strokeColor(GOLD).stroke(); doc.y = y + 5;
  };
  // "Label: value" (value may run to several lines)
  const line = (label: string, value: unknown) => {
    const v = value == null ? "" : String(value);
    ensure(16);
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(9).text(label + ": ", PAGE.m, doc.y, { width, continued: true }).font("Helvetica").fillColor(v ? INK : MUTE).text(v || " ", { width });
    doc.moveDown(0.15);
  };
  const para = (label: string, value: unknown) => {
    ensure(30); doc.fillColor(INK).font("Helvetica-Bold").fontSize(9).text(label + ":", PAGE.m, doc.y, { width });
    doc.font("Helvetica").fontSize(9).fillColor(value ? INK : MUTE).text(value ? String(value) : " ", PAGE.m + 8, doc.y + 1, { width: width - 8, lineGap: 1 }); doc.moveDown(0.3);
  };

  // heading
  if (LOGO) doc.image(LOGO, PAGE.m, PAGE.m - 6, { height: 34 });
  doc.fillColor(MUTE).font("Helvetica").fontSize(8).text(`Report #${r.id} · ${r.status === "open" ? "Open" : r.status === "closed" ? "Closed" : "Voided"}`, PAGE.m, PAGE.m, { width, align: "right" });
  doc.y = PAGE.m + 40;
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(14).text("FIRST CALL FOR INCIDENT / ACCIDENT REPORTING", PAGE.m, doc.y, { width, align: "center" });
  doc.moveDown(0.2).fillColor(MUTE).font("Helvetica").fontSize(9).text(`${md(r.incident_date)}${who ? " · " + who : ""}`, { width, align: "center" });

  h("Job information");
  line("Date Reported", md(r.date_reported)); line("Job Number", r.job_no); line("Job Name", r.job_name); line("Customer", r.customer);
  line("Location of Incident (Address & GPS)", r.location);
  if (r.county_state) line("County/State", r.county_state);
  if (r.highway) line("Highway (MVA Info ONLY)", r.highway);
  if (r.asset_ref) line("Fleet #", r.asset_ref);
  line("Person Completing Report", r.completed_by);
  line("Time / Date Reported to Safety Dept", r.reported_to_safety ? `${time(r.reported_to_safety.slice(11))}  ${md(r.reported_to_safety)}` : "");

  h("Incident classification");
  const classes: string[] = Array.isArray(r.classes) ? r.classes : [];
  const shown = CLASS_LABEL.filter(([c]) => c !== "Spill" || classes.includes("Spill"));
  doc.font("Helvetica").fontSize(9).fillColor(INK);
  for (let i = 0; i < shown.length; i += 2) {
    ensure(14); const y = doc.y;
    doc.text(`${box(classes.includes(shown[i][0]))}  ${shown[i][1]}`, PAGE.m, y, { width: width / 2 - 6 });
    if (shown[i + 1]) doc.text(`${box(classes.includes(shown[i + 1][0]))}  ${shown[i + 1][1]}`, PAGE.m + width / 2, y, { width: width / 2 });
    doc.y = y + 13;
  }
  doc.fillColor(MUTE).font("Helvetica-Oblique").fontSize(8).text("(Note: recordable classification determined by Director EH&S)", PAGE.m, doc.y + 2, { width });

  h("Medical attention");
  line("Medical Attention Needed - Employee?", `${tri(r.medical_needed, false)}      Ambulance: ${tri(r.ambulance_emp, false)}`);
  line("Medical Attention Needed - 3rd Party Vehicle?", `${tri(r.med_3p_vehicle, false)}      Ambulance: ${tri(r.ambulance_3p_vehicle, false)}`);
  line("Medical Attention Needed - 3rd Party Contractor?", `${tri(r.med_3p_contractor, false)}      Ambulance: ${tri(r.ambulance_3p_contractor, false)}`);
  line("If Yes, Where Will the Injured Be Taken", r.medical_where);

  h("Employee information");
  line("Name and Employee Number", `${who}${r.emp_no ? " / " + r.emp_no : ""}`); line("ISN Number", r.isn_no); line("Position of Employee", r.emp_position);
  line("Experience - With Bobcat", r.exp_bobcat); line("Experience - Industry", r.exp_industry);

  h("Incident details");
  line("Date of Incident", `${md(r.incident_date)}${r.incident_time ? "      Time of Incident: " + time(r.incident_time) : ""}`);
  line("Location of Incident (GPS Coordinates)", r.gps);
  line("Was Another Employee Involved", tri(r.other_involved)); line("If Yes, Name and Employee Number", r.other_name);
  if (r.other_personnel) line("Other Personnel Involved", r.other_personnel);
  para("Brief Description of Accident / Incident", r.description);
  line("811 Number", r.ticket_811); line("Dig-up #", r.dig_up_no);

  h("Vehicle & equipment");
  line("Vehicle ID", r.vehicle_id); line("Trailer Involved ID", r.trailer_id); line("Equipment ID", r.equipment_id); line("Was Company Vehicle Towed", tri(r.vehicle_towed));
  para("Describe Injury / Damage to Company Asset", r.damage_desc); line("What Part of Location / Yard Did Incident Occur", r.yard_location);

  h("Supervision & notifications");
  line("Superintendent Notified (Name)", r.super_notified); line("Foreman / Manager Reporting Incident", r.foreman_reporting);
  line("Was Foreman / Manager Present During Operation", tri(r.foreman_present)); line("Name of Supervisor on Duty", r.supervisor_on_duty);
  line("Has Customer Rep Been Notified", tri(r.customer_notified)); line("Customer Rep Name / Position", r.customer_rep);
  line("Has Sample for UA Been Collected", tri(r.ua_collected)); line("If No, Why Not (UA)", r.ua_why_not);

  h("Product release information");
  line("Was There a Product Release", tri(r.product_release, false));
  line("Diameter of Pipe", r.pipe_diameter); line("Depth of Pipe", r.pipe_depth); line("Was it Located and Marked", tri(r.located_marked, false));
  line("How Long was the Release", r.release_duration); line("Dig Method", `${box(r.dig_method === "soft")} Soft Dig   ${box(r.dig_method === "mechanical")} Mechanical`);

  for (const [p, t, w] of [["tp_", "3rd party vehicle information", "Vehicle"], ["tc_", "3rd party contractor information", "Contractor"]]) {
    h(t);
    line("Vehicle VIN / License Plate", r[p + "vehicle_plate"]); line("Trailer VIN / License Plate", r[p + "trailer_plate"]);
    line(`Does 3rd Party ${w} Have a Dash Cam`, tri(r[p + "dashcam"])); line(`Was 3rd Party ${w === "Vehicle" ? "" : "Contractor "}Vehicle Towed`, tri(r[p + "towed"]));
    line(`Does 3rd Party ${w} Have Insurance`, tri(r[p + "insurance"])); para("Witnesses (Name, Phone, Additional Info)", r[p + "witnesses"]);
  }
  if (r.follow_up) { h("Safety department follow-up"); para("Notes", r.follow_up); }

  // the documents
  h(`Documents attached (${files.length})`);
  if (!files.length) doc.fillColor(MUTE).font("Helvetica").fontSize(9).text("None.", PAGE.m, doc.y, { width });
  for (const f of files) {
    ensure(24); const y = doc.y;
    doc.fillColor(MUTE).font("Helvetica").fontSize(8).text(`${f.category || ""} · ${size(f.size)}${PHOTO.test(f.name) ? " · photo below" : ""}`, PAGE.m + width - 165, y, { width: 165, align: "right" });
    const right = doc.y;
    doc.fillColor(INK).font("Helvetica").fontSize(9).text(f.name, PAGE.m, y, { width: width - 175 });
    doc.y = Math.max(doc.y, right) + 2;
  }

  // the photos, one to a page
  const photos = files.filter((f) => PHOTO.test(f.name) && fs.existsSync(f.path) && f.size < 30e6).slice(0, 60);
  photos.forEach((f, i) => {
    doc.addPage();
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(10).text(`Photo ${i + 1} of ${photos.length}: ${f.name}`, PAGE.m, PAGE.m, { width });
    doc.fillColor(MUTE).font("Helvetica").fontSize(8).text(`${f.category || "Photos"} · added ${md(f.at)}`, PAGE.m, doc.y, { width });
    try { doc.image(f.path, PAGE.m, doc.y + 8, { fit: [width, PAGE.h - PAGE.m * 2 - 50], align: "center" }); }
    catch { doc.fillColor(MUTE).fontSize(9).text("This photo couldn't be placed in the PDF; it's on the dashboard.", PAGE.m, doc.y + 12, { width }); }
  });

  // page numbers
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    doc.page.margins.bottom = 0; // the footer sits below the margin; without this pdfkit would start a new page for it
    doc.fillColor(MUTE).font("Helvetica").fontSize(7.5).text(`Bobcat Contracting LLC · Incident report #${r.id} · printed ${md(new Date().toISOString())} by ${by} · page ${i + 1} of ${range.count}`, PAGE.m, PAGE.h - PAGE.m + 6, { width, align: "center", lineBreak: false });
  }
  return doc;
}
