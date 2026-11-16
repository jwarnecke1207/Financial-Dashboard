/*
  The rulebook (the owner, 2026-11-12): business rules that both the page (index.html, as window.RULES) and the server (src/rules.ts)
  use, written ONCE, here. Change a rule here and every screen, alert and heads-up follows. Don't copy a rule out of this file:
  test/rules.test.ts fails the deploy if one of these rules shows up written anywhere else.
  Plain JavaScript (no imports, no page or database access): it gets the data it needs as arguments.
*/
(function (root) {
  'use strict';
  const R = {};

  /* ---- Permits: the step a permit is at. no_permit = locates only (the leak sheet load's Locates box): no city permit stages. ---- */
  R.permitStage = p => p.status === 'done' ? 'done' : p.status === 'cancelled' ? 'cancelled'
    : !p.locate_no && p.no_permit ? 'locates' : p.no_permit ? 'ready'
    : !p.submitted && !p.issued ? 'need' : !p.issued ? 'city' : !p.locate_no ? 'locates' : 'ready';

  /* ---- Positions together (Logins): every page any gives (Change over View); the widest whose-data (every company > some companies >
     their company > their own time); "some companies" with a company position also gets their own company (ownCo); MVA only when every
     position with Incident Reports has it; held to their company only by "Only their own company" boxes = their whole employee company. ---- */
  const WIDE = { own: 0, company: 1, companies: 2, none: 3 };
  R.combinePositions = (ps, ownCo) => {
    const pages = {}, eff = p => (p.ownCo ? 'company' : p.limit);
    for (const p of ps) for (const [k, v] of Object.entries(p.pages)) if (v === 'edit' || !pages[k]) pages[k] = v;
    const limit = ps.reduce((a, p) => (WIDE[eff(p)] > WIDE[a] ? eff(p) : a), 'own');
    const companies = limit === 'companies' ? [...new Set([...ps.flatMap(p => (eff(p) === 'companies' ? p.companies : [])), ...(ps.some(p => eff(p) === 'company') && ownCo != null ? [ownCo] : [])])] : undefined;
    const withInc = ps.filter(p => p.pages.incidents), mva = !!pages.incidents && withInc.length > 0 && withInc.every(p => p.mva);
    const wholeCo = limit === 'company' && ps.filter(p => eff(p) === 'company').every(p => p.ownCo);
    return { pages, limit, ...(companies ? { companies } : {}), ...(mva ? { mva: true } : {}), ...(wholeCo ? { wholeCo: true } : {}) };
  };

  /* ---- OQs: who needs which tasks. Used by the OQ pages and by the "OQs running out for my people" heads-up (src/oqDue.ts). ---- */
  R.OQ_CUST = [['atmos', 'Atmos'], ['enterprise', 'Enterprise'], ['etc', 'ETC'], ['oneok', 'OneOK'], ['fusion', 'Fusion']];
  R.OQ_CLIENT_COL = { Atmos: 'atmos', Enterprise: 'enterprise', ETC: 'etc', OneOK: 'oneok' };
  R.OQ_CLIENT_MX = { Atmos: /atmos/i, Enterprise: /enterprise/i, ETC: /energy transfer|\betc\b/i, OneOK: /oneok/i };
  /** the customers in the order the pages show them (the workbook's columns first) */
  R.oqClientOrder = c => { const i = R.OQ_CUST.findIndex(([k]) => k === R.OQ_CLIENT_COL[c]); return i < 0 ? 99 : i; };
  /** a customer's sheet on the OQ Matrix */
  R.oqMatrixFor = (matrix, client) => { const re = R.OQ_CLIENT_MX[client] || new RegExp(client.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); return (matrix || []).find(c => re.test(c.name)) || null; };
  /** a name typed in lower case shown with capitals: "Armando carrillo jr" to Armando Carrillo Jr (de, del, la, y stay) */
  R.oqCap = n => String(n || '').replace(/(^|[\s(-])([a-z])([a-z']*)/g, (m, sp, f, r) => sp + (/^(de|del|la|las|los|y|van|von)$/.test(f + r) && sp.trim() === '' && sp ? f : f.toUpperCase()) + r);
  /* Poly works only for Atmos (the owner, 2026-11-05): anyone on the Poly list, in the Poly Distribution company, or with "Poly" in their
     position counts for Atmos alone (and the Fusion column, their Atmos F-series tasks). */
  R.oqPolyOnly = p => p.list === 'Poly' || /^poly distribution$/i.test(p.company || '') || /\bpoly\b/i.test(p.rawTitle || p.title || '');
  R.oqCustOk = (p, k) => !R.oqPolyOnly(p) || k === 'atmos' || k === 'fusion';
  R.oqFusionTask = c => /^F\d/i.test(c);
  /* Company and rank: company = theirs in Employees (not there: the Poly list is Poly Distribution, else Pipeline); rank = Employees'
     rank code where it's set, else read from their position. */
  R.OQ_RANK_CODE = { LAB: 'General Labor', GL: 'General Labor', SL: 'Skilled Labor', OP: 'Operator', FOR: 'Foreman', WR: 'Welder', WH: 'Welder Helper', SUPERINTENDENT: 'Superintendent', SUPT: 'Superintendent', DRIVER: 'Driver', DUMP: 'Driver', TD: 'Driver', STRBOSS: 'Foreman' };
  R.OQ_RANKS = ['General Labor', 'Skilled Labor', 'Operator', 'Foreman', 'Welder', 'Welder Helper', 'Superintendent', 'Driver'];
  R.oqCo = p => p.company || (p.list === 'Poly' ? 'Poly Distribution' : 'Pipeline');
  R.oqRank = p => {
    const code = String(p.rank || '').trim().toUpperCase(), c = R.OQ_RANK_CODE[code]; if (c) return c; if (code) return code;
    const t = String(p.title || p.rawTitle || '').toLowerCase();
    return /weld/.test(t) && /help/.test(t) ? 'Welder Helper' : /weld/.test(t) ? 'Welder' : /superint|supt/.test(t) ? 'Superintendent' : /foreman|straw boss/.test(t) ? 'Foreman'
      : /skilled|lv tech|journeyman/.test(t) ? 'Skilled Labor' : /general|labor|laborer|helper|firewatch|spotter|apprentice/.test(t) ? 'General Labor' : /operator|hydrovac/.test(t) ? 'Operator'
      : /driver/.test(t) ? 'Driver' : (p.title || p.rawTitle || '(no position)');
  };
  /** the usual Matrix role for a position, as a kind: General (labor, operator), Skilled (skilled, foreman; Poly's own Atmos list), Welder,
      Welder's helper, US HydroX (their company) unless they weld; superintendents, coordinators and managers none */
  R.oqRoleDefault = (list, title, company) => {
    const t = String(title || '').toLowerCase();
    return /supt|superintend|coordinator|manager/.test(t) ? '' : /weld/.test(t) && /help/.test(t) ? 'wh' : /weld/.test(t) ? 'wr' : /hydro/i.test(company || '') ? 'hx' : /skilled|foreman|\bsl\b/.test(t) ? (list === 'Poly' ? 'slp' : 'sl') : /general|labor|laborer|\bgl\b|operator|helper/.test(t) ? 'gl' : '';
  };
  /** that kind's role on a customer's Matrix (falling back when the customer has no such list: Poly skilled to Skilled, helpers and HydroX to General) */
  R.oqRoleName = (m, k) => {
    const find = re => (m.roles.find(r => re.test(r.name)) || {}).name || '';
    if (!k) return '';
    if (k === 'slp') return find(/skilled labor poly/i) || R.oqRoleName(m, 'sl');
    if (k === 'sl') return find(/skilled(?! labor poly)/i);
    if (k === 'wr') return find(/^welder$/i);
    if (k === 'wh') return find(/welder'?s? helper/i) || R.oqRoleName(m, 'gl');
    if (k === 'hx') return find(/hydrox/i) || R.oqRoleName(m, 'gl');
    return find(/general/i);
  };
  /** Atmos keeps "Bobcat|Foreman" (set before other customers came in); another customer "Enterprise|Bobcat|Foreman" */
  R.oqRoleKey = (m, list, title) => `${m.client === 'Atmos' ? '' : m.client + '|'}${list}|${String(title || '').trim()}`;
  R.oqPosKey = (m, list, title) => `${m.client}|${list}|${String(title || '').trim()}`;
  R.oqRankKey = (m, p) => `${m.client}|${R.oqCo(p)}|${R.oqRank(p)}`;
  /** T = the OQ task data (ISN exports, roles, lists ticked on the Matrix, each person's own changes); m = one customer */
  R.oqRoleOf = (T, m, p) => { const s = (T.roles || {})[R.oqRoleKey(m, p.list, p.title)]; return s != null ? s : R.oqRoleName(m, R.oqRoleDefault(p.list, p.title, p.company)); };
  /** a role's required tasks: its list on the Matrix up to the first extra group */
  R.oqReq = (m, role) => {
    const r = role && m.roles.find(x => x.name === role); if (!r) return [];
    const out = []; for (const i of r.items) { if (i.label) break; if (i.id) out.push(i.id); } return out;
  };
  /** what a person's rank (or position) requires, without their own changes: rank's list > position's list > Matrix role */
  R.oqReqBase = (T, m, p) => {
    const r = (T.rankTasks || {})[R.oqRankKey(m, p)]; if (r) return { req: r, custom: true, customFor: `${R.oqRank(p)} at ${R.oqCo(p)}` };
    const t = (T.posTasks || {})[R.oqPosKey(m, p.list, p.title)]; return t ? { req: t, custom: true, customFor: p.title || 'their position' } : { req: R.oqReq(m, R.oqRoleOf(T, m, p)), custom: false };
  };
  /** what a person must hold for a customer: their rank's (or position's) list, with their own added and taken-off tasks */
  R.oqReqFor = (T, m, p) => {
    const b = R.oqReqBase(T, m, p), o = (T.personTasks || {})[`${m.client}|${p.pkey}`]; if (!o) return b;
    const drop = new Set(o.drop || []), add = (o.add || []).filter(c => !b.req.includes(c));
    return { ...b, req: [...b.req.filter(c => !drop.has(c)), ...add], own: { add, drop: [...drop].filter(c => b.req.includes(c)), by: o.by, at: o.at } };
  };
  /** doesn't need this customer's OQs: a Superintendent unless tasks are ticked for their rank, or a rank saved with nothing ticked
      (a task added for this person counts) */
  R.oqNoneFor = (rf, p) => (rf.custom ? !rf.req.length : R.oqRank(p) === 'Superintendent') && !(rf.own && rf.own.add.length);
  /** with no customer loaded at all: only a Superintendent needs none */
  R.oqNoneAtAll = (perCustomerNone, p) => perCustomerNone.length ? perCustomerNone.every(Boolean) : R.oqRank(p) === 'Superintendent';
  /** the tasks that count toward their dates: the required ones; with no list set yet, every task */
  R.oqCounted = (req, tasks) => (req.length ? tasks.filter(([c]) => req.includes(c)) : tasks);

  /* ---- Time Entry: the days a foreman can still enter or change (the owner, 2026-11-13: "foreman (who will be entering time) can only
     submit time for that current week until 9am monday morning"): this week, Monday to Sunday, and last week until 9:00 AM Central on the
     Monday. today = the Central date (YYYY-MM-DD), hour = the Central hour (0-23). Who it holds: src/entryWindow.ts (timeHeld). ---- */
  R.entryWindow = (today, hour) => {
    const d = new Date(today + 'T12:00:00Z'), back = (d.getUTCDay() + 6) % 7, day = n => new Date(d.getTime() + n * 864e5).toISOString().slice(0, 10);
    return { from: back === 0 && hour < 9 ? day(-7) : day(-back), to: day(6 - back) };
  };
  R.entryOpen = (date, win) => date >= win.from && date <= win.to;

  if (typeof module === 'object' && module.exports) module.exports = R; else root.RULES = R;
})(typeof self !== 'undefined' ? self : this);
