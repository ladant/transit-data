// Pořadí výpočtů hledání. Výpočet je synchronní a běží vždy jeden; mezi dvěma se vlákno nadechne, aby se dozvědělo o nových a zrušených
// dotazech. Přednost mají rychlé odpovědi (první seznam na obrazovku) před úplnými, ty před balíkem pro telefon. Dotaz, na který
// už nikdo nečeká (aplikace zavřená, nové hledání), se nepočítá – na jednom jádře by jinak zdržoval ostatní.
export function createTurns({ maxWaitMs = 15_000, maxQueue = 200, now = () => performance.now(), next = (run) => setImmediate(run) } = {}) {
  const queue = []; // { order, at, signal, ok, no }
  let busy = false;
  let mean = 0, began = null; // průměrná délka výpočtu (ms), začátek běžícího
  function pump() {
    if (busy || (!queue.length && began === null)) return; // po posledním výpočtu ještě jednou: změřit ho hned, ne až s dalším dotazem (počítal by se i klid)
    busy = true;
    next(() => {
      busy = false;
      if (began !== null) { mean = mean ? mean * 0.8 + (now() - began) * 0.2 : now() - began; began = null; }
      let best = -1;
      for (let i = 0; i < queue.length; i++) {
        const q = queue[i];
        const gone = q.signal?.aborted, late = now() - q.at > maxWaitMs;
        if (gone || late) { queue.splice(i--, 1); q.no(Object.assign(new Error(gone ? 'aborted' : 'busy'), { busy: !gone, aborted: Boolean(gone) })); continue; }
        if (best < 0 || q.order < queue[best].order) best = i; // stejná přednost: kdo dřív přišel
      }
      if (best >= 0) { began = now(); queue.splice(best, 1)[0].ok(); } // výpočet proběhne hned v navazujících krocích příslibu, další na řadu až po něm
      pump();
    });
  }
  return function turn({ order = 1, signal = null } = {}) {
    // kdo by se podle délky fronty nedočkal, dozví se to hned (503) a telefon to zkusí za chvíli, místo aby čekal minutu
    const ahead = queue.filter((q) => !q.signal?.aborted && q.order <= order).length;
    if (queue.length >= maxQueue || ahead * mean > maxWaitMs) return Promise.reject(Object.assign(new Error('busy'), { busy: true }));
    return new Promise((ok, no) => { queue.push({ order, at: now(), signal, ok, no }); pump(); });
  };
}
