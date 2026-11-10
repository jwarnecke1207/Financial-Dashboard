/** Usernames are first initial + last name, lowercase: Joe Warnecke -> jwarnecke. Suffixes (Jr, Sr, II...) are skipped, and a number is added if it is taken. */
const SUFFIX = new Set(["jr", "sr", "ii", "iii", "iv", "v"]);

export function baseUsername(name: string): string {
  const parts = String(name ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/['’.-]/g, "").replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean);
  while (parts.length > 1 && SUFFIX.has(parts[parts.length - 1])) parts.pop();
  if (!parts.length) return "user";
  return parts.length === 1 ? parts[0] : parts[0][0] + parts[parts.length - 1];
}

/** The username for a name that is not in `taken`; the chosen one is added to `taken`. */
export function uniqueUsername(name: string, taken: Set<string>): string {
  const base = baseUsername(name); let u = base, n = 1;
  while (taken.has(u)) u = `${base}${++n}`;
  taken.add(u);
  return u;
}
