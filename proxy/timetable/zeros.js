// Zdroj ŽSR (feed se `zeroUnknown` v config/regions.json) posílá u dalších stanic, pro které ještě nemá předpověď, místo „nevím“ nulu:
// rj 274 27. 12. 2026 měl u Bratislavy +4 h 27 min a u Kútů, Brna i Prahy 0, takže aplikace psala „včas“. Nula se proto za zpožděnou
// stanicí nebere, když tam vlak ještě být nemohl; platí poslední známé zpoždění. Nula v projeté stanici (vlak zpoždění dohnal) zůstává.
const MIN_LATE_S = 120; // minutu dvě vlak dožene stáním, tam se nuly nedoplňují

// rows: zastávky v pořadí { arr, dep (řád), da, dd (hlášené zpoždění příjezdu a odjezdu nebo null) }, vše v sekundách; now ve stejné ose.
// Vrací pole: null = hlášení platí, číslo = zpoždění, které se má vzít místo nuly.
export function unknownZeros(rows, now) {
  let carry = 0, reached = true, before = -Infinity;
  return rows.map(({ arr, dep, da, dd }) => {
    const d = dd ?? da;
    if (d == null) return null;
    const zero = d === 0 && !da;
    const fill = zero && carry >= MIN_LATE_S && (!reached || dep > now || arr < before) ? carry : null;
    const late = fill ?? d;
    carry = Math.max(0, late);
    reached &&= dep + late <= now;
    before = Math.max(before, dep + late);
    return fill;
  });
}
