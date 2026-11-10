/*
  The Job Safety Analysis form (Bobcat Contracting, Revision 0001): the job and muster zone, environmental conditions, permit-required work,
  the pre-job hazard assessment (27 hazards in three columns, each Y or N), the tasks with their hazards and mitigation, other service
  companies on site, the crew's signatures and the responsible competent person's.
*/
export const JSA_REV = "0001";
export const JSA_PERMITS = [{ key: "excavation", label: "Excavation Permit #" }, { key: "hot_work", label: "Hot Work Permit #" }, { key: "confined", label: "Confined Space Permit #" }];
export const JSA_HAZARDS: { key: string; label: string }[][] = [
  [{ key: "manual_lifting", label: "Manual Lifting (Technique)" }, { key: "mech_lifting", label: "Mechanical Lifting Equipment" }, { key: "slips", label: "Slip / Trips / Falls (Awareness)" },
    { key: "rigging", label: "Rigging Equipment (Lifting)" }, { key: "weather", label: "Extreme Weather Conditions" }, { key: "sandblasting", label: "Sandblasting Material (PPE)" },
    { key: "coating", label: "Coating Material (PPE)" }, { key: "remarking", label: "Utility Lines Need Remarking" }, { key: "open_holes", label: "Working Around Open Holes" }],
  [{ key: "pinch_points", label: "Pinch Points (PPE & Awareness)" }, { key: "welding", label: "Welding/Cutting/Grinding (HW)" }, { key: "power_lines", label: "Power Lines (Spotter)" },
    { key: "driving", label: "Driving Vehicles (Spotter)" }, { key: "loading", label: "Loading Material (Secure Load)" }, { key: "excavation", label: "Excavation (Spotter)" },
    { key: "drilling", label: "Directional Drilling" }, { key: "dust", label: "Dust Hazard (Respiratory PPE)" }, { key: "vapors", label: "Hazardous Vapors / Fumes" }],
  [{ key: "loto", label: "LOTO (Competent Person)" }, { key: "ladder", label: "Ladder Use (Spotter)" }, { key: "fall_protection", label: "Fall Protection Required" },
    { key: "noise", label: "Loud Noise (PPE)" }, { key: "roadways", label: "Roadways & Intersections" }, { key: "gas_detection", label: "Gas Detection Equipment" },
    { key: "fire_ext", label: "Fire Extinguisher Required" }, { key: "barricades", label: "Barricades, Cones & Signs" }, { key: "hand_tools", label: "Powered Hand Tools" }],
];
export const JSA_HAZARD_LIST = JSA_HAZARDS.flat();
