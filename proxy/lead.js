// Kdy upozornit před odjezdem (minuty): info = tiché upozornění se stavem, soon = „brzy jede“ se zvukem.
// Sdílí server (vynucuje meze, klientovi se nevěří) i aplikace (nastavení). Info 0 = vypnuto.
// Pravidlo: info je aspoň o 5 minut dřív než soon.
export const LEAD_DEFAULT = { info: 20, soon: 5 };
export const LEAD_GAP = 5;

export function normalizeLead(l) {
  const num = (v, d) => (Number.isFinite(v) ? Math.round(v) : d);
  const soon = Math.min(30, Math.max(1, num(l?.soon, LEAD_DEFAULT.soon)));
  let info = num(l?.info, LEAD_DEFAULT.info);
  info = info > 0 ? Math.min(180, Math.max(soon + LEAD_GAP, info)) : 0;
  return { info, soon };
}

// Uživatel změnil jednu hodnotu: druhá se podle potřeby posune. Vrací { lead, moved: 'info' | 'soon' | null }.
export function adjustLead(lead, key, value) {
  const cur = normalizeLead(lead);
  const v = Math.round(Number(value));
  if (!Number.isFinite(v)) return { lead: cur, moved: null };
  if (key === 'soon') {
    const soon = Math.min(30, Math.max(1, v));
    if (cur.info > 0 && cur.info < soon + LEAD_GAP) return { lead: { info: soon + LEAD_GAP, soon }, moved: 'info' };
    return { lead: { info: cur.info, soon }, moved: null };
  }
  const info = v <= 0 ? 0 : Math.min(180, Math.max(LEAD_GAP + 1, v));
  if (info > 0 && info < cur.soon + LEAD_GAP) return { lead: { info, soon: Math.max(1, info - LEAD_GAP) }, moved: 'soon' };
  return { lead: { info, soon: cur.soon }, moved: null };
}
