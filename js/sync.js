// Зв'язок застосунку з ботом: надсилаємо короткий підсумок (скільки карток і на який день
// заплановано), щоб бот знав, коли і про що нагадувати. Самі картки бот не отримує.
import { BOT_API_URL } from './config.js?v=11';
import { dayKey, cardSides } from './srs.js?v=11';

const tg = window.Telegram?.WebApp;
let timer = null;

export const botSyncAvailable = () => Boolean(BOT_API_URL && tg?.initData);

export function buildSummary(state, now = Date.now()) {
  const dueByDay = {};
  let newAvail = 0;
  for (const d of state.decks) {
    let fresh = 0;
    // Кожен напрямок картки (PL→UK і UK→PL) — окреме повторення.
    for (const { s } of d.cards.flatMap((c) => cardSides(c, d.dir))) {
      if (s.st === 0) { fresh++; continue; }
      const k = dayKey(Math.max(s.due, now)); // прострочені рахуємо на сьогодні
      dueByDay[k] = (dueByDay[k] || 0) + 1;
    }
    newAvail += Math.min(fresh, d.newPerDay ?? 10);
  }
  return { dueByDay, newAvail, streak: state.stats.streak || 0, last: state.stats.last || null };
}

export async function syncNow(state, remind) {
  clearTimeout(timer);
  if (!botSyncAvailable()) return null;
  const body = {
    initData: tg.initData,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    summary: buildSummary(state),
  };
  if (remind) body.remind = remind;
  try {
    // text/plain — «простий» запит без CORS preflight; keepalive — щоб дійшов навіть при закритті
    const res = await fetch(`${BOT_API_URL}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify(body),
      keepalive: true,
    });
    return res.ok ? await res.json() : null;
  } catch (e) {
    console.warn('bot sync failed', e);
    return null;
  }
}

// AI-генерація колоди за темою (через бота → Cloudflare Workers AI).
export async function generateCards({ topic, count, level }) {
  if (!botSyncAvailable()) return { ok: false, error: 'AI-генерація працює, коли застосунок відкрито в Telegram' };
  try {
    const res = await fetch(`${BOT_API_URL}/api/generate`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({ initData: tg.initData, topic, count, level }),
    });
    const data = await res.json().catch(() => null);
    return data || { ok: false, error: `Помилка сервера (${res.status})` };
  } catch {
    return { ok: false, error: 'Немає зв\'язку з ботом. Перевір інтернет' };
  }
}

export function scheduleSync(getState, delay = 20_000) {
  if (!botSyncAvailable()) return;
  clearTimeout(timer);
  timer = setTimeout(() => syncNow(getState()), delay);
}
