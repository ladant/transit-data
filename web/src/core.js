// Výpočty bez DOM a bez textů v jazyce: nejbližší uzly, hledání, seznam a směry odjezdů, odjeté spoje,
// osa spoje, sledování jízdy. Texty skládá main.js přes i18n.js. Testy: tests/core.test.js

// Trasa spoje z /v1/shape: Google encoded polyline (1e-5) -> [[lat, lon]…] (kódování: proxy/polyline.js)
export function decodePath(str) {
  const pts = [];
  let i = 0;
  let lat = 0;
  let lon = 0;
  const next = () => {
    let r = 0;
    let s = 0;
    let b;
    do { b = str.charCodeAt(i++) - 63; r |= (b & 0x1f) << s; s += 5; } while (b >= 0x20 && i < str.length);
    return r & 1 ? ~(r >> 1) : r >> 1;
  };
  while (i < str.length) { lat += next(); lon += next(); pts.push([lat / 1e5, lon / 1e5]); }
  return pts;
}

export function distance(aLat, aLon, bLat, bLon) {
  const rad = Math.PI / 180;
  const dLat = (bLat - aLat) * rad;
  const dLon = (bLon - aLon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

// Název uzlu v jazyce aplikace: uzel s `nl` (název v nizozemštině; `n` je francouzsky) se v nizozemštině jmenuje podle nl.
// Mění n, názvy míst (x) i sloupků (s[].n), které se jmenují stejně; druhý název zůstane v o (hledá se oběma). Vrací, zda se změnil.
export function renameNode(node, dutch) {
  if (!node.nl) return false;
  const to = dutch ? node.nl : (node.fr ?? node.n);
  if (to === node.n) return false;
  const from = node.n;
  node.fr ??= from; // původní (francouzský) název
  node.n = to;
  for (const p of node.x ?? []) if (p[2] === from) p[2] = to;
  for (const s of node.s) if (s.n === from) s.n = to;
  node.o = [...new Set([...(node.o ?? []), from])].filter((x) => x !== to);
  forgetSearch(node);
  return true;
}

// Vzdálenost k uzlu a název v záhlaví: uzel s víc názvy se měří k nejbližší z jeho částí (node.x).
export function nodeNearest(node, lat, lon) {
  if (!node.x?.length) return { dist: distance(lat, lon, node.lat, node.lon), name: node.n };
  let best = null;
  for (const [a, b, name] of node.x) {
    const dist = distance(lat, lon, a, b);
    if (!best || dist < best.dist) best = { dist, name };
  }
  return best;
}

// Rozlehlý uzel (Náměstí Republiky / Masarykovo nádraží, Karlovo / Palackého náměstí): různě pojmenovaná místa aspoň 150 m od sebe.
// Chůze se u něj počítá ke každému místu zvlášť (P58); jinde stačí jedna pro celý uzel.
const WIDE_M = 150;
export function wideParts(node) {
  const x = node?.x ?? [];
  return x.some((a, i) => x.some((b, j) => j > i && a[2] !== b[2] && distance(a[0], a[1], b[0], b[1]) >= WIDE_M)) ? x : null;
}
// Části rozlehlého uzlu pro tabuli: [{ name, ids: Set(sloupky) }], místa do 150 m od sebe jsou jedna část. Jinak [].
export function nodeAreas(node) {
  const x = wideParts(node);
  if (!x) return [];
  const areas = []; // vrací { name (krátce), full (jak ho píše zdroj), ids (sloupky), places (místa z node.x) }
  const count = new Map(); // místo -> počet sloupků: část se jmenuje podle toho, kde jich je nejvíc
  const near = (a, list) => list.reduce((m, p) => (distance(a[0], a[1], p[0], p[1]) < distance(a[0], a[1], m[0], m[1]) ? p : m));
  for (const s of node.s) if (s.a) { const p = near(s.a, x); count.set(p, (count.get(p) ?? 0) + 1); }
  const last = (name) => name.split(',').at(-1).trim(); // „Bratislava, Gagarinova“ a „Gagarinova“ je totéž místo
  for (const p of [...count.keys()].sort((a, b) => count.get(b) - count.get(a))) {
    const area = areas.find((a) => distance(a.at[0], a.at[1], p[0], p[1]) < WIDE_M || a.names.some((n) => last(n) === last(p[2])));
    if (area) { area.places.push(p); area.names.push(p[2]); } else areas.push({ at: p, names: [p[2]], places: [p] });
  }
  if (areas.length < 2) return [];
  const of = new Map(areas.flatMap((a) => a.places.map((p) => [p, a])));
  for (const a of areas) a.ids = new Set();
  for (const s of node.s) if (s.a) for (const id of s.g) of.get(near(s.a, x)).ids.add(id);
  // „Praha Masarykovo nádraží“ → „Masarykovo nádraží“, když se tak v té části něco jmenuje
  return areas.map((a) => ({ name: nodeTitle(a.names.filter((n) => a.names[0].endsWith(n)).sort((p, q) => p.length - q.length)[0], node).title, full: a.names[0], ids: a.ids, places: a.places }));
}
// Odhad chůze v sekundách: vzdušná čára + 30 %, 1,2 m/s, celé minuty
export const walkSec = (m) => (m < 60 ? 0 : Math.ceil((m * 1.3) / 1.2 / 60) * 60);
// Vybrané místo rozlehlého uzlu jako začátek cesty: [{ id, sec, lat, lon }], samo 0 s, ostatní místa s chůzí. Jinak null.
export function walkFromPart(node, name) {
  const x = wideParts(node);
  const mine = nodeAreas(node).find((a) => a.name === name)?.places ?? x?.filter((p) => p[2] === name || fullName(p[2]) === name || nodeTitle(p[2], node).title === name) ?? [];
  if (!mine.length || mine.length === x.length) return null;
  return x.map((p) => ({ id: node.id, lat: p[0], lon: p[1], sec: mine.includes(p) ? 0 : walkSec(Math.min(...mine.map((m) => distance(m[0], m[1], p[0], p[1])))) }));
}
// Chůze od polohy k uzlu: jeden údaj, u rozlehlého uzlu ke každému místu zvlášť
export function walkToNode(node, dist, gps) {
  const x = wideParts(node);
  return x ? x.map((p) => ({ id: node.id, lat: p[0], lon: p[1], sec: walkSec(distance(gps.lat, gps.lon, p[0], p[1])) })) : [{ id: node.id, sec: walkSec(dist) }];
}

// k nejbližších uzlů k bodu: [{ node, dist, name }], name = název nejbližší části uzlu.
export function nearestNodes(nodes, lat, lon, k = 4) {
  const best = [];
  for (const node of nodes) {
    // už rozdíl zeměpisných šířek je dál než nejhorší z vybraných: vzdálenost se nemusí počítat
    if (best.length === k && !node.x && Math.abs(node.lat - lat) * 111_000 > best[k - 1].dist) continue;
    const { dist, name } = nodeNearest(node, lat, lon);
    if (best.length < k || dist < best[best.length - 1].dist) {
      best.push({ node, dist, name });
      best.sort((a, b) => a.dist - b.dist);
      if (best.length > k) best.pop();
    }
  }
  return best;
}

// Upřesnění sloupku pod názvem v záhlaví: "Anděl (ul. Plzeňská)" pod "Anděl" -> "ul. Plzeňská",
// jiný název (Tyršův dům pod Pražským Jezulátkem) zůstane celý, stejný název nic.
export function subLabel(label, title) {
  if (!label || label === title) return '';
  if (label.startsWith(title)) return label.slice(title.length).trim().replace(/^\(|\)$/g, '');
  return label;
}

export function normalize(s) {
  return String(s).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// ---------- druhy dopravy ----------

// Druh dopravy sloupku pro ikonu a odznak: tram, bus, trolleybus, train, metro (metroA/B/C -> metro), ferry, …
export const kindOf = (t) => (String(t).startsWith('metro') ? 'metro' : t);

// Skupiny druhů dopravy pro filtr (lišta nad tabulí, skryté v nastavení): lanovka, přívoz a vše ostatní = other.
export const FILTER_KINDS = ['tram', 'bus', 'trolleybus', 'train', 'metro', 'other'];
export const filterKind = (t) => {
  const k = kindOf(t ?? 'bus');
  return FILTER_KINDS.includes(k) ? k : 'other';
};
// Skupiny druhů v uzlu, v pořadí lišty: podle sloupků i podle toho, co z nich opravdu jede – sloupek má jen hlavní
// druh (na Prašném mostě jezdí autobusy z tramvajových nástupišť, trolejbus 58 z autobusové Palmovky, vlak
// na Masarykově nádraží patří k uzlu jen odjezdy).
export const nodeFilterKinds = (node, departures = []) => FILTER_KINDS.filter((k) => node.s.some((s) => filterKind(s.t) === k) || departures.some((d) => filterKind(d.type) === k));

// Odjezdy bez skrytých: off = Set druhů (filtr na liště i trvale skryté), lines = Set klíčů „region:linka“
// (trvale skryté; s regionem, protože po rozšíření na celou ČR bude linek „3“ hodně).
export const hiddenLineKey = (region, line) => `${region}:${line}`;
// scopeOf(odjezd) = rozsah nebo rozsahy linky (format.js lineScope); klíč jen s regionem („be:3“, dřív uložený) platí dál pro všechny dopravce
export function visibleDepartures(departures, { off = new Set(), lines = new Set(), region = 'pid', scopeOf = null } = {}) {
  if (!off.size && !lines.size) return departures;
  return departures.filter((d) => !off.has(filterKind(d.type)) && !lines.has(hiddenLineKey(region, d.line)) && !(scopeOf && [scopeOf(d)].flat().some((s) => lines.has(hiddenLineKey(s, d.line)))));
}

// Linky regionu pro výběr skryté linky: lines = [[číslo, druh, [konečné]]] ze seznamu zastávek.
// Shoda od začátku čísla (bez ohledu na velikost písmen), přesná shoda první, pak podle délky a abecedy.
// „1 brno“: první slovo je číslo linky, další zužují podle obce a konečných (v celé ČR je linek „1“ desítky).
export function searchLines(lines, query, limit = 8) {
  const plain = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const [q = '', ...place] = query.trim().toUpperCase().split(/\s+/);
  if (!q) return [];
  return lines.filter(([n, , ends = [], , , town = '']) => n.toUpperCase().startsWith(q) && place.every((w) => [town, ...ends].some((e) => plain(e).includes(plain(w)))))
    .sort((a, b) => (b[0].toUpperCase() === q) - (a[0].toUpperCase() === q) || a[0].length - b[0].length || a[0].localeCompare(b[0], 'cs', { numeric: true }))
    .slice(0, limit);
}

// Druhy dopravy v uzlu, seřazené od „největší“ (pro ikony ve výsledcích hledání a důležitost uzlu).
const KIND_ORDER = ['train', 'metro', 'tram', 'trolleybus', 'bus', 'ferry', 'funicular'];
export function nodeKinds(node) {
  const only = kindOf(node.s[0]?.t);
  if (node.s.length && node.s.every((s) => s.t === node.s[0].t)) return [only]; // skoro všechny zastávky
  const set = new Set(node.s.map((s) => kindOf(s.t)));
  return KIND_ORDER.filter((k) => set.has(k)).concat([...set].filter((k) => !KIND_ORDER.includes(k)));
}

// ---------- hledání ----------
// Názvy PID jsou mimo Prahu „Obec,Zastávka“ a plné zkratek; nádraží se často jmenuje jen obcí („Kladno“)
// nebo je schované v uzlu („Praha-Libeň“ v uzlu Nádraží Libeň). Proto:
//   - hledá se po slovech: každé slovo dotazu musí být začátkem některého slova v názvech uzlu nebo obci
//   - zkratky v názvech se rozvinou (nádr. -> nádraží, nám. -> náměstí, hl.n. -> hlavní nádraží, …)
//   - slova druhu dopravy (vlak, nádraží, metro, tram, bus, …) splní i uzel, který ten druh dopravy má
//   - výsledky se řadí podle shody názvu, pak podle důležitosti uzlu (vlak, metro, počet sloupků)

const ABBR = new Map([['nadr', 'nadrazi'], ['nam', 'namesti'], ['zel', 'zeleznicni'], ['zast', 'zastavka'], ['aut', 'autobusove'], ['sidl', 'sidliste'], ['n', 'nad']]);
const expandWords = (words) => {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    if (words[i] === 'hl' && words[i + 1] === 'n') { out.push('hlavni', 'nadrazi'); i++; } else out.push(ABBR.get(words[i]) ?? words[i]);
  }
  return out;
};
const expand = (s) => expandWords(s.split(' ')).join(' ');

// Totéž co normalize, ale po slovech s pamětí: názvů je 75 tisíc a slova se v nich opakují (rejstřík hledání se staví na telefonu).
const wordMemo = new Map();
const PLAIN = /^[a-z0-9]+$/;
const lastNames = new Map(); // tentýž název se hned po sobě ptá víckrát (obec, rejstřík, stejně pojmenované sloupky)
export function normWords(s) {
  const known = lastNames.get(s);
  if (known) return known;
  const out = [];
  for (const raw of String(s).split(/[^\p{L}\p{N}\p{M}]+/u)) {
    if (!raw) continue;
    let w = wordMemo.get(raw);
    if (w === undefined) wordMemo.set(raw, w = PLAIN.test(raw) ? raw : normalize(raw));
    if (w) out.push(w);
  }
  if (lastNames.size > 400) lastNames.clear();
  lastNames.set(s, out);
  return out;
}

// slovo dotazu -> druhy dopravy, které ho splní (stačí začátek slova, aspoň 3 znaky)
const KIND_WORDS = [
  [['vlak', 'vlaky', 'nadrazi', 'zeleznice', 'zeleznicni', 'train', 'station', 'gare', 'bahnhof', 'trein', 'station'], ['train']],
  [['metro', 'subway', 'ubahn'], ['metro']],
  [['tram', 'tramvaj', 'tramvaje', 'tramway'], ['tram']],
  [['bus', 'autobus', 'autobusy', 'autobusove'], ['bus', 'trolleybus']],
];
function kindsForWord(w) {
  if (w.length < 3) return null;
  for (const [words, kinds] of KIND_WORDS) if (words.some((x) => x.startsWith(w))) return kinds;
  return null;
}

// Hledání stojí na rejstříku: každá zastávka má svá slova (node._search) a celý seznam zastávek obrácený rejstřík slovo -> zastávky.
// Dřív se při každém písmenu procházely všechny zastávky a první písmeno čekalo na stavbu (23. 12.: 5 s na telefonu); teď se staví předem (warmSearch).
let searchVersion = 0; // změna názvu nebo obce zneplatní rejstříky
export function forgetSearch(node) { if (node._search) { delete node._search; searchVersion++; } }

function searchIndex(node) {
  if (node._search) return node._search;
  const words = []; // jen pár slov: pole je rychlejší než Set
  const add = (name) => { const list = expandWords(normWords(name)); for (const w of list) if (!words.includes(w)) words.push(w); return list; };
  const kinds = nodeKinds(node), own = add(node.n).join(' ');
  if (node.o) for (const n of node.o) add(n);
  let last = node.n;
  for (const s of node.s) if (s.n && s.n !== last) add(last = s.n);
  // ulice v závorce („Hlavní nádraží (ul.Bolzanova)“) patří ke sloupku, ne k názvu místa: ve výsledku jen „Hlavní nádraží“ a město
  const bare = (name) => (name.includes('(') ? name.replace(/\s*\((?:v\s*)?ul\.[^)]*\)\s*$/i, '') || name : name);
  const placeKey = (name) => normWords(node.m || (name.includes('(') ? name.replace(/\s*\([^)]*\)\s*$/, '') : name).split(',')[0]).join(' ');
  const part = (lat, lon, name) => { const shown = bare(name); return { lat, lon, name, key: name === node.n ? own : add(name).join(' '), shown, place: placeKey(shown), country: countryOf(node.s[0]?.g[0] ?? '', { lat, lon }) ?? undefined }; };
  const parts = node.x ? node.x.map(([lat, lon, name]) => part(lat, lon, name)) : [part(node.lat, node.lon, node.n)];
  if (node.m) add(node.m);
  if (node.ok) add(node.ok);
  const weight = (kinds.includes('train') ? 40 : 0) + (kinds.includes('metro') ? 30 : 0) + Math.min(node.s.length, 20);
  node._search = { parts, words, kinds, weight };
  return node._search;
}

const lists = new WeakMap(); // seznam zastávek -> { version, words, kinds, towns }
function listIndex(nodes) {
  let ix = lists.get(nodes);
  if (ix?.version === searchVersion && ix.size === nodes.length) return ix;
  ix = { version: searchVersion, size: nodes.length, words: new Map(), kinds: new Map(), towns: null };
  const put = (map, k, i) => { const l = map.get(k); if (l) l.push(i); else map.set(k, [i]); };
  for (let i = 0; i < nodes.length; i++) {
    const s = searchIndex(nodes[i]);
    for (const w of s.words) put(ix.words, w, i);
    for (const k of s.kinds) put(ix.kinds, k, i);
  }
  lists.set(nodes, ix);
  return ix;
}
// Připraví zastávky po kouskách (8–40 ms) v klidu po startu: before(část) jim doplní obec, pak rejstřík; ať se appka nezasekne a nečeká první písmeno.
// idle(fn) = zavolej, až bude volno; live() = platí ještě tenhle seznam? done() = hotovo.
export function warmSearch(nodes, { idle, before = () => {}, live = () => true, done = () => {}, slice = () => 8 }) {
  let i = 0;
  const run = (deadline) => {
    if (!live()) return;
    if (i >= nodes.length) { listIndex(nodes); done(); return; }
    const until = performance.now() + Math.max(slice(), Math.min(40, deadline?.timeRemaining?.() ?? 0)); // když je opravdu klid, větší kousek
    while (i < nodes.length && performance.now() < until) { const part = nodes.slice(i, i += 100); before(part); part.forEach(searchIndex); }
    idle(run);
  };
  idle(run);
}
export const searchReady = (nodes) => lists.has(nodes);
// Než je rejstřík hotový (slabý telefon ~10 s po otevření): zastávky, které mají v názvu slovo začínající jako první slovo dotazu. Hledá se rovnou
// v původních názvech výrazem s háčky, rejstřík se pak staví jen pro ně. null = dotaz je moc krátký nebo obecný, na něj se počká.
const ACCENTS = { a: 'aáäâàãå', c: 'cčç', d: 'dď', e: 'eéěëêè', i: 'iíîïì', l: 'lľĺł', n: 'nňñ', o: 'oóôöőò', r: 'rřŕ', s: 'sšś', t: 'tť', u: 'uúůüűûù', y: 'yýÿ', z: 'zžźż' };
export function quickPool(nodes, query, max = 1500) {
  const w = normalize(query).split(' ')[0];
  if (w.length < 2) return null;
  const re = new RegExp(`(?:^|[^\\p{L}\\p{N}])${[...w].map((c) => (ACCENTS[c] ? `[${ACCENTS[c]}]` : c)).join('')}`, 'iu');
  const out = [];
  for (const n of nodes) {
    if (!(re.test(n.n) || (n.m && re.test(n.m)) || n.o?.some((x) => re.test(x)) || n.x?.some((x) => re.test(x[2])))) continue;
    if (out.push(n) > max) return null;
  }
  return out.length ? out : null;
}
// Zastávky obce: obec v datech, jinak část názvu před čárkou, nebo celý název (nádraží se často jmenuje jen obcí)
export const townOfNode = (n) => n.m || (n.n.includes(',') ? n.n.split(',')[0] : null);
export function nodesInTown(nodes, town) {
  const ix = listIndex(nodes);
  if (!ix.towns) {
    ix.towns = new Map();
    for (const n of nodes) for (const k of new Set([townOfNode(n), n.m ? null : n.n])) if (k) { const l = ix.towns.get(k); if (l) l.push(n); else ix.towns.set(k, [n]); }
  }
  return ix.towns.get(town) ?? [];
}
const idMaps = new WeakMap(); // zvlášť od rejstříku hledání: kvůli ikoně u uložené zastávky se nesmí celý stavět
// připraví ho po kouskách v klidu, ať na něj nečeká první klepnutí na Odkud
export function warmIds(nodes, idle) {
  const ids = new Map();
  const run = (i) => { for (const n of nodes.slice(i, i + 4000)) ids.set(String(n.id), n); if (i + 4000 < nodes.length) idle(() => run(i + 4000)); else if (!idMaps.has(nodes)) idMaps.set(nodes, ids); };
  idle(() => run(0));
}
export function nodeById(nodes, id) {
  let ids = idMaps.get(nodes);
  if (!ids) idMaps.set(nodes, ids = new Map(nodes.map((n) => [String(n.id), n])));
  return ids.get(String(id)) ?? null;
}

// Stejné místo ve víc státech: zásahy dostanou country. Vrací Map(místo -> stát, který jde napřed): jezdí-li do jednoho vlak a do druhého ne
// (nebo má aspoň desetkrát víc zastávek), je nejspíš myšlené to (Košice na Slovensku × vesnice u Kutné Hory), ledaže je telefon u toho
// malého (do 25 km). Domácí stát se píše, jen když je to známější místo v zahraničí: šest řádků „Nová Ves · Česko“ by jen překáželo.
const BIGGER = 10, HERE_M = 25_000;
function markCountries(hits, near) {
  const places = new Map(); // místo -> Map(stát -> { n, dist })
  const home = near && countryAt(near);
  for (const h of hits) {
    h.place = h.part.place;
    h.country = h.part.country;
    if (!h.country) continue;
    const by = places.get(h.place) ?? places.set(h.place, new Map()).get(h.place);
    const c = by.get(h.country) ?? by.set(h.country, { n: 0, train: false, dist: Infinity }).get(h.country);
    c.n++;
    c.train ||= h.kinds.includes('train');
    c.dist = Math.min(c.dist, h.dist ?? Infinity);
  }
  const lead = new Map(), known = new Map(); // known = známější místo bez ohledu na polohu
  for (const [place, by] of places) {
    if (by.size < 2) continue;
    const list = [...by].sort((a, b) => b[1].train - a[1].train || b[1].n - a[1].n), [big, next] = list;
    const small = list.slice(1).some(([, c]) => c.dist < HERE_M);
    if (!(big[1].train && !next[1].train) && big[1].n < next[1].n * BIGGER) continue;
    known.set(place, big[0]);
    if (!small) lead.set(place, big[0]);
  }
  for (const h of hits) if (!((places.get(h.place)?.size ?? 0) > 1) || (h.country === home && (known.get(h.place) ?? home) === home)) h.country = undefined;
  return lead;
}

// Výsledek: { hits: [{ node, name, lat, lon, kinds }], total } — total = kolik uzlů odpovídá celkem
// country (kód státu) mají jen zásahy, jejichž obec nebo název je mezi výsledky ve víc státech (Košice, Žilina): jinde by stát jen překážel.
// near = { lat, lon }: stejnojmenné uzly (Bulovka v Praze i jinde) se mezi sebou řadí podle vzdálenosti od něj; jinak podle důležitosti.
// Části uzlu, na které dotaz míří přímo („bolzanova“, „liberec aut“): každé slovo sedí na část nebo obec, ale ne na jméno uzlu.
export function areasFor(node, query) {
  const areas = nodeAreas(node), q = expand(normalize(query)).split(' ').filter(Boolean);
  const fits = (...names) => { const w = names.filter(Boolean).flatMap((n) => [...normalize(n).split(' '), ...expand(normalize(n)).split(' ')]); return q.every((t) => w.some((v) => v.startsWith(t))); };
  return !q.length || fits(node.n, node.m) ? [] : areas.filter((a) => fits(a.name, a.full, node.m));
}

export function searchNodes(nodes, query, { limit = 12, near = null } = {}) {
  const q = normalize(query);
  if (!q) return { hits: [], total: 0 };
  const tokens = q.split(' ');
  // pro shodu s názvem se slova druhu dopravy nepočítají („Kladno vlak“ = název „Kladno“), pokud něco zbude
  const nameTokens = tokens.filter((w) => !kindsForWord(w));
  const qExp = expand((nameTokens.length ? nameTokens : tokens).join(' '));
  const first = (nameTokens.length ? nameTokens : tokens)[0];
  const all = listIndex(nodes), hits = [];
  // zastávky, které mají slovo na každé slovo dotazu; seen[i] = kolik slov dotazu už zastávka splnila
  const seen = new Uint8Array(nodes.length);
  tokens.slice(0, 250).forEach((w, k) => {
    const mark = (list) => { for (const i of list) if (seen[i] === k) seen[i] = k + 1; };
    for (const [word, list] of all.words) if (word.startsWith(w)) mark(list);
    for (const kind of kindsForWord(w) ?? []) mark(all.kinds.get(kind) ?? []);
  });
  const need = Math.min(tokens.length, 250), groups = [new Map(), new Map(), new Map(), new Map()];
  for (let i = 0; i < nodes.length; i++) {
    if (seen[i] !== need) continue;
    const node = nodes[i], ix = node._search;
    // nejlépe odpovídající část uzlu (u uzlu s víc názvy dá název v záhlaví a místo špendlíku)
    let part = null, rank = 9;
    for (const p of ix.parts) {
      const r = p.key === qExp ? 0 : p.key.startsWith(qExp) ? 1 : p.key.startsWith(first) ? 2 : 3;
      if (r < rank) { rank = r; part = p; }
    }
    hits.push({ node, name: part.shown, lat: part.lat, lon: part.lon, kinds: ix.kinds, rank, weight: ix.weight, key: part.key, part });
    // Stejný název (po zjednodušení) tvoří skupinu: ta se řadí podle nejdůležitějšího uzlu (velké nádraží nezapadne pod blízkou
    // zastávku podobného názvu), uvnitř skupiny podle vzdálenosti od near; bez near podle důležitosti.
    const g = groups[rank], was = g.get(part.key);
    if (was === undefined || was < ix.weight) g.set(part.key, ix.weight);
  }
  if (near) for (const h of hits) h.dist = distance(near.lat, near.lon, h.lat, h.lon);
  for (const h of hits) h.group = groups[h.rank].get(h.key);
  const lead = markCountries(hits, near);
  const order = (a, b) => a.rank - b.rank || b.group - a.group || a.name.length - b.name.length
    || byKey.compare(a.key, b.key) || (b.country && b.country === lead.get(b.place)) - (a.country && a.country === lead.get(a.place)) || (near ? a.dist - b.dist : 0) || b.weight - a.weight || byName.compare(a.name, b.name);
  return { hits: best(hits, limit, order).map(({ rank, weight, key, dist, place, part, group, ...h }) => h), total: hits.length };
}
const byKey = new Intl.Collator(), byName = new Intl.Collator('cs');
// Prvních `limit` v pořadí `order` (stejně jako sort + slice, jen bez řazení tisíců dalších: jedno písmeno najde i 20 tisíc zastávek)
function best(list, limit, order) {
  if (limit > 200 || list.length <= limit) return list.sort(order).slice(0, limit);
  const top = [];
  for (const h of list) {
    if (top.length === limit && order(h, top[limit - 1]) >= 0) continue;
    let i = top.length;
    while (i > 0 && order(h, top[i - 1]) < 0) i--;
    top.splice(i, 0, h);
    if (top.length > limit) top.pop();
  }
  return top;
}

// "Kladno,Sítná" s obcí Kladno -> { title: "Sítná", town: "Kladno" }; název bez obce zůstane celý.
export function splitTown(name, town) {
  if (town && name.startsWith(`${town},`)) return { title: name.slice(town.length + 1).trim(), town };
  return { title: name, town: town ?? null };
}
// Název zastávky uzlu na obrazovku: { title, town }, town = obec do podtitulku (null, když už je v názvu). node.full = obec v názvu
// nechat (jen slovenské linkové autobusy, geo.js attachTowns); všude jinde se odděluje jako dřív.
// max = nejvíc znaků, které se na místo vejdou: delší název se rozdělí, jinak by se uřízl konec, podle kterého se zastávky liší
// Pravidla (docs/NAZVY.md): obecný název nestojí sám („Humpolec, aut. nádr.“) a obec se neopakuje („Jihlava město“ / nic).
export function nodeTitle(name, node, max = Infinity) {
  const cut = splitTown(name, node?.m);
  if (cut.title === name) return startsWithTown(name, cut.town) ? { title: name, town: null } : cut;
  if ((node?.full && name.length <= max) || isGeneric(cut.title)) return { title: fullName(name), town: null };
  return { title: fullName(cut.title), town: cut.town };
}
// celé jméno na jeden řádek (Cesty, Sledované): jak ho píše zdroj, jen s mezerou za čárkou
export const fullName = (name) => name.replace(/\s*,\s*/g, ', ');
const startsWithTown = (name, town) => { const a = normWords(name), b = town ? normWords(town) : []; return b.length > 0 && b.every((w, i) => a[i] === w); };

// Obecné názvy (škola, rozc., aut.nádr., Pražská): stejné místo aspoň v 10 obcích. Pozná se ze seznamu zastávek, žádný seznam slov ani měst.
const GENERIC_TOWNS = 10;
const genericKey = (place) => place.replace(/\s+/g, '').toLowerCase();
let generic = new Set();
export function learnGeneric(nodes) {
  const towns = new Map();
  for (const { n } of nodes) {
    const i = n.indexOf(',');
    if (i < 0) continue;
    const k = genericKey(n.slice(i + 1));
    const set = towns.get(k) ?? towns.set(k, new Set()).get(k);
    if (set.size < GENERIC_TOWNS) set.add(n.slice(0, i));
  }
  generic = new Set([...towns].filter(([, set]) => set.size >= GENERIC_TOWNS).map(([k]) => k));
  return generic.size;
}
const isGeneric = (place) => generic.has(genericKey(place));

// Cíl spoje k zobrazení: CHAPS píše „Praha,Zličín“ bez mezery. Jen na obrazovku; uložené oblíbené a pravidla porovnávají původní text.
export const headText = (head) => (typeof head === 'string' ? head.replace(/,(?=\p{L})/gu, ', ') : head);

const plainName = (name) => name.replace(/\s*\([^)]*\)/g, '').trim(); // „Anděl (ul. Plzeňská)“
// Jméno zastávky ve společném uzlu, jen když se liší od záhlaví (title): pod „Jihlava město“ má trolejbus „Městské nádraží“, vlak nic.
export function stopLabel(stop, node, title) {
  const name = plainName(stop?.n ?? node.n);
  if (!node.m && name.includes(',')) node = { ...node, m: name.split(',')[0].trim() }; // než se načtou obce
  const own = nodeTitle(name, node).title;
  const same = new Set([title, `${node.m ?? ''} ${title}`, splitTown(title, node.m).title].map(normalize));
  // „Brno, Královo Pole, nádraží“ pod „Královo Pole, nádraží“ je totéž jméno, jen s městem navíc
  return [own, name, splitTown(name, node.m).title].some((x) => same.has(normalize(x))) || normalize(name).endsWith(` ${normalize(title)}`) ? null : own;
}
// Malý řádek pod záhlavím: obec, a když už je nahoře, jiná jména zastávek v uzlu (nejvýš dvě).
export function nodeSub(name, node, title = nodeTitle(name, node).title) {
  const { town } = nodeTitle(name, node);
  if (town) return town;
  return [...new Set(node.s.map((s) => stopLabel(s, node, title)).filter(Boolean))].slice(0, 2).join(' · ') || null;
}
// Okres do malého řádku; „Město Brno“ u „Královo Pole, nádraží“ je prostě Brno, a u „Brno hlavní nádraží“ nic
export function okresLabel(node, title) {
  const city = node.ok?.match(/^Město (.+)$/)?.[1];
  if (!node.ok || ` ${normalize(title)} `.includes(` ${normalize((city ?? node.ok).replace(/-město$/, ''))} `)) return null;
  return city ? { city } : { okres: node.ok };
}
// „ze zastávky Dům kultury, Jihlava“: zastávka vždy první, obec za ní (jen když ji zdroj píše)
export function fromName(stop, node) {
  const name = stop.n ?? node.n;
  const { title, town } = nodeTitle(name, node);
  return town && name.startsWith(`${town},`) ? `${title}, ${town}` : title;
}
// Jména na ose spoje: [{ title, town }]. Zastávka první, obec za ní, jen když spoj jede přes víc obcí (pozná se z něj samého).
export function axisNames(names) {
  const parts = names.map((n) => { const i = n.indexOf(','); return i < 0 ? { town: n, rest: null } : { town: n.slice(0, i).trim(), rest: n.slice(i + 1).trim() }; });
  const many = new Set(parts.map((p) => p.town)).size > 1;
  return parts.map((p, i) => (p.rest === null || isGeneric(p.rest) ? { title: fullName(names[i]), town: null } : { title: fullName(p.rest), town: many ? p.town : null }));
}

// ---------- odjezdy ----------

export const stopKey = (stop) => stop.g[0];
export const lineKey = (stop, line) => `${stopKey(stop)}|${line}`;
export const depTime = (d) => Date.parse(d.predicted ?? d.scheduled);
export const minutesUntil = (t, now) => Math.floor((t - now) / 60_000);

export const GONE_MS = 30_000; // odjezd se ukazuje ještě 30 s po čase odjezdu
export const RECENT_MS = 10 * 60_000; // „Právě odjelo“: posledních 10 minut (proxy je posílá ve stejném dotazu)
export const RECENT_MAX = 10; // a nejvýš 10 spojů

// Oblíbené platí jen pro konkrétní sloupek (zastávku v daném směru), nikdy pro celý uzel ani celou linku:
// favs.stops = Set<stopKey> (všechny linky ve sloupku), favs.lines = Set<lineKey> (linka v tomto sloupku).
export function nodeHasFavs(node, favs) {
  return node.s.some((stop) => favs.stops.has(stopKey(stop)) || [...favs.lines].some((k) => k.startsWith(`${stopKey(stop)}|`)));
}

// Všechny odjezdy uzlu jako řádky (každý odjezd zvlášť), s vazbou na sloupek a oblíbené.
function rowsOf(node, departures, favs) {
  const byId = new Map();
  node.s.forEach((stop) => stop.g.forEach((id) => byId.set(id, stop)));
  const out = [];
  for (const d of departures) {
    const stop = byId.get(d.stop);
    if (!stop) continue;
    const favLine = favs.lines.has(lineKey(stop, d.line));
    const favStop = favs.stops.has(stopKey(stop));
    out.push({
      stop, key: stopKey(stop), line: d.line, type: d.type, headsign: d.headsign, name: d.name ?? null, night: Boolean(d.night),
      platform: platOf(d) ?? stop.p ?? null, platformLive: Boolean(d.platformLive), ...(d.platformOk ? { platformOk: true } : {}), favLine, favStop, fav: favLine || favStop,
      t: depTime(d), realtime: isLive(d), delay: d.delay ?? null, ...(d.said ? { said: true } : {}), canceled: Boolean(d.canceled),
      trip: d.trip ?? null, scheduled: d.scheduled, stopId: d.stop, partial: Boolean(d.partial), ends: d.ends ?? null, detour: Boolean(d.detour), diverted: Boolean(d.diverted), theory: Boolean(d.theory), color: d.color ?? null, via: d.via ?? null, viaDetour: d.viaDetour ?? null, textColor: d.textColor ?? null, nextStop: d.nextStop ?? null,
    });
  }
  return out.sort((a, b) => a.t - b.t);
}

// Živý údaj, ne řád: nulu u spoje za víc než hodinu posílá zdroj předem každému (Jihlava město, vlak ve 3:35 byl večer „živě“).
// Spoj, který už jede (run ze serveru), ji má doopravdy: vlak na cestě dvě hodiny a včas je živý i hodinu před mou stanicí.
export const isLive = (d, now = Date.now()) => Boolean(d.realtime) && (Boolean(d.delay) || Boolean(d.run) || depTime(d) - now < 3_600_000);

const lineDir = (r) => `${r.key}|${r.line}|${r.headsign}`;

// Další odjezdy za oknem tabule (server: follow, jen podle řádu) po řádcích linka + cíl: Map(lineDir -> [{ t, trip, scheduled }])
function followOf(node, follow) {
  const out = new Map();
  if (!follow?.length) return out;
  const byId = new Map();
  node.s.forEach((stop) => stop.g.forEach((id) => byId.set(id, stop)));
  for (const f of follow) {
    const stop = byId.get(f.stop);
    if (!stop) continue;
    const k = lineDir({ key: stopKey(stop), line: f.line, headsign: f.headsign });
    if (!out.has(k)) out.set(k, []);
    out.get(k).push({ t: Date.parse(f.scheduled), trip: f.trip ?? null, scheduled: f.scheduled, realtime: false, delay: null, canceled: false, later: true });
  }
  for (const list of out.values()) list.sort((a, b) => a.t - b.t);
  return out;
}
// doplní časy řádku do n: jen pozdější než poslední načtený a jiné spoje (s „Dalšími odjezdy“ už můžou být v datech)
function topUp(times, more, n, last) {
  if (!more || times.length >= n) return times;
  const trips = new Set(times.map((x) => x.trip).filter(Boolean));
  for (const x of more) {
    if (times.length >= n) break;
    if (x.t > last && !trips.has(x.trip)) times.push(x);
  }
  return times;
}

// Výchozí zobrazení „Seznam“:
//   favRows  „Oblíbené linky“: každá oblíbená linka a směr jednou, nejbližší odjezd a další dva (rest = časy)
//   rows     „Všechny odjezdy“: každý odjezd zvlášť podle času; oblíbené mají jen plnou hvězdičku
// onlyFavs: rows jen oblíbené, favRows prázdné (sekce nahoře by opakovala totéž)
// Oblíbený celý sloupek (hvězdička u směru) platí jen v Po směrech; tady rozhodují jen oblíbené linky.
// viaFav: Moje místa „mezi oblíbenými“ (ID míst): spoje, které tudy jedou, se zařadí k oblíbeným (bez hvězdičky)
export function listView(node, departures, favs, { now = Date.now(), onlyFavs = false, limit = 40, viaFav = null, follow = null } = {}) {
  const future = rowsOf(node, departures, { stops: new Set(), lines: favs.lines }).filter((r) => r.t >= now - GONE_MS);
  const mine = (r) => r.fav || Boolean(viaFav && r.via?.some((id) => viaFav.has(id)));
  const rows = (onlyFavs ? future.filter(mine) : future).slice(0, limit);
  const favRows = [];
  // oblíbená linka a cíl jednou za celý uzel, i když jede z víc sloupků (9. 12.: Palmovka, 3 → Kobylisy z D i z F)
  const lh = (r) => `${r.line}|${r.headsign}`;
  const seen = new Map();
  if (!onlyFavs) {
    for (const r of future) {
      if (!mine(r)) continue;
      const k = lh(r);
      if (seen.has(k)) { seen.get(k).rest.push({ t: r.t, trip: r.trip }); continue; }
      const row = { ...r, rest: [] };
      seen.set(k, row);
      favRows.push(row);
    }
    // další dva odjezdy vždy, když je řád zná – i za víc než hodinu (follow)
    const more = new Map();
    for (const [k, list] of followOf(node, follow)) {
      const key = k.split('|').slice(-2).join('|'); // bez sloupku: linka|cíl
      more.set(key, [...(more.get(key) ?? []), ...list].sort((a, b) => a.t - b.t));
    }
    for (const r of favRows) {
      const rest = r.rest.slice(0, 2);
      r.rest = topUp(rest, more.get(lh(r)), 2, Math.max(r.t, ...rest.map((x) => x.t))).map((x) => x.t);
    }
  }
  // oblíbená linka, která v okně nejede: řádek z nejbližších odjezdů podle řádu (server: follow s fav, i zítra);
  // linka a cíl, které už řádek mají, ne podruhé
  const later = [];
  for (const r of favLater(node, follow, favs, now)) {
    const k = lh(r);
    if (seen.has(k)) continue;
    seen.set(k, r);
    later.push(r);
  }
  if (onlyFavs) rows.push(...later);
  else favRows.push(...later);
  return { favRows, rows };
}

function favLater(node, follow, favs, now) {
  if (!follow?.length || !favs.lines.size) return [];
  const byId = new Map();
  node.s.forEach((stop) => stop.g.forEach((id) => byId.set(id, stop)));
  const out = new Map();
  for (const f of follow) {
    const stop = f.fav ? byId.get(f.stop) : null;
    if (!stop || !favs.lines.has(lineKey(stop, f.line))) continue;
    const t = Date.parse(f.scheduled);
    if (!(t > now)) continue;
    const k = lineDir({ key: stopKey(stop), line: f.line, headsign: f.headsign });
    if (out.has(k)) { out.get(k).rest.push(t); continue; }
    out.set(k, {
      stop, key: stopKey(stop), line: f.line, type: f.type ?? 'bus', headsign: f.headsign, name: null, night: false,
      platform: stop.p ?? null, platformLive: false, favLine: true, favStop: false, fav: true,
      t, realtime: false, delay: null, canceled: false, trip: f.trip ?? null, scheduled: f.scheduled, stopId: f.stop,
      partial: false, detour: false, color: null, via: null, viaDetour: null, textColor: null, nextStop: null, later: true, rest: [],
    });
  }
  return [...out.values()].map((r) => ({ ...r, rest: r.rest.sort((a, b) => a - b).slice(0, 2) })).sort((a, b) => a.t - b.t);
}

// ---------- Moje místa ----------
// Místo: { id, name (vlastní název nebo null), stopName, node (uzel aplikace), stops: [ID sloupků], fav, win }
//   win = null (pořád) nebo { days: [1..7], from, to } v minutách dne (Praha); platí od „from“ do „to“ (bez „to“)
export const MY_PLACES_MAX = 20;
export const placeLabel = (p) => p.name || p.stopName;
const WD = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export function placeActive(p, now = Date.now()) {
  if (p?.until && ymdPrague(now) > p.until) return false; // dočasné místo: platí do konce dne until (Praha)
  if (!p?.win) return true;
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Prague', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now));
  const get = (k) => parts.find((x) => x.type === k)?.value;
  const wd = WD.indexOf(get('weekday')) + 1;
  const m = Number(get('hour')) * 60 + Number(get('minute'));
  return p.win.days.includes(wd) && m >= p.win.from && m < p.win.to;
}

// „Právě odjelo“: odjezdy za posledních 10 minut, nejčerstvější první, nejvýš 10 (bez zrušených).
export function recentDepartures(node, departures, favs, { now = Date.now(), onlyFavs = false } = {}) {
  return rowsOf(node, departures, favs)
    .filter((r) => r.t < now - GONE_MS && r.t >= now - RECENT_MS && !r.canceled && (!onlyFavs || r.fav))
    .sort((a, b) => b.t - a.t)
    .slice(0, RECENT_MAX);
}

// Zobrazení „Po směrech“: jedna skupina na sloupek (nástupiště, směr).
//   collapsed: výchozí = sbalený, pokud sloupek nemá oblíbenou linku; volba uživatele (collapsed[key]) má přednost
//   rows: jeden řádek na linku a cíl s nejbližšími časy (times), oblíbené první; chips: 5 nejbližších odjezdů
// Pořadí se při obnově dat NEMĚNÍ (dřív podle nejbližšího odjezdu – skupiny poskakovaly, test na Palmovce):
//   1. oblíbené sloupky (favStop) v pořadí, které si uživatel nastavil (pořadí ve favs.stops), 2. sloupek nejblíž poloze (near = { lat, lon }, jen když sloupky mají
//   souřadnice a poloha je u uzlu), 3. sloupky s oblíbenou linkou, 4. ostatní podle označení (A, B, … metro, vlak).
// off: skryté druhy dopravy (Set filterKind) – sloupek takového druhu bez odjezdů zmizí celý.
const TIMES = 3;
const NEAR_MAX_M = 600; // dál od uzlu poloha „nejbližší sloupek“ neurčuje (ručně vybraná zastávka)
export function directionGroups(node, departures, favs, { now = Date.now(), onlyFavs = false, collapsed = {}, near = null, off = new Set(), follow = null } = {}) {
  const all = rowsOf(node, departures, favs).filter((r) => r.t >= now - GONE_MS);
  const more = followOf(node, follow);
  let nearest = null;
  const dist = new Map(); // stopKey -> vzdálenost od polohy (jen když je poloha u uzlu)
  if (near) {
    let best = NEAR_MAX_M;
    for (const stop of node.s) {
      if (!stop.a) continue;
      const d = distance(near.lat, near.lon, stop.a[0], stop.a[1]);
      dist.set(stopKey(stop), d);
      if (d < best) { best = d; nearest = stopKey(stop); }
    }
    if (!nearest) dist.clear();
  }
  const out = [];
  for (const stop of node.s) {
    const key = stopKey(stop);
    const mine = all.filter((r) => r.key === key && (!onlyFavs || r.fav));
    const favStop = favs.stops.has(key);
    const hasFav = favStop || [...favs.lines].some((k) => k.startsWith(`${key}|`));
    if (onlyFavs && !hasFav) continue;
    if (!mine.length && off.has(filterKind(stop.t))) continue;
    const merged = new Map();
    for (const r of mine) {
      const k = lineDir(r);
      if (!merged.has(k)) merged.set(k, { ...r, times: [] });
      const row = merged.get(k);
      if (row.times.length < TIMES) row.times.push({ t: r.t, realtime: r.realtime, delay: r.delay, canceled: r.canceled, trip: r.trip, scheduled: r.scheduled });
    }
    for (const [k, row] of merged) topUp(row.times, more.get(k), TIMES, row.times.at(-1).t); // další odjezdy i za oknem
    const rows = [...merged.values()].sort((a, b) => b.favLine - a.favLine || a.t - b.t);
    out.push({
      stop, key, hasFav, favStop, nearest: key === nearest, dist: dist.get(key) ?? null, rows,
      collapsed: collapsed[key] ?? !hasFav,
      chips: mine.slice(0, 5),
      next: rows.length ? Math.min(...rows.map((r) => r.t)) : Infinity,
    });
  }
  const rank = (g) => (g.favStop ? 0 : g.nearest ? 1 : g.hasFav ? 2 : 3);
  const favOrder = [...favs.stops];
  return out.sort((a, b) => rank(a) - rank(b) || (a.favStop && b.favStop ? favOrder.indexOf(a.key) - favOrder.indexOf(b.key) : 0) || kindRank(a.stop) - kindRank(b.stop) || groupLabel(a.stop).localeCompare(groupLabel(b.stop), 'cs', { numeric: true }));
}

// Abecední pořadí sloupků: písmeno nástupiště; metro a vlak za autobusy a tramvajemi.
const kindRank = (stop) => ({ metro: 1, train: 2 })[kindOf(stop.t)] ?? 0;
const groupLabel = (stop) => `${stop.t} ${stop.p ?? ''} ${stop.n ?? ''}`.replace(/^(tram|bus|trolleybus) /, '');

// Uložená (oblíbená) zastávka: název části uzlu a její souřadnice (špendlík se zapíchne tam).
export function placeOf(node, name) {
  const part = node.x?.find((p) => p[2] === name);
  return { id: node.id, name, lat: part ? part[0] : node.lat, lon: part ? part[1] : node.lon };
}

// ---------- osa spoje (detail) a sledovaná jízda ----------
// Poloha vozu, časy příjezdu a fáze počítá proxy/ride.js (rideState) – stejně jako server pro upozornění.
// Tady jen převod do tvaru, se kterým pracuje vzhled (osa, karta, mapa):
//   stops: [{ id, name, platform, seq, sched, pred, passed, mine, skipped, off }]  pred = odhad příjezdu (odjezdu u mé zastávky)
//   vehicle: index zastávky, kde vůz stojí (vehicleAt) nebo kam jede; −1 = ještě nevyjel / nevíme
//   live = poloha od dopravce nebo živé časy (ne jen řád); stale = zpráva o poloze je stará; st = celý výsledek rideState
// memo drží volající (poloha se nevrací zpět), exit = výstup sledované jízdy (fáze).
// phone = poloha telefonu { lat, lon, acc, at } jen u sledované jízdy: když telefon ve voze jede, zpřesní polohu (ride.js).
export function tripTimeline(trip, { stopId, name = null, scheduled, delay = null, now = Date.now(), memo = {}, exit = null, phone = null }) {
  const view = Number.isFinite(delay) && !Number.isFinite(trip?.boardDelay) ? { ...trip, boardDelay: delay } : trip;
  const st = rideState(view, { stopId, name, scheduled, exit }, now, memo, { phone });
  if (!st) return null;
  const raw = trip.stops;
  const n = raw.length;
  const lastShift = st.stops.reduce((a, s) => (s.eta != null ? s.eta - s.sched : a), st.delay * 1000);
  const stops = st.stops.map((s, i) => ({
    id: s.id, name: bareName(s.name), platform: platOf(raw[i]) ?? namePlat(s.name), platformLive: Boolean(raw[i].platformLive), ...(raw[i].platformOk ? { platformOk: true } : {}), seq: s.seq,
    sched: s.sched, pred: s.eta ?? s.sched + lastShift, passed: s.passed, mine: i === st.mine, skipped: s.skipped, ...(s.approx || trip.said ? { approx: true } : {}), ...(s.carrier != null ? { carrier: s.carrier } : {}), off: Boolean(raw[i].off), notice: Boolean(raw[i].notice), ...(raw[i].notice === 'detour' ? { moved: true } : {}),
  }));
  const v = trip.vehicle;
  // Výstup na konečné: konec určí fáze (ride.js), ne samotný dojezd – ten může být jen dopočet (31. 12., 413: karta zmizela 300 m a 1,8 km před cílem)
  const ended = v?.state === 'after_track' || (st.at && st.cur >= n - 1 && (st.exit < 0 || st.phase === 'done' || now > st.stops[n - 1].sched + Math.max(0, st.delay) * 1000 + 5 * 60_000)) || (st.source === 'schedule' && Math.max(st.stops[n - 1].sched, st.stops[n - 1].eta ?? 0) + 30 * 60_000 < now);
  if (ended) for (const s of stops) s.passed = true;
  const vehicle = st.pos < 0 ? -1 : st.at || st.next < 0 ? st.cur : st.next;
  return {
    stops, mine: st.mine, vehicle, vehicleAt: st.at, ended, live: st.source === 'gps' || st.source === 'times' || st.source === 'phone', real: st.source === 'gps' || st.source === 'phone',
    stale: st.stale, delay: st.delay, ...(trip.said ? { said: true } : {}), canceled: Boolean(trip.canceled), detour: Boolean(trip.detour), notices: trip.notices ?? [], cut: cutOf(stops), progress: st.pos < 0 ? null : st.pos, st,
  };
}

// Odhad polohy vozu, když ji dopravce neposílá: mezi dvěma zastávkami podle času (plán + zpoždění), po trase
// linky (path), jinak po spojnici. null = spoj ještě nevyjel nebo už dojel.
//   times = [ms] po zastávkách (tripTimeline stops[].pred), coords = [{ lat, lon }] ve stejném pořadí
export function estimatePosition(times, coords, path, now = Date.now()) {
  let a = -1;
  for (let i = 0; i < times.length; i++) if (times[i] <= now && Number.isFinite(coords[i]?.lat)) a = i;
  if (a < 0) return null;
  const b = times.findIndex((x, i) => i > a && Number.isFinite(coords[i]?.lat));
  if (b < 0) return null;
  const f = Math.min(1, Math.max(0, (now - times[a]) / Math.max(1, times[b] - times[a])));
  const from = coords[a];
  const to = coords[b];
  let line = [[from.lat, from.lon], [to.lat, to.lon]];
  if (path?.length > 1) {
    const nearest = (p, start) => {
      let best = start;
      let bestD = Infinity;
      for (let i = start; i < path.length; i++) {
        const d = distance(p.lat, p.lon, path[i][0], path[i][1]);
        if (d < bestD) { bestD = d; best = i; }
      }
      return best;
    };
    const i = nearest(from, 0);
    const j = nearest(to, i);
    if (j > i) line = path.slice(i, j + 1);
  }
  const len = line.slice(1).map((p, k) => distance(line[k][0], line[k][1], p[0], p[1]));
  let rest = f * len.reduce((x, y) => x + y, 0);
  for (let k = 0; k < len.length; k++) {
    if (rest <= len[k]) {
      const part = len[k] ? rest / len[k] : 0;
      return { lat: line[k][0] + (line[k + 1][0] - line[k][0]) * part, lon: line[k][1] + (line[k + 1][1] - line[k][1]) * part };
    }
    rest -= len[k];
  }
  return { lat: to.lat, lon: to.lon };
}

import { countryOf, countryAt } from '../../proxy/countries.js';
import { rideOver, rideState } from '../../proxy/ride.js';
import { sameTripId } from '../../proxy/timetable/buckets.js';
export { rideState } from '../../proxy/ride.js';
import { ymdPrague, pragueMs } from '../../proxy/rules.js';
export { ymdPrague, pragueMs, RULE_TOL_MS, RULE_WINDOW_MS, weekdayOf, ruleDays, matchRule } from '../../proxy/rules.js';
// Zapamatovaná kolej připnutého spoje: { cur = platná, was = ta, co platila před ní }. seen = potvrzená zdrojem.
// Vrací nový stav, nebo null, když se nic nemění. Škrtá se vždy jen ta poslední neplatná (3 → 2 → 3 = škrtnutá 2).
export function platTrack(state, initial, seen) {
  const cur = state?.cur ?? initial ?? null;
  if (!seen || (cur && normPlat(cur) === normPlat(seen))) return null;
  // táž kolej podrobněji („2“ → „2/2“): zapsat, ale změna to není; stručnější zápis nic nemění
  if (cur && samePlat(cur, seen)) return String(seen).length > String(cur).length ? { cur: String(seen), was: state?.was ?? null } : null;
  return { cur: String(seen), was: cur };
}
export { rideNotices, noticeFor, VIBRATE, normPlat, samePlat, bareName, xferToText } from '../../proxy/ride-notice.js';
import { bareName, namePlat, normPlat, samePlat } from '../../proxy/ride-notice.js';
export { normalizeLead, adjustLead, LEAD_DEFAULT } from '../../proxy/lead.js';

// Zrušená část trasy (zastávky skipped z živého feedu): souvislé úseky { from, to, ends }.
//   from = poslední zastávka před úsekem, která se jede (null = úsek začíná na začátku), to = poslední zrušená,
//   ends = úsek sahá až do cíle (spoj končí ve `from`).
export function cutOf(stops) {
  const out = [];
  for (let i = 0; i < stops.length; i++) {
    if (!stops[i].skipped) continue;
    let j = i;
    while (j + 1 < stops.length && stops[j + 1].skipped) j++;
    out.push({ from: i > 0 ? stops[i - 1].name : null, fromIdx: i - 1, to: stops[j].name, toIdx: j, ends: j === stops.length - 1, starts: i === 0, after: stops[j + 1]?.name ?? null });
    i = j;
  }
  return out;
}


// ---------- připnuté a sledované spoje ----------
// Připnutý spoj = jeden konkrétní odjezd (sloupek + ID spoje z Golemia; bez ID linka, cíl a plánovaný čas).
// track = sledovat jízdu: po odjezdu připnutí nezmizí, ale ukazuje další zastávku (podle polohy vozu)
// exit  = výstupní zastávka { id, seq, name }: po odjezdu vozu z ní sledování skončí samo

// Nástupiště / kolej pro rámeček: jen číslo, bez „nást.“ / „kol.“. Když zdroj pošle obojí (platform = nástupiště,
// trackNo = kolej), ukáže se „3/5“ – nástupiště první, jako na tabulích SŽ. Jen jedno = jen to jedno.
export function platOf(d) {
  const p = d?.platform ?? null;
  const k = d?.trackNo ?? null;
  return p && k && !d.platformTrack ? `${p}/${k}` : p ?? k;
}

export const pinId = (d) => `${d.stopId ?? d.stop}|${d.trip ? `${d.trip}${d.scheduled ? `@${ymdPrague(Date.parse(d.scheduled))}` : ''}` : `${d.line}>${d.headsign}@${d.scheduled}`}`;

export function makePin(info, { track = false, exit = null } = {}) {
  return {
    id: pinId(info), stopId: info.stopId, tripId: info.trip ?? null, line: info.line, type: info.type, headsign: info.headsign,
    name: info.name ?? null, night: Boolean(info.night), label: info.label, scheduled: info.scheduled, scheduledMs: Date.parse(info.scheduled),
    lastT: info.t, addedAt: Date.now(), track, exit, departed: false, platform: info.platform ?? null,
    // barva linky (Belgie: vlastní barvy dopravců) – bez ní měl sledovaný spoj výchozí barvu druhu (9. 12.: STIB 8 červeně)
    color: info.color ?? null, textColor: info.textColor ?? null,
  };
}

// ID spoje se opakuje den co den: stejný spoj = stejné ID a stejný den (odjezd podle řádu do 12 h od připnutého)
const sameTrip = (d, pin) => d.stop === pin.stopId && (pin.tripId
  ? sameTripId(d.trip, pin.tripId) && !(Math.abs(Date.parse(d.scheduled) - pin.scheduledMs) > 12 * 3_600_000)
  : d.line === pin.line && d.headsign === pin.headsign && d.scheduled === pin.scheduled);

// Stav připnutého spoje podle čerstvých odjezdů z jeho zastávky (před odjezdem).
//   ok        jede, t = skutečný (předpovězený) odjezd
//   canceled  Golemio spoj označilo za zrušený (zůstane 10 min po plánovaném čase)
//   missing   zmizel z tabule dřív, než měl odjet: zrušen, nebo vypadl z dat (ověřit u dopravce)
//   stale     nemáme čerstvá data (offline, chyba): ukazuje se naposledy známý čas
//   done      odjel (nebo zrušený už je dávno po čase): připnutí se zahodí, sledovaný spoj jede dál
//   planned   pojede později, než sahají odjezdy z tabule (hodiny, dny dopředu): čas podle řádu
// `fresh` = v poslední době se data pro tuto zastávku podařilo stáhnout.
export const PLANNED_MS = 50 * 60_000; // tabule sahá 60 min dopředu; dál je připnutý spoj „podle řádu“
export function pinStatus(pin, departures, { now = Date.now(), fresh = true } = {}) {
  const d = departures.find((x) => sameTrip(x, pin));
  if (d && fresh) {
    const t = depTime(d);
    const scheduled = Date.parse(d.scheduled);
    if (d.canceled) return now > scheduled + 10 * 60_000 ? { state: 'done', canceled: true } : { state: 'canceled', t: scheduled, scheduled };
    if (t < now - 20_000) return { state: 'done' }; // odpočet došel na nulu a uplynulo 20 s
    return { state: 'ok', t, scheduled, delay: d.delay, realtime: d.realtime, color: d.color ?? null, textColor: d.textColor ?? null, platform: platOf(d), platformLive: Boolean(d.platformLive), ...(d.platformOk ? { platformOk: true } : {}), partial: Boolean(d.partial) };
  }
  if (pin.scheduledMs > now + PLANNED_MS) return { state: 'planned', t: pin.scheduledMs, scheduled: pin.scheduledMs };
  const last = pin.lastT ?? pin.scheduledMs;
  if (!fresh) return now > last + 5 * 60_000 ? { state: 'done' } : { state: 'stale', t: last, scheduled: pin.scheduledMs };
  if (now >= last - 45_000) return { state: 'done' }; // odjel: odjezdy z tabule mizí v čase odjezdu (resp. po 15 min)
  return { state: 'missing', t: last, scheduled: pin.scheduledMs };
}

// Sledovaná jízda podle osy spoje (tripTimeline):
//   riding    jede; next = příští zastávka (pred = předpokládaný příjezd), at = vůz v ní právě stojí
//   exit-next příští zastávka je výstupní (výrazné upozornění) – JEN podle živé polohy vozu. Hlásí se už ve
//             chvíli, kdy vůz stojí v zastávce před výstupem nebo do ní dojede do 30 s (test 29. 11.: hlášení
//             až po vystoupení bylo pozdě); exitNow = vůz stojí ve výstupní zastávce
//   approx    vůz nehlásí polohu (jen jízdní řád, vlak bez realtime): zastávky jsou odhad podle času, takže
//             žádné „vystupuješ“ – spoj může mít 10 min zpoždění a výstup může být ještě tři zastávky daleko.
//             Přesné upozornění tu dá až poloha telefonu (plán: docs/PLAN.md).
//   done      vůz odjel z výstupní zastávky, nebo dojel do cíle; bez polohy až 30 min po čase výstupu
//             podle řádu (rezerva na zpoždění); pojistka 3 h po odjezdu
//   unknown   bez osy / bez dat
// Zrušení na MÉ trase (od nástupu do výstupu, bez výstupu do cíle): klíč textu a jeho údaje, nebo null.
// Co je zrušené mimo ni, se neřeší. boarded = už jedu (má nástupní zastávka nevadí).
export function myCut(tl, exit, boarded = false) {
  if (!tl?.cut.length) return null;
  const mine = tl.mine;
  const ex = exit ? exitIndex(tl.stops, exit, mine) : -1;
  if (!boarded && tl.stops[mine]?.skipped) return { key: 'rides.cutBoard', vars: {}, board: true };
  const cuts = tl.cut.filter((c) => c.toIdx > mine && (ex < 0 || c.fromIdx < ex));
  const atExit = ex >= 0 ? cuts.find((c) => c.toIdx >= ex) : null;
  if (atExit) {
    return atExit.ends ? { key: 'rides.cutExitEnds', vars: { stop: atExit.from ?? '–' }, exit: true }
      : { key: 'rides.cutExit', vars: { from: atExit.from ?? '–', to: atExit.to }, exit: true };
  }
  const tail = ex < 0 ? cuts.find((c) => c.ends) : null;
  if (tail) return { key: 'rides.cutEnds', vars: { stop: tail.from ?? '–' } };
  // jedna vynechaná zastávka, kde nevystupuji, mi nevadí; delší úsek ano (tím vozem nejspíš nedojedu)
  const part = cuts.find((c) => c.toIdx - Math.max(c.fromIdx, mine) > 1);
  return part ? { key: 'rides.cutPart', vars: { from: part.from ?? '–', to: part.after ?? part.to }, at: part.fromIdx } : null;
}

// Odklon hlášený dopravcem na kartě sledované jízdy: { stop, mine: true } = týká se nástupu nebo výstupu (výrazně), { stop } = jen zastávky po
// cestě (tichý řádek), null = jinde na lince (většina: u TEC má odklon 46 % spojů, ale nástup nebo výstup jen 6 %). Bez zvoleného výstupu jen nástup.
export function detourOn(tl, exit, boarded = false) {
  if (!tl || tl.canceled || !tl.stops.some((s) => s.moved)) return null;
  const ex = exit ? exitIndex(tl.stops, exit, tl.mine) : -1, bad = (i) => i >= 0 && tl.stops[i]?.moved && !tl.stops[i].skipped && !tl.stops[i].passed;
  if (!boarded && bad(tl.mine)) return { stop: tl.stops[tl.mine].name, mine: true };
  if (bad(ex)) return { stop: tl.stops[ex].name, mine: true };
  for (let i = tl.mine + 1; i < ex; i++) if (bad(i)) return { stop: tl.stops[i].name };
  return null;
}
// Otisk hlášení o odklonu: skrytý řádek se u linky vrátí, až když dopravce text změní
export function detourKey(line, notices = []) {
  let h = 5381;
  for (const c of JSON.stringify([line, ...notices.filter((n) => n.kind === 'detour').map((n) => [n.head, n.text])])) h = ((h * 33) ^ c.codePointAt(0)) >>> 0;
  return h.toString(36);
}

// „Jen sleduji, nejedu“ (pin.watch): karta ukazuje, kde vůz je a kdy dojede, bez výzev k výstupu
export const watchState = (ts) => (['prepare', 'exit-next'].includes(ts?.state) ? { ...ts, state: 'riding', exitNow: false } : ts);

export function trackState(pin, tl, now = Date.now()) {
  // konec se počítá od dojezdu a ne, dokud se vůz hlásí (ride.js rideOver; stejně počítá server)
  const endT = tl?.stops?.length ? Math.max(...tl.stops.slice(-2).map((s) => Math.max(s.sched ?? 0, s.pred ?? 0))) : pin.endAt ?? pin.arrMs ?? null;
  if (rideOver({ scheduled: pin.scheduledMs, arrive: endT, seen: tl?.st?.source === 'gps' && !tl.st.stale ? now : null }, now)) return { state: 'done' };
  if (!tl) return { state: 'unknown' };
  const st = tl.st;
  if (tl.ended || st.phase === 'done') return { state: 'done' };
  const exitIdx = st.exit;
  // zrušený spoj během jízdy kartu nesmaže; končí půl hodiny po tom, co měl být ve výstupní (bez ní v cíli: tl.ended)
  if (st.phase === 'canceled' && exitIdx >= 0 && now > tl.stops[exitIdx].sched + 30 * 60_000) return { state: 'done' };
  const exit = exitIdx >= 0 ? tl.stops[exitIdx] : null;
  let ci = st.cur;
  while (ci > 0 && tl.stops[ci].skipped) ci--; // „odjel z“ jen ze zastávky, kde opravdu stál
  const cur = ci >= 0 ? tl.stops[ci] : null;
  const next = st.next >= 0 ? tl.stops[st.next] : null;
  const base = { next, cur, at: st.at, exit, live: tl.live, approx: st.source === 'schedule', phone: st.source === 'phone', delay: tl.delay, stale: st.stale, phase: st.phase,
    left: exitIdx >= 0 && st.next >= 0 ? tl.stops.slice(st.next, exitIdx + 1).filter((s) => !s.skipped).length : null, exitNow: false, canceled: tl.canceled };
  if (st.phase === 'before' || st.phase === 'arriving' || st.phase === 'boarding') return { ...base, state: 'approach', board: tl.stops[st.mine], boarding: st.phase === 'boarding', guess: Boolean(st.guess) };
  if (st.phase === 'exit') return { ...base, state: 'exit-next', exitNow: true, next: exit, left: 0 };
  if (st.phase === 'next') return { ...base, state: 'exit-next' };
  if (st.phase === 'prepare') return { ...base, state: 'prepare' };
  if (st.source === 'schedule' || st.phase === 'canceled') return { ...base, state: 'approx' };
  return { ...base, state: 'riding' };
}

// ---------- drobnosti ----------

export const clock = (t, timeZone = 'Europe/Prague') => new Date(t).toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit', timeZone });

// ID sloupků uzlu po dávkách, které proxy přijme.
export function stopBatches(node, max = 30) {
  const ids = [...new Set(node.s.flatMap((s) => s.g))];
  const out = [];
  for (let i = 0; i < ids.length; i += max) out.push(ids.slice(i, i + max));
  return out;
}

// Pořadí oblíbených zastávek v režimu Oblíbené: podle vzdálenosti od polohy, nebo vlastní (pořadí v seznamu).
export function orderPlaces(places, nodes, { sort = 'dist', lat = null, lon = null } = {}) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out = places.map((p) => {
    const node = byId.get(p.id);
    if (!node) return null;
    const dist = lat == null ? null : nodeNearest(node, lat, lon).dist;
    return { node, name: p.name, dist };
  }).filter(Boolean);
  if (sort === 'dist' && lat != null) out.sort((a, b) => a.dist - b.dist);
  return out;
}

// Navazující připnuté spoje (cesta s přestupy): výstup jednoho a nástup dalšího ve stejné stanici (stejný uzel
// nebo název) a další odjíždí po příjezdu, do 3 h. legs = [{ pin, exitT }] seřazené podle odjezdu.
// Vrací Map(pin.id dalšího -> { at, min }) pro řádek „přestup v X · N min“.
export function transfers(legs, nodeOf = () => null) {
  const out = new Map();
  // spoj, kterým se jet nedá (noBoard), se přeskočí; kde se zrušil výstup (noExit), přestup není
  const sorted = legs.filter((l) => !l.noBoard).sort((a, b) => a.depT - b.depT);
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (a.noExit || !a.pin.exit || !Number.isFinite(a.exitT)) continue;
    const same = (nodeOf(a.pin.exit.id) && nodeOf(a.pin.exit.id) === nodeOf(b.pin.stopId)) || a.pin.exit.name === b.pin.label;
    const gap = b.depT - a.exitT;
    if (same && gap >= 0 && gap <= 3 * 3_600_000) out.set(b.pin.id, { from: a.pin.id, at: b.pin.label, min: Math.round(gap / 60_000) });
  }
  return out;
}

// ---------- opakované spoje (pravidla) ----------
// Pravidlo = linka + nástupní zastávka (uzel) + směr + čas odjezdu podle řádu (minuty od půlnoci v Praze) + dny v týdnu.
// ID spoje se mezi dny mění (PID: jiný řád o víkendu, SNCB: každý den jiné), proto se spoj na každý den hledá znovu
// v odjezdech: vlak podle čísla, ostatní podle linky, cíle a času ±RULE_TOL_MS. Připnutí vznikají jen na dny,
// na které jsou data (dnes, zítra), průběžně při otevření aplikace.
export const WEEKDAYS = [1, 2, 3, 4, 5];
export const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];

// minuty od půlnoci (Praha) a datum odjezdu
export function pragueClock(ms) {
  const ymd = ymdPrague(ms);
  return { ymd, min: Math.round((ms - pragueMs(ymd)) / 60_000) };
}

export function makeRule(pin, days, { stops = [pin.stopId], now = Date.now() } = {}) {
  const { min } = pragueClock(pin.scheduledMs);
  return {
    id: `r${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    stopId: pin.stopId, stops: [...new Set([pin.stopId, ...stops])], line: pin.line, type: pin.type, color: pin.color ?? null, textColor: pin.textColor ?? null, headsign: pin.headsign,
    name: pin.name ?? null, night: Boolean(pin.night), label: pin.label, min, days: [...days].sort(),
    track: Boolean(pin.track), exit: pin.exit ? { id: pin.exit.id, name: pin.exit.name } : null, log: {}, createdAt: now,
  };
}

// Index výstupu na ose: podle pořadí zastávky, u spoje z pravidla (jiný spoj, pořadí nemusí sedět) podle ID zastávky.
export function exitIndex(stops, exit, from = 0) {
  if (!exit) return -1;
  const bySeq = exit.seq != null ? stops.findIndex((s) => s.seq === exit.seq) : -1;
  if (bySeq >= 0) return bySeq;
  const i = stops.findIndex((s, k) => k > from && (s.id === exit.id || s.name === exit.name));
  return i;
}

// Barvy štítku linky z dat (hex BEZ křížku, jak je dává GTFS): pro odznak v aplikaci i pro obrázek ke sdílení (plátno
// neplatnou barvu tiše ignoruje, číslo linky pak splynulo s podkladem). Neplatná barva = null, platí barva druhu dopravy.
export function lineColors(color, text) {
  const hex = /^[0-9A-Fa-f]{6}$/;
  if (!hex.test(color ?? '')) return null;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(color.slice(i, i + 2), 16));
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  const own = hex.test(text ?? '') && text.toUpperCase() !== color.toUpperCase();
  return { bg: `#${color}`, fg: own ? `#${text}` : lum > 0.62 ? '#1B1C20' : '#fff', pale: lum > 0.9 }; // světlá barva: tmavý text
}
