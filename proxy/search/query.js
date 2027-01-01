// Jádro hledání spojení bez disku a sítě: stejné na serveru (service.js) i v telefonu (web/src/offline-worker.js).
// ready() dá připravený balík { base, net, stops, byId, platformNo, planner, index, known }, nodes() mapu uzlů aplikace
// (ID -> { s: [{ g: [ID sloupků] }] }), walkBetween metry po chodnících (telefon tabulku nemá).
import { dayStart } from './live.js';
import { nodeAt } from '../stops-pack.js';
import { exitHint, endCars } from './exit-hint.js';
import { shortTrip } from '../timetable/buckets.js';
import { tripAccess, stopAccess } from './net.js';

export const DAYS = 31; // hledat jde na 30 dní dopředu (okno začíná včerejškem)
export const BASE_CHANGE = 180; // nejkratší přestup (s), než se bude počítat podle druhu a vzdálenosti

// parametry GET /v1/search a /v1/search/legs -> dotaz; stejné čtení na serveru i v telefonu. null = chybný dotaz
export function parseQuery(params, legsToo = false) {
  const p = (k) => params.get(k);
  const time = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(p('time') ?? '');
  const ids = /^\d{1,12}(,\d{1,12}){0,39}$/; // víc uzlů = kterýkoli z nich
  if (!ids.test(p('from') ?? '') || !ids.test(p('to') ?? '') || !/^20\d{6}$/.test(p('date') ?? '') || !time) return null;
  const int = (k, min, max, def) => (p(k) === null ? def : Math.min(max, Math.max(min, Math.floor(Number(p(k))) || 0)));
  const q = { from: p('from'), to: p('to'), date: p('date'), time: time[1] * 3600 + time[2] * 60, arrive: p('arrive') === '1',
    transfers: int('transfers', 0, 7, 7), extra: int('extra', -5, 15, 0) * 60, lucky: int('lucky', 0, 99, 2), long: p('long') === '1', node: p('walk') === 'node', ...(p('wc') === '1' ? { wc: true } : {}), exact: p('exact') === '1', quick: p('quick') === '1', after: Number(p('after')) || null, before: Number(p('before')) || null };
  // od polohy: okolní stanice a chůze k nim ("id~s,…"); poloha sama se neposílá. U rozlehlého uzlu je chůze ke každému jeho
  // místu zvlášť ("id@50.0886:14.4314~s"), souřadnice jsou místa ze seznamu zastávek (pořadí míst by se mezi verzemi dat mohlo lišit).
  // end = totéž pro cíl: vybraná část uzlu („ul. Bolzanova“) má 0 s, platí jen její zastávky
  for (const key of ['near', 'end']) if (p(key)) {
    if (!/^\d{1,12}(@\d{1,2}\.\d{1,5}:\d{1,2}\.\d{1,5})?~\d{1,4}(,\d{1,12}(@\d{1,2}\.\d{1,5}:\d{1,2}\.\d{1,5})?~\d{1,4}){0,59}$/.test(p(key))) return null;
    q[key] = p(key).split(',').map((s) => {
      const [where, sec] = s.split('~'), [id, at] = where.split('@');
      return { id, sec: Number(sec), ...(at ? { at: at.split(':').map(Number) } : {}) };
    });
  }
  if (p('via')) { if (!ids.test(p('via'))) return null; q.via = p('via'); }
  // druhy dopravy, kterými uživatel jet nechce
  const skip = (p('skip') ?? '').split(',').filter((k) => ['tram', 'bus', 'trolleybus', 'train', 'metro', 'other'].includes(k));
  if (skip.length) q.skip = skip;
  // linky skryté v aplikaci
  const hide = (p('hide') ?? '').split(',').filter((k) => /^[a-z]{2,4}(:[a-z0-9-]{1,20})?:[^:]{1,12}$/.test(k)).slice(0, 100);
  if (hide.length) q.hide = hide;
  if (!legsToo) return q;
  const legs = params.getAll('leg');
  if (!legs.length || legs.length > 24 || !legs.every((s) => /^(r|w)~[^~]{1,200}(~[^~]{1,80}){3}$/.test(s))) return null;
  return { ...q, legs, i: int('i', 0, 11, 0) };
}

// parametry GET /v1/search/live -> { from, legs }; from jen určí síť (Belgie, Česko)
export function parseTimes(params) {
  const from = params.get('from') ?? '', legs = params.getAll('leg');
  if (!/^\d{1,12}(,\d{1,12}){0,39}$/.test(from) || !legs.length || legs.length > 24 || !legs.every((s) => /^r~[^~]{1,200}~[^~]{1,80}~[^~]{1,80}~\d{12,14}$/.test(s))) return null;
  return { from, legs };
}

// Číslo u českých vlaků (CZPTT) je kolej ze státního řádu, stanice ho cestujícím často vůbec neukazují – nepoužívá se.
// Kde vlak staví i podle PID, platí PID: jeho nástupiště z řádu, živé doplní server (service.js).
const PID_TRAIN = /^U\d+Z3\d\d$/;

// Stanice bez koleje: uzel aplikace nemá všechny koleje ze sítě (např. „13a“ na hlavním nádraží)
export const stationOf = (stopId) => String(stopId).replace(/:platform:.*$/, '');

// czptt stanice -> vlakové zastávky PID v témže uzlu aplikace: { ids, p }
export function railStations(nodes) {
  const out = new Map();
  for (const n of nodes) {
    const z = n.s.filter((s) => s.g.some((id) => PID_TRAIN.test(id)));
    if (!z.length) continue;
    const info = { ids: z.flatMap((s) => s.g.filter((id) => PID_TRAIN.test(id))), p: z.length === 1 ? z[0].p ?? null : null };
    for (const s of n.s) for (const id of s.g) if (id.startsWith('czptt:')) out.set(stationOf(id), info);
  }
  return out;
}

export function platformInfo(stopId, platform, pid) {
  return { platform: String(stopId).startsWith('czptt:') ? pid?.p ?? null : platform };
}

export async function askSearch(search, params, legs = false, how = undefined) {
  const q = parseQuery(params, legs);
  if (!q) return { error: 'bad_query' };
  return legs ? search.alternatives(q, how) : search.search(q, how);
}

// volby, které mění samotnou síť, mají vlastní plánovač (planner.js variant)
function plannerOf(b, q) {
  const p = q.wc ? b.planner.accessible() : b.planner;
  return q.node ? p.node() : p;
}

export function createQuery({ ready, nodes, walkBetween = () => undefined, tz, now = Date.now, liveAt = () => 0 }) {
  let bare = false; // síť bez údajů o bezbariérovosti (starší data): neznámé se bere jako vyhovující, jen se označí; telefon se podle noWc radši zeptá serveru
  const note = (run) => async (q, how) => { const out = await run(q, how); return q.wc && bare && !out.error ? { ...out, noWc: 1 } : out; };
  // ID uzlu z aplikace -> indexy zastávek balíku
  function platforms(b, nodeId) {
    const found = new Set();
    // víc uzlů („Jihlava, kterékoli nádraží“): ID oddělená čárkou
    for (const one of String(nodeId).split(',')) for (const s of nodeAt(nodes(), one)?.s ?? []) for (const id of s.g) { const i = b.byId.get(id); if (i !== undefined) found.add(i); }
    return found;
  }

  // chůze k zastávce: sloupek patří k nejbližšímu místu uzlu (na pár set metrů stačí rovina)
  function secTo(b, parts, s) {
    if (parts.length === 1 || !parts[0].at) return parts[0].sec;
    const { lat, lon } = b.stops[s], far = ({ at }) => (at ? (at[0] - lat) ** 2 + ((at[1] - lon) * 0.64) ** 2 : Infinity);
    return parts.reduce((x, y) => (far(y) < far(x) ? y : x)).sec;
  }

  // den, stanice a volby z dotazu telefonu -> dotaz plánovače
  // how = { order, signal }: přednost a zrušení pro pořadník výpočtů (turns.js na serveru)
  async function prepare(q, how) {
    const b = await ready(how);
    bare = !b.net?.tripWc;
    const from = platforms(b, q.from), to = platforms(b, q.to), via = q.via ? platforms(b, q.via) : null;
    // vybraná část cíle; když v síti žádnou zastávku nemá, platí celý uzel
    const end = q.end ? [...to].filter((s) => !secTo(b, q.end, s)) : [];
    if (end.length) { to.clear(); for (const s of end) to.add(s); }
    if (!from.size || !to.size || (via && !via.size)) return { error: 'unknown_stop' };
    const day = Math.round((Date.UTC(+q.date.slice(0, 4), +q.date.slice(4, 6) - 1, +q.date.slice(6, 8)) - Date.UTC(+b.base.slice(0, 4), +b.base.slice(4, 6) - 1, +b.base.slice(6, 8))) / 86_400_000);
    if (!(day >= 0 && day < DAYS)) return { error: 'out_of_range' };
    const midnight = dayStart(b.base, day, tz);
    const rel = (ms) => Math.round(ms / 1000 - midnight), ms = (t) => (midnight + t) * 1000;
    const query = { from: [...from.keys()], to: [...to.keys()], day, time: q.time, arriveBy: q.arrive, walkM: walkBetween(q.from, q.to), minChange: BASE_CHANGE, extra: q.extra ?? 0, lucky: q.lucky ?? 0, long: q.long ?? false, exact: q.exact ?? false, maxTransfers: q.transfers ?? 7, ...(q.skip?.length || q.hide?.length ? { exclude: { kinds: q.skip, lines: q.hide } } : {}) };

    const platformOf = (i) => b.platformNo.get(b.stops[i].id) ?? null;
    const place = (i) => ({ id: b.stops[i].id, name: b.stops[i].name, ...platformInfo(b.stops[i].id, platformOf(i), b.rail?.get(stationOf(b.stops[i].id))), lat: b.stops[i].lat, lon: b.stops[i].lon });
    const live = (g, at) => b.known.has(g) && Math.abs(at - now()) < 12 * 3_600_000;
    // úsek pro telefon; ref = čím ho telefon pošle zpátky (ID spoje a zastávek se po přestavění balíku nemění)
    // síť se čte až tady: mezi přípravou dotazu a odpovědí mohla přijít nová zpoždění (jiné vzory) a stará by je neznala
    const leg = (l, net = b.planner.net) => (l.type === 'walk'
      ? { type: 'walk', from: place(l.from), to: place(l.to), dep: ms(l.dep), arr: ms(l.arr), ref: `w~${b.stops[l.from].id}~${b.stops[l.to].id}~${ms(l.dep)}~${ms(l.arr)}` }
      : { type: 'ride', trip: net.tripIds[l.tripIndex], line: l.line?.name ?? '?', scope: l.line?.scope, kind: l.line?.kind ?? 'train', ...(l.line?.carrier ? { carrier: l.line.carrier, route: l.line.route } : {}), ...(l.line?.color ? { color: l.line.color, textColor: l.line.textColor } : {}), head: b.stops[net.patStops[net.patStart[l.pattern + 1] - 1]].name,
        from: place(l.from), to: place(l.to), dep: ms(l.dep), arr: ms(l.arr), depDelay: l.depDelay, arrDelay: l.arrDelay, live: live(l.tripIndex, ms(l.dep)),
        ref: `r~${net.tripIds[l.tripIndex]}~${b.stops[l.from].id}~${b.stops[l.to].id}~${ms(l.dep)}` });
    // co zdroj říká o bezbariérovosti jízdy: { veh, from, to }, 1 ano, 2 ne (jen zastávka), 0 neuvedeno
    const access = (l) => { const net = b.planner.net, o = { veh: tripAccess(net, l.tripIndex), from: stopAccess(net, l.from), to: stopAccess(net, l.to) }; return o; };
    // u druhé a další jízdy, kudy se k ní jde
    const conn = (c) => {
      let prev = null;
      const legs = c.legs.map((l) => {
        const out = leg(l);
        if (l.type !== 'ride') return out;
        const hint = prev && exitHint(b.stops[prev.to], b.stops[l.from]);
        const before = prev;
        prev = l;
        if (tripAccess(b.net, l.tripIndex) === 1) out.low = 1; // nízkopodlažní vůz: značka u dopravce, i bez volby
        if (q.wc) out.wc = access(l); // jen s volbou „bez schodů“
        return { ...out, ...(hint ? { hint } : {}), ...(l.lucky !== undefined ? { lucky: l.lucky } : {}), ...(l.xfer ? { xfer: l.xfer } : {}), ...(l.stay && before ? { stay: b.net.tripIds[before.tripIndex] } : {}) };
      });
      // cesta končí metrem (a případně pěšky na ulici): i tam jde často říct, kterým vozem jet
      const end = c.legs.at(-1), rides = legs.filter((l) => l.type === 'ride');
      const cars = prev && (end.type === 'walk' ? exitHint(b.stops[prev.to], b.stops[end.to])?.cars : endCars(b.stops[prev.to]));
      if (cars && rides.at(-1).kind === 'metro') rides.at(-1).cars = cars;
      rides.forEach((l, i) => { const cars = rides[i + 1]?.hint?.cars; if (cars && l.kind === 'metro') l.cars = cars; });
      return { depart: ms(c.depart), arrive: ms(c.arrive), transfers: c.transfers, legs };
    };
    // dopravci, jejichž řády na vybraný den ještě nesahají
    const short = (b.ends ?? []).filter(([, last]) => last < day).map(([name]) => name);
    return { b, query, rel, leg, conn, via: via && [...via.keys()], short };
  }

  // Poslední den, pro který mají řády obě strany (kalendář dál nepustí). Po zastávkách: někde jsou na měsíc, jinde na dva týdny.
  async function until({ from, to }) {
    const b = await ready({ order: 0 });
    if (!b.lastDay) {
      const { patStart, patStops, patTripStart, tripSvc, svcMask, nStops } = b.planner.net;
      b.lastDay = new Int8Array(nStops).fill(-1);
      for (let p = 0; p < patStart.length - 1; p++) {
        let mask = 0;
        for (let t = patTripStart[p]; t < patTripStart[p + 1]; t++) mask |= svcMask[tripSvc[t]];
        const last = 31 - Math.clz32(mask);
        for (let i = patStart[p]; i < patStart[p + 1]; i++) if (last > b.lastDay[patStops[i]]) b.lastDay[patStops[i]] = last;
      }
    }
    const sides = [from, to].filter(Boolean).map((id) => Math.max(-1, ...[...platforms(b, id)].map((s) => b.lastDay[s]))).filter((d) => d >= 0);
    if (!sides.length) return { until: null };
    const day = Date.UTC(+b.base.slice(0, 4), +b.base.slice(4, 6) - 1, +b.base.slice(6, 8)) + Math.min(...sides) * 86_400_000;
    return { until: new Date(day).toISOString().slice(0, 10) };
  }

  // q = { from, to (ID uzlů), date 'YYYYMMDD', time (s od půlnoci), arrive, transfers, extra (s), after | before (ms) }
  async function search(q, how = {}) {
    const c = await prepare(q, { order: q.quick ? 0 : 1, quick: Boolean(q.quick), ...how });
    if (c.error) return c;
    const { b, query, rel, conn } = c;
    // další stránka: později = odjezd po posledním zobrazeném, dřív = příjezd před prvním
    if (q.after) Object.assign(query, { arriveBy: false, time: rel(q.after) + 1 });
    if (q.before) Object.assign(query, { arriveBy: true, time: rel(q.before) - 1 });
    // quick = hned základní seznam (bez variant), úplná odpověď ho pak doplní; prošlá okna se nepočítají znovu
    const count = q.after || q.before ? 4 : q.quick ? 4 : 6, budget = 600; // ms: po nich rychlá odpověď nečeká na víc
    // od polohy: startem jsou zastávky okolních stanic, každá s časem chůze (jedno hledání přes všechny)
    let origin = null;
    if (q.near) {
      const access = new Map();
      origin = new Map();
      for (const id of new Set(q.near.map((n) => n.id))) {
        const parts = q.near.filter((n) => n.id === id);
        const stops = [...platforms(b, id)];
        if (stops.some((s) => query.to.includes(s))) continue;
        for (const s of stops) { const sec = secTo(b, parts, s); if (!access.has(s) || access.get(s) > sec) { access.set(s, sec); origin.set(s, id); } }
      }
      // jen vybraná část jednoho uzlu (ne poloha): délka celé cesty pěšky ze seznamu dvojic platí dál
      const chosen = q.near.every((n) => n.id === q.from) && q.near.some((n) => n.at && !n.sec);
      if (chosen && q.exact) for (const [s, sec] of [...access]) if (sec && [...access.values()].includes(0)) access.delete(s); // „jen zadané zastávky“: jen ta část
      if (access.size) Object.assign(query, { from: [...access.keys()], access, ...(chosen ? {} : { walkM: undefined }) });
      else origin = null;
    }
    const planner = plannerOf(b, q);
    const run = (one) => (c.via ? planner.via(one, c.via, { count: q.quick ? 1 : Math.min(count, 4) })
      : q.quick && !q.after && !q.before ? planner.connections(one, { count, variants: false, budget })
        : planner.connections(one, { count, dir: q.before ? 'earlier' : q.after ? 'later' : undefined }));
    const done = (connections) => ({ connections, liveAt: liveAt() || null, ...(c.short.length ? { short: c.short } : {}) });
    return done(run(query).map((found) => {
      const out = conn(found), first = origin?.get(found.legs[0].from);
      return first === undefined ? out : { ...out, walk: { id: first, sec: query.access.get(found.legs[0].from) } };
    }));
  }

  // Jiné spoje i-té jízdy cesty (q.legs = ref úseků): u každého, jestli sedí na sousední, a celá cesta po výměně
  async function alternatives(q, how = {}) {
    const c = await prepare(q, { order: 0, ...how });
    if (c.error) return c;
    const { b, query, rel, leg, conn } = c;
    const refs = q.legs.map((s) => {
      const p = s.split('~');
      if (p[0] === 'w') return { type: 'walk', from: b.byId.get(p[1]), to: b.byId.get(p[2]), dep: rel(+p[3]), arr: rel(+p[4]) };
      return { type: 'ride', tripIndex: b.index.get(shortTrip(p[1])) ?? b.index.get(p[1]), from: b.byId.get(p[2]), to: b.byId.get(p[3]), dep: rel(+p[4]) };
    });
    const bad = refs.some((r) => r.from === undefined || r.to === undefined || (r.type === 'ride' && r.tripIndex === undefined));
    const planner = plannerOf(b, q);
    const trip = bad ? null : planner.restore(query.day, refs);
    if (!trip || !(q.i >= 0 && q.i < trip.legs.filter((l) => l.type === 'ride').length)) return { error: 'gone' };
    const options = planner.alternatives(query, trip, q.i).map((o) => {
      const next = o.current && o.fits === 'ok' ? trip : planner.swap(query, trip, q.i, o);
      return { leg: leg(o), current: o.current, fits: o.fits, result: next.broken ? null : { ...conn(next), ...(next.miss ? { miss: next.miss } : {}) } };
    });
    return { options };
  }

  // Živá zpoždění jízd, které telefon zrovna ukazuje (otevřené výsledky): žádné hledání, jen časy. Pořadí jako v dotazu;
  // null = jízdu neznám (nové řády), { gone: 1 } = zrušená nebo v zastávce nestaví.
  async function times(q, how = {}) {
    const b = await ready({ order: 1, fresh: true, ...how }), midnight = dayStart(b.base, 1, tz);
    return { liveAt: liveAt() || null, legs: q.legs.map((s) => {
      const [, trip, from, to, at] = s.split('~');
      const r = { tripIndex: b.index.get(shortTrip(trip)) ?? b.index.get(trip), from: b.byId.get(from), to: b.byId.get(to), dep: Math.round(+at / 1000 - midnight) };
      if (r.tripIndex === undefined || r.from === undefined || r.to === undefined) return null;
      const l = b.planner.rideNow(1, r);
      if (!l || l === 'gone') return l && { gone: 1 };
      const dep = (midnight + l.dep) * 1000;
      return { dep, arr: (midnight + l.arr) * 1000, depDelay: l.depDelay, arrDelay: l.arrDelay, live: b.known.has(l.tripIndex) && Math.abs(dep - now()) < 12 * 3_600_000 };
    }) };
  }

  return { search: note(search), alternatives: note(alternatives), times, until };
}
