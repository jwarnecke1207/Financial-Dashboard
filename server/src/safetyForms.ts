/*
  The safety forms filled in on the dashboard (owner, 2026-11-18: "some forms in here that definitely could be made into forms on the dashboard
  ... export the forms so that they look very similar to whats in these files, just filled out"). Four paper forms: the Pre-Excavation Check-list
  and the Utility Damage Report (pages 3 and 2 of the Excavation Procedure Checklist), the Excavation Safety Inspection Checklist and the Hot Work
  Permit. Each field says how it shows on screen (t) and where its answer prints on the paper page (pdf, in PDF points from the top left of the
  page drawn from safetyLayouts.ts):
    at: [x, baseline, width]            one line of text, shrunk to fit
    lines: [[x, baseline, width], ...]  text wrapped over the form's lines (what doesn't fit goes on a "continued" page)
    box: [x, y]                         an X in the paper's tick box (11.6 pt)
    ch: [spanX, baseline, i]            an X on character i of the printed words at spanX (the "_" in "Y_N_")
    word: [start of the printed words, word]  a ring around that word
    circle: [x, y, w, h]                a ring
    img: [x, y, w, h]                   a signature or drawing
  Field types: text, date, job (a dashboard job, picked), note, tick, yn, ynna, one, many (opts), sig (+ its printed name), draw, names, grid.
*/
export type Place = { at?: number[]; lines?: number[][]; box?: number[]; ch?: number[]; word?: string[]; circle?: number[]; img?: number[]; size?: number; right?: boolean };
export type Opt = { k: string; l: string; pdf?: Place };
export type Field = {
  k: string; t: "text" | "date" | "job" | "note" | "tick" | "yn" | "ynna" | "one" | "many" | "sig" | "draw" | "names" | "grid";
  l: string; hint?: string; pdf?: Place; opts?: Opt[]; y?: Place; n?: Place; na?: Place; def?: "me" | "today"; wide?: boolean;
  nameKey?: string; nameAt?: Place; // sig: the printed name's field and where it prints
  count?: number; cells?: number[][]; // names
  cols?: { k: string; l: string; named?: boolean; x: number; w: number }[]; rows?: { k: string; l: string; base: number }[]; nameBase?: number; // grid
  other?: Place; // ynna "Other" lines: where the typed name prints
};
export type Section = { h: string; note?: string; fields: Field[] };
export type SafetyForm = { key: string; title: string; about: string; words: string; layouts: string[]; dateKey: string; sections: Section[]; back?: "soil" };

const box = (x: number, y: number): Place => ({ box: [x, y] });
const ch = (x: number, base: number, i: number): Place => ({ ch: [x, base, i] });
const yn = (k: string, l: string, y: Place, n: Place, hint?: string): Field => ({ k, t: "yn", l, y, n, hint });

/* ---------- Pre-Excavation Check-list (page 3 of the Excavation Procedure Checklist) ---------- */
const UTIL = [["gas", "Gas (yellow)"], ["electric", "Electric (red)"], ["telephone", "Telephone (orange)"], ["cable", "Cable TV (orange)"], ["water", "Water (blue)"], ["sewer", "Sewer (green)"]];
const PREEXC: SafetyForm = {
  key: "preexc", title: "Pre-Excavation Check-list", layouts: ["preexc"], dateKey: "date",
  about: "Walk the whole job site before digging: One-Call ticket, marked and unmarked utilities, photos, the 18\" hand dig rule.",
  words: "excavation dig one call 811 locate ticket utilities marks photos hand dig pre excavation checklist walk-out",
  sections: [
    { h: "The job", fields: [
      { k: "job", t: "job", l: "Job" },
      { k: "foreman", t: "text", l: "Crew foreman", def: "me", pdf: { at: [120, 80.6, 104] } },
      { k: "ticket", t: "text", l: "One-Call ticket #", pdf: { at: [318, 80.6, 62] } },
      { k: "contact", t: "text", l: "Contact #", pdf: { at: [432, 80.6, 60] } },
      { k: "date", t: "date", l: "Date", def: "today", pdf: { at: [521, 80.6, 56] } },
    ] },
    { h: "1) Verify that the One-Call ticket covers the 'Scope of work' and 'Work to begin' date", note: "Complete a pre-excavation walk-out of the entire job site. Look for signs of utilities that may not be marked: above-ground pedestals, gas meters, man-hole covers, drains, utility poles with cable risers. If you suspect an unmarked utility, DO NOT PROCEED. Notify One Call that an unidentified line has been discovered.", fields: [
      { k: "scope_ok", t: "tick", l: "I have verified the One-Call ticket covers the 'Scope of work'", pdf: box(435.9, 186.4) },
      { k: "begin_ok", t: "tick", l: "I have verified the One-Call ticket 'Work to begin' date", pdf: box(438.5, 200.2) },
    ] },
    { h: "2) What marked utilities did you observe?", fields: [
      { k: "marked", t: "many", l: "Marked utilities", opts: UTIL.map(([k, l], i) => ({ k, l, pdf: box([73.7, 150.2, 225.5, 328.8, 426.5, 497.5][i], 241.6) })) },
    ] },
    { h: "3) Based on visual observation, did you see signs of any unmarked utilities?", fields: [
      yn("unmarked", "Signs of unmarked utilities?", box(498.5, 269.2), box(532.8, 269.2)),
      { k: "unmarked_which", t: "many", l: "If yes, please identify", opts: UTIL.map(([k, l], i) => ({ k, l, pdf: box([73.7, 150.2, 225.7, 328.7, 425.9, 496.6][i], 296.8) })) },
      { k: "notified", t: "tick", l: "I have notified One Call of the unmarked utility", pdf: box(359.9, 322.1) },
    ] },
    { h: "4) Photograph the entire proposed work area including all locate marks", note: "Add the photos at the bottom of this form.", fields: [
      { k: "photo_site", t: "tick", l: "I have photographed the entire site prior to excavation", pdf: box(401.9, 377.3) },
      { k: "photo_marks", t: "tick", l: "I have photographed existing locate/markings", pdf: box(401.6, 391.2) },
    ] },
    { h: "5) Advise your crew members", note: "If they have to cross a marked utility they must HAND DIG ONLY within 18\" of the locate marks plus half the diameter of the buried facility. RESPECT THE MARKS!", fields: [
      { k: "advised", t: "tick", l: "I have advised my crew of the 18\" hand dig rule", pdf: box(394.2, 471.7) },
    ] },
  ],
};

/* ---------- Utility Damage Report (page 2: the back of the check-list) ---------- */
const DAMAGE: SafetyForm = {
  key: "damage", title: "Utility Damage Report", layouts: ["damage"], dateKey: "dmg_date",
  about: "Fill in when a utility line is hit: where, what was hit, the locate marks, the equipment and work, what happened and a diagram.",
  words: "utility damage report hit line strike gas electric water sewer fiber locate marks one call incident diagram",
  sections: [
    { h: "Part A – Date and location", fields: [
      { k: "dmg_date", t: "date", l: "Date of damage", def: "today", pdf: { at: [119, 60.4, 80] } },
      { k: "street", t: "text", l: "Street address", pdf: { at: [270, 60.4, 252] } },
      { k: "city", t: "text", l: "City", pdf: { at: [64, 74.2, 70] } },
      { k: "state", t: "text", l: "State", pdf: { at: [227, 74.2, 160] } },
      { k: "intersection", t: "text", l: "Nearest intersection", pdf: { at: [136, 88.1, 246] } },
    ] },
    { h: "Part B – Affected utility", fields: [
      { k: "utility", t: "many", l: "Affected utility", opts: [["electric", "Electric"], ["gas", "Natural gas"], ["sewer", "Sewer"], ["water", "Water"], ["telephone", "Telephone"], ["cable", "Cable TV"]].map(([k, l], i) => ({ k, l, pdf: box([40.1, 140.6, 237.8, 309.9, 395.4, 489.5][i], 128.7) })) },
      { k: "service", t: "one", l: "What type of service?", opts: [["drop", "Service/Drop"], ["main", "Main"], ["fiber", "Fiber optic"]].map(([k, l], i) => ({ k, l, pdf: box([40.1, 141.7, 240.1][i], 156.4) })) },
      { k: "depth", t: "text", l: "Depth of damaged facility", pdf: { at: [462, 165.6, 110] } },
    ] },
    { h: "Part C – Locating and marking", fields: [
      yn("onecall", "Was the One-Call Center notified?", box(201.4, 200.9), box(240.8, 200.9)),
      { k: "locate_no", t: "text", l: "If yes, the locate ticket number", pdf: { at: [451, 210.8, 122] } },
      yn("visible", "Were facility marks visible in the area of excavation?", box(296.4, 214.7), box(342.2, 214.7)),
      yn("accurate", "Were facility marks accurate?", box(201.2, 228.5), box(241.3, 228.5)),
      { k: "marked_with", t: "one", l: "What were facilities marked with?", opts: [["paint", "Paint"], ["flags", "Flags"], ["both", "Paint & flags"]].map(([k, l], i) => ({ k, l, pdf: box([221.5, 299.8, 393.5][i], 242.3) })) },
      { k: "mark_type", t: "one", l: "What type of painted locate marks were present?", opts: [["duct", "Duct bank (diamond pattern)"], ["buffer", "Single line (with buffer)"], ["nobuffer", "Single line (without buffer)"]].map(([k, l], i) => ({ k, l, pdf: box([40.1, 194.9, 321.2][i], 267.6) })) },
      yn("photos", "Have you taken photos? (required)", box(202.5, 281.6), box(236.5, 281.6), "Add them at the bottom of this form."),
      { k: "distance", t: "text", l: "Distance between the locate marks", pdf: { at: [497, 291.2, 77] } },
    ] },
    { h: "Part D – Excavation information", fields: [
      { k: "equipment", t: "many", l: "Type of excavation equipment", opts: [["backhoe", "Backhoe/Track hoe", 40.1, 340.6], ["boring", "Boring", 154.0, 340.6], ["auger", "Auger", 235.0, 340.6], ["trencher", "Trencher", 296.5, 340.6], ["directional", "Directional drill", 365.0, 340.6], ["drilling", "Drilling", 471.1, 340.6], ["hand", "Hand tools", 40.1, 354.4], ["probing", "Probing device", 154.5, 354.4]].map(([k, l, x, y]) => ({ k: k as string, l: l as string, pdf: box(x as number, y as number) })) },
      { k: "work", t: "many", l: "Type of work performed", opts: [["gas", "Installing gas pipeline", 40.1, 382.0], ["electric", "Installing electric cable", 175.1, 382.0], ["joint", "Joint trench", 309.5, 382.0], ["telephone", "Installing telephone", 406.1, 382.0], ["cable", "Installing cable TV", 40.1, 395.8], ["poles", "Installing poles", 151.7, 395.8], ["anchors", "Installing anchors", 252.4, 395.8], ["other", "Other", 353.5, 395.8]].map(([k, l, x, y]) => ({ k: k as string, l: l as string, pdf: box(x as number, y as number) })) },
      { k: "work_other", t: "text", l: "Other, please specify", pdf: { at: [463, 404.4, 110] } },
      { k: "dig_site", t: "one", l: "Location of dig site", opts: [["private", "Private property"], ["easement", "Utility easement"], ["row", "Road right-of-way"]].map(([k, l], i) => ({ k, l, pdf: box([151.7, 252.8, 355.5][i], 409.7) })) },
    ] },
    { h: "Part E – Describe how the incident occurred", fields: [
      { k: "how", t: "note", l: "How it happened", pdf: { lines: [[41, 461.4, 528], [41, 475.1, 528], [41, 488.9, 528], [41, 502.9, 528]] } },
    ] },
    { h: "Part F – Diagram", fields: [
      { k: "diagram", t: "draw", l: "Draw the site: the street, the dig, the line that was hit, the locate marks", pdf: { img: [40, 562, 532, 144] } },
    ] },
    { h: "Who and where", fields: [
      { k: "super_name", t: "text", l: "Site supervisor name", pdf: { at: [155, 734.4, 140] } },
      { k: "super_phone", t: "text", l: "Site supervisor phone #", pdf: { at: [447, 734.4, 110] } },
      { k: "foreman_name", t: "text", l: "Crew foreman name", def: "me", pdf: { at: [153, 748.2, 145] } },
      { k: "foreman_phone", t: "text", l: "Crew foreman phone #", pdf: { at: [446, 748.2, 120] } },
      { k: "job", t: "job", l: "Job #", pdf: { at: [72, 762.1, 165] } },
      { k: "crew_no", t: "text", l: "Crew #", pdf: { at: [358, 762.1, 92] } },
    ] },
  ],
};

/* ---------- Excavation Safety Inspection Checklist (the competent person; the soil types and tests print on the back) ---------- */
const INSPECT: SafetyForm = {
  key: "inspect", title: "Excavation Safety Inspection Checklist", layouts: ["inspect"], dateKey: "date", back: "soil",
  about: "The competent person's inspection of the excavation and protective systems: daily before entry, after rain and whenever conditions change.",
  words: "excavation trench inspection competent person soil type class a b c slope shoring trench shield box ladder spoil atmospheric oxygen lel h2s",
  sections: [
    { h: "The excavation", note: "Inspections are required daily before entry prior to the start of the shift; as dictated by the work in the trench; after a rainstorm or other events (snowstorm, windstorm, thaw, earthquake, dramatic changes in the weather); whenever fissures, tension cracks, sloughing, undercutting, water seepage, bulging at the bottom or similar conditions exist; whenever the size, location or placement of the spoil pile changes; and whenever there is an indication of a change or movement in adjacent structures.", fields: [
      { k: "date", t: "date", l: "Inspection date", def: "today", pdf: { at: [99, 220.4, 70] } },
      { k: "job", t: "job", l: "Job number", pdf: { at: [223, 220.4, 84] } },
      { k: "operator", t: "text", l: "Pipeline operator", pdf: { at: [380, 220.4, 182] } },
      { k: "location", t: "text", l: "Excavation location", wide: true, pdf: { at: [116, 240.1, 446] } },
      { k: "depth", t: "text", l: "Depth (feet)", hint: "Over 20 feet: a Registered Professional Engineer must design the protective system.", pdf: { at: [62, 263.6, 54] } },
      { k: "soil", t: "one", l: "Soil type", opts: [{ k: "rock", l: "Stable rock", pdf: { word: ["Feet,", "Stable Rock"] } }, { k: "a", l: "Class A", pdf: { circle: [258.5, 254, 38, 13.5] } }, { k: "b", l: "Class B", pdf: { circle: [305.5, 254, 38, 13.5] } }, { k: "c", l: "Class C", pdf: { circle: [352.5, 254, 38, 13.5] } }] },
    ] },
    { h: "Inspections completed", note: "The visual and manual tests are on the back of the form.", fields: [
      { k: "visual", t: "tick", l: "Visual test done", pdf: { at: [162, 304.8, 17] } },
      { k: "visual_note", t: "note", l: "Visual test performed (what you saw)" },
      { k: "manual", t: "tick", l: "Manual test done", pdf: { at: [167, 324.9, 17] } },
      { k: "manual_note", t: "note", l: "Manual test performed (which test, what it showed)" },
    ] },
    { h: "Protective system", fields: [
      { k: "slope", t: "one", l: "Slope ratio (H:V)", opts: [{ k: "rock", l: "Stable rock = 90°", pdf: ch(191.4, 346.6, 0) }, { k: "a", l: "Class A = 3/4:1 (53°)", pdf: ch(300.6, 346.6, 0) }, { k: "b", l: "Class B = 1:1 (45°)", pdf: ch(405.4, 346.6, 0) }, { k: "c", l: "Class C = 1 1/2:1 (34°)", pdf: ch(524.4, 346.6, 0) }] },
      yn("foreign", "Has the area been checked for foreign pipelines, cables or obstructions?", ch(351.0, 367.2, 1), ch(367.2, 367.2, 1)),
      yn("onecalls", "Have all the ONE CALLS been made and all affected pipelines operators / companies contacted?", ch(438.0, 387.7, 1), ch(438.0, 387.7, 3)),
    ] },
    { h: "Atmospheric check", fields: [
      { k: "oxy", t: "text", l: "Oxygen (19.5%–23.5%)", pdf: { at: [204, 408.1, 24] } },
      { k: "lel", t: "text", l: "LEL (<10%)", pdf: { at: [314, 407.7, 23] } },
      { k: "co", t: "text", l: "CO (<25 ppm)", pdf: { at: [430, 407.2, 23] } },
      { k: "h2s", t: "text", l: "H2S (<10 ppm)", pdf: { at: [553.5, 407.7, 19] } },
    ] },
    { h: "Trench shields", fields: [
      yn("certs", "Certification papers on site?", ch(226.4, 428.8, 1), ch(226.4, 428.8, 4)),
      { k: "length", t: "text", l: "Size: length (ft)", pdf: { at: [334, 428.4, 25] } },
      { k: "width", t: "text", l: "Width (ft)", pdf: { at: [425, 427.9, 26] } },
      { k: "height", t: "text", l: "Height", pdf: { at: [542, 427.5, 27] } },
      { k: "serial", t: "text", l: "Trench shield serial number", pdf: { at: [153, 447.5, 140] } },
      yn("multiple", "Multiple shields?", ch(398.6, 448.8, 1), ch(398.6, 448.8, 3)),
      yn("stackers", "Stackers?", ch(536.6, 448.8, 1), ch(536.6, 448.8, 3)),
      yn("additional", "Additional trench shield serial numbers and sizes listed on an attachment to this checklist", ch(403.4, 467.8, 1), ch(424.9, 467.8, 1)),
      yn("backfilled", "Trench shield properly backfilled?", ch(186.6, 488.6, 1), ch(186.6, 488.6, 3)),
      yn("freeboard", "Backfill of trench shield provides at least 18\" of freeboard from top of box to backfill?", ch(386.0, 509.2, 1), ch(386.0, 509.2, 3)),
    ] },
    { h: "Spoil, barricades, water", fields: [
      yn("spoil2", "Are spoil piles at least 2 feet from edge of excavation?", ch(267.0, 529.6, 1), ch(267.0, 529.6, 3)),
      yn("spoilslope", "Is spoil pile sloped away from excavation at same angle as excavation?", ch(335.5, 550.3, 1), ch(335.5, 550.3, 3)),
      yn("barricades", "Are barricades, stop logs, etc. if needed, properly placed?", ch(279.9, 571.0, 1), ch(279.9, 571.0, 3)),
      yn("water", "Trench walls and bottom free of water seepage/accumulation?", ch(213.9, 612.8, 1), ch(213.9, 612.8, 3)),
      yn("pumps", "If no, are pumps in place to control?", ch(436.6, 612.4, 1), ch(436.6, 612.4, 3)),
      yn("cracks", "Free of shrinkage cracks?", ch(213.9, 623.0, 1), ch(213.9, 623.0, 3)),
      yn("caving", "Free of caving off or sloughing?", ch(213.9, 633.2, 1), ch(213.9, 633.2, 3)),
      yn("fracture", "Free of significant fracture planes?", ch(213.9, 643.4, 1), ch(213.9, 643.4, 3)),
    ] },
    { h: "Access and traffic", fields: [
      yn("ladders25", "In excavations 4' or deeper, are ramps or ladders provided within 25 feet of lateral travel of the workers?", ch(448.7, 663.8, 2), ch(448.7, 663.8, 4)),
      yn("secured", "Are the ladders secured?", ch(150.0, 684.2, 1), ch(150.0, 684.2, 3)),
      yn("extend", "Do they extend at least 3' above surface?", ch(372.9, 684.2, 1), ch(372.9, 684.2, 3)),
      yn("traffic", "Is the traffic in area adequately controlled?", ch(204.8, 704.3, 2), ch(204.8, 704.3, 4)),
      yn("fencing", "If the excavation is to remain open, have arrangements been made to erect safety fencing?", ch(414.9, 725.0, 1), ch(414.9, 725.0, 3)),
    ] },
    { h: "Competent person", fields: [
      { k: "competent", t: "sig", l: "Competent person signature", nameKey: "competent_name", pdf: { img: [166, 726, 236, 26] }, nameAt: { at: [410, 751.7, 165], size: 8 } },
    ] },
  ],
};

/* ---------- Hot Work Permit (the Word form) ---------- */
// the check table: 15 rows a column; null = a heading row (no boxes); "" = a blank line to name (Other)
const HOT_COLS: { k: string; h: string; x: number[]; otherX: number; rows: (string | null)[] }[] = [
  { k: "pr", h: "Permits required", x: [143.7, 161.7, 180.3, 202.2], otherX: 141, rows: ["Confined Space", "Excavation", "Hot Tapping", "", "", null, "Training verified: Employees", "Training verified: Fire Watch", "Training verified: Confined Space Attendant", "Training verified: Equipment Operators", null, "Drawings reviewed: Flow Diagrams", "Drawings reviewed: Underground Systems", "Drawings reviewed: Electrical & Pneumatic", "Drawings reviewed: Drains, Storage, Systems"] },
  { k: "eq", h: "Equipment, tools, material", x: [328.3, 346.3, 364.3, 386.2], otherX: 300, rows: ["Scaffolds & Ladders", "Non Sparking Tools", "Static Life Lines, Fall Protection", "Temporary Platforms", "Airline Respiratory Systems", "Self Contained Breathing Units", "Monitoring Instruments", "Chemical, Acid, Thermal Suits", "Faceshields, Goggles, Hoods", "Fire Extinguishing Equipment", "", "", "", "", ""] },
  { k: "ic", h: "Items completed", x: [518.6, 537.8, 557.7, 580.4], otherX: 491, rows: ["Lines, Vessels, Systems Purged", "Lines, Vessels, Systems Cleaned", "Mechanical Ventilation In Place", "Drains and Sewers Covered", "Valves Closed or in Safe Position", "Energy Systems Locked Out", "Blinds Installed", "Systems De-energized, Isolated", "", "", "", "Checked for Benzene", "Checked for Lead", "Checked for Asbestos", "Monitoring System in Place"] },
];
const HOT_ROWS = [338.7, 350.7, 362.6, 374.6, 386.6, 398.5, 410.5, 422.3, 434.4, 446.2, 458.2, 470.2, 482.1, 494.1, 506.0, 518.0];
const hotChecks = (c: (typeof HOT_COLS)[number]): Field[] => c.rows.flatMap((label, r) => {
  if (label === null) return [];
  const mid = (i: number) => (c.x[i] + c.x[i + 1]) / 2, base = HOT_ROWS[r + 1] - 3.2, k = `${c.k}${r}`;
  const f: Field = { k, t: "ynna", l: label || "Other", y: { at: [mid(0) - 4, base, 8] }, n: { at: [mid(1) - 4, base, 8] }, na: { at: [mid(2) - 4, base, 8] } };
  if (!label) f.other = { at: [c.otherX - 88, HOT_ROWS[r + 1] - 3.4, 88], size: 7.5, right: true }; // the name typed for "Other", right up to the boxes or the printed "Other"
  return [f];
});
const HOT_GRID_X = [99.1, 168.0, 236.8, 305.7, 374.6, 443.5, 512.3, 580.3];
const HOTWORK: SafetyForm = {
  key: "hotwork", title: "Hot Work Permit", layouts: ["hotwork"], dateKey: "date",
  about: "Welding, cutting, grinding or other hot work: the supervisor starts it (ideally the day before), the superintendent reviews it and the safety representative issues it.",
  words: "hot work permit welding cutting grinding torch fire watch sparks burn gas test lel oxygen combustible sampling",
  sections: [
    { h: "The work", note: "Supervisors start hot work permits, if possible the day before the work. The senior person responsible for the work (usually a superintendent) reviews and signs it; a safety representative approves and issues it. New permits are needed for each work period, when work is interrupted or conditions change. At the end of the work period or shift, return the permit to the Safety Department.", fields: [
      { k: "job", t: "job", l: "Job" },
      { k: "supervisor", t: "text", l: "Supervisor name", def: "me", pdf: { at: [125, 124.2, 178] } },
      { k: "date", t: "date", l: "Date", def: "today", pdf: { at: [340, 124.2, 100] } },
      { k: "permit_no", t: "text", l: "Permit no.", pdf: { at: [503, 124.2, 76] } },
      { k: "description", t: "note", l: "Description of work", pdf: { lines: [[140, 142.2, 438], [36, 162, 542], [36, 180.4, 542], [36, 198.6, 542]] } },
      { k: "location", t: "text", l: "Location of work", wide: true, pdf: { at: [128, 218.2, 450] } },
      { k: "persons", t: "names", l: "Names of persons performing work", count: 8, cells: [0, 1].flatMap((r) => [30.2, 168, 305.7, 443.5].map((x) => [x + 4, [251.5, 272.7][r], 130])) },
      { k: "firewatch", t: "text", l: "\"Fire watch\" personnel", wide: true, pdf: { at: [190, 293.5, 388] } },
    ] },
    ...HOT_COLS.map((c) => ({ h: `Check the appropriate boxes: ${c.h}`, fields: hotChecks(c) })),
    { h: "Sampling and monitoring results", note: "To be completed by Safety Department personnel prior to work commencing.", fields: [
      { k: "samp", t: "grid", l: "Readings", nameBase: 550, cols: [{ k: "o2", l: "Oxygen (%)" }, { k: "lel", l: "Combustible (LEL)" }, ...[1, 2, 3, 4, 5].map((i) => ({ k: `x${i}`, l: `Other ${i}`, named: true }))].map((c, i) => ({ ...c, x: HOT_GRID_X[i], w: HOT_GRID_X[i + 1] - HOT_GRID_X[i] })),
        rows: [{ k: "pct", l: "% or LEL", base: 570.5 }, { k: "time", l: "Date/time", base: 591.6 }, { k: "init", l: "Initials", base: 612.8 }] },
      { k: "equipment", t: "text", l: "Type of sampling equipment", wide: true, pdf: { at: [190, 630.3, 388] } },
      { k: "special", t: "note", l: "Special instructions", pdf: { lines: [[133, 648.4, 445], [36, 667.8, 542], [36, 686.1, 542], [36, 704.3, 542]] } },
    ] },
    { h: "Sign-offs", fields: [
      { k: "sig_sup", t: "sig", l: "Initiated by – supervisor", nameKey: "sig_sup_name", pdf: { img: [33, 709.6, 178, 19.2] }, nameAt: { at: [32, 749, 180], size: 7.5 } },
      { k: "sig_rev", t: "sig", l: "Reviewed by – superintendent", nameKey: "sig_rev_name", pdf: { img: [216.5, 709.6, 178, 19.2] }, nameAt: { at: [216, 749, 180], size: 7.5 } },
      { k: "sig_iss", t: "sig", l: "Issued by – safety representative", nameKey: "sig_iss_name", pdf: { img: [400, 709.6, 178, 19.2] }, nameAt: { at: [399, 749, 180], size: 7.5 } },
    ] },
  ],
};

export const SAFETY_FORMS: SafetyForm[] = [PREEXC, DAMAGE, INSPECT, HOTWORK];
export const formOf = (key: unknown) => SAFETY_FORMS.find((f) => f.key === key);
export const fieldsOf = (f: SafetyForm) => f.sections.flatMap((s) => s.fields);
/** the forms as the page needs them (no print positions) */
export const formsForPage = () => SAFETY_FORMS.map((f) => ({ key: f.key, title: f.title, about: f.about, words: f.words, dateKey: f.dateKey,
  sections: f.sections.map((s) => ({ h: s.h, note: s.note, fields: s.fields.map(({ pdf: _p, y: _y, n: _n, na: _na, nameAt: _a, cells: _c, other, opts, cols, rows, ...x }) => ({ ...x, other: !!other, opts: opts?.map((o) => ({ k: o.k, l: o.l })), cols: cols?.map((c) => ({ k: c.k, l: c.l, named: !!c.named })), rows: rows?.map((r) => ({ k: r.k, l: r.l })) })) })) }));
