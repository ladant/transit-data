// TEC a STIB píšou velkými písmeny celé názvy nebo obce: „NAMUR Gare“ -> „Namur Gare“, „DE BROUCKERE“ -> „De Brouckere“
export const titleCase = (s) => (s ? s.replace(/\p{Lu}{2,}/gu, (w) => w[0] + w.slice(1).toLowerCase()) : s);
