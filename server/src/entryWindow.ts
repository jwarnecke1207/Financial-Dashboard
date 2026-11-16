import { Who } from "./access";
import { isForemanRole } from "./oqDue";
import { RULES } from "./rules";
import { HttpError } from "./shared";

/*
  When a foreman can still enter or change time (the owner, 2026-11-13: "foreman (who will be entering time) can only submit time for that
  current week until 9am monday morning"). The rule itself is the rulebook's entryWindow (web/rules.js): this week, Monday to Sunday, and last
  week until 9:00 AM Central on Monday. It holds logins whose role has "foreman" in its name, and logins with no role (their own time);
  superintendents, the office and full access aren't held. Checked on new entries, changes, deletes and 0-hour days.
*/
const CT = { timeZone: "America/Chicago" } as const;
export const centralNow = () => ({ today: new Intl.DateTimeFormat("en-CA", CT).format(new Date()), hour: Number(new Intl.DateTimeFormat("en-US", { ...CT, hour: "numeric", hourCycle: "h23" }).format(new Date())) });
/** is this login held to the entry window? */
export const timeHeld = (w: Who) => !w.full && w.limit !== "none" && (w.limit === "own" || isForemanRole(w));
const md = (d: string) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;
/** refuse any day outside the window, for a held login */
export function checkEntryDays(w: Who, dates: (string | null | undefined)[]) {
  if (!timeHeld(w)) return;
  const { today, hour } = centralNow(), win = RULES.entryWindow(today, hour);
  const bad = dates.filter((d): d is string => !!d && !RULES.entryOpen(d, win));
  if (!bad.length) return;
  const d = bad.sort()[0];
  throw new HttpError(403, d < win.from
    ? `Time for ${md(d)} is closed: each week closes at 9:00 AM Central on the Monday after. Ask your superintendent to enter or change it.`
    : `Time can only be entered for this week (${md(win.from)} to ${md(win.to)}).`);
}
