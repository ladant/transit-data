// Vlákno hledání spojení (spouští ho host.js). Drží sítě v paměti a počítá; hlavní vlákno serveru mezitím dál odpovídá na tabule,
// detail spoje a upozornění. Dřív hledání, start (minuta) i přepočty zpoždění zastavovaly úplně všechno (22. 12.: 1026 zastavení za 3 dny).
import { parentPort, workerData } from 'node:worker_threads';
import { setPriority } from 'node:os';
import { createSearch, combineSearch } from './service.js';
import { createTurns } from './turns.js';
import { decodeFeed } from '../timetable/gtfs-rt.js';

// Na Linuxu platí priorita s číslem 0 jen pro tohle vlákno: na jednom jádře mají krátké dotazy tabulí přednost. Jinde by zpomalila celý proces.
// Až po načtení sítí: do té doby by se o jádro dělilo 1 : 3 se startem hlavního vlákna a první hledání by čekalo nejdéle.
const yieldToBoards = () => { if (process.platform === 'linux') try { setPriority(0, 5); } catch { /* bez práva poběží stejně */ } };

const { nets, env } = workerData;
const log = (m) => parentPort.postMessage({ type: 'log', text: String(m) });

// ---------- otázky na hlavní vlákno (živá data, nástupiště) ----------
let seq = 0;
const asked = new Map();
const askMain = (type, data) => new Promise((ok) => { const id = ++seq; asked.set(id, ok); parentPort.postMessage({ type, id, ...data }); });

// živé feedy stahuje jen hlavní vlákno; sem přijde syrový soubor, a jen když se od minula změnil
const feeds = new Map(); // id -> { rev, at, tripUpdates (rozkóduje se až při použití) }
const live = {
  retain() {}, // hlavní vlákno ví samo (host.js)
  async wake(ids, wait) {
    const news = await askMain('wake', { ids, wait, have: Object.fromEntries(ids.map((id) => [id, feeds.get(id)?.rev ?? null])) });
    for (const n of news ?? []) {
      if (n.buf) feeds.set(n.id, { rev: n.rev, at: n.at, get tripUpdates() { return decodeFeed(n.buf, { stopIds: true }).tripUpdates; } });
      else if (feeds.has(n.id)) feeds.get(n.id).at = n.at;
    }
  },
  latest: (id) => feeds.get(id) ?? null,
};

const turn = createTurns();
const search = combineSearch(nets.map(({ region, live: own, platforms, ...opt }) => Object.assign(createSearch({ ...opt, env, log, turn, live: own ? live : null,
  platforms: platforms ? (ids, trip, at, arrival) => askMain('platform', { ids, trip, at, arrival }) : null }), { region })));

// ---------- dotazy ----------
const running = new Map(); // id dotazu -> AbortController
const METHODS = new Set(['search', 'alternatives', 'times', 'until', 'hint', 'pack', 'delays']);
parentPort.on('message', async (m) => {
  if (m.type === 'answer') { asked.get(m.id)?.(m.out); asked.delete(m.id); return; }
  if (m.type === 'cancel') { running.get(m.id)?.abort(); return; }
  if (m.type === 'warm') {
    // nejdřív nádech, ať se doručí dotazy, které mezitím přišly; ty mají přednost
    const free = async () => { do await new Promise((ok) => setTimeout(ok, running.size ? 100 : 0)); while (running.size); };
    try { await search.warm(free); } catch (e) { log(`hledání: ${e.message}`); } parentPort.postMessage({ type: 'ready' });
    yieldToBoards();
    try { const t = Date.now(); await search.heat(free); log(`hledání: zahřáté za ${Date.now() - t} ms`); } catch (e) { log(`hledání: zahřátí: ${e.message}`); }
    return;
  }
  if (!METHODS.has(m.type)) return;
  const ctl = new AbortController();
  running.set(m.id, ctl);
  try {
    const last = m.type === 'search' || m.type === 'alternatives' || m.type === 'times' ? [{ signal: ctl.signal }] : [];
    parentPort.postMessage({ type: 'out', id: m.id, out: await search[m.type](...m.args, ...last) });
  } catch (e) {
    parentPort.postMessage({ type: 'out', id: m.id, error: e.message, busy: Boolean(e.busy), aborted: Boolean(e.aborted) });
    if (!e.busy && !e.aborted) log(`hledání ${m.type}: ${e.stack ?? e.message}`);
  } finally { running.delete(m.id); }
});
