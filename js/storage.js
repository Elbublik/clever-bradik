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

let lastChunks = [];
let pending = null;
let timer = null;

export function cloudEnabled() {
  return Boolean(tg && tg.initData && tg.CloudStorage && tg.isVersionAtLeast?.('6.9'));
}

function cs(method, ...args) {
  return new Promise((resolve, reject) => {
    tg.CloudStorage[method](...args, (err, res) => (err ? reject(err) : resolve(res)));
  });
}

function readLocal() {
  try { return JSON.parse(localStorage.getItem(LOCAL_KEY)); } catch { return null; }
}

export async function loadState() {
  const local = readLocal();
  if (!cloudEnabled()) return local;
  try {
    const n = parseInt(await cs('getItem', 'n'), 10) || 0;
    if (!n) return local;
    const keys = Array.from({ length: n }, (_, i) => 's' + i);
    const chunks = [];
    for (let i = 0; i < keys.length; i += BATCH) {
      const part = keys.slice(i, i + BATCH);
      const vals = await cs('getItems', part);
      for (const k of part) chunks.push(vals[k] ?? '');
    }
    lastChunks = chunks;
    const cloud = JSON.parse(chunks.join(''));
    if (local && (local.savedAt || 0) > (cloud.savedAt || 0)) {
      saveState(local); // локальна копія новіша: дописуємо її в хмару
      return local;
    }
    return cloud;
  } catch (e) {
    console.warn('CloudStorage load failed', e);
    return local;
  }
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
