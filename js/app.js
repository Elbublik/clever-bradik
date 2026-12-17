import { loadState, saveState, flushNow, cloudEnabled, CloudLoadError, goOffline } from './storage.js?v=11';
import { newCard, schedule, previewLabels, fmtInterval, dayKey, uid, DAY, cardSides, cardStatus, DIR_LABELS } from './srs.js?v=11';
import { makeSeedDeck } from './seed.js?v=11';
import { icon } from './icons.js?v=11';
import { syncNow, scheduleSync, botSyncAvailable, generateCards } from './sync.js?v=11';
import { plToUk } from './translit.js?v=11';

const tg = window.Telegram?.WebApp;
const inTelegram = Boolean(tg && tg.initData);
const app = document.getElementById('app');

const VERSION = '1.1.0';
const LEARN_AHEAD = 20 * 60_000; // наприкінці сесії показуємо картки, що «дозріють» за 20 хв
const PL_CHARS = ['ą', 'ć', 'ę', 'ł', 'ń', 'ó', 'ś', 'ź', 'ż'];
const THUMB_COUNT = 6;
const WEEKDAYS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Нд'];
const TABS = [
  ['home', 'home', 'Головна'],
  ['stats', 'chart', 'Статистика'],
  ['create', 'plusSquare', 'Створити'],
  ['profile', 'user', 'Профіль'],
];
// До якої вкладки належить екран (екрани без вкладки ховають нижню навігацію).
const TAB_OF = {
  home: 'home', decks: 'home', deck: 'home',
  stats: 'stats', create: 'create',
  profile: 'profile', settings: 'profile', backup: 'profile',
};

let state = null;
let stack = [{ name: 'home' }];
let study = { cardId: null, revealed: false };
let statsTab = 'overview';
let statsPeriod = 7;
let draft = freshDraft();
let lastField = null;
let suppressClickUntil = 0;
let openRow = null;

const cur = () => stack[stack.length - 1];

/* ---------- helpers ---------- */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const findDeck = (id) => state.decks.find((d) => d.id === id);
const persist = () => { saveState(state); scheduleSync(() => state); };

function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}
const cardsWord = (n) => `${n} ${plural(n, 'картка', 'картки', 'карток')}`;

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 2400);
}

function haptic(kind) {
  if (!inTelegram || !tg.isVersionAtLeast('6.1')) return;
  if (kind === 'success' || kind === 'warning') tg.HapticFeedback.notificationOccurred(kind);
  else tg.HapticFeedback.impactOccurred(kind || 'light');
}

function confirmAsync(msg) {
  if (inTelegram && tg.isVersionAtLeast('6.2')) return new Promise((r) => tg.showConfirm(msg, r));
  return Promise.resolve(window.confirm(msg));
}

function initials(name) {
  const words = String(name).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  const s = words.length > 1 ? words[0][0] + words[1][0] : [...words[0]].slice(0, 2).join('');
  return s.toUpperCase();
}

const transcription = (card) => card.t || plToUk(card.f);

const thumb = (d, size = '') =>
  `<div class="thumb ${size} t${(d.color ?? 0) % THUMB_COUNT}"><span>${esc(initials(d.name))}</span></div>`;

function tgUser() {
  return inTelegram ? tg.initDataUnsafe?.user : null;
}

/* ---------- озвучка ---------- */

let plVoice = null;
function pickVoice() {
  plVoice = speechSynthesis.getVoices().find((v) => /^pl/i.test(v.lang)) || null;
}
if ('speechSynthesis' in window) {
  pickVoice();
  speechSynthesis.addEventListener?.('voiceschanged', pickVoice);
}
function speak(text) {
  if (!text) return;
  if (!('speechSynthesis' in window)) { toast('Озвучка недоступна на цьому пристрої'); return; }
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'pl-PL';
  if (plVoice) u.voice = plVoice;
  u.rate = 0.9;
  speechSynthesis.speak(u);
}

/* ---------- черга навчання ---------- */

const isLearning = (c) => c.st === 1 || c.st === 3;

function newLeftToday(d, now) {
  const done = d.nd?.d === dayKey(now) ? d.nd.n : 0;
  return Math.max(0, (d.newPerDay ?? 10) - done);
}

// Усі сторони карток колоди з урахуванням її напрямку (див. cardSides у srs.js).
const deckSides = (d) => d.cards.flatMap((c) => cardSides(c, d.dir));

// Як в Anki: якщо одну сторону картки вже відповідали сьогодні, іншу (нову чи повторення)
// відкладаємо на завтра — інакше відповідь була б перед очима.
function buried(x, d, today) {
  if (d.dir !== 'both') return false;
  const sibling = x.side === 'f' ? x.card.r : x.card;
  return sibling?.ld === today;
}

function counts(d, now = Date.now()) {
  const today = dayKey(now);
  let n = 0, l = 0, r = 0;
  for (const x of deckSides(d)) {
    const s = x.s;
    if (isLearning(s)) { if (s.due <= now + LEARN_AHEAD) l++; continue; }
    if (buried(x, d, today)) continue;
    if (s.st === 0) n++;
    else if (s.due <= now) r++;
  }
  return { n: Math.min(n, newLeftToday(d, now)), l, r };
}

// Наступна сторона картки для навчання: { card, side, s } або null.
function pickNext(d, now = Date.now()) {
  const today = dayKey(now);
  const byDue = (a, b) => a.s.due - b.s.due;
  const sides = deckSides(d);
  const learning = sides.filter((x) => isLearning(x.s) && x.s.due <= now).sort(byDue);
  if (learning.length) return learning[0];
  const reviews = sides.filter((x) => x.s.st === 2 && x.s.due <= now && !buried(x, d, today)).sort(byDue);
  if (reviews.length) return reviews[0];
  if (newLeftToday(d, now) > 0) {
    const fresh = sides.find((x) => x.s.st === 0 && !buried(x, d, today));
    if (fresh) return fresh;
  }
  return sides.filter((x) => isLearning(x.s) && x.s.due <= now + LEARN_AHEAD).sort(byDue)[0] || null;
}

// Сторона картки, яку зараз показуємо на екрані навчання.
function currentSide() {
  const card = findDeck(cur().deckId)?.cards.find((c) => c.id === study.cardId);
  return card ? cardSides(card, 'both').find((x) => x.side === study.side) : null;
}

const studyFrom = (x) => ({ cardId: x?.card.id || null, side: x?.side || 'f', revealed: false });

function bumpStats(now) {
  const s = state.stats;
  const today = dayKey(now);
  if (s.last !== today) {
    s.streak = s.last === dayKey(now - DAY) ? s.streak + 1 : 1;
    s.last = today;
    s.best = Math.max(s.best || 0, s.streak);
  }
  state.history[today] = (state.history[today] || 0) + 1;
}

function currentStreak(now = Date.now()) {
  const s = state.stats;
  return s.last === dayKey(now) || s.last === dayKey(now - DAY) ? s.streak : 0;
}

function dayStart(now, offsetDays) {
  const d = new Date(now);
  d.setHours(12, 0, 0, 0); // полудень — щоб не спіткнутися на переході на літній час
  d.setDate(d.getDate() + offsetDays);
  return d;
}

/* ---------- навігація ---------- */

function go(v) {
  stack.push(v);
  enter();
}

function replaceTop(v) {
  stack[stack.length - 1] = v;
  enter();
}

function switchTab(name) {
  stack = [{ name }];
  enter();
}

function goBack() {
  if (stack.length > 1) stack.pop();
  else stack = [{ name: 'home' }];
  enter();
}

function enter() {
  const v = cur();
  if (v.name === 'study') {
    const d = findDeck(v.deckId);
    study = studyFrom(d && pickNext(d));
  }
  render();
  window.scrollTo(0, 0);
  autoSpeak();
}

// Автоозвучка польського слова: для польська→українська — щойно картка з'явилась,
// для українська→польська — лише після відповіді (інакше озвучка підказала б відповідь).
function autoSpeak() {
  if (!state.settings.autoSpeak || cur().name !== 'study' || !study.cardId) return;
  const x = currentSide();
  if (!x) return;
  if ((x.side === 'f' && !study.revealed) || (x.side === 'r' && study.revealed)) speak(x.card.f);
}

/* ---------- спільні шматки розмітки ---------- */

const countBadges = (c) => `
  <span class="counts">
    <span class="c-new ${c.n ? '' : 'zero'}" title="Нові">${c.n}</span>
    <span class="c-learn ${c.l ? '' : 'zero'}" title="Вивчаю">${c.l}</span>
    <span class="c-rev ${c.r ? '' : 'zero'}" title="Повторити">${c.r}</span>
  </span>`;

const backBtn = () => `<button class="icon-btn back-btn" data-act="back" aria-label="Назад">${icon('chevronLeft')}</button>`;

const topbar = (title, right = '') => `
  <div class="topbar">${backBtn()}<h1>${title}</h1>${right}</div>`;

const plKeys = () => `<div class="pl-keys">${PL_CHARS.map((ch) =>
  `<button type="button" tabindex="-1" data-act="insert" data-ch="${ch}">${ch}</button>`).join('')}</div>`;

function swipeRow(content, actions, attrs = '') {
  return `
    <div class="swipe" ${attrs}>
      <div class="swipe-actions">${actions.map((a) => `
        <button class="swipe-btn ${a.cls}" data-act="${a.act}" data-id="${a.id}">${icon(a.icon)}<span>${a.label}</span></button>`).join('')}
      </div>
      <div class="swipe-content">${content}</div>
    </div>`;
}

function deckCard(d, now) {
  const c = counts(d, now);
  const total = c.n + c.l + c.r;
  return swipeRow(`
    <div class="deck-card" data-act="open-deck" data-id="${d.id}">
      ${thumb(d)}
      <div class="deck-body">
        <div class="deck-top">
          <div class="deck-name">${esc(d.name)}</div>
          ${countBadges(c)}
        </div>
        <div class="deck-meta">${icon('layers', 16)} ${cardsWord(d.cards.length)}</div>
        <button class="btn sm ${total ? 'primary' : 'muted'}" data-act="study" data-id="${d.id}">
          ${total ? `${icon('play', 16)} Вчити` : `${icon('check', 16)} На сьогодні все`}
        </button>
      </div>
    </div>`, [
    { act: 'edit-deck', id: d.id, label: 'Змінити', icon: 'edit', cls: 'edit' },
    { act: 'delete-deck', id: d.id, label: 'Видалити', icon: 'trash', cls: 'del' },
  ]);
}

const saveStatus = () => `
  <p class="save-status">${icon('checkCircle', 18)}
    ${cloudEnabled() ? 'Синхронізовано з Telegram' : 'Дані збережено в цьому браузері'}</p>`;

function renderTabbar(active) {
  return `
    <nav class="tabbar"><div class="tabbar-inner">
      ${TABS.map(([t, ic, label]) => `
        <button class="tab ${t === active ? 'active' : ''}" data-act="tab" data-tab="${t}">
          ${icon(ic, 24)}<span>${label}</span>
        </button>`).join('')}
    </div></nav>`;
}

/* ---------- Головна ---------- */

function renderHome() {
  const now = Date.now();
  const today = dayKey(now);
  const streak = currentStreak(now);
  const todayIdx = (new Date(now).getDay() + 6) % 7; // 0 = понеділок
  const week = WEEKDAYS.map((label, i) => {
    const key = dayKey(dayStart(now, i - todayIdx).getTime());
    return { label, today: i === todayIdx, future: i > todayIdx, on: (state.history[key] || 0) > 0 };
  });
  let waiting = 0;
  for (const d of state.decks) { const c = counts(d, now); waiting += c.n + c.l + c.r; }

  return `
    <header class="home-head">
      <div class="logo"><div class="flag"></div></div>
      <div class="titles">
        <h1>Clever Bradik</h1>
        <p>Вчимо польську щодня</p>
      </div>
      <button class="icon-btn" data-act="go-settings" aria-label="Налаштування">${icon('gear')}</button>
    </header>

    <div class="stack">
      <section class="panel streak">
        <div class="streak-main">
          <span class="fire">🔥</span>
          <div><b>${streak}</b><span>${plural(streak, 'день', 'дні', 'днів')} поспіль</span></div>
        </div>
        <div class="week">${week.map((d) => `
          <div class="wd ${d.today ? 'today' : ''}">
            <span>${d.label}</span>
            <div class="dot-day ${d.on ? 'on' : ''} ${d.future ? 'future' : ''}">${d.on ? icon('check', 14) : ''}</div>
          </div>`).join('')}
        </div>
      </section>

      <div class="metrics">
        <div class="panel metric">${icon('chat', 30, 'blue')}
          <div><b>${state.history[today] || 0}</b><span>${plural(state.history[today] || 0, 'відповідь', 'відповіді', 'відповідей')} сьогодні</span></div>
        </div>
        <div class="panel metric">${icon('clock', 30, 'grey')}
          <div><b>${waiting}</b><span>чекають</span></div>
        </div>
      </div>
    </div>

    <div class="section-head">
      <h2>${icon('layers', 24)} Колоди</h2>
      <button class="link-btn" data-act="go-decks">Усі колоди ${icon('chevronRight', 16)}</button>
    </div>
    <div class="deck-list">
      ${state.decks.slice(0, 3).map((d) => deckCard(d, now)).join('') || '<div class="panel empty">Ще немає колод</div>'}
      <button class="btn dashed block" data-act="tab" data-tab="create">${icon('plus')} Додати нову колоду</button>
    </div>
    ${state.decks.length ? '<p class="swipe-hint">Свайпни колоду вліво, щоб змінити або видалити</p>' : ''}
    <p class="legend"><span class="c-new">нові</span><span class="sep">·</span><span class="c-learn">вивчаю</span><span class="sep">·</span><span class="c-rev">повторити</span></p>
    ${saveStatus()}`;
}

function renderDecks() {
  const now = Date.now();
  return `
    ${topbar('Усі колоди')}
    <div class="deck-list">
      ${state.decks.map((d) => deckCard(d, now)).join('') || '<div class="panel empty">Ще немає колод</div>'}
      <button class="btn dashed block" data-act="tab" data-tab="create">${icon('plus')} Додати нову колоду</button>
    </div>
    <p class="swipe-hint">Свайпни колоду вліво, щоб змінити або видалити</p>`;
}

/* ---------- Колода ---------- */

// Коли картка з'явиться знову: найближча зі сторін, які вже почали вчити.
function dueLabel(c, now, dir = 'both') {
  const started = cardSides(c, dir).filter((x) => x.s.st !== 0);
  if (!started.length) return '<span class="due new">нова</span>';
  const due = Math.min(...started.map((x) => x.s.due));
  if (due <= now) return '<span class="due now">зараз</span>';
  return `<span class="due">через ${fmtInterval(due - now)}</span>`;
}

function renderDeck() {
  const d = findDeck(cur().deckId);
  const now = Date.now();
  const c = counts(d, now);
  const total = c.n + c.l + c.r;
  const rows = d.cards.map((card) => swipeRow(`
      <div class="card-row" data-act="edit-card" data-id="${card.id}">
        <div class="main">
          <div class="pl" lang="pl">${esc(card.f)}</div>
          <div class="uk">${esc(card.b)}</div>
        </div>
        ${dueLabel(card, now, d.dir)}
      </div>`, [
      { act: 'edit-card', id: card.id, label: 'Змінити', icon: 'edit', cls: 'edit' },
      { act: 'delete-card', id: card.id, label: 'Видалити', icon: 'trash', cls: 'del' },
    ], `data-search="${esc((card.f + ' ' + card.b).toLowerCase())}"`)).join('');

  return `
    ${topbar('', `<button class="icon-btn" data-act="edit-deck" data-id="${d.id}" aria-label="Редагувати колоду">${icon('edit', 20)}</button>`)}
    <div class="deck-hero">
      ${thumb(d, 'lg')}
      <div class="info">
        <h1>${esc(d.name)}</h1>
        <p class="hint">${d.desc ? esc(d.desc) + ' · ' : ''}${cardsWord(d.cards.length)}</p>
        ${countBadges(c)}
      </div>
    </div>
    <div class="stack">
      <button class="btn lg block ${total ? 'primary' : 'muted'}" data-act="study" ${total ? '' : 'disabled'}>
        ${total ? `${icon('play', 18)} Вчити · ${total}` : `${icon('check', 18)} На сьогодні все`}
      </button>
      <div class="row-btns">
        <button class="btn secondary" data-act="add-card">${icon('plus', 18)} Слово</button>
        <button class="btn secondary" data-act="bulk">${icon('list', 18)} Списком</button>
      </div>
    </div>
    ${d.cards.length ? `
      <div class="search-box">${icon('search', 18)}
        <input type="search" placeholder="Пошук слова або перекладу" data-input="search" autocomplete="off">
      </div>
      <div class="card-list">${rows}</div>
      <p class="swipe-hint">Свайпни картку вліво, щоб змінити або видалити</p>`
    : '<div class="panel empty" style="margin-top:16px">Колода порожня. Додай перше слово!</div>'}`;
}

const DIR_HINTS = {
  both: 'Кожне слово вчиш в обидва боки, з окремим прогресом',
  pl: 'Бачиш польське слово — згадуєш переклад',
  uk: 'Бачиш українське слово — згадуєш, як це польською',
};

function renderDeckEdit() {
  const d = findDeck(cur().deckId);
  return `
    ${topbar('Редагувати колоду')}
    <form data-form="deck-edit" class="stack-lg">
      <label class="field"><span>Назва колоди <i>*</i></span>
        <input name="name" value="${esc(d.name)}" required maxlength="60" autocomplete="off">
      </label>
      <label class="field"><span>Опис <em>(необов'язково)</em></span>
        <input name="desc" value="${esc(d.desc)}" maxlength="120" autocomplete="off">
      </label>
      <div class="field"><span>Колір</span>
        <div class="swatches">${Array.from({ length: THUMB_COUNT }, (_, i) => `
          <label><input type="radio" name="color" value="${i}" ${i === (d.color ?? 0) ? 'checked' : ''}>
            ${thumb({ name: d.name, color: i }, 'sm')}</label>`).join('')}
        </div>
      </div>
      <div class="field"><span>Напрямок карток</span>
        <div class="dir-options">${Object.entries(DIR_LABELS).map(([k, label]) => `
          <label class="dir-option">
            <input type="radio" name="dir" value="${k}" ${k === (d.dir || 'both') ? 'checked' : ''}>
            <span><b>${label}</b><small>${DIR_HINTS[k]}</small></span>
          </label>`).join('')}
        </div>
      </div>
      <label class="field"><span>Нових карток на день</span>
        <input name="newPerDay" type="number" inputmode="numeric" min="0" max="500" value="${d.newPerDay ?? 10}">
      </label>
      <button class="btn primary lg block">${icon('check', 18)} Зберегти</button>
      <button type="button" class="btn danger block" data-act="delete-deck" data-id="${d.id}">${icon('trash', 18)} Видалити колоду</button>
    </form>`;
}

function renderCard() {
  const v = cur();
  const d = findDeck(v.deckId);
  const c = v.cardId ? d.cards.find((x) => x.id === v.cardId) : null;
  const now = Date.now();
  return `
    ${topbar(c ? 'Редагувати картку' : 'Нове слово')}
    <p class="hint" style="margin:-8px 0 16px">${esc(d.name)}</p>
    <form data-form="card" class="stack-lg">
      <div class="panel stack">
        <label class="field"><span>Польська <em>(питання)</em> <i>*</i></span>
          <input name="f" lang="pl" required autocomplete="off" autocapitalize="off" spellcheck="false"
                 placeholder="lotnisko" value="${esc(c?.f)}" ${c ? '' : 'autofocus'}>
        </label>
        ${plKeys()}
        <label class="field"><span>Вимова <em>(заповнюється сама, можна виправити)</em></span>
          <input name="t" autocomplete="off" value="${esc(c?.t)}" placeholder="${esc(c ? plToUk(c.f) : 'льотні́ско')}" data-translit-for="f">
        </label>
        <label class="field"><span>Українська <em>(відповідь)</em> <i>*</i></span>
          <input name="b" required autocomplete="off" placeholder="аеропорт" value="${esc(c?.b)}">
        </label>
        <label class="field"><span>Приклад речення <em>(необов'язково)</em></span>
          <textarea name="e" rows="2" lang="pl" placeholder="Jadę na lotnisko.">${esc(c?.e)}</textarea>
        </label>
      </div>
      <div class="row-btns">
        <button type="button" class="btn secondary" data-act="speak-field">${icon('volume', 18)} Послухати</button>
        <button class="btn primary">${icon('check', 18)} ${c ? 'Зберегти' : 'Додати'}</button>
      </div>
      ${c ? `
        <p class="hint center">Наступний показ: ${dueLabel(c, now, d.dir)} · відповідей: ${(c.reps || 0) + (c.r?.reps || 0)} · помилок: ${(c.lps || 0) + (c.r?.lps || 0)}</p>
        <button type="button" class="btn danger block" data-act="delete-card" data-id="${c.id}">${icon('trash', 18)} Видалити картку</button>` : ''}
    </form>`;
}

function renderBulk() {
  const d = findDeck(cur().deckId);
  return `
    ${topbar('Додати списком')}
    <p class="hint" style="margin:-8px 0 16px">${esc(d.name)}</p>
    <form data-form="bulk" class="stack-lg">
      <div class="panel stack">
        <p class="hint">Кожне слово з нового рядка: <b>польське - переклад - приклад</b> (приклад необов'язковий).
          Розділювач: тире з пробілами, крапка з комою або табуляція.</p>
        <textarea name="text" rows="9" lang="pl" placeholder="kot - кіт&#10;pies - собака - Mam psa.&#10;książka - книжка"></textarea>
        ${plKeys()}
      </div>
      <button class="btn primary lg block">${icon('plus', 18)} Додати</button>
    </form>`;
}

/* ---------- Навчання ---------- */

function renderStudy() {
  const d = findDeck(cur().deckId);
  const now = Date.now();
  const x = study.cardId ? currentSide() : null;

  if (!x) {
    const sides = deckSides(d);
    const upcoming = sides.filter((y) => y.s.st !== 0 && y.s.due > now).sort((a, b) => a.s.due - b.s.due)[0];
    const newWaiting = sides.some((y) => y.s.st === 0);
    return `
      ${topbar('')}
      <div class="done">
        <div class="done-emoji">🎉</div>
        <h1>На сьогодні все!</h1>
        <p class="hint">${upcoming ? `Наступна картка через ${fmtInterval(upcoming.s.due - now)}.` : 'Карток для повторення немає.'}</p>
        ${newWaiting ? `
          <p class="hint">Ліміт нових карток на сьогодні вичерпано.</p>
          <button class="btn secondary" data-act="more-new">${icon('plus', 18)} Ще 10 нових слів</button>` : ''}
        <button class="btn primary lg block" data-act="tab" data-tab="home">До колод</button>
      </div>`;
  }

  const card = x.card;
  const reverse = x.side === 'r';
  const c = counts(d, now);
  const [kindCls, kind] = x.s.st === 0 ? ['new', 'нова'] : x.s.st === 2 ? ['rev', 'повторення'] : ['learn', 'вивчаю'];
  const labels = previewLabels(x.s, now);
  const names = ['Знову', 'Важко', 'Добре', 'Легко'];
  const showTr = state.settings.translit;

  // Польське слово з вимовою й кнопкою озвучки — зверху для PL→UK, у відповіді для UK→PL.
  const polish = (cls) => `
    <div class="${cls}" lang="pl">${esc(card.f)}</div>
    ${showTr ? `<div class="translit">[${esc(transcription(card))}]</div>` : ''}
    <button class="speak" data-act="speak" data-text="${esc(card.f)}" aria-label="Озвучити">${icon('volume')}</button>`;
  const example = card.e ? `
    <div class="example" lang="pl"><span>${esc(card.e)}</span>
      <button class="speak small" data-act="speak" data-text="${esc(card.e)}" aria-label="Озвучити приклад">${icon('volume', 16)}</button></div>
    ${showTr ? `<div class="translit small">[${esc(plToUk(card.e))}]</div>` : ''}` : '';

  return `
    <div class="study-head">
      ${backBtn()}
      <span class="name">${esc(d.name)}</span>
      ${countBadges(c)}
    </div>
    <div class="flashcard ${study.revealed ? 'revealed' : ''}" data-act="reveal">
      <span class="tag ${kindCls}">${kind}</span>
      <span class="dir-tag">${reverse ? 'UK → PL' : 'PL → UK'}</span>
      ${reverse ? `<div class="front">${esc(card.b)}</div>` : polish('front')}
      ${study.revealed ? `
        <hr>
        ${reverse ? polish('back') : `<div class="back">${esc(card.b)}</div>`}
        ${example}
      ` : `<div class="tap-hint hint">${reverse ? 'Згадай, як це польською, і торкнись картки' : 'Згадай переклад і торкнись картки'}</div>`}
    </div>
    <div class="answer-bar">
      ${study.revealed
        ? `<div class="grades">${names.map((n, i) => `
            <button class="grade g${i + 1}" data-act="grade" data-g="${i + 1}">
              <span>${n}</span><small>${labels[i]}</small>
            </button>`).join('')}</div>`
        : '<button class="btn primary lg block" data-act="reveal">Показати відповідь</button>'}
    </div>`;
}

/* ---------- Статистика ---------- */

function renderStats() {
  const now = Date.now();
  const all = state.decks.flatMap((d) => d.cards.map((c) => cardStatus(c, d.dir)));
  const learned = all.filter((st) => st === 'learned').length;
  const fresh = all.filter((st) => st === 'new').length;
  const learning = all.length - learned - fresh;
  const pct = (n) => (all.length ? (n / all.length) * 100 : 0);
  const tabs = [['overview', 'Огляд'], ['decks', 'Колоди'], ['history', 'Історія']];

  let body = '';
  if (statsTab === 'overview') {
    const days = Array.from({ length: statsPeriod }, (_, i) => dayStart(now, i - statsPeriod + 1));
    const vals = days.map((d) => state.history[dayKey(d.getTime())] || 0);
    const max = Math.max(1, ...vals);
    const dense = statsPeriod > 7;
    body = `
      <section class="panel">
        <div class="panel-head"><h3>Прогрес навчання</h3></div>
        <div class="progress-wrap">
          <div class="donut ${all.length ? '' : 'empty-ring'}" style="--a:${pct(learned)}%;--b:${pct(learned + learning)}%">
            <div class="donut-hole"><b>${Math.round(pct(learned))}%</b><span>Освоєно<br>карток</span></div>
          </div>
          <ul class="legend-list">
            <li><i class="ldot rev"></i>Вивчено<b>${learned}</b></li>
            <li><i class="ldot new"></i>Нові<b>${fresh}</b></li>
            <li><i class="ldot learn"></i>Вивчаю<b>${learning}</b></li>
            <li><i class="ldot all"></i>Усього<b>${all.length}</b></li>
          </ul>
        </div>
      </section>
      <section class="panel">
        <div class="panel-head">
          <h3>Активність за днями</h3>
          <button class="chip" data-act="stats-period">${statsPeriod} днів ${icon('chevronDown', 16)}</button>
        </div>
        <div class="bars ${dense ? 'dense' : ''}">${days.map((d, i) => {
          const v = vals[i];
          const label = dense ? (i % 5 === 4 || i === days.length - 1 ? d.getDate() : '') : WEEKDAYS[(d.getDay() + 6) % 7];
          return `
            <div class="bar-col" title="${d.toLocaleDateString('uk-UA')}: ${v}">
              ${dense ? '' : `<span class="bar-val">${v}</span>`}
              <div class="bar ${v ? '' : 'zero'}" style="height:${(v / max) * 100}%"></div>
              <span class="bar-label">${label}</span>
            </div>`;
        }).join('')}</div>
      </section>
      <div class="metrics">
        <div class="panel metric"><span class="emoji">🔥</span>
          <div><b>${currentStreak(now)}</b><span>${plural(currentStreak(now), 'день', 'дні', 'днів')} поспіль (рекорд: ${state.stats.best || 0})</span></div>
        </div>
        <div class="panel metric">${icon('target', 30, 'blue')}
          <div><b>${learned}</b><span>${plural(learned, 'картку', 'картки', 'карток')} вивчено всього</span></div>
        </div>
      </div>`;
  } else if (statsTab === 'decks') {
    body = `
      <section class="panel deck-progress">${state.decks.map((d) => {
        const t = d.cards.length || 1;
        const sts = d.cards.map((c) => cardStatus(c, d.dir));
        const r = sts.filter((st) => st === 'learned').length;
        const n = sts.filter((st) => st === 'new').length;
        const l = d.cards.length - r - n;
        return `
          <div class="dp-row">
            <div class="top">${thumb(d, 'sm')}<span class="name">${esc(d.name)}</span><span class="hint">${r} з ${d.cards.length}</span></div>
            <div class="pbar"><i class="rev" style="width:${(r / t) * 100}%"></i><i class="learn" style="width:${(l / t) * 100}%"></i><i class="new" style="width:${(n / t) * 100}%"></i></div>
          </div>`;
      }).join('') || '<div class="empty">Ще немає колод</div>'}
      </section>
      <p class="legend"><span class="c-rev">вивчено</span><span class="sep">·</span><span class="c-learn">вивчаю</span><span class="sep">·</span><span class="c-new">нові</span></p>`;
  } else {
    const entries = Object.entries(state.history).filter(([, n]) => n > 0).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 60);
    const total = Object.values(state.history).reduce((s, n) => s + n, 0);
    body = `
      <section class="panel">
        <div class="panel-head"><h3>Історія занять</h3><span class="hint">${total} ${plural(total, 'відповідь', 'відповіді', 'відповідей')}</span></div>
        <div class="history-list">${entries.map(([k, n]) => {
          const [y, m, dd] = k.split('-').map(Number);
          const label = new Date(y, m - 1, dd).toLocaleDateString('uk-UA', { weekday: 'short', day: 'numeric', month: 'long' });
          return `<div class="h-row"><span>${label}</span><b>${n}</b></div>`;
        }).join('') || '<div class="empty">Історії ще немає. Почни вчити!</div>'}</div>
      </section>`;
  }

  return `
    <div class="page-title">${icon('chart', 28)}<h1>Статистика</h1></div>
    <div class="segmented">${tabs.map(([k, l]) =>
      `<button class="${statsTab === k ? 'active' : ''}" data-act="stats-tab" data-tab="${k}">${l}</button>`).join('')}</div>
    <div class="stack">${body}</div>`;
}

/* ---------- Створити ---------- */

function freshDraft() {
  return {
    name: '', desc: '', mode: 'manual', cards: [{ f: '', b: '' }], idx: 0, list: '',
    ai: { topic: '', count: 20, level: 'A1', cards: [], loading: false },
  };
}

function renderAiPanel(ai) {
  const on = ai.cards.filter((c) => c.on).length;
  return `
    <div class="panel stack">
      <label class="field"><span>Тема <i>*</i></span>
        <input data-draft="ai.topic" value="${esc(ai.topic)}" placeholder="Наприклад: у лікаря, кухня, 20 дієслів руху" maxlength="100" autocomplete="off">
      </label>
      <div class="row-btns">
        <label class="field"><span>Кількість</span>
          <select data-draft="ai.count">${[10, 15, 20, 30].map((n) =>
            `<option value="${n}" ${n === ai.count ? 'selected' : ''}>${n} слів</option>`).join('')}</select>
        </label>
        <label class="field"><span>Рівень</span>
          <select data-draft="ai.level">
            <option value="A1" ${ai.level === 'A1' ? 'selected' : ''}>Початковий</option>
            <option value="B1" ${ai.level === 'B1' ? 'selected' : ''}>Середній</option>
          </select>
        </label>
      </div>
      <button type="button" class="btn secondary block" data-act="ai-generate" ${ai.loading ? 'disabled' : ''}>
        ${ai.loading ? '<span class="spinner"></span> Генерую… (до 30 секунд)' : `${icon('sparkle', 18)} ${ai.cards.length ? 'Згенерувати заново' : 'Згенерувати'}`}
      </button>
    </div>
    ${ai.cards.length ? `
      <section class="panel">
        <div class="panel-head"><h3>Обрано ${on} з ${ai.cards.length}</h3><span class="hint">Перевір і прибери зайве</span></div>
        <div class="ai-list">${ai.cards.map((c, i) => `
          <div class="ai-row ${c.on ? '' : 'off'}">
            <div class="main">
              <div><b lang="pl">${esc(c.f)}</b> <span class="translit inline">[${esc(plToUk(c.f))}]</span></div>
              <div class="uk">${esc(c.b)}</div>
              ${c.e ? `<div class="ex" lang="pl">${esc(c.e)}</div>` : ''}
            </div>
            <button type="button" class="icon-btn" data-act="ai-toggle" data-i="${i}" aria-label="${c.on ? 'Прибрати' : 'Повернути'}">
              ${icon(c.on ? 'x' : 'plus', 18)}</button>
          </div>`).join('')}
        </div>
        <p class="hint" style="margin-top:12px">AI інколи помиляється з перекладом — поправити картку можна й пізніше в колоді.</p>
      </section>` : ''}`;
}

function renderCreate() {
  const d = draft;
  const c = d.cards[d.idx];
  const aiReady = botSyncAvailable();
  const modes = [
    ['manual', 'pencil', 'Вручну', 'Додавати картки по одній'],
    ['list', 'list', 'Списком', 'Вставити багато слів одразу'],
    ['ai', 'sparkle', 'AI-генерація', aiReady ? 'Колода за темою' : 'Працює в Telegram'],
  ];
  return `
    <div class="page-title">${icon('plusSquare', 28)}<h1>Створити колоду</h1></div>
    <div class="stack-lg">
      <label class="field"><span>Назва колоди <i>*</i></span>
        <input data-draft="name" value="${esc(d.name)}" placeholder="Наприклад: Подорожі" maxlength="60" autocomplete="off">
      </label>
      <label class="field"><span>Опис <em>(необов'язково)</em></span>
        <input data-draft="desc" value="${esc(d.desc)}" placeholder="Слова та фрази для подорожей" maxlength="120" autocomplete="off">
      </label>
      <div class="field"><span>Спосіб додавання карток</span>
        <div class="modes">${modes.map(([k, ic, t, s]) => `
          <button type="button" class="mode ${d.mode === k ? 'active' : ''}" data-act="draft-mode" data-mode="${k}" ${k === 'ai' && !aiReady ? 'disabled' : ''}>
            ${icon(ic, 24)}<b>${t}</b><small>${s}</small>
          </button>`).join('')}
        </div>
      </div>
      ${d.mode === 'manual' ? `
        <div class="panel stack">
          <div class="ce-head">
            <button type="button" class="icon-btn" data-act="draft-prev" ${d.idx === 0 ? 'disabled' : ''} aria-label="Попередня">${icon('chevronLeft', 18)}</button>
            <span>Картка ${d.idx + 1} з ${d.cards.length}</span>
            <button type="button" class="icon-btn" data-act="draft-next" ${d.idx >= d.cards.length - 1 ? 'disabled' : ''} aria-label="Наступна">${icon('chevronRight', 18)}</button>
          </div>
          <label class="field"><span>Польська <em>(питання)</em> <i>*</i></span>
            <input data-draft="f" lang="pl" value="${esc(c.f)}" placeholder="lotnisko" autocomplete="off" autocapitalize="off" spellcheck="false">
          </label>
          <div class="translit-preview hint" data-translit-preview>${c.f.trim() ? `Вимова: [${esc(plToUk(c.f))}]` : ''}</div>
          ${plKeys()}
          <label class="field"><span>Українська <em>(відповідь)</em> <i>*</i></span>
            <input data-draft="b" value="${esc(c.b)}" placeholder="аеропорт" autocomplete="off">
          </label>
          ${d.cards.length > 1 ? `<button type="button" class="btn link danger" data-act="draft-remove">${icon('trash', 16)} Прибрати цю картку</button>` : ''}
        </div>
        <button type="button" class="btn dashed block" data-act="draft-add">${icon('plus')} Додати картку</button>`
      : d.mode === 'ai' ? renderAiPanel(d.ai)
      : `
        <div class="panel stack">
          <p class="hint">Кожне слово з нового рядка: <b>польське - переклад - приклад</b> (приклад необов'язковий).</p>
          <textarea data-draft="list" rows="8" lang="pl" placeholder="lotnisko - аеропорт&#10;bilet - квиток - Mam bilet.&#10;walizka - валіза">${esc(d.list)}</textarea>
          ${plKeys()}
        </div>`}
      <button type="button" class="btn primary lg block" data-act="draft-create">${icon('check', 20)} Створити колоду</button>
    </div>`;
}

/* ---------- Профіль ---------- */

function renderProfile() {
  const u = tgUser();
  const name = u ? [u.first_name, u.last_name].filter(Boolean).join(' ') : 'Clever Bradik';
  const totalCards = state.decks.reduce((s, d) => s + d.cards.length, 0);
  const streak = currentStreak();
  const avatar = u?.photo_url
    ? `<img src="${esc(u.photo_url)}" alt="">`
    : esc(u ? initials(name) : 'CB');
  const row = (ic, title, { sub = '', value = '', act }) => `
    <button class="menu-row" data-act="${act}">
      ${icon(ic)}
      <span class="label"><b>${title}</b>${sub ? `<small>${sub}</small>` : ''}</span>
      ${value ? `<span class="value">${value}</span>` : ''}
      ${icon('chevronRight', 18, 'chev')}
    </button>`;
  return `
    <div class="page-title">${icon('user', 28)}<h1>Профіль</h1>
      <button class="icon-btn" data-act="go-settings" aria-label="Налаштування">${icon('gear')}</button>
    </div>
    <div class="stack-lg">
      <section class="panel profile-card">
        <div class="profile-top">
          <div class="avatar">${avatar}</div>
          <div><h2>${esc(name)}</h2><p class="hint">Мій прогрес у вивченні польської</p></div>
        </div>
        <div class="tiles">
          <div class="tile"><span class="emoji">🔥</span><b>${streak}</b><span>${plural(streak, 'день', 'дні', 'днів')} поспіль</span></div>
          <div class="tile">${icon('layers')}<b>${state.decks.length}</b><span>${plural(state.decks.length, 'колода', 'колоди', 'колод')}</span></div>
          <div class="tile">${icon('plusSquare')}<b>${totalCards}</b><span>${plural(totalCards, 'картка', 'картки', 'карток')}</span></div>
        </div>
      </section>
      <section class="panel menu">
        ${row('gear', 'Налаштування', { act: 'go-settings' })}
        ${row('cloud', 'Резервна копія', { sub: 'Експорт / імпорт даних', act: 'go-backup' })}
        ${row('palette', 'Тема', { value: state.settings.theme === 'light' ? 'Світла' : 'Темна', act: 'toggle-theme' })}
        ${row('globe', 'Мова інтерфейсу', { value: 'Українська', act: 'lang' })}
        ${row('info', 'Про застосунок', { value: `Версія ${VERSION}`, act: 'about' })}
      </section>
      ${saveStatus()}
    </div>`;
}

function renderSettings() {
  const s = state.settings;
  return `
    ${topbar('Налаштування')}
    <section class="panel" style="padding-top:4px;padding-bottom:4px">
      <div class="setting-row">
        <span class="label"><b>Нових карток на день</b><small>Для нових колод. Існуючі — у налаштуваннях колоди</small></span>
        <input type="number" inputmode="numeric" min="0" max="500" value="${s.newPerDay}" data-setting="newPerDay">
      </div>
      <div class="setting-row">
        <span class="label"><b>Автоматична озвучка</b><small>Вимовляти слово, коли з'являється картка</small></span>
        <label class="switch"><input type="checkbox" data-setting="autoSpeak" ${s.autoSpeak ? 'checked' : ''}><span></span></label>
      </div>
      <div class="setting-row">
        <span class="label"><b>Транскрипція українською</b><small>Показувати вимову під словом: chcieć → [хчечь]</small></span>
        <label class="switch"><input type="checkbox" data-setting="translit" ${s.translit ? 'checked' : ''}><span></span></label>
      </div>
      <div class="setting-row">
        <span class="label"><b>Світла тема</b><small>За замовчуванням темна</small></span>
        <label class="switch"><input type="checkbox" data-setting="lightTheme" ${s.theme === 'light' ? 'checked' : ''}><span></span></label>
      </div>
      ${fullscreenSupported() ? `
        <div class="setting-row">
          <span class="label"><b>Повноекранний режим</b><small>Застосунок на весь екран телефона</small></span>
          <label class="switch"><input type="checkbox" data-setting="fullscreen" ${s.fullscreen ? 'checked' : ''}><span></span></label>
        </div>` : ''}
    </section>

    <h2 class="sub-title">${icon('clock', 20)} Нагадування від бота</h2>
    <section class="panel" style="padding-top:4px;padding-bottom:4px">
      ${botSyncAvailable() ? `
        <div class="setting-row">
          <span class="label"><b>Щоденне нагадування</b><small>Бот напише, якщо сьогодні є картки до повторення</small></span>
          <label class="switch"><input type="checkbox" data-setting="remindOn" ${s.remind.on ? 'checked' : ''}><span></span></label>
        </div>
        <div class="setting-row">
          <span class="label"><b>Час нагадування</b><small>За твоїм часовим поясом</small></span>
          <select data-setting="remindHour">${Array.from({ length: 18 }, (_, i) => i + 6).map((h) =>
            `<option value="${h}" ${h === s.remind.hour ? 'selected' : ''}>${h}:00</option>`).join('')}</select>
        </div>`
      : `<p class="hint" style="padding:12px 0">Нагадування працюють, коли застосунок відкрито в Telegram і бот підключено.
          Їх також можна налаштувати в чаті з ботом командою /remind.</p>`}
    </section>`;
}

function renderBackup() {
  return `
    ${topbar('Резервна копія')}
    <div class="stack-lg">
      <section class="panel stack">
        <h3>Експорт</h3>
        <p class="hint">Збережи копію всіх колод, карток і прогресу. Її можна відновити на будь-якому пристрої.</p>
        <div class="row-btns">
          <button class="btn secondary" data-act="copy-export">${icon('copy', 18)} Скопіювати</button>
          ${inTelegram ? '' : `<button class="btn secondary" data-act="download-export">${icon('download', 18)} Файл</button>`}
        </div>
        <textarea id="export-text" rows="5" readonly hidden></textarea>
      </section>
      <section class="panel stack">
        <h3>Імпорт</h3>
        <p class="hint">Встав скопійований текст або вибери файл. Усі поточні дані буде замінено.</p>
        <textarea id="import-text" rows="5" placeholder='{"v":2,"decks":[...]}'></textarea>
        <input type="file" accept=".json,application/json,text/plain" data-input="import-file">
        <button class="btn danger block" data-act="restore">${icon('upload', 18)} Відновити з копії</button>
      </section>
    </div>`;
}

/* ---------- рендер ---------- */

const SCREENS = {
  home: renderHome, decks: renderDecks, deck: renderDeck, deckEdit: renderDeckEdit,
  card: renderCard, bulk: renderBulk, study: renderStudy,
  stats: renderStats, create: renderCreate, profile: renderProfile,
  settings: renderSettings, backup: renderBackup,
};

function render() {
  let v = cur();
  if (v.deckId && !findDeck(v.deckId)) { stack = [{ name: 'home' }]; v = cur(); }
  const tab = TAB_OF[v.name];
  openRow = null;
  app.innerHTML = (SCREENS[v.name] || renderHome)() + (tab ? renderTabbar(tab) : '');
  app.dataset.view = v.name;
  app.classList.toggle('has-tabs', Boolean(tab));
  if (inTelegram) {
    if (stack.length > 1) tg.BackButton.show();
    else tg.BackButton.hide();
  }
  app.querySelector('[autofocus]')?.focus();
}

function applyTheme() {
  const light = state.settings.theme === 'light';
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
  const bg = light ? '#F2F4F7' : '#0B0F14';
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', bg);
  if (inTelegram && tg.isVersionAtLeast('6.9')) { tg.setHeaderColor(bg); tg.setBackgroundColor(bg); }
  if (inTelegram && tg.isVersionAtLeast('7.10')) tg.setBottomBarColor(bg);
}

/* ---------- дії ---------- */

function reveal() {
  if (study.revealed) return;
  study.revealed = true;
  render();
  autoSpeak();
}

function grade(g) {
  if (!study.revealed) return;
  const d = findDeck(cur().deckId);
  const i = d.cards.findIndex((c) => c.id === study.cardId);
  const x = currentSide();
  if (i < 0 || !x) return;
  const now = Date.now();
  const today = dayKey(now);
  const wasNew = x.s.st === 0;
  // ld — день останньої відповіді; потрібен, щоб відкласти іншу сторону цієї картки на завтра.
  const updated = { ...schedule(x.s, g, now), ld: today };
  d.cards[i] = x.side === 'f' ? updated : { ...d.cards[i], r: updated };
  if (wasNew) {
    if (d.nd?.d !== today) d.nd = { d: today, n: 0 };
    d.nd.n++;
  }
  bumpStats(now);
  persist();
  const next = pickNext(d, now);
  study = studyFrom(next);
  haptic(next ? 'light' : 'success');
  render();
  autoSpeak();
}

function insertChar(ch) {
  const f = lastField && app.contains(lastField) ? lastField : app.querySelector('input[lang=pl], textarea');
  if (!f) return;
  const start = f.selectionStart ?? f.value.length;
  const end = f.selectionEnd ?? f.value.length;
  f.setRangeText(ch, start, end, 'end');
  f.dispatchEvent(new Event('input', { bubbles: true }));
  f.focus();
}

function parseBulk(text) {
  return text.split('\n')
    .map((line) => line.split(/\t|;|\s+[-–—]\s+/).map((p) => p.trim()))
    .filter((p) => p[0] && p[1])
    .map(([f, b, ...rest]) => newCard(f, b, rest.join(' — ')));
}

function normalize(s) {
  if (!s || !Array.isArray(s.decks)) return null;
  s.v = 2;
  s.stats ||= { streak: 0, last: null, best: 0 };
  s.stats.best = Math.max(s.stats.best || 0, s.stats.streak || 0);
  s.history ||= {};
  if (s.stats.day && s.stats.reviews && !s.history[s.stats.day]) s.history[s.stats.day] = s.stats.reviews;
  delete s.stats.day;
  delete s.stats.reviews;
  s.settings = { theme: 'dark', autoSpeak: false, newPerDay: 10, fullscreen: true, translit: true, ...s.settings };
  s.settings.remind = { on: true, hour: 19, ...s.settings.remind };
  s.decks.forEach((d, i) => {
    if (!Array.isArray(d.cards)) d.cards = [];
    d.id ||= uid();
    d.name ||= 'Колода';
    d.desc ??= '';
    if (typeof d.color !== 'number') d.color = i % THUMB_COUNT;
    d.newPerDay ??= 10;
    if (!DIR_LABELS[d.dir]) d.dir = 'both';
  });
  return s;
}

function exportJson() {
  return JSON.stringify(state);
}

async function deleteDeck(id) {
  const d = findDeck(id);
  if (!d) return;
  if (!(await confirmAsync(`Видалити колоду «${d.name}» і ${cardsWord(d.cards.length)}?`))) { closeOpenRow(); return; }
  state.decks = state.decks.filter((x) => x.id !== id);
  persist();
  haptic('warning');
  toast('Колоду видалено');
  stack = stack.filter((v) => v.deckId !== id);
  if (!stack.length) stack = [{ name: 'home' }];
  render();
}

async function deleteCard(id) {
  const d = findDeck(cur().deckId);
  const c = d?.cards.find((x) => x.id === id);
  if (!c) return;
  if (!(await confirmAsync(`Видалити картку «${c.f}»?`))) { closeOpenRow(); return; }
  d.cards = d.cards.filter((x) => x.id !== id);
  persist();
  toast('Картку видалено');
  if (cur().name === 'card') goBack();
  else render();
}

function createFromDraft() {
  const name = draft.name.trim();
  if (!name) {
    toast('Вкажи назву колоди');
    app.querySelector('[data-draft=name]')?.focus();
    return;
  }
  if (draft.mode === 'ai' && !draft.ai.cards.some((c) => c.on)) {
    toast('Спершу згенеруй картки');
    return;
  }
  const cards = draft.mode === 'list' ? parseBulk(draft.list)
    : draft.mode === 'ai' ? draft.ai.cards.filter((c) => c.on).map((c) => newCard(c.f, c.b, c.e))
    : draft.cards.filter((c) => c.f.trim() && c.b.trim()).map((c) => newCard(c.f.trim(), c.b.trim()));
  const deck = {
    id: uid(), name, desc: draft.desc.trim(), cards,
    newPerDay: state.settings.newPerDay, color: state.decks.length % THUMB_COUNT, dir: 'both',
  };
  state.decks.push(deck);
  persist();
  draft = freshDraft();
  haptic('success');
  toast(`Колоду створено: ${cardsWord(cards.length)}`);
  stack = [{ name: 'home' }, { name: 'deck', deckId: deck.id }];
  enter();
}

/* ---------- свайп ---------- */

const sw = { row: null, content: null, x0: 0, y0: 0, base: 0, x: 0, width: 0, active: false, pid: null };

function setRowOpen(row, open) {
  const content = row.querySelector('.swipe-content');
  const w = row.querySelector('.swipe-actions').offsetWidth;
  content.style.transform = open ? `translateX(${-w}px)` : '';
  row.classList.toggle('open', open);
  if (open) {
    if (openRow && openRow !== row) setRowOpen(openRow, false);
    openRow = row;
  } else if (openRow === row) openRow = null;
}

function closeOpenRow() {
  if (openRow && app.contains(openRow)) setRowOpen(openRow, false);
  openRow = null;
}

app.addEventListener('pointerdown', (e) => {
  if (e.target.closest('[data-act=insert]')) { e.preventDefault(); return; }
  const content = e.target.closest('.swipe-content');
  if (openRow && (!content || content.parentElement !== openRow) && !e.target.closest('.swipe-actions')) {
    closeOpenRow();
    suppressClickUntil = Date.now() + 400;
    return;
  }
  if (!content || (e.pointerType === 'mouse' && e.button !== 0)) return;
  const row = content.parentElement;
  Object.assign(sw, {
    row, content, x0: e.clientX, y0: e.clientY, active: false, pid: e.pointerId,
    width: row.querySelector('.swipe-actions').offsetWidth,
  });
  sw.base = row.classList.contains('open') ? -sw.width : 0;
  sw.x = sw.base;
});

app.addEventListener('pointermove', (e) => {
  if (!sw.row || e.pointerId !== sw.pid) return;
  const dx = e.clientX - sw.x0, dy = e.clientY - sw.y0;
  if (!sw.active) {
    if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      sw.active = true;
      sw.row.classList.add('dragging');
      sw.content.setPointerCapture?.(e.pointerId);
      sw.content.style.transition = 'none';
    } else if (Math.abs(dy) > 10) { sw.row = null; return; } else return;
  }
  let x = sw.base + dx;
  if (x > 0) x = 0;
  if (x < -sw.width) x = -sw.width - (-sw.width - x) * 0.3; // легкий «гумовий» ефект
  sw.x = x;
  sw.content.style.transform = `translateX(${x}px)`;
});

function endSwipe(e) {
  if (!sw.row || e.pointerId !== sw.pid) return;
  if (sw.active) {
    suppressClickUntil = Date.now() + 400;
    sw.content.style.transition = '';
    sw.row.classList.remove('dragging');
    setRowOpen(sw.row, sw.x < -sw.width / 2);
    if (sw.row.classList.contains('open')) haptic('light');
  }
  sw.row = null;
}
app.addEventListener('pointerup', endSwipe);
app.addEventListener('pointercancel', endSwipe);

/* ---------- події ---------- */

app.addEventListener('click', async (e) => {
  if (Date.now() < suppressClickUntil) { e.preventDefault(); e.stopPropagation(); return; }
  const openContent = e.target.closest('.swipe.open > .swipe-content');
  if (openContent) { setRowOpen(openContent.parentElement, false); return; }
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const { act, id } = el.dataset;
  switch (act) {
    case 'tab': switchTab(el.dataset.tab); break;
    case 'back': goBack(); break;
    case 'go-decks': go({ name: 'decks' }); break;
    case 'go-settings': go({ name: 'settings' }); break;
    case 'go-backup': go({ name: 'backup' }); break;
    case 'open-deck': go({ name: 'deck', deckId: id }); break;
    case 'study': e.stopPropagation(); go({ name: 'study', deckId: id || cur().deckId }); break;
    case 'edit-deck': go({ name: 'deckEdit', deckId: id || cur().deckId }); break;
    case 'delete-deck': await deleteDeck(id || cur().deckId); break;
    case 'add-card': go({ name: 'card', deckId: cur().deckId }); break;
    case 'edit-card': go({ name: 'card', deckId: cur().deckId, cardId: id }); break;
    case 'delete-card': await deleteCard(id); break;
    case 'bulk': go({ name: 'bulk', deckId: cur().deckId }); break;
    case 'reveal': reveal(); break;
    case 'grade': grade(Number(el.dataset.g)); break;
    case 'speak': e.stopPropagation(); speak(el.dataset.text); break;
    case 'speak-field': speak(app.querySelector('[name=f]')?.value.trim()); break;
    case 'insert': insertChar(el.dataset.ch); break;
    case 'more-new': {
      const d = findDeck(cur().deckId);
      const today = dayKey(Date.now());
      if (d.nd?.d !== today) d.nd = { d: today, n: 0 };
      d.nd.n -= 10;
      persist();
      enter();
      break;
    }
    case 'stats-tab': statsTab = el.dataset.tab; render(); break;
    case 'stats-period': statsPeriod = statsPeriod === 7 ? 30 : 7; render(); break;
    case 'draft-mode': draft.mode = el.dataset.mode; render(); break;
    case 'draft-prev': draft.idx = Math.max(0, draft.idx - 1); render(); break;
    case 'draft-next': draft.idx = Math.min(draft.cards.length - 1, draft.idx + 1); render(); break;
    case 'draft-add': {
      const c = draft.cards[draft.idx];
      if (!c.f.trim() || !c.b.trim()) {
        toast('Спершу заповни цю картку');
        app.querySelector(`[data-draft=${c.f.trim() ? 'b' : 'f'}]`)?.focus();
        break;
      }
      draft.cards.push({ f: '', b: '' });
      draft.idx = draft.cards.length - 1;
      render();
      app.querySelector('[data-draft=f]')?.focus();
      break;
    }
    case 'draft-remove':
      draft.cards.splice(draft.idx, 1);
      draft.idx = Math.min(draft.idx, draft.cards.length - 1);
      render();
      break;
    case 'draft-create': createFromDraft(); break;
    case 'ai-toggle': {
      const c = draft.ai.cards[Number(el.dataset.i)];
      if (c) { c.on = !c.on; render(); }
      break;
    }
    case 'ai-generate': {
      const ai = draft.ai;
      const topic = ai.topic.trim();
      if (!topic) { toast('Напиши тему'); app.querySelector('[data-draft="ai.topic"]')?.focus(); break; }
      ai.loading = true;
      render();
      const res = await generateCards({ topic, count: ai.count, level: ai.level });
      ai.loading = false;
      if (res?.ok && res.cards?.length) {
        ai.cards = res.cards.map((c) => ({ ...c, on: true }));
        if (!draft.name.trim()) draft.name = topic[0].toUpperCase() + topic.slice(1);
        haptic('success');
      } else {
        toast(res?.error || 'Не вдалося згенерувати. Спробуй ще раз');
        haptic('warning');
      }
      if (cur().name === 'create') render();
      break;
    }
    case 'toggle-theme':
      state.settings.theme = state.settings.theme === 'light' ? 'dark' : 'light';
      persist(); applyTheme(); render();
      break;
    case 'lang': toast('Поки що тільки українська 🇺🇦'); break;
    case 'about': toast(`Clever Bradik ${VERSION} · флеш-картки для польської 🇵🇱`); break;
    case 'copy-export': {
      const json = exportJson();
      try {
        await navigator.clipboard.writeText(json);
        toast('Копію скопійовано. Збережи її, наприклад, в «Обраному» Telegram');
      } catch {
        const ta = document.getElementById('export-text');
        ta.hidden = false;
        ta.value = json;
        ta.select();
        toast('Виділи текст і скопіюй вручну');
      }
      break;
    }
    case 'download-export': {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([exportJson()], { type: 'application/json' }));
      a.download = `clever-bradik-${dayKey(Date.now())}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      break;
    }
    case 'restore': {
      let parsed;
      try { parsed = normalize(JSON.parse(document.getElementById('import-text').value)); } catch { parsed = null; }
      if (!parsed) { toast('Це не схоже на резервну копію Clever Bradik'); break; }
      if (!(await confirmAsync('Замінити всі поточні дані цією копією?'))) break;
      state = parsed;
      persist();
      applyTheme();
      toast('Дані відновлено');
      switchTab('home');
      break;
    }
  }
});

app.addEventListener('focusin', (e) => {
  if (e.target.matches('input:not([type=search]):not([type=number]):not([type=file]), textarea')) lastField = e.target;
});

app.addEventListener('input', (e) => {
  const t = e.target;
  if (t.dataset.input === 'search') {
    const q = t.value.trim().toLowerCase();
    for (const row of app.querySelectorAll('.card-list .swipe')) row.hidden = Boolean(q) && !row.dataset.search.includes(q);
    return;
  }
  const key = t.dataset.draft;
  if (key === 'f' || key === 'b') draft.cards[draft.idx][key] = t.value;
  else if (key?.startsWith('ai.')) {
    const k = key.slice(3);
    draft.ai[k] = k === 'count' ? Number(t.value) : t.value;
  } else if (key) draft[key] = t.value;

  // Жива підказка вимови під польським словом.
  if (key === 'f' || t.name === 'f') {
    const tr = t.value.trim() ? plToUk(t.value) : '';
    const preview = app.querySelector('[data-translit-preview]');
    if (preview) preview.textContent = tr ? `Вимова: [${tr}]` : '';
    const field = app.querySelector('[data-translit-for]');
    if (field) field.placeholder = tr || 'льотні́ско';
  }
});

app.addEventListener('change', async (e) => {
  const t = e.target;
  const key = t.dataset.setting;
  if (key === 'newPerDay') state.settings.newPerDay = Math.max(0, Math.min(500, parseInt(t.value, 10) || 0));
  else if (key === 'autoSpeak') state.settings.autoSpeak = t.checked;
  else if (key === 'lightTheme') { state.settings.theme = t.checked ? 'light' : 'dark'; applyTheme(); }
  else if (key === 'fullscreen') { state.settings.fullscreen = t.checked; applyFullscreen(); }
  else if (key === 'translit') state.settings.translit = t.checked;
  else if (key === 'remindOn' || key === 'remindHour') {
    const r = state.settings.remind;
    if (key === 'remindOn') r.on = t.checked;
    else { r.hour = Number(t.value); r.on = true; }
    // Бот може писати лише тим, хто дозволив; якщо дозвіл уже є, Telegram одразу відповість «так».
    if (r.on && inTelegram && tg.isVersionAtLeast('6.9')) await new Promise((res) => tg.requestWriteAccess(res));
    saveState(state);
    const resp = await syncNow(state, r);
    if (resp?.remind) state.settings.remind = resp.remind;
    toast(!resp ? 'Не вдалося зв\'язатися з ботом' : r.on ? `Нагадуватиму о ${r.hour}:00 🔔` : 'Нагадування вимкнено 🔕');
    saveState(state);
    render();
    return;
  }
  if (key) { persist(); return; }
  if (t.dataset.input === 'import-file' && t.files?.[0]) {
    document.getElementById('import-text').value = await t.files[0].text();
  }
});

app.addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.target;
  const data = Object.fromEntries(new FormData(form));
  const d = findDeck(cur().deckId);
  switch (form.dataset.form) {
    case 'deck-edit': {
      d.name = data.name.trim() || d.name;
      d.desc = (data.desc || '').trim();
      d.color = Number(data.color ?? d.color) % THUMB_COUNT;
      d.newPerDay = Math.max(0, Math.min(500, parseInt(data.newPerDay, 10) || 0));
      if (DIR_LABELS[data.dir]) d.dir = data.dir;
      persist();
      toast('Збережено');
      goBack();
      break;
    }
    case 'card': {
      const f = data.f.trim(), b = data.b.trim(), ex = (data.e || '').trim();
      // Власна вимова зберігається, лише якщо відрізняється від автоматичної.
      let tr = (data.t || '').trim();
      if (tr === plToUk(f)) tr = '';
      if (!f || !b) return;
      if (cur().cardId) {
        Object.assign(d.cards.find((x) => x.id === cur().cardId), { f, b, e: ex, t: tr });
        persist();
        toast('Збережено');
        goBack();
      } else {
        d.cards.push(tr ? { ...newCard(f, b, ex), t: tr } : newCard(f, b, ex));
        persist();
        toast(`Додано: ${f}`);
        haptic('light');
        render(); // чиста форма для наступного слова
      }
      break;
    }
    case 'bulk': {
      const cards = parseBulk(data.text || '');
      if (!cards.length) { toast('Не знайшов жодного рядка «слово - переклад»'); return; }
      d.cards.push(...cards);
      persist();
      toast(`Додано: ${cardsWord(cards.length)}`);
      goBack();
      break;
    }
  }
});

document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea')) return;
  if (cur().name !== 'study') return;
  if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); study.revealed ? grade(3) : reveal(); }
  else if (/^[1-4]$/.test(e.key)) grade(Number(e.key));
  else if (e.key === 'Escape') goBack();
});

const LIVE_SCREENS = new Set(['home', 'decks', 'deck', 'study', 'stats', 'profile']);
document.addEventListener('visibilitychange', () => {
  if (!state) return; // застосунок ще завантажується або показує екран помилки
  if (document.visibilityState === 'hidden') { flushNow(); syncNow(state); }
  else if (state && LIVE_SCREENS.has(cur().name)) render(); // оновити лічильники
});

/* ---------- повноекранний режим ---------- */

// Повний екран є в Telegram з Bot API 8.0; на комп'ютері він розгорнув би все вікно, тому лише телефони.
const fullscreenSupported = () =>
  inTelegram && tg.isVersionAtLeast('8.0') && ['ios', 'android'].includes(tg.platform);

function syncFullscreenClass() {
  document.documentElement.classList.toggle('tg-fullscreen', Boolean(inTelegram && tg.isFullscreen));
}

function applyFullscreen() {
  if (!fullscreenSupported()) return;
  if (state.settings.fullscreen && !tg.isFullscreen) tg.requestFullscreen();
  else if (!state.settings.fullscreen && tg.isFullscreen) tg.exitFullscreen();
}

/* ---------- старт ---------- */

async function init() {
  document.documentElement.classList.toggle('in-tg', inTelegram);
  if (inTelegram) {
    tg.ready();
    tg.expand();
    if (tg.isVersionAtLeast('7.7')) tg.disableVerticalSwipes();
    tg.BackButton.onClick(goBack);
    if (tg.isVersionAtLeast('8.0')) {
      tg.onEvent('fullscreenChanged', syncFullscreenClass);
      tg.onEvent('fullscreenFailed', (e) => console.warn('fullscreen failed', e?.error));
      syncFullscreenClass();
    }
  }
  let loaded;
  try {
    loaded = await loadState();
  } catch (e) {
    if (e instanceof CloudLoadError) { renderCloudError(e.local, e.reason); return; }
    throw e;
  }
  start(loaded);
}

// Хмара Telegram не віддала дані: пропонуємо спробувати ще раз або (якщо на цьому
// пристрої є своя копія) продовжити без синхронізації.
function renderCloudError(local, reason) {
  const hasLocal = Boolean(local && Array.isArray(local.decks));
  const corrupt = reason === 'corrupt';
  app.innerHTML = `
    <div class="done">
      <div class="done-emoji">☁️</div>
      <h1>${corrupt ? 'Дані в хмарі пошкоджені' : 'Не вдалося завантажити дані'}</h1>
      <p class="hint">${corrupt
        ? 'Збережену копію в хмарі Telegram не вдалося прочитати, а на цьому телефоні своєї копії немає.'
        : 'Хмара Telegram не відповідає. Перевір інтернет і спробуй ще раз.'}</p>
      <button class="btn primary lg block" id="retry-load">Спробувати знову</button>
      ${hasLocal ? `
        <button class="btn secondary block" id="offline-load">Продовжити без синхронізації</button>
        <p class="hint">Зміни збережуться на цьому телефоні й потраплять у хмару під час наступного запуску.</p>` : ''}
      ${corrupt && !hasLocal ? `
        <button class="btn danger block" id="fresh-start">Почати з нуля</button>
        <p class="hint">Якщо маєш резервну копію, її можна буде відновити в Профіль → Резервна копія.</p>` : ''}
      <p class="hint" style="opacity:.6;font-size:12px">Код: ${esc(reason || 'error')}</p>
    </div>`;
  document.getElementById('retry-load').onclick = () => location.reload();
  document.getElementById('offline-load')?.addEventListener('click', () => { goOffline(); start(local); });
  document.getElementById('fresh-start')?.addEventListener('click', () => start(null));
}

function start(loaded) {
  const oldVersion = loaded?.v;
  state = normalize(loaded);
  if (!state) {
    state = normalize({ v: 2, decks: [makeSeedDeck()] });
    persist();
  } else if (oldVersion !== 2) {
    persist(); // міграція зі старої версії
  }
  applyTheme();
  applyFullscreen();
  render();
  // Повідомити боту свіжий підсумок і дізнатися актуальні налаштування нагадувань
  // (їх можна змінити й у чаті з ботом через /remind).
  syncNow(state).then((resp) => {
    if (!resp?.remind) return;
    state.settings.remind = resp.remind;
    saveState(state);
    if (cur().name === 'settings') render();
  });
}

// Модулі завантажились — запобіжник з index.html більше не потрібен; власні помилки
// запуску показуємо самі, щоб не залишати вічне «Завантаження…».
clearTimeout(window.__cbBoot);
init().catch((e) => {
  console.error('start failed', e);
  window.__cbShowBootError?.('Під час запуску сталася помилка. Спробуй ще раз.');
});
