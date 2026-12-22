// Stlačování na pozadí po jednom. zlib i čtení souborů sdílejí 4 pomocná vlákna celého procesu (i mezi worker vlákny): když je po startu
// všechna obsadil Brotli balíku pro telefon, čekalo čtení jízdních řádů a první tabule trvala přes 20 s (naměřeno 22. 12.).
// Kratší úloha má přednost, aby rozdíl pro telefon (desítky kB) nečekal na celý balík.
export function oneByOne() {
  const queue = []; // { size, job, ok, no }
  let busy = false;
  async function pump() {
    if (busy) return;
    busy = true;
    while (queue.length) {
      let best = 0;
      for (let i = 1; i < queue.length; i++) if (queue[i].size < queue[best].size) best = i;
      const q = queue.splice(best, 1)[0];
      try { q.ok(await q.job()); } catch (e) { q.no(e); }
    }
    busy = false;
  }
  return (size, job) => new Promise((ok, no) => { queue.push({ size, job, ok, no }); pump(); });
}
