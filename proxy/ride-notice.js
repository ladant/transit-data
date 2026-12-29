// Upozornění sledované jízdy: KDY a CO se hlásí. Stejné pro server (Web Push) i mobil (místní upozornění, když
// push neběží, a vibrace v aplikaci). Fáze a časy počítá proxy/ride.js (rideState).
//
// Méně je víc (docs/PLAN.md 13.8, 13.10): iPhone neumí notifikaci tiše přepsat, každý push je nová s vibrací. Proto se
// hlásí jen to, kde musí člověk něco udělat; zpoždění, „za 20 min“, „připrav se“ a kde vůz je ukazuje karta v aplikaci.
//   cancel    spoj je zrušený nebo v mé zastávce nestaví
//   ends      spoj nedojede do mého výstupu, končí dřív · skips = můj výstup jen vynechá
//   gap       uprostřed mé trasy je zrušený úsek (dvě a víc zastávek za sebou)
//   back      předtím ohlášené zrušení neplatí (až když to vydrží BACK_MS, ať se při výpadku dat nestřídají)
//   soon      lead.soon min před odjezdem (ne na přestupu – kolej už byla ve „Vystup teď“)
//   platform  změna koleje / nástupiště nejvýš PLATFORM_S před odjezdem
//   risk      jednou, ještě ve voze: navazující spoj nejspíš nestihnu
//   next      příští zastávka vystupuješ · exit = vystup teď (u cesty i kam dál)
// Nic, co se netýká úseku, kterým jedu.
import { normalizeLead } from './lead.js';

export const LANGS = ['cs', 'en', 'fr', 'nl', 'de'];
export const VIBRATE = { leave: [400, 150, 400, 150, 600], next: [400, 150, 400, 150, 600], exit: [800, 200, 800, 200, 800, 200, 1200], soon: [400, 150, 400], cancel: [400, 150, 400], platform: [400, 150, 400, 150, 400] };
const LEAVE_SPARE_MIN = 3;

// Jak dlouho má upozornění smysl doručit (s): po návratu signálu nesmí přijít staré „Vystup teď“
export const ttlOf = (type) => (type === 'exit' ? 90 : type === 'next' ? 180 : 600);

// Kolej / nástupiště k porovnání: „7 “ a „7“ je totéž, „7J“ a „7j“ taky
// „Hasselt Station perron 16“ (De Lijn má nástupiště i v názvu, u nás stojí vedle v rámečku) → název a nástupiště
const PERRON = /\s+(?:perron|quai|spoor)\s+([A-Za-z0-9]{1,3})$/i;
export const bareName = (name) => String(name ?? '').replace(PERRON, '');
export const namePlat = (name) => PERRON.exec(String(name ?? ''))?.[1] ?? null;

export const normPlat = (p) => (p == null || String(p).trim() === '' ? null : String(p).trim().toUpperCase());
// Táž kolej zapsaná různě podrobně není změna: „2“ × „2/2“ (nástupiště/kolej, Správa železnic), „5“ × „5S“ (sever/jih, PID).
// 29. 12. v Havlíčkově Brodě karta kvůli tomu blikala mezi „kolej 2“ a „změna koleje“.
export function samePlat(a, b) {
  const [x, y] = [normPlat(a), normPlat(b)];
  if (!x || !y || x === y) return x === y;
  const [s, l] = x.length < y.length ? [x, y] : [y, x];
  return (l.includes('/') && !s.includes('/') && l.split('/').includes(s)) || (/^\d+$/.test(s) && (l === `${s}S` || l === `${s}J`));
}
const PLATFORM_S = 10 * 60;
const BACK_MS = 2 * 60_000;

const W = {
  cs: { leave: (n, to) => `Vyraz: ${n} min pěšky na ${to}`, gap: (a, b) => `Nejede mezi ${a} a ${b}`, dep: 'Odjezd', nast: 'nást. ', track: 'kolej', plat: 'nástupiště', tt: 'dle JŘ', inMin: (m) => `za ${m} min`, now: 'teď', chgTrack: 'Změna koleje', chgPlat: 'Změna nástupiště', inst: 'místo', next: 'Příští vystupuješ', exit: 'Vystup teď', xfer: 'Přestup', have: (m) => `máš ${m} min`, only: (m) => `máš jen ${m} min`, miss: 'nestihneš', then: 'Dál', or: 'nebo', holds: 'má počkat', mayHold: 'možná počká', noHold: 'nepočká', risk: 'Přestup ohrožený',
    kind: { tram: 'tramvaj', bus: 'bus', trolleybus: 'trolejbus', train: 'vlak', metro: 'metro', ferry: 'přívoz', funicular: 'lanovka' },
    accus: { funicular: 'lanovku' }, xferTo: (k) => `Přestup na ${k}`,
    ends: 'Končí v', notTo: 'Nejede do', off: 'Vystup v', skips: 'Nestaví v', early: 'Vystup už v', late: 'Vystup až v', cancel: 'Zrušeno', run: 'Další', back: 'Zase jede' },
  en: { leave: (n, to) => `Leave now: ${n} min walk to ${to}`, gap: (a, b) => `Not running between ${a} and ${b}`, dep: 'Leaves', nast: 'platf. ', track: 'platform', plat: 'stop', tt: 'per timetable', inMin: (m) => `in ${m} min`, now: 'now', chgTrack: 'Platform change', chgPlat: 'Stop change', inst: 'instead of', next: 'Get off next', exit: 'Get off now', xfer: 'Change', have: (m) => `you have ${m} min`, only: (m) => `only ${m} min`, miss: 'you will miss it', then: 'Then', or: 'or', holds: 'should wait for you', mayHold: 'may wait', noHold: 'will not wait', risk: 'Connection at risk',
    kind: { tram: 'tram', bus: 'bus', trolleybus: 'trolleybus', train: 'train', metro: 'metro', ferry: 'ferry', funicular: 'funicular' },
    xferTo: (k) => `Change to ${k}`,
    ends: 'Ends at', notTo: 'Does not go to', off: 'Get off at', skips: 'Does not stop at', early: 'Get off already at', late: 'Get off later at', cancel: 'Cancelled', run: 'Next', back: 'Running again' },
  fr: { leave: (n, to) => `Partez : ${n} min à pied jusqu’à ${to}`, gap: (a, b) => `Ne circule pas entre ${a} et ${b}`, dep: 'Départ', nast: 'quai ', track: 'voie', plat: 'quai', tt: 'selon horaire', inMin: (m) => `dans ${m} min`, now: 'maintenant', chgTrack: 'Changement de voie', chgPlat: 'Changement de quai', inst: 'au lieu de', next: 'Prochain arrêt, descendez', exit: 'Descendez', xfer: 'Correspondance', have: (m) => `vous avez ${m} min`, only: (m) => `seulement ${m} min`, miss: 'manquée', then: 'Puis', or: 'ou', holds: 'devrait attendre', mayHold: 'attendra peut-être', noHold: 'n’attendra pas', risk: 'Correspondance menacée',
    kind: { tram: 'tram', bus: 'bus', trolleybus: 'trolleybus', train: 'train', metro: 'métro', ferry: 'bateau', funicular: 'funiculaire' },
    xferTo: (k) => `Correspondance ${k}`,
    ends: 'Terminus à', notTo: 'Ne va pas jusqu’à', off: 'Descendez à', skips: 'Ne s’arrête pas à', early: 'Descendez déjà à', late: 'Descendez plus loin à', cancel: 'Supprimé', run: 'Prochain', back: 'Circule à nouveau' },
  nl: { leave: (n, to) => `Vertrek nu: ${n} min lopen naar ${to}`, gap: (a, b) => `Rijdt niet tussen ${a} en ${b}`, dep: 'Vertrek', nast: 'perron ', track: 'spoor', plat: 'perron', tt: 'volgens dienstreg.', inMin: (m) => `over ${m} min`, now: 'nu', chgTrack: 'Spoorwijziging', chgPlat: 'Perronwijziging', inst: 'i.p.v.', next: 'Volgende halte uitstappen', exit: 'Stap nu uit', xfer: 'Overstap', have: (m) => `je hebt ${m} min`, only: (m) => `slechts ${m} min`, miss: 'je mist hem', then: 'Verder', or: 'of', holds: 'wacht normaal', mayHold: 'wacht misschien', noHold: 'wacht niet', risk: 'Aansluiting onzeker',
    kind: { tram: 'tram', bus: 'bus', trolleybus: 'trolleybus', train: 'trein', metro: 'metro', ferry: 'veerboot', funicular: 'kabelbaan' },
    xferTo: (k) => `Overstap op ${k}`,
    ends: 'Eindigt in', notTo: 'Rijdt niet tot', off: 'Stap uit in', skips: 'Stopt niet in', early: 'Stap al uit in', late: 'Stap later uit in', cancel: 'Afgeschaft', run: 'Volgende', back: 'Rijdt weer' },
  de: { leave: (n, to) => `Losgehen: ${n} Min zu Fuß bis ${to}`, gap: (a, b) => `Fährt nicht zwischen ${a} und ${b}`, dep: 'Abfahrt', nast: 'Gl. ', track: 'Gleis', plat: 'Steig', tt: 'laut Fahrplan', inMin: (m) => `in ${m} Min`, now: 'jetzt', chgTrack: 'Gleiswechsel', chgPlat: 'Steigwechsel', inst: 'statt', next: 'Als Nächstes aussteigen', exit: 'Jetzt aussteigen', xfer: 'Umstieg', have: (m) => `du hast ${m} Min`, only: (m) => `nur ${m} Min`, miss: 'verpasst', then: 'Weiter', or: 'oder', holds: 'soll warten', mayHold: 'wartet vielleicht', noHold: 'wartet nicht', risk: 'Anschluss gefährdet',
    kind: { tram: 'Tram', bus: 'Bus', trolleybus: 'O-Bus', train: 'Zug', metro: 'U-Bahn', ferry: 'Fähre', funicular: 'Seilbahn' },
    xferTo: (k) => `Umstieg: ${k}`,
    ends: 'Endet in', notTo: 'Fährt nicht bis', off: 'Steig aus in', skips: 'Hält nicht in', early: 'Steig schon aus in', late: 'Steig erst aus in', cancel: 'Fällt aus', run: 'Nächste', back: 'Fährt wieder' },
};

const mode = (type) => (/^metro/.test(type ?? '') ? 'metro' : type);
// „Přestup na bus“, když se mění druh dopravy (jiné nástupiště bývá i jiné místo); jinak null
export const xferToText = (lang, from, to) => {
  const w = W[lang] ?? W.cs;
  return from && to && mode(from) !== mode(to) && w.kind[mode(to)] ? w.xferTo(w.accus?.[mode(to)] ?? w.kind[mode(to)]) : null;
};

// Text o odjezdu: čas, nástupiště / kolej (když je v datech) a až nakonec zastávka, aby se případně ořízla ona.
export const depLine = (lang, v) => `${W[lang].dep} ${v.time}${v.platform ? ` · ${W[lang].nast}${v.platform}` : ''}${v.stop ? ` · ${v.stop}` : ''}`;

/**
 * Co se má teď ohlásit. sent = co už odešlo (upravuje se, volající ho drží s jízdou), lead = časy předem.
 * ctx = { stay: z téhle jízdy se nevystupuje, vůz pokračuje jako další spoj cesty, xfer: na tenhle spoj přestupuju, alt: jiná z možností téhož přestupu jede, minXfer,
 *         next: navazující spoje [{ line, headsign, type, platform, dep (ms), have (min na přestup), canceled }] }
 * Vrací [{ type, ... }] – typ a čísla; texty dělá noticeFor.
 */
export function rideNotices(ride, st, sent, now, leadIn, ctx = {}) {
  const lead = normalizeLead(leadIn);
  const out = [];
  if (!st || st.phase === 'done') return out;
  const once = (type, extra = {}) => { if (!sent[type]) { sent[type] = 1; out.push({ type, ...extra }); } };
  // zrušený spoj; před nástupem i když v mé zastávce nestaví nebo dál než do ní nejede (po nástupu už má zastávka nevadí)
  const waiting = st.phase === 'before' || st.phase === 'arriving' || st.phase === 'boarding';
  const off = st.phase === 'canceled' || Boolean(waiting && (st.stops[st.mine]?.skipped || st.lost));
  if (off || st.canceled) {
    sent.okAt = 0;
    if (off && ctx.alt) { sent.cancel = 1; sent.quiet = 1; } // jede jiná z možností: stačí karta
    else { once('cancel'); sent.quiet = 0; }
    if (off) return out; // jinak vůz přesto jede: jednou ohlásit, výstupní výzvy chodí dál
  }
  // výstup se kvůli zrušeným zastávkám přesunul (nebo vrátil): výzvy pro něj znovu
  const sub = st.exit >= 0 && st.exit !== st.exitWant ? st.exit : null;
  if ((sent.sub ?? null) !== sub) { sent.sub = sub; sent.next = 0; sent.exit = 0; }
  if (sub !== null) {
    sent.okAt = 0;
    if (sent.subTold !== sub) {
      sent.subTold = sub;
      if (st.phase !== 'exit') out.push({ type: st.stops.slice(sub + 1).every((s) => s.skipped) ? 'ends' : 'skips' });
    }
  }
  // ohlášené zrušení neplatí
  if (sub === null && !st.canceled && (sent.cancel || sent.subTold != null)) {
    if (!sent.okAt) sent.okAt = now;
    else if (now - sent.okAt >= BACK_MS) {
      if (!sent.quiet && (waiting || st.phase === 'riding')) out.push({ type: 'back' });
      sent.cancel = 0; sent.quiet = 0; sent.subTold = null; sent.okAt = 0;
    }
  }
  // souvislý zrušený úsek uprostřed mé trasy: tím vozem nejspíš nedojedu
  const hole = sub === null ? gapOf(st) : null;
  if (hole && sent.gap !== `${hole.a}-${hole.b}`) { sent.gap = `${hole.a}-${hole.b}`; out.push({ type: 'gap', ...hole }); }
  const board = st.stops[st.mine];
  const departIn = ((board.eta ?? board.sched) - now) / 1000;
  if (st.phase === 'before' || st.phase === 'arriving') {
    // kolej: výchozí je ta z připnutí (ride.platform), pak každá další živě hlášená; dřív než 10 min předem ji jen
    // ukáže karta. První přidělení dřív neznámé koleje není změna.
    const known = sent.plat !== undefined ? sent.plat : normPlat(ride.platform);
    // potvrzená plánovaná (platformOk) po změně = návrat na původní: taky změna
    const plat = board.platformLive || board.platformOk ? normPlat(board.platform) : null;
    if (plat && plat !== known) {
      if (known && !samePlat(plat, known) && departIn <= PLATFORM_S) out.push({ type: 'platform', from: known, to: plat });
      sent.plat = plat;
    } else if (sent.plat === undefined) sent.plat = known;
    // pěšky na zastávku: „vyraz“ s malou rezervou; „brzy jede“ pak po něm už nic neřekne
    const walk = !ctx.xfer && ride.walk ? ride.walk : null;
    if (walk && departIn > 0 && departIn <= (walk.min + LEAVE_SPARE_MIN) * 60) once('leave', { min: walk.min, to: walk.to });
    if (departIn <= lead.soon * 60 && !ctx.xfer && !(walk && walk.min + LEAVE_SPARE_MIN >= lead.soon)) once('soon', { min: Math.max(1, Math.round(departIn / 60)) });
    return out;
  }
  if (st.stale) return out; // nevíme, kde vůz je: nic nového
  if (ctx.stay && sub === null) return out; // „vystup“ ani „nestihneš přestup“ tu neplatí
  // po nástupu jen výstupní výzvy, každá jednou, a ohrožený přestup (průběžný stav a „Připrav se“ ukazuje aplikace)
  if (st.phase === 'exit') { sent.next = 1; once('exit'); return out; }
  const go = (ctx.next ?? []).filter((n) => !n.canceled && Number.isFinite(n.have));
  if (sub === null && st.live && go.length && go.every((n) => n.have < (ctx.minXfer ?? 5)) && ['riding', 'prepare', 'next'].includes(st.phase)) once('risk');
  if (st.phase === 'next') once('next');
  return out;
}

export const clock = (ms, tz) => new Date(ms).toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit', timeZone: tz });
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
// Dvě a víc vynechaných zastávek za sebou mezi mým nástupem a výstupem: { a, b } = poslední obsluhovaná před a první za
function gapOf(st) {
  const end = st.exit >= 0 ? st.exit : st.stops.length - 1;
  for (let i = st.mine + 1; i < end; i++) {
    if (!st.stops[i].skipped) continue;
    let b = i;
    while (b <= end && st.stops[b].skipped) b++;
    if (b - i >= 2 && b <= end && !(st.pos > i - 1)) return { a: i - 1, b };
    i = b;
  }
  return null;
}
const onTrack = (type) => !/^(tram|bus|trolleybus|ferry|funicular)/.test(type ?? '');

/**
 * Hotová notifikace (stejná pro server i mobil): { title, body, tag, alert, status, vibrate }.
 * Nadpis = co dělat a kde (vejde se na hodinky), text = čas se zpožděním a další krok, kolej na začátku.
 * ride = { id, line, headsign, type }, st = rideState, e = událost z rideNotices (cancel smí mít run = čas dalšího spoje,
 * cancel, ends, gap a risk opt = { t, line, type, platform } = náhrada),
 * next = navazující spoje jako v rideNotices.
 */
export function noticeFor(lang, ride, st, e, { tz = 'Europe/Prague', next = [] } = {}) {
  const w = W[lang] ?? W.cs;
  const board = st.stops[st.mine];
  const ex = st.exit >= 0 ? st.stops[st.exit] : null;
  const want = st.exitWant >= 0 ? st.stops[st.exitWant] : null;
  const base = { tag: `ride:${ride.id}`, alert: true, status: false, vibrate: VIBRATE[e.type] ?? VIBRATE.cancel };
  const plat = (type, p) => (p && !/^metro/.test(type ?? '') ? `${onTrack(type) ? w.track : w.plat} ${p}` : '');
  // skutečný čas a v závorce řád a rozdíl: „11:46 (11:43+3)“ – stejně ve všech upozorněních a ve všech jazycích.
  // Samotné „(+3)“ u času šlo číst jako „ještě přičíst“. Minuty jako na kartě (rozdíl toho, co ukazují hodiny)
  const at = (t, sched) => {
    const d = Number.isFinite(sched) ? Math.floor(t / 60_000) - Math.floor(sched / 60_000) : 0;
    return `${clock(t, tz)}${d ? ` (${clock(sched, tz)}${d > 0 ? '+' : '−'}${Math.abs(d)})` : ''}`;
  };
  // „≈“ = náš odhad z polohy telefonu, ne hlášení dopravce
  const time = (s, live = st.live) => (live ? `${s.approx ? '≈' : ''}${at(s.eta ?? s.sched, s.sched)}` : `${clock(s.eta ?? s.sched, tz)} · ${w.tt}`);
  const name = bareName;
  const kind = (type) => w.kind[mode(type)] ?? '';
  const ride1 = (n, bare = false) => join([bare ? '' : kind(n.type), `${n.line} ${at(n.dep, n.sched)}`], ' ');
  const what = `${ride.line} → ${ride.headsign}`;
  const join = (list, sep = ' · ') => list.filter(Boolean).join(sep);
  const leg = (n, bare) => join([plat(n.type, n.platform), ride1(n, bare)]);
  // nestíhám: počká na mě? (proxy/connection-wait.js)
  const missed = (n) => (n.hold === 'yes' ? w.holds : n.hold === 'maybe' ? w.mayHold : n.hold === 'no' ? w.noHold : w.miss);
  // náhrada, kterou server našel (e.opt): „kolej 9 S20 8:51“, v „Končí v X“ jen čas „, dál 17:43“
  const opt = e.opt ? join([plat(e.opt.type, e.opt.platform), `${e.opt.line} ${clock(e.opt.t, tz)}`], ' ') : '';
  const onward = e.opt ? `, ${w.then.toLowerCase()} ${clock(e.opt.t, tz)}` : '';
  switch (e.type) {
    case 'platform': return { ...base, title: `${onTrack(ride.type) ? w.chgTrack : w.chgPlat}: ${e.to} (${w.inst} ${e.from})`, body: `${what} · ${time(board)}` };
    case 'gap': { const a = name(st.stops[e.a].name); return { ...base, title: w.gap(a, name(st.stops[e.b].name)), body: `${w.off} ${a}${onward}` }; }
    case 'cancel': return { ...base, title: `${w.cancel}: ${what}`, body: opt ? `${w.run}: ${opt}` : e.run ? `${w.run} ${clock(e.run, tz)}` : `${w.dep} ${clock(board.sched, tz)} · ${name(board.name)}` };
    case 'ends': return { ...base, title: `${w.ends} ${name(ex.name)}`, body: `${w.notTo} ${name(want.name)}. ${w.off} ${name(ex.name)}${onward}` };
    case 'skips': return { ...base, title: `${w.skips} ${name(want.name)}`, body: `${st.exit < st.exitWant ? w.early : w.late} ${name(ex.name)}` };
    case 'back': return { ...base, title: `${w.back}: ${what}`, body: time(board) };
    case 'leave': return { ...base, title: w.leave(e.min, name(e.to)), body: `${what} · ${time(board)}` };
    case 'soon': return { ...base, title: cap(join([plat(ride.type, board.platform), `${w.inMin(e.min)} ${what}`], ': ')), body: time(board) };
    case 'risk': {
      const n = next.find((x) => !x.canceled && Number.isFinite(x.have)) ?? next[0];
      return { ...base, title: `${w.risk}: ${name(ex.name)}`, body: n ? cap(`${leg(n)} – ${n.have < 0 ? missed(n) : w.only(n.have)}${opt ? `. ${w.run}: ${opt}` : ''}`) : '' };
    }
    case 'next': return { ...base, title: `${w.next}: ${name(ex.name)}`, body: time(ex) };
    default: {
      const go = next.filter((n) => !n.canceled);
      const can = go.filter((n) => !(n.have < 0) || n.hold === 'yes'); // spoj, který má počkat, pořád platí
      const list = can.length ? can : go.slice(0, 1);
      const n = list[0];
      const body = !n ? `${w.now} · ${ride.line}`
        : list.length > 1 ? `${w.then}: ${list.slice(0, 2).map((x) => join([plat(x.type, x.platform), ride1(x)], ' ')).join(`, ${w.or} `)}`
          : `${xferToText(lang, ride.type, n.type) ?? w.xfer}: ${leg(n, Boolean(xferToText(lang, ride.type, n.type)))} → ${n.headsign}${Number.isFinite(n.have) ? ` · ${n.have < 0 ? missed(n) : w.have(n.have)}` : ''}`;
      return { ...base, title: `${w.exit}: ${name(ex.name)}`, body };
    }
  }
}
