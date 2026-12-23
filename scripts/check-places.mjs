// Pojistka proti zastávkám na špatném místě mapy (22. 12.: slovenská Praha ležela na Florenci a hledání z ní pokračovalo tramvají): hotová síť se projde
// a vypíšou se zastávky, ke kterým by se od většiny sousedů jelo nemožnou rychlostí. Volá ji build-search.mjs, výsledek je varování v Actions.
//   node scripts/check-places.mjs <složka se sítí (net-*.bin/json)>
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deserialize } from '../proxy/search/net.js';

const KM_MIN = { train: 5, other: 2.2 }; // 300 a 130 km/h
export function badPlaces(net, stops, lines = []) {
  const { patStart, patStops, patTripStart, tripProf, prof, patTag, lat, lon } = net, hops = new Map(), n = stops.length;
  for (let p = 0; p + 1 < patStart.length; p++) {
    const kind = lines[patTag?.[p]]?.kind, rate = kind === 'train' ? KM_MIN.train : KM_MIN.other, s0 = patStart[p];
    if (kind === 'ferry' || kind === 'plane') continue;
    for (let i = s0 + 1; i < patStart[p + 1]; i++) {
      const a = patStops[i - 1], b = patStops[i];
      if (a === b) continue;
      let min = 0;
      for (let t = patTripStart[p]; t < patTripStart[p + 1]; t++) min = Math.max(min, (prof[tripProf[t] + 2 * (i - s0)] - prof[tripProf[t] + 2 * (i - s0) - 1]) / 60);
      const km = Math.hypot((lat[a] - lat[b]) * 111.3, (lon[a] - lon[b]) * 111.3 * Math.cos((lat[a] * Math.PI) / 180));
      const key = a < b ? a * n + b : b * n + a;
      hops.set(key, (hops.get(key) ?? true) && km > (min + 2) * rate + 5);
    }
  }
  const all = new Map();
  for (const [key, bad] of hops) for (const s of [Math.floor(key / n), key % n]) { const c = all.get(s) ?? all.set(s, [0, 0]).get(s); c[0]++; if (bad) c[1]++; }
  return [...all].filter(([, [sum, bad]]) => bad * 2 > sum).map(([s]) => ({ id: stops[s].id, name: stops[s].name, lat: lat[s], lon: lon[s] }));
}
export function checkPlaces(dir, log = console.log) {
  const name = readdirSync(dir).find((f) => /^net-.*\.bin$/.test(f)).slice(0, -4);
  const net = deserialize(readFileSync(join(dir, `${name}.bin`))), { stops, lines } = JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8'));
  const bad = badPlaces(net, stops, net.lines ?? lines);
  log(bad.length ? `::warning::Zastávky nejspíš na špatném místě (${bad.length}): ${bad.slice(0, 20).map((s) => `${s.name} [${s.id}]`).join('; ')}` : 'polohy zastávek sedí s jízdními dobami');
  return bad;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) checkPlaces(process.argv[2]);
