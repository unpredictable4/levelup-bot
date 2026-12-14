// Точка входа Cloudflare Worker: вебхук Telegram, мини-приложение, API и крон
import { handleUpdate, notifyQuestResult, voiceToText, processInput, sendQuests, CONSENT_VERSION } from './bot.js';
import { tg, kb, esc, verifyInitData } from './tg.js';
import { t } from './i18n.js';
import { getUser, completeQuest, undoQuest, moveReminder, questsToday, leagueGroup, weeklyRollover, seasonRollover, trophiesFor, seasonPlace, effectiveStreak, cleanupOldData } from './game.js';
import { levelFromXp, rankFor, nextOccurrence, fmtTime, weekKey, weekEndsAt, dayKey, toLocal, fromLocal, petFood, petMood, isQuiet, PET, hasEmoji, emojiFor, seasonFor, seasonName } from './logic.js';
import APP_HTML from './app.html';
import PRIVACY_HTML from './privacy.html';
import SCHEMA_SQL from '../migrations/0001_init.sql';

// Таблицы создаются сами при первом запуске (все команды CREATE ... IF NOT EXISTS),
// поэтому отдельный шаг миграций в сборке не обязателен.
let schemaReady = null;
// Поля, появившиеся после первого запуска. SQLite не умеет ADD COLUMN IF NOT EXISTS,
// поэтому смотрим, каких колонок нет, и добавляем только их.
const EXTRA_COLUMNS = {
  users: [
  ['pet_name', 'TEXT'],
  ['pet_color', "TEXT NOT NULL DEFAULT 'orange'"],
  ['pet_food', 'INTEGER NOT NULL DEFAULT 60'],
  ['pet_food_at', 'INTEGER'],
  ['morning_hh', 'INTEGER DEFAULT 8'],          // утреннее сообщение Системы; NULL = выключено
  ['quiet', 'INTEGER NOT NULL DEFAULT 1'],       // тихие часы 23:00–07:00
  ['last_morning', 'TEXT'], ['last_evening', 'TEXT'],
  ['own_hour', 'INTEGER NOT NULL DEFAULT 0'], ['own_hour_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['prev_streak', 'INTEGER'], ['prev_streak_day', 'TEXT'], // для отмены квеста
  ],
  reminders: [
    ['no_xp', 'INTEGER NOT NULL DEFAULT 0'],   // выполненное и перенесённое заново — второй раз XP не даёт
    ['heard', 'TEXT'],                         // что человек сказал дословно
  ],
};
function ensureSchema(env) {
  if (!schemaReady) {
    const statements = SCHEMA_SQL.split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
      .split(';').map(x => x.trim()).filter(Boolean);
    schemaReady = (async () => {
      await env.DB.batch(statements.map(q => env.DB.prepare(q)));
      for (const [table, cols] of Object.entries(EXTRA_COLUMNS)) {
        const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
        const have = new Set(results.map(r => r.name));
        for (const [n, type] of cols.filter(([n]) => !have.has(n))) {
          // Параллельный запуск мог уже добавить колонку — такую ошибку пропускаем
          try { await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${n} ${type}`).run(); }
          catch (e) { if (!/duplicate column/i.test(String(e.message))) throw e; }
        }
      }
    })().catch(e => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

const MIN = 60000;

// Описание бота: короткое, чтобы не занимало пол-экрана в пустом чате.
// Язык выбирает Telegram по языку приложения человека; без совпадения — узбекский.
const DESC = {
  uz: "🎮 Hayotingni o'yinga aylantir.\n🎙 Ovozli eslatmalar · 📋 Kunlik vazifalar · 🏆 Haftalik liga",
  ru: '🎮 Преврати жизнь в игру.\n🎙 Напоминания голосом · 📋 Квесты дня · 🏆 Лига недели',
  en: '🎮 Turn your life into a game.\n🎙 Voice reminders · 📋 Daily quests · 🏆 Weekly league\nIn Uzbek and Russian.',
  shortUz: "Ovozli eslatmalar, vazifalar va liga. Har kuni — yangi daraja.",
  shortRu: 'Напоминания голосом, квесты и лига. Каждый день — новый уровень.',
  shortEn: 'Voice reminders, daily quests and a league. Level up every day.',
};

export default {
  async fetch(request, env, ctx) {
    await ensureSchema(env);
    const url = new URL(request.url);

    if (url.pathname === '/webhook' && request.method === 'POST') {
      if (env.WEBHOOK_SECRET && request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) {
        return new Response('forbidden', { status: 403 });
      }
      const update = await request.json();
      ctx.waitUntil(handleUpdate(update, env).catch(e => console.log('update error:', e.stack || e)));
      return new Response('ok');
    }

    if (url.pathname === '/' || url.pathname === '/app') {
      return new Response(APP_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (url.pathname === '/privacy') {
      return new Response(PRIVACY_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (url.pathname.startsWith('/api/')) return api(request, env, url);

    // Разовая настройка: вебхук, команды, кнопка меню
    if (url.pathname === '/setup') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('key') !== env.WEBHOOK_SECRET) return new Response('forbidden', { status: 403 });
      const b = tg(env);
      const base = `${url.protocol}//${url.host}`;
      const res = {
        webhook: await b.call('setWebhook', { url: `${base}/webhook`, secret_token: env.WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query'] }),
        commandsUz: await b.call('setMyCommands', { commands: [
          { command: 'quests', description: 'Bugungi vazifalar' }, { command: 'notes', description: 'Yozuvlar' }, { command: 'reminders', description: 'Eslatmalar' }, { command: 'top', description: 'Haftalik liga' },
          { command: 'app', description: 'Ilovani ochish' }, { command: 'settings', description: 'Sozlamalar' },
          { command: 'lang', description: 'Tilni almashtirish' }, { command: 'privacy', description: 'Maxfiylik siyosati' },
          { command: 'mydata', description: 'Mening ma\'lumotlarim' }, { command: 'delete', description: 'Hisobni o\'chirish' },
          { command: 'help', description: 'Yordam' },
        ] }),
        commandsRu: await b.call('setMyCommands', { language_code: 'ru', commands: [
          { command: 'quests', description: 'Квесты на сегодня' }, { command: 'notes', description: 'Заметки' }, { command: 'reminders', description: 'Напоминания' }, { command: 'top', description: 'Лига недели' },
          { command: 'app', description: 'Открыть приложение' }, { command: 'settings', description: 'Настройки' },
          { command: 'lang', description: 'Сменить язык' }, { command: 'privacy', description: 'Политика конфиденциальности' },
          { command: 'mydata', description: 'Мои данные' }, { command: 'delete', description: 'Удалить аккаунт' },
          { command: 'help', description: 'Помощь' },
        ] }),
        descriptionUz: await b.call('setMyDescription', { description: DESC.uz }),
        descriptionRu: await b.call('setMyDescription', { language_code: 'ru', description: DESC.ru }),
        descriptionEn: await b.call('setMyDescription', { language_code: 'en', description: DESC.en }),
        shortUz: await b.call('setMyShortDescription', { short_description: DESC.shortUz }),
        shortRu: await b.call('setMyShortDescription', { language_code: 'ru', short_description: DESC.shortRu }),
        shortEn: await b.call('setMyShortDescription', { language_code: 'en', short_description: DESC.shortEn }),
        menu: await b.call('setChatMenuButton', { menu_button: { type: 'web_app', text: 'LEVEL UP', web_app: { url: `${base}/app` } } }),
        appUrl: `${base}/app`,
      };
      return Response.json(res);
    }

    return new Response('LEVEL UP bot is running');
  },

  async scheduled(event, env, ctx) {
    await ensureSchema(env);
    ctx.waitUntil(tick(env, Date.now()));
  },
};

// Каждую минуту: отправить напоминания; раз в неделю — итоги лиги
export async function tick(env, nowMs) {
  const db = env.DB;
  const api = tg(env);

  // За 15 минут
  const pre = await db.prepare(
    `SELECT r.*, u.lang FROM reminders r JOIN users u ON u.id = r.user_id
      WHERE r.active = 1 AND r.sent = 0 AND r.pre_sent = 0
        AND r.due_at - ? <= ? AND r.due_at > ? AND r.due_at - r.created_at >= ? LIMIT 50`
  ).bind(15 * MIN, nowMs, nowMs, 30 * MIN).all();
  for (const r of pre.results) {
    await db.prepare('UPDATE reminders SET pre_sent = 1 WHERE id = ?').bind(r.id).run();
    await api.send(r.user_id, t(r.lang).preRemind(fmtTime(r.due_at), esc(r.text)));
  }

  // В срок. Если у человека сразу несколько — одним сообщением.
  const due = await db.prepare(
    `SELECT r.*, u.lang FROM reminders r JOIN users u ON u.id = r.user_id
      WHERE r.active = 1 AND r.sent = 0 AND r.due_at <= ? ORDER BY r.user_id, r.due_at LIMIT 100`
  ).bind(nowMs).all();
  const byUser = new Map();
  for (const r of due.results) {
    if (r.repeat !== 'none') {
      let next = nextOccurrence(r.due_at, r.repeat);
      while (next <= nowMs) next = nextOccurrence(next, r.repeat);
      await db.prepare('UPDATE reminders SET due_at = ?, pre_sent = 0 WHERE id = ?').bind(next, r.id).run();
    } else {
      await db.prepare('UPDATE reminders SET sent = 1, active = 0 WHERE id = ?').bind(r.id).run();
    }
    // Старые пропущенные (бот лежал > 2 ч) не шлём, чтобы не спамить
    if (nowMs - r.due_at > 2 * 3600 * 1000) continue;
    if (!byUser.has(r.user_id)) byUser.set(r.user_id, []);
    byUser.get(r.user_id).push(r);
  }
  for (const [uid, list] of byUser) {
    const L = t(list[0].lang);
    const doneData = r => `d:${r.id}:${Math.round(r.due_at / MIN)}`;
    if (list.length === 1) {
      const r = list[0];
      await api.send(uid, L.remind(esc(r.text)), kb([[
        { text: L.doneBtn, callback_data: doneData(r) },
        { text: L.snoozeBtn, callback_data: `s:${r.id}` },
      ]]));
    } else {
      const text = `${L.digest(list.length)}\n\n${list.map((r, i) => `${i + 1}. ${esc(r.text)}`).join('\n')}`;
      await api.send(uid, text, kb(list.slice(0, 8).map((r, i) => [
        { text: `${i + 1}. ${L.doneBtn}`, callback_data: doneData(r) },
        { text: `${i + 1}. ${L.snoozeBtn}`, callback_data: `s:${r.id}` },
      ])));
    }
  }

  await systemMessages(env, api, nowMs);

  // Раз в день — удалить данные, которые по политике больше не храним
  const today = dayKey(nowMs);
  const cl = await db.prepare("SELECT v FROM meta WHERE k = 'cleanup'").first();
  if (!cl || cl.v !== today) {
    await db.prepare("INSERT INTO meta (k, v) VALUES ('cleanup', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(today).run();
    await cleanupOldData(db, nowMs, weekKey);
  }

  // Итоги недели
  const current = weekKey(nowMs);
  const meta = await db.prepare("SELECT v FROM meta WHERE k = 'week'").first();
  if (!meta) {
    await db.prepare("INSERT INTO meta (k, v) VALUES ('week', ?)").bind(current).run();
  } else if (meta.v !== current) {
    await db.prepare("UPDATE meta SET v = ? WHERE k = 'week'").bind(current).run();
    await weeklyRollover(db, meta.v, async (m, kind, league) => {
      const L = t(m.lang);
      await api.send(m.id, L[kind](L.leagues[league]));
    }, nowMs);
  }

  // Итоги сезона (раз в 3 месяца)
  const season = String(seasonFor(nowMs).id);
  const sm = await db.prepare("SELECT v FROM meta WHERE k = 'season'").first();
  if (!sm) {
    await db.prepare("INSERT INTO meta (k, v) VALUES ('season', ?)").bind(season).run();
  } else if (sm.v !== season) {
    await db.prepare("UPDATE meta SET v = ? WHERE k = 'season'").bind(season).run();
    await seasonRollover(db, Number(sm.v), async (m, place, sid) => {
      await api.send(m.id, t(m.lang).seasonWinner(place, seasonName(m.lang, sid)));
    }, nowMs);
  }
}

// ---------- API мини-приложения ----------
async function api(request, env, url) {
  const initData = request.headers.get('X-Init-Data') || '';
  const tgUser = await verifyInitData(initData, env.BOT_TOKEN);
  if (!tgUser) return Response.json({ error: 'auth' }, { status: 401 });
  const db = env.DB;
  const nowMs = Date.now();
  let user = await getUser(db, tgUser.id);
  if (!user) return Response.json({ error: 'start_bot' }, { status: 404 });
  if (!user.consent_at || user.consent_ver < CONSENT_VERSION) return Response.json({ error: 'consent' }, { status: 403 });
  await db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').bind(nowMs, user.id).run();
  if (tgUser.photo_url && tgUser.photo_url !== user.photo_url) {
    await db.prepare('UPDATE users SET photo_url = ? WHERE id = ?').bind(tgUser.photo_url, user.id).run();
    user.photo_url = tgUser.photo_url;
  }

  if (url.pathname === '/api/me') return Response.json(await snapshot(db, user, nowMs));

  if (url.pathname === '/api/quest' && request.method === 'POST') {
    const { id } = await request.json();
    const res = await completeQuest(db, user, String(id), nowMs);
    if (!res.error) await notifyQuestResult(tg(env), user, res);
    return Response.json({ result: res.error ? { error: res.error } : { xp: res.xp, levelUp: res.levelUp, place: res.place, streakChanged: res.streakChanged }, me: await snapshot(db, user, nowMs) });
  }

  if (url.pathname === '/api/voice' && request.method === 'POST') {
    const type = (request.headers.get('Content-Type') || 'audio/webm').split(';')[0];
    const buf = await request.arrayBuffer();
    if (buf.byteLength < 800) return Response.json({ status: 'empty' });
    if (buf.byteLength > 3 * 1024 * 1024) return Response.json({ error: 'too_big' }, { status: 413 });
    const ext = type.includes('mp4') || type.includes('m4a') || type.includes('aac') ? 'm4a' : type.includes('ogg') ? 'ogg' : type.includes('wav') ? 'wav' : 'webm';
    const bot = tg(env);
    const input = await voiceToText(env, bot, db, user, { blob: new Blob([buf], { type }), name: `voice.${ext}` }, nowMs);
    if (!input) return Response.json({ status: 'failed', me: await snapshot(db, user, nowMs) });
    await processInput(env, bot, db, user, input, true, '', nowMs);
    const saved = await db.prepare('SELECT text, due_at, repeat FROM reminders WHERE user_id = ? AND created_at = ? ORDER BY id DESC LIMIT 1').bind(user.id, nowMs).first();
    const note = saved ? null : await db.prepare('SELECT text FROM notes WHERE user_id = ? AND created_at = ? ORDER BY id DESC LIMIT 1').bind(user.id, nowMs).first();
    return Response.json({
      status: saved ? 'saved' : note ? 'note' : 'ask', heard: input, note: note ? note.text : null,
      reminder: saved ? { text: saved.text, time: fmtTime(saved.due_at), today: dayKey(saved.due_at) === dayKey(nowMs),
        tomorrow: dayKey(saved.due_at) === dayKey(nowMs + 86400000), date: dayKey(saved.due_at).slice(5).split('-').reverse().join('.') } : null,
      me: await snapshot(db, user, nowMs),
    });
  }

  if (url.pathname === '/api/quest/undo' && request.method === 'POST') {
    const { id } = await request.json();
    const res = await undoQuest(db, user, String(id), nowMs);
    return Response.json({ result: res, me: await snapshot(db, user, nowMs) });
  }

  if (url.pathname === '/api/notes/delete' && request.method === 'POST') {
    const { id } = await request.json();
    await db.prepare('DELETE FROM notes WHERE id = ? AND user_id = ?').bind(Number(id), user.id).run();
    return Response.json({ me: await snapshot(db, user, nowMs) });
  }

  if (url.pathname === '/api/settings' && request.method === 'POST') {
    const body = await request.json();
    if (typeof body.petName === 'string' && /^[\p{L}\p{N}' _-]{2,16}$/u.test(body.petName.trim())) {
      user.pet_name = body.petName.trim();
      await db.prepare('UPDATE users SET pet_name = ? WHERE id = ?').bind(user.pet_name, user.id).run();
    }
    if (PET.colors.includes(body.petColor)) {
      user.pet_color = body.petColor;
      await db.prepare('UPDATE users SET pet_color = ? WHERE id = ?').bind(user.pet_color, user.id).run();
    }
    if (typeof body.hidePhoto === 'boolean') {
      user.hide_photo = body.hidePhoto ? 1 : 0;
      await db.prepare('UPDATE users SET hide_photo = ? WHERE id = ?').bind(user.hide_photo, user.id).run();
    }
    return Response.json({ me: await snapshot(db, user, nowMs) });
  }

  if (url.pathname === '/api/league') {
    if (url.searchParams.get('scope') === 'season') {
      const sz = seasonFor(nowMs);
      const { results } = await db.prepare(
        `SELECT u.id, COALESCE(u.nick, u.name) AS name, CASE WHEN u.hide_photo = 1 THEN NULL ELSE u.photo_url END AS photo_url,
                u.xp, u.pet_color, s.points
           FROM season_points s JOIN users u ON u.id = s.user_id
          WHERE s.season = ? AND s.points > 0 ORDER BY s.points DESC, s.user_id LIMIT 100`
      ).bind(sz.id).all();
      const crowns = await crownSet(db, results.map(r => r.id), nowMs);
      const me = await seasonPlace(db, user.id, sz.id);
      return Response.json({
        season: { id: sz.id, name: seasonName(user.lang, sz.id), startsAt: sz.start, endsAt: sz.end },
        members: results.map((m, i) => ({ id: m.id, place: i + 1, name: m.name, photo: m.photo_url, points: m.points, me: m.id === user.id,
          pet: { color: m.pet_color || 'orange', rank: rankFor(levelFromXp(m.xp).level) }, crown: crowns.has(m.id) })),
        me: { ...me, name: user.nick || user.name, pet: { color: user.pet_color || 'orange', rank: rankFor(levelFromXp(user.xp).level) } },
      });
    }
    const members = await leagueGroup(db, user, nowMs);
    const crowns = await crownSet(db, members.map(m => m.id), nowMs);
    return Response.json({
      league: user.league, endsAt: weekEndsAt(nowMs),
      members: members.map((m, i) => ({ id: m.id, place: i + 1, name: m.name, photo: m.photo_url, points: m.points, me: m.id === user.id,
        pet: { color: m.pet_color || 'orange', rank: rankFor(m.level) }, crown: crowns.has(m.id) })),
    });
  }

  // Профиль другого игрока: только то, что и так видно в топе + питомец и трофеи
  if (url.pathname === '/api/player') {
    const p = await getUser(db, Number(url.searchParams.get('id')));
    if (!p || !p.consent_at) return Response.json({ error: 'not_found' }, { status: 404 });
    const lv = levelFromXp(p.xp), food = petFood(p, nowMs), sz = seasonFor(nowMs);
    const { n: questsTotal } = await db.prepare('SELECT COUNT(*) AS n FROM quest_log WHERE user_id = ?').bind(p.id).first();
    const seasons = (await db.prepare('SELECT season, points FROM season_points WHERE user_id = ? ORDER BY season DESC LIMIT 8').bind(p.id).all()).results;
    return Response.json({
      id: p.id, me: p.id === user.id, name: p.nick || p.name, photo: p.hide_photo ? null : p.photo_url,
      level: lv.level, rank: rankFor(lv.level), league: p.league, streak: effectiveStreak(p, nowMs), quests: questsTotal,
      pet: { name: p.pet_name || PET.defaultName, color: p.pet_color || 'orange', food, mood: petMood(food) },
      trophies: (await trophiesFor(db, p.id, nowMs)).map(x => ({ ...x, seasonName: x.kind === 'season' ? seasonName(user.lang, Number(x.ref)) : null })),
      season: { ...(await seasonPlace(db, p.id, sz.id)), id: sz.id, name: seasonName(user.lang, sz.id) },
      history: await Promise.all(seasons.filter(x => x.season !== sz.id).map(async x => ({
        id: x.season, name: seasonName(user.lang, x.season), ...(await seasonPlace(db, p.id, x.season)) }))),
    });
  }

  // Изменить / перенести / удалить напоминание из приложения
  if (url.pathname === '/api/reminder' && request.method === 'POST') {
    const b = await request.json();
    const rem = await db.prepare('SELECT * FROM reminders WHERE id = ? AND user_id = ?').bind(Number(b.id), user.id).first();
    if (!rem) return Response.json({ error: 'not_found' }, { status: 404 });
    let noXp = false;
    if (b.action === 'text') {
      const text = String(b.text || '').trim().slice(0, 120);
      if (text.length < 2) return Response.json({ error: 'text' }, { status: 400 });
      const title = hasEmoji(text) ? text : `${emojiFor(text)} ${text.charAt(0).toUpperCase()}${text.slice(1)}`;
      await db.prepare('UPDATE reminders SET text = ? WHERE id = ?').bind(title, rem.id).run();
    } else if (b.action === 'move') {
      let due;
      if (b.minutes) due = Math.max(nowMs, rem.active ? rem.due_at : nowMs) + Math.min(Number(b.minutes), 7 * 24 * 60) * 60000;
      else if (b.tomorrow) { const l = toLocal(rem.due_at), n = toLocal(nowMs + 86400000); due = fromLocal(n.y, n.m, n.d, l.hh, l.mm); }
      else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(b.at || ''))) {
        const [d, tm] = b.at.split('T'); const [y, m, dd] = d.split('-').map(Number); const [hh, mm] = tm.split(':').map(Number);
        due = fromLocal(y, m, dd, hh, mm);
      }
      if (!due || due <= nowMs) return Response.json({ error: 'past' }, { status: 400 });
      const moved = await moveReminder(db, rem, due, nowMs);
      noXp = !!moved.no_xp && !rem.no_xp;
    } else if (b.action === 'delete') {
      if (rem.repeat !== 'none' && b.scope === 'one') {
        let next = nextOccurrence(rem.due_at, rem.repeat);
        while (next <= nowMs) next = nextOccurrence(next, rem.repeat);
        await db.prepare('UPDATE reminders SET due_at = ?, pre_sent = 0 WHERE id = ?').bind(next, rem.id).run();
      } else await db.prepare('DELETE FROM reminders WHERE id = ?').bind(rem.id).run();
    } else return Response.json({ error: 'action' }, { status: 400 });
    return Response.json({ ok: true, noXp, me: await snapshot(db, user, nowMs) });
  }

  if (url.pathname === '/api/reminders') {
    const { results } = await db.prepare('SELECT id, text, due_at, repeat FROM reminders WHERE user_id = ? AND active = 1 ORDER BY due_at LIMIT 20').bind(user.id).all();
    return Response.json({ reminders: results.map(r => ({ ...r, time: fmtTime(r.due_at), today: dayKey(r.due_at) === dayKey(nowMs) })) });
  }

  return Response.json({ error: 'not_found' }, { status: 404 });
}

async function snapshot(db, user, nowMs) {
  const lv = levelFromXp(user.xp);
  const quests = await questsToday(db, user, nowMs);
  const l = toLocal(nowMs), dayStart = fromLocal(l.y, l.m, l.d);
  const { results } = await db.prepare(
    `SELECT id, text, due_at, repeat, heard, active FROM reminders WHERE user_id = ? AND
       (active = 1 OR (repeat = 'none' AND last_done_due >= ?)) ORDER BY active DESC, due_at LIMIT 8`
  ).bind(user.id, dayStart).all();
  const notes = (await db.prepare('SELECT id, text FROM notes WHERE user_id = ? ORDER BY created_at DESC LIMIT 5').bind(user.id).all()).results;
  const food = petFood(user, nowMs);
  return {
    pet: { name: user.pet_name || PET.defaultName, color: user.pet_color || 'orange', food, mood: petMood(food) },
    notes, id: user.id,
    name: user.name, nick: user.nick, hidePhoto: !!user.hide_photo, lang: user.lang, photo: user.photo_url, goal: user.goal,
    level: lv.level, into: lv.into, need: lv.need, rank: rankFor(lv.level), xp: user.xp,
    streak: effectiveStreak(user, nowMs), league: user.league,
    quests: quests.map(q => ({ id: q.id, amount: q.amount, unit: q.unit, xp: q.xp, done: q.done })),
    reminders: results.map(r => {
      const today = dayKey(r.due_at) === dayKey(nowMs);
      return { id: r.id, text: r.text, heard: r.heard, time: fmtTime(r.due_at), repeat: r.repeat, done: !r.active, today,
        tomorrow: dayKey(r.due_at) === dayKey(nowMs + 86400000), date: today ? null : dayKey(r.due_at).slice(5).split('-').reverse().join('.') };
    }),
  };
}

// Утреннее сообщение «Системы» (в выбранный час) и вечернее «осталось N квестов» (21:00).
// Пишем только тем, кто заходил за последнюю неделю (вечером — за 3 дня), и не в тихие часы.
export async function systemMessages(env, api, nowMs) {
  const db = env.DB;
  const l = toLocal(nowMs), today = dayKey(nowMs);
  const DAY = 86400000;
  const morning = await db.prepare(
    `SELECT * FROM users WHERE consent_at IS NOT NULL AND morning_hh = ? AND COALESCE(last_morning, '') != ?
        AND COALESCE(last_seen, created_at) >= ? LIMIT 40`
  ).bind(l.hh, today, nowMs - 7 * DAY).all();
  for (const u of morning.results) {
    await db.prepare('UPDATE users SET last_morning = ? WHERE id = ?').bind(today, u.id).run();
    if (u.quiet && isQuiet(nowMs)) continue;
    const L = t(u.lang);
    const qs = await questsToday(db, u, nowMs);
    await api.send(u.id, L.morning(esc(u.pet_name || PET.defaultName), petFood(u, nowMs), qs.length));
    await sendQuests(api, db, u, nowMs);
  }
  if (l.hh === 21) {
    const evening = await db.prepare(
      `SELECT * FROM users WHERE consent_at IS NOT NULL AND COALESCE(last_evening, '') != ?
          AND COALESCE(last_seen, created_at) >= ? LIMIT 40`
    ).bind(today, nowMs - 3 * DAY).all();
    for (const u of evening.results) {
      await db.prepare('UPDATE users SET last_evening = ? WHERE id = ?').bind(today, u.id).run();
      const qs = await questsToday(db, u, nowMs);
      const left = qs.filter(q => !q.done).length;
      if (!left) continue;
      const streakAtRisk = u.streak_day !== today ? effectiveStreak(u, nowMs) : 0;
      await api.send(u.id, t(u.lang).evening(left, streakAtRisk));
    }
  }
}

// У кого сейчас корона «Топ-1 недели»
async function crownSet(db, ids, nowMs) {
  if (!ids.length) return new Set();
  const { results } = await db.prepare(
    `SELECT DISTINCT user_id FROM trophies WHERE kind = 'week1' AND expires_at > ? AND user_id IN (${ids.map(() => '?').join(',')})`
  ).bind(nowMs, ...ids).all();
  return new Set(results.map(r => r.user_id));
}
