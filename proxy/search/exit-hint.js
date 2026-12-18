// Kudy jít při přestupu: nápis uvnitř stanice, nebo číslo východu/vchodu. Data: PID cesty ve stanicích metra
// (signposted_as), STIB jen očíslované vchody. Jinde údaje nejsou a nic se neříká.
import { distM, WALK_SPEED } from './transfer.js';

const doors = (s) => s.exits ?? s.doors ?? null;
const label = (e) => [e.name, e.sign].filter(Boolean).reduce((out, v) => (out && v.startsWith(out) ? v : out ? `${out} · ${v}` : v), '');
const nearest = (list, point, key) => list.reduce((best, e) => {
  const cost = (e[key] ?? 0) + distM(e, point) / WALK_SPEED;
  return !best || cost < best.cost ? { e, cost } : best;
}, null)?.e;

// a = zastávka, kde se vystupuje, b = kde se nastupuje (záznamy balíku)
export function exitHint(a, b) {
  if (!a || !b || a.id === b.id) return null;
  if (a.signs?.[b.id]) return { kind: 'sign', text: a.signs[b.id] };
  const out = doors(a), into = doors(b);
  if (out && !into) { const e = nearest(out, b, 'out'), text = e && label(e); return text ? { kind: 'exit', text } : null; }
  if (into && !out) { const e = nearest(into, a, 'in'), text = e && label(e); return text ? { kind: 'entry', text } : null; }
  return null;
}
