import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFallback, resolveDue, fromLocal, fmtTime, dayKey, reminderXpAllowed, petFood, petMood, isQuiet } from '../src/logic.js';

// Понедельник 14 декабря 2026, 12:52 по Ташкенту
const NOW = fromLocal(2026, 12, 14, 12, 52);
const at = p => { const r = resolveDue(p, NOW); return r.due ? `${dayKey(r.due).slice(5)} ${fmtTime(r.due)}` : null; };

// [фраза, ожидаемый текст, ожидаемое время "MM-DD HH:MM" или null, спросить ли утро/вечер, заметка ли]
const CASES = [
  ['ertalab soat 5 da yugurish', 'Yugurish', '12-15 05:00', false],
  ['kechqurun soat 5 da kitob', 'Kitob', '12-14 17:00', false],
  ['5 утра пробежка', 'Пробежка', '12-15 05:00', false],
  ['в 5 вечера спортзал', 'Спортзал', '12-14 17:00', false],
  ['soat 11:12 da kitob', 'Kitob', '12-15 11:12', false],
  ['в 11:12 чтение', 'Чтение', '12-15 11:12', false],
  ['ertaga soat 3 da sport', 'Sport', '12-15 03:00', true],
  ['в 5 ночи будильник', 'Будильник', '12-15 05:00', false],
  ['kunduzi soat 2 da namoz', 'Namoz', '12-14 14:00', false],
  ['tushdan keyin 3 da uchrashuv', 'Uchrashuv', '12-14 15:00', false],
  ['в 17:00 зал', 'Зал', '12-14 17:00', false],
  ['besh da kechqurun yugurish', 'Yugurish', '12-14 17:00', false],
  ['kechasi 11 da uxlash', 'Uxlash', '12-14 23:00', false],
  ['в полночь выключить телефон', 'Выключить телефон', '12-15 00:00', false],
  ['через 30 минут выпить воду', 'Выпить воду', '12-14 13:22', false],
  ['yarim soatdan keyin suv ichish', 'Suv ichish', '12-14 13:22', false],
  ['2 soatdan keyin dars', 'Dars', '12-14 14:52', false],
  ['через час позвонить Алише', 'Позвонить Алише', '12-14 13:52', false],
  ['soat 8 yarimda zal', 'Zal', '12-15 08:30', true],
  ['в полдевятого зал', 'Зал', '12-15 08:30', true],
  ['в 8.30 зал', 'Зал', '12-15 08:30', false],
  ['dushanba kuni soat 7 da yugurish', 'Yugurish', '12-21 07:00', true],
  ['в понедельник в 7 утра бассейн', 'Бассейн', '12-21 07:00', false],
  ['har kuni ertalab 7 da yugurish', 'Yugurish', '12-15 07:00', false],
  ['каждый день в 22:00 чтение', 'Чтение', '12-14 22:00', false],
  ['ertalab 10 da kitob', 'Kitob', '12-15 10:00', false],
  ['ertaga ertalab 6 da yugurish', 'Yugurish', '12-15 06:00', false],
  ['indinga soat 18:00 da futbol', 'Futbol', '12-16 18:00', false],
  ['sakkizda kechqurun yugurish', 'Yugurish', '12-14 20:00', false],
  ['в восемь вечера тренировка', 'Тренировка', '12-14 20:00', false],
  ['soat 7 da kechqurun kitob', 'Kitob', '12-14 19:00', false],
  ['в полдень обед с Сардором', 'Обед с Сардором', '12-15 12:00', false],
  ['juma kuni soat 9 da kechqurun majlis', 'Majlis', '12-18 21:00', false],
  ['в пятницу в 18:30 кино', 'Кино', '12-18 18:30', false],
];

for (const [phrase, text, when, ask] of CASES) {
  test(`разбор: ${phrase}`, () => {
    const p = parseFallback(phrase, NOW);
    assert.equal(p.text, text);
    assert.equal(at(p), when);
    assert.equal(p.ambiguous, ask);
    assert.equal(p.intent, true);
  });
}

test('заметки: без времени и без «напомни»', () => {
  for (const s of ['Kitob nomi Atomic Habits', 'bir kitob olish kerak', 'идея: снять рилс про зал']) {
    const p = parseFallback(s, NOW);
    assert.equal(p.hh, null);
    assert.equal(p.intent, false, s);
  }
  const p = parseFallback('Напомни купить молоко', NOW);
  assert.equal(p.hh, null);
  assert.equal(p.intent, true);
  assert.equal(p.text, 'Купить молоко');
});

test('пустой текст после разбора — не выдумываем', () => {
  const p = parseFallback('soat 5 da', NOW);
  assert.equal(p.text, '');
});

test('свои задачи: не больше 2 с XP в час', () => {
  const due = NOW, rem = { due_at: due, created_at: due - 2 * 3600000, xp_awarded: false };
  assert.equal(reminderXpAllowed(rem, due, 0, 1).ok, true);
  assert.equal(reminderXpAllowed(rem, due, 0, 2).why, 'hour');
});

test('питомец: сытость падает на 30% в сутки', () => {
  const u = { pet_food: 90, pet_food_at: NOW };
  assert.equal(petFood(u, NOW), 90);
  assert.equal(petFood(u, NOW + 86400000), 60);
  assert.equal(petFood(u, NOW + 4 * 86400000), 0);
  assert.equal(petMood(85), 'happy');
  assert.equal(petMood(50), 'normal');
  assert.equal(petMood(10), 'hungry');
});

test('тихие часы 23–07', () => {
  assert.equal(isQuiet(fromLocal(2026, 12, 14, 23, 30)), true);
  assert.equal(isQuiet(fromLocal(2026, 12, 14, 6, 59)), true);
  assert.equal(isQuiet(fromLocal(2026, 12, 14, 7, 0)), false);
});
