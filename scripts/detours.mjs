// Odklony: spoj, který jede jinudy, než linka obvykle jezdí (výluka, výjezd z vozovny, objízdná trasa).
// V datech to nikde není napsané, poznáme to z tras: obvyklá trasa linky = zastávky (uzly) vzorů, které jezdí
// aspoň ve 15 % spojů linky (a aspoň ve 3). Spoj, který projíždí aspoň 3 zastávky mimo ni, je odklon; kratší
// spoje po obvyklé trase (vložené, zkrácené) odklon nejsou, protože žádné cizí zastávky nemají.
// Zatím jen tramvaje (config.detours: ["tram"]): autobusy a vlaky mají mnoho legitimních větví.
// Označí se: osa spoje trip[6] = indexy zastávek mimo obvyklou trasu; tabule node.trips[i][5] = seq všech zastávek
// spoje mimo obvyklou trasu (štítek „jede jinudy“ se ukáže u zastávky, od které dál je v trase něco neobvyklého).
const SHARE = 0.15;
const MIN_TRIPS = 3;
const MIN_OFF = 3;

export function markDetours(tripsOut, nodes, stops, { routes = [], types = null } = {}) {
  const nodeOf = (sid) => stops[sid]?.[2] ?? sid;
  const wanted = (route) => !types || types.includes(routes[route]?.[1]);
  const byRoute = new Map(); // linka -> { total, patterns: Map(podpis -> { n, nodes }) }
  for (const bucket of tripsOut) {
    for (const rec of Object.values(bucket)) {
      const tl = rec[4];
      if (!tl?.length || !wanted(rec[0])) continue;
      const ns = tl.map((s) => nodeOf(s[0]));
      const key = ns.join(',');
      let r = byRoute.get(rec[0]);
      if (!r) byRoute.set(rec[0], (r = { total: 0, patterns: new Map() }));
      r.total++;
      const p = r.patterns.get(key);
      if (p) p.n++; else r.patterns.set(key, { n: 1, nodes: new Set(ns), ends: [ns[0], ns.at(-1)] });
    }
  }
  const regular = new Map();
  const termini = new Map(); // linka -> konečné obvyklých tras
  for (const [route, r] of byRoute) {
    const set = new Set();
    const ends = new Set();
    for (const p of r.patterns.values()) if (p.n >= MIN_TRIPS && p.n >= r.total * SHARE) { for (const n of p.nodes) set.add(n); for (const n of p.ends) ends.add(n); }
    regular.set(route, set);
    termini.set(route, ends);
  }
  const flagged = new Map(); // spoj -> [[uzel, seq], …]
  for (const bucket of tripsOut) {
    for (const [id, rec] of Object.entries(bucket)) {
      const set = regular.get(rec[0]);
      if (!set?.size || !rec[4]?.length) continue;
      const all = [];
      rec[4].forEach((s, i) => { if (!set.has(nodeOf(s[0]))) all.push(i); });
      // Prodloužení za obvyklou konečnou (do vozovny, z vozovny) není jízda jinudy: cíl to říká a zbytek trasy je
      // obvyklý (test 4. 12.: tramvaj 3 do Vozovny Kobylisy měla štítek kvůli dvěma zastávkám za Kobylisy).
      // Vynechá se úsek mimo trasu na konci spoje, který začíná hned za obvyklou konečnou, a na začátku, který na ni končí.
      const ends = termini.get(rec[0]);
      const last = rec[4].length - 1;
      const runs = [];
      for (const i of all) { if (runs.length && runs.at(-1).at(-1) === i - 1) runs.at(-1).push(i); else runs.push([i]); }
      const off = runs.filter((run) => {
        const tail = run.at(-1) === last && run[0] > 0 && ends.has(nodeOf(rec[4][run[0] - 1][0]));
        const head = run[0] === 0 && run.at(-1) < last && ends.has(nodeOf(rec[4][run.at(-1) + 1][0]));
        return !tail && !head;
      }).flat();
      if (off.length < MIN_OFF) continue;
      if (rec.length < 6) rec[5] = null; // místo pro trasu (shape), ať se indexy nepletou
      rec[6] = off;
      flagged.set(id, off.map((i) => [nodeOf(rec[4][i][0]), rec[4][i][1]]));
    }
  }
  for (const n of nodes.values()) {
    for (const t of n.trips) {
      const offs = flagged.get(t[0]);
      if (!offs) continue;
      t[5] = offs.map((x) => x[1]);
    }
  }
  return flagged.size;
}
