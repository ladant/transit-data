// Odklony: spoj, který jede jinudy, než linka obvykle jezdí (výluka, výjezd z vozovny, objízdná trasa).
// V datech to nikde není napsané, poznáme to z tras: obvyklá trasa linky = zastávky (uzly) vzorů, které jezdí
// aspoň ve 15 % spojů linky (a aspoň ve 3). Spoj, který projíždí aspoň 3 zastávky mimo ni, je odklon; kratší
// spoje po obvyklé trase (vložené, zkrácené) odklon nejsou, protože žádné cizí zastávky nemají.
// Zatím jen tramvaje (config.detours: ["tram"]): autobusy a vlaky mají mnoho legitimních větví.
// Označí se: osa spoje trip[6] = indexy zastávek mimo obvyklou trasu; tabule node.trips[i][5] = seq zastávek
// TOHOTO uzlu mimo obvyklou trasu (štítek „jede jinudy“ se ukáže jen u zastávky, která na obvyklé trase není).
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
      if (p) p.n++; else r.patterns.set(key, { n: 1, nodes: new Set(ns) });
    }
  }
  const regular = new Map();
  for (const [route, r] of byRoute) {
    const set = new Set();
    for (const p of r.patterns.values()) if (p.n >= MIN_TRIPS && p.n >= r.total * SHARE) for (const n of p.nodes) set.add(n);
    regular.set(route, set);
  }
  const flagged = new Map(); // spoj -> [[uzel, seq], …]
  for (const bucket of tripsOut) {
    for (const [id, rec] of Object.entries(bucket)) {
      const set = regular.get(rec[0]);
      if (!set?.size || !rec[4]?.length) continue;
      const off = [];
      rec[4].forEach((s, i) => { if (!set.has(nodeOf(s[0]))) off.push(i); });
      if (off.length < MIN_OFF) continue;
      if (rec.length < 6) rec[5] = null; // místo pro trasu (shape), ať se indexy nepletou
      rec[6] = off;
      flagged.set(id, off.map((i) => [nodeOf(rec[4][i][0]), rec[4][i][1]]));
    }
  }
  for (const [nodeId, n] of nodes) {
    for (const t of n.trips) {
      const offs = flagged.get(t[0]);
      if (!offs) continue;
      const seqs = offs.filter((x) => x[0] === nodeId).map((x) => x[1]);
      if (seqs.length) t[5] = seqs;
    }
  }
  return flagged.size;
}
