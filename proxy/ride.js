// Sledování jízdy: JEDEN výpočet pro mobil (karta, osa, mapa, místní upozornění) i server (Web Push).
// Ze stavu spoje (/v1/trip) a sledované jízdy určí, kde vůz teď je, kdy dojede do dalších zastávek a v jaké je jízda fázi.
// Rozbor feedů a pravidla: docs/SLEDOVANI.md.
//
// Zdroje polohy (od nejlepšího):
//   gps       dopravce hlásí polohu vozu (PID všechny druhy, TEC): příští zastávka + souřadnice. Feed mění „příští
//             zastávku“ až po odjezdu; vůz, který stojí v zastávce, ji má pořád jako příští. Do AT_STOP_M od ní = stojí v ní.
//             Hlášení chodí po 10–20 s (metro) až 2 min (trolejbus) a při čtení jsou 15–80 s stará, proto se poloha od
//             času hlášení dopočítá dopředu podle délek úseků v jízdním řádu.
//   line      STIB: polohy vozů linky bez čísla spoje; vůz vybere followVehicle, sem přijde jeho poloha.
//   times     živé časy po zastávkách bez polohy (SNCB, De Lijn): vůz je tam, kde podle nich má být.
//   schedule  jen jízdní řád (+ zpoždění z tabule, je-li).
//   phone     poloha telefonu, když v sledovaném voze opravdu jede (jen v aplikaci, server ji nemá). Má přednost před vším
//             kromě čerstvé GPS vozu (do VEHICLE_FRESH_MS): GPS vozu PID bývá při čtení 35–45 s stará, STIB hlásí jen
//             zastávky, De Lijn / SNCB / TEC jen časy, offline nic. Pravidla viz phoneObservation.
//
// Poloha p: index zastávky v ose; celé číslo = vůz v ní stojí, mezi = jede (3.4 = 40 % cesty ze 3 do 4), −1 = ještě nevyjel.
// Poloha se nevrací zpět o drobnosti (střídání hlášení a dopočtu nesmí blikat žlutou a modrou); větší oprava se přijme.
//
// Fáze (stejné pro kartu i upozornění na mobilu i ze serveru):
//   before    vůz k mé zastávce teprve jede     arriving  přijede do minuty     boarding  stojí v mé zastávce
//   riding    jede, výstup daleko (nebo není zvolený)
//   prepare   příští zastávka je ta před výstupní („připrav se“)
//   next      příští zastávka je výstupní (žlutá, vibrace)
//   exit      vůz do výstupní dojíždí (odhad do EXIT_SOON_S) nebo v ní stojí (červená, vibrace) – před otevřením dveří
//   done      vůz z výstupní odjel (bez výstupu: dojel do cíle)     canceled  spoj je zrušený
// stale = zpráva o poloze je starší než STALE_MS: nedopočítává se a výzvy se neposílají (nevíme, kde vůz je).

export const AT_STOP_M = 40;
export const STALE_MS = 3 * 60_000;
// „vystup teď“ tolik s před odhadovaným příjezdem do výstupní; hlášení PID jsou při čtení ~40 s stará, takže u tramvají
// a autobusů 40 s (denní test 4. 12.: 25 s chodilo u busu i po otevření dveří), vlak jede k zastávce dlouho, tam 25 s
export const EXIT_SOON_S = 25;
const EXIT_SOON_TRAIN_S = 25;
const ARRIVING_S = 60;
const BACK_TOLERANCE = 0.6; // o kolik zastávek smí nová zpráva polohu vrátit, než se to bere jako oprava
const EXTRA_MAX = 2; // nejvýš o kolik zastávek se od posledního hlášení dopočítává (dál vůz „stojí“, dokud hlášení neřekne jinak)
// PID: vůz ze zastávky neodjede před odjezdem podle řádu (předpis), dopočet ho tam tedy drží; v Belgii bus a tramvaj
// jezdí i napřed, tam jen výchozí zastávka. Pozná se podle ID zastávek PID (U…Z…). Tolerance pro minutové časy řádu, zatím 0 (nahrané jízdy byly pozdě, neověřeno).
const NO_EARLY_ID = /^U\d+Z\d+/;
const NO_EARLY_TOL_MS = 0;
const EXIT_HOLD_MS = 30_000; // „vystup teď“, když ho hlášení přeskočilo (vůz už je za výstupní), ještě tak dlouho
// Telefon ve výstupní zastávce: vystoupil, pokud tam je déle než tohle, nebo čerstvá poloha vozu je už za ní
// (test 6. 12., tramvaj 3: „vystup teď“ viselo, když tramvaj odjížděla k další zastávce – telefon zůstal v zastávce)
const EXIT_STAY_MS = 40_000;
// Vůz stojí mimo zastávku (křižovatka, kolona): dvě hlášení po sobě aspoň STILL_GAP_MS od sebe a do STILL_M od sebe.
// Dopočet ho pak drží na místě ještě STILL_HOLD_MS po hlášení a „vystup teď“ se vrátí na „příště“, je-li výstupní dál
// než STILL_EXIT_M (test 7. 12., tramvaj 3 před Palmovkou: stála 4,5 min, „vystup teď“ 3,5 min předem a po 3 min
// sledování skončilo, ještě než do Palmovky dojela)
const STILL_GAP_MS = 30_000;
const STILL_M = 20;
const STILL_HOLD_MS = 30_000;
const STILL_EXIT_M = 100;
// Dopočtený příjezd do výstupní platí, jen když to tam vůz od posledního měření mohl stihnout: EXIT_NEAR_M + EXIT_MPS za každou vteřinu stáří (36 km/h i se zatáčkami);
// nejpozději ale EXIT_OVERDUE_MS po očekávaném příjezdu, aby výzva nechyběla, když vůz i telefon mlčí.
// Jen silniční vozy a tramvaje: vlaky a metro mají rovnoměrnou jízdu a vlastní pravidla (přehrání 77 záznamů: EC 141 by výzvu ztratil).
// Autobus 413 31. 12.: poslední úsek 20 min, dopočet průměrnou rychlostí byl v cíli 1,8 km napřed a aplikace řekla „vystup“ a skončila.
const EXIT_NEAR_M = 300;
const EXIT_MPS = 10;
const EXIT_OVERDUE_MS = 60_000;
const EXIT_PHONE_M = 120; // „vystoupil“ se pozná z telefonu, jen když byl naměřený takhle blízko výstupní (nástupiště bývá od bodu zastávky i 60 m)
// Do výstupní dopočtené (ne hlášené) „vystup teď“ jen, když vůz předchozí zastávku opustil, nebo když v ní dopočet
// stojí už tak dlouho (test 7. 12., tramvaj 24: dopočet dojel do Divadla pod Palmovkou, tramvaj stála před
// Libeňským zámkem – „vystup teď“ o zastávku dřív)
const EXIT_DR_GRACE_MS = 45_000;

// poloha telefonu
const PHONE_ACC_M = 50; // horší měření (budova, metro) se nebere
const PHONE_FRESH_MS = 45_000; // stojící telefon nové měření nemusí poslat; starší se nebere
// Telefon, který už ve voze jede, ale měření dlouho neposlal (zhasnutý displej: prohlížeč polohu vypne, 11. 12. žádné
// měření 40–80 s před výstupní): jeho poslední měření se dopočítává do tohoto stáří, je-li novější než hlášení vozu
const PHONE_ONBOARD_MS = 150_000;
const VEHICLE_FRESH_MS = 30_000; // GPS vozu mladší než tohle má přednost před telefonem
const PHONE_SPEED = 3.5; // m/s (13 km/h): rychleji se pěšky nechodí – telefon jede ve voze
// Telefon jede ve voze, jen když tam vůz vůbec mohl být (27. 12., rj 272 a 274: vlaky u Bratislavy, sledující s telefonem na stole v Praze dostal
// „příští zastávka vystupuješ“; pás kolem spojnice Kolín–Praha je široký 14 km a zúžit ho nejde, koleje od ní vedou až 18 km):
//  - ne dřív než PHONE_AHEAD_MS před řádem;
//  - ne dál před hlášenou (třeba starou) polohou vozu, než kam od té doby mohl dojet, s rezervou PHONE_REACH_MS (zdroj polohu někdy drží na místě);
//  - telefon, který se nehýbe, jízdu spustí, jen když je u hlášené polohy vozu (vlak stojí na trati a aplikaci otevřu až v něm).
const PHONE_AHEAD_MS = 10 * 60_000;
// Konec sledování se počítá od DOJEZDU, ne od odjezdu, a jízda neskončí, dokud vůz posílá polohu (uživatel 27. 12.: vlak se může na hodiny
// zaseknout a pak jet dál). Jediné místo pro aplikaci (core.js trackState) i server (push.js); dřív měl každý svůj limit a oprava z 21. 12. byla jen v aplikaci.
// arrive = poslední známý příjezd do konce trasy i se zpožděním, seen = kdy se vůz naposledy hlásil
const OVER_MS = 3 * 3_600_000; // tak dlouho po dojezdu (nebo po poslední poloze vozu)
const OVER_MAX_MS = 24 * 3_600_000; // pojistka po dojezdu proti zdroji, který vůz hlásí donekonečna
const OVER_UNKNOWN_MS = 48 * 3_600_000; // dojezd se nikdy nepodařilo zjistit; jen aby záznam nezůstal navždy
export function rideOver({ scheduled, arrive = null, seen = null }, now) {
  if (!arrive) return now > scheduled + OVER_UNKNOWN_MS;
  if (now > arrive + OVER_MAX_MS) return true;
  return now > Math.max(arrive, seen ?? 0) + OVER_MS;
}
// Hodně zpožděný vůz, o kterém data na chvíli zmizí, jede dál se zpožděním, které měl, ne podle řádu (ten by ho hned prohlásil za dojetý)
const HOLD_LATE_MS = 10 * 60_000;
const HOLD_MS = 12 * 3_600_000;
// ŽSR posílá po stanicích i u vlaku, který hodiny stojí, samé nuly (nula = „nevím“). Nula proto zapamatované zpoždění nemaže, jen nová poloha nebo
// nenulový čas (27. 12., rj 274: telefon bez spojení zahodil starou polohu, vzal nuly a hlásil „vystup teď“ v Praze, vlak byl u Bratislavy).
const zeroUnknown = (stops) => stops.some((s) => String(s.id ?? '').startsWith('sk:zsr:'));
const PHONE_REACH_MS = 15 * 60_000;
const PHONE_BESIDE_M = 1500;
const PHONE_GAP_MS = 10 * 60_000; // tak staré měření ještě poslouží k poznání jízdy z rychlosti
const PHONE_MISSES = 2; // tolikrát po sobě mimo trasu = už ve voze není (vystoupil, jiná linka)
const PHONE_NOW_MS = 15_000; // tak čerstvé a přesné měření telefonu ve voze má přednost i před čerstvou GPS vozu
const PHONE_NOW_ACC_M = 30;
// Nástup podle telefonu nejdřív tolik před odjezdem z mé zastávky (v Belgii bus jezdí i napřed). Test 12. 12.: telefon
// ve voze předchozí linky (66 k nádraží) spustil „jedu“ na navazující 20b 16 min před jeho odjezdem.
const PHONE_EARLY_MS = 3 * 60_000;
// Vlak: nástupiště jsou daleko od bodu stanice (zadní vagon dlouhého vlaku, 12. 12. stál telefon 116 m od bodu Etterbeeku)
const AT_STOP_TRAIN_M = 250;
const stopRadius = (type) => (type === 'train' ? AT_STOP_TRAIN_M : AT_STOP_M);
// Vlak a telefon dál než tohle od výstupní: „vystup teď“ ještě ne. Trať mezi stanicemi není přímka a odhad z podílu úseku
// hlásil výstup 1,3 km před Hasseltem (12. 12.).
const EXIT_TRAIN_FAR_M = 800;
// Vlak sám hlásí, že stojí ve stanici: platí i proti telefonu, který je ještě tolik před ní (dlouhý vlak, zadní vagon)
const TRAIN_AT_STATION_M = 600;
// Vlak hlášený kousek za středem mé stanice v ní nejspíš ještě stojí (souprava je dlouhá, čeká na odjezd): odjel, až když se ohlásí dál
// nebo jede telefon. Zestárlé hlášení samo stav nemění (jinak by se s každým novým vracel). 29. 12. v Havlíčkově Brodě se karta kvůli tomu přepínala „jedu“ × „čekám“.
const TRAIN_LEFT_M = 250;
// Číslo zpoždění s telefonem ve voze: platí hlášení dopravce, telefon jen posouvá „příští“ a „vystup“. Vlastní odhad
// z polohy se ukáže (s „≈“) bez hlášení; u hlášeného spoje jen pro příští zastávku (ne u vlaku), když se od dopravce
// liší o APPROX_ON_MS (kolona mezi dvěma hlášeními). Dál na trase platí dopravce: na záznamech je poloha telefonu
// lepší jen zblízka (do 3 min 89 s proti 139 s v 9 z 10 případů, nad 10 min stejně) a SNCB dohánění zpoždění modeluje.
// Zpět k dopravci, až je rozdíl pod APPROX_OFF_MS (ať číslo nepřeskakuje). Test 12. 12., De Lijn 20b: dopravce +1,
// my jsme ukazovali vlastní až +8.
const APPROX_ON_MS = 3 * 60_000;
const APPROX_OFF_MS = 2 * 60_000;
// „≈“ proti hlášení dopravce až po tak dlouho trvajícím rozdílu a jen z čerstvé polohy: ze starého měření (zhasnutý
// displej) rozdíl narůstal sám a číslo bliklo na pár sekund (12. 12., 20b: „≈5“ na 5 s).
const APPROX_AFTER_MS = 60_000;

// Telefon ještě stojí v mé zastávce, i když odhad (vůz linky STIB, živé časy, řád) už odjel: nejede se, odhad se plete.
// Vlastní GPS vozu tohle nevyvrací (spoj ujel), odhad o MISSED_STOPS dál už taky ne.
const MISSED_STOPS = 2;

const dwellOf = (type) => (type === 'metro' || type === 'train' ? 30_000 : 20_000); // obvyklé stání v zastávce

export function metersBetween(a, b) {
  if (!Number.isFinite(a?.lat) || !Number.isFinite(b?.lat)) return null;
  return Math.hypot((a.lat - b.lat) * 111_200, (a.lon - b.lon) * 111_200 * Math.cos((a.lat * Math.PI) / 180));
}

// Kostra jízdy: plánované časy (ms), stání a jízdní doby úseků.
// name = jméno zastávky z hledání: vlaky z hledání nesou ID zastávek z jízdního řádu vlaků, kdežto osa spoje u vlaků z PID má ID z PID
// (jedna stanice, dvě ID); když ID nesedí, hledá se podle jména
function frame(trip, stopId, scheduled, name = null) {
  const stops = trip?.stops ?? [];
  let mine = stops.findIndex((s) => s.id === stopId);
  if (mine < 0 && name) mine = stops.findIndex((s) => s.name === name);
  if (mine < 0 || !scheduled) return null;
  const base = Date.parse(scheduled) - stops[mine].dep * 1000;
  const arr = stops.map((s) => base + (s.arr ?? s.dep) * 1000);
  const dep = stops.map((s) => base + s.dep * 1000);
  const dwell = stops.map((s, i) => (s.skipped ? 0 : Math.max(dwellOf(trip.type), dep[i] - arr[i]))); // ve zrušené zastávce nestojí
  // jízda z k do k+1 bez stání: řád počítá stání do času úseku (příjezd = odjezd), takže se odečte; aspoň 25 s
  const run = stops.map((s, i) => (i < stops.length - 1 ? Math.max(25_000, arr[i + 1] - dep[i] - (dwell[i + 1] - (dep[i + 1] - arr[i + 1])) / 2) : 0));
  return { stops, mine, base, arr, dep, dwell, run, noEarly: trip.type === 'train' || NO_EARLY_ID.test(stops[0]?.id ?? '') }; // vlak neodjede dřív nikde
}

// Poloha podle časů (příjezd / odjezd + zpoždění d(i) v ms): −1 = ještě nevyjel z výchozí
function timeProgress(f, now, d) {
  const n = f.stops.length;
  if (now < f.dep[0] + d(0)) return -1;
  for (let i = 1; i < n; i++) {
    const a = f.arr[i] + d(i, true);
    if (now < a) {
      const from = f.dep[i - 1] + d(i - 1);
      return now <= from ? i - 1 : i - 1 + Math.min(0.97, (now - from) / Math.max(1, a - from));
    }
    if (now <= f.dep[i] + d(i)) return i;
  }
  return n - 1;
}

// Poloha z GPS na trase kolem zastávky n, kterou hlásí feed. Co to číslo znamená, se liší podle druhu: tramvaj a bus
// hlásí zastávku, KAM jedou (stojící vůz ji má pořád), metro po odjezdu ještě tu, ZE KTERÉ odjelo (měřeno 4. 12.:
// „příští Palmovka“ a vzdálenost od Palmovky roste). Proto rozhoduje poloha: úsek (n−1 → n) nebo (n → n+1), na
// kterém bod leží nejlépe (součet vzdáleností ke koncům nejblíž délce úseku); do AT_STOP_M od zastávky = stojí v ní.
export function onRoute(stops, n, gps) {
  const near = [n - 2, n - 1, n, n + 1, n + 2].filter((i) => i >= 0 && i < stops.length && metersBetween(gps, stops[i]) !== null)
    .sort((a, b) => Math.abs(a - n) - Math.abs(b - n));
  for (const i of near) if (metersBetween(gps, stops[i]) <= AT_STOP_M) return i;
  let best = null;
  for (const [a, b] of [[n - 2, n - 1], [n - 1, n], [n, n + 1], [n + 1, n + 2]]) {
    if (a < 0 || b >= stops.length) continue;
    const da = metersBetween(gps, stops[a]);
    const db = metersBetween(gps, stops[b]);
    const len = metersBetween(stops[a], stops[b]);
    if (da === null || db === null || !len) continue;
    const excess = da + db - len;
    // stejně dobré úseky: bližší k hlášené zastávce
    const score = excess + 15 * Math.min(Math.abs(a - n), Math.abs(b - n));
    if (!best || score < best.score) best = { score, p: a + Math.min(0.97, Math.max(0.03, da / (da + db))) };
  }
  return best ? best.p : Math.max(0, n - 0.5);
}

// Poloha z hlášení vozu: s GPS podle polohy na trase (autobusy PID a TEC nechávají „stojí v zastávce“, i když už jedou
// dál, měřeno 4. 12.), bez GPS podle stavu a čísla zastávky. Hlášení bez zastávky (metro STIB): jen podle polohy na trase.
// null = neví se.
export function gpsProgress(stops, v) {
  const idx = (seq) => (seq == null ? -1 : stops.findIndex((s) => s.seq === seq));
  const n = v.state === 'at_stop' && idx(v.lastSeq) >= 0 ? idx(v.lastSeq) : idx(v.nextSeq);
  const gps = Number.isFinite(v.lat) && Number.isFinite(v.lon);
  if (n < 0) return gps ? phoneOnRoute(stops, { lat: v.lat, lon: v.lon })?.p ?? null : null;
  if (gps) return onRoute(stops, n, { lat: v.lat, lon: v.lon });
  return v.state === 'at_stop' ? n : Math.max(0, n - 0.5);
}

// Poslední pozorování polohy: { p, t (čas pozorování), source, gps }
function observe(trip, f, now) {
  const { stops } = f;
  const v = trip.vehicle;
  const idx = (seq) => (seq == null ? -1 : stops.findIndex((s) => s.seq === seq));
  if (v?.tracking && !v.approx) {
    const t = Number.isFinite(Date.parse(v.at)) ? Math.min(now, Date.parse(v.at)) : now;
    const gps = Number.isFinite(v.lat) && Number.isFinite(v.lon) ? { lat: v.lat, lon: v.lon } : null;
    const p = gpsProgress(stops, v);
    if (p !== null) return { p, t, source: 'gps', gps, matched: Boolean(v.matched) };
  }
  // bez polohy: podle živých časů po zastávkách (chybějící zpoždění = poslední známé před ní), jinak podle řádu
  let last = null;
  const delays = stops.map((s) => (Number.isFinite(s.delay) ? (last = s.delay) : last));
  const first = delays.find((x) => x !== null) ?? null;
  const fallback = Number.isFinite(trip.boardDelay) ? trip.boardDelay : Number.isFinite(v?.delay) ? v.delay : 0;
  // arr = příjezd: vlak může přijet o 25 min později a odjet jen o 3 (zpoždění dožene stáním)
  const d = (i, arr = false) => ((arr ? stops[i].arrDelay : null) ?? delays[i] ?? first ?? fallback) * 1000;
  return { p: timeProgress(f, now, d), t: now, source: first !== null ? 'times' : 'schedule', gps: null, d };
}

// Náš odhad příjezdu do zastávky i pro číslo zpoždění („≈“): čas měření + jízda podle řádu, ve kterém jsou zastávky se
// stejnou minutou rozložené rovnoměrně. Řád po minutách jinak dělá ze zaokrouhlení zpoždění (na 564 měřeních ze
// záznamů chyba v 9 z 10 případů do 87 s místo 119 s, autobusy a tramvaje).
function ownArrival(f, obs, i, now) {
  const at = (k) => {
    let a = k;
    let b = k;
    while (a > 0 && f.arr[a - 1] === f.arr[k]) a--;
    while (b < f.arr.length - 1 && f.arr[b + 1] === f.arr[k]) b++;
    return f.arr[k] + ((k - a) / (b - a + 1)) * 60_000;
  };
  const k = Math.min(Math.floor(obs.p + 1e-9), f.stops.length - 2);
  const plan = at(k) + (obs.p - k) * (at(k + 1) - at(k));
  return Math.max(now, obs.t + Math.max(0, at(i) - plan));
}

// Zpoždění příjezdu (ms), jak ho hlásí dopravce: po zastávkách (chybějící = poslední známé před ní), jinak jedno
// číslo za celý vůz. Vrací funkci i -> ms, nebo null, když dopravce nic neposílá.
function reportedDelays(trip, f, now) {
  let last = null;
  const list = f.stops.map((s) => {
    const own = s.arrDelay ?? s.delay;
    if (Number.isFinite(s.delay ?? s.arrDelay)) last = s.delay ?? s.arrDelay;
    return Number.isFinite(own) ? own : last;
  });
  const v = trip.vehicle;
  const seen = Date.parse(v?.at);
  const whole = Number.isFinite(v?.delay) && !(Number.isFinite(seen) && now - seen > STALE_MS) ? v.delay
    : Number.isFinite(trip.boardDelay) ? trip.boardDelay : null;
  return (i) => { const d = list[i] ?? whole; return d === null ? null : d * 1000; };
}

// Dopočet od pozorování: kde je vůz v čase `to` a kdy dojede do dalších zastávek (jízda podle délek úseků v řádu).
// O stojícím voze nevíme, kdy přijel: odjede za půl obvyklého stání.
// Plánovaný čas v poloze p (odjezd ze zastávky, mezi zastávkami lineárně)
const schedAt = (f, p) => { const k = Math.floor(p + 1e-9); const fr = p - k; return k >= f.stops.length - 1 ? f.arr[f.stops.length - 1] : f.dep[k] + fr * (f.arr[k + 1] - f.dep[k]); };

// Tempo: kolikrát déle než podle řádu vozu trvala cesta mezi posledními hlášeními (test 4. 12.: tramvaj se zpožděním jela
// o polovinu pomaleji a dopočet podle řádu ji poslal o zastávku dál, než byla). Klouzavě, v mezích 0,7–2.
function pace(f, memo, obs) {
  if (memo.histSrc !== obs.source) { memo.hist = []; memo.histSrc = obs.source; } // telefon a hlášení vozu se nemíchají
  const h = memo.hist ?? (memo.hist = []);
  if (!h.length || obs.t > h.at(-1).t) h.push({ t: obs.t, p: obs.p });
  while (h.length > 6) h.shift();
  const a = h.find((x) => obs.t - x.t <= 180_000) ?? h[0];
  const b = h.at(-1);
  const plan = schedAt(f, b.p) - schedAt(f, a.p);
  if (b.t - a.t < 40_000 || plan < 30_000 || b.p - a.p < 0.3) return memo.pace ?? 1;
  const k = Math.min(2, Math.max(0.7, (b.t - a.t) / plan));
  memo.pace = memo.pace ? memo.pace * 0.5 + k * 0.5 : k;
  return memo.pace;
}

// Tempo (slow) platí jen do příštího příjezdu: popisuje, jak vůz jede teď (kolona, semafory). Dál se jede podle řádu –
// test 4. 12.: tramvaj v koloně před Karlínským nám. (tempo 2) a výstup na Bulovce dopočtený na 17:18, dojela v 17:06.
// slowMs = na kolik jízdy podle řádu tempo platí. Vlak má mezi stanicemi i hodinu a tempo z pár minut před stanicí se na ni přenést nedá (27. 12.: dva
// sledující téhož rj 274 viděli +62 a +77, podle toho, kdy začali); 5 min drží rozdíl pod 2 min, kratší úseky se nemění.
const PACE_TRAIN_MS = 5 * 60_000;
function advance(f, obs, to, pace = 1, slowMs = Infinity) {
  const n = f.stops.length;
  const eta = new Array(n).fill(null);
  if (obs.p < 0) return { pos: -1, eta };
  let slow = pace;
  let k = Math.floor(obs.p + 1e-9);
  let frac = obs.p - k;
  let standing = frac < 1e-6;
  let t = obs.t;
  // stojí-li vůz v zastávce a víme, odkdy (obs.since), odjede po obvyklém stání od příjezdu, ne od posledního měření –
  // jinak by odpočet k výstupu po dobu stání stál a po rozjezdu skočil o celé stání (test 4. 12., Vosmíkových: 54 → 34 s)
  let leave = !standing ? null : obs.since != null ? Math.max(t + 5_000, obs.since + f.dwell[k] * slow) : t + f.dwell[k] * slow;
  // z výchozí zastávky neodjede před odjezdem podle řádu (test 6. 12., TEC 390 Verviers: bus stál na začátku 20 min
  // a dopočet ho po půl minutě poslal dál – aplikace i push hlásily „odjel“)
  if (standing && k === 0) leave = Math.max(leave, f.dep[0]);
  if (standing && f.noEarly && k > 0 && !f.stops[k].skipped) leave = Math.max(leave, f.dep[k] - NO_EARLY_TOL_MS);
  let pos = null;
  for (let guard = 0; guard < 3 * n + 4; guard++) {
    if (standing) {
      if (pos === null && (to < leave || k >= n - 1)) pos = k;
      if (k >= n - 1) break;
      // dál se nedopočítává: stojí v ní, dokud hlášení neřekne jinak; další příjezdy se počítají, jako by odjel teprve teď
      if (pos === null && k - Math.floor(obs.p + 1e-9) >= EXTRA_MAX) { pos = k; leave = Math.max(leave, to); }
      t = leave;
      standing = false;
      frac = 0;
    } else {
      const left = (1 - frac) * f.run[k];
      const arrive = t + left + (slow - 1) * Math.min(left, slowMs);
      if (pos === null && to < arrive) pos = Math.min(k + 0.97, k + frac + ((to - t) / Math.max(1, arrive - t)) * (1 - frac));
      k += 1;
      eta[k] = arrive;
      t = arrive;
      standing = true;
      slow = 1;
      leave = t + f.dwell[k] * slow;
      if (f.noEarly) leave = Math.max(leave, f.dep[k] - NO_EARLY_TOL_MS);
    }
  }
  // Vzdálené zastávky podle rozestupů v jízdním řádu, ne součtem úseků a stání: po minutách zaokrouhlený řád s desítkami
  // zastávek se sčítáním natáhl (12. 12., De Lijn 20b: dopravce hlásil +1, aplikace +8 a „přestup ohrožený“)
  const first = eta.findIndex((x) => x !== null);
  const anchor = first < 0 ? -1 : first + 1;
  if (anchor > 0 && anchor < n && eta[anchor] !== null) {
    for (let i = anchor + 1; i < n; i++) if (eta[i] !== null) eta[i] = eta[anchor] + Math.max(0, f.arr[i] - f.arr[anchor]);
  }
  return { pos: pos ?? n - 1, eta };
}

// Místní rovinné souřadnice (m) kolem bodu: na vzdálenosti do pár km stačí
const flat = (o, p) => ({ x: (p.lon - o.lon) * 111_200 * Math.cos((o.lat * Math.PI) / 180), y: (p.lat - o.lat) * 111_200 });

// Kde na trase spoje (zastávky from…to a spojnice mezi nimi) telefon je: { p, off } (off = vzdálenost od trasy v m),
// do AT_STOP_M od zastávky = v ní (celé číslo). Trasa je tu spojnice zastávek (oblouky tratí od ní odbočují), proto
// tolerance roste s délkou úseku. null = mimo trasu.
export function phoneOnRoute(stops, fix, from = 0, to = stops.length - 1, radius = AT_STOP_M) {
  const acc = Math.max(10, fix.acc ?? 30);
  let best = null;
  for (let i = Math.max(0, from); i <= Math.min(to, stops.length - 1); i++) {
    const d = metersBetween(fix, stops[i]);
    if (d !== null && d <= radius + Math.min(acc, 30) && (!best || d < best.off)) best = { p: i, off: d, stop: true };
  }
  if (best) return { p: best.p, off: best.off };
  for (let i = Math.max(0, from); i < Math.min(to, stops.length - 1); i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (!Number.isFinite(a?.lat) || !Number.isFinite(b?.lat)) continue;
    const B = flat(a, b);
    const P = flat(a, fix);
    const len2 = B.x * B.x + B.y * B.y;
    if (!len2) continue;
    const u = Math.min(1, Math.max(0, (P.x * B.x + P.y * B.y) / len2));
    const off = Math.hypot(P.x - u * B.x, P.y - u * B.y);
    const limit = Math.max(120, 0.25 * Math.sqrt(len2)) + acc;
    if (off <= limit && (!best || off < best.off)) best = { p: i + Math.min(0.97, Math.max(0.03, u)), off };
  }
  return best;
}

// Pozorování z polohy telefonu, nebo null. Telefon se bere jen, když v tom voze opravdu jede:
//  - měření je čerstvé (PHONE_FRESH_MS) a přesné (PHONE_ACC_M), leží na trase spoje;
//  - nástup: telefon je za mou zastávkou a pohybuje se po trase rychleji než chůze, nebo (jen vlak) je u hlášené polohy vozu – čekání
//    v zastávce, chůze podél trati ani telefon ležící doma u trati nástup nespustí;
//  - vůz tam vůbec mohl dojet (PHONE_AHEAD_MS, PHONE_REACH_MS);
//  - čerstvá skutečná poloha vozu (GPS, STIB) ho nesmí vyvracet: vůz ještě k mé zastávce nedojel = telefon jede
//    předchozím spojem téže linky; i za jízdy víc než 2 zastávky od vozu = jiný vůz;
//  - PHONE_MISSES měření po sobě mimo trasu, nebo zpět o víc než zastávku = vystoupil.
// memo.ph = { on, hist: [{ t, lat, lon, p }], miss, last }
function phoneObservation(f, memo, phone, now, veh, radius, rail) {
  const m = memo.ph ?? (memo.ph = { on: false, hist: [], miss: 0, last: 0 });
  if (!phone || !Number.isFinite(phone.lat) || !Number.isFinite(phone.lon)) return null;
  const at = Number.isFinite(phone.at) ? phone.at : now;
  if (now - at > (m.on ? PHONE_ONBOARD_MS : PHONE_FRESH_MS) || (phone.acc ?? 0) > PHONE_ACC_M) return null;
  // staré měření: jen když je novější než poslední hlášení vozu (jinak je lepší hlášení)
  const oldFix = now - at > PHONE_FRESH_MS;
  if (oldFix && veh?.source === 'gps' && veh.t >= at) return null;
  const isNew = at > m.last;
  const prevP = m.hist.at(-1)?.p ?? null;
  const from = m.on && prevP !== null ? Math.floor(prevP) - 1 : f.mine;
  const to = m.on && prevP !== null ? Math.floor(prevP) + 4 : f.stops.length - 1;
  const r = phoneOnRoute(f.stops, phone, from, to, radius);
  if (isNew) {
    m.last = at;
    if (!r || (m.on && prevP !== null && r.p < prevP - 1)) {
      if (++m.miss >= PHONE_MISSES) { m.on = false; m.hist = []; }
      return null;
    }
    m.miss = 0;
    m.hist.push({ t: at, lat: phone.lat, lon: phone.lon, p: r.p });
    while (m.hist.length > 5) m.hist.shift();
  }
  if (!r) return null;
  // vůz podle čerstvé skutečné polohy
  // (spoj k vozu dopočtený – STIB: může být jiný vůz linky, telefon ve voze nevyvrací – 9. 12., 92)
  const sure = veh?.source === 'gps' && !veh.matched;
  const vehP = sure && now - veh.t <= VEHICLE_FRESH_MS ? veh.p : null;
  // Vůz necouvá: telefon víc než zastávku ZA kdykoli hlášenou polohou vozu v tom voze není, ať je hlášení jakkoli staré
  // (test 8. 12., tramvaj 3: po výstupu telefon spal, v práci kousek od trati ho aplikace vzala zase jako „ve voze“
  // a střídala „vůz teprve přijede k výstupní“ s „vystup teď“, tramvaj už byla o 8 zastávek dál)
  const vehAny = sure ? veh.p : null;
  if (vehAny !== null && r.p < vehAny - 1) { m.on = false; m.hist = []; return null; }
  if (at < schedAt(f, r.p) - PHONE_AHEAD_MS) { m.on = false; m.hist = []; return null; }
  if (!m.on) {
    // i proti měření před uspáním telefonu: průměr přes 13 km/h za pár minut se pěšky ujít nedá
    const fast = m.hist.some((a) => at - a.t >= 5_000 && at - a.t <= PHONE_GAP_MS && r.p > a.p && metersBetween(a, phone) / ((at - a.t) / 1000) >= PHONE_SPEED);
    // před plánovaným odjezdem z výchozí se z telefonu nic nepočítá (ani zpoždění, ani náskok)
    // jen vlak: u tramvaje a busu je 1,5 km několik zastávek a kdo čeká o zastávku dál, dostal „jedu“ dřív, než vůz přijel (28. 12., tramvaj 7)
    const beside = rail && sure && veh.gps && now - veh.t <= STALE_MS && metersBetween(veh.gps, phone) <= PHONE_BESIDE_M;
    const p0 = veh && !veh.matched && veh.source !== 'schedule' ? Math.max(0, veh.p) : null;
    const reachable = p0 === null || schedAt(f, r.p) - schedAt(f, p0) <= (sure ? 1.5 * Math.max(0, at - veh.t) : 0) + PHONE_REACH_MS;
    if (at >= Math.max(f.dep[f.mine] - PHONE_EARLY_MS, f.dep[0]) && r.p > f.mine && (fast || (beside && r.p >= f.mine + 0.03)) && reachable && !(vehP !== null && vehP < f.mine - 0.5)) m.on = true;
  }
  if (m.on && vehP !== null && Math.abs(vehP - r.p) > 2) { m.on = false; m.hist = []; }
  if (!m.on) return null;
  return { p: r.p, t: at, source: 'phone', gps: { lat: phone.lat, lon: phone.lon }, old: oldFix };
}

// Kde se opravdu vystupuje, když je na trase něco zrušené (want = zvolený výstup, −1 = žádný):
//   end    poslední zastávka, kam spoj jede (dál je trasa zrušená)
//   exit   zvolený výstup; je-li zrušený, poslední obsluhovaná zastávka před ním, jinak první za ním; −1 = není kde
//   lost   spoj dál než do mé zastávky nejede (jako by byl zrušený)
// Vůz, který už je za náhradní zastávkou, ji mít nemůže: bere se první za zvolenou, a když spoj končí, zůstává zvolená.
function exitOf(f, want, p) {
  const n = f.stops.length;
  const on = (i) => !f.stops[i].skipped;
  let end = n - 1;
  while (end > 0 && !on(end)) end--;
  const lost = end <= f.mine && f.mine < n - 1;
  if (lost) return { end: n - 1, exit: -1, lost };
  if (want < 0 || on(want)) return { end, exit: want, lost };
  let before = want - 1;
  while (before > f.mine && !on(before)) before--;
  let after = want + 1;
  while (after < n && !on(after)) after++;
  if (before > f.mine && !(p > before)) return { end, exit: before, lost };
  return { end, exit: after < n ? after : before > f.mine ? want : -1, lost };
}

/**
 * Stav sledované jízdy. Zrušené zastávky (skipped) se přeskakují: nejsou „příští“ ani výstupní (exitWant = zvolený výstup,
 * exit = kde se opravdu vystupuje). Zrušení spoje (canceled) platí i během jízdy; polohu z vozu nebo telefonu počítá dál.
 *   trip   odpověď /v1/trip ({ stops: [{ id, name, seq, arr, dep, delay?, lat, lon, skipped? }], vehicle, type, canceled, boardDelay? })
 *   ride   { stopId, scheduled, exit: { id, seq } | null }
 *   memo   objekt, který si volající drží mezi voláními (poloha se nevrací zpět, výstup přeskočený hlášením)
 *   phone  poloha telefonu { lat, lon, acc (m), at (ms) } nebo null – jen v aplikaci při sledované jízdě
 */
export function rideState(trip, ride, now = Date.now(), memo = {}, { phone = null } = {}) {
  const f = frame(trip, ride.stopId, ride.scheduled, ride.name);
  if (!f) return null;
  const n = f.stops.length;
  const exitWant = ride.exit ? f.stops.findIndex((s, i) => i > f.mine && (s.seq === ride.exit.seq || s.id === ride.exit.id || (ride.exit.name && s.name === ride.exit.name))) : -1;
  const veh = observe(trip, f, now);
  const zeros = zeroUnknown(f.stops);
  if (zeros && veh.source === 'times' && memo.late && now - memo.late.t <= HOLD_MS && veh.d(Math.min(n - 1, Math.max(0, Math.ceil(veh.p))), true) === 0) veh.source = 'schedule';
  if (veh.source !== 'schedule') {
    const late = veh.p < 0 || veh.matched ? 0 : veh.source === 'gps' ? veh.t - schedAt(f, veh.p) : veh.d(Math.min(n - 1, Math.ceil(veh.p)), true);
    if (late >= HOLD_LATE_MS) memo.late = { t: veh.t, ms: Math.round(late) }; else delete memo.late;
  } else if (memo.late && now - memo.late.t <= HOLD_MS) {
    const { ms } = memo.late;
    veh.d = () => ms;
    veh.p = timeProgress(f, now, veh.d);
  }
  // náhradní výstup za zrušený se vybere jednou (dokud se zrušené zastávky nezmění), ne s každým pohybem vozu
  const cutKey = `${exitWant}|${f.stops.map((s, i) => (s.skipped ? i : '')).filter((x) => x !== '').join(',')}`;
  if (memo.cutKey !== cutKey) { memo.cutKey = cutKey; memo.cutP = memo.p ?? (veh.d ? -1 : veh.p); }
  const { end, exit: exitIdx, lost } = exitOf(f, exitWant, memo.cutP);
  const nextOn = (i) => { for (let k = i + 1; k < n; k++) if (!f.stops[k].skipped) return k; return -1; };
  const prevOn = (i) => { for (let k = i - 1; k >= 0; k--) if (!f.stops[k].skipped) return k; return -1; };
  // jiná výstupní = výstupní stav od začátku (poloha vozu v memo zůstává)
  const exitKey = ride.exit ? `${ride.exit.id}|${ride.exit.seq}${exitIdx === exitWant ? '' : `|${exitIdx}`}` : '';
  if (memo.exitKey !== undefined && memo.exitKey !== exitKey) {
    for (const k of ['phase', 'exitLate', 'exitAt', 'drAt', 'phoneExitAt', 'gotOff']) delete memo[k];
  }
  memo.exitKey = exitKey;
  // konec jen odhadnutý z času a vůz se pak ohlásí ještě daleko před výstupní: jízda pokračuje
  if (memo.gotOff === 'guess' && veh.source === 'gps' && !veh.matched && veh.t > memo.doneT && veh.p < exitIdx - 1) {
    for (const k of ['phase', 'exitLate', 'exitAt', 'drAt', 'phoneExitAt', 'gotOff', 'doneT', 'p']) delete memo[k];
  }
  const radius = stopRadius(trip.type);
  const ph = phoneObservation(f, memo, phone, now, veh, radius, trip.type === 'train');
  if (veh.source === 'gps' && veh.gps) {
    if (!memo.vr || veh.t > memo.vr.t) {
      const prev = memo.vr;
      const still = Boolean(prev && veh.t - prev.t >= STILL_GAP_MS && metersBetween(prev.gps, veh.gps) < STILL_M && !Number.isInteger(veh.p));
      memo.vr = { t: veh.t, gps: veh.gps, still };
    }
    if (memo.vr.still && memo.vr.t === veh.t) veh.still = true;
  }
  // Telefon, který ve voze jede a má čerstvé přesné měření, je poloha TEĎ; hlášení vozu je 15–40 s staré a dopočítává se
  // (test 4. 12.: dopočet nechal tramvaj v koloně dojet do Karlínského nám. a odjet, telefon byl ještě 70 m před ní).
  // Jinak má přednost čerstvá GPS vozu, pak telefon.
  const vehFresh = veh.source === 'gps' && !veh.matched && now - veh.t <= VEHICLE_FRESH_MS;
  const phoneNow = ph && now - ph.t <= PHONE_NOW_MS && (phone.acc ?? PHONE_ACC_M) <= PHONE_NOW_ACC_M;
  const trainThere = trip.type === 'train' && ph && vehFresh && veh.state !== 'on_track' && Number.isInteger(veh.p)
    && (metersBetween(phone, f.stops[veh.p]) ?? Infinity) <= TRAIN_AT_STATION_M;
  // Vlak bez GPS (SNCB): dopravce hlásí, ve které stanici právě stojí (stops[].here, z iRailu). Platí proti odhadu
  // z časů i proti telefonu do TRAIN_AT_STATION_M (v podzemí telefon polohu nemá); dál od stanice vyhrává telefon –
  // údaj může být minutu starý. V mé zastávce před nástupem nic nemění (z „čekám“ by udělal „ve voze“).
  const hereAt = trip.type === 'train' && veh.d ? f.stops.findIndex((s) => s.here && !s.skipped) : -1;
  const here = hereAt >= 0 && !(hereAt === f.mine && veh.p <= f.mine)
    && (!ph || (metersBetween(phone, f.stops[hereAt]) ?? Infinity) <= TRAIN_AT_STATION_M) ? hereAt : -1;
  const obs = here >= 0 ? { ...veh, p: here } : ph && !trainThere && (phoneNow || !vehFresh) ? ph : veh;
  const age = now - obs.t;
  const stale = obs.source === 'gps' && age > STALE_MS;
  // bez polohy (živé časy, řád) je poloha i příjezd přímo z časů; s polohou dopočet od hlášení
  const since = Number.isInteger(obs.p) && memo.arrived?.i === obs.p ? memo.arrived.t : null;
  // stojící vůz se dopočítává až od STILL_HOLD_MS po hlášení (do té doby stojí, kde byl hlášen)
  const obsA = obs.still ? { ...obs, t: Math.min(Math.max(obs.t, now), obs.t + STILL_HOLD_MS) } : obs;
  let { pos, eta } = stale || obs.d ? { pos: obs.p, eta: new Array(n).fill(null) } : advance(f, since != null ? { ...obsA, since } : obsA, now, obs.source === 'gps' || obs.source === 'phone' ? pace(f, memo, obs) : 1, trip.type === 'train' ? PACE_TRAIN_MS : Infinity);
  // Z výstupní zastávky vůz „odjede“ jen podle skutečné zprávy, ne podle dopočtu: dopočet předbíhá (kolona, semafor)
  // a sledování by skončilo dřív, než vůz do výstupní dojede (test 4. 12. bez telefonu: konec 5 s před příjezdem).
  // Bez zprávy skončí fáze „vystup teď“ po 3 min.
  if (exitIdx >= 0 && pos > exitIdx && obs.p <= exitIdx) pos = exitIdx;
  const measured = obs.source === 'gps' || obs.source === 'phone';
  const exitDue = exitIdx > 0 ? eta[exitIdx] ?? f.arr[exitIdx] + (Number.isFinite(trip.vehicle?.delay) ? trip.vehicle.delay * 1000 : 0) : 0;
  const exitFar = exitIdx > 0 && trip.type !== 'train' && !String(trip.type).startsWith('metro') && now < exitDue + EXIT_OVERDUE_MS && measured && !obs.matched && obs.gps && obs.p < exitIdx
    && (metersBetween(obs.gps, f.stops[exitIdx]) ?? 0) > EXIT_NEAR_M + EXIT_MPS * Math.max(0, age / 1000);
  if (exitFar && pos >= exitIdx) pos = exitIdx - 0.03;
  // Zpět se smí jen podle nové skutečné zprávy o voze (ne podle odhadu z časů) a jen o víc než BACK_TOLERANCE;
  // první skutečná zpráva po odhadu z časů platí vždy.
  const real = obs.source === 'gps' || obs.source === 'phone';
  // Telefon ve voze opraví i malý předběh dopočtu z hlášení vozu (vůz „odjel“, telefon ještě stojí v zastávce).
  if (memo.p != null && pos < memo.p) {
    const firstReal = real && !memo.real;
    const fresher = real && obs.t > (memo.obsT ?? 0);
    const phoneFix = obs.source === 'phone' && fresher && (memo.src !== 'phone' || Number.isInteger(pos));
    // nové hlášení, že vůz stojí: platí, kde stojí, i když je to kousek za dopočtem
    const stillFix = obs.still && fresher;
    // odjezd z mé stanice byl jen odhad z času a novější zpoždění říká, že vlak ještě neodjel: zpátky na „čekám“
    const notLeft = trip.type === 'train' && Boolean(obs.d) && !memo.ph?.on && (memo.src === 'times' || memo.src === 'schedule') && memo.p > f.mine && memo.p < f.mine + 1 && pos >= f.mine;
    if (!(here >= 0 || firstReal || phoneFix || stillFix || notLeft || (fresher && memo.p - pos > BACK_TOLERANCE))) pos = memo.p;
  }
  const phoneAt = Number.isFinite(phone?.at) ? phone.at : now;
  const waiting = !memo.ph?.on && !memo.gotOff && (obs.source !== 'gps' || obs.matched) && pos > f.mine && pos < f.mine + MISSED_STOPS
    && phone && now - phoneAt <= PHONE_FRESH_MS && (phone.acc ?? 0) <= PHONE_ACC_M
    && (metersBetween(phone, f.stops[f.mine]) ?? Infinity) <= radius + Math.min(phone.acc ?? 30, 30);
  if (waiting) pos = f.mine;
  const standsHere = trip.type === 'train' && obs.source === 'gps' && !obs.matched && !memo.ph?.on && !memo.gotOff && (!stale || memo.phase === 'boarding') && pos > f.mine && pos < f.mine + 1
    && obs.p < f.mine + 1 && metersBetween(obs.gps, f.stops[f.mine]) <= TRAIN_LEFT_M;
  if (standsHere) pos = f.mine;
  if (!stale) {
    memo.p = pos;
    memo.src = obs.source;
    if (real) { memo.real = true; memo.obsT = Math.max(obs.t, memo.obsT ?? 0); }
  }
  const at = pos >= 0 && Number.isInteger(pos);
  const cur = pos < 0 ? -1 : Math.floor(pos);
  const next = nextOn(cur);

  // časy příjezdu: dopočtené; bez polohy živé časy; dál řád posunutý o zpoždění posledního dopočteného příjezdu
  let shift = Number.isFinite(trip.vehicle?.delay) ? trip.vehicle.delay * 1000 : obs.d ? obs.d(Math.max(0, next)) : 0;
  for (let i = n - 1; i >= 0; i--) if (eta[i] !== null) { shift = eta[i] - f.arr[i]; break; }
  // zastávka, ve které vůz stojí: příjezd = kdy v ní poprvé stál (ne řád posunutý o zpoždění dalších zastávek –
  // test 4. 12.: „Příští: Urxova 17:16“, tramvaj v ní stála v 16:56)
  if (at && cur >= 0 && memo.arrived?.i !== cur) memo.arrived = { i: cur, t: now };
  // Moje zastávka má dva časy: příjezd vozu (arrive) a odjezd (eta). Vlak v ní stojí i 10 min; dřív se jako odjezd ukázal příjezd
  // a vyšel odjezd před řádem (29. 12., R9 Praha hl. n.: „08:54 (09:02−8)“ v aplikaci i v upozornění).
  const train = trip.type === 'train';
  let arrive = null;
  const stops = f.stops.map((s, i) => {
    const sched = i <= f.mine ? f.dep[i] : f.arr[i];
    let e = null;
    if (at && i === cur) e = memo.arrived.t;
    else if (i > cur || (i === cur && !at) || cur < 0) {
      if (eta[i] !== null) e = eta[i];
      else if (obs.d) e = (i <= f.mine ? f.dep[i] : f.arr[i]) + obs.d(i, i > f.mine);
      else e = (i <= f.mine ? f.dep[i] : f.arr[i]) + shift;
    }
    if (i === f.mine && e !== null) {
      arrive = obs.d && !at ? f.arr[i] + obs.d(i, true) : e;
      if (f.noEarly) e = Math.max(e, f.dep[i]);
      if (train && Number.isFinite(s.delay)) e = Math.max(e, f.dep[i] + s.delay * 1000);
      else if (train && obs.d && at) e = Math.max(e, f.dep[i] + obs.d(i)); // zpoždění hlášené jen u celého vlaku
      if (train && at && i === cur) e = Math.max(e, now); // ještě stojí: dřív než teď neodjede
    }
    return { id: s.id, name: s.name, seq: s.seq, platform: s.platform ?? null, platformLive: Boolean(s.platformLive), ...(s.platformOk ? { platformOk: true } : {}), sched, eta: e, passed: i < cur || (i === cur && !at), skipped: Boolean(s.skipped) };
  });
  // o fázích rozhoduje vlastní odhad (own); eta, kterou stops nese ven, může být nakonec hlášení dopravce
  const etaS = (i) => (i === f.mine && arrive !== null ? (arrive - now) / 1000 : (stops[i]?.own ?? stops[i]?.eta) != null ? ((stops[i].own ?? stops[i].eta) - now) / 1000 : null);
  const nx = next >= 0 ? stops[next] : null;
  let delay = nx?.eta != null ? Math.round((nx.eta - nx.sched) / 1000) : Math.round(shift / 1000);

  // „Vystup teď“ předem (podle odhadu příjezdu) jen, když vůz předchozí zastávku opravdu opustil: telefon ve voze, nebo
  // hlášení vozu už za ní. Dopočet odjezdu z předchozí zastávky neplatí – stání kolísá (PID 15–120 s) a „vystup teď“
  // pak přicházelo, když tramvaj v předchozí ještě stála (přehrání 6. 12., tramvaje 3 a 24, výstup v každé zastávce:
  // dřív 2 z 18 v předchozí zastávce, teď 0). Bez toho přijde až s odhadovaným příjezdem do výstupní; „příště
  // vystupuješ“ chodí s hlášením v předchozí zastávce.
  const leftPrev = here >= 0 ? here > prevOn(exitIdx) : !real || obs.source === 'phone' || obs.p > prevOn(exitIdx);
  const exitSoon = leftPrev ? (trip.type === 'train' ? EXIT_SOON_TRAIN_S : EXIT_SOON_S) : -Infinity;
  const atExit = at && cur === exitIdx;
  if (!atExit) memo.drAt = null;
  else memo.drAt ??= now;
  const atExitSure = atExit && (leftPrev || obs.p >= exitIdx - 0.05 || now - memo.drAt >= EXIT_DR_GRACE_MS);
  let phase;
  if (memo.gotOff) phase = 'done';
  else if (trip.canceled && (!real || pos <= f.mine)) phase = 'canceled';
  else if (pos < f.mine) phase = next === f.mine && etaS(f.mine) !== null && etaS(f.mine) <= ARRIVING_S ? 'arriving' : 'before';
  else if (at && cur === f.mine) phase = 'boarding';
  else if (exitIdx < 0) phase = (at && cur >= end) || cur > end ? 'done' : 'riding';
  else if (pos > exitIdx) {
    // výstupní je za vozem: „vystup teď“ ještě chvíli, pokud ho hlášení přeskočilo; jinak konec
    // (ne, když je vůz už víc než zastávku za ní – aplikace otevřená až dlouho po výstupu, test 8. 12.)
    if (memo.phase !== 'exit' && memo.phase !== 'done' && !memo.exitLate && pos < exitIdx + 1.5) memo.exitLate = now;
    phase = memo.exitLate && now - memo.exitLate < EXIT_HOLD_MS ? 'exit' : 'done';
  } else if (atExitSure || (!exitFar && next === exitIdx && etaS(exitIdx) !== null && etaS(exitIdx) <= exitSoon
    && !(trip.type === 'train' && obs.source === 'phone' && !obs.old && metersBetween(obs.gps, f.stops[exitIdx]) > EXIT_TRAIN_FAR_M))) phase = 'exit';
  else if (next === exitIdx || atExit) phase = 'next';
  else if (next === prevOn(exitIdx)) phase = 'prepare';
  else phase = 'riding';
  // jednou ukázané „vystup teď“ se nevrací na žlutou, když odhad příjezdu poskočí (nové hlášení metra po 15 s) –
  // jen když nové hlášení řekne, že vůz stojí ještě daleko před výstupní (křižovatka, kolona)
  const stillBefore = obs.still && exitIdx >= 0 && obs.p < exitIdx && metersBetween(obs.gps, f.stops[exitIdx]) > STILL_EXIT_M;
  if (phase === 'exit' && stillBefore && !atExitSure && pos <= exitIdx) { phase = 'next'; memo.exitAt = null; }
  if (phase === 'next' && memo.phase === 'exit' && !stillBefore) phase = 'exit';
  // vystoupil: telefon stojí ve výstupní (vůz odjel bez něj nebo tam stojí dlouho)
  // (ze starého měření jen když bylo samo ve výstupní: dopočtená poloha ve výstupní neznamená, že telefon opravdu stojí)
  // (31. 12., autobus 413: telefon 291 m a 1,8 km před výstupní, dopočet už v ní, a sledování skončilo)
  if (phase === 'exit' && obs.source === 'phone' && at && cur === exitIdx && (obs.p === exitIdx || (metersBetween(obs.gps, f.stops[exitIdx]) ?? Infinity) <= Math.max(radius, EXIT_PHONE_M))) {
    if (memo.phoneExitAt == null) memo.phoneExitAt = obs.t;
    if (now - memo.phoneExitAt > EXIT_STAY_MS || (vehFresh && veh.p > exitIdx + 0.2)) { phase = 'done'; memo.gotOff = true; }
  }
  // bez dalšího hlášení (výpadek, konec dat) se po výstupu sledování ukončí podle času
  if (phase === 'exit' && !memo.exitAt) memo.exitAt = now;
  // (ne, když novější hlášení ukazuje vůz ještě před výstupní – stojí v koloně)
  const stillComing = real && obs.t > memo.exitAt && obs.p < exitIdx - 0.05;
  if (phase === 'exit' && now - memo.exitAt > 3 * 60_000 && !stillComing) phase = 'done';
  if (!(phase === 'exit' && memo.exitLate)) memo.phase = phase;
  // konec po výstupu platí natrvalo: pozdější měření (telefon u trati, staré hlášení) ho už nevrátí
  // (jen když ho viděl vůz nebo telefon ve výstupní; konec podle času je odhad)
  if (phase === 'done' && exitIdx >= 0 && !memo.gotOff) {
    memo.gotOff = obs.source === 'phone' || (real && obs.p >= exitIdx - 0.05) ? true : 'guess';
    memo.doneT = now;
  }

  // číslo zpoždění ven: viz APPROX_ON_MS
  if (obs.source === 'phone' && next >= 0) {
    const told = reportedDelays(trip, f, now);
    const reported = zeros && memo.late ? (i) => told(i) || null : told; // nula ŽSR u hodně zpožděného vlaku = nehlásí nic
    const own = ownArrival(f, obs, next, now);
    const theirs = reported(next);
    if (theirs === null) { memo.approx = true; memo.gapAt = null; } // bez hlášení není s čím se přít
    else {
      if (memo.noReport) memo.approx = false;
      const gap = Math.abs(own - f.arr[next] - theirs);
      if (memo.approx) memo.approx = gap >= APPROX_OFF_MS;
      else if (gap < APPROX_ON_MS || obs.old) memo.gapAt = null;
      else {
        memo.gapAt ??= now;
        if (now - memo.gapAt >= APPROX_AFTER_MS) { memo.approx = true; memo.gapAt = null; }
      }
    }
    memo.noReport = theirs === null;
    let prev = null; // { eta, approx } předchozí zastávky: časy po sobě nesmí couvat
    for (let i = next; i < n; i++) {
      const s = stops[i];
      if (s.eta === null || i <= f.mine) continue;
      s.own = s.eta;
      const mineWins = i === next && memo.approx && trip.type !== 'train';
      const c = reported(i);
      if (c !== null) s.carrier = f.arr[i] + c; // číslo dopravce i tam, kde ukazujeme své: z něj se posuzuje přestup
      const r = mineWins ? null : c;
      if (r === null) { s.approx = true; s.eta = own + (f.arr[i] - f.arr[next]); }
      else s.eta = f.arr[i] + r;
      if (prev && s.eta < prev.eta) { s.eta = prev.eta; if (prev.approx) s.approx = true; }
      // náš odhad příští zastávky netáhne časy dál po trase: tam platí dopravce, i když zpoždění klesá (SNCB dohání)
      if (!mineWins) prev = { eta: s.eta, approx: s.approx };
    }
    if (stops[next].eta !== null) delay = Math.round((stops[next].eta - f.arr[next]) / 1000);
  }

  // Vlak s hlášenou polohou: čísla jsou od dopravce stejně jako s telefonem ve voze, takže server i oba telefony ukazují totéž. Odhad z polohy
  // (trať není spojnice stanic) se 29. 12. u R9 lišil o 1–4 min a skákal; dál rozhoduje jen o fázích (own). ŽSR nuly a staré předpovědi: beze změny.
  if (train && obs.source === 'gps' && !zeros && next >= 0) {
    const told = reportedDelays(trip, f, now);
    if (told(next) !== null && !(told(next) === 0 && memo.late)) { // „včas“ v příští stanici u vlaku 10+ min pozadu není hlášení
      let prev = -Infinity;
      for (let i = Math.max(next, f.mine + 1); i < n; i++) {
        const s = stops[i];
        if (s.eta === null) continue;
        s.own = s.eta;
        s.carrier = f.arr[i] + told(i);
        s.eta = prev = Math.max(s.carrier, prev);
      }
      if (next > f.mine && stops[next].eta !== null) delay = Math.round((stops[next].eta - f.arr[next]) / 1000);
    }
  }
  // Náskok vlaku platí nejvýš do příští stanice (tam počká na čas odjezdu), zpoždění se nese dál
  if (train) for (let i = Math.max(next, f.mine) + 1; i < n; i++) if (stops[i].eta !== null) stops[i].eta = Math.max(stops[i].eta, f.arr[i]);
  // Vlak v mé stanici jen podle času (nikdo ho tam nehlásí): karta nesmí tvrdit, že tam stojí
  const guess = train && phase === 'boarding' && !f.stops[f.mine].here && !(real && obs.p >= f.mine - 0.05);

  // poloha pro mapu: čerstvá GPS, jinak mezi zastávkami podle dopočtu (approx = odhad)
  let vehicle = null;
  if (pos >= 0 && phase !== 'done' && phase !== 'canceled') {
    if (obs.gps && age < 20_000 && Math.abs(pos - obs.p) < 0.05) vehicle = { ...obs.gps, approx: false };
    else {
      const a = f.stops[cur];
      const b = f.stops[Math.min(cur + 1, n - 1)];
      const fr = at ? 0 : pos - cur;
      if (Number.isFinite(a?.lat) && Number.isFinite(b?.lat)) vehicle = { lat: a.lat + (b.lat - a.lat) * fr, lon: a.lon + (b.lon - a.lon) * fr, approx: obs.source !== 'gps' };
    }
  }
  return { phase, ...(guess ? { guess } : {}), arrive, pos, at, cur, next, mine: f.mine, exit: exitIdx, exitWant, lost, canceled: Boolean(trip.canceled), stops, source: obs.source, onboard: Boolean(memo.ph?.on), live: obs.source !== 'schedule', age, stale, delay, vehicle, etaS };
}
