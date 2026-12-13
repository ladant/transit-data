// TEC a STIB píšou velkými písmeny celé názvy nebo obce: „NAMUR Gare“ -> „Namur Gare“, „DE BROUCKERE“ -> „De Brouckere“.
// Zkratky se nechají velké: „AUDERGHEM ULB Jardin Massart“ -> „Auderghem ULB Jardin Massart“ (ne „Ulb“), a to i když je
// dopravce (De Lijn) napsal jen s prvním velkým: „Elsene Vub Gebouw“ -> „Elsene VUB Gebouw“.
const ACRONYMS = new Set(['ULB', 'VUB', 'UZ', 'KU', 'KUL', 'UCL', 'ULG', 'UMONS', 'CHU', 'CHR', 'CHC', 'CHWAPI', 'HEC', 'HELB', 'ISTI', 'SNCB', 'NMBS', 'TEC', 'STIB', 'MIVB', 'RTBF', 'VRT', 'CPAS', 'OCMW', 'ADEPS', 'OTAN', 'NAVO', 'NATO', 'RER', 'TGV', 'ICC', 'SPF', 'IRM', 'KMI', 'ZOO', 'GR', 'II', 'III', 'IV', 'VI', 'VII', 'VIII', 'IX', 'XI', 'XII', 'XIV', 'XV']);
// stačí je poznat i z napsaných „Ulb“ / „Vub“ (ne všechny: „Gr“ nebo „Iv“ by mohla být slova)
const MIXED = /(?<![\p{L}\p{N}])(Ulb|Vub|Ucl|Kul|Chu|Uz|Sncb|Nmbs|Chwapi)(?![\p{L}\p{N}])/gu;
export const titleCase = (s) => (s
  ? s.replace(/\p{Lu}{2,}/gu, (w) => (ACRONYMS.has(w) ? w : w[0] + w.slice(1).toLowerCase())).replace(MIXED, (w) => w.toUpperCase())
  : s);

// JDF (CIS JŘ) píše názvy bez mezery za čárkou: „Javornice,hájovna“ -> „Javornice, hájovna“ (jen čárka před písmenem: „1,2“ zůstane)
export const czechName = (s) => (s ? s.replace(/,(?=\p{L})/gu, ', ') : s);
