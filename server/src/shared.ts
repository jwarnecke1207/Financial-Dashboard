/* Small things many files need, kept in one place: each used to be copied into up to 20 files (efficiency audit, 2026-11-10). */
import fs from "fs";
import path from "path";

/** An error that answers with its HTTP status: 400 bad input, 403 not allowed, 404 not found, 409 conflict. */
export class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

/** A date (YYYY-MM-DD) plus or minus whole days. */
export const addDays = (iso: string, n: number) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

/** The company logo for the PDFs (web/logo.png), wherever the code runs from (src/ in testing, dist/ on the server). */
export const LOGO = [path.join(__dirname, "../web/logo.png"), path.join(__dirname, "../../web/logo.png"), path.join(process.cwd(), "web/logo.png")].find((p) => fs.existsSync(p));
