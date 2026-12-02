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
  R.PERMIT_STAGES = [['need', 'Permit needed'], ['city', 'Waiting on city'], ['locates', 'Needs locates'], ['ready', 'Ready to work'], ['done', 'Done'], ['cancelled', 'Cancelled']]; // the steps' words, in order
  R.permitStage = p => p.status === 'done' ? 'done' : p.status === 'cancelled' ? 'cancelled'
    : !p.locate_no && p.no_permit ? 'locates' : p.no_permit ? 'ready'
    : !p.submitted && !p.issued ? 'need' : !p.issued ? 'city' : !p.locate_no ? 'locates' : 'ready';

  /* ---- Permits that need a look (the check-up, 2026-11-17: written on the page and the server both): an open permit whose locate is more
     than 14 days old (stale before work starts), and one that expires within 14 days or already has. today = the office's day, YYYY-MM-DD. ---- */
  R.PERMIT_WARN_DAYS = 14;
  const dayPlus = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  R.permitLocateOld = (p, today) => p.status === 'open' && !!p.locate_date && p.locate_date < dayPlus(today, -R.PERMIT_WARN_DAYS);
  R.permitExpiring = (p, today) => p.status === 'open' && !!p.expires && p.expires <= dayPlus(today, R.PERMIT_WARN_DAYS);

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


  /* ---- Field ticket (Time Entry; the owner, 2026-11-13; printed for Download reports, 2026-11-16): the form, written once for the page
     (TK_GROUPS), the ticket's panel and its PDF (src/ticketPdf.ts). Edit this list to change the form. Each field: k = saved name, l = label,
     t = text|num|time|yn|radio|check, req = must be answered, o = the choices, w = box width; when (a group or a field) = show only when:
     'leak' (a regular leak or Grade 1), 'reg' (a regular leak), 'staff' (not an employee login), 'yes:<k>' (that question answered Yes). ---- */
  R.TICKET_FORM = [
    { g: 'Ticket', f: [
      { k: 'workType', l: 'Type of work', t: 'radio', req: 1, wide: 1, o: [['regular', 'Regular leak'], ['grade1', 'Grade 1'], ['other', 'Laying sod / cleanup / other work']] },
      { k: 'foreman', l: 'Foreman', t: 'text', req: 1 },
      { k: 'supervisor', l: 'Supervisor', t: 'text', req: 1 },
      { k: 'address', l: 'Address', t: 'text', req: 1, wide: 1 },
      { k: 'leakNo', l: 'Leak #', t: 'text', req: 1, when: 'leak', w: '0 1 160px' },
      { k: 'projectNo', l: 'Project #', t: 'text', req: 1, w: '0 1 160px' }] },
    { g: 'Grade 1', when: 'reg', f: [
      { k: 'calledOff', l: 'Crew called off the leak to go to Grade 1?', t: 'yn', req: 1 },
      { k: 'calledOffTime', l: 'Time crew was called off', t: 'time', req: 1, when: 'yes:calledOff' },
      { k: 'turnedG1', l: 'Leak turned into Grade 1?', t: 'yn', req: 1 },
      { k: 'turnedG1Time', l: 'Time leak turned into Grade 1', t: 'time', req: 1, when: 'yes:turnedG1' }] },
    { g: 'Regular leak', when: 'reg', f: [
      { k: 'leakLocated', l: 'Leak located?', t: 'yn', req: 1 },
      { k: 'locateTime', l: 'Time to locate (hours)', t: 'num', req: 1, when: 'yes:leakLocated' },
      { k: 'locateMH', l: 'Man-hours (MH)', t: 'num', req: 1, when: 'yes:leakLocated' },
      { k: 'leakType', l: 'Type of leak', t: 'radio', req: 1, o: [['main', 'Main'], ['service', 'Service']] },
      { k: 'pipeType', l: 'Pipe type', t: 'radio', req: 1, o: [['steel', 'Steel'], ['poly', 'Poly']] }] },
    { g: 'Type of replacement (quantities, leave blank if none)', when: 'reg', f: [
      { k: 'shortSide', l: 'Short side', t: 'num' }, { k: 'longSide', l: 'Long side', t: 'num' },
      { k: 'insert', l: 'Insert', t: 'num' }, { k: 'retirement', l: 'Retirement', t: 'num' }] },
    { g: 'Job conditions', when: 'reg', f: [
      { k: 'sectionOut', l: 'Section out main or any other means of repair?', t: 'yn', req: 1 },
      { k: 'haulOff', l: 'Excessive haul off?', t: 'yn', req: 1 },
      { k: 'restoration', l: 'Excessive restoration?', t: 'yn', req: 1 },
      { k: 'restorationMH', l: 'Restoration time (MH)', t: 'num', req: 1, when: 'yes:restoration' },
      { k: 'paving', l: 'Downtown area with extensive paving?', t: 'yn', req: 1 },
      { k: 'traffic', l: 'Increased traffic control?', t: 'yn', req: 1 },
      { k: 'vac', l: 'Vac truck used?', t: 'yn', req: 1 },
      { k: 'rock', l: 'Rock found in bellhole?', t: 'yn', req: 1 },
      { k: 'plates', l: 'Street plates used?', t: 'yn', req: 1 },
      { k: 'platesQty', l: 'Street plates quantity', t: 'num', req: 1, when: 'yes:plates' },
      { k: 'bellholes', l: 'Number of bellholes', t: 'num', req: 1 },
      { k: 'repairDone', l: 'Leak repair completed?', t: 'yn', req: 1 }] },
    { g: 'Downtime due to Atmos (optional)', when: 'leak', f: [
      { k: 'dt1s', l: 'Downtime 1 start', t: 'time' }, { k: 'dt1e', l: 'Downtime 1 end', t: 'time' },
      { k: 'dt2s', l: 'Downtime 2 start', t: 'time' }, { k: 'dt2e', l: 'Downtime 2 end', t: 'time' },
      { k: 'dt3s', l: 'Downtime 3 start', t: 'time' }, { k: 'dt3e', l: 'Downtime 3 end', t: 'time' }] },
    { g: 'Adders used (quantities, leave blank if none)', when: 'reg', f: [
      { k: 'noBlow', l: 'NoBlowKit', t: 'num' }, { k: 'stop24', l: '2"-4" short stop', t: 'num' }, { k: 'stop6', l: '6"+ short stop', t: 'num' }] },
    { g: 'Welder', when: 'reg', f: [
      { k: 'welder', l: 'Welder used?', t: 'yn', req: 1 },
      { k: 'welderWho', l: 'Welder was', t: 'radio', req: 1, when: 'yes:welder', o: [['bobcat', 'Bobcat welder'], ['subbed', 'Subbed out welder']] },
      { k: 'welderMH', l: 'Welder time (MH, hourly rate)', t: 'num', req: 1, when: 'yes:welder' },
      { k: 'welderCount', l: 'How many welders', t: 'num', when: 'yes:welder' }] },
    { g: 'Bore', when: 'reg', f: [
      { k: 'bore', l: 'Bore used?', t: 'yn', req: 1 },
      { k: 'boreSoil', l: 'Soil type', t: 'radio', req: 1, when: 'yes:bore', o: [['dirt', 'Dirt'], ['rock', 'Rock']] },
      { k: 'boreSize', l: 'Bore size (inches)', t: 'num', req: 1, when: 'yes:bore' },
      { k: 'boreFt', l: 'Bore footage (ft)', t: 'num', req: 1, when: 'yes:bore' },
      { k: 'boreUnder50', l: 'Bore footage less than 50 ft?', t: 'yn', req: 1, when: 'yes:bore' }] },
    { g: '3rd party support', f: [
      { k: 'third', l: '3rd party support used?', t: 'yn', req: 1 },
      { k: 'thirdWho', l: 'Who', t: 'text', req: 1, when: 'yes:third' },
      { k: 'thirdTypes', l: 'Support types', t: 'text', req: 1, when: 'yes:third' }] },
    { g: 'Superintendent use only', when: 'staff', f: [
      { k: 'unitRates', l: 'Unit rates', t: 'check' }, { k: 'superMH', l: 'Man-hours (MH)', t: 'num' }] },
    { g: 'Sign-off', f: [
      { k: 'fccName', l: 'FCC name', t: 'text', req: 1 }] },
  ];
  /** is a group or field with this `when` shown, for these answers (staff: not an employee login) */
  /* ---- Which jobs take the leak repair field ticket (the owner, 2026-11-17: "the poly division and pipeline division do not share a lineup,
     jobs, or invoice format"): it's Poly's leak form, so a Pipeline job never asks for it; every other company's jobs still do.
     company = the job's company name. Time Entry (the page) and the server's time check both ask this. ---- */
  R.ticketFor = company => !/^pipeline$/i.test(String(company || '').trim());
  R.ticketWhen = (when, v, staff) => !when || (when === 'leak' ? v.workType === 'regular' || v.workType === 'grade1' : when === 'reg' ? v.workType === 'regular'
    : when === 'staff' ? !!staff : String(when).indexOf('yes:') === 0 ? v[String(when).slice(4)] === 'yes' : true);
  /** a choice's words (radio) */
  R.ticketOpt = (f, val) => ((f.o || []).find(o => o[0] === val) || [0, val])[1];
  /** a saved ticket's answered lines, by group: what its panel and its PDF show ([{ g: heading, rows: [[label, answer]] }]) */
  R.ticketLines = v => R.TICKET_FORM.map(g => ({ g: g.g.replace(/ \(.*\)/, ''), rows: g.f.filter(f => v[f.k] != null && v[f.k] !== '').map(f =>
    [f.l, f.t === 'yn' ? (v[f.k] === 'yes' ? 'Yes' : 'No') : f.t === 'radio' ? R.ticketOpt(f, v[f.k]) : f.t === 'check' ? 'Yes' : String(v[f.k])]) })).filter(x => x.rows.length);

  /* ---- the Safety review on an incident report (the owner, 2026-11-16, Legal step 3: "fault, cause, drug test and division on incident
     reports"): the choices. Event type and cause are suggestions (other words are kept); division, fault and DOT are fixed. ---- */
  R.INC_REVIEW = {
    division: ['Distribution (Poly)', 'Pipeline', 'West Texas', 'Crane', 'Hydro X', 'E&I', 'Facilities'],
    fault: ['At-fault', 'Non-fault', 'Contributory', 'Not established', 'Not applicable'],
    dot: ['No', 'Yes', 'Potential'],
    eventType: ['MVA', 'MVA - CMV', 'MVA - Animal', 'Utility Damage - Gas', 'Utility Damage - Telecom', 'Utility Damage - Water', 'Utility Damage - Electric', 'Utility Damage - Other',
      'Property Damage - Company Asset', 'Property Damage - 3rd Party', 'Facility Damage', 'Gas Release', 'Injury', 'Electrical Contact', 'Weather', 'Other'],
    cause: ['Backing / Blind Maneuvering', 'Following Distance / Inattention', 'Struck by Third Party', 'Lane Change / Merge', 'Intersection / Failure to Yield',
      'Maneuvering - Fixed Object / Run-off Road', 'Fatigue / Fell Asleep', 'Cargo Securement', 'Mechanical Failure', 'Animal Strike', 'Weather', 'Material Handling',
      'Overhead Contact', 'Excavation Damage', 'Excavation Damage - Unmarked 3rd Party Facility', 'Excavation Damage - Facility Mismarked', 'Excavation Damage - Mechanical Equipment',
      'Mechanized Equipment in Tolerance Zone', 'Bore Path Deviation', 'Probe Rod Contact', 'Hydrovac Operations', 'Backfill Damage', 'Secondary Impact - Rock / Concrete',
      'Excavation Edge Failure', 'Pre-existing / Abandoned Facility', 'Line of Fire / Pressurised Equipment', 'Work Zone / Traffic Control', 'Subcontractor Operations',
      'Fall from Equipment Deck', 'Other'],
  };

  /* ---- OSHA recordable injuries, 29 CFR 1904.7 (Legal, the owner 2026-11-16): which treatments make an injury recordable and which are
     first aid. A case's OSHA 300 column is its most serious outcome: death, then days away, then restricted work / job transfer, then any
     treatment beyond first aid (or losing consciousness, or a significant diagnosis). First aid alone is not recordable. ---- */
  R.OSHA_TREATMENTS = [
    { k: 'sutures', l: 'Stitches, staples or skin glue', rec: 1 },
    { k: 'rx', l: 'Prescription medicine (or a prescription-strength dose)', rec: 1 },
    { k: 'splint', l: 'Rigid splint, cast or brace to keep it from moving', rec: 1 },
    { k: 'therapy', l: 'Physical therapy or chiropractic care', rec: 1 },
    { k: 'eyeRemoved', l: 'Something removed from the eye other than by rinsing or a swab', rec: 1 },
    { k: 'otherTreat', l: 'Other treatment beyond first aid (surgery, IV fluids...)', rec: 1 },
    { k: 'unconscious', l: 'Lost consciousness', rec: 1 },
    { k: 'diagnosed', l: 'Fracture, cracked rib, punctured eardrum or other significant diagnosis', rec: 1 },
    { k: 'otc', l: 'Over-the-counter medicine at normal strength', rec: 0 },
    { k: 'tetanus', l: 'Tetanus shot', rec: 0 },
    { k: 'cleaned', l: 'Wound cleaned, flushed or soaked', rec: 0 },
    { k: 'bandage', l: 'Bandages, butterfly strips or Steri-Strips', rec: 0 },
    { k: 'hotCold', l: 'Hot or cold packs', rec: 0 },
    { k: 'wrap', l: 'Elastic wrap or other non-rigid support', rec: 0 },
    { k: 'eyeRinse', l: 'Eye rinsed or eye patch', rec: 0 },
    { k: 'splinter', l: 'Splinter removed (tweezers or rinsing)', rec: 0 },
    { k: 'tests', l: 'X-rays, CT or other tests only (a test is not treatment)', rec: 0 },
    { k: 'observed', l: 'Seen by a doctor or ER for observation only', rec: 0 },
  ];
  /** the OSHA 300 columns a case can be put in (rec: counts as a recordable; dart: days away, restricted or transferred) */
  R.OSHA_CLASSES = [
    ['death', 'Death', 1, 1], ['days_away', 'Days away from work', 1, 1], ['restricted', 'Job transfer or restricted work', 1, 1],
    ['other', 'Other recordable case', 1, 0], ['first_aid', 'First aid only (not recordable)', 0, 0], ['not_work', 'Not work-related (not recordable)', 0, 0],
    ['review', 'Under review', 0, 0],
  ].map(x => ({ k: x[0], l: x[1], rec: !!x[2], dart: !!x[3] }));
  R.oshaClass = k => R.OSHA_CLASSES.find(c => c.k === k) || null;
  /** what the rule says for a case: { says: a class key ('' = not enough facts), why: [reasons] }. A case marked not work-related is left
      to the person who decided it (the rule here is about treatment, not whether it happened at work). */
  R.oshaRule = c => {
    const t = new Set(Array.isArray(c.treatments) ? c.treatments : []), why = [];
    const has = k => t.has(k), recT = R.OSHA_TREATMENTS.filter(x => x.rec && has(x.k)), faT = R.OSHA_TREATMENTS.filter(x => !x.rec && has(x.k));
    if (c.died) return { says: 'death', why: ['The employee died'] };
    if (Number(c.days_away) > 0) return { says: 'days_away', why: [Number(c.days_away) + ' day(s) away from work'] };
    if (Number(c.days_restricted) > 0) return { says: 'restricted', why: [Number(c.days_restricted) + ' day(s) of restricted work or job transfer'] };
    if (recT.length) { for (const x of recT) why.push(x.l); return { says: 'other', why }; }
    if (faT.length) { for (const x of faT) why.push(x.l); return { says: 'first_aid', why }; }
    return { says: '', why: [] };
  };
  /** the rule says recordable but the case is marked as not recordable (first aid, under review or not chosen): the gap to settle */
  R.oshaGap = c => { const r = R.oshaRule(c), cl = R.oshaClass(c.classification); return !!(r.says && R.oshaClass(r.says).rec && (!cl || (!cl.rec && cl.k !== 'not_work'))); };

  /* ---- Pipeline's daily timesheet (the owner, 2026-11-18: the paper "Daily Timesheet" the crews fill out, on Time Entry's week calendar).
     Each person's letter on the ticket is their job title on that day's time (S F O L W = Superintendent, Foreman, Operator, Laborer,
     Welder): the letter is saved as the time's rank code. A person's letter starts from their rank. The equipment list is the sheet's. ---- */
  R.PIPE_LETTERS = [['S', 'Superintendent', 'SUPT'], ['F', 'Foreman', 'FOR'], ['O', 'Operator', 'OP'], ['L', 'Laborer', 'LAB'], ['W', 'Welder', 'WR']];
  R.pipeRank = letter => (R.PIPE_LETTERS.find(x => x[0] === letter) || [])[2] || null;
  R.pipeLetter = rank => {
    const r = String(rank || '').toUpperCase();
    return ['SUPT', 'SUPERINTENDENT'].includes(r) ? 'S' : ['FOR', 'STRBOSS'].includes(r) ? 'F' : r === 'OP' ? 'O' : ['WR', 'WH'].includes(r) ? 'W' : 'L';
  };
  R.PIPE_EQUIPMENT = ['Service Truck', 'Welding Rig', 'Haul Truck', 'Truck w/ Float', 'Rubber Tire Loader', 'Backhoe', '312 Excavator', '320 Excavator',
    '325 Excavator', '330 Excavator', 'D4 Dozer', 'D6 Dozer', 'Sandblast Rig', 'Hydrotest Rig', 'Job Trailer', "16' Trailer", 'Dump Truck - 12 yd',
    'Dump Truck - 20 yd', 'Air Compressor', 'Generator', 'Vac Truck', 'Vacuum Excavator', 'Water Truck', 'Steel Wheel Roller', '84" Smooth Roller',
    'Motorgrader', 'Boom Truck', 'Light Tower', 'RTV', '4-Wheeler', '2" Air Pump', '2" - 3" Water Pump', '4" Water Pump', 'Power Washer', 'Paint Rig',
    'Welder w/ Torch Rig', 'Line Locator', 'LEL Meter', 'UT Gauge', 'Holiday Detector', 'GPS Sub-Meter', 'GPS Sub w/ LRF', 'Jack Hammer w/ Hose',
    'T-101 Tapping Mach.', '2"-12" Cold Cutters', '14"-26" Cold Cutters', '2"-12" Bev. Machine', '14"-26" Bev. Machine', '2"-12" Line Up Clamp',
    '14"-26" Line Up Clamp'];

  /* ---- Kinds of jobs (the user, 2026-11-06: "make tags in different colors for the different kinds of jobs (BID=Bid, PER FOOT=Per Foot)"): the code
     at the front of a job's description ("BID - Power Way - Midlothian", "VAC&WRO - ..."). The long codes may have no dash after them ("PER FOOT
     Griggs Ave"). The page's tags (cjKinds) and Project Management's Poly bid jobs (owner, 2026-11-19: "Please pull all of the Poly Distribution Bid
     Jobs into here ... for the jobs already being worked, it should have their Job costing info + a place for the user to enter the bid price") both
     read it here. ---- */
  R.JOB_KIND_RE = /^(PER\s+FOOT|MAN\s+HOUR|BID|HOURLY|HOUR|VAC|CPSV|WRO|RST|COG1|CO)((?:\s*&\s*(?:VAC|WRO|RST|BID|CPSV|CO))*)(?=\s*[-–]|\s*$|(?<=FOOT|BID|HOURLY|MAN\s+HOUR)\s)/i;
  R.jobKindCodes = (jobNumber, desc) => {
    const raw = String(desc || '').replace(String(jobNumber || ''), '').replace(/^[\s\-–]+/, ''), m = raw.match(R.JOB_KIND_RE);
    return m ? [...new Set((m[1] + m[2]).toUpperCase().replace(/\s+/g, ' ').split(/\s*&\s*/))] : [];
  };
  R.isBidJob = (jobNumber, desc) => R.jobKindCodes(jobNumber, desc).includes('BID');
  /** the description without the job number and its kind code ("BID - Power Way - Midlothian" -> "Power Way - Midlothian") */
  R.jobKindLess = (jobNumber, desc) => {
    let d = String(desc || '').replace(String(jobNumber || ''), '').replace(/^[\s\-–]+/, ''); const m = d.match(R.JOB_KIND_RE);
    if (m) d = d.slice(m[0].length).replace(/^[\s\-–]+/, '');
    return d.trim();
  };

  /* ---- Per Foot and Neighborhood Replacement on Poly's Project Management (the owner, 2026-11-19: "make tabs on the Poly Project Management page
     called Per Foot and Neighborhood Replacement. For the per foot jobs, they have a footage on the scope and we charge by foot of pipe laid. They
     have this weekly update template"; answers: NR in the name = Neighborhood Replacement, same prices as Per Foot). Which tab a job goes on, and a
     weekly update's billed items from a price list. The prices themselves are money: only the server hands them out (routes/perFoot.ts). ---- */
  /** 'nr' (Neighborhood Replacement: "PER FOOT - NR 401 AAE Ph. 1 - Terrell"), 'pf' (any other PER FOOT job) or null */
  R.perFootTab = (jobNumber, desc) => {
    const codes = R.jobKindCodes(jobNumber, desc), nr = /(^|[^a-z])NR(?![a-z])/i.test(R.jobKindLess(jobNumber, desc));
    if (codes.includes('PER FOOT')) return nr ? 'nr' : 'pf';
    return !codes.length && nr ? 'nr' : null;
  };
  R.PF_SIZES = ['2', '4', '6', '8', '12'];
  R.PF_SOILS = ['Dirt', 'Rock'];
  /** a weekly update's billed items. u = { soil: 'Dirt'|'Rock', pipe: [{ size, ft }], slShort, slLong, sl (the old form's plain count), slIns,
      plateDays (steel plates x days), tr }; p = the price list { pipe: { '2': { Dirt, Rock }, ... }, sl: { Dirt, Rock }, slIns: { Dirt, Rock },
      plate (a plate a day), tr }. -> { items: [{ label, qty, unit, amount }], total, missing: [items with no price yet] } */
  R.pfAmount = (u, p) => {
    const soil = u && u.soil === 'Rock' ? 'Rock' : 'Dirt', items = [], missing = [], n = v => Math.max(0, Number(v) || 0), P = p || {};
    const add = (label, qty, unit) => {
      if (!(qty > 0)) return;
      if (unit == null || unit === '' || !Number.isFinite(Number(unit))) { missing.push(label); items.push({ label, qty, unit: null, amount: null }); return; }
      items.push({ label, qty, unit: Number(unit), amount: Math.round(qty * Number(unit) * 100) / 100 });
    };
    for (const l of (u && u.pipe) || []) add(`${l.size}" pipe (${soil})`, n(l.ft), ((P.pipe || {})[l.size] || {})[soil]);
    add(`Repl SL (Short) (${soil})`, n(u && u.slShort), (P.sl || {})[soil]);
    add(`Repl SL (Long) (${soil})`, n(u && u.slLong), (P.sl || {})[soil]);
    add(`Repl SL (${soil})`, n(u && u.sl), (P.sl || {})[soil]);
    add(`Repl SL Insertion (${soil})`, n(u && u.slIns), (P.slIns || {})[soil]);
    add('Steel Plates', n(u && u.plateDays), P.plate);
    add('T&R', n(u && u.tr), P.tr);
    return { items, total: Math.round(items.reduce((a, i) => a + (i.amount || 0), 0) * 100) / 100, missing };
  };

  /* ---- Paid holidays (the owner, 2026-12-02: "recognize certain days as paid holidays. I need thanksgiving, Christmas Eve, Christmas, and New
     Years Day. On these days, it should be a rule that no matter what is entered, they get 8 hours"). The owner's answers: hourly people (not
     salaried) with time anywhere in the holiday's week (Mon-Sun) get exactly 8 holiday hours that day, whatever was typed (typed time stays saved,
     it just isn't paid that day); the 8 don't count toward the 40 for overtime; no per diem or rig pay that day; a holiday on a Saturday or Sunday
     isn't paid (not moved to Friday/Monday); from Thanksgiving 2026 on. The payroll side (who, which job, the HOL code) is routes/payroll.ts. ---- */
  R.HOLIDAY_HOURS = 8;
  R.HOLIDAY_FROM = '2026-11-26';
  /** the paid holidays in a calendar year that are paid: [{ date: 'YYYY-MM-DD', name }] (weekend ones and ones before HOLIDAY_FROM left out) */
  R.paidHolidays = year => {
    const y = Number(year), nov1 = new Date(Date.UTC(y, 10, 1)).getUTCDay(), thanks = 1 + (11 - nov1) % 7 + 21; // the 4th Thursday of November
    const pad = n => String(n).padStart(2, '0');
    return [[`${y}-01-01`, "New Year's Day"], [`${y}-11-${pad(thanks)}`, 'Thanksgiving'], [`${y}-12-24`, 'Christmas Eve'], [`${y}-12-25`, 'Christmas']]
      .filter(([d]) => { const g = new Date(d + 'T00:00:00Z').getUTCDay(); return g !== 0 && g !== 6 && d >= R.HOLIDAY_FROM; })
      .map(([date, name]) => ({ date, name }));
  };
  /** the paid holiday's name on this day ('YYYY-MM-DD'), or '' */
  R.paidHoliday = date => { const d = String(date || '').slice(0, 10), h = /^\d{4}-\d\d-\d\d$/.test(d) ? R.paidHolidays(d.slice(0, 4)).find(x => x.date === d) : null; return h ? h.name : ''; };

  if (typeof module === 'object' && module.exports) module.exports = R; else root.RULES = R;
})(typeof self !== 'undefined' ? self : this);
