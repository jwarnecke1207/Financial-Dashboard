import PDFDocument from "pdfkit";
import fs from "fs";
import path from "path";

/*
  Upcoming bids on one page (the owner, 2026-11-10: "i just want a one page print out of upcoming bids"). Letter, landscape: the open bids
  due from today on, soonest first, in bands (this week, next week, later). Each row: due day and time (and the pre-bid), job and work,
  scope / prints in hand, location, analyst, start / in service, drill bid, estimator. The type gets smaller to fit everything on the
  page; if it still can't, the last line says how many more are on the dashboard.
*/
const LOGO = [path.join(__dirname, "../web/logo.png"), path.join(__dirname, "../../web/logo.png"), path.join(process.cwd(), "web/logo.png")].find((p) => fs.existsSync(p));
const INK = "#14172b", MUTE = "#5b6170", LINE = "#d0d5dd", HEAD = "#1f2a44", BAND = "#dce4f2", RED = "#b42318", GREEN = "#1e7b3a", AMBER = "#9a5b00";
export type BidRow = {
  id: number; customer: string; name: string; work: string; location: string; analyst: string; estimator: string; bid_date: string | null; bid_time: string;
  prebid_date: string | null; prebid_time: string; has_scope: number; has_prints: number; dates: string; drill_bid: string; status: string;
};
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const md = (iso: string) => `${+iso.slice(5, 7)}/${+iso.slice(8, 10)}`;
const dayOf = (iso: string) => DOW[new Date(iso + "T12:00:00Z").getUTCDay()];
const addDays = (iso: string, n: number) => new Date(Date.parse(iso + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);

type Col = { h: string; w: number; v: (b: BidRow) => string; bold?: boolean; sub?: (b: BidRow) => string; color?: (b: BidRow) => string | undefined };

export function bidSchedulePdf(rows: BidRow[], today: string, printedAt: string): Promise<Buffer> {
  const doc = new PDFDocument({ size: "LETTER", layout: "landscape", margin: 0, info: { Title: `Upcoming Bids ${today}`, Author: "Bobcat Contracting LLC" } });
  const parts: Buffer[] = []; doc.on("data", (b: Buffer) => parts.push(b));
  const X = 30, W = doc.page.width - 60, TOP = 92, BOTTOM = doc.page.height - 40;
  const wk = addDays(today, -((new Date(today + "T12:00:00Z").getUTCDay() + 6) % 7)), wkEnd = addDays(wk, 6), nxEnd = addDays(wk, 13);
  const L = rows.filter((b) => b.status === "open" && b.bid_date && b.bid_date >= today)
    .sort((a, b) => a.bid_date!.localeCompare(b.bid_date!) || (a.bid_time || "").localeCompare(b.bid_time || ""));
  const groups = ([[`THIS WEEK  ${md(wk)} – ${md(wkEnd)}`, L.filter((b) => b.bid_date! <= wkEnd)], [`NEXT WEEK  ${md(addDays(wkEnd, 1))} – ${md(nxEnd)}`, L.filter((b) => b.bid_date! > wkEnd && b.bid_date! <= nxEnd)],
    ["LATER", L.filter((b) => b.bid_date! > nxEnd)]] as [string, BidRow[]][]).filter(([, l]) => l.length);

  const cols: Col[] = [
    { h: "Due", w: 84, bold: true, v: (b) => `${dayOf(b.bid_date!)} ${md(b.bid_date!)}`, sub: (b) => [b.bid_time, b.prebid_date && b.prebid_date >= today ? `Pre-bid ${dayOf(b.prebid_date)} ${md(b.prebid_date)}${b.prebid_time ? " " + b.prebid_time : ""}` : ""].filter(Boolean).join("\n"),
      color: (b) => (b.bid_date === today ? AMBER : undefined) },
    { h: "Job", w: 236, bold: true, v: (b) => `${b.name}${b.customer && !/^atmos/i.test(b.customer) ? ` (${b.customer})` : ""}`, sub: (b) => b.work },
    { h: "In hand", w: 62, v: (b) => [b.has_scope ? "Scope" : "No scope", b.has_prints ? "Prints" : "No prints"].join("\n"), color: (b) => (b.has_scope && b.has_prints ? GREEN : RED) },
    { h: "Location", w: 84, v: (b) => b.location },
    { h: "Analyst", w: 86, v: (b) => b.analyst },
    { h: "Start / in service", w: 80, v: (b) => b.dates },
    { h: "Drill bid", w: 50, v: (b) => b.drill_bid },
    { h: "Estimator", w: 50, v: (b) => b.estimator },
  ];

  /* the biggest type that fits everything on the page (down to 6.5 pt); past that, as many rows as fit */
  const rowH = (b: BidRow, fs: number) => Math.max(...cols.map((c) => {
    doc.font(c.bold ? "Helvetica-Bold" : "Helvetica").fontSize(fs); let h = doc.heightOfString(c.v(b) || " ", { width: c.w - 8 });
    const s = c.sub?.(b); if (s) { doc.font("Helvetica").fontSize(fs - 1); h += 1 + doc.heightOfString(s, { width: c.w - 8 }); }
    return h;
  })) + fs * 0.8;
  const need = (fs: number) => 18 + groups.reduce((t, [, l]) => t + fs + 7 + l.reduce((u, b) => u + rowH(b, fs), 0), 0);
  let fs = 9.5; while (fs > 6.5 && need(fs) > BOTTOM - TOP) fs -= 0.5;

  /* the top of the page */
  if (LOGO) { try { doc.image(LOGO, X, 26, { height: 30 }); } catch { /* the logo is optional */ } }
  doc.fillColor(INK).font("Helvetica-Bold").fontSize(20).text("Upcoming Bids", X, 26, { width: W, align: "right" });
  doc.fillColor(MUTE).font("Helvetica").fontSize(9).text(`${L.length} open bid${L.length === 1 ? "" : "s"} due from ${dayOf(today)} ${md(today)} on · printed ${printedAt}`, X, 50, { width: W, align: "right" });
  let y = TOP - 20;

  if (!L.length) {
    doc.fillColor(MUTE).font("Helvetica-Oblique").fontSize(12).text("No open bids are due from today on.", X, TOP + 10, { width: W, align: "center" });
  } else {
    doc.rect(X, y, W, 18).fill(HEAD); let cx = X;
    for (const c of cols) { doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(8.5).text(c.h, cx + 4, y + 5, { width: c.w - 8, lineBreak: false }); cx += c.w; }
    y += 18;
    let shown = 0, full = false;
    for (const [t, list] of groups) {
      if (full) break;
      const bh = fs + 7; if (y + bh + rowH(list[0], fs) > BOTTOM) { full = true; break; }
      doc.rect(X, y, W, bh).fill(BAND); doc.fillColor(HEAD).font("Helvetica-Bold").fontSize(fs).text(`${t}   (${list.length})`, X + 6, y + 3.5, { width: W - 12, lineBreak: false }); y += bh;
      list.forEach((b, i) => {
        if (full) return; const rh = rowH(b, fs);
        if (y + rh > BOTTOM) { full = true; return; }
        if (i % 2) doc.rect(X, y, W, rh).fill("#f6f7f9");
        let cx2 = X;
        for (const c of cols) {
          doc.fillColor(c.color?.(b) || INK).font(c.bold ? "Helvetica-Bold" : "Helvetica").fontSize(fs).text(c.v(b) || "", cx2 + 4, y + fs * 0.4, { width: c.w - 8 });
          const s = c.sub?.(b); if (s) doc.fillColor(MUTE).font("Helvetica").fontSize(fs - 1).text(s, cx2 + 4, doc.y + 1, { width: c.w - 8 });
          cx2 += c.w;
        }
        y += rh; doc.moveTo(X, y).lineTo(X + W, y).lineWidth(0.5).strokeColor(LINE).stroke(); shown++;
      });
    }
    if (shown < L.length) doc.fillColor(RED).font("Helvetica-Bold").fontSize(9).text(`+ ${L.length - shown} more upcoming bid${L.length - shown === 1 ? "" : "s"}: see Bids on the dashboard`, X, BOTTOM + 4, { width: W, lineBreak: false });
  }
  doc.fillColor(MUTE).font("Helvetica").fontSize(7.5).text(`Bobcat Contracting · Upcoming Bids · printed ${printedAt}`, X, doc.page.height - 22, { width: W, lineBreak: false });
  doc.end();
  return new Promise((ok) => doc.on("end", () => ok(Buffer.concat(parts))));
}
