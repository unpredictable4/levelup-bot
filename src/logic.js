// Чистая игровая логика: без сети и базы, поэтому легко тестируется.

export const TZ_OFFSET_MIN = 5 * 60; // Ташкент, UTC+5, без перехода на летнее время
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// ---------- Время ----------

// Локальная (ташкентская) дата-время из UTC-миллисекунд
export function toLocal(ms) {
  const d = new Date(ms + TZ_OFFSET_MIN * MIN);
  return {
    y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(),
    hh: d.getUTCHours(), mm: d.getUTCMinutes(), dow: d.getUTCDay(), // 0 = воскресенье
  };
}

// UTC-миллисекунды из локальных компонентов
export function fromLocal(y, m, d, hh = 0, mm = 0) {
  return Date.UTC(y, m - 1, d, hh, mm) - TZ_OFFSET_MIN * MIN;
}

export function dayKey(ms) {
  const l = toLocal(ms);
  return `${l.y}-${String(l.m).padStart(2, '0')}-${String(l.d).padStart(2, '0')}`;
}

// Номер недели: понедельник 00:00 по Ташкенту — начало
export function weekKey(ms) {
  const l = toLocal(ms);
  const localMidnight = fromLocal(l.y, l.m, l.d);
  const sinceMonday = (l.dow + 6) % 7;
  const monday = localMidnight - sinceMonday * DAY;
  return dayKey(monday);
}

export function weekEndsAt(ms) {
  const wk = weekKey(ms).split('-').map(Number);
  return fromLocal(wk[0], wk[1], wk[2]) + 7 * DAY;
}

export function fmtTime(ms) {
  const l = toLocal(ms);
  return `${String(l.hh).padStart(2, '0')}:${String(l.mm).padStart(2, '0')}`;
}

// ---------- Уровни и ранги ----------

export function xpForNext(level) {
  return Math.round(160 + 3 * Math.pow(level, 1.1));
}

export const MAX_LEVEL = 200;

export function levelFromXp(totalXp) {
  let level = 1;
  let rest = Math.max(0, Math.floor(totalXp));
  while (level < MAX_LEVEL && rest >= xpForNext(level)) {
    rest -= xpForNext(level);
    level += 1;
  }
  const need = level < MAX_LEVEL ? xpForNext(level) : 0;
  return { level, into: rest, need };
}

export const RANKS = [
  { from: 1, code: 'E' }, { from: 10, code: 'D' }, { from: 20, code: 'C' },
  { from: 50, code: 'B' }, { from: 100, code: 'A' }, { from: 150, code: 'S' }, { from: 200, code: 'M' },
];

export function rankFor(level) {
  let r = RANKS[0];
  for (const x of RANKS) if (level >= x.from) r = x;
  return r.code;
}

// ---------- Квесты ----------

// base — норма на 1 уровне, max — к какому уровню и до какого значения растёт
export const QUESTS = [
  { id: 'push', unit: 'reps', base: 20, max: 100, maxAt: 40, xp: 40, unlock: 1 },
  { id: 'squat', unit: 'reps', base: 30, max: 100, maxAt: 40, xp: 40, unlock: 1 },
  { id: 'read', unit: 'pages', base: 2, max: 20, maxAt: 60, xp: 30, unlock: 1 },
  { id: 'words', unit: 'words', base: 3, max: 10, maxAt: 40, xp: 25, unlock: 1 },
  { id: 'water', unit: 'glasses', base: 8, max: 8, maxAt: 1, xp: 20, unlock: 1 },
  { id: 'speech', unit: 'min', base: 2, max: 10, maxAt: 60, xp: 30, unlock: 5 },
  { id: 'run', unit: 'km', base: 1, max: 5, maxAt: 80, xp: 40, unlock: 10 },
];

export function questsFor(level) {
  return QUESTS.filter(q => level >= q.unlock).map(q => {
    const t = q.maxAt <= 1 ? 1 : Math.min(1, (level - 1) / (q.maxAt - 1));
    const amount = Math.round(q.base + (q.max - q.base) * t);
    return { ...q, amount };
  });
}

// Серия: +5% за каждый день подряд, максимум ×1,5
export function streakMultiplier(streak) {
  return Math.min(1.5, 1 + 0.05 * Math.max(0, streak));
}

export const STREAK_MIN_QUESTS = 3; // день засчитывается в серию при 3+ квестах

// ---------- Защита от накрутки ----------

export const LIMITS = {
  ownTaskXpPerDay: 5,      // свои напоминания с XP в день
  ownTaskXp: 15,
  minLeadMs: 1 * HOUR,     // задачу нужно создать минимум за час
  windowMs: 30 * MIN,      // отметить можно в окне ±30 минут
  ownTaskPerHour: 2,       // свои задачи с XP — не больше 2 в час
  undoMs: 15 * 1000,       // отменить квест можно 15 секунд (в приложении кнопка висит 5)
  freeRepeating: 5,
  voicePerDay: 20,
};

// Даёт ли выполненное напоминание XP
export function reminderXpAllowed(rem, nowMs, ownXpToday, ownThisHour = 0) {
  if (rem.xp_awarded || rem.no_xp) return { ok: false, why: 'already' };
  if (ownXpToday >= LIMITS.ownTaskXpPerDay) return { ok: false, why: 'limit' };
  if (ownThisHour >= LIMITS.ownTaskPerHour) return { ok: false, why: 'hour' };
  if (rem.due_at - rem.created_at < LIMITS.minLeadMs) return { ok: false, why: 'lead' };
  if (Math.abs(nowMs - rem.due_at) > LIMITS.windowMs) return { ok: false, why: 'window' };
  return { ok: true };
}

// ---------- Короткий текст напоминания ----------
// Эмодзи по типу дела и чистка «что нужно / kerak» — запасной путь, если AI недоступен.
const EMOJI = [
  [/(позвон|звонок|созвон|qo'ng'iroq|qongiroq|telefon qil|call)/i, '📞'],
  [/(купи|покуп|магазин|продукт|sotib ol|xarid|bozor|do'kon)/i, '🛒'],
  [/(пробеж|бег|yugur|run)/i, '🏃'],
  [/(зал|трениров|спорт|отжим|присед|sport|zal|mashq|trenir)/i, '🏋️'],
  [/(чита|книг|kitob|o'qi)/i, '📚'],
  [/(встреч|uchrashuv|majlis|yig'ilish|митинг|meeting)/i, '🤝'],
  [/(врач|доктор|лекарств|таблет|doktor|shifokor|dori)/i, '💊'],
  [/(вод[аыу]|suv)/i, '💧'],
  [/(оплат|заплат|плат[её]ж|счёт|кредит|to'la|tola|kredit|pul)/i, '💳'],
  [/(урок|учеб|курс|английск|экзамен|dars|kurs|ingliz|imtihon)/i, '🎓'],
  [/(день рожден|tug'ilgan kun|tugilgan kun)/i, '🎂'],
  [/(намаз|namoz)/i, '🕌'],
  [/(спать|сон|uxla)/i, '😴'],
  [/(обед|ужин|завтрак|ед[ау]|ovqat|nonushta|tushlik|kechki ovqat)/i, '🍽️'],
  [/(монтаж|montaj|видео|video|съёмк|съемк|s'yomka)/i, '🎬'],
  [/(почт|письм|email|xat)/i, '✉️'],
];
export const hasEmoji = s => /^\p{Extended_Pictographic}/u.test(String(s || '').trim());
export function emojiFor(text) {
  for (const [re, e] of EMOJI) if (re.test(text)) return e;
  return '⏰';
}
export function tidyTitle(text) {
  let t = String(text || '').trim()
    .replace(/^(?:(?:что|чтобы|мне|нам|нужно|надо|необходимо|не\s+забыть(?:\s+бы)?|бы)\s+)+/i, '')
    .replace(/\s+(?:kerakligini|kerak(?:ligi)?|lozim)$/i, '')
    .replace(/ishim(?=\s|$)/i, 'ish')
    .replace(/\s+/g, ' ').trim();
  if (!t) t = String(text || '').trim();
  t = t.charAt(0).toUpperCase() + t.slice(1);
  return hasEmoji(t) ? t : `${emojiFor(t)} ${t}`;
}

// ---------- Сезоны ----------
// Сезон 1 — с 15 декабря 2026 до 1 апреля 2027 (Ташкент). Дальше — по кварталам: апр–июн (2), июл–сен (3)...
const SEASON1 = { start: fromLocal(2026, 12, 15), end: fromLocal(2027, 4, 1) };
export const SEASON_NAMES = {
  uz: ['Qish', 'Bahor', 'Yoz', 'Kuz'], ru: ['Зима', 'Весна', 'Лето', 'Осень'],
};
export function seasonFor(ms) {
  if (ms < SEASON1.end) return { id: 1, start: SEASON1.start, end: SEASON1.end, q: 0 };
  const l = toLocal(ms);
  const qIndex = (l.y - 2027) * 4 + Math.floor((l.m - 1) / 3) - 1; // апр-июн 2027 → 0
  const startM = Math.floor((l.m - 1) / 3) * 3 + 1;
  const start = fromLocal(l.y, startM, 1);
  const end = startM === 10 ? fromLocal(l.y + 1, 1, 1) : fromLocal(l.y, startM + 3, 1);
  return { id: 2 + qIndex, start, end, q: Math.floor((l.m - 1) / 3) };
}
export const seasonName = (lang, id) => {
  if (!(id >= 1)) return "—";
  const s = id === 1 ? { q: 0, y: 2027 } : { q: (id - 2 + 1) % 4, y: 2027 + Math.floor((id - 2 + 1) / 4) };
  return `${(SEASON_NAMES[lang] || SEASON_NAMES.ru)[s.q]} ${s.y}`;
};

// ---------- Питомец ----------

export const PET = { questFood: 20, ownFood: 10, decayPerDay: 30, colors: ['orange', 'blue', 'violet', 'pink', 'yellow', 'white'], defaultName: 'Uchqun' };

// Сытость сейчас: хранится значение и время, падает на 30% в сутки
export function petFood(user, nowMs) {
  const base = Number.isFinite(user.pet_food) ? user.pet_food : 60;
  const at = user.pet_food_at || nowMs;
  return Math.max(0, Math.min(100, Math.round(base - PET.decayPerDay * (nowMs - at) / DAY)));
}
export function petMood(food) {
  return food >= 80 ? 'happy' : food >= 40 ? 'normal' : 'hungry';
}

// ---------- Тихие часы ----------
export const QUIET = { from: 23, to: 7 };
export function isQuiet(nowMs) {
  const h = toLocal(nowMs).hh;
  return h >= QUIET.from || h < QUIET.to;
}

// ---------- Повторы ----------

export function nextOccurrence(dueMs, repeat) {
  if (repeat === 'daily') return dueMs + DAY;
  if (repeat === 'weekly') return dueMs + 7 * DAY;
  if (repeat === 'weekdays') {
    let t = dueMs + DAY;
    while ([0, 6].includes(toLocal(t).dow)) t += DAY;
    return t;
  }
  return null;
}

// ---------- Разбор фразы без AI ----------
// Возвращает { text, date:{y,m,d}|null, hh|null, mm, ambiguous, dayPart, repeat, intent, wd, dirty }
//   intent — во фразе есть признаки напоминания (eslat/напомни, день, время суток, повтор)
//   wd — дата из дня недели (если время уже прошло сегодня — переносим на неделю)
//   dirty — в тексте остались слова про время: стоит дочистить через AI

const DAYPART = {
  morning: /(ertalab|tongda|tong\s|утр|утром)/i,
  day: /(kunduz|tush(dan)?\s*keyin|днём|днем|после обеда|дня)/i,
  evening: /(kechqurun|kechki|kech\s|вечер|кечкурун)/i,
  night: /(tunda|kechasi|ночи|ночью)/i,
};

// Граница слова, понимающая кириллицу и узбекскую латиницу
const B = (body, flags = 'iu') => new RegExp(`(?<![\\p{L}\\p{N}'ʻ’])(?:${body})(?![\\p{L}\\p{N}])`, flags);
const G = body => B(body, 'giu');

const NUM_UZ = [["o'n ikki|on ikki", 12], ["o'n bir|on bir", 11], ["o'n|on", 10], ["to'qqiz|toqqiz", 9], ['sakkiz', 8], ['yetti', 7],
  ['olti', 6], ['besh', 5], ["to'rt|tort", 4], ['uch', 3], ['ikki', 2], ['bir', 1]];
const NUM_RU = [['двенадцат[иь]', 12], ['одиннадцат[иь]', 11], ['десят[иь]', 10], ['девят[иь]', 9], ['восьм[иь]|восемь', 8], ['сем[иь]', 7],
  ['шест[иь]', 6], ['пят[иь]', 5], ['четыр[её]х|четыре', 4], ['тр[её]х|три', 3], ['двух|два|две', 2], ['одн(?:ого|ой|у)|один', 1],
  ['тридцат[иь]', 30], ['двадцат[иь]', 20], ['пятнадцат[иь]', 15], ['сорок', 40]];
const ORD_RU = { 'первого': 1, 'второго': 2, 'третьего': 3, 'четв[её]ртого': 4, 'пятого': 5, 'шестого': 6, 'седьмого': 7,
  'восьмого': 8, 'девятого': 9, 'десятого': 10, 'одиннадцатого': 11, 'двенадцатого': 12 };
const WEEKDAYS = [
  ['yakshanba|воскресень[ея]', 0], ['dushanba|понедельник[а]?', 1], ['seshanba|вторник[а]?', 2], ['chorshanba|сред[уаы]', 3],
  ['payshanba|четверг[а]?', 4], ['juma|пятниц[уаы]', 5], ['shanba|суббот[уаы]', 6],
];
const UZ_SUF = '(?:ga|da|si|kuni)?';

// Числа словами → цифры, но только рядом со словами про время (чтобы «bir kitob» не стал «1 kitob»)
function wordsToDigits(s) {
  const ctxAfter = '(?=\\s*(?:da|ga|yarim|soat|daqiqa|minut|минут|час|утра|вечера|дня|ночи|ertalab|kechqurun|kechasi)|da\\b|ga\\b|yarim)';
  for (const [w, n] of NUM_UZ) {
    s = s.replace(new RegExp(`(?<![\\p{L}'ʻ’])(${w})(da|ga|larda)?(?![\\p{L}'ʻ’])`, 'giu'), (m, word, suf, off, str) => {
      const after = str.slice(off + m.length);
      const before = str.slice(0, off);
      if (suf || /^\s*(da|ga|soat|daqiqa|minut|yarim|ertalab|kechqurun|kechasi)(?![\p{L}])/iu.test(after) || /(soat|soat\s)\s*$/i.test(before)) return `${n}${suf || ''}`;
      return m;
    });
  }
  for (const [w, n] of NUM_RU) {
    s = s.replace(new RegExp(`(?<![\\p{L}])(${w})(?![\\p{L}])`, 'giu'), (m, word, off, str) => {
      const after = str.slice(off + m.length), before = str.slice(0, off);
      if (/^\s*(минут|час|утра|вечера|дня|ночи)/i.test(after) || /(в|во|через|at)\s*$/i.test(before)) return String(n);
      return m;
    });
  }
  return s;
}

export function parseFallback(input, nowMs) {
  const raw = String(input || '').replace(/[ʻ’`]/g, "'");
  let s = ' ' + wordsToDigits(raw.toLowerCase().replace(/[,!?]/g, ' ')) + ' ';
  const now = toLocal(nowMs);
  let intent = /(eslat|напомн|remind)/i.test(s);

  // Повтор
  let repeat = 'none';
  if (/(har kuni|каждый день|ежедневно)/i.test(s)) repeat = 'daily';
  else if (/(ish kunlari|по будням)/i.test(s)) repeat = 'weekdays';
  else if (/(har hafta|каждую неделю|еженедельно)/i.test(s)) repeat = 'weekly';
  if (repeat !== 'none') intent = true;

  // Относительное время: «через 30 минут», «yarim soatdan keyin»
  let rel = null;
  const r1 = s.match(B('через\\s+(?:(\\d{1,3})\\s*)?(минут[уы]?|мин|час(?:а|ов)?)'));
  const r2 = s.match(B('через\\s+(полчаса|полтора\\s+часа)'));
  const r3 = s.match(B("(\\d{1,3}|yarim)\\s*(soat|daqiqa|minut)dan\\s*(?:keyin|so'ng|song)"));
  if (r2) rel = r2[1].startsWith('пол') && r2[1] === 'полчаса' ? 30 : 90;
  else if (r1) rel = (r1[1] ? +r1[1] : 1) * (r1[2].startsWith('мин') ? 1 : 60);
  else if (r3) rel = (r3[1] === 'yarim' ? 0.5 : +r3[1]) * (r3[2] === 'soat' ? 60 : 1);

  let dayShift = null, wd = false;
  if (B('indinga|indin|послезавтра').test(s)) dayShift = 2;
  else if (B('ertaga|ertangi|завтра').test(s)) dayShift = 1;
  else if (B('bugun|сегодня').test(s)) dayShift = 0;
  else {
    for (const [w, dow] of WEEKDAYS) {
      if (B(`(?:${w})${UZ_SUF}`).test(s)) { dayShift = (dow - now.dow + 7) % 7; wd = true; break; }
    }
  }
  if (dayShift !== null) intent = true;

  let hh = null, mm = 0, explicitMinutes = false;
  const hm = s.match(/(\d{1,2})[:.](\d{2})/);
  const half = s.match(B('(?:soat\\s*)?(\\d{1,2})\\s*yarim(?:da|ga)?'));
  const pol = s.match(B(`пол(${Object.keys(ORD_RU).join('|')})`));
  const noonUz = B('tush\\s*payti(?:da)?|tushda').test(s), midnightUz = B('yarim\\s*tun(?:da)?').test(s);
  const noonRu = B('в\\s+полдень|полдень').test(s), midnightRu = B('в\\s+полночь|полночь').test(s);
  const soat = s.match(B('(?:soat|в|во|at)\\s*(\\d{1,2})(?![\\d:.])'));
  const bare = s.match(B('(\\d{1,2})\\s*(?:da|ga|часов|часа|час)'));
  const withPart = s.match(B('(\\d{1,2})\\s*(?:утра|вечера|дня|ночи)'));
  const chasPart = s.match(B('в\\s+час\\s+(дня|ночи)'));
  if (rel === null) {
    if (hm) { hh = +hm[1]; mm = +hm[2]; explicitMinutes = true; }
    else if (half) { hh = +half[1]; mm = 30; }
    else if (pol) { const n = Object.entries(ORD_RU).find(([k]) => new RegExp(`^${k}$`).test(pol[1]))[1]; hh = n === 1 ? 12 : n - 1; mm = 30; }
    else if (noonUz || noonRu) { hh = 12; explicitMinutes = true; }
    else if (midnightUz || midnightRu) { hh = 0; explicitMinutes = true; }
    else if (chasPart) { hh = chasPart[1] === 'дня' ? 13 : 1; explicitMinutes = true; }
    else if (withPart) hh = +withPart[1];
    else if (soat) hh = +soat[1];
    else if (bare) hh = +bare[1];
    if (hh !== null && (hh > 23 || mm > 59)) { hh = null; mm = 0; }
  }

  let dayPart = null;
  for (const [k, re] of Object.entries(DAYPART)) if (re.test(s)) { dayPart = k; break; }
  if (dayPart) intent = true;

  let ambiguous = false;
  if (hh !== null && !explicitMinutes && hh <= 12) {
    if (dayPart === 'day' || dayPart === 'evening') { if (hh < 12) hh += 12; }
    else if (dayPart === 'night') { if (hh === 12) hh = 0; else if (hh >= 8) hh += 12; }
    else if (dayPart === 'morning') { /* как есть */ }
    else if (hh >= 1 && hh <= 11) ambiguous = true;
  } else if (hh !== null && explicitMinutes && hh < 12 && (dayPart === 'evening' || dayPart === 'day')) {
    hh += 12; // «kechqurun 7:30»
  }
  if (hh !== null || rel !== null) intent = true;

  // Текст задачи: убираем всё про время и служебные слова
  let text = (' ' + wordsToDigits(raw.replace(/[,!?]/g, ' ')) + ' ')
    .replace(G("eslatib\\s*qo'?y(?:ing)?|eslatib|eslatma|eslat(?:ing)?|напомни(?:ть)?(?:\\s+мне)?|напоминание|remind\\s+me"), ' ')
    .replace(G('через\\s+(?:\\d{1,3}\\s*)?(?:минут[уы]?|мин|час(?:а|ов)?|полчаса|полтора\\s+часа)'), ' ')
    .replace(G("(?:\\d{1,3}|yarim)\\s*(?:soat|daqiqa|minut)dan\\s*(?:keyin|so'ng|song)"), ' ')
    .replace(G('indinga|indin|ertaga|ertangi|bugun|завтра|послезавтра|сегодня'), ' ')
    .replace(G(WEEKDAYS.map(([w]) => `(?:${w})${UZ_SUF}`).join('|')), ' ')
    .replace(G(`пол(?:${Object.keys(ORD_RU).join('|')})`), ' ')
    .replace(G('tush\\s*payti(?:da)?|tushda|yarim\\s*tun(?:da)?|полдень|полночь|в\\s+час\\s+(?:дня|ночи)'), ' ')
    .replace(/\d{1,2}[:.]\d{2}\s*(?:da|ga)?/g, ' ')
    .replace(G('(?:soat\\s*)?\\d{1,2}\\s*yarim(?:da|ga)?'), ' ')
    .replace(G('(?:(?:soat|в|во|at)\\s*)?\\d{1,2}\\s*(?:утра|вечера|дня|ночи|часов|часа|час)'), ' ')
    .replace(G('(?:soat|в|во|at)\\s*\\d{1,2}(?:\\s*(?:da|ga))?'), ' ')
    .replace(G('\\d{1,2}\\s*(?:da|ga)'), ' ')
    .replace(G('har\\s+kuni|каждый\\s+день|ежедневно|ish\\s+kunlari|по\\s+будням|har\\s+hafta|каждую\\s+неделю|еженедельно'), ' ')
    .replace(G('ertalab|tongda|kunduzi|tushdan\\s+keyin|kechqurun|kechki|kechasi|tunda|утром|днём|днем|вечером|ночью|после\\s+обеда'), ' ')
    .replace(G('soat|kuni|da'), ' ')
    .replace(/\s+/g, ' ').trim()
    .replace(/^(?:(?:в|во|на|at|и)\s+)+/i, '').replace(/(?:\s+(?:в|во|на|at|и))+$/i, '')
    .replace(/^[-–—:.,\s]+|[-–—:,\s]+$/g, '');
  // Если от текста ничего не осталось — оставляем исходную фразу
  if (!text) text = intent ? '' : raw.trim();
  else text = text.charAt(0).toUpperCase() + text.slice(1);
  const dirty = /\d|soat|daqiqa|минут|час/i.test(text);

  let date = null;
  if (rel !== null) {
    const due = nowMs + Math.round(rel) * 60000;
    const l = toLocal(due);
    date = { y: l.y, m: l.m, d: l.d }; hh = l.hh; mm = l.mm; ambiguous = false;
  } else if (dayShift !== null) {
    const base = fromLocal(now.y, now.m, now.d) + dayShift * DAY;
    const l = toLocal(base);
    date = { y: l.y, m: l.m, d: l.d };
  }
  return { text, date, hh, mm, ambiguous, dayPart, repeat, intent, wd: wd && rel === null, dirty, rel };
}

// Собирает итоговое время напоминания из разбора; если дата не указана — сегодня,
// а если это время уже прошло — завтра (с флагом movedToTomorrow)
export function resolveDue(parsed, nowMs) {
  if (parsed.hh === null || parsed.hh === undefined) return { due: null };
  const now = toLocal(nowMs);
  const date = parsed.date || { y: now.y, m: now.m, d: now.d };
  let due = fromLocal(date.y, date.m, date.d, parsed.hh, parsed.mm || 0);
  let movedToTomorrow = false;
  if (!parsed.date && due <= nowMs) { due += DAY; movedToTomorrow = true; }
  else if (parsed.wd && due <= nowMs) due += 7 * DAY; // «в понедельник» в понедельник вечером — через неделю
  return { due, movedToTomorrow };
}

export const LEAGUES = ['bronze', 'silver', 'gold', 'platinum', 'diamond', 'monarch'];
export const GROUP_SIZE = 30;
export const PROMOTE = 5;
export const DEMOTE = 5;
