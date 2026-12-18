// Vlak přes česko-slovenskou hranici je v síti dvakrát: spoj CZPTT (české hlášení zpoždění) a spoj ŽSR (slovenské hlášení). Hledání
// může nabídnout kterýkoli, a každý zná zpoždění jen ze svého zdroje. Tady se zpoždění obou spojí: u zastávek bez vlastního hlášení
// se vezme hlášení dvojčete (stejná zastávka do 1,5 km a čas do 10 min), zbytek se přenáší dopředu jako jinde (live.js).
// Dvojče se pozná podle čísla vlaku v názvu linky a shody zastávek i časů (čísla vlaků se mezi zeměmi opakují); stejná pravidla jako
// u detailu spoje v tabulích (proxy/crossborder.js).
import { schedule, tripPattern } from './live.js';

const SCOPES = ['cz:czptt', 'sk:zsr'];
const NEAR_M = 1500, TIME_S = 600;
export const trainNo = (name) => String(name ?? '').match(/(\d+)\s*$/)?.[1]?.replace(/^0+/, '') ?? null;
const metres = (net, a, b) => Math.hypot((net.lat[a] - net.lat[b]) * 111_320, (net.lon[a] - net.lon[b]) * 111_320 * Math.cos(net.lat[a] * Math.PI / 180));

// zastávky dvou spojů, které jsou totéž místo ve stejnou dobu: [[i, j], …]
function overlap(net, sa, sb) {
  const pairs = [];
  sa.stops.forEach((x, i) => sb.stops.forEach((y, j) => {
    const ta = sa.dep[i], tb = sb.dep[j];
    if (Math.abs(ta - tb) <= TIME_S && (x === y || metres(net, x, y) <= NEAR_M)) pairs.push([i, j]);
  }));
  return pairs;
}

const cache = new WeakMap();
// dvojice spojů téhož vlaku: [{ a, b, pairs }] (a = CZPTT, b = ŽSR); jen spoje, které jedou aspoň jeden společný den okna
export function findTwins(net) {
  if (cache.has(net)) return cache.get(net);
  const pat = tripPattern(net), byNo = new Map();
  for (let g = 0; g < net.nTrips; g++) {
    const line = net.lines?.[net.patTag[pat[g]]];
    const side = SCOPES.indexOf(line?.scope);
    if (side < 0 || line.kind !== 'train') continue;
    const no = trainNo(line.name);
    if (!no) continue;
    (byNo.get(no) ?? byNo.set(no, [[], []]).get(no))[side].push(g);
  }
  const twins = [];
  for (const [as, bs] of byNo.values()) {
    for (const a of as) for (const b of bs) {
      if (!(net.svcMask[net.tripSvc[a]] & net.svcMask[net.tripSvc[b]])) continue;
      const pairs = overlap(net, schedule(net, a), schedule(net, b));
      if (pairs.length) twins.push({ a, b, pairs });
    }
  }
  cache.set(net, twins);
  return twins;
}

// Časy spoje podle hlášených zpoždění po zastávkách (arr/dep: s nebo null): jako changesFromFeed – zpoždění platí od zastávky s hlášením dál,
// před prvním hlášením platí to první, časy se nevracejí zpět.
export function timesFrom(s, ra, rd) {
  const n = s.dep.length;
  let first = null;
  for (let i = 0; i < n && first === null; i++) first = rd[i] ?? ra[i] ?? null;
  const arr = new Array(n), dep = new Array(n);
  let carried = first, prev = 0;
  for (let i = 0; i < n; i++) {
    const rest = carried ?? 0;
    arr[i] = Math.max(prev, s.arr[i] + (ra[i] ?? rest));
    dep[i] = Math.max(arr[i], s.dep[i] + (rd[i] ?? rest));
    prev = dep[i];
    carried = rd[i] ?? ra[i] ?? carried;
  }
  return { arr, dep };
}

// changes z feedů + reports (klíč „g:den“ -> { arr, dep } hlášená zpoždění po zastávkách) -> changes, kde spoje přes hranici
// dostanou i hlášení dvojčete
export function bridgeChanges(net, changes, reports) {
  if (!reports?.size) return changes;
  const twins = findTwins(net);
  if (!twins.length) return changes;
  const byKey = new Map(changes.map((c) => [`${c.g}:${c.di}`, c]));
  for (const { a, b, pairs } of twins) {
    for (let di = 0; di < net.days; di++) {
      const bit = (1 << di) >>> 0;
      if (!(net.svcMask[net.tripSvc[a]] & bit) || !(net.svcMask[net.tripSvc[b]] & bit)) continue;
      for (const [x, y, pr] of [[a, b, pairs], [b, a, pairs.map(([i, j]) => [j, i])]]) {
        const rx = reports.get(`${x}:${di}`), ry = reports.get(`${y}:${di}`);
        if (!ry || byKey.get(`${x}:${di}`)?.canceled) continue;
        const sx = schedule(net, x);
        const ra = rx ? rx.arr.slice() : sx.dep.map(() => null), rd = rx ? rx.dep.slice() : sx.dep.map(() => null);
        let added = false;
        for (const [i, j] of pr) {
          if (ra[i] === null && rd[i] === null && (ry.arr[j] !== null || ry.dep[j] !== null)) { ra[i] = ry.arr[j]; rd[i] = ry.dep[j]; added = true; }
        }
        if (!added) continue;
        const t = timesFrom(sx, ra, rd);
        const changed = t.arr.some((v, i) => v !== sx.arr[i]) || t.dep.some((v, i) => v !== sx.dep[i]);
        if (changed) byKey.set(`${x}:${di}`, { g: x, di, arr: t.arr, dep: t.dep, flags: sx.flags });
      }
    }
  }
  return [...byKey.values()];
}
