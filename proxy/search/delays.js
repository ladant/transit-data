// Živá zpoždění pro hledání v telefonu. Server je jednou za minutu spočítá (live.js + twins.js) a pošle jako malý soubor;
// telefon z něj podle svého balíku udělá tytéž `changes` a použije je na síť (planner.setLive). Kódování: spoje jsou čísla
// z balíku (index do `cisla`), zpoždění po zastávkách jako opakování téže hodnoty v celých minutách (zpoždění odjezdu platí
// i pro příjezd; po minutách je soubor ~70 kB místo ~300 kB, aplikace ukazuje minuty), zrušení a vynechané zastávky zvlášť.
//   { v:1, ids, at, known:[přírůstky čísel spojů], ch:[[g, den, 0] | [g, den, 1, [n,min, n,min…], [vynechané pozice…]]] }
// `ids` = otisk části „cisla“ balíku (stejné číslování spojů); jiný otisk = balík je jiný než ten, ze kterého se počítalo.
import { schedule } from './live.js';

// `pack` = otisky všech částí balíku serveru (packKey): podle nich telefon pozná, že má jiný řád než server, a s internetem nechá hledat server.
// Přesuny se vynechávají: mají dvě varianty (delší chůze) a plynou ze stejných dat jako ostatní části.
export const packKey = (parts) => Object.entries(parts).filter(([name]) => name !== 'presuny').map(([name, hash]) => `${name}:${String(hash).slice(0, 8)}`).sort().join(' ');

export function encodeDelays(net, changes, known, { ids, at, pack = undefined }) {
  const ch = [];
  for (const c of changes) {
    if (c.canceled) { ch.push([c.g, c.di, 0]); continue; }
    const s = schedule(net, c.g), runs = [], skipped = [];
    let last = null, any = false;
    for (let i = 0; i < c.dep.length; i++) {
      const m = Math.round((c.dep[i] - s.dep[i]) / 60);
      if (m) any = true;
      if (last && last[1] === m) last[0]++; else runs.push(last = [1, m]);
      if (c.flags && c.flags[i] !== s.flags[i] && c.flags[i] === 0) { skipped.push(i); any = true; }
    }
    if (any) ch.push([c.g, c.di, 1, runs.flat(), skipped]);
  }
  const sorted = [...known].sort((a, b) => a - b);
  return { v: 1, ids, at, ...(pack ? { pack } : {}), known: sorted.map((g, i) => g - (i ? sorted[i - 1] : 0)), ch };
}

export function decodeDelays(net, data) {
  const changes = [];
  for (const [g, di, kind, runs, skipped] of data.ch) {
    if (!kind) { changes.push({ g, di, canceled: true }); continue; }
    const s = schedule(net, g), arr = [], dep = [], flags = s.flags.slice();
    let i = 0, prev = 0;
    for (let k = 0; k < runs.length; k += 2) {
      for (let n = 0; n < runs[k]; n++, i++) {
        arr.push(Math.max(prev, s.arr[i] + 60 * runs[k + 1]));
        dep.push(Math.max(arr[i], s.dep[i] + 60 * runs[k + 1]));
        prev = dep[i];
      }
    }
    for (const p of skipped ?? []) flags[p] = 0;
    changes.push({ g, di, arr, dep, flags });
  }
  const known = new Set();
  let g = 0;
  for (const d of data.known) known.add(g += d);
  return { changes, known };
}
