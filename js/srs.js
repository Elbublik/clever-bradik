// Інтервальне повторення (варіант SM-2, як в Anki).
// Стани картки (st): 0 — нова, 1 — вивчаю, 2 — повторення, 3 — перевивчаю (після помилки).

export const MIN = 60_000;
export const DAY = 86_400_000;

const LEARN_STEPS = [1 * MIN, 10 * MIN];
const RELEARN_STEPS = [10 * MIN];
const MAX_IVL = 3650; // днів

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

export function newCard(f, b, e = '') {
  return { id: uid(), f, b, e, st: 0, due: 0, iv: 0, ef: 2.5, step: 0, lps: 0, reps: 0 };
}

/* ---------- напрямки карток ----------
 * Кожна картка може мати дві «сторони» зі своїм окремим прогресом:
 *   'f' — польська → українська (прогрес лежить у самій картці, як і раніше);
 *   'r' — українська → польська (прогрес у card.r; поки не вчили — порожній).
 * Напрямок колоди (deck.dir): 'pl' — лише 'f', 'uk' — лише 'r', 'both' — обидві. */

export const DIR_LABELS = {
  both: 'В обидва боки',
  pl: 'Польська → українська',
  uk: 'Українська → польська',
};

const freshSchedule = () => ({ st: 0, due: 0, iv: 0, ef: 2.5, step: 0, lps: 0, reps: 0 });

export function cardSides(card, dir = 'both') {
  const sides = [];
  if (dir !== 'uk') sides.push({ card, side: 'f', s: card });
  if (dir !== 'pl') sides.push({ card, side: 'r', s: card.r || freshSchedule() });
  return sides;
}

// Стан картки загалом: вивчена — коли вивчені всі її сторони, нова — коли жодну ще не вчили.
export function cardStatus(card, dir = 'both') {
  const sides = cardSides(card, dir);
  if (sides.every((x) => x.s.st === 0)) return 'new';
  if (sides.every((x) => x.s.st === 2)) return 'learned';
  return 'learning';
}

export function dayKey(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Початок дня через `days` днів від now (з урахуванням переходу на літній час).
function startOfDayPlus(now, days) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + days);
  return d.getTime();
}

function graduate(c, days, now) {
  const iv = Math.min(MAX_IVL, Math.max(1, Math.round(days)));
  c.st = 2;
  c.step = 0;
  c.iv = iv;
  c.due = startOfDayPlus(now, iv);
}

const clampEf = (ef) => Math.round(Math.max(1.3, ef) * 100) / 100;

// grade: 1 — Знову, 2 — Важко, 3 — Добре, 4 — Легко. Повертає нову копію картки.
export function schedule(card, grade, now = Date.now()) {
  const c = { ...card, reps: (card.reps || 0) + 1 };

  if (c.st === 0 || c.st === 1) {
    if (c.st === 0) { c.st = 1; c.step = 0; }
    const steps = LEARN_STEPS;
    if (grade === 1) { c.step = 0; c.due = now + steps[0]; }
    else if (grade === 2) {
      c.due = now + (c.step === 0 && steps.length > 1 ? (steps[0] + steps[1]) / 2 : steps[c.step]);
    } else if (grade === 3) {
      c.step += 1;
      if (c.step >= steps.length) graduate(c, 1, now);
      else c.due = now + steps[c.step];
    } else graduate(c, 4, now);
    return c;
  }

  if (c.st === 3) {
    const steps = RELEARN_STEPS;
    if (grade === 1) { c.step = 0; c.due = now + steps[0]; }
    else if (grade === 2) { c.due = now + steps[c.step]; }
    else if (grade === 3) {
      c.step += 1;
      if (c.step >= steps.length) graduate(c, Math.max(1, c.iv * 0.5), now);
      else c.due = now + steps[c.step];
    } else graduate(c, Math.max(2, c.iv * 0.7), now);
    return c;
  }

  // st === 2: повторення
  if (grade === 1) {
    c.lps = (c.lps || 0) + 1;
    c.ef = clampEf(c.ef - 0.2);
    c.st = 3;
    c.step = 0;
    c.due = now + RELEARN_STEPS[0];
    return c;
  }
  // Інтервали завжди ростуть і завжди Важко ≤ Добре < Легко.
  const good = Math.max(c.iv + 1, Math.round(c.iv * c.ef));
  let iv;
  if (grade === 2) { iv = Math.min(good, Math.max(c.iv + 1, Math.round(c.iv * 1.2))); c.ef = clampEf(c.ef - 0.15); }
  else if (grade === 3) { iv = good; }
  else { iv = Math.max(good + 1, Math.round(c.iv * c.ef * 1.3)); c.ef = clampEf(c.ef + 0.15); }
  graduate(c, iv, now);
  return c;
}

export function fmtInterval(ms) {
  const m = Math.round(ms / MIN);
  if (m < 60) return `${Math.max(1, m)} хв`;
  const h = Math.round(ms / 3_600_000);
  if (h < 24) return `${h} год`;
  const d = Math.round(ms / DAY);
  if (d < 30) return `${d} д`;
  if (d < 365) return `${+(d / 30).toFixed(1)} міс`;
  return `${+(d / 365).toFixed(1)} р`;
}

// Підписи на кнопках оцінки: через скільки картка з'явиться знову.
export function previewLabels(card, now = Date.now()) {
  return [1, 2, 3, 4].map((g) => {
    const s = schedule(card, g, now);
    return s.st === 2 ? fmtInterval(s.iv * DAY) : fmtInterval(s.due - now);
  });
}
