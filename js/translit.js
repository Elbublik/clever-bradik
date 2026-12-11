// Транскрипція польської українськими літерами з наголосом.
// Польська читається за правилами, тому обходимось без словника:
//   sz→ш, cz→ч, szcz→щ, rz→ж (після p/t/k/ch/f → ш), ch/h→х, g→ґ, w→в, y→и, ó→у,
//   ł→в перед голосним / ў в інших місцях,
//   ś→сь, ź→зь, ć→чь, ń→нь, dź→дзь, dż→дж, ą/ę → он/ен (ом/ем перед b/p),
//   «i» після приголосного перед голосним лише пом'якшує: nie→нє, się→сє, cie→че.
// Наголос у польській майже завжди на передостанньому складі — позначаємо його знаком ́.

const SOFT_CONS = 'bcdfghklmnprstwzv';
const PLAIN = {
  b: 'б', c: 'ц', d: 'д', f: 'ф', g: 'ґ', h: 'х', k: 'к', l: 'л', m: 'м', n: 'н',
  p: 'п', r: 'р', s: 'с', t: 'т', w: 'в', z: 'з', v: 'в', x: 'кс', q: 'к',
  ł: 'ў', ż: 'ж', ź: 'зь', ś: 'сь', ć: 'чь', ń: 'нь',
};
const UK_VOWELS = /[аеєиіїоуюя]/g;
const STRESS = '́';

// Хвіст носового голосного: перед b/p — «м», у кінці слова ę → нічого, ą → «н».
function nasalTail(ch, next) {
  if (!next) return ch === 'ą' ? 'н' : '';
  return 'bp'.includes(next) ? 'м' : 'н';
}

function hardVowel(ch, next) {
  switch (ch) {
    case 'a': return 'а';
    case 'e': return 'е';
    case 'i': return 'і';
    case 'o': return 'о';
    case 'u': case 'ó': return 'у';
    case 'y': return 'и';
    case 'ą': return 'о' + nasalTail(ch, next);
    case 'ę': return 'е' + nasalTail(ch, next);
    default: return ch;
  }
}

// Голосний після м'якого приголосного (на місці «i» + голосний або після l).
function softVowel(ch, next) {
  switch (ch) {
    case 'a': return 'я';
    case 'e': return 'є';
    case 'o': return 'ьо';
    case 'u': case 'ó': return 'ю';
    case 'ą': return 'ьо' + nasalTail(ch, next);
    case 'ę': return 'є' + nasalTail(ch, next);
    default: return hardVowel(ch, next);
  }
}

const isVowel = (ch) => Boolean(ch) && 'aąeęioóuy'.includes(ch);

function translitWord(word) {
  const s = word.toLowerCase();
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    const rest = s.slice(i);
    const prev = s[i - 1];

    if (rest.startsWith('szcz')) { out += 'щ'; i += 4; continue; }
    if (rest.startsWith('ch')) { out += 'х'; i += 2; continue; }
    if (rest.startsWith('cz')) { out += 'ч'; i += 2; continue; }
    if (rest.startsWith('sz')) { out += 'ш'; i += 2; continue; }
    if (rest.startsWith('rz')) {
      const voiceless = (prev && 'ptkf'.includes(prev)) || s.slice(i - 2, i) === 'ch';
      out += voiceless ? 'ш' : 'ж';
      i += 2;
      continue;
    }
    if (rest.startsWith('dż')) { out += 'дж'; i += 2; continue; }
    if (rest.startsWith('dź')) { out += 'дзь'; i += 2; continue; }
    // ś перед ć/ci звучить ближче до «ш»: cześć → чешчь, ściana → шчяна
    if (ch === 'ś' && (s[i + 1] === 'ć' || rest.startsWith('ści'))) { out += 'ш'; i += 1; continue; }
    if (rest.startsWith('ść')) { out += 'шчь'; i += 2; continue; }

    // Приголосний + i: перед голосним «i» лише пом'якшує, інакше це звук [і].
    let cons = null;
    let len = 0;
    if (rest.startsWith('dzi')) { cons = 'дз'; len = 2; }
    else if (rest.startsWith('dz')) { out += 'дз'; i += 2; continue; }
    else if (SOFT_CONS.includes(ch) && s[i + 1] === 'i') { cons = ch; len = 1; }
    if (cons) {
      const v = s[i + len + 1];
      const base = cons === 'дз' ? 'дз' : cons === 'c' ? 'ч' : PLAIN[cons];
      if (isVowel(v) && v !== 'i' && v !== 'y') {
        out += base + (cons === 'c' ? hardVowel(v, s[i + len + 2]) : softVowel(v, s[i + len + 2]));
        i += len + 2;
      } else {
        out += base + 'і';
        i += len + 1;
      }
      continue;
    }

    if (ch === 'j') {
      const v = s[i + 1];
      const next = s[i + 2];
      const map = { a: 'я', e: 'є', u: 'ю', ó: 'ю', i: 'ї', o: 'йо', ą: 'йо' + nasalTail('ą', next), ę: 'є' + nasalTail('ę', next) };
      if (v && map[v]) { out += map[v]; i += 2; } else { out += 'й'; i += 1; }
      continue;
    }

    if (ch === 'l') {
      const v = s[i + 1];
      if (v === 'e') { out += 'ле'; i += 2; continue; }
      if (v === 'y') { out += 'ли'; i += 2; continue; }
      if (isVowel(v)) { out += 'л' + softVowel(v, s[i + 2]); i += 2; continue; }
      out += 'ль';
      i += 1;
      continue;
    }

    // «i» після голосного читається як «ї»: Ukrainy → Украї́ни
    if (ch === 'i' && isVowel(prev)) { out += 'ї'; i += 1; continue; }
    if (isVowel(ch)) { out += hardVowel(ch, s[i + 1]); i += 1; continue; }
    // ł перед голосним звучить як англійське w — найближче «в»: łóżko → ву́жко, mało → ма́во
    if (ch === 'ł' && isVowel(s[i + 1])) { out += 'в'; i += 1; continue; }
    out += PLAIN[ch] ?? ch;
    i += 1;
  }

  // Наголос на передостанньому складі (для слів з 2+ складами).
  const vowels = [...out.matchAll(UK_VOWELS)];
  if (vowels.length >= 2) {
    const pos = vowels[vowels.length - 2].index + 1;
    out = out.slice(0, pos) + STRESS + out.slice(pos);
  }
  if (word[0] !== s[0]) out = out[0].toUpperCase() + out.slice(1);
  return out;
}

export function plToUk(text) {
  return String(text ?? '').replace(/\p{L}+/gu, translitWord);
}
