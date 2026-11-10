/*
  The Daily Safety Inspection Form (Bobcat Contracting, Rev 09-2026): 37 items in 11 sections, each Satisfactory, Unsatisfactory or N/A
  with a comment. 18 are life-critical (LC). Scoring, as printed on the form:
  - an LC item counts 3, any other 1 (73 points when all are observed); N/A items are left out of both sides
  - score = weighted Satisfactory points / weighted applicable points x 100 (no deviations = 100); goal 95
  - one Unsatisfactory on any LC item makes the life-critical status FAIL, whatever the score
*/
export const AUDIT_REV = "09-2026";
export const AUDIT_GOAL = 95;
type Item = { key: string; label: string; lc?: boolean };
export const AUDIT_SECTIONS: { title: string; items: Item[] }[] = [
  { title: "Personal protective equipment", items: [
    { key: "hard_hats", label: "Hard Hats Worn" }, { key: "eye_face", label: "Face/Eye Protection - As Required" }, { key: "footwear", label: "Proper Footwear" },
    { key: "gloves", label: "Gloves" }, { key: "vest", label: "Safety Vest" }, { key: "clothing", label: "Protective Clothing" }] },
  { title: "Excavation and shoring", items: [
    { key: "shoring", label: "Shoring or Sloping", lc: true }, { key: "spoil_distance", label: "Spoil & Equipment Distance", lc: true },
    { key: "excavation_checklist", label: "Excavation Checklist", lc: true }, { key: "locates", label: "Locates Verified / Marks Legible / Tolerance Zone", lc: true }] },
  { title: "Traffic control and work zone", items: [
    { key: "tcp_setup", label: "Work Zone Set-Up per Approved TCP", lc: true }, { key: "warning_signs", label: "Advance Warning Signs & Channelizing Devices", lc: true },
    { key: "flagger", label: "Flagger Certification & Position", lc: true }, { key: "public_protection", label: "Public / Pedestrian Protection at Open Excavations", lc: true }] },
  { title: "Equipment", items: [
    { key: "backup_alarms", label: "Backup Alarms/Horns", lc: true }, { key: "seat_belts", label: "Seat Belts Being Worn", lc: true },
    { key: "equipment_condition", label: "Equipment Condition" }, { key: "hydrovac", label: "Hydrovac Wand Pressure & Standoff", lc: true }] },
  { title: "Electrical / hand tools", items: [
    { key: "cords_gfci", label: "Extension Cords/GFCI's", lc: true }, { key: "power_tools", label: "Power Tools/Guards" }, { key: "tool_handles", label: "Tool Handles" }] },
  { title: "First aid & emergency", items: [
    { key: "first_aid", label: "First Aid Supplies" }, { key: "accident_book", label: "Accident Book / Drug Test" }, { key: "emergency_numbers", label: "Emergency Numbers/Maps" }] },
  { title: "Housekeeping & sanitation", items: [{ key: "clean_site", label: "Clean Work Site" }, { key: "drinking_water", label: "Drinking Water/Cups" }] },
  { title: "Oxygen / acetylene bottles", items: [{ key: "bottles_upright", label: "Stored Upright & Secured", lc: true }, { key: "gauges_hoses", label: "Gauges/Hoses", lc: true }] },
  { title: "Fuel storage", items: [{ key: "safety_cans", label: "Safety Cans Condition" }, { key: "fire_extinguishers", label: "Fire Extinguishers", lc: true }] },
  { title: "Vehicle safety", items: [
    { key: "backed_in", label: "Backed in at Jobsite" }, { key: "vehicle_condition", label: "Vehicle Condition" }, { key: "not_idling", label: "Vehicle Not Idling" },
    { key: "vehicle_reports", label: "Vehicle Inspection Reports" }] },
  { title: "Miscellaneous", items: [{ key: "oq_check", label: "OQ Check", lc: true }, { key: "air_monitors", label: "Air Monitors Calibrated", lc: true }, { key: "jsa", label: "JSA", lc: true }] },
];
export const AUDIT_ITEMS = AUDIT_SECTIONS.flatMap((s) => s.items);

export type Marks = Record<string, { r?: "sat" | "unsat" | "na"; c?: string }>;
export function auditScore(items: Marks) {
  let observed = 0, na = 0, deviations = 0, lcUnsat = 0, lcObserved = 0, satW = 0, appW = 0;
  for (const it of AUDIT_ITEMS) {
    const r = items[it.key]?.r, w = it.lc ? 3 : 1;
    if (r === "na") { na++; continue; }
    if (r !== "sat" && r !== "unsat") continue;
    observed++; appW += w; if (it.lc) lcObserved++;
    if (r === "sat") satW += w; else { deviations++; if (it.lc) lcUnsat++; }
  }
  const score = appW ? Math.round((satW / appW) * 1000) / 10 : null;
  return { observed, na, unmarked: AUDIT_ITEMS.length - observed - na, deviations, lcUnsat, lcStatus: lcUnsat ? "FAIL" : lcObserved ? "PASS" : "", score };
}
