// Kudy jít při přestupu: nápis uvnitř stanice, nebo číslo východu/vchodu. Data: PID cesty ve stanicích metra
// (signposted_as), STIB jen očíslované vchody. Jinde údaje nejsou a nic se neříká.
import { distM, WALK_SPEED } from './transfer.js';

const doors = (s) => s.exits ?? s.doors ?? null;
const label = (e) => [e.name, e.sign].filter(Boolean).reduce((out, v) => (out && v.startsWith(out) ? v : out ? `${out} · ${v}` : v), '');
const nearest = (list, point, key) => list.reduce((best, e) => {
  const cost = (e[key] ?? 0) + distM(e, point) / WALK_SPEED;
  return !best || cost < best.cost ? { e, cost } : best;
}, null)?.e;

// U cíle cesty nevíme, kterým východem člověk půjde: vůz se poradí, jen když ke všem východům z nástupiště vede tentýž.
export function endCars(stop) {
  const list = stop?.exits?.map((e) => e.cars), first = list?.[0];
  return first && list.every((c) => c?.join() === first.join()) ? first : null;
}

// a = zastávka, kde se vystupuje, b = kde se nastupuje (záznamy balíku). cars = vozy metra, ze kterých je to k východu
// nebo přestupu nejblíž (1 = čelo soupravy); jen u výstupu z metra v Praze, jinde údaje nejsou
export function exitHint(a, b) {
  if (!a || !b || a.id === b.id) return null;
  const cars = (list) => (list?.length ? { cars: list } : {});
  if (a.signs?.[b.id]) return { kind: 'sign', text: a.signs[b.id], ...cars(a.cars?.[b.id]) };
  const out = doors(a), into = doors(b);
  if (out && !into) { const e = nearest(out, b, 'out'), text = e && label(e); return text ? { kind: 'exit', text, ...cars(e.cars) } : null; }
  if (into && !out) { const e = nearest(into, a, 'in'), text = e && label(e); return text ? { kind: 'entry', text } : null; }
  return null;
}
