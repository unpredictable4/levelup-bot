// Точка входа Cloudflare Worker: вебхук Telegram, мини-приложение, API и крон
import { handleUpdate, notifyQuestResult, CONSENT_VERSION } from './bot.js';
import { tg, kb, esc, verifyInitData } from './tg.js';
import { t } from './i18n.js';
import { getUser, completeQuest, questsToday, leagueGroup, weeklyRollover, effectiveStreak, cleanupOldData } from './game.js';
import { levelFromXp, rankFor, nextOccurrence, fmtTime, weekKey, weekEndsAt, dayKey } from './logic.js';
import APP_HTML from './app.html';
import PRIVACY_HTML from './privacy.html';
import SCHEMA_SQL from '../migrations/0001_init.sql';

// Таблицы создаются сами при первом запуске (все команды CREATE ... IF NOT EXISTS),
// поэтому отдельный шаг миграций в сборке не обязателен.
let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    const statements = SCHEMA_SQL.split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
      .split(';').map(x => x.trim()).filter(Boolean);
    schemaReady = env.DB.batch(statements.map(q => env.DB.prepare(q))).catch(e => { schemaReady = null; throw e; });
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
          { command: 'quests', description: 'Bugungi vazifalar' }, { command: 'top', description: 'Haftalik liga' },
          { command: 'app', description: 'Ilovani ochish' }, { command: 'settings', description: 'Reytingda ism va rasm' },
          { command: 'lang', description: 'Tilni almashtirish' }, { command: 'privacy', description: 'Maxfiylik siyosati' },
          { command: 'mydata', description: 'Mening ma\'lumotlarim' }, { command: 'delete', description: 'Hisobni o\'chirish' },
          { command: 'help', description: 'Yordam' },
        ] }),
        commandsRu: await b.call('setMyCommands', { language_code: 'ru', commands: [
          { command: 'quests', description: 'Квесты на сегодня' }, { command: 'top', description: 'Лига недели' },
          { command: 'app', description: 'Открыть приложение' }, { command: 'settings', description: 'Имя и фото в топе' },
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

  // В срок
  const due = await db.prepare(
    `SELECT r.*, u.lang FROM reminders r JOIN users u ON u.id = r.user_id
      WHERE r.active = 1 AND r.sent = 0 AND r.due_at <= ? LIMIT 50`
  ).bind(nowMs).all();
  for (const r of due.results) {
    const L = t(r.lang);
    if (r.repeat !== 'none') {
      let next = nextOccurrence(r.due_at, r.repeat);
      while (next <= nowMs) next = nextOccurrence(next, r.repeat);
      await db.prepare('UPDATE reminders SET due_at = ?, pre_sent = 0 WHERE id = ?').bind(next, r.id).run();
    } else {
      await db.prepare('UPDATE reminders SET sent = 1, active = 0 WHERE id = ?').bind(r.id).run();
    }
    // Старые пропущенные (бот лежал > 2 ч) не шлём, чтобы не спамить
    if (nowMs - r.due_at > 2 * 3600 * 1000) continue;
    await api.send(r.user_id, L.remind(esc(r.text)), kb([[
      { text: L.doneBtn, callback_data: `d:${r.id}:${Math.round(r.due_at / MIN)}` },
      { text: L.snoozeBtn, callback_data: `s:${r.id}` },
    ]]));
  }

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
    });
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
    return Response.json({ result: res.error ? { error: res.error } : { xp: res.xp, levelUp: res.levelUp, place: res.place }, me: await snapshot(db, user, nowMs) });
  }

  if (url.pathname === '/api/settings' && request.method === 'POST') {
    const body = await request.json();
    if (typeof body.hidePhoto === 'boolean') {
      user.hide_photo = body.hidePhoto ? 1 : 0;
      await db.prepare('UPDATE users SET hide_photo = ? WHERE id = ?').bind(user.hide_photo, user.id).run();
    }
    return Response.json({ me: await snapshot(db, user, nowMs) });
  }

  if (url.pathname === '/api/league') {
    const members = await leagueGroup(db, user, nowMs);
    return Response.json({
      league: user.league, endsAt: weekEndsAt(nowMs),
      members: members.map((m, i) => ({ place: i + 1, name: m.name, photo: m.photo_url, points: m.points, me: m.id === user.id })),
    });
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
  const { results } = await db.prepare('SELECT text, due_at, repeat FROM reminders WHERE user_id = ? AND active = 1 ORDER BY due_at LIMIT 3').bind(user.id).all();
  return {
    name: user.name, nick: user.nick, hidePhoto: !!user.hide_photo, lang: user.lang, photo: user.photo_url, goal: user.goal,
    level: lv.level, into: lv.into, need: lv.need, rank: rankFor(lv.level), xp: user.xp,
    streak: effectiveStreak(user, nowMs), league: user.league,
    quests: quests.map(q => ({ id: q.id, amount: q.amount, unit: q.unit, xp: q.xp, done: q.done })),
    reminders: results.map(r => ({ text: r.text, time: fmtTime(r.due_at), repeat: r.repeat })),
  };
}
