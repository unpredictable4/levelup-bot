// Обработка сообщений и кнопок Telegram
import { t } from './i18n.js';
import { tg, kb, esc } from './tg.js';
import { parseReminder, transcribe } from './ai.js';
import { getUser, completeQuest, questsToday, leagueGroup, addXp, deleteUserData, exportUserData } from './game.js';
import {
  resolveDue, fmtTime, toLocal, dayKey, LIMITS, reminderXpAllowed, rankFor, weekEndsAt,
} from './logic.js';

const MIN = 60000;
export const CONSENT_VERSION = 1; // поднять, если политика конфиденциальности изменится

const LANG_KB = kb([[{ text: "🇺🇿 O'zbekcha", callback_data: 'l:uz' }, { text: '🇷🇺 Русский', callback_data: 'l:ru' }]]);
const hasConsent = u => u && u.consent_at && u.consent_ver >= CONSENT_VERSION;

export function publicBase(env) {
  if (env.PUBLIC_URL) return env.PUBLIC_URL.replace(/\/$/, '');
  try { return new URL(env.APP_URL).origin; } catch { return ''; }
}
function privacyUrl(env, lang) { return `${publicBase(env)}/privacy?lang=${lang}`; }

function sendConsent(api, env, uid, lang, updated, editMsgId) {
  const L = t(lang);
  const rows = [];
  if (publicBase(env).startsWith('https://')) rows.push([{ text: L.policyBtn, url: privacyUrl(env, lang) }]);
  rows.push([{ text: L.consentYes, callback_data: 'c:yes' }, { text: L.consentNo, callback_data: 'c:no' }]);
  const text = (updated ? L.consentUpdated + '\n\n' : '') + L.consent;
  return editMsgId ? api.edit(uid, editMsgId, text, kb(rows)) : api.send(uid, text, kb(rows));
}

export async function handleUpdate(update, env, nowMs = Date.now()) {
  const api = tg(env);
  const db = env.DB;
  if (update.callback_query) return onCallback(update.callback_query, env, api, db, nowMs);
  const msg = update.message;
  if (!msg || !msg.from || msg.chat.type !== 'private') return;
  const uid = msg.from.id;
  let user = await getUser(db, uid);

  const text = (msg.text || '').trim();
  if (text.startsWith('/start') || !user) {
    if (!user) {
      await db.prepare('INSERT INTO users (id, name, created_at, last_seen) VALUES (?, ?, ?, ?)')
        .bind(uid, (msg.from.first_name || 'Player').slice(0, 40), nowMs, nowMs).run();
    }
    return api.send(uid, t('uz').chooseLang, LANG_KB);
  }
  await db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').bind(nowMs, uid).run();
  const L = t(user.lang);

  if (text === '/privacy') return api.send(uid, L.privacyLink(privacyUrl(env, user.lang)));
  if (text === '/delete') return api.send(uid, L.delAsk, kb([[{ text: L.delYes, callback_data: 'x:yes' }, { text: L.delNo, callback_data: 'x:no' }]]));
  if (text === '/mydata') {
    const data = await exportUserData(db, uid);
    return api.sendDocument(uid, `levelup-data-${uid}.json`, JSON.stringify(data, null, 2), L.mydata);
  }
  if (!hasConsent(user)) return sendConsent(api, env, uid, user.lang, user.consent_ver > 0);

  if (text === '/help') return api.send(uid, L.help);
  if (text === '/lang') return api.send(uid, L.chooseLang, LANG_KB);
  if (text === '/settings') return sendSettings(api, user);
  if (text === '/quests') return sendQuests(api, db, user, nowMs);
  if (text === '/top') return sendTop(api, db, user, nowMs);
  if (text === '/app') return sendAppButton(api, env, user);

  // Голосовое → текст
  let input = text;
  if (msg.voice || msg.audio) {
    const day = dayKey(nowMs);
    const used = user.voice_day === day ? user.voice_count : 0;
    if (used >= LIMITS.voicePerDay) return api.send(uid, L.voiceLimit);
    await db.prepare('UPDATE users SET voice_day = ?, voice_count = ? WHERE id = ?').bind(day, used + 1, uid).run();
    const file = await api.download((msg.voice || msg.audio).file_id);
    try { input = file ? await transcribe(env, file.blob, file.name) : null; } catch (e) { console.log(e.message); input = null; }
    if (!input) return api.send(uid, L.notUnderstood);
    await api.send(uid, L.heard(esc(input)));
  }
  if (!input) return;

  // Ждём «другое время»?
  const pend = await getPending(db, uid, nowMs);
  if (pend && pend.awaitNick && !msg.voice) {
    const nick = text.trim();
    if (!/^[\p{L}\p{N}_]{2,20}$/u.test(nick)) return api.send(uid, L.nickBad);
    await db.prepare('UPDATE users SET nick = ? WHERE id = ?').bind(nick, uid).run();
    await clearPending(db, uid);
    return api.send(uid, L.nickOk(esc(nick)));
  }
  if (pend && pend.awaitTime) {
    const p = await parseReminder(env, input, nowMs);
    if (p.hh === null) return api.send(uid, L.typeTime);
    const merged = { ...pend.parsed, hh: p.hh, mm: p.mm, ambiguous: p.ambiguous };
    return finishParsed(api, db, user, merged, nowMs);
  }

  const parsed = await parseReminder(env, input, nowMs);
  return finishParsed(api, db, user, parsed, nowMs);
}

// Решаем: сохранить, спросить утро/вечер или спросить время
async function finishParsed(api, db, user, parsed, nowMs) {
  const L = t(user.lang);
  if (!parsed.text || parsed.text.length < 2) return api.send(user.id, L.notUnderstood);

  if (parsed.hh === null) {
    await setPending(db, user.id, { parsed }, nowMs);
    return api.send(user.id, L.askTime, kb([
      [{ text: '09:00', callback_data: 't:9:0' }, { text: '13:00', callback_data: 't:13:0' }, { text: '18:00', callback_data: 't:18:0' }],
      [{ text: L.otherTime, callback_data: 't:other' }],
    ]));
  }
  if (parsed.ambiguous) {
    // Дважды выбрал дневное время — часы 1–7 дальше считаем дневными без вопроса
    if (user.pm_pref >= 2 && parsed.hh >= 1 && parsed.hh <= 7) {
      parsed = { ...parsed, hh: parsed.hh + 12, ambiguous: false };
    } else {
      await setPending(db, user.id, { parsed }, nowMs);
      const h = parsed.hh, mm = String(parsed.mm || 0).padStart(2, '0');
      return api.send(user.id, L.askAmPm(h), kb([[
        { text: `${h + 12}:${mm}`, callback_data: `a:${h + 12}` },
        { text: `${String(h).padStart(2, '0')}:${mm}`, callback_data: `a:${h}` },
      ]]));
    }
  }
  return saveReminder(api, db, user, parsed, nowMs);
}

async function saveReminder(api, db, user, parsed, nowMs) {
  const L = t(user.lang);
  const { due, movedToTomorrow } = resolveDue(parsed, nowMs);
  let repeat = parsed.repeat || 'none';
  if (repeat !== 'none' && (await countRepeating(db, user.id)) >= LIMITS.freeRepeating) {
    repeat = 'none';
    await api.send(user.id, L.repeatLimit(LIMITS.freeRepeating));
  }
  const r = await db.prepare('INSERT INTO reminders (user_id, text, due_at, repeat, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id')
    .bind(user.id, parsed.text.slice(0, 200), due, repeat, nowMs).first();
  await clearPending(db, user.id);

  const lt = toLocal(due), ln = toLocal(nowMs);
  const sameDay = lt.y === ln.y && lt.m === ln.m && lt.d === ln.d;
  const isTomorrow = dayKey(due) === dayKey(nowMs + 86400000);
  const dayWord = sameDay ? L.today : isTomorrow ? L.tomorrow : `${String(lt.d).padStart(2, '0')}.${String(lt.m).padStart(2, '0')}`;
  let out = L.saved(`${dayWord}, ${fmtTime(due)}`, esc(parsed.text));
  if (movedToTomorrow) out += `\n${L.savedTomorrow}`;
  if (due - nowMs > 30 * MIN) out += `\n${L.preNote(fmtTime(due))}`;
  const buttons = repeat === 'none' ? [[{ text: L.repeatBtn, callback_data: `r:${r.id}` }]] : [];
  if (repeat !== 'none') out += `\n${L.repeatOn}`;
  return api.send(user.id, out, buttons.length ? kb(buttons) : {});
}

async function onCallback(cq, env, api, db, nowMs) {
  const uid = cq.from.id;
  const data = cq.data || '';
  const chatId = cq.message?.chat?.id ?? uid;
  const msgId = cq.message?.message_id;
  let user = await getUser(db, uid);
  if (!user) return api.answer(cq.id);
  await db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').bind(nowMs, uid).run();
  let L = t(user.lang);

  // Удаление аккаунта
  if (data === 'x:yes') {
    await deleteUserData(db, uid);
    await api.answer(cq.id);
    return api.edit(chatId, msgId, L.delDone);
  }
  if (data === 'x:no') { await api.answer(cq.id); return api.edit(chatId, msgId, L.delCancel); }

  // Согласие
  if (data === 'c:yes') {
    await db.prepare('UPDATE users SET consent_at = ?, consent_ver = ? WHERE id = ?').bind(nowMs, CONSENT_VERSION, uid).run();
    await api.answer(cq.id);
    if (user.goal) return api.edit(chatId, msgId, L.help);
    return api.edit(chatId, msgId, L.welcome(esc(user.name)), kb([
      [{ text: L.goals.lose, callback_data: 'g:lose' }], [{ text: L.goals.gain, callback_data: 'g:gain' }], [{ text: L.goals.grow, callback_data: 'g:grow' }],
    ]));
  }
  if (data === 'c:no') {
    await deleteUserData(db, uid);
    await api.answer(cq.id);
    return api.edit(chatId, msgId, L.consentDeclined);
  }

  // Язык
  if (data.startsWith('l:')) {
    const lang = data.slice(2) === 'ru' ? 'ru' : 'uz';
    await db.prepare('UPDATE users SET lang = ? WHERE id = ?').bind(lang, uid).run();
    L = t(lang);
    await api.answer(cq.id);
    if (!hasConsent(user)) return sendConsent(api, env, uid, lang, user.consent_ver > 0, msgId);
    return api.edit(chatId, msgId, L.help);
  }
  if (!hasConsent(user)) { await api.answer(cq.id); return sendConsent(api, env, uid, user.lang, user.consent_ver > 0); }

  // Видимость в топе
  if (data === 'p:toggle') {
    user.hide_photo = user.hide_photo ? 0 : 1;
    await db.prepare('UPDATE users SET hide_photo = ? WHERE id = ?').bind(user.hide_photo, uid).run();
    await api.answer(cq.id);
    return sendSettings(api, user, msgId);
  }
  if (data === 'n:set') {
    await setPending(db, uid, { awaitNick: true }, nowMs);
    await api.answer(cq.id);
    return api.send(uid, L.nickAsk);
  }
  if (data === 'n:clear') {
    user.nick = null;
    await db.prepare('UPDATE users SET nick = NULL WHERE id = ?').bind(uid).run();
    await api.answer(cq.id);
    return sendSettings(api, user, msgId);
  }
  // Цель
  if (data.startsWith('g:')) {
    const goal = ['lose', 'gain', 'grow'].includes(data.slice(2)) ? data.slice(2) : 'grow';
    await db.prepare('UPDATE users SET goal = ? WHERE id = ?').bind(goal, uid).run();
    await api.answer(cq.id);
    await api.edit(chatId, msgId, `🎯 ${L.goals[goal]}`);
    return sendAppButton(api, env, user, L.ready(esc(user.name)));
  }
  // Утро/вечер
  if (data.startsWith('a:')) {
    const pend = await getPending(db, uid, nowMs);
    await api.answer(cq.id);
    if (!pend) return;
    const hh = Number(data.slice(2));
    if (hh >= 12) await db.prepare('UPDATE users SET pm_pref = pm_pref + 1 WHERE id = ?').bind(uid).run();
    await api.edit(chatId, msgId, `🕒 ${String(hh).padStart(2, '0')}:${String(pend.parsed.mm || 0).padStart(2, '0')}`);
    return saveReminder(api, db, user, { ...pend.parsed, hh, ambiguous: false }, nowMs);
  }
  // Выбор времени
  if (data.startsWith('t:')) {
    const pend = await getPending(db, uid, nowMs);
    await api.answer(cq.id);
    if (!pend) return;
    if (data === 't:other') {
      await setPending(db, uid, { ...pend, awaitTime: true }, nowMs);
      return api.edit(chatId, msgId, L.typeTime);
    }
    const [, h, m] = data.split(':').map(Number);
    await api.edit(chatId, msgId, `🕒 ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);
    return saveReminder(api, db, user, { ...pend.parsed, hh: h, mm: m, ambiguous: false }, nowMs);
  }
  // Повторять каждый день
  if (data.startsWith('r:')) {
    const id = Number(data.slice(2));
    if ((await countRepeating(db, uid)) >= LIMITS.freeRepeating) return api.answer(cq.id, L.repeatLimit(LIMITS.freeRepeating));
    await db.prepare("UPDATE reminders SET repeat = 'daily' WHERE id = ? AND user_id = ?").bind(id, uid).run();
    await api.answer(cq.id);
    return api.call('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } })
      .then(() => api.send(uid, L.repeatOn));
  }
  // Сделано
  if (data.startsWith('d:')) {
    const [, idS, dueMinS] = data.split(':');
    const rem = await db.prepare('SELECT * FROM reminders WHERE id = ? AND user_id = ?').bind(Number(idS), uid).first();
    if (!rem) return api.answer(cq.id);
    const due = Number(dueMinS) * MIN;
    const day = dayKey(nowMs);
    const ownToday = user.own_day === day ? user.own_count : 0;
    const check = reminderXpAllowed({ xp_awarded: rem.last_done_due === due, due_at: due, created_at: rem.created_at }, nowMs, ownToday);
    await db.prepare('UPDATE reminders SET last_done_due = ? WHERE id = ?').bind(due, rem.id).run();
    let reply;
    if (check.ok) {
      await db.prepare('UPDATE users SET own_day = ?, own_count = ? WHERE id = ?').bind(day, ownToday + 1, uid).run();
      const lu = await addXp(db, user, LIMITS.ownTaskXp);
      reply = L.doneXp(LIMITS.ownTaskXp) + (lu ? `\n\n${L.levelUp(lu.level, lu.rank)}` : '');
    } else reply = L.doneNoXp(check.why);
    await api.answer(cq.id, check.ok ? `+${LIMITS.ownTaskXp} XP` : '');
    return api.edit(chatId, msgId, `${L.remind(esc(rem.text))}\n\n${reply}`);
  }
  // Отложить на 10 минут
  if (data.startsWith('s:')) {
    const id = Number(data.split(':')[1]);
    const rem = await db.prepare('SELECT * FROM reminders WHERE id = ? AND user_id = ?').bind(id, uid).first();
    await api.answer(cq.id);
    if (!rem) return;
    const at = nowMs + 10 * MIN;
    if (rem.repeat === 'none') {
      await db.prepare('UPDATE reminders SET due_at = ?, sent = 0, pre_sent = 1, active = 1 WHERE id = ?').bind(at, id).run();
    } else {
      // Повторяющееся не трогаем — ставим разовую копию
      await db.prepare('INSERT INTO reminders (user_id, text, due_at, repeat, created_at, pre_sent) VALUES (?, ?, ?, ?, ?, 1)')
        .bind(uid, rem.text, at, 'none', nowMs).run();
    }
    return api.edit(chatId, msgId, `${L.remind(esc(rem.text))}\n\n${L.snoozed(fmtTime(at))}`);
  }
  // Квест
  if (data.startsWith('q:')) {
    const res = await completeQuest(db, user, data.slice(2), nowMs);
    if (res.error) {
      await api.answer(cq.id, res.error === 'already' ? L.questAlready : res.error === 'rate' ? L.questRate : '');
      return;
    }
    await api.answer(cq.id, `+${res.xp} XP`);
    await sendQuests(api, db, user, nowMs, msgId);
    await notifyQuestResult(api, user, res);
    return;
  }
  return api.answer(cq.id);
}

export async function notifyQuestResult(api, user, res) {
  const L = t(user.lang);
  if (res.levelUp) await api.send(user.id, L.levelUp(res.levelUp.level, res.levelUp.rank));
  for (const p of res.passed.slice(0, 3)) {
    await api.send(user.id, L.overtook(esc(p.name)));
    await api.send(p.id, t(p.lang).overtaken(esc(user.nick || user.name)));
  }
}

export async function sendQuests(api, db, user, nowMs, editMsgId) {
  const L = t(user.lang);
  const qs = await questsToday(db, user, nowMs);
  const done = qs.filter(q => q.done).length;
  const rows = qs.map(q => [{
    text: `${q.done ? '✅' : '⬜️'} ${L.questNames[q.id]} · ${q.amount} ${L.units[q.unit]}${q.done ? '' : ` · +${q.xp}`}`,
    callback_data: `q:${q.id}`,
  }]);
  const text = L.questsTitle(done, qs.length);
  if (editMsgId) return api.edit(user.id, editMsgId, text, kb(rows));
  return api.send(user.id, text, kb(rows));
}

export async function sendTop(api, db, user, nowMs) {
  const L = t(user.lang);
  const members = await leagueGroup(db, user, nowMs);
  const left = weekEndsAt(nowMs) - nowMs;
  const d = Math.floor(left / 86400000), h = Math.floor((left % 86400000) / 3600000);
  const medals = ['🥇', '🥈', '🥉'];
  const lines = members.slice(0, 10).map((m, i) => {
    const me = m.id === user.id;
    const name = me ? `<b>${L.you} · ${esc(m.name)}</b>` : esc(m.name);
    return `${medals[i] || `${i + 1}.`} ${name} — ${m.points}`;
  });
  const myIdx = members.findIndex(m => m.id === user.id);
  if (myIdx >= 10) lines.push('…', `${myIdx + 1}. <b>${L.you} · ${esc(user.nick || user.name)}</b> — ${members[myIdx].points}`);
  return api.send(user.id, `${L.topTitle(L.leagues[user.league], `${d}d ${h}h`)}\n\n${lines.join('\n')}`);
}

function sendSettings(api, user, editMsgId) {
  const L = t(user.lang);
  const rows = [
    [{ text: user.hide_photo ? L.photoShow : L.photoHide, callback_data: 'p:toggle' }],
    [{ text: L.nickSet, callback_data: 'n:set' }],
  ];
  if (user.nick) rows.push([{ text: L.nickClear, callback_data: 'n:clear' }]);
  const text = L.settings(esc(user.nick || user.name), !!user.hide_photo);
  return editMsgId ? api.edit(user.id, editMsgId, text, kb(rows)) : api.send(user.id, text, kb(rows));
}

async function sendAppButton(api, env, user, text) {
  const L = t(user.lang);
  const url = env.APP_URL || '';
  const extra = url.startsWith('https://') ? kb([[{ text: `📱 ${L.openApp}`, web_app: { url } }]]) : {};
  return api.send(user.id, text || L.help, extra);
}

async function countRepeating(db, uid) {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE user_id = ? AND active = 1 AND repeat != 'none'").bind(uid).first();
  return r.n;
}

async function getPending(db, uid, nowMs) {
  const r = await db.prepare('SELECT data, created_at FROM pending WHERE user_id = ?').bind(uid).first();
  if (!r) return null;
  if (nowMs - r.created_at > 2 * 3600 * 1000) return null; // устарело
  return JSON.parse(r.data);
}
async function setPending(db, uid, data, nowMs) {
  await db.prepare('INSERT INTO pending (user_id, data, created_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, created_at = excluded.created_at')
    .bind(uid, JSON.stringify(data), nowMs).run();
}
async function clearPending(db, uid) {
  await db.prepare('DELETE FROM pending WHERE user_id = ?').bind(uid).run();
}
