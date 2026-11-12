import { db } from "./db";

/*
  Updates for the person who sent a permit request in. When the office (or the Document Inbox filing a city permit) moves the permit on,
  the requester gets an update: submitted to the city, permit issued, locates called in, ready to work, done, cancelled. They show on the
  superintendent's Home (Permit status) and Permit Requests, with a count on the menu, until they're marked seen. A change the requester
  made themselves doesn't alert them.
    const before = permitBefore(id); ...update the permit...; permitAlert(id, before, w.name, w.id);
*/
type Snap = { id: number; req_by_id: number | null; status: string; submitted: number; issued: number; no_permit?: number; permit_no: string; locate_no: string; reviewed: number };
const SEL = "SELECT id, req_by_id, status, submitted, issued, no_permit, permit_no, locate_no, reviewed FROM permits WHERE id = ?";
/** where a permit stands (the same stages as the pages) */
export const permitStage = (p: Snap) => p.status === "done" ? "done" : p.status === "cancelled" ? "cancelled" : !p.locate_no && p.no_permit ? "locates" : p.no_permit ? "ready" : !p.submitted && !p.issued ? "need" : !p.issued ? "city" : !p.locate_no ? "locates" : "ready";
/** the permit as it is now, before a change */
export const permitBefore = (id: number) => db.prepare(SEL).get(id) as Snap | undefined;

/** Compare the permit with how it was and tell the requester what moved. */
export function permitAlert(id: number, before: Snap | undefined, byName: string, byId?: number) {
  const after = db.prepare(SEL).get(id) as Snap | undefined;
  if (!before || !after || !after.req_by_id || after.req_by_id === byId) return;
  const said: string[] = [];
  if (after.status !== before.status) said.push(after.status === "done" ? "Done" : after.status === "cancelled" ? "Cancelled" : "Reopened");
  if (after.status === "open") {
    if (after.submitted && !before.submitted && !after.issued) said.push("Submitted to the city");
    if (after.issued && !before.issued) said.push(`Permit issued${after.permit_no ? " · " + after.permit_no : ""}`);
    else if (after.permit_no && after.permit_no !== before.permit_no) said.push(`Permit # ${after.permit_no}`);
    if (after.locate_no && after.locate_no !== before.locate_no) said.push(`Locates called in · ${after.locate_no}`);
    if (permitStage(after) === "ready" && permitStage(before) !== "ready") said.push("Ready to work");
    if (!said.length && after.reviewed && !before.reviewed) said.push("The office has it");
  }
  if (said.length) db.prepare("INSERT INTO permit_alerts (user_id, permit_id, text, by) VALUES (?, ?, ?, ?)").run(after.req_by_id, id, said.join("; "), byName);
}
