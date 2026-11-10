import { PDFDocument, PDFName, PDFString, PDFHexString } from "pdf-lib";
import { AUDIT_ITEMS, Marks } from "./auditForm";

/*
  Reads a filled-in Daily Safety Inspection Form PDF (the fillable one): the header boxes, each item's mark (fields i01-i37: S, U or N, in
  the same order as the form) and comment (c01-c37), the job notes, signature date and the form's own score boxes. A Rev 09-2026 form has
  37 items and maps one to one. An older form (31 items) is in a different order, so its marks aren't read: the audit keeps the form's own
  numbers (observed, N/A, deviations, life-critical, score) instead. A PDF that was printed or scanned has no fields: nothing is read.
*/
const two = (n: number) => String(n).padStart(2, "0");
const iso = (s: string) => { const m = s.match(/(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})/); return m ? `${m[3].length === 2 ? "20" + m[3] : m[3]}-${two(+m[1])}-${two(+m[2])}` : ""; };
const num = (s: string) => { const n = parseFloat(String(s).replace(/[^\d.]/g, "")); return Number.isFinite(n) ? n : null; };

export async function readAuditPdf(buf: Buffer) {
  let v: Record<string, string> = {};
  try {
    const doc = await PDFDocument.load(buf, { ignoreEncryption: true, updateMetadata: false });
    for (const f of doc.getForm().getFields()) {
      const x = f.acroField.dict.lookup(PDFName.of("V"));
      v[f.getName()] = !x ? "" : x instanceof PDFName ? x.decodeText() : x instanceof PDFString || x instanceof PDFHexString ? x.decodeText() : String(x);
    }
  } catch { v = {}; }
  const itemKeys = Object.keys(v).filter((k) => /^i\d{2}$/.test(k)).sort();
  if (!Object.keys(v).length) return { found: 0, rev: "", fields: {}, items: {} as Marks, legacy: null };
  const t = (k: string) => (v[k] ?? "").replace(/\s+/g, " ").trim();
  const fields: Record<string, unknown> = {
    job_no: t("Project"), location: t("ProjectLocation"), audit_date: iso(t("Date")), inspector: t("Inspector"), crew_foreman: t("Crew"),
    foreman_emp_no: t("CrewEmpNo").replace(/\D/g, ""), crew_size: num(t("CrewSize")), entity: t("Entity"), job_notes: (v.JobNotes ?? "").trim(),
    corrected_on_site: num(t("corrected")), open_items: num(t("open")), signature: t("Signature"),
  };
  const sd = t("SigDate"), sdDate = iso(sd), sdTime = sd.replace(/^[^/\s]*[/\s]+/, "").match(/(\d{1,2}):?(\d{2})\s*([ap])?/i);
  if (sdDate) { let h = sdTime ? +sdTime[1] : 0; if (sdTime?.[3]) { h %= 12; if (/p/i.test(sdTime[3])) h += 12; } fields.completed_at = `${sdDate}T${two(Math.min(h, 23))}:${sdTime ? sdTime[2] : "00"}`; }
  for (const k of Object.keys(fields)) if (fields[k] === "" || fields[k] == null) delete fields[k];

  const items: Marks = {}, current = itemKeys.length === AUDIT_ITEMS.length;
  if (current) AUDIT_ITEMS.forEach((it, i) => {
    const r = ({ S: "sat", U: "unsat", N: "na" } as const)[t(`i${two(i + 1)}`) as "S" | "U" | "N"], c = t(`c${two(i + 1)}`);
    if (r || c) items[it.key] = { ...(r ? { r } : {}), ...(c ? { c } : {}) };
  });
  // an older form: keep the form's own numbers (and its comments, as job notes, so nothing written on it is lost)
  const legacy = current ? null : { observed: num(t("obs")), na: num(t("na")), deviations: num(t("dev")), lc_unsat: num(t("lc")), score: num(t("score")) };
  if (!current) {
    const notes = itemKeys.map((k) => t("c" + k.slice(1)) && `Item ${+k.slice(1)} (${({ S: "SAT", U: "UNSAT", N: "N/A" } as Record<string, string>)[t(k)] || "not marked"}): ${t("c" + k.slice(1))}`).filter(Boolean);
    if (notes.length) fields.job_notes = [fields.job_notes, "Comments on the form:", ...notes].filter(Boolean).join("\n");
  }
  return { found: Object.keys(fields).length + Object.keys(items).length, rev: current ? "09-2026" : `older form (${itemKeys.length} items)`, fields, items, legacy };
}
