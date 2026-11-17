/* Small things many files need, kept in one place: each used to be copied into up to 20 files (efficiency audit, 2026-11-10). */
import fs from "fs";
import path from "path";

/** An error that answers with its HTTP status: 400 bad input, 403 not allowed, 404 not found, 409 conflict. */
export class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

/** A date (YYYY-MM-DD) plus or minus whole days. */
export const addDays = (iso: string, n: number) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

/** The Monday of a date's week (YYYY-MM-DD): the dashboard's weeks run Monday to Sunday. One copy (the check-up, 2026-11-17: there were six). */
export const mondayOf = (iso: string) => addDays(iso, -((new Date(iso + "T00:00:00Z").getUTCDay() + 6) % 7));

/** Today's date (YYYY-MM-DD) in Central time, the office's day, daylight time included. The server's clock is UTC, so the ISO
    date of "now" is TOMORROW from 6 or 7 PM Central on (the check-up, 2026-11-17): use this for "today" (test/rules.test.ts checks). */
export const centralToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

/** The company logo for the PDFs (web/logo.png), wherever the code runs from (src/ in testing, dist/ on the server). */
export const LOGO = [path.join(__dirname, "../web/logo.png"), path.join(__dirname, "../../web/logo.png"), path.join(process.cwd(), "web/logo.png")].find((p) => fs.existsSync(p));
