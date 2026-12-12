// Збереження: localStorage завжди + Telegram CloudStorage (синхронізація між пристроями),
// коли застосунок відкрито всередині Telegram.
//
// CloudStorage: до 1024 ключів, значення до 4096 символів, тому стан ріжемо на шматки.
// Щоб обірваний запис (закрили застосунок посеред збереження) не зіпсував дані, тримаємо
// ДВА набори шматків — «a0, a1, …» і «b0, b1, …». Нову версію пишемо в неактивний набір,
// а потім одним записом перемикаємо вказівник «n» (напр. "b:12"). Поки вказівник не
// перемкнувся, у хмарі лишається попередня ціла версія.
// Стара схема (вказівник "12" і шматки s0…) читається як набір «s».

const tg = window.Telegram?.WebApp;
// У Telegram локальна копія окрема для кожного акаунта: на одному телефоні може бути кілька
// акаунтів, і вони ділять одне сховище браузера. Головна копія все одно в CloudStorage.
const tgUserId = tg?.initData ? tg.initDataUnsafe?.user?.id : null;
const LOCAL_KEY = tgUserId ? `cleverBradik.state.${tgUserId}` : 'cleverBradik.state';
// 1300 символів ≤ 4096 байт навіть якщо Telegram рахує байти UTF-8 (кирилиця — 2 байти).
// Раніше було 3800, і шматки з українськими словами могли не влазити в ліміт.
const CHUNK = 1300;
const BATCH = 20;
const CLOUD_TIMEOUT = 6000; // хмара Telegram зазвичай відповідає за частки секунди
const ATTEMPTS = 2;

// Що лежить у хмарі: активний набір (на нього вказує «n») і запасний.
// chunks = null — вміст невідомий, при записі переписуємо все.
let active = { slot: 'a', chunks: [] };
let spare = { slot: 'b', chunks: null };
let legacyCount = 0; // скільки старих шматків s0… прибрати після першого вдалого запису

let pending = null;
let timer = null;
let flushing = false;
let offline = false; // користувач вирішив продовжити без хмари в цій сесії

// Хмара не віддала дані. Продовжувати мовчки не можна: на новому пристрої це створило б
// порожню колоду, яка потім перезаписала б справжні дані в хмарі.
export class CloudLoadError extends Error {
  constructor(local, reason) {
    super(`CloudStorage load failed: ${reason}`);
    this.local = local;
    this.reason = reason;
  }
}

export function cloudEnabled() {
  return !offline && Boolean(tg && tg.initData && tg.CloudStorage && tg.isVersionAtLeast?.('6.9'));
}

// Працювати лише з локальною копією до наступного запуску.
export function goOffline() {
  offline = true;
  pending = null;
  clearTimeout(timer);
}

const otherSlot = (slot) => (slot === 'a' ? 'b' : 'a');

function parsePointer(value) {
  const m = /^(?:([ab]):)?(\d+)$/.exec(String(value || '').trim());
  if (!m) return { slot: 'a', n: 0 };
  return { slot: m[1] || 's', n: Number(m[2]) };
}

function cs(method, ...args) {
  return new Promise((resolve, reject) => {
    tg.CloudStorage[method](...args, (err, res) => {
      if (err) reject(Object.assign(new Error(String(err)), { code: `tg:${err}` }));
      else resolve(res);
    });
  });
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'timeout' })), ms)),
  ]);
}

function readLocal() {
  try { return JSON.parse(localStorage.getItem(LOCAL_KEY)); } catch { return null; }
}

// Повертає збережений стан із хмари (або cloud: null, якщо там порожньо).
async function readCloud() {
  const { slot, n } = parsePointer(await cs('getItem', 'n'));
  if (!n) return { cloud: null, slot, chunks: [] };
  const keys = Array.from({ length: n }, (_, i) => slot + i);
  const chunks = [];
  for (let i = 0; i < keys.length; i += BATCH) {
    const part = keys.slice(i, i + BATCH);
    const vals = await cs('getItems', part);
    for (const k of part) chunks.push(vals?.[k] ?? '');
  }
  try {
    const cloud = JSON.parse(chunks.join(''));
    if (!cloud || !Array.isArray(cloud.decks)) throw new Error('no decks');
    return { cloud, slot, chunks };
  } catch {
    throw Object.assign(new Error('corrupt'), { code: 'corrupt', slot, n });
  }
}

function rememberCloud(slot, chunks) {
  if (slot === 's') {
    // Стара схема: наступний запис піде в набір «a», а старі шматки потім приберемо.
    legacyCount = chunks.length;
    active = { slot: 's', chunks };
    spare = { slot: 'a', chunks: null };
  } else {
    active = { slot, chunks };
    spare = { slot: otherSlot(slot), chunks: null };
  }
}

export async function loadState() {
  const local = readLocal();
  if (!cloudEnabled()) return local;

  let result = null;
  let lastErr = null;
  for (let attempt = 0; attempt < ATTEMPTS && !result; attempt++) {
    try {
      result = await withTimeout(readCloud(), CLOUD_TIMEOUT);
    } catch (e) {
      lastErr = e;
      console.warn(`CloudStorage load failed (attempt ${attempt + 1})`, e);
      if (e.code === 'corrupt') break; // повтор не допоможе
    }
  }

  if (!result) {
    if (lastErr?.code === 'corrupt') {
      // Пошкоджену копію при наступному записі буде повністю замінено.
      rememberCloud(lastErr.slot, new Array(lastErr.n).fill(null));
      if (local && Array.isArray(local.decks)) {
        saveState(local); // на телефоні є своя копія — відновлюємо хмару з неї
        return local;
      }
    }
    throw new CloudLoadError(local, lastErr?.code || 'error');
  }

  const { cloud, slot, chunks } = result;
  rememberCloud(slot, chunks);
  if (!cloud) return local;
  if (local && (local.savedAt || 0) > (cloud.savedAt || 0)) {
    saveState(local); // локальна копія новіша: дописуємо її в хмару
    return local;
  }
  return cloud;
}

export function saveState(state) {
  state.savedAt = Date.now();
  const json = JSON.stringify(state);
  try { localStorage.setItem(LOCAL_KEY, json); } catch (e) { console.warn(e); }
  if (!cloudEnabled()) return;
  pending = json;
  clearTimeout(timer);
  timer = setTimeout(flushNow, 1200);
}

export async function flushNow() {
  clearTimeout(timer);
  // Лише один запис за раз: паралельні записи могли б перемішати шматки різних версій.
  if (flushing || !pending || !cloudEnabled()) return;
  flushing = true;
  const json = pending;
  pending = null;
  const chunks = [];
  for (let i = 0; i < json.length; i += CHUNK) chunks.push(json.slice(i, i + CHUNK));
  const target = spare;
  try {
    // 1. Пишемо нову версію в запасний набір (лише шматки, що відрізняються).
    for (let i = 0; i < chunks.length; i++) {
      if (target.chunks?.[i] !== chunks[i]) await cs('setItem', target.slot + i, chunks[i]);
    }
    // 2. Одним записом перемикаємо вказівник — тепер нова версія активна.
    await cs('setItem', 'n', `${target.slot}:${chunks.length}`);
    const previous = active;
    active = { slot: target.slot, chunks };
    spare = previous.slot === 's' ? { slot: otherSlot(target.slot), chunks: null } : previous;
    // 3. Прибираємо шматки старої схеми (s0…), якщо вони ще є.
    if (legacyCount) {
      const old = Array.from({ length: legacyCount }, (_, i) => 's' + i);
      legacyCount = 0;
      cs('removeItems', old).catch((e) => console.warn('remove legacy failed', e));
    }
  } catch (e) {
    console.warn('CloudStorage save failed', e);
    pending = pending || json; // спробуємо ще раз пізніше
    spare = { slot: target.slot, chunks: null }; // запасний набір міг записатися частково
  } finally {
    flushing = false;
  }
  if (pending) timer = setTimeout(flushNow, 1500);
}
