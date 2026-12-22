// Cesty uvnitř stanic podle GTFS Pathways (PID má u metra vchody, chodby, schody a eskalátory s časy). Bez nich by se
// k nástupišti měřilo vzdušnou čarou k bodu pod zemí, ať je vchod kdekoli a nástupiště jakkoli hluboko.

import { distM, WALK_SPEED as WALK } from './transfer.js';

const STEP = 0.6; // s na schod
const ELEVATOR = '5'; // výtahem se běžně nechodí

const at = (s) => ({ lat: +s.stop_lat, lon: +s.stop_lon });

// PID přidává k nápisu anglický překlad („Přestup A, Transfer A“): stačí český
const signText = (s) => String(s ?? '').replace(/,\s*(Transfer|Line|Exit)\b[^,|]*/g, '').trim();

// via = pro každý dosažený bod [předchozí, nápis na tom kroku]
function cheapest(graph, src, via = new Map()) {
  const best = new Map([[src, 0]]), queue = [[0, src]];
  while (queue.length) {
    queue.sort((a, b) => b[0] - a[0]);
    const [d, u] = queue.pop();
    if (d > best.get(u)) continue;
    for (const [v, c, sign] of graph.get(u) ?? []) {
      if (d + c < (best.get(v) ?? Infinity)) { best.set(v, d + c); via.set(v, [u, sign]); queue.push([d + c, v]); }
    }
  }
  return best;
}

// nejbližší nápis k cíli cesty (je nejpřesnější)
function lastSign(via, to) {
  for (let step = via.get(to), n = 0; step && n < 60; step = via.get(step[0]), n++) if (step[1]) return step[1];
  return '';
}

// Vůz, ze kterého je to k cíli nejblíž (times = vůz -> s). Zdroj u nástupiště uvádí jen vozy, u kterých nějaká cesta začíná:
// jediný vůz = ten u východu. Skoro stejně daleko (CAR_TIE s) = oba; z tří a víc už rada není a nic se neříká.
const CAR_TIE = 8;
export function bestCars(times) {
  const min = Math.min(...times.values());
  const cars = [...times].filter(([, sec]) => sec <= min + CAR_TIE).map(([car]) => car).sort((a, b) => a - b);
  return Number.isFinite(min) && cars.length <= 2 ? cars : null;
}

// stopRows = celý stops.txt, pathRows = pathways.txt. Vrací nástupiště s cestou ven:
// Map stop_id -> [{ lat, lon (vchod), out: s z nástupiště ke vchodu, in: s od vchodu na nástupiště }]
// a přestupy uvnitř [[z, do, s, nápis, vozy]]. Vchody nesou jméno (E1…) a nápis cesty k nim.
// carRows = vehicle_boardings.txt (PID metro: místo na nástupišti -> kolikátý vůz tam stojí, 1 = čelo soupravy;
// ověřeno 22. 12. podle souřadnic a směru jízdy na všech 70 nástupištích s více vozy).
export function stationPaths(stopRows, pathRows, carRows = []) {
  const byId = new Map(stopRows.map((s) => [s.stop_id, s]));
  const fwd = new Map(), back = new Map();
  const edge = (a, b, c, sign = '') => {
    (fwd.get(a) ?? fwd.set(a, []).get(a)).push([b, c, sign]);
    (back.get(b) ?? back.set(b, []).get(b)).push([a, c]);
  };
  for (const p of pathRows) {
    if (p.pathway_mode === ELEVATOR) continue;
    const a = byId.get(p.from_stop_id), b = byId.get(p.to_stop_id);
    if (!a || !b) continue;
    const c = +p.traversal_time || (+p.stair_count ? Math.abs(+p.stair_count) * STEP : (distM(at(a), at(b)) || 0) / WALK);
    edge(a.stop_id, b.stop_id, c, signText(p.signposted_as));
    if (p.is_bidirectional === '1') edge(b.stop_id, a.stop_id, c, signText(p.reversed_signposted_as));
  }
  // z kterého vozu je to kam nejblíž: ještě bez nulových spojek níž, ty by z jednoho konce nástupiště na druhý přenesly zadarmo
  const carTimes = new Map(); // nástupiště -> Map(východ nebo jiné nástupiště -> Map(vůz -> s))
  for (const r of carRows) {
    const area = byId.get(r.boarding_area_id), id = area?.parent_station, car = Number(r.child_sequence);
    if (!byId.has(id) || !(car > 0)) continue;
    const targets = carTimes.get(id) ?? carTimes.set(id, new Map()).get(id);
    for (const [v, sec] of cheapest(fwd, r.boarding_area_id)) {
      const s = byId.get(v), to = s.location_type === '4' ? s.parent_station : v;
      if (to === id) continue;
      const times = targets.get(to) ?? targets.set(to, new Map()).get(to);
      if (!(times.get(car) <= sec)) times.set(car, sec);
    }
  }
  const carsTo = (id, to) => { const times = carTimes.get(id)?.get(to); return times ? bestCars(times) : null; };
  // cesty vedou k nástupním místům (typ 4), ta patří k nástupišti
  const platforms = new Set();
  for (const s of stopRows) {
    if (s.location_type !== '4' || !byId.has(s.parent_station)) continue;
    edge(s.stop_id, s.parent_station, 0);
    edge(s.parent_station, s.stop_id, 0);
    platforms.add(s.parent_station);
  }
  for (const id of [...fwd.keys()]) { const t = byId.get(id).location_type; if (t === '' || t === '0') platforms.add(id); }

  const out = new Map(), inside = [];
  for (const id of platforms) {
    const via = new Map(), to = cheapest(fwd, id, via), from = cheapest(back, id);
    const exits = [];
    for (const [e, sec] of to) {
      const s = byId.get(e);
      const cars = s.location_type === '2' ? carsTo(id, e) : null;
      if (s.location_type === '2' && from.has(e)) exits.push({ ...at(s), out: sec, in: from.get(e), name: s.stop_name ?? '', sign: lastSign(via, e), ...(cars ? { cars } : {}) });
    }
    if (exits.length) out.set(id, exits);
    for (const [other, sec] of to) if (other !== id && platforms.has(other)) inside.push([id, other, sec, lastSign(via, other), carsTo(id, other)]);
  }
  return { exits: out, inside };
}

// Přestupy mezi nástupištěm a zastávkami na ulici do `maxM` od některého vchodu (chůze + cesta uvnitř).
export function entranceTransfers(stops, platforms, transfers, walk = distM, maxM = 300) {
  const byLat = stops.map((s, i) => i).filter((i) => !stops[i].exits && Number.isFinite(stops[i].lat)).sort((a, b) => stops[a].lat - stops[b].lat);
  const lats = byLat.map((i) => stops[i].lat);
  const first = (lat) => { let lo = 0, hi = lats.length; while (lo < hi) { const m = (lo + hi) >> 1; if (lats[m] < lat) lo = m + 1; else hi = m; } return lo; };
  for (const p of platforms) {
    const out = new Map(), inn = new Map();
    for (const e of stops[p].exits) {
      const span = maxM / 111_320;
      for (let k = first(e.lat - span); k < lats.length && lats[k] <= e.lat + span; k++) {
        const i = byLat[k], m = distM(e, stops[i]);
        if (m > maxM) continue;
        const there = walk(e, stops[i]), back = walk(stops[i], e);
        out.set(i, Math.min(out.get(i) ?? Infinity, e.out + there / WALK));
        inn.set(i, Math.min(inn.get(i) ?? Infinity, e.in + back / WALK));
      }
    }
    for (const [i, sec] of out) transfers.push({ from: p, to: i, sec: Math.round(sec) });
    for (const [i, sec] of inn) transfers.push({ from: i, to: p, sec: Math.round(sec) });
  }
}
