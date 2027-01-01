// Hledání spojení ve vlastním vlákně (worker.js): stejné metody jako combineSearch, takže zbytek serveru rozdíl nepozná.
// Hlavní vlákno jen předává dotazy, stahuje živé feedy (sdílené s tabulemi) a zná nástupiště. Spadne-li vlákno, čekající dotazy dostanou
// chybu, za chvíli se spustí nové a tabule jedou dál.
import { Worker } from 'node:worker_threads';

const KEEP_MS = 45_000, KEEP_LATER_MS = 10 * 60_000, KEEP_MAX = 300; // 300 výsledků = jednotky až ~20 MB paměti
const RESTART_MS = 5_000, RESTART_MAX_MS = 5 * 60_000;
export const busyError = () => Object.assign(new Error('busy'), { status: 503, busy: true });

// nets: [{ region, feeds, lives: [živá data regionů], platforms (bool), …volby createSearch, které jdou přenést do vlákna }]
export function createSearchHost({ nets, platformAt = null, env = {}, log = () => {}, heapMb = 2048, now = Date.now, url = new URL('./worker.js', import.meta.url) }) {
  const lives = [...new Set(nets.flatMap((n) => n.lives ?? []).filter(Boolean))];
  for (const n of nets) for (const l of n.lives ?? []) l?.retain((n.feeds ?? []).map((f) => f.id), { raw: true });
  // do vlákna jdou jen proměnné, které potřebuje (klíče zdrojů ne: feedy stahuje hlavní vlákno)
  const workerData = { env: { TB_HEAP: env.TB_HEAP }, nets: nets.map(({ lives: own, ...n }) => ({ ...n, live: Boolean(own?.some(Boolean)), platforms: Boolean(n.platforms && platformAt) })) };

  let worker = null, seq = 0, wait = RESTART_MS, warmed = false, closed = false;
  const waiting = new Map(); // id -> { ok, no }
  const shared = new Map(); // stejný dotaz, na který se už čeká -> { promise, users, id }

  async function wake({ id, ids, wait: ms, have }) {
    const out = [];
    await Promise.all(lives.map((l) => l.wake(ids, ms).catch(() => {})));
    for (const f of ids) {
      const k = lives.map((l) => l.latest(f)).find(Boolean);
      if (k) out.push({ id: f, at: k.at, rev: k.rev, ...(k.rev !== have[f] ? { buf: k.buf } : {}) });
    }
    return worker?.postMessage({ type: 'answer', id, out });
  }

  function start() {
    // víc místa pro krátkodobá data: při načítání sítí se paměť uklízí méně často (první hledání asi o 2 s dřív)
    const w = worker = new Worker(url, { workerData, resourceLimits: { maxOldGenerationSizeMb: heapMb, maxYoungGenerationSizeMb: 96 } });
    w.on('message', (m) => {
      if (m.type === 'out') {
        const q = waiting.get(m.id);
        waiting.delete(m.id);
        if (!q) return;
        if (m.error) q.no(m.busy ? busyError() : Object.assign(new Error(m.error), { aborted: m.aborted })); else q.ok(m.out);
      } else if (m.type === 'log') log(m.text);
      else if (m.type === 'ready') wait = RESTART_MS;
      else if (m.type === 'wake') wake(m).catch(() => w.postMessage({ type: 'answer', id: m.id, out: [] }));
      else if (m.type === 'platform') Promise.resolve(platformAt(m.ids, m.trip, m.at, m.arrival)).catch(() => null).then((out) => w.postMessage({ type: 'answer', id: m.id, out }));
    });
    w.on('error', (e) => log(`hledání: vlákno spadlo: ${e.message}`));
    w.on('exit', () => {
      if (worker === w) worker = null;
      for (const q of waiting.values()) q.no(busyError());
      waiting.clear(); shared.clear();
      if (closed) return;
      setTimeout(() => { if (!worker && !closed) { start(); if (warmed) worker.postMessage({ type: 'warm' }); } }, wait).unref();
      wait = Math.min(RESTART_MAX_MS, wait * 2); // opakované pády: čím dál řidčeji, ať to nežere procesor tabulím
    });
    w.unref();
  }

  function call(type, args) {
    if (!worker) return { id: 0, promise: Promise.reject(busyError()) };
    const id = ++seq;
    return { id, promise: new Promise((ok, no) => { waiting.set(id, { ok, no }); worker.postMessage({ type, id, args }); }) };
  }
  // stejný dotaz od víc lidí (nebo opakovaný) se počítá jednou; zruší se, až když ho nechtějí všichni
  function ask(type, args, signal = null) {
    const key = `${type}|${JSON.stringify(args)}`;
    let s = shared.get(key);
    if (!s) {
      s = { users: 0, ...call(type, args) };
      shared.set(key, s);
      const done = () => { if (shared.get(key) === s) shared.delete(key); };
      s.promise.then(done, done);
    }
    s.users++;
    if (!signal) return s.promise;
    return new Promise((ok, no) => {
      const leave = () => {
        no(Object.assign(new Error('aborted'), { aborted: true }));
        if (--s.users > 0) return;
        if (shared.get(key) === s) shared.delete(key);
        worker?.postMessage({ type: 'cancel', id: s.id });
      };
      if (signal.aborted) return leave();
      signal.addEventListener('abort', leave, { once: true });
      const over = (then) => (x) => { signal.removeEventListener('abort', leave); then(x); };
      s.promise.then(over(ok), over(no));
    });
  }

  // Hotové výsledky chvíli v paměti: stejné hledání od dalšího člověka (nebo po předhledání) nestojí žádný výpočet. Dnešek a zítřek krátce kvůli
  // zpožděním (ta se samy obnovují nejvýš jednou za minutu), pozdější dny déle. Nové řády = restart serveru = prázdná paměť.
  const results = new Map(); // dotaz -> { out, until }
  const keyOf = (q) => JSON.stringify(q);
  function stored(q) {
    const key = keyOf(q), hit = results.get(key);
    if (!hit) return null;
    results.delete(key);
    if (hit.until <= now()) return null;
    results.set(key, hit); // naposledy použité na konec
    return hit.out;
  }
  let guess = null; // běžící předhledání
  async function search(q, { signal, ahead = false } = {}) {
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { aborted: true });
    const whole = q.quick ? stored({ ...q, quick: false }) : null;
    if (whole) return { ...whole, full: true }; // rychlá odpověď, a rovnou celá: telefon se podruhé neptá
    const hit = stored(q);
    if (hit) return hit;
    const job = ask('search', [q], signal);
    if (!ahead) guess?.abort(); // skutečné hledání má přednost před odhadem (až po ask: čeká-li se na tentýž výpočet, doběhne)
    const out = await job;
    if (!out.error) {
      const soon = q.date <= new Date(now() + 36 * 3_600_000).toISOString().slice(0, 10).replaceAll('-', '');
      results.set(keyOf(q), { out, until: now() + (soon ? KEEP_MS : KEEP_LATER_MS) });
      if (results.size > KEEP_MAX) results.delete(results.keys().next().value);
    }
    return out;
  }
  // Předhledání, než člověk zmáčkne Hledat: jen když server nic jiného nepočítá, výsledek zůstane tady a telefon nic nestahuje
  async function pre(q, { signal } = {}) {
    const own = new AbortController(), stop = signal ? AbortSignal.any([signal, own.signal]) : own.signal;
    try {
      for (const quick of [true, false]) {
        if (waiting.size || stop.aborted) return false;
        guess = own;
        await search({ ...q, quick }, { signal: stop, ahead: true });
      }
      return true;
    } finally { if (guess === own) guess = null; }
  }

  start();
  return {
    search, pre,
    alternatives: (q, { signal } = {}) => ask('alternatives', [q], signal),
    times: (q, { signal } = {}) => ask('times', [q], signal),
    until: (q) => ask('until', [q]),
    hint: (from, to) => ask('hint', [from, to]),
    pack: (...args) => ask('pack', args),
    delays: (region) => ask('delays', [region]),
    warm: () => { warmed = true; worker?.postMessage({ type: 'warm' }); },
    close: () => { closed = true; return worker?.terminate(); },
  };
}
