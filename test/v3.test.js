import test from 'node:test';
import assert from 'node:assert/strict';
import { tidyTitle, emojiFor, hasEmoji, seasonFor, seasonName, fromLocal, reminderXpAllowed } from '../src/logic.js';

test('короткий текст напоминания без AI', () => {
  assert.equal(tidyTitle('что нужно позвонить Сардору'), '📞 Позвонить Сардору');
  assert.equal(tidyTitle("Sardorga qo'ng'iroq qilishim kerak"), "📞 Sardorga qo'ng'iroq qilish");
  assert.equal(tidyTitle('не забыть бы купить молоко'), '🛒 Купить молоко');
  assert.equal(tidyTitle('🎂 Мама'), '🎂 Мама');
  assert.equal(emojiFor('kitob o\'qish'), '📚');
  assert.equal(hasEmoji('🏋️ Зал'), true);
});

test('сезоны: первый с 15 декабря до 1 апреля, дальше кварталы', () => {
  assert.equal(seasonFor(fromLocal(2026, 12, 20, 12)).id, 1);
  assert.equal(seasonFor(fromLocal(2027, 3, 31, 23)).id, 1);
  assert.equal(seasonFor(fromLocal(2027, 4, 1, 0)).id, 2);
  assert.equal(seasonFor(fromLocal(2027, 10, 5)).id, 4);
  assert.equal(seasonFor(fromLocal(2028, 1, 5)).id, 5);
  assert.equal(seasonName('ru', 1), 'Зима 2027');
  assert.equal(seasonName('ru', 2), 'Весна 2027');
  assert.equal(seasonName('uz', 4), 'Kuz 2027');
  assert.equal(seasonName('ru', 5), 'Зима 2028');
});

test('перенесённое выполненное напоминание не даёт XP второй раз', () => {
  const now = Date.now();
  const rem = { due_at: now, created_at: now - 2 * 3600000, xp_awarded: false, no_xp: 1 };
  assert.equal(reminderXpAllowed(rem, now, 0, 0).ok, false);
});
