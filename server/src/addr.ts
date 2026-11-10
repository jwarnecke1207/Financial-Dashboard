/*
  Street addresses as typed in the permit and lineup sheets ("1500 Woodcreek Dr - Richardson", "2913 w boyce", "8401 Imperial Dr. - Waco").
  addrKey gives one key for the same street address however it was written (case, dots, Drive/Dr, North/N...), so a job can be
  found on another sheet or on the lineup. The city is left out of the key because it is often missing or spelled several ways.
*/
const WORD: Record<string, string> = {
  street: "st", str: "st", drive: "dr", drv: "dr", road: "rd", lane: "ln", avenue: "ave", av: "ave", boulevard: "blvd", blv: "blvd",
  trail: "trl", tr: "trl", court: "ct", circle: "cir", parkway: "pkwy", pky: "pkwy", place: "pl", highway: "hwy", terrace: "ter",
  cove: "cv", square: "sq", freeway: "fwy", expressway: "expy", north: "n", south: "s", east: "e", west: "w", mount: "mt", saint: "st",
};
/** Expiry text typed into an address or permit # ("EXPIRES: 6/30/26", "EX: 3/20"). */
export const EXPIRY = /\b(?:expires?|exp|ex)\s*[:.]?\s*(\d{1,2}[\/-]\d{1,2}(?:[\/-]\d{2,4})?)/i;

export function addrKey(street: string): string {
  return String(street || "").toLowerCase().replace(EXPIRY, " ").replace(/\([^)]*\)/g, " ").replace(/&/g, " and ").replace(/[.,#'`"]/g, " ")
    .split(/\s+/).filter(Boolean).map((t) => WORD[t] ?? t).join(" ");
}

/** "2306 Blue Creek Dr - Dallas" → street and city. With no " - " the whole text is the street. */
export function splitAddr(raw: string): { street: string; city: string } {
  const s = String(raw || "").replace(/\s+/g, " ").trim();
  const m = s.match(/^(.*\S)\s+[-–]\s*([^-–]+)$/) || s.match(/^(.*\d.*\S)\s*[-–]\s+([A-Za-z][^-–]*)$/);
  return m ? { street: m[1].trim(), city: cityName(m[2]) } : { street: s, city: "" };
}

/** One spelling per city: "Ft Worth", "Fort Worth, TX", "FTW" → "Fort Worth"; otherwise the words capitalized. */
export function cityName(raw: string): string {
  let c = String(raw || "").replace(/,?\s*(tx|texas)\.?$/i, "").replace(/\s+/g, " ").trim();
  if (/^(ft\.?|fort)\s*worth$|^ftw$/i.test(c)) return "Fort Worth";
  if (/^carroll?ton$/i.test(c)) return "Carrollton";
  if (/^grand pra(i)?rie$/i.test(c)) return "Grand Prairie";
  c = c.toLowerCase().replace(/\b[a-z]/g, (x) => x.toUpperCase());
  return c;
}
