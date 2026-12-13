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
  questsPerHour: 4,
  freeRepeating: 5,
  voicePerDay: 20,
};

// Даёт ли выполненное напоминание XP
export function reminderXpAllowed(rem, nowMs, ownXpToday) {
  if (rem.xp_awarded) return { ok: false, why: 'already' };
  if (ownXpToday >= LIMITS.ownTaskXpPerDay) return { ok: false, why: 'limit' };
  if (rem.due_at - rem.created_at < LIMITS.minLeadMs) return { ok: false, why: 'lead' };
  if (Math.abs(nowMs - rem.due_at) > LIMITS.windowMs) return { ok: false, why: 'window' };
  return { ok: true };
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

// ---------- Разбор фразы без AI (запасной вариант) ----------
// Возвращает { text, date:{y,m,d}|null, hh|null, mm, ambiguous, dayPart, repeat }

const DAYPART = {
  morning: /(ertalab|tong|утр|утром)/i,
  day: /(kunduz|tush(dan)?\s*keyin|днём|днем|после обеда|дня)/i,
  evening: /(kechqurun|kech|вечер|кечкурун)/i,
  night: /(tun|kechasi|ночи|ночью)/i,
};

// Граница слова, понимающая кириллицу и узбекскую латиницу
const B = (body, flags = 'iu') => new RegExp(`(?<![\\p{L}\\p{N}'])(?:${body})(?![\\p{L}\\p{N}])`, flags);

export function parseFallback(input, nowMs) {
  const s = ' ' + input.toLowerCase().replace(/[,!?]/g, ' ') + ' ';
  const now = toLocal(nowMs);
  let dayShift = null;
  if (B('indinga|indin|послезавтра').test(s)) dayShift = 2;
  else if (B('ertaga|ertangi|завтра').test(s)) dayShift = 1;
  else if (B('bugun|сегодня').test(s)) dayShift = 0;

  let hh = null, mm = 0, explicitMinutes = false, oneDigit = false;
  const hm = s.match(/(\d{1,2})[:.](\d{2})/);
  const soat = s.match(B('(?:soat|в|at)\\s*(\\d{1,2})(?![\\d:.])'));
  const bare = s.match(B('(\\d{1,2})\\s*(?:da|ga|часов|часа|час)'));
  if (hm) { hh = +hm[1]; mm = +hm[2]; explicitMinutes = true; oneDigit = hm[1].length === 1; }
  else if (soat) hh = +soat[1];
  else if (bare) hh = +bare[1];
  if (hh !== null && (hh > 23 || mm > 59)) { hh = null; mm = 0; }

  let dayPart = null;
  for (const [k, re] of Object.entries(DAYPART)) if (re.test(s)) { dayPart = k; break; }

  let ambiguous = false;
  if (hh !== null && hh <= 12) {
    if (dayPart === 'day' || dayPart === 'evening') { if (hh < 12) hh += 12; }
    else if (dayPart === 'night') { if (hh === 12) hh = 0; }
    else if (dayPart === 'morning') { /* как есть */ }
    else if (hh >= 1 && hh <= 11 && (!explicitMinutes || oneDigit)) ambiguous = true;
  }

  let repeat = 'none';
  if (/(har kuni|каждый день|ежедневно)/i.test(s)) repeat = 'daily';
  else if (/(ish kunlari|по будням)/i.test(s)) repeat = 'weekdays';
  else if (/(har hafta|каждую неделю|еженедельно)/i.test(s)) repeat = 'weekly';

  // Текст задачи: убираем служебные слова
  const G = body => B(body, 'giu');
  let text = input
    .replace(G('indinga|indin|ertaga|ertangi|bugun|завтра|послезавтра|сегодня'), ' ')
    .replace(G('(?:soat|в)\\s*\\d{1,2}(?:[:.]\\d{2})?\\s*(?:da|ga)?'), ' ')
    .replace(/\d{1,2}[:.]\d{2}\s*(da|ga)?/g, ' ')
    .replace(G('\\d{1,2}\\s*(?:da|ga|часов|часа|час)'), ' ')
    .replace(G("eslatib qo'y|eslatib|eslat|напомни мне|напомнить|напомни|har kuni|каждый день|ежедневно"), ' ')
    .replace(G('ertalab|kunduzi|kechqurun|kechasi|утром|днём|днем|вечером|ночью'), ' ')
    .replace(/\s+/g, ' ').trim();

  let date = null;
  if (dayShift !== null) {
    const base = fromLocal(now.y, now.m, now.d) + dayShift * DAY;
    const l = toLocal(base);
    date = { y: l.y, m: l.m, d: l.d };
  }
  return { text: text || input.trim(), date, hh, mm, ambiguous, dayPart, repeat };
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
  return { due, movedToTomorrow };
}

export const LEAGUES = ['bronze', 'silver', 'gold', 'platinum', 'diamond', 'monarch'];
export const GROUP_SIZE = 30;
export const PROMOTE = 5;
export const DEMOTE = 5;
