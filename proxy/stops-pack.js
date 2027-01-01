// Zabalený seznam zastávek pro telefon (formát 3). Proč: celá ČR má 12,8 MB (2,5 MB po gzip) a telefon ji stahuje
// i v roamingu. Zabalení nic neubírá – po rozbalení vznikne stejný seznam jako formát 2, takže hledání, oblíbené
// ani tabule se nemění. Úspora: každý název jen jednou, souřadnice jako rozdíly, ID uzlu se dopočítá.
const E = 1e5; // souřadnice na 5 desetinných míst (~1 m)

const norm = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// totéž po znacích s pamětí: telefon při startu počítá čísla 75 tisíc uzlů
const chars = new Map();
function normFast(s) {
  let out = '', gap = false;
  for (const ch of s) {
    let v = chars.get(ch);
    if (v === undefined) chars.set(ch, v = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' '));
    for (const c of v) if (c === ' ') gap = true; else { if (gap && out) out += ' '; gap = false; out += c; }
  }
  return out;
}

export function nodeHash(name, lat, lon) {
  const text = `${normFast(name)}|${lat.toFixed(2)}|${lon.toFixed(2)}`;
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return 1_000_000_000 + ((h >>> 0) % 1_000_000_000);
}

// Pořadí uzlů podle místa (střídání bitů souřadnic): sousední mají blízké rozdíly i čísla zastávek.
function place(n) {
  const x = Math.floor((n.lon + 180) * 200);
  const y = Math.floor((n.lat + 90) * 200);
  let c = 0;
  for (let i = 16; i >= 0; i--) c = c * 4 + ((x >> i) & 1) * 2 + ((y >> i) & 1);
  return c;
}

// Uzly podle čísla. `was` = čísla uzlů, které se do jiného přidaly (P42): telefon se starším seznamem nebo oblíbenou je může poslat dál.
export function nodeMap(list) {
  const map = new Map(list.map((n) => [String(n.id), n]));
  map.was = new Map(list.flatMap((n) => (n.was ?? []).map((id) => [String(id), n])));
  return map;
}
export const nodeAt = (map, id) => map.get(String(id)) ?? map.was?.get(String(id));

export function packStops(data) {
  const dict = () => {
    const list = [];
    const index = new Map();
    return { list, of: (v) => index.get(v) ?? (index.set(v, list.push(v) - 1), list.length - 1) };
  };
  const names = dict();
  const prefixes = dict();
  const types = dict();
  const lineNames = dict();
  // po sloupcích (stejné údaje vedle sebe se lépe zabalí); c* = na uzel, s* = na sloupek
  const c = { name: [], lat: [], lon: [], k: [], count: [], lines: [], extra: [] };
  const s = { prefix: [], rest: [], type: [], dirs: [], lat: [], lon: [], p: [], own: [] };
  // Další ID téhož nástupiště (PID: trolejbus U384Z2P a autobus U384Z2) jako [pořadí sloupku, ID…]. Do 1. 1. 2027 se balilo jen první a tabule
  // se na spoje druhého nikdy nezeptala: v Miškovicích chyběly linky 377 a 321, celkem 608 ID a 3 % odjezdů PID. Starší aplikace pole přeskočí.
  const more = [];
  let lastLat = 0;
  let lastLon = 0;
  let lastNum = 0;
  for (const node of [...data.nodes].sort((a, b) => place(a) - place(b))) {
    const lat = Math.round(node.lat * E);
    const lon = Math.round(node.lon * E);
    // ID uzlu je hash názvu a polohy některého sloupku: stačí říct kterého (jinak se uloží celé)
    const k = node.s.findIndex((x) => nodeHash(node.n, x.a[0], x.a[1]) === node.id);
    c.name.push(names.of(node.n));
    c.lat.push(lat - lastLat);
    c.lon.push(lon - lastLon);
    c.k.push(k < 0 ? [node.id] : k);
    c.count.push(node.s.length);
    c.lines.push((node.l ?? []).map((l) => lineNames.of(l)));
    const extra = {};
    for (const key of ['m', 'o', 'x', 'nl', 'was']) if (node[key]) extra[key] = node[key];
    c.extra.push(Object.keys(extra).length ? extra : 0);
    lastLat = lat;
    lastLon = lon;
    for (const post of node.s) {
      const id = post.g[0];
      if (post.g.length > 1) more.push([s.prefix.length, ...post.g.slice(1)]);
      const cut = id.search(/\d/);
      const tail = cut < 0 ? '' : id.slice(cut);
      // číslo zastávky jako rozdíl od minulého (jen když ho jde beze změny složit zpět)
      const m = tail.match(/^([1-9]\d{0,11}|0)(\D.*)?$/);
      s.prefix.push(prefixes.of(cut < 0 ? id : id.slice(0, cut)));
      s.rest.push(m ? [Number(m[1]) - lastNum, m[2] ?? ''] : tail);
      if (m) lastNum = Number(m[1]);
      s.type.push(types.of(post.t));
      s.dirs.push(post.d.map((d) => names.of(d)));
      s.lat.push(Math.round(post.a[0] * E) - lat);
      s.lon.push(Math.round(post.a[1] * E) - lon);
      s.p.push(post.p ?? 0);
      s.own.push(post.n != null ? names.of(post.n) : -1);
    }
  }
  // bez času sestavení: nezměněný obsah má stejný ETag a telefon ho znovu nestahuje
  return { v: 3, region: data.region, names: names.list, prefixes: prefixes.list, types: types.list, lineNames: lineNames.list, c, s: more.length ? { ...s, more } : s, lines: data.lines };
}

// Formát 2 projde beze změny (starší data na serveru, uložený seznam v telefonu).
export function unpackStops(data) {
  const steps = unpackSteps(data);
  for (;;) { const { done, value } = steps.next(); if (done) return value; }
}
// Totéž v telefonu po kouskách: mezi nimi se stihne překreslit obrazovka a zpracovat klepnutí
export async function unpackSlowly(data, { slice = 24, pause = () => new Promise((ok) => setTimeout(ok, 0)) } = {}) {
  const steps = unpackSteps(data);
  for (let from = performance.now(); ;) {
    const { done, value } = steps.next();
    if (done) return value;
    if (performance.now() - from > slice) { await pause(); from = performance.now(); }
  }
}
function* unpackSteps(data) {
  if (data?.v !== 3) return data;
  const { names, prefixes, types, lineNames, c, s } = data;
  let lat = 0;
  let lon = 0;
  let num = 0;
  let at = 0;
  const nodes = [];
  const more = new Map((s.more ?? []).map(([k, ...ids]) => [k, ids]));
  for (let i = 0; i < c.name.length; i++) {
    if (i % 250 === 249) yield;
    const name = c.name[i];
    lat += c.lat[i];
    lon += c.lon[i];
    const posts = [];
    for (let end = at + c.count[i]; at < end; at++) {
      let tail = s.rest[at];
      if (Array.isArray(tail)) { num += tail[0]; tail = `${num}${tail[1]}`; }
      const post = { g: [prefixes[s.prefix[at]] + tail, ...(more.get(at) ?? [])], t: types[s.type[at]], d: s.dirs[at].map((d) => names[d]), a: [(lat + s.lat[at]) / E, (lon + s.lon[at]) / E] };
      if (s.p[at]) post.p = s.p[at];
      if (s.own[at] >= 0) post.n = names[s.own[at]];
      posts.push(post);
    }
    const k = c.k[i];
    const node = { id: Array.isArray(k) ? k[0] : nodeHash(names[name], posts[k].a[0], posts[k].a[1]), n: names[name], lat: lat / E, lon: lon / E, s: posts, ...(c.extra[i] || {}) };
    if (c.lines[i].length) node.l = c.lines[i].map((l) => lineNames[l]);
    nodes.push(node);
  }
  return { v: 2, region: data.region, nodes, lines: data.lines };
}
