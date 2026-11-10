import PDFDocument from "pdfkit";
import path from "path";
import fs from "fs";
import type { Line } from "./routes/payroll";

/*
  One PDF for a pay period, with a section for each area (D01, D02, ...). Each section holds what the payroll workbook holds
  on that area's tab: a summary by job (hours, PD/RIG, unique employees, hours per man), a summary by employee (regular,
  double time, per diem, rig) and every pay line (date, employee, job, pay type, units, amount).
*/
export interface AreaSection {
  area: string;
  name?: string; // a special area (Drilling, Welders)
  note?: string;
  lines: Line[];
  overtime?: { byJob: { job: string; jobDesc: string; people: number; total: number; regular: number; ot15: number; dt50: number; g1: number; over40: number; pctOver: number; premium: number }[]; totals: { total: number; regular: number; ot15: number; dt50: number; g1: number; over40: number; pctOver: number; premium: number }; cells: [string, string, string, string, number, number][] };
  totals: { employees: number; regular: number; double: number; perDiem: number; rig: number };
  byJob: { job: string; jobDesc: string; regular: number; double: number; total: number; perDiem: number; rig: number; people: number; hrsPerMan: number }[];
  byEmployee: { empNo: string; employee: string; regular: number; double: number; total: number; perDiem: number; rig: number; jobCount: number }[];
}

const INK = "#17140e", MUTE = "#6b665a", GOLD = "#b6934a", RULE = "#d9d4c5", ZEBRA = "#f6f3ea", HEAD = "#111111";
const PAGE = { w: 792, h: 612, m: 36 };
const f1 = (n: number) => (Math.round(n * 100) / 100).toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const usd = (n: number) => (n ? "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "");
const addDays = (iso: string, n: number) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const md = (iso: string) => { const [y, m, d] = iso.split("-"); return `${+m}/${+d}/${y}`; };

interface Col { key: string; label: string; w: number; align?: "left" | "right"; tint?: [string, string]; } // tint = [background, text colour] for non-empty cells
const LOGO = [path.join(__dirname, "../web/logo.png"), path.join(__dirname, "../../web/logo.png"), path.join(process.cwd(), "web/logo.png")].find((p) => fs.existsSync(p));

export function areaPdf(sections: AreaSection[], from: string, to: string, companyLabel: string): InstanceType<typeof PDFDocument> {
  const doc = new PDFDocument({ size: [PAGE.w, PAGE.h], margin: PAGE.m, bufferPages: true, info: { Title: `Payroll ${md(from)} to ${md(to)}`, Author: "Bobcat Contracting LLC" } });
  const bottom = PAGE.h - PAGE.m - 18, width = PAGE.w - PAGE.m * 2;
  let area = "";

  const runHead = () => {
    doc.save().fillColor(MUTE).font("Helvetica").fontSize(8).text(`Bobcat Contracting LLC  ·  Payroll ${md(from)} – ${md(to)}  ·  ${area} (continued)`, PAGE.m, PAGE.m - 14, { width, lineBreak: false }).restore();
  };
  const ensure = (need: number, onBreak?: () => void) => { if (doc.y + need > bottom) { doc.addPage(); runHead(); doc.y = PAGE.m + 4; onBreak?.(); } };

  const table = (cols: Col[], rows: Record<string, string | number>[], opts: { total?: Record<string, string | number> } = {}) => {
    const x0 = PAGE.m, rh = 14;
    const head = () => {
      const y = doc.y; doc.save().rect(x0, y, width, 16).fill(HEAD);
      let x = x0; doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(7.5);
      for (const c of cols) { doc.text(c.label, x + 4, y + 4.5, { width: c.w - 8, align: c.align ?? "left", lineBreak: false }); x += c.w; }
      doc.restore(); doc.y = y + 17;
    };
    const drawRow = (r: Record<string, string | number>, i: number, bold = false) => {
      const y = doc.y; if (!bold && i % 2) doc.save().rect(x0, y - 1, width, rh).fill(ZEBRA).restore();
      if (bold) doc.save().moveTo(x0, y - 1).lineTo(x0 + width, y - 1).lineWidth(0.8).strokeColor(INK).stroke().restore();
      let x = x0; doc.fillColor(INK).font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(7.5);
      for (const c of cols) {
        let v = String(r[c.key] ?? "");
        if (c.tint && v && !bold) { doc.save().rect(x, y - 1, c.w, rh).fillOpacity(0.2).fill(c.tint[0]).restore(); doc.fillColor(c.tint[1]).font("Helvetica-Bold").fontSize(7.5); }
        else doc.fillColor(INK).font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(7.5);
        if (doc.widthOfString(v) > c.w - 8) { while (v.length > 1 && doc.widthOfString(v + "...") > c.w - 8) v = v.slice(0, -1); v += "..."; } // keep long text on one line
        doc.text(v, x + 4, y + 2, { width: c.w - 8, align: c.align ?? "left", lineBreak: false }); x += c.w;
      }
      doc.y = y + rh;
    };
    ensure(16 + rh * 2); head();
    rows.forEach((r, i) => { ensure(rh, head); drawRow(r, i); });
    if (opts.total) { ensure(rh + 2, head); drawRow(opts.total, 0, true); }
    doc.moveDown(0.6);
  };
  const h2 = (text: string, sub?: string) => {
    ensure(46); doc.fillColor(INK).font("Helvetica-Bold").fontSize(11).text(text, PAGE.m, doc.y, { width, continued: false });
    if (sub) doc.fillColor(MUTE).font("Helvetica").fontSize(7.5).text(sub, PAGE.m, doc.y, { width });
    doc.moveDown(0.35);
  };

  /* Calendar of the period (like the Payroll tab): one row per employee, one column per day. Gold is double time; PD is per diem plus rig. */
  const calendar = (s: AreaSection, byJob = false) => {
    const days: string[] = []; for (let x = from; x <= to && days.length < 62; x = addDays(x, 1)) days.push(x);
    const emps = new Map<string, { name: string; no: string; days: Map<string, { h: number; dbl: number; pd: number; crew: Set<string> }>; total: number; pd: number }>();
    for (const l of s.lines) {
      const k = byJob ? l.job || "~" : l.empNo + "|" + l.employee;
      const e = emps.get(k) ?? { name: byJob ? l.job || "(no job)" : l.employee, no: byJob ? l.jobDesc.replace(l.job, "").trim() || (l.job ? "" : "One-off amounts with no time that day") : l.empNo, days: new Map(), total: 0, pd: 0 }; emps.set(k, e);
      const c = e.days.get(l.date) ?? { h: 0, dbl: 0, pd: 0, crew: new Set<string>() }; e.days.set(l.date, c); c.crew.add(l.empNo + "|" + l.employee);
      if (l.payId === "Regular Hourly Pay") { c.h += l.units ?? 0; e.total += l.units ?? 0; }
      else if (l.payId === "Double Time") { c.h += l.units ?? 0; c.dbl += l.units ?? 0; e.total += l.units ?? 0; }
      else { c.pd += l.amount ?? 0; e.pd += l.amount ?? 0; }
    }
    // days when a person (or a job) gets into weekly overtime: [empNo, employee, job, date, hours at 1.5x, hours over 50]
    const otJD = new Map<string, { ot: number; dt: number }>(), otED = new Map<string, { ot: number; dt: number }>();
    for (const [en, nm, job, date, ot, dt] of s.overtime?.cells ?? []) for (const [m, k] of [[otJD, job + "|" + date], [otED, en + "|" + nm + "|" + date]] as [Map<string, { ot: number; dt: number }>, string][]) { const v = m.get(k) ?? { ot: 0, dt: 0 }; m.set(k, v); v.ot += ot; v.dt += dt; }
    const list = [...emps.values()].sort((a, b) => (byJob && a.name.startsWith("(") ? 1 : 0) - (byJob && b.name.startsWith("(") ? 1 : 0) || a.name.localeCompare(b.name));
    ensure(46 + 16 + 22 * 2);
    if (byJob) h2("Calendar by job", "Total hours on each job each day, with the number of men and any per diem / rig for that job and day. Gold is Grade 1 double time. Orange days have hours past 40 in the week (1.5x), red days have hours past 50 (double); OT = those hours.");
    else h2("Calendar", "Hours worked each day. Gold is Grade 1 double time; PD is per diem and rig reimbursement for that day. Orange days have hours past 40 in the week (1.5x), red days have hours past 50 (double); OT = those hours.");
    const nameW = byJob ? 210 : 150, totW = 46, rh = 22, names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], x0 = PAGE.m;
    for (let i = 0; i < days.length; i += 14) {
      const chunk = days.slice(i, i + 14), dayW = Math.min(72, (width - nameW - totW) / chunk.length), tw = nameW + dayW * chunk.length + totW;
      const last = i + 14 >= days.length;
      const isWe = (d: string) => { const g = new Date(d + "T00:00:00Z").getUTCDay(); return g === 0 || g === 6; };
      const head = () => {
        const y = doc.y; doc.save().rect(x0, y, tw, 16).fill(HEAD); doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(7.5);
        doc.text(byJob ? "JOB" : "EMPLOYEE", x0 + 4, y + 4.5, { width: nameW - 8, lineBreak: false });
        chunk.forEach((d, j) => doc.text(`${names[new Date(d + "T00:00:00Z").getUTCDay()]} ${+d.slice(5, 7)}/${+d.slice(8)}`, x0 + nameW + j * dayW, y + 4.5, { width: dayW, align: "center", lineBreak: false }));
        doc.text("HOURS", x0 + nameW + dayW * chunk.length, y + 4.5, { width: totW - 4, align: "right", lineBreak: false });
        doc.restore(); doc.y = y + 17;
      };
      ensure(16 + rh * 2); head();
      const dayTot = chunk.map(() => 0);
      list.forEach((e, ri) => {
        ensure(rh, head);
        const y = doc.y; if (ri % 2) doc.save().rect(x0, y - 1, tw, rh).fill(ZEBRA).restore();
        chunk.forEach((d, j) => { if (isWe(d)) doc.save().rect(x0 + nameW + j * dayW, y - 1, dayW, rh).fillOpacity(0.5).fill("#ece7d6").restore(); });
        const clip = (t: string, w: number) => { if (doc.widthOfString(t) <= w) return t; let x = t; while (x.length > 1 && doc.widthOfString(x + "...") > w) x = x.slice(0, -1); return x + "..."; };
        doc.font("Helvetica-Bold").fontSize(7.5); const nm = clip(e.name, nameW - 10);
        doc.fillColor(INK).text(nm, x0 + 4, y + 2, { width: nameW - 8, lineBreak: false });
        doc.font("Helvetica").fontSize(6.5); const sub = clip(byJob ? `${e.no}${e.pd ? (e.no ? "  ·  " : "") + "PD/RIG " + usd(e.pd) : ""}` : `#${e.no}${e.pd ? "  ·  PD/RIG " + usd(e.pd) : ""}`, nameW - 10);
        doc.fillColor(MUTE).text(sub, x0 + 4, y + 11.5, { width: nameW - 8, lineBreak: false });
        let rowSum = 0;
        chunk.forEach((d, j) => {
          const c = e.days.get(d); if (!c) return; const cx = x0 + nameW + j * dayW;
          const o = byJob ? otJD.get(e.name + "|" + d) : otED.get(e.no + "|" + e.name + "|" + d), otTxt = o ? "OT " + f1(o.ot + o.dt) : "";
          if (o) doc.save().rect(cx, y - 1, dayW, rh).fillOpacity(0.2).fill(o.dt ? "#c62828" : "#e8590c").restore();
          if (c.h) {
            dayTot[j] += c.h; rowSum += c.h;
            const reg = f1(c.h - c.dbl), dbl = c.dbl ? " +" + f1(c.dbl) : "";
            doc.font("Helvetica-Bold").fontSize(8); const w1 = doc.widthOfString(reg), w2 = dbl ? doc.widthOfString(dbl) : 0, sx = cx + (dayW - w1 - w2) / 2;
            doc.fillColor(o ? (o.dt ? "#b71c1c" : "#c2410c") : INK).text(reg, sx, y + 2, { lineBreak: false }); if (dbl) doc.fillColor(GOLD).text(dbl, sx + w1, y + 2, { lineBreak: false });
          }
          if (byJob) {
            doc.fillColor(MUTE).font("Helvetica").fontSize(6.5);
            const n = c.crew.size, men = n === 1 ? "man" : "men", whole = "$" + Math.round(c.pd).toLocaleString("en-US");
            const tries = [[`${n} ${men}`, otTxt, c.pd ? "PD " + usd(c.pd).replace(".00", "") : ""].filter(Boolean).join(" · "), [`${n} ${men}`, otTxt, c.pd ? whole : ""].filter(Boolean).join(" · "), [`${n} ${men}`, otTxt].filter(Boolean).join(" · "), [String(n), otTxt].filter(Boolean).join(" · "), String(n)];
            const fit = tries.find((t) => doc.widthOfString(t) <= dayW - 3) ?? String(n);
            doc.text(fit, cx, y + 12, { width: dayW, align: "center", lineBreak: false });
          } else if (c.pd || o) doc.fillColor(MUTE).font("Helvetica").fontSize(6.5).text([otTxt, c.pd ? "PD " + usd(c.pd).replace(".00", "") : ""].filter(Boolean).join(" · "), cx, y + 12, { width: dayW, align: "center", lineBreak: false });
        });
        doc.fillColor(INK).font("Helvetica-Bold").fontSize(8).text(f1(rowSum), x0 + nameW + dayW * chunk.length, y + 2, { width: totW - 4, align: "right", lineBreak: false });
        doc.y = y + rh;
      });
      ensure(rh, head);
      const y = doc.y; doc.save().moveTo(x0, y - 1).lineTo(x0 + tw, y - 1).lineWidth(0.8).strokeColor(INK).stroke().restore();
      doc.fillColor(INK).font("Helvetica-Bold").fontSize(7.5).text("Total hours", x0 + 4, y + 3, { width: nameW - 8, lineBreak: false });
      chunk.forEach((_, j) => { if (dayTot[j]) doc.text(f1(dayTot[j]), x0 + nameW + j * dayW, y + 3, { width: dayW, align: "center", lineBreak: false }); });
      doc.text(f1(dayTot.reduce((a, b) => a + b, 0)), x0 + nameW + dayW * chunk.length, y + 3, { width: totW - 4, align: "right", lineBreak: false });
      doc.y = y + 16; if (!last) doc.moveDown(0.6);
    }
    doc.moveDown(0.6);
  };

  sections.forEach((s, idx) => {
    area = s.area;
    if (idx > 0) doc.addPage();
    doc.y = PAGE.m;
    // title bar
    if (LOGO) { try { doc.image(LOGO, PAGE.m, PAGE.m, { height: 30 }); } catch { /* the logo is optional */ } }
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(20).text(`Area ${s.area}`, PAGE.m, PAGE.m + 2, { width, align: "right", lineBreak: false });
    doc.fillColor(MUTE).font("Helvetica").fontSize(9).text(`${s.name ? s.name + "  ·  " : ""}${companyLabel}  ·  Pay period ${md(from)} – ${md(to)}`, PAGE.m, PAGE.m + 25, { width, align: "right", lineBreak: false });
    doc.save().moveTo(PAGE.m, PAGE.m + 42).lineTo(PAGE.m + width, PAGE.m + 42).lineWidth(2).strokeColor(GOLD).stroke().restore();
    doc.y = PAGE.m + 52;

    // totals strip
    const t = s.totals, tiles: [string, string][] = [["Employees", String(t.employees)], ["Regular hours", f1(t.regular)], ["Double-time hours", f1(t.double)], ["Total hours", f1(t.regular + t.double)], ["Per diem", usd(t.perDiem) || "$0.00"], ["Rig reimbursement", usd(t.rig) || "$0.00"], ["PD / RIG total", usd(t.perDiem + t.rig) || "$0.00"]];
    if (s.overtime) tiles.splice(4, 0, ["Hours over 40", f1(s.overtime.totals.over40)]);
    const tw = width / tiles.length, ty = doc.y;
    tiles.forEach(([k, v], i) => {
      const x = PAGE.m + i * tw; doc.save().roundedRect(x + 2, ty, tw - 4, 38, 3).lineWidth(0.6).strokeColor(RULE).stroke().restore();
      doc.fillColor(MUTE).font("Helvetica").fontSize(7).text(k.toUpperCase(), x + 8, ty + 6, { width: tw - 16, lineBreak: false });
      doc.fillColor(INK).font("Helvetica-Bold").fontSize(12.5).text(v, x + 8, ty + 18, { width: tw - 16, lineBreak: false });
    });
    doc.y = ty + 50;
    if (s.note) { doc.fillColor(MUTE).font("Helvetica-Oblique").fontSize(7.5).text(s.note, PAGE.m, doc.y - 4, { width }); doc.moveDown(0.6); }

    calendar(s);
    calendar(s, true);

    // by job (like the Job Description / Total Hours / Unique Employees / Hrs per Man pivot)
    h2("Hours by job", "Hours, per diem and rig reimbursement for each job worked by this area's employees.");
    table([
      { key: "job", label: "JOB", w: 76 }, { key: "desc", label: "DESCRIPTION", w: 284 }, { key: "reg", label: "REGULAR", w: 56, align: "right" }, { key: "dbl", label: "DOUBLE TIME", w: 64, align: "right" },
      { key: "tot", label: "TOTAL HRS", w: 58, align: "right" }, { key: "pd", label: "PD / RIG $", w: 72, align: "right" }, { key: "ppl", label: "EMPLOYEES", w: 58, align: "right" }, { key: "hpm", label: "HRS/MAN", w: 52, align: "right" },
    ], s.byJob.map((j) => ({ job: j.job || "—", desc: j.jobDesc.replace(j.job, "").trim() || j.jobDesc, reg: f1(j.regular), dbl: j.double ? f1(j.double) : "", tot: f1(j.total), pd: usd(j.perDiem + j.rig), ppl: j.people, hpm: f1(j.hrsPerMan) })),
    { total: { job: "Total", desc: "", reg: f1(t.regular), dbl: f1(t.double), tot: f1(t.regular + t.double), pd: usd(t.perDiem + t.rig) || "$0.00", ppl: t.employees, hpm: "" } });

    // weekly overtime by job: regular to 40, time-and-a-half 40 to 50, double over 50 (jobs with no overtime are left out)
    if (s.overtime) {
      const ov = s.overtime, T = ov.totals, rows = ov.byJob.filter((j) => j.over40 > 0 || j.g1 > 0);
      h2("Overtime by job", "Each person's week (Mon–Sun) in the order worked: first 40 hrs regular, 40–50 at 1.5x, over 50 at double time. Grade 1 night hours are double time and count toward the 40 and 50. Orange = hours at 1.5x, red = double time over 50. First OT = the first day in this period the job's hours reached overtime. Premium hrs = extra pay above straight time in hours (1.5x hour = 0.5, double-time hour = 1).");
      const z = (n: number) => (n ? f1(n) : "");
      const firstOt = new Map<string, string>(); // first day each job's hours reached overtime
      for (const [, , job, date] of ov.cells) if (!firstOt.has(job) || date < firstOt.get(job)!) firstOt.set(job, date);
      const dnames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], dayLbl = (d?: string) => (d ? `${dnames[new Date(d + "T00:00:00Z").getUTCDay()]} ${+d.slice(5, 7)}/${+d.slice(8)}` : "");
      if (rows.length) table([
        { key: "job", label: "JOB", w: 76 }, { key: "desc", label: "DESCRIPTION", w: 156 }, { key: "men", label: "MEN", w: 34, align: "right" }, { key: "tot", label: "TOTAL", w: 46, align: "right" }, { key: "reg", label: "REGULAR", w: 50, align: "right" },
        { key: "o15", label: "1.5x", w: 46, align: "right", tint: ["#e8590c", "#c2410c"] }, { key: "d50", label: "2x >50", w: 46, align: "right", tint: ["#c62828", "#b71c1c"] }, { key: "g1", label: "2x G1", w: 44, align: "right" }, { key: "ov", label: "OVER 40", w: 48, align: "right" }, { key: "fo", label: "FIRST OT", w: 56, align: "right" }, { key: "pc", label: "% OVER", w: 40, align: "right" }, { key: "pr", label: "PREMIUM", w: 52, align: "right" },
      ], rows.map((j) => ({ job: j.job, desc: j.jobDesc.replace(j.job, "").trim(), men: j.people, tot: f1(j.total), reg: f1(j.regular), o15: z(j.ot15), d50: z(j.dt50), g1: z(j.g1), ov: z(j.over40), fo: dayLbl(firstOt.get(j.job)), pc: j.pctOver ? j.pctOver + "%" : "", pr: z(j.premium) })),
      { total: { job: "Total", desc: `${rows.length} job${rows.length === 1 ? "" : "s"} with overtime`, men: "", tot: f1(T.total), reg: f1(T.regular), o15: z(T.ot15), d50: z(T.dt50), g1: z(T.g1), ov: z(T.over40), fo: "", pc: T.pctOver ? T.pctOver + "%" : "", pr: z(T.premium) } });
      else { doc.fillColor(MUTE).font("Helvetica").fontSize(8).text("No overtime in this period.", PAGE.m, doc.y, { width }); doc.moveDown(0.8); }
    }

    // by employee (like the employee pivot: hours by pay type and PD/RIG)
    h2("Hours by employee", "Regular and double-time hours, per diem and rig reimbursement for each employee.");
    table([
      { key: "no", label: "EMP #", w: 54 }, { key: "name", label: "EMPLOYEE", w: 226 }, { key: "reg", label: "REGULAR", w: 70, align: "right" }, { key: "dbl", label: "DOUBLE TIME", w: 76, align: "right" },
      { key: "tot", label: "TOTAL HRS", w: 70, align: "right" }, { key: "pd", label: "PER DIEM $", w: 78, align: "right" }, { key: "rig", label: "RIG $", w: 70, align: "right" }, { key: "jobs", label: "JOBS", w: 76, align: "right" },
    ], s.byEmployee.map((e) => ({ no: e.empNo, name: e.employee, reg: f1(e.regular), dbl: e.double ? f1(e.double) : "", tot: f1(e.total), pd: usd(e.perDiem), rig: usd(e.rig), jobs: e.jobCount })),
    { total: { no: "", name: "Total", reg: f1(t.regular), dbl: f1(t.double), tot: f1(t.regular + t.double), pd: usd(t.perDiem) || "$0.00", rig: usd(t.rig) || "$0.00", jobs: "" } });

    // every pay line (the Master / area tab)
    h2("Pay detail", "Every line that goes into payroll, in job and date order (the same columns as the payroll workbook).");
    table([
      { key: "d", label: "DATE", w: 52 }, { key: "no", label: "EMP #", w: 38 }, { key: "n", label: "EMPLOYEE NAME", w: 130 }, { key: "j", label: "JOB", w: 70 }, { key: "jd", label: "JOB DESCRIPTION", w: 210 },
      { key: "p", label: "PAY ID", w: 124 }, { key: "u", label: "UNITS", w: 42, align: "right" }, { key: "a", label: "AMOUNT", w: 54, align: "right" },
    ], s.lines.map((l) => ({ d: md(l.date), no: l.empNo, n: l.employee, j: l.job, jd: l.jobDesc.replace(l.job, "").trim(), p: l.payId, u: l.units != null ? f1(l.units) : "", a: l.amount != null ? usd(l.amount) : "" })));
  });

  // page numbers
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(i);
    doc.save().fillColor(MUTE).font("Helvetica").fontSize(7.5).text(`Page ${i + 1} of ${range.count}`, PAGE.m, PAGE.h - PAGE.m - 12, { width, align: "right", lineBreak: false }).restore();
    doc.save().fillColor(MUTE).font("Helvetica").fontSize(7.5).text("Bobcat Contracting LLC  ·  Payroll", PAGE.m, PAGE.h - PAGE.m - 12, { width, align: "left", lineBreak: false }).restore();
  }
  return doc;
}
