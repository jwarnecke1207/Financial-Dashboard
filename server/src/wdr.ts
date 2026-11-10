import pdf from "pdf-parse";

/*
  Atmos WDR as-built reports (the exported "WDR Project Number_..." PDFs) read into what a job map can draw (the user asked 2026-11-06:
  "could you use any of this information to create your own drawing on the jobs map? Like if i exported this for every job").
  Read from the PDF's own text (no AI, no cost): the header (division / project / CO date / address), the service line addresses (to find
  the job), and each asset with its GPS: pipes, the bore path with its depths, casing, fittings, and the joints (welds, electrofusion,
  butt fusion) with who made them. Names come from the report's Qualified Personnel (externalId -> name).
*/
export type Gps = [number, number];
export type Joint = { id: string; type: string; name: string; when: string; by: string; machine: string; inspector: string; result: string; comments: string };
export type Asset = { kind: "pipe" | "fitting" | "casing"; id: string; label: string; heading: string; f: Record<string, string>; gps: Gps[]; joints: { id: string; type: string }[]; length: string };
export type Bore = { id: string; label: string; name: string; f: Record<string, string>; pipe: string; pts: { order: number; depth: string; at: Gps }[]; length: string };
export type Wdr = {
  key: string; division: string; project: string; co: string; updated: string; status: string; workType: string; description: string;
  address: string; town: string; state: string; inService: string; services: { house: string; street: string; suffix: string }[];
  assets: Asset[]; bores: Bore[]; joints: Joint[]; people: Record<string, string>;
};

/** the PDF's text with spaces between cells and pieces of one number kept together */
const render = (page: any) => page.getTextContent({ normalizeWhitespace: true }).then((tc: any) => {
  let out = "", ly: number | null = null, lx = 0;
  for (const it of tc.items) {
    const y = it.transform[5], x = it.transform[4];
    if (ly !== null) { if (Math.abs(y - ly) > 2) out += "\n"; else if (x - lx > 1.2) out += " "; }
    out += it.str; ly = y; lx = x + it.width;
  }
  return out;
});

const LABELS = ["Asset ID", "Category", "Subcategory", "Size Diameter (in)", "Size Diameter 2nd (in)", "Material", "Manufacturer", "Lot Code\\Heat #\\Plant Code", "Install Method",
  "Wall Thickness (in)", "Wall Thickness 2nd (in)", "Production Date", "Size Standard (2nd)", "Size Standard", "SDR (2nd)", "SDR", "Units", "Barcode", "System Type", "Create User",
  "Create Date", "Update User", "Last Updated", "Input Method", "Comments", "Mapped Length (Feet)", "Model", "Install / Create Date", "Diameter (in)", "Heat Number", "Vented?",
  "Crossing Type", "Casing Type", "Bore LV ID", "Name", "createDate", "createUser", "lastUpdated", "updateUser", "Joint Form ID", "Joint Name", "Joint Type", "Electro Connection",
  "Serial Number", "Machine Brand", "Machine Model", "Calibration", "Joint Date Time", "Ambient Temperature (F)", "Nominal Welding Time", "Actual Welding Time",
  "Initial Resistance (ohms)", "Actual Resistance (ohms)", "Minimum Voltage (volts)", "Actual Voltage (volts)", "Cooling Time", "Total Energy", "Serial", "Brand", "Welder Qualification",
  "Weld Inspector", "Operator 1 (Weld)", "Operator 1 (Electro)", "Operator 1 (Butt Fusion)"];
const LABEL_RE = new RegExp(`(?<=^|\\s)(${[...LABELS].sort((a, b) => b.length - a.length).map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?=\\s|$)`, "g");
/** "Label value Label value" lines -> {label: value} (a label's value runs to the next label on the line) */
function fields(lines: string[]) {
  const f: Record<string, string> = {};
  for (const ln of lines) {
    const hits = [...ln.matchAll(LABEL_RE)];
    hits.forEach((h, i) => { const v = ln.slice(h.index! + h[0].length, i + 1 < hits.length ? hits[i + 1].index : undefined).trim(); if (!(h[0] in f)) f[h[0]] = v === "- - -" ? "" : v; });
  }
  return f;
}
const NOISE = [/^WDR Project Number_/, /^\d{2}\/\d{2}\/\d{4}$/, /^\d+ \/ \d+$/];
const usDate = (s: string) => { const m = String(s || "").match(/(\d{2})\/(\d{2})\/(\d{4})/); return m ? `${m[3]}-${m[1]}-${m[2]}` : ""; };
export const isoOf = usDate;
const gpsRow = (ln: string) => { const m = ln.match(/^(\d{5,})\s+(-?\d{1,2}\.\d+)\s+(-?\d{1,3}\.\d+)(\s|$)/); return m ? { id: m[1], at: [+m[2], +m[3]] as Gps } : null; };
const okAt = (g: Gps) => Math.abs(g[0]) <= 90 && Math.abs(g[1]) <= 180 && !(g[0] === 0 && g[1] === 0);

export async function readWdr(buf: Buffer): Promise<Wdr> {
  const d = await pdf(buf, { pagerender: render } as any);
  const text = d.text.replace(/\r/g, "");
  if (!/WDR Project Number_/.test(text) || !/Asset Information|Bore GPS Data|GPS Data/.test(text)) throw new Error("That isn't an exported WDR as-built report");
  const raw = text.split("\n").map((l) => l.replace(/\s+/g, " ").trim()), lines: string[] = [];
  for (let i = 0; i < raw.length; i++) { // drop each page's header: the title line, the printed date and "n / 32"
    if (NOISE[0].test(raw[i])) { while (NOISE[1].test(raw[i + 1] || "") || NOISE[2].test(raw[i + 1] || "")) i++; continue; }
    if (raw[i]) lines.push(raw[i]);
  }
  const head = (k: string) => (text.match(new RegExp(`^${k}:\\s*(.*)$`, "m"))?.[1] ?? "").trim();
  const title = text.match(/WDR Project Number_(\d+)_(\d+).*?CO#_(\d{2})_(\d{2})_(\d{4})(\d{2})_(\d{2})_(\d{2}) (AM|PM).*?Last Updated_(\d{2})_(\d{2})_(\d{4})/);
  const division = head("Division") || title?.[1] || "", project = head("Project Number") || title?.[2] || "";
  const co = title ? `${title[5]}-${title[3]}-${title[4]} ${title[6]}:${title[7]}:${title[8]} ${title[9]}` : head("CO #");
  const w: Wdr = {
    key: `wdr:${division}.${project}:${co}`, division, project, co, updated: title ? `${title[12]}-${title[10]}-${title[11]}` : "", status: head("Status"),
    workType: head("Work Type"), description: head("Project Description"), address: head("Address"), town: head("Town"), state: head("State"),
    inService: usDate(lines.find((l, i) => lines[i - 1] === "In Service Date" && /^\d{2}\/\d{2}\/\d{4}$/.test(l)) || ""), services: [], assets: [], bores: [], joints: [], people: {},
  };
  // service line addresses (House # / Lot, Street Name, Street Suffix)
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].match(/House # \/ Lot (\S+)/); if (!h) continue;
    const st = (lines[i].match(/Street Name (.+?)(?: Street Suffix (\S+).*)?$/) || lines[i + 1]?.match(/Street Name (.+?)(?: Street Suffix (\S+).*)?$/));
    const sfx = st?.[2] || lines[i + 1]?.match(/Street Suffix (\S+)/)?.[1] || lines[i + 2]?.match(/Street Suffix (\S+)/)?.[1] || "";
    const s = { house: h[1], street: (st?.[1] || "").trim(), suffix: sfx };
    if (s.street && !w.services.some((x) => x.house === s.house && x.street.toLowerCase() === s.street.toLowerCase())) w.services.push(s);
  }
  // people: externalId -> name (Qualified Personnel, crew leads and crew)
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/Crew (?:Lead )?Name(?: \d+)? (.+?)(?: Crew (?:Lead )?OQ.*)?$/); if (!m || /Company/.test(m[1])) continue;
    for (let j = i + 1; j < Math.min(i + 6, lines.length); j++) { const e = lines[j].match(/^externalId: (\d+)/); if (e) { w.people[e[1]] = m[1].trim(); break; } }
  }
  // labels from the materials summary (S1, SB1, F1, CA1...) by LV ID
  const labelOf: Record<string, string> = {};
  for (const ln of lines) { const m = ln.match(/^((?:S|SB|F|CA|M|MB)\d+) (.*)$/); if (m) for (const id of m[2].match(/\b\d{6,}\b/g) || []) labelOf[id] ??= m[1]; }
  // the asset and joint sections, each from its heading to the next
  type Sec = { kind: string; id: string; heading: string; lines: string[] };
  const secs: Sec[] = []; let cur: Sec | null = null;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i], nx = lines[i + 1] || "";
    let s: Sec | null = null, m: RegExpMatchArray | null;
    if ((m = ln.match(/^(.*Pipe) - #(\d+)$/)) && /^Asset ID/.test(nx)) s = { kind: "pipe", id: m[2], heading: m[1], lines: [] };
    else if ((m = ln.match(/^Fittings? - #(\d+)$/)) && /^Asset ID/.test(nx)) s = { kind: "fitting", id: m[1], heading: "Fitting", lines: [] };
    else if (/^Casing( - #\d+)?$/.test(ln) && /^Asset ID/.test(nx)) s = { kind: "casing", id: "", heading: "Casing", lines: [] };
    else if (/^Bore \\ Insertion$/.test(ln) && /^Bore LV ID/.test(nx)) s = { kind: "bore", id: "", heading: "Bore", lines: [] };
    else if ((m = ln.match(/^Joint - (.+?)(?: - #(\d+))?$/)) && /^Joint Form ID/.test(nx)) s = { kind: "joint", id: m[2] || "", heading: m[1], lines: [] };
    else if (/^(Photos Form|Form Information|Asset Information)$/.test(ln)) { cur = null; continue; }
    if (s) { secs.push(s); cur = s; continue; }
    cur?.lines.push(ln);
  }
  for (const s of secs) {
    const f = fields(s.lines), body = s.lines.join("\n");
    const jl: { id: string; type: string }[] = []; const ji = s.lines.indexOf("LV Joint Form ID Type");
    if (ji >= 0) for (let k = ji + 1; k < s.lines.length; k++) { const m = s.lines[k].match(/^(\d{6,}) (.+)$/); if (!m) break; jl.push({ id: m[1], type: m[2] }); }
    if (s.kind === "bore") {
      const id = f["Bore LV ID"] || "", bi = s.lines.indexOf("Bored Pipe");
      const pts: Bore["pts"] = [];
      for (const ln of s.lines) { const m = ln.match(/^(\d+) (\d+(?:\.\d+)?|-+|- - -) (-?\d{1,2}\.\d+) (-?\d{1,3}\.\d+)$/); if (m && okAt([+m[3], +m[4]])) pts.push({ order: +m[1], depth: /\d/.test(m[2]) ? m[2] : "", at: [+m[3], +m[4]] }); }
      pts.sort((a, b) => a.order - b.order);
      w.bores.push({ id, label: labelOf[id] || "", name: f["Name"] || "", f, pipe: bi >= 0 ? (s.lines[bi + 1]?.match(/Asset ID (\d+)/)?.[1] || "") : "", pts, length: "" });
      continue;
    }
    if (s.kind === "joint") {
      const op = (re: RegExp) => { const i = s.lines.findIndex((l) => re.test(l)); if (i < 0) return { id: "", co: "" }; let id = "", co = "";
        for (let k = i + 1; k < Math.min(i + 9, s.lines.length); k++) { const e = s.lines[k].match(/^externalId: (\d+)/); if (e && !id) id = e[1]; const c = s.lines[k].match(/^contractorName: (.+)$/); if (c && !co) co = c[1] + (/CONTRACT$/.test(c[1]) && /^ING/.test(s.lines[k + 1] || "") ? s.lines[k + 1] : ""); }
        return { id, co }; };
      const o = op(/Operator 1 \(/), insp = op(/Weld Inspector/);
      const who = o.id ? (w.people[o.id] || `OQ ID ${o.id}`) : "";
      const bad = /\bUnsat|\bFail|\bReject/i.test(body);
      w.joints.push({ id: f["Joint Form ID"] || s.id, type: f["Joint Type"] || s.heading, name: f["Joint Name"] || "", when: f["Joint Date Time"] || "", by: who,
        machine: [f["Machine Brand"] || f["Brand"], f["Machine Model"] || f["Model"]].filter(Boolean).join(" "), inspector: insp.id ? `${insp.co || "Inspector"}${w.people[insp.id] ? " (" + w.people[insp.id] + ")" : ""}` : "",
        result: insp.id ? (bad ? "Needs repair" : "Passed") : "", comments: f["Comments"] || "" });
      continue;
    }
    const id = s.id || f["Asset ID"] || "";
    const gps: Gps[] = []; const gi = s.lines.findIndex((l) => /^GPS Data/.test(l));
    if (gi >= 0) for (let k = gi + 2; k < s.lines.length; k++) { const g = gpsRow(s.lines[k]); if (!g) break; if (okAt(g.at)) gps.push(g.at); }
    const len = f["Mapped Length (Feet)"] || body.match(/Inserted Pipe Length\s*\(Feet\)\s*([\d.]+)/)?.[1] || "";
    w.assets.push({ kind: s.kind as Asset["kind"], id, label: labelOf[id] || "", heading: s.heading, f, gps, joints: jl, length: len });
  }
  // a bore's length from the materials summary (SB1 Service 918807 251 ...)
  for (const b of w.bores) { const row = lines.find((l) => new RegExp(`^${b.label || "SB\\d+"} .*\\b${b.id}\\b`).test(l)); const m = row?.match(new RegExp(`\\b${b.id} (\\d+(?:\\.\\d+)?)`)); b.length = m?.[1] || ""; }
  // casing length from its summary row (CA1 ... 962416 95)
  for (const a of w.assets.filter((x) => x.kind === "casing")) { const row = lines.find((l) => /^CA\d+ /.test(l) && l.includes(a.id)); const m = row?.match(new RegExp(`\\b${a.id} (\\d+(?:\\.\\d+)?)`)); if (m) a.length = m[1]; if (row) a.label = row.split(" ")[0]; }
  return w;
}
