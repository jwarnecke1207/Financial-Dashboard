import { db } from "./db";
import { fuzzy, lev, norm } from "./fuzzy";

/*
  The job box on the Safety forms (incident reports, daily safety audits, JSAs): every job, searched with the same fuzzy matching as
  the search bar, by job number, description (street, town, "Reagan", "regan"...) and customer. A number on its own also finds the
  job by its last part ("26" or "00026" finds 01-D01-00026), and the leak number (or PO) in the job's AFE / PO / ref box finds its job
  (the user asked 2026-11-05). Open jobs come before closed ones.
*/
export function findJobs(q: string, max = 12) {
  const nq = norm(q); if (!nq) return [];
  const rows = db.prepare("SELECT code, name, parent FROM customers").all() as unknown as { code: string; name: string; parent: string | null }[], by = new Map(rows.map((c) => [c.code, c]));
  const top = (code: string) => { let c = by.get(code); for (let i = 0; i < 6 && c?.parent && by.get(c.parent); i++) c = by.get(c.parent); return c?.name ?? ""; };
  const names = new Map(rows.map((c) => [c.code.toUpperCase(), top(c.code)])); // an area (D02) gives its customer at the top (Atmos Energy)
  const jobs = db.prepare("SELECT job_number AS n, description AS d, cust, afe, closed_at AS closed FROM jobs").all() as unknown as { n: string; d: string; cust: string | null; afe: string | null; closed: string | null }[];
  const flat = nq.replace(/\s+/g, ""); // a leak # typed with or without its dashes or spaces
  const num = /^\d+$/.test(nq) ? Number(nq) : null;
  const out: { job: string; name: string; customer: string; afe: string; closed: boolean; s: number }[] = [];
  for (const j of jobs) {
    const p = j.n.split("-"), cust = names.get((j.cust || (p.length >= 3 && /^\d+$/.test(p[0]) ? p[1] : p[0])).toUpperCase()) || "";
    const last = p[p.length - 1];
    const short = p.map((x) => x.replace(/^0+(?=\d)/, "").replace(/^([a-z]+)0+(?=\d)/i, "$1")).join(" "); // 01-D01-00026 is also "1 D1 26"
    let s = Math.max(fuzzy(q, j.n), fuzzy(q, j.d) - 2, fuzzy(q, j.n, short, j.d, cust) - 4, cust ? fuzzy(q, cust) - 12 : 0);
    if (num !== null && /^\d+$/.test(last)) s = Math.max(s, Number(last) === num ? 92 : last.endsWith(nq) ? 70 : 0);
    const afe = j.afe ? norm(j.afe).replace(/\s+/g, "") : ""; // the leak # (AFE / PO / ref)
    if (afe && flat.length >= 3) s = Math.max(s, afe === flat ? 97 : afe.includes(flat) ? 84 : 0);
    // a whole word spelled a letter off ("regan" for Reagan) beats a word that only starts like it ("Regency")
    if (s > 0 && s < 80) for (const w of nq.split(" ")) if (w.length >= 4 && norm(j.d).split(" ").some((t) => Math.abs(t.length - w.length) <= 1 && lev(w, t) <= 1)) { s += 3; break; }
    if (s > 0) out.push({ job: j.n, name: j.d, customer: cust, afe: j.afe || "", closed: !!j.closed, s: s - (j.closed ? 6 : 0) });
  }
  return out.sort((a, b) => b.s - a.s || b.job.localeCompare(a.job)).slice(0, max).map(({ s, ...j }) => j);
}
