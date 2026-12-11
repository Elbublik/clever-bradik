// Збереження: localStorage завжди + Telegram CloudStorage (синхронізація між пристроями),
// коли застосунок відкрито всередині Telegram.
// CloudStorage: до 1024 ключів, значення до 4096 символів, тому стан ріжемо на шматки s0, s1, ...

const tg = window.Telegram?.WebApp;
// У Telegram локальна копія окрема для кожного акаунта: на одному телефоні може бути кілька
// акаунтів, і вони ділять одне сховище браузера. Головна копія все одно в CloudStorage.
const tgUserId = tg?.initData ? tg.initDataUnsafe?.user?.id : null;
const LOCAL_KEY = tgUserId ? `cleverBradik.state.${tgUserId}` : 'cleverBradik.state';
const CHUNK = 3800;
const BATCH = 20;

const CLOUD_TIMEOUT = 8000; // хмара Telegram зазвичай відповідає за частки секунди

let lastChunks = [];
let pending = null;
let timer = null;
let offline = false; // користувач вирішив продовжити без хмари в цій сесії

// Хмара не відповіла. Продовжувати мовчки не можна: на новому пристрої це створило б
// порожню колоду, яка потім перезаписала б справжні дані в хмарі.
export class CloudLoadError extends Error {
  constructor(local) {
    super('CloudStorage load failed');
    this.local = local;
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

function cs(method, ...args) {
  return new Promise((resolve, reject) => {
    tg.CloudStorage[method](...args, (err, res) => (err ? reject(err) : resolve(res)));
  });
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout ${ms}ms`)), ms)),
  ]);
}

function readLocal() {
  try { return JSON.parse(localStorage.getItem(LOCAL_KEY)); } catch { return null; }
}

// Повертає збережений стан із хмари або null, якщо в хмарі ще нічого немає.
async function readCloud() {
  const n = parseInt(await cs('getItem', 'n'), 10) || 0;
  if (!n) return { cloud: null, chunks: [] };
  const keys = Array.from({ length: n }, (_, i) => 's' + i);
  const chunks = [];
  for (let i = 0; i < keys.length; i += BATCH) {
    const part = keys.slice(i, i + BATCH);
    const vals = await cs('getItems', part);
    for (const k of part) chunks.push(vals[k] ?? '');
  }
  return { cloud: JSON.parse(chunks.join('')), chunks };
}

export async function loadState() {
  const local = readLocal();
  if (!cloudEnabled()) return local;
  let result;
  try {
    result = await withTimeout(readCloud(), CLOUD_TIMEOUT);
  } catch (e) {
    console.warn('CloudStorage load failed', e);
    throw new CloudLoadError(local);
  }
  const { cloud, chunks } = result;
  lastChunks = chunks;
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
  const json = pending;
  pending = null;
  if (!json || !cloudEnabled()) return;
  const chunks = [];
  for (let i = 0; i < json.length; i += CHUNK) chunks.push(json.slice(i, i + CHUNK));
  try {
    for (let i = 0; i < chunks.length; i++) {
      if (chunks[i] !== lastChunks[i]) await cs('setItem', 's' + i, chunks[i]);
    }
    if (chunks.length !== lastChunks.length) await cs('setItem', 'n', String(chunks.length));
    if (lastChunks.length > chunks.length) {
      const stale = [];
      for (let i = chunks.length; i < lastChunks.length; i++) stale.push('s' + i);
      await cs('removeItems', stale);
    }
    lastChunks = chunks;
  } catch (e) {
    console.warn('CloudStorage save failed', e);
    lastChunks = [];
    pending = pending || json; // спробуємо ще раз при наступному збереженні
  }
}
