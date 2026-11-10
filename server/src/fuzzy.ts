/*
  Fuzzy matching for the search bar: how well a query matches some text, 0 (no match) to 100 (exact).
  Every word typed must match a word in the text: the same word, the start of one, part of one (3+ letters), or a word spelled a
  letter or two differently ("rodriquez" finds Rodriguez, "presten" finds Preston). The same scoring runs in the page (index.html).
*/
export const norm = (s: unknown) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
export function lev(a: string, b: string) {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) { let p = d[0]; d[0] = i; for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, p + (a[i - 1] === b[j - 1] ? 0 : 1)); p = t; } }
  return d[b.length];
}
const allowed = (n: number) => (n <= 3 ? 0 : n <= 6 ? 1 : 2);
function wordScore(q: string, words: string[]) {
  let best = 0;
  for (const t of words) {
    if (t === q) return 1;
    if (t.startsWith(q)) best = Math.max(best, 0.9);
    else if (q.length >= 3 && t.includes(q)) best = Math.max(best, 0.75);
    else if (q.length >= 4 && Math.abs(t.length - q.length) <= 2) { const d = lev(q, t); if (d <= allowed(q.length)) best = Math.max(best, 0.7 - d * 0.1); }
    if (best < 0.6 && q.length >= 5 && t.length > q.length) { const d = lev(q, t.slice(0, q.length)); if (d <= allowed(q.length) - 1 || (d === 1 && q.length >= 5)) best = Math.max(best, 0.6); }
  }
  return best;
}
export function fuzzy(query: string, ...texts: unknown[]) {
  const nq = norm(query); if (!nq) return 0;
  const nt = norm(texts.filter((t) => t != null && t !== "").join(" ")); if (!nt) return 0;
  if (nt === nq) return 100;
  const at = nt.indexOf(nq);
  if (at === 0) return 96;
  if (at > 0) return nt[at - 1] === " " ? 90 : 82;
  const qs = nq.split(" "), ws = nt.split(" ");
  let sum = 0; for (const q of qs) { const s = wordScore(q, ws); if (!s) return 0; sum += s; }
  return Math.round((sum / qs.length) * 78);
}
