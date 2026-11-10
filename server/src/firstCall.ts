import * as XLSX from "xlsx";
// pdf-parse's index runs a self-test when loaded directly; its library file doesn't
const pdfParse: (b: Buffer) => Promise<{ text: string }> = require("pdf-parse/lib/pdf-parse.js");

/*
  Reads a filled-in "First Call for Incident/Accident Reporting" form (Word .docx or a PDF of it) into the Incident Reports fields.
  Both versions are read: the first one (County/State, Highway, "( x )" boxes) and the current one (sections, "[X]" boxes, ambulance,
  3rd-party vehicle and contractor). The form is label: value, so each value is the text between its label and the next one found.
  A scanned PDF has no text to read: nothing is filled in, and the report keeps what the folder name says.
*/
type L = [string, RegExp];
const MAIN: L[] = [
  ["date_reported", /Date Reported\s*:/i],
  ["job_no", /Job\s*(?:#|Number)\s*:/i],
  ["job_name", /Job Name\s*:/i],
  ["customer", /Customer\s*:/i],
  ["location", /Location of Incident\s*\(Address\s*&\s*GPS\)\s*:/i],
  ["county_state", /County\s*\/\s*State\s*:/i],
  ["highway", /Highway\s*\(MVA Info ONLY\)\s*:/i],
  ["completed_by", /Person Completing Report\s*:/i],
  ["reported_to_safety", /Time\s*\/\s*Date Reported to (?:Bobcat )?Safety Dept\s*:/i],
  ["_classification", /INCIDENT CLASSIFICATION/],
  ["medical_needed", /Is immediate medical attention needed\?/i],
  ["med_emp", /Medical Attention Needed\s*[—–-]+\s*Employee\?/i],
  ["med_3p_vehicle", /Medical Attention Needed\s*[—–-]+\s*3rd Party Vehicle\?/i],
  ["med_3p_contractor", /Medical Attention Needed\s*[—–-]+\s*3rd Party Contractor\?/i],
  ["medical_where", /If yes,? where will the injured be taken\s*[?:]/i],
  ["_obtain", /The following information must be obtained[^.]*\./i],
  ["classes", /Indicate[^:]*:/i],
  ["_note", /\(Note: recordable classification[^)]*\)/i],
  ["_employee", /EMPLOYEE INFORMATION/],
  ["emp_name", /Name of Employee\s*:/i],
  ["emp_namenum", /Name and Employee Number\s*:/i],
  ["isn_no", /ISN Number\s*:/i],
  ["emp_position", /Position of Employee\s*:/i],
  ["_exp", /Employee Experience/i],
  ["exp_bobcat", /(?:Experience\s*[—–-]+\s*)?With Bobcat\s*:/i],
  ["exp_industry", /(?:Experience\s*[—–-]+\s*)?Industry\s*:/i],
  ["_details", /INCIDENT DETAILS/],
  ["incident_date", /Date of Incident\s*:/i],
  ["incident_time", /Time of Incident\s*:/i],
  ["gps", /Location of Incident\s*\(GPS Coordinates\)\s*:/i],
  ["other_personnel", /Was other Personnel Involved\s*:?/i],
  ["other_involved", /Was Another Employee Involved\s*:/i],
  ["other_name", /If Yes, Name and Employee Number\s*:/i],
  ["description", /Brief Description of Accident\s*\/\s*Incident\s*:/i],
  ["ticket_811", /811 Number\s*:/i],
  ["dig_up_no", /Dig-?up\s*#\s*:/i],
  ["_vehicle", /VEHICLE & EQUIPMENT/],
  ["vehicle_id", /Vehicle ID\s*:/i],
  ["trailer_id", /Trailer Involved ID\s*:/i],
  ["equipment_id", /Equipment ID\s*:/i],
  ["vehicle_towed", /Was Company Vehicle Towed\s*:/i],
  ["damage_desc", /Describe (?:the )?Injury\s*\/\s*Damage(?: to Company Asset)?\s*:/i],
  ["yard_location", /What part of location\s*\/\s*yard[^:]*:/i],
  ["_supervision", /SUPERVISION & NOTIFICATIONS/],
  ["super_notified", /Superintendent Notified\s*\(Name\)\s*:/i],
  ["foreman_reporting", /Foreman\s*\/\s*Manager Reporting Incident\s*:/i],
  ["foreman_present", /Was (?:the )?Foreman\s*\/\s*Manager Present[^?:]*[?:]/i],
  ["supervisor_on_duty", /Name of Supervisor on Duty\s*:/i],
  ["customer_notified", /Has Customer Rep been notified\s*[?:]/i],
  ["customer_rep", /(?:If yes,? their Name\s*\/\s*Position|Customer Rep Name\s*\/\s*Position)\s*:/i],
  ["ua_collected", /Has Sample for UA been collected\s*[?:]/i],
  ["ua_why_not", /If No, Why Not\s*\(UA\)\s*:/i],
  ["_product", /PRODUCT RELEASE INFORMATION/],
  ["pipe_diameter", /Diameter of Pipe\s*:/i],
  ["pipe_depth", /Depth of Pipe\s*:/i],
  ["located_marked", /Was it Located and Marked\s*:/i],
  ["release_duration", /How Long was the Release\s*:/i],
  ["dig_method", /Dig Method\s*:/i],
  ["_tpv", /3RD PARTY VEHICLE INFORMATION/],
  ["_tpc", /3RD PARTY CONTRACTOR INFORMATION/],
];
// the 3rd-party vehicle and contractor sections ask the same questions, so each is read on its own
const THIRD = (p: string): L[] => [
  [p + "vehicle_plate", /Vehicle VIN\s*\/\s*License Plate\s*:/i],
  [p + "trailer_plate", /Trailer VIN\s*\/\s*License Plate\s*:/i],
  [p + "dashcam", /Does 3rd Party (?:Vehicle|Contractor) Have a Dash Cam\s*:/i],
  [p + "towed", /Was 3rd Party (?:Contractor )?Vehicle Towed\s*:/i],
  [p + "insurance", /Does 3rd Party (?:Vehicle|Contractor) Have Insurance\s*:/i],
  [p + "witnesses", /Witnesses\s*\(Name, Phone, Additional Info\)\s*:/i],
];
const TICK = "[xX✓✔■☒✗✘√]";
const CLASS_TEXT: [string, RegExp][] = [
  ["NMT", /NMT/], ["MVA", /MVA/], ["FA Only by Physician", /FA\b(?: Only by Physician| — First Aid)/], ["Beyond FA Only", /Beyond FA/i], ["PD", /PD\b/], ["ED", /ED\b/],
  ["3rd Party", /3rd Party/i], ["Spill", /Spill/i], ["Personal-Non-Job Related", /Personal/i],
];

/** the text of a .docx (paragraphs on their own lines; Word's tick-box symbols as "x") */
function docxText(buf: Buffer): string {
  const cfb = XLSX.CFB.read(buf, { type: "buffer" }), i = cfb.FullPaths.findIndex((p: string) => /\/word\/document\.xml$/i.test(p));
  const f = i >= 0 ? cfb.FileIndex[i] : null; if (!f || !f.content) return "";
  const xml = Buffer.from(f.content as Uint8Array).toString("utf8");
  return xml.replace(/<w:sym [^>]*w:char="(F0FE|F078|2612|F0FD)"[^>]*\/>/g, "x").replace(/<w:tab\/>/g, " ").replace(/<\/w:p>/g, "\n").replace(/<w:br\/>/g, "\n")
    .replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/’/g, "'");
}

const two = (n: number) => String(n).padStart(2, "0");
/** "1/7/2026.", "01/07/26" or "10-21-26" → 2026-01-07 */
function isoDate(s: string): string { const m = s.match(/(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})/); if (!m) return ""; const y = m[3].length === 2 ? "20" + m[3] : m[3]; return `${y}-${two(+m[1])}-${two(+m[2])}`; }
/** "3:30pm", "15:30", "3:30 p.m.", "0735" → 15:30 */
function hhmm(s: string): string {
  const m = s.match(/(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?/i) || s.match(/\b(\d{1,2}):(\d{2})\b/) || s.match(/\b([01]\d|2[0-3])([0-5]\d)\b/); if (!m) return "";
  let h = +m[1]; const mi = +(m[2] ?? 0); if (m[3]) { h %= 12; if (/p/i.test(m[3])) h += 12; }
  return h > 23 || mi > 59 ? "" : `${two(h)}:${two(mi)}`;
}
/** the ticked answer: "( x ) Yes", "[X] No", "[X] N/A" (or a bare yes / no) */
const ticked = (v: string) => {
  const box = (w: string) => new RegExp(`[(\\[]\\s*${TICK}\\s*[)\\]]\\s*${w}`, "i").test(v);
  return box("Yes") ? "yes" : box("No\\b") ? "no" : box("N\\/?A") ? "na" : /^\s*yes\b/i.test(v) ? "yes" : /^\s*no\b/i.test(v) ? "no" : "";
};
const clean = (v: string) => v.replace(/\s+/g, " ").replace(/^[\s.:]+|\s+$/g, "").replace(/\.$/, "").trim();
const TRI = new Set(["medical_needed", "other_involved", "vehicle_towed", "foreman_present", "customer_notified", "ua_collected", "located_marked", "tp_dashcam", "tp_towed", "tp_insurance", "tc_dashcam", "tc_towed", "tc_insurance"]);

/** each label's value: the text from the end of the label to the start of the next label found */
function between(text: string, labels: L[]): Record<string, string> {
  const hits = labels.map(([k, re]) => { const m = re.exec(text); return m ? { k, at: m.index, end: m.index + m[0].length } : null; }).filter(Boolean) as { k: string; at: number; end: number }[];
  hits.sort((a, b) => a.at - b.at);
  const raw: Record<string, string> = {};
  hits.forEach((h, i) => { raw[h.k] = text.slice(h.end, i + 1 < hits.length ? hits[i + 1].at : text.length); });
  return raw;
}

export async function readFirstCall(buf: Buffer, name: string): Promise<{ fields: Record<string, unknown>; found: number; text: boolean }> {
  let text = "";
  try { text = /\.docx$/i.test(name) ? docxText(buf) : /\.pdf$/i.test(name) ? (await pdfParse(buf)).text || "" : ""; } catch { text = ""; }
  if (!/FIRST CALL/i.test(text) && !/Date Reported/i.test(text)) return { fields: {}, found: 0, text: !!text.trim() };
  const raw = between(text, MAIN);
  const tpv = /3RD PARTY VEHICLE INFORMATION/.exec(text), tpc = /3RD PARTY CONTRACTOR INFORMATION/.exec(text);
  if (tpv) Object.assign(raw, between(text.slice(tpv.index, tpc && tpc.index > tpv.index ? tpc.index : text.length), THIRD("tp_")));
  if (tpc) Object.assign(raw, between(text.slice(tpc.index), THIRD("tc_")));
  const f: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith("_") || ["classes", "date_reported", "incident_date", "incident_time", "reported_to_safety", "med_emp", "med_3p_vehicle", "med_3p_contractor", "emp_namenum", "dig_method", "description"].includes(k)) continue;
    if (TRI.has(k)) { const t = ticked(v); if (t) f[k] = t; continue; }
    const c = clean(v); if (c) f[k] = c;
  }
  // "Medical Attention Needed — Employee? [ ] Yes [X] No Ambulance: [ ] Yes [ ] No"
  for (const [k, need, amb] of [["med_emp", "medical_needed", "ambulance_emp"], ["med_3p_vehicle", "med_3p_vehicle", "ambulance_3p_vehicle"], ["med_3p_contractor", "med_3p_contractor", "ambulance_3p_contractor"]]) {
    if (raw[k] == null) continue; const [a, b] = raw[k].split(/Ambulance\s*:/i);
    const t1 = ticked(a), t2 = b ? ticked(b) : ""; if (t1) f[need] = t1; if (t2) f[amb] = t2;
  }
  // "Josue De Lira 3646", "Gerardo Cruz - 4509", "Francisco Jiminez Ferreira4361": the employee # typed after the name
  if (typeof f.emp_name === "string" && !raw.emp_namenum) { const m = f.emp_name.match(/^(.*?\D)\s*[-\/#]?\s*(\d{3,5})$/); if (m && m[1].trim()) { f.emp_name = m[1].replace(/[\s\-\/#]+$/, "").trim(); if (!f.emp_no) f.emp_no = m[2]; } }
  // "Caleb Barfield / 4250", "Josue De Lira 3646", "Manuel Astorga - 4498", or just "4498"
  if (raw.emp_namenum) {
    const v = clean(raw.emp_namenum), m = v.match(/^(.*?)\s*[-\/#,]?\s*(\d{3,5})$/);
    if (m) { if (m[1].trim()) f.emp_name = m[1].replace(/[\s\-\/#,]+$/, "").trim(); f.emp_no = m[2]; }
    else { const [n, no] = v.split(/\s*[\/#]\s*/); if (n) f.emp_name = n; if (/^\s*\d+/.test(no || "")) f.emp_no = (no.match(/\d+/) || [""])[0]; }
  }
  if (raw.dig_method) f.dig_method = new RegExp(`[(\\[]\\s*${TICK}\\s*[)\\]]\\s*Soft`, "i").test(raw.dig_method) ? "soft" : new RegExp(`[(\\[]\\s*${TICK}\\s*[)\\]]\\s*Mech`, "i").test(raw.dig_method) ? "mechanical" : "";
  if (["pipe_diameter", "pipe_depth", "release_duration"].some((k) => f[k] && !/^(n\/?a|none|no|0)$/i.test(String(f[k])))) f.product_release = "yes";
  if (raw.description) f.description = raw.description.replace(/[ \t]+/g, " ").replace(/([^\n]) ?\n(?! ?\n)/g, "$1 ").replace(/\n\s*\n\s*/g, "\n\n").replace(/ {2,}/g, " ").trim(); // a PDF's wrapped lines run on
  if (raw.date_reported) f.date_reported = isoDate(raw.date_reported);
  if (raw.incident_date) f.incident_date = isoDate(raw.incident_date);
  if (raw.incident_time) f.incident_time = hhmm(raw.incident_time);
  if (raw.reported_to_safety) { const d = isoDate(raw.reported_to_safety), t = hhmm(raw.reported_to_safety.replace(/\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}/, "")); if (d) f.reported_to_safety = `${d}T${t || "00:00"}`; }
  const box = (raw.classes ?? "") + " " + (raw._note ?? "");
  f.classes = CLASS_TEXT.filter(([, re]) => new RegExp(`[(\\[]\\s*${TICK}\\s*[)\\]]\\s*` + re.source, re.flags).test(box)).map(([c]) => c);
  for (const k of Object.keys(f)) if (f[k] === "") delete f[k];
  return { fields: f, found: Object.keys(f).length, text: true };
}
