// Игровые операции с базой: XP, квесты, серия, лига
import {
  levelFromXp, rankFor, questsFor, streakMultiplier, STREAK_MIN_QUESTS, LIMITS, PET, petFood, seasonFor,
  dayKey, weekKey, LEAGUES, GROUP_SIZE, PROMOTE, DEMOTE,
} from './logic.js';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

export async function getUser(db, id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
}

export function effectiveStreak(user, nowMs) {
  if (!user.streak_day) return 0;
  const today = dayKey(nowMs), yesterday = dayKey(nowMs - DAY);
  return user.streak_day === today || user.streak_day === yesterday ? user.streak : 0;
}

// Начислить XP (без очков лиги). Возвращает новый уровень, если он вырос.
export async function addXp(db, user, amount) {
  const before = levelFromXp(user.xp).level;
  const xp = user.xp + amount;
  const after = levelFromXp(xp).level;
  await db.prepare('UPDATE users SET xp = ?, level = ? WHERE id = ?').bind(xp, after, user.id).run();
  user.xp = xp; user.level = after;
  return after > before ? { level: after, rank: rankFor(after) } : null;
}

// Покормить (или забрать еду при отмене)
export async function feedPet(db, user, amount, nowMs) {
  const food = Math.max(0, Math.min(100, petFood(user, nowMs) + amount));
  await db.prepare('UPDATE users SET pet_food = ?, pet_food_at = ? WHERE id = ?').bind(food, nowMs, user.id).run();
  user.pet_food = food; user.pet_food_at = nowMs;
  return food;
}

// Участники группы лиги этой недели, отсортированные по очкам
export async function leagueGroup(db, user, nowMs) {
  const week = weekKey(nowMs);
  const { results } = await db.prepare(
    `SELECT u.id, COALESCE(u.nick, u.name) AS name, u.lang, CASE WHEN u.hide_photo = 1 THEN NULL ELSE u.photo_url END AS photo_url, u.level, u.pet_color, COALESCE(w.points, 0) AS points
       FROM users u LEFT JOIN week_points w ON w.user_id = u.id AND w.week = ?
      WHERE u.league = ? ORDER BY u.id`
  ).bind(week, user.league).all();
  const idx = results.findIndex(r => r.id === user.id);
  const g = Math.max(0, Math.floor(idx / GROUP_SIZE));
  const members = results.slice(g * GROUP_SIZE, (g + 1) * GROUP_SIZE);
  members.sort((a, b) => b.points - a.points || a.id - b.id);
  return members;
}

// Выполнить квест бота: проверки + XP + очки лиги + серия + обгоны
export async function completeQuest(db, user, questId, nowMs) {
  const quest = questsFor(user.level).find(q => q.id === questId);
  if (!quest) return { error: 'unknown' };
  const day = dayKey(nowMs);

  const done = await db.prepare('SELECT 1 FROM quest_log WHERE user_id = ? AND day = ? AND quest_id = ?')
    .bind(user.id, day, questId).first();
  if (done) return { error: 'already' };

  // Лимита в час у квестов бота нет: каждый засчитывается один раз в день, накрутить нечего.

  const before = await leagueGroup(db, user, nowMs);
  const rankBefore = before.findIndex(m => m.id === user.id);

  const xp = Math.round(quest.xp * streakMultiplier(effectiveStreak(user, nowMs)));
  await db.batch([
    db.prepare('INSERT INTO quest_log (user_id, day, quest_id, at, xp) VALUES (?, ?, ?, ?, ?)').bind(user.id, day, questId, nowMs, xp),
    db.prepare(`INSERT INTO week_points (user_id, week, points) VALUES (?, ?, ?)
                ON CONFLICT(user_id, week) DO UPDATE SET points = points + excluded.points`).bind(user.id, weekKey(nowMs), xp),
    db.prepare(`INSERT INTO season_points (user_id, season, points) VALUES (?, ?, ?)
                ON CONFLICT(user_id, season) DO UPDATE SET points = points + excluded.points`).bind(user.id, seasonFor(nowMs).id, xp),
  ]);
  const levelUp = await addXp(db, user, xp);
  await feedPet(db, user, PET.questFood, nowMs);

  // Серия: день засчитывается, когда выполнено 3+ квеста
  const { n } = await db.prepare('SELECT COUNT(*) AS n FROM quest_log WHERE user_id = ? AND day = ?').bind(user.id, day).first();
  let streakChanged = false;
  if (n >= STREAK_MIN_QUESTS && user.streak_day !== day) {
    const continues = user.streak_day === dayKey(nowMs - DAY);
    const prev = { s: user.streak, d: user.streak_day };
    user.streak = continues ? user.streak + 1 : 1;
    user.streak_day = day;
    await db.prepare('UPDATE users SET streak = ?, streak_day = ?, prev_streak = ?, prev_streak_day = ? WHERE id = ?')
      .bind(user.streak, day, prev.s, prev.d, user.id).run();
    streakChanged = true;
  }

  // Кого обогнали
  const after = await leagueGroup(db, user, nowMs);
  const rankAfter = after.findIndex(m => m.id === user.id);
  const passed = rankAfter < rankBefore ? before.slice(rankAfter, rankBefore).filter(m => m.id !== user.id && m.points > 0) : [];

  return { xp, quest, levelUp, streakChanged, streak: user.streak, passed, place: rankAfter + 1 };
}

// Отменить отмеченный квест. Обычный игрок — только в первые секунды после отметки; админ — в любое время дня.
export async function undoQuest(db, user, questId, nowMs, { force = false } = {}) {
  const day = dayKey(nowMs);
  const row = await db.prepare('SELECT at, xp FROM quest_log WHERE user_id = ? AND day = ? AND quest_id = ?').bind(user.id, day, questId).first();
  if (!row) return { error: 'not_done' };
  if (!force && nowMs - row.at > LIMITS.undoMs) return { error: 'late' };
  await db.batch([
    db.prepare('DELETE FROM quest_log WHERE user_id = ? AND day = ? AND quest_id = ?').bind(user.id, day, questId),
    db.prepare('UPDATE week_points SET points = MAX(0, points - ?) WHERE user_id = ? AND week = ?').bind(row.xp, user.id, weekKey(row.at)),
    db.prepare('UPDATE season_points SET points = MAX(0, points - ?) WHERE user_id = ? AND season = ?').bind(row.xp, user.id, seasonFor(row.at).id),
  ]);
  await addXp(db, user, -Math.min(row.xp, user.xp));
  await feedPet(db, user, -PET.questFood, nowMs);
  // Если из-за отмены квестов за день стало меньше 3 — серию за сегодня возвращаем назад
  const { n } = await db.prepare('SELECT COUNT(*) AS n FROM quest_log WHERE user_id = ? AND day = ?').bind(user.id, day).first();
  if (n < STREAK_MIN_QUESTS && user.streak_day === day) {
    user.streak = user.prev_streak ?? 0;
    user.streak_day = user.prev_streak_day ?? null;
    await db.prepare('UPDATE users SET streak = ?, streak_day = ? WHERE id = ?').bind(user.streak, user.streak_day, user.id).run();
  }
  return { ok: true, xp: row.xp };
}

export async function questsToday(db, user, nowMs) {
  const { results } = await db.prepare('SELECT quest_id FROM quest_log WHERE user_id = ? AND day = ?')
    .bind(user.id, dayKey(nowMs)).all();
  const done = new Set(results.map(r => r.quest_id));
  return questsFor(user.level).map(q => ({ ...q, done: done.has(q.id) }));
}

// Итоги недели: топ-5 вверх, последние 5 вниз (если в группе 10+ человек).
// Сначала считаем все изменения по снимку, потом применяем — чтобы поднятый не попал в обработку следующей лиги.
export async function weeklyRollover(db, finishedWeek, notify, nowMs = Date.now()) {
  const changes = [], winners = [];
  for (const league of LEAGUES) {
    const { results } = await db.prepare(
      `SELECT u.id, u.lang, COALESCE(w.points, 0) AS points FROM users u
         LEFT JOIN week_points w ON w.user_id = u.id AND w.week = ?
        WHERE u.league = ? ORDER BY u.id`
    ).bind(finishedWeek, league).all();
    const li = LEAGUES.indexOf(league);
    for (let g = 0; g * GROUP_SIZE < results.length; g++) {
      const members = results.slice(g * GROUP_SIZE, (g + 1) * GROUP_SIZE).sort((a, b) => b.points - a.points);
      if (members.length < 2) continue;
      if (members[0].points > 0) winners.push({ m: members[0], league });
      // В маленькой группе поднимаем меньше: треть участников, но не больше 5
      const upCount = Math.min(PROMOTE, Math.floor(members.length / 3));
      const up = li < LEAGUES.length - 1 ? members.slice(0, upCount).filter(m => m.points > 0) : [];
      const upIds = new Set(up.map(m => m.id));
      const down = li > 0 && members.length >= 10 ? members.slice(-DEMOTE).filter(m => !upIds.has(m.id)) : [];
      for (const m of up) changes.push({ m, to: LEAGUES[li + 1], kind: 'promoted' });
      for (const m of down) changes.push({ m, to: LEAGUES[li - 1], kind: 'demoted' });
    }
  }
  // 👑 Топ-1 группы — корона на 7 дней
  for (const w of winners) {
    await db.prepare('INSERT INTO trophies (user_id, kind, ref, place, league, created_at, expires_at) VALUES (?, ?, ?, 1, ?, ?, ?)')
      .bind(w.m.id, 'week1', finishedWeek, w.league, nowMs, nowMs + 7 * 86400000).run();
    await notify(w.m, 'weekWinner', w.league);
  }
  for (const c of changes) {
    await db.prepare('UPDATE users SET league = ? WHERE id = ?').bind(c.to, c.m.id).run();
    await notify(c.m, c.kind, c.to);
  }
  return changes.length;
}

// Итоги сезона: топ-10 получают трофей навсегда
export async function seasonRollover(db, finishedSeason, notify, nowMs = Date.now()) {
  const { results } = await db.prepare(
    `SELECT s.user_id AS id, s.points, u.lang FROM season_points s JOIN users u ON u.id = s.user_id
      WHERE s.season = ? AND s.points > 0 ORDER BY s.points DESC, s.user_id LIMIT 10`
  ).bind(finishedSeason).all();
  for (const [i, m] of results.entries()) {
    await db.prepare('INSERT INTO trophies (user_id, kind, ref, place, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(m.id, 'season', String(finishedSeason), i + 1, nowMs).run();
    await notify(m, i + 1, finishedSeason);
  }
  return results.length;
}

// Трофеи игрока: действующие недельные + все сезонные
export async function trophiesFor(db, uid, nowMs) {
  const { results } = await db.prepare(
    `SELECT kind, ref, place, league, created_at, expires_at FROM trophies
      WHERE user_id = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC LIMIT 20`
  ).bind(uid, nowMs).all();
  return results;
}

// Место в сезоне и очки
export async function seasonPlace(db, uid, season) {
  const mine = await db.prepare('SELECT points FROM season_points WHERE user_id = ? AND season = ?').bind(uid, season).first();
  const points = mine ? mine.points : 0;
  const { n } = await db.prepare('SELECT COUNT(*) AS n FROM season_points WHERE season = ? AND (points > ? OR (points = ? AND user_id < ?))')
    .bind(season, points, points, uid).first();
  const { total } = await db.prepare('SELECT COUNT(*) AS total FROM season_points WHERE season = ? AND points > 0').bind(season).first();
  return { points, place: points > 0 ? n + 1 : null, total };
}

// Перенести напоминание. Если оно уже было выполнено — второй раз XP не даёт.
// created_at обновляем: правило «поставить заранее за час» считается от переноса.
export async function moveReminder(db, rem, due, nowMs) {
  const noXp = rem.no_xp || rem.last_done_due > 0 ? 1 : 0;
  await db.prepare('UPDATE reminders SET due_at = ?, active = 1, sent = 0, pre_sent = 0, no_xp = ?, created_at = ? WHERE id = ?')
    .bind(due, noXp, nowMs, rem.id).run();
  return { ...rem, due_at: due, active: 1, no_xp: noXp };
}

// Полное удаление пользователя и всех его данных
export async function deleteUserData(db, uid) {
  await db.batch([
    db.prepare('DELETE FROM reminders WHERE user_id = ?').bind(uid),
    db.prepare('DELETE FROM pending WHERE user_id = ?').bind(uid),
    db.prepare('DELETE FROM quest_log WHERE user_id = ?').bind(uid),
    db.prepare('DELETE FROM week_points WHERE user_id = ?').bind(uid),
    db.prepare('DELETE FROM notes WHERE user_id = ?').bind(uid),
    db.prepare('DELETE FROM season_points WHERE user_id = ?').bind(uid),
    db.prepare('DELETE FROM trophies WHERE user_id = ?').bind(uid),
    db.prepare('DELETE FROM users WHERE id = ?').bind(uid),
  ]);
}

// Всё, что хранится о человеке — для /mydata
export async function exportUserData(db, uid) {
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').bind(uid).first();
  const reminders = (await db.prepare('SELECT text, due_at, repeat, created_at, active FROM reminders WHERE user_id = ?').bind(uid).all()).results;
  const quests = (await db.prepare('SELECT day, quest_id, xp FROM quest_log WHERE user_id = ? ORDER BY day').bind(uid).all()).results;
  const weeks = (await db.prepare('SELECT week, points FROM week_points WHERE user_id = ?').bind(uid).all()).results;
  const notes = (await db.prepare('SELECT text, created_at FROM notes WHERE user_id = ?').bind(uid).all()).results;
  const seasons = (await db.prepare('SELECT season, points FROM season_points WHERE user_id = ?').bind(uid).all()).results;
  const trophies = (await db.prepare('SELECT kind, ref, place, created_at FROM trophies WHERE user_id = ?').bind(uid).all()).results;
  const iso = ms => (ms ? new Date(ms).toISOString() : null);
  return {
    exported_at: new Date().toISOString(),
    account: user && { ...user, created_at: iso(user.created_at), consent_at: iso(user.consent_at), last_seen: iso(user.last_seen) },
    reminders: reminders.map(r => ({ ...r, due_at: iso(r.due_at), created_at: iso(r.created_at) })),
    notes: notes.map(n => ({ ...n, created_at: iso(n.created_at) })),
    seasons, trophies: trophies.map(x => ({ ...x, created_at: iso(x.created_at) })),
    quests, league_weeks: weeks,
    note: 'Voice messages are not stored. / Ovozli xabarlar saqlanmaydi. / Голосовые не хранятся.',
  };
}

// Раз в день: удалить то, что по политике больше не храним
export async function cleanupOldData(db, nowMs, weekKeyFn) {
  const D = 24 * 3600 * 1000;
  const { results: stale } = await db.prepare('SELECT id FROM users WHERE COALESCE(last_seen, created_at) < ?').bind(nowMs - 365 * D).all();
  for (const u of stale) await deleteUserData(db, u.id);
  await db.batch([
    db.prepare('DELETE FROM reminders WHERE active = 0 AND due_at < ?').bind(nowMs - 90 * D),
    db.prepare('DELETE FROM week_points WHERE week < ?').bind(weekKeyFn(nowMs - 84 * D)),
    db.prepare('DELETE FROM pending WHERE created_at < ?').bind(nowMs - D),
    db.prepare('DELETE FROM quest_log WHERE at < ?').bind(nowMs - 365 * D),
  ]);
  return stale.length;
}
