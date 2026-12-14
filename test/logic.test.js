import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseFallback, resolveDue, toLocal, fromLocal, levelFromXp, xpForNext, rankFor, questsFor,
  reminderXpAllowed, nextOccurrence, weekKey, dayKey, streakMultiplier,
} from '../src/logic.js';

// 14 декабря 2026, 01:10 по Ташкенту (понедельник)
const NOW = fromLocal(2026, 12, 14, 1, 10);
const MIN = 60000, HOUR = 60 * MIN;

test('часовой пояс Ташкента', () => {
  const l = toLocal(NOW);
  assert.deepEqual([l.y, l.m, l.d, l.hh, l.mm, l.dow], [2026, 12, 14, 1, 10, 1]);
  assert.equal(weekKey(NOW), '2026-12-14');
  assert.equal(weekKey(fromLocal(2026, 12, 20, 23, 59)), '2026-12-14');
  assert.equal(weekKey(fromLocal(2026, 12, 21, 0, 0)), '2026-12-21');
});

test('фраза пользователя: «soat 3» — неоднозначно, завтра', () => {
  const p = parseFallback('Ertaga soat 3da onamga eslat telefon qilishni', NOW);
  assert.equal(p.hh, 3);
  assert.equal(p.ambiguous, true);
  assert.deepEqual(p.date, { y: 2026, m: 12, d: 15 });
  assert.match(p.text, /onamga/i);
  assert.doesNotMatch(p.text, /ertaga|soat|eslat/i);
});

test('русский с точным временем', () => {
  const p = parseFallback('завтра в 15:00 позвонить маме', NOW);
  assert.equal(p.hh, 15);
  assert.equal(p.ambiguous, false);
  assert.equal(p.text, 'Позвонить маме');
  const { due } = resolveDue(p, NOW);
  assert.equal(due, fromLocal(2026, 12, 15, 15, 0));
});

test('kechqurun = вечер, +12 часов', () => {
  const p = parseFallback('bugun kechqurun 8 da sport zal', NOW);
  assert.equal(p.hh, 20);
  assert.equal(p.ambiguous, false);
});

test('без даты и время прошло — переносится на завтра', () => {
  const at11 = fromLocal(2026, 12, 14, 11, 0);
  const p = parseFallback('soat 09:00 da dori ichish', at11);
  const r = resolveDue(p, at11);
  assert.equal(r.movedToTomorrow, true);
  assert.equal(r.due, fromLocal(2026, 12, 15, 9, 0));
});

test('без времени — hh = null (бот спросит)', () => {
  const p = parseFallback("ertaga onamga qo'ng'iroq", NOW);
  assert.equal(p.hh, null);
});

test('повтор каждый день', () => {
  assert.equal(parseFallback('каждый день в 21:00 читать', NOW).repeat, 'daily');
  assert.equal(parseFallback('har kuni soat 21:00 kitob', NOW).repeat, 'daily');
  const mon9 = fromLocal(2026, 12, 18, 9, 0); // пятница
  assert.equal(dayKey(nextOccurrence(mon9, 'weekdays')), '2026-12-21'); // через выходные — понедельник
});

test('кривая уровней', () => {
  assert.equal(levelFromXp(0).level, 1);
  assert.equal(levelFromXp(xpForNext(1)).level, 2);
  let total = 0; for (let l = 1; l < 10; l++) total += xpForNext(l);
  assert.equal(levelFromXp(total).level, 10);
  assert.ok(total / 220 <= 8, 'до 10 уровня примерно неделя');
  assert.equal(rankFor(1), 'E'); assert.equal(rankFor(10), 'D'); assert.equal(rankFor(150), 'S');
  assert.equal(levelFromXp(1e9).level, 200);
});

test('квесты растут с уровнем и открываются', () => {
  const q1 = questsFor(1), q40 = questsFor(40);
  assert.equal(q1.find(q => q.id === 'push').amount, 20);
  assert.equal(q40.find(q => q.id === 'push').amount, 100);
  assert.ok(!q1.find(q => q.id === 'run'));
  assert.ok(q40.find(q => q.id === 'run'));
  assert.equal(streakMultiplier(0), 1); assert.equal(streakMultiplier(30), 1.5);
});

test('защита от накрутки для своих задач', () => {
  const due = NOW + 2 * HOUR;
  const ok = { due_at: due, created_at: NOW, xp_awarded: false };
  assert.equal(reminderXpAllowed(ok, due + 5 * MIN, 0).ok, true);
  assert.equal(reminderXpAllowed({ ...ok, created_at: due - 10 * MIN }, due, 0).why, 'lead');
  assert.equal(reminderXpAllowed(ok, due + 45 * MIN, 0).why, 'window');
  assert.equal(reminderXpAllowed(ok, due, 5).why, 'limit');
  assert.equal(reminderXpAllowed({ ...ok, xp_awarded: true }, due, 0).why, 'already');
});
