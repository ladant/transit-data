// Údaje o spoji nad rámec jízdního řádu, pro detail spoje a hledání:
//  - dopravce (u koho se platí): agency.txt podle linky, u PID navíc route_sub_agencies.txt a trips.sub_agency_id
//  - vůz pokračuje jako další spoj (trips.block_id): cestující může zůstat sedět (PID to tak dokumentuje)
//  - čekání na přípoj (transfers.txt s max_waiting_time > 0, PID a JMK): navazující spoj na přípoj musí počkat,
//    když přijede nejvýš o tolik sekund později
// Výsledek: meta.operators [[název, web]], meta.routeOp (podle linky) a extras/<koš>.json:
//   { idSpoje: { o?: dopravce spoje, a?: nízkopodlažní vůz jinak než u většiny linky (meta.routeWc), c?: [[dalšíSpoj, dny, musíVystoupit?]], w?: [[zastávka, naKterýČeká, s, dny]], h?: [[zastávka, kdoNaNějČeká, s, dny]] } }
import { TRIP_BUCKETS, bucketOf, shortTrip } from '../proxy/timetable/buckets.js';

const tid = (prefix, id) => shortTrip(prefix + id); // stejné ID jako v záznamech spojů

const CONTINUE_MAX_S = 15 * 60; // delší pauza na konečné už není „zůstanu sedět“
const both = (a, b) => [...a].map((c, i) => (c === '1' && b[i] === '1' ? '1' : '0')).join('');

// table = čtečka CSV ze sestavení (build-timetable.mjs)
export function createExtras(table) {
  const operators = [];
  const opIndex = new Map();
  const routeOp = [];
  const tripOp = new Map();
  const blocks = new Map(); // blok -> [ID spoje ve zdroji]
  const access = new Map(); // spoj -> nízkopodlažní vůz: 1 ano, 2 ne (trips.wheelchair_accessible; co zdroj neříká, tu není)
  const waits = []; // [čekanýSpoj, jehoZastávka, čekajícíSpoj, jehoZastávka, s]
  const mustAlight = new Set(); // „a>b“: transfer_type 5 = na konečné se vystupuje
  const operator = (name, url) => {
    name = name?.replace(/\s*\(Data from:[^)]*\)/, '');
    if (/^(student agency|regiojet)/i.test(name ?? '')) name = 'RegioJet'; // autobusy i vlaky pod značkou, pod kterou se prodává
    if (!name) return null;
    let i = opIndex.get(name);
    if (i === undefined) opIndex.set(name, (i = operators.push([name, url || '']) - 1));
    return i;
  };

  return {
    // jeden zdroj; routeIdx = route_id -> pořadí linky, trips = spoje v okně (trip_id -> …)
    feed(prefix, files, routeIdx, trips) {
      const agencies = new Map();
      for (const a of table(files['agency.txt'], ['agency_id', 'agency_name', 'agency_url'])) agencies.set(a.agency_id, a);
      const only = agencies.size === 1 ? [...agencies.values()][0] : null;
      const subs = new Map(); // route_id -> [[sub_agency_id, dopravce]]
      for (const r of table(files['route_sub_agencies.txt'], ['route_id', 'sub_agency_id', 'sub_agency_name'])) {
        (subs.get(r.route_id) ?? subs.set(r.route_id, []).get(r.route_id)).push([r.sub_agency_id, operator(r.sub_agency_name, '')]);
      }
      for (const r of table(files['routes.txt'], ['route_id', 'agency_id'])) {
        const ri = routeIdx.get(r.route_id);
        if (ri === undefined) continue;
        const own = subs.get(r.route_id);
        const a = agencies.get(r.agency_id) ?? only;
        routeOp[ri] = own ? (own.length === 1 ? own[0][1] : null) : operator(a?.agency_name, a?.agency_url);
      }
      for (const t of table(files['trips.txt'], ['trip_id', 'route_id', 'block_id', 'sub_agency_id', 'wheelchair_accessible'])) {
        if (!trips.has(t.trip_id)) continue;
        if (t.wheelchair_accessible === '1' || t.wheelchair_accessible === '2') access.set(tid(prefix, t.trip_id), Number(t.wheelchair_accessible));
        const own = subs.get(t.route_id);
        if (own && own.length > 1) {
          const op = own.find(([sub]) => sub === t.sub_agency_id)?.[1];
          if (op != null) tripOp.set(tid(prefix, t.trip_id), op);
        }
        if (t.block_id) (blocks.get(prefix + t.block_id) ?? blocks.set(prefix + t.block_id, []).get(prefix + t.block_id)).push(tid(prefix, t.trip_id));
      }
      for (const r of table(files['transfers.txt'], ['from_stop_id', 'to_stop_id', 'transfer_type', 'from_trip_id', 'to_trip_id', 'max_waiting_time'])) {
        if (!r.from_trip_id || !r.to_trip_id || !trips.has(r.from_trip_id) || !trips.has(r.to_trip_id)) continue;
        if (r.transfer_type === '5') mustAlight.add(`${tid(prefix, r.from_trip_id)}>${tid(prefix, r.to_trip_id)}`);
        else if (Number(r.max_waiting_time) > 0) waits.push([tid(prefix, r.from_trip_id), prefix + r.from_stop_id, tid(prefix, r.to_trip_id), prefix + r.to_stop_id, Number(r.max_waiting_time)]);
      }
    },

    // po sestavení všech zdrojů; links = sloučené vlaky (spoj PID žije dál pod ID celostátního spoje)
    finish({ tripsOut, services, stops, links }) {
      const record = (id) => tripsOut[bucketOf(id)][id];
      // [[výsledné ID, dny]] spoje ze zdroje
      const resolve = (id) => {
        const rec = record(id);
        const out = rec ? [[id, services[rec[3]][1]]] : [];
        for (const [other, days] of links?.trains?.[id] ?? []) if (record(other)) out.push([other, days]);
        return out;
      };
      const extras = Array.from({ length: TRIP_BUCKETS }, () => ({}));
      const entry = (id) => (extras[bucketOf(id)][id] ??= {});

      // vlak sloučený s celostátním spojem bere dopravce z celostátního řádu, ne od PID
      for (const [id, op] of tripOp) if (record(id)) entry(id).o = op;

      // nízkopodlažní vůz: většinová hodnota linky do meta.routeWc, u spojů jen odchylky (statisíce stejných údajů by server držel v paměti)
      // vlak PID žije dál pod ID celostátního spoje, který údaj nemá: převezme ho
      for (const [id, v] of [...access]) for (const [other] of links?.trains?.[id] ?? []) if (!access.has(other)) access.set(other, v);
      const byRoute = new Map();
      for (const bucket of tripsOut) for (const id of Object.keys(bucket)) {
        const v = access.get(id) ?? 0, r = record(id)[0], e = byRoute.get(r) ?? byRoute.set(r, [[], [], []]).get(r);
        e[v].push(id);
      }
      const routeWc = [];
      for (const [r, lists] of byRoute) {
        const top = lists.reduce((best, l, v) => (l.length > lists[best].length ? v : best), 0);
        routeWc[r] = top;
        lists.forEach((l, v) => { if (v !== top) for (const id of l) entry(id).a = v; });
      }

      for (const members of blocks.values()) {
        if (members.length < 2) continue;
        const parts = members.flatMap((src) => resolve(src).map(([id, days]) => {
          const line = record(id)[4];
          return { src, id, days, start: line[0]?.[3], end: line.at(-1)?.[2], from: line[0]?.[0], to: line.at(-1)?.[0] };
        })).filter((p) => p.from).sort((a, b) => a.start - b.start);
        for (const a of parts) {
          const left = [...a.days];
          for (const b of parts) {
            if (b.id === a.id || b.start < a.end || b.start - a.end > CONTINUE_MAX_S) continue;
            if (stops[a.to]?.[2] !== stops[b.from]?.[2]) continue;
            const days = both(left.join(''), b.days);
            if (!days.includes('1')) continue;
            [...days].forEach((c, i) => { if (c === '1') left[i] = '0'; }); // každý den jen první následující
            (entry(a.id).c ??= []).push([b.id, days, ...(mustAlight.has(`${a.src}>${b.src}`) ? [1] : [])]);
          }
        }
      }

      const seen = new Set();
      for (const [fromSrc, fromStop, toSrc, toStop, max] of waits) {
        for (const [from, a] of resolve(fromSrc)) {
          for (const [to, b] of resolve(toSrc)) {
            const days = both(a, b);
            const key = `${from}|${to}|${toStop}`;
            if (!days.includes('1') || from === to || seen.has(key)) continue;
            seen.add(key);
            (entry(to).w ??= []).push([toStop, from, max, days]);
            (entry(from).h ??= []).push([fromStop, to, max, days]);
          }
        }
      }
      return { operators, routeOp: Array.from(routeOp, (x) => x ?? null), ...(access.size ? { routeWc: Array.from(routeWc, (x) => x ?? 0) } : {}), trips: extras };
    },
  };
}
