import path from "node:path";

/*
  The rulebook (web/rules.js): the business rules the page and the server share, written once. The page loads the same file as
  window.RULES. This only gives the server its types; the rules themselves live in web/rules.js (test/rules.test.ts checks they're
  not copied anywhere else).
*/
type Level = "view" | "edit";
type Pos = { pages: Record<string, Level>; limit: string; companies: number[]; mva: boolean; ownCo: boolean };
type OqRole = { name: string; items: { id?: string; desc?: string; label?: string }[] };
type OqClient = { client: string; roles: OqRole[] };
type OqPerson = { list: string; title: string; rawTitle?: string; company: string | null; rank: string | null; pkey: string };
type OqTasks = { roles?: Record<string, string>; posTasks?: Record<string, string[]>; rankTasks?: Record<string, string[]>; personTasks?: Record<string, { add?: string[]; drop?: string[]; by?: string; at?: string }> };
type ReqFor = { req: string[]; custom: boolean; customFor?: string; own?: { add: string[]; drop: string[]; by?: string; at?: string } };

/** a Per Foot weekly update's quantities and the price list (web/rules.js pfAmount) */
export type PfQty = { soil: string; pipe: { size: string; ft: number }[]; slShort?: number; slLong?: number; sl?: number; slIns?: number; plateDays?: number; tr?: number };
export type PfPrices = { pipe: Record<string, { Dirt: number | null; Rock: number | null }>; sl: { Dirt: number | null; Rock: number | null }; slIns: { Dirt: number | null; Rock: number | null }; plate: number | null; tr: number | null };
export type Rules = {
  entryWindow: (today: string, hour: number) => { from: string; to: string };
  entryOpen: (date: string, win: { from: string; to: string }) => boolean;
  TICKET_FORM: { g: string; when?: string; f: { k: string; l: string; t: string; req?: number; o?: [string, string][]; when?: string }[] }[];
  ticketFor: (company: string | null | undefined) => boolean;
  ticketWhen: (when: string | undefined, v: Record<string, unknown>, staff: boolean) => boolean;
  ticketLines: (v: Record<string, unknown>) => { g: string; rows: [string, string][] }[];
  JOB_KIND_RE: RegExp;
  jobKindCodes: (jobNumber: string, desc: string) => string[];
  isBidJob: (jobNumber: string, desc: string) => boolean;
  jobKindLess: (jobNumber: string, desc: string) => string;
  perFootTab: (jobNumber: string, desc: string) => "pf" | "nr" | null;
  PF_SIZES: string[];
  PF_SOILS: string[];
  pfAmount: (u: PfQty, p: PfPrices | null | undefined) => { items: { label: string; qty: number; unit: number | null; amount: number | null }[]; total: number; missing: string[] };
  permitStage: (p: { status?: string; locate_no?: unknown; no_permit?: unknown; submitted?: unknown; issued?: unknown }) => "done" | "cancelled" | "locates" | "ready" | "need" | "city";
  PERMIT_STAGES: [string, string][];
  PERMIT_WARN_DAYS: number;
  permitLocateOld: (p: { status?: string; locate_date?: string | null }, today: string) => boolean;
  permitExpiring: (p: { status?: string; expires?: string | null }, today: string) => boolean;
  combinePositions: (ps: Pos[], ownCo: number | null) => { pages: Record<string, Level>; limit: string; companies?: number[]; mva?: true; wholeCo?: true };
  OQ_CUST: [string, string][];
  OQ_CLIENT_COL: Record<string, string>;
  oqClientOrder: (client: string) => number;
  oqMatrixFor: <M extends { name: string }>(matrix: M[], client: string) => M | null;
  oqCap: (name: string) => string;
  oqPolyOnly: (p: OqPerson) => boolean;
  oqCustOk: (p: OqPerson, col: string) => boolean;
  oqFusionTask: (code: string) => boolean;
  oqCo: (p: OqPerson) => string;
  oqRank: (p: OqPerson) => string;
  oqReqFor: (T: OqTasks, m: OqClient, p: OqPerson) => ReqFor;
  oqNoneFor: (rf: ReqFor, p: OqPerson) => boolean;
  oqNoneAtAll: (perCustomerNone: boolean[], p: OqPerson) => boolean;
  oqCounted: <X extends [string, string]>(req: string[], tasks: X[]) => X[];
  INC_REVIEW: { division: string[]; fault: string[]; dot: string[]; eventType: string[]; cause: string[] };
  OSHA_TREATMENTS: { k: string; l: string; rec: number }[];
  OSHA_CLASSES: { k: string; l: string; rec: boolean; dart: boolean }[];
  oshaClass: (k: unknown) => { k: string; l: string; rec: boolean; dart: boolean } | null;
  oshaRule: (c: OshaCase) => { says: string; why: string[] };
  oshaGap: (c: OshaCase) => boolean;
  PIPE_LETTERS: [string, string, string][];
  pipeRank: (letter: unknown) => string | null;
  pipeLetter: (rank: unknown) => string;
  PIPE_EQUIPMENT: string[];
  HOLIDAY_HOURS: number;
  HOLIDAY_FROM: string;
  paidHolidays: (year: number | string) => { date: string; name: string }[];
  paidHoliday: (date: string) => string;
};
type OshaCase = { treatments?: string[]; died?: unknown; days_away?: unknown; days_restricted?: unknown; classification?: string | null };
// eslint-disable-next-line @typescript-eslint/no-require-imports
export const RULES = require(path.join(__dirname, "..", "web", "rules.js")) as Rules;
