// Opakované spoje (pravidla): dny a hledání spoje v odjezdech. Sdílí aplikace (web/src/core.js) i server (proxy/push.js),
// aby server mohl připomenout opakovanou jízdu i bez otevření aplikace.

// Datum a čas v Praze: „2026-12-02“ pro ms a ms pro datum + minuty od půlnoci (i přes změnu času).
export const ymdPrague = (ms) => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' });
export function pragueMs(ymd, minutes = 0) {
  const [y, m, d] = ymd.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d) + minutes * 60_000;
  const local = new Date(guess).toLocaleString('sv-SE', { timeZone: 'Europe/Prague' }).replace(' ', 'T');
  return guess - (Date.parse(`${local}Z`) - guess);
}

export const RULE_TOL_MS = 3 * 60_000;
export const RULE_WINDOW_MS = 30 * 60_000; // jak daleko od času pravidla hledat posunutý spoj (nabídka „nejbližší je …“)

// den v týdnu data YYYY-MM-DD: 1 = pondělí … 7 = neděle
export const weekdayOf = (ymd) => new Date(`${ymd}T12:00:00Z`).getUTCDay() || 7;

// Dny, pro které se má pravidlo teď vyhodnotit: dnes a dalších (ahead - 1) dní, ve vybrané dny,
// bez dnů už vyřízených (log: 'pinned' = připnutí vzniklo, 'skip' = uživatel ten den vynechal)
// a bez dnů, kdy čas pravidla už minul.
export function ruleDays(rule, { now = Date.now(), ahead = 2 } = {}) {
  const today = ymdPrague(now);
  const out = [];
  for (let k = 0; k < ahead; k++) {
    const ymd = ymdPrague(pragueMs(today) + k * 86_400_000 + 12 * 3_600_000);
    if (!rule.days.includes(weekdayOf(ymd)) || rule.log?.[ymd]) continue;
    const at = pragueMs(ymd, rule.min);
    if (at < now - 60_000) continue;
    out.push({ ymd, at });
  }
  return out;
}

// Najde spoj pravidla v odjezdech daného dne (at = čas pravidla v ms).
//   found  { dep }       stejný vlak (číslo) nebo linka + cíl do ±3 min (nejbližší)
//   shift  { alts }      linka + cíl jede, ale jindy (do ±30 min) – nejbližší 2, uživatel rozhodne
//   none                 v tu dobu nejede vůbec (víkend, svátek, výluka): den se přeskočí
export function matchRule(rule, departures, at) {
  const mine = departures.filter((d) => rule.stops.includes(d.stop) && d.line === rule.line && !d.canceled);
  const dist = (d) => Math.abs(Date.parse(d.scheduled) - at);
  const near = (list, tol) => list.filter((d) => dist(d) <= tol).sort((a, b) => dist(a) - dist(b));
  if (rule.name) {
    const byName = near(mine.filter((d) => d.name === rule.name), RULE_WINDOW_MS);
    if (byName.length) return { state: 'found', dep: byName[0] };
  }
  const sameHead = mine.filter((d) => d.headsign === rule.headsign);
  const hit = near(sameHead, RULE_TOL_MS);
  if (hit.length) return { state: 'found', dep: hit[0] };
  const alts = near(sameHead, RULE_WINDOW_MS).slice(0, 2);
  return alts.length ? { state: 'shift', alts } : { state: 'none' };
}
