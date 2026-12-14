// Обработка сообщений и кнопок Telegram
import { t } from './i18n.js';
import { tg, kb, esc } from './tg.js';
import { parseReminder, transcribe, shortTitle } from './ai.js';
import { getUser, completeQuest, undoQuest, moveReminder, questsToday, leagueGroup, addXp, feedPet, deleteUserData, exportUserData } from './game.js';
import {
  resolveDue, fmtTime, toLocal, dayKey, LIMITS, reminderXpAllowed, rankFor, weekEndsAt, PET, isQuiet,
  nextOccurrence, hasEmoji, emojiFor,
} from './logic.js';

const MIN = 60000;
export const CONSENT_VERSION = 1; // поднять, если политика конфиденциальности изменится

const LANG_KB = kb([[{ text: "🇺🇿 O'zbekcha", callback_data: 'l:uz' }, { text: '🇷🇺 Русский', callback_data: 'l:ru' }]]);
const hasConsent = u => u && u.consent_at && u.consent_ver >= CONSENT_VERSION;
// Админы — Telegram ID через запятую в секрете ADMIN_IDS
export const isAdmin = (env, uid) => String(env.ADMIN_IDS || '').split(/[\s,]+/).filter(Boolean).includes(String(uid));
const MORNING_OPTS = [6, 7, 8, 9, 10, null];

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
  if (text === '/notes') return sendNotes(api, db, user);
  if (text === '/reminders') return sendReminderList(api, db, user, nowMs);
  if (text === '/id') return api.send(uid, L.myId(uid));
  if (/^\/(stats|unban|undo)(\s|$)/.test(text)) return adminCommand(env, api, db, user, text, nowMs);

  // Голосовое → текст
  let input = text;
  if (msg.voice || msg.audio) {
    const file = await api.download((msg.voice || msg.audio).file_id);
    input = await voiceToText(env, api, db, user, file, nowMs);
    if (!input) return;
  }
  if (!input) return;
  return processInput(env, api, db, user, input, !!msg.voice, text, nowMs);
}

// Голос → текст с дневным лимитом. Пишет в чат «Услышал: …». null — если не вышло.
export async function voiceToText(env, api, db, user, file, nowMs) {
  const L = t(user.lang), uid = user.id;
  const day = dayKey(nowMs);
  const used = user.voice_day === day ? user.voice_count : 0;
  if (used >= LIMITS.voicePerDay) { await api.send(uid, L.voiceLimit); return null; }
  await db.prepare('UPDATE users SET voice_day = ?, voice_count = ? WHERE id = ?').bind(day, used + 1, uid).run();
  user.voice_day = day; user.voice_count = used + 1;
  let input = null;
  try { input = file ? await transcribe(env, file.blob, file.name) : null; } catch (e) { console.log(e.message); }
  if (!input) { await api.send(uid, L.notUnderstood); return null; }
  await api.send(uid, L.heard(esc(input)));
  return input;
}

// Текст (или распознанный голос) → напоминание. Общий путь для чата и мини-приложения.
export async function processInput(env, api, db, user, input, isVoice, rawText, nowMs) {
  const L = t(user.lang), uid = user.id;
  // Ждём «другое время»?
  const pend = await getPending(db, uid, nowMs);
  if (pend && pend.awaitPetName && !isVoice) {
    const name = rawText.trim();
    if (!/^[\p{L}\p{N}' _-]{2,16}$/u.test(name)) return api.send(uid, L.petNameBad);
    return setPetName(env, api, db, user, name);
  }
  if (pend && pend.awaitNick && !isVoice) {
    const nick = rawText.trim();
    if (!/^[\p{L}\p{N}_]{2,20}$/u.test(nick)) return api.send(uid, L.nickBad);
    await db.prepare('UPDATE users SET nick = ? WHERE id = ?').bind(nick, uid).run();
    await clearPending(db, uid);
    return api.send(uid, L.nickOk(esc(nick)));
  }
  if (pend && pend.editRem) {
    const rem = await getRem(db, uid, pend.editRem);
    await clearPending(db, uid);
    if (!rem) return api.send(uid, L.remGone);
    const text = input.trim().slice(0, 120);
    const title = hasEmoji(text) ? text : `${emojiFor(text)} ${text.charAt(0).toUpperCase()}${text.slice(1)}`;
    await db.prepare('UPDATE reminders SET text = ? WHERE id = ?').bind(title, rem.id).run();
    return api.send(uid, L.edited(esc(title)));
  }
  if (pend && pend.retime) {
    const rem = await getRem(db, uid, pend.retime);
    const p = await parseReminder(env, input, nowMs);
    if (!rem) { await clearPending(db, uid); return api.send(uid, L.remGone); }
    if (p.hh === null) return api.send(uid, L.typeTime);
    // «soat 3» без части дня — берём ближайшее из 03:00 и 15:00
    let { due } = resolveDue({ ...p, ambiguous: false }, nowMs);
    if (p.ambiguous) {
      const pm = resolveDue({ ...p, hh: p.hh + 12, ambiguous: false }, nowMs).due;
      if (pm < due) due = pm;
    }
    await clearPending(db, uid);
    return doMove(api, db, user, rem, due, nowMs);
  }
  if (pend && pend.awaitTime) {
    const p = await parseReminder(env, input, nowMs);
    if (p.hh === null) return api.send(uid, L.typeTime);
    const merged = { ...pend.parsed, hh: p.hh, mm: p.mm, ambiguous: p.ambiguous, date: p.date || pend.parsed.date, intent: true };
    return finishParsed(api, db, user, merged, nowMs, pend.noteId);
  }

  const parsed = await parseReminder(env, input, nowMs);
  // Напоминание — короткое дело с эмодзи; заметка — словами человека
  if (parsed.intent && parsed.text) {
    parsed.raw = input.slice(0, 300);
    parsed.text = await shortTitle(env, input, parsed);
  }
  return finishParsed(api, db, user, parsed, nowMs);
}

// Решаем: сохранить, спросить утро/вечер или спросить время
async function finishParsed(api, db, user, parsed, nowMs, noteId = null) {
  const L = t(user.lang);
  if (!parsed.text || parsed.text.length < 2) return api.send(user.id, L.notUnderstood);

  // Нет времени и нет признаков напоминания — сохраняем как заметку
  if (parsed.hh === null && !parsed.intent && !noteId) {
    const n = await db.prepare('INSERT INTO notes (user_id, text, created_at) VALUES (?, ?, ?) RETURNING id')
      .bind(user.id, parsed.text.slice(0, 500), nowMs).first();
    return api.send(user.id, L.noteSaved(esc(parsed.text)), kb([[{ text: L.noteTimeBtn, callback_data: `nt:${n.id}` }]]));
  }

  if (parsed.hh === null) {
    await setPending(db, user.id, { parsed, noteId }, nowMs);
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
      await setPending(db, user.id, { parsed, noteId }, nowMs);
      const h = parsed.hh, mm = String(parsed.mm || 0).padStart(2, '0');
      return api.send(user.id, L.askAmPm(h, mm), kb([[
        { text: `${h + 12}:${mm}`, callback_data: `a:${h + 12}` },
        { text: `${String(h).padStart(2, '0')}:${mm}`, callback_data: `a:${h}` },
      ]]));
    }
  }
  return saveReminder(api, db, user, parsed, nowMs, noteId);
}

async function saveReminder(api, db, user, parsed, nowMs, noteId = null) {
  const L = t(user.lang);
  if (noteId) await db.prepare('DELETE FROM notes WHERE id = ? AND user_id = ?').bind(noteId, user.id).run();
  const { due, movedToTomorrow } = resolveDue(parsed, nowMs);
  let repeat = parsed.repeat || 'none';
  if (repeat !== 'none' && (await countRepeating(db, user.id)) >= LIMITS.freeRepeating) {
    repeat = 'none';
    await api.send(user.id, L.repeatLimit(LIMITS.freeRepeating));
  }
  const r = await db.prepare('INSERT INTO reminders (user_id, text, due_at, repeat, created_at, heard) VALUES (?, ?, ?, ?, ?, ?) RETURNING id')
    .bind(user.id, parsed.text.slice(0, 200), due, repeat, nowMs, parsed.raw || null).first();
  await clearPending(db, user.id);

  const lt = toLocal(due), ln = toLocal(nowMs);
  const sameDay = lt.y === ln.y && lt.m === ln.m && lt.d === ln.d;
  const isTomorrow = dayKey(due) === dayKey(nowMs + 86400000);
  const dayWord = sameDay ? L.today : isTomorrow ? L.tomorrow : `${String(lt.d).padStart(2, '0')}.${String(lt.m).padStart(2, '0')}`;
  let out = L.saved(`${dayWord}, ${fmtTime(due)}`, esc(parsed.text));
  if (movedToTomorrow) out += `\n${L.savedTomorrow}`;
  if (due - nowMs > 30 * MIN) out += `\n${L.preNote(fmtTime(due))}`;
  if (parsed.raw) out += `\n\n<i>${L.heardShort}: «${esc(parsed.raw)}»</i>`;
  const buttons = remButtons(L, r.id);
  if (repeat === 'none') buttons.push([{ text: L.repeatBtn, callback_data: `r:${r.id}` }]);
  else out += `\n${L.repeatOn}`;
  return api.send(user.id, out, kb(buttons));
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
    if (user.pet_name) return sendAppButton(api, env, user, L.ready(esc(user.name)));
    return api.send(uid, L.petColorAsk, kb(pairs(PET.colors.map(c => ({ text: L.petColors[c], callback_data: `pc:${c}` })))));
  }
  // Цвет питомца
  if (data.startsWith('pc:')) {
    const color = PET.colors.includes(data.slice(3)) ? data.slice(3) : 'orange';
    await db.prepare('UPDATE users SET pet_color = ? WHERE id = ?').bind(color, uid).run();
    await api.answer(cq.id);
    await api.edit(chatId, msgId, L.petColors[color]);
    await setPending(db, uid, { awaitPetName: true }, nowMs);
    return api.send(uid, L.petNameAsk(PET.defaultName), kb([[{ text: PET.defaultName, callback_data: 'pn:def' }]]));
  }
  if (data === 'pn:def') {
    await api.answer(cq.id);
    await api.call('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
    return setPetName(env, api, db, user, PET.defaultName);
  }
  // ---------- Управление напоминанием ----------
  if (/^(ra|re|rt|rm|rtm|rto|rd|rd1|rda):/.test(data)) {
    const [act, idS, arg] = data.split(':');
    const rem = await getRem(db, uid, Number(idS));
    await api.answer(cq.id);
    if (!rem) return api.edit(chatId, msgId, L.remGone);
    const when = whenText(L, rem.due_at, nowMs);
    if (act === 'ra') return api.send(uid, L.remActions(esc(rem.text), when), kb(remButtons(L, rem.id)));
    if (act === 're') { await setPending(db, uid, { editRem: rem.id }, nowMs); return api.send(uid, L.editAsk); }
    if (act === 'rt') return api.send(uid, `${esc(rem.text)}\n${L.timeAsk}`, kb([
      [{ text: L.plus10, callback_data: `rm:${rem.id}:10` }, { text: L.plus60, callback_data: `rm:${rem.id}:60` }],
      [{ text: L.tmrSame, callback_data: `rtm:${rem.id}` }],
      [{ text: L.otherTime, callback_data: `rto:${rem.id}` }],
    ]));
    if (act === 'rm') {
      const base = Math.max(nowMs, rem.active ? rem.due_at : nowMs);
      await api.call('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
      return doMove(api, db, user, rem, base + Number(arg) * MIN, nowMs);
    }
    if (act === 'rtm') {
      const l = toLocal(rem.due_at), n = toLocal(nowMs + 86400000);
      const due = resolveDue({ date: { y: n.y, m: n.m, d: n.d }, hh: l.hh, mm: l.mm }, nowMs).due;
      await api.call('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
      return doMove(api, db, user, rem, due, nowMs);
    }
    if (act === 'rto') { await setPending(db, uid, { retime: rem.id }, nowMs); return api.send(uid, L.timeTypeAsk); }
    if (act === 'rd') {
      if (rem.repeat !== 'none') return api.send(uid, L.delAskRepeat, kb([[{ text: L.delOnce, callback_data: `rd1:${rem.id}` }, { text: L.delAll, callback_data: `rda:${rem.id}` }]]));
      await db.prepare('DELETE FROM reminders WHERE id = ?').bind(rem.id).run();
      return api.edit(chatId, msgId, `${esc(rem.text)}\n${L.deleted}`);
    }
    if (act === 'rda') {
      await db.prepare('DELETE FROM reminders WHERE id = ?').bind(rem.id).run();
      return api.edit(chatId, msgId, `${esc(rem.text)}\n${L.deleted}`);
    }
    if (act === 'rd1') {
      let next = nextOccurrence(rem.due_at, rem.repeat);
      while (next <= nowMs) next = nextOccurrence(next, rem.repeat);
      await db.prepare('UPDATE reminders SET due_at = ?, pre_sent = 0 WHERE id = ?').bind(next, rem.id).run();
      return api.edit(chatId, msgId, `${esc(rem.text)}\n${L.skipped(whenText(L, next, nowMs))}`);
    }
  }
  // Заметка → поставить время
  if (data.startsWith('nt:')) {
    const note = await db.prepare('SELECT * FROM notes WHERE id = ? AND user_id = ?').bind(Number(data.slice(3)), uid).first();
    await api.answer(cq.id);
    if (!note) return;
    await api.call('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
    return finishParsed(api, db, user, { text: note.text, date: null, hh: null, mm: 0, ambiguous: false, repeat: 'none', intent: true }, nowMs, note.id);
  }
  if (data.startsWith('nd:')) {
    await db.prepare('DELETE FROM notes WHERE id = ? AND user_id = ?').bind(Number(data.slice(3)), uid).run();
    await api.answer(cq.id, '🗑');
    return sendNotes(api, db, user, msgId);
  }
  // Настройки: утро и тихие часы
  if (data === 'm:next') {
    const i = MORNING_OPTS.indexOf(user.morning_hh ?? null);
    user.morning_hh = MORNING_OPTS[(i + 1) % MORNING_OPTS.length];
    await db.prepare('UPDATE users SET morning_hh = ? WHERE id = ?').bind(user.morning_hh, uid).run();
    await api.answer(cq.id);
    return sendSettings(api, user, msgId);
  }
  if (data === 'qt') {
    user.quiet = user.quiet ? 0 : 1;
    await db.prepare('UPDATE users SET quiet = ? WHERE id = ?').bind(user.quiet, uid).run();
    await api.answer(cq.id);
    return sendSettings(api, user, msgId);
  }
  // Админ: отмена квеста у игрока
  if (data.startsWith('u:')) {
    if (!isAdmin(env, uid)) return api.answer(cq.id, L.adminOnly);
    const [, targetS, qid] = data.split(':');
    const target = await getUser(db, Number(targetS));
    if (!target) return api.answer(cq.id, L.adminNoUser);
    const res = await undoQuest(db, target, qid, nowMs, { force: true });
    await api.answer(cq.id, res.ok ? `−${res.xp} XP` : '');
    if (res.ok) await api.send(uid, L.adminUndone(L.questNames[qid] || qid, res.xp));
    return sendAdminUndo(api, db, user, target, nowMs, msgId);
  }
  // Утро/вечер
  if (data.startsWith('a:')) {
    const pend = await getPending(db, uid, nowMs);
    await api.answer(cq.id);
    if (!pend) return;
    const hh = Number(data.slice(2));
    if (hh >= 12) await db.prepare('UPDATE users SET pm_pref = pm_pref + 1 WHERE id = ?').bind(uid).run();
    await api.edit(chatId, msgId, `🕒 ${String(hh).padStart(2, '0')}:${String(pend.parsed.mm || 0).padStart(2, '0')}`);
    return saveReminder(api, db, user, { ...pend.parsed, hh, ambiguous: false }, nowMs, pend.noteId);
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
    return saveReminder(api, db, user, { ...pend.parsed, hh: h, mm: m, ambiguous: false }, nowMs, pend.noteId);
  }
  // Повторять каждый день
  if (data.startsWith('r:')) {
    const id = Number(data.slice(2));
    if ((await countRepeating(db, uid)) >= LIMITS.freeRepeating) return api.answer(cq.id, L.repeatLimit(LIMITS.freeRepeating));
    await db.prepare("UPDATE reminders SET repeat = 'daily' WHERE id = ? AND user_id = ?").bind(id, uid).run();
    await api.answer(cq.id);
    return api.call('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: remButtons(L, id) } })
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
    const hour = Math.floor(nowMs / 3600000);
    const ownHour = user.own_hour === hour ? user.own_hour_count : 0;
    const check = reminderXpAllowed({ xp_awarded: rem.last_done_due === due, no_xp: rem.no_xp, due_at: due, created_at: rem.created_at }, nowMs, ownToday, ownHour);
    await db.prepare('UPDATE reminders SET last_done_due = ? WHERE id = ?').bind(due, rem.id).run();
    let reply;
    if (check.ok) {
      await db.prepare('UPDATE users SET own_day = ?, own_count = ?, own_hour = ?, own_hour_count = ? WHERE id = ?').bind(day, ownToday + 1, hour, ownHour + 1, uid).run();
      const lu = await addXp(db, user, LIMITS.ownTaskXp);
      await feedPet(db, user, PET.ownFood, nowMs);
      reply = L.doneXp(LIMITS.ownTaskXp) + (lu ? `\n\n${L.levelUp(lu.level, lu.rank)}` : '');
    } else reply = check.why === 'hour' ? L.doneNoXpHour : L.doneNoXp(check.why);
    await api.answer(cq.id, check.ok ? `+${LIMITS.ownTaskXp} XP` : '');
    return api.edit(chatId, msgId, `${L.remind(esc(rem.text))}\n\n${reply}`, kb([[{ text: L.laterBtn, callback_data: `rt:${rem.id}` }]]));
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
      await api.answer(cq.id, res.error === 'already' ? L.questAlready : '');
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
    if (!isQuiet(Date.now())) await api.send(p.id, t(p.lang).overtaken(esc(user.nick || user.name)));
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
  rows.push([{ text: L.morningBtn(user.morning_hh ?? null), callback_data: 'm:next' }]);
  rows.push([{ text: L.quietBtn(!!user.quiet), callback_data: 'qt' }]);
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

const pairs = items => items.reduce((rows, b, i) => (i % 2 ? rows[rows.length - 1].push(b) : rows.push([b]), rows), []);

async function setPetName(env, api, db, user, name) {
  const L = t(user.lang);
  await db.prepare('UPDATE users SET pet_name = ?, pet_food = 60, pet_food_at = ? WHERE id = ?').bind(name, Date.now(), user.id).run();
  await clearPending(db, user.id);
  user.pet_name = name;
  await api.send(user.id, L.petNameOk(esc(name)));
  return sendAppButton(api, env, user, L.ready(esc(user.name)));
}

export async function sendNotes(api, db, user, editMsgId) {
  const L = t(user.lang);
  const { results } = await db.prepare('SELECT id, text FROM notes WHERE user_id = ? ORDER BY created_at DESC LIMIT 20').bind(user.id).all();
  if (!results.length) return editMsgId ? api.edit(user.id, editMsgId, L.notesEmpty) : api.send(user.id, L.notesEmpty);
  const text = `${L.notesTitle(results.length)}\n\n${results.map((n, i) => `${i + 1}. ${esc(n.text)}`).join('\n')}`;
  const rows = results.slice(0, 10).map((n, i) => [{ text: `${i + 1}. ${L.noteTimeBtn}`, callback_data: `nt:${n.id}` }, { text: `${i + 1}. 🗑`, callback_data: `nd:${n.id}` }]);
  return editMsgId ? api.edit(user.id, editMsgId, text, kb(rows)) : api.send(user.id, text, kb(rows));
}

// ---------- Админ ----------
async function adminCommand(env, api, db, user, text, nowMs) {
  const L = t(user.lang);
  if (!isAdmin(env, user.id)) return api.send(user.id, L.adminOnly);
  const [cmd, arg] = text.split(/\s+/);
  const target = arg ? await getUser(db, Number(arg)) : user;
  if (arg && !target) return api.send(user.id, L.adminNoUser);
  if (cmd === '/stats') {
    const day = dayKey(nowMs), startDay = nowMs - 86400000, week = nowMs - 7 * 86400000;
    const one = async (q, ...b) => (await db.prepare(q).bind(...b).first()).n;
    const s = {
      users: await one('SELECT COUNT(*) AS n FROM users'),
      today: await one('SELECT COUNT(*) AS n FROM users WHERE last_seen >= ?', startDay),
      week: await one('SELECT COUNT(*) AS n FROM users WHERE last_seen >= ?', week),
      quests: await one('SELECT COUNT(*) AS n FROM quest_log WHERE day = ?', day),
      rem: await one('SELECT COUNT(*) AS n FROM reminders WHERE active = 1'),
      voice: await one('SELECT COALESCE(SUM(voice_count), 0) AS n FROM users WHERE voice_day = ?', day),
    };
    return api.send(user.id, L.adminStats(s));
  }
  if (cmd === '/unban') {
    await db.prepare('UPDATE users SET rate_count = 0, own_count = 0, own_hour_count = 0, voice_count = 0, flagged = 0 WHERE id = ?').bind(target.id).run();
    return api.send(user.id, L.adminUnbanned(`${esc(target.nick || target.name)} (${target.id})`));
  }
  if (cmd === '/undo') return sendAdminUndo(api, db, user, target, nowMs);
}

async function sendAdminUndo(api, db, admin, target, nowMs, editMsgId) {
  const L = t(admin.lang);
  const qs = (await questsToday(db, target, nowMs)).filter(q => q.done);
  const text = L.adminUndoPick(`${esc(target.nick || target.name)} (${target.id})`, qs.length);
  const rows = qs.map(q => [{ text: `↩️ ${L.questNames[q.id]} · −${q.xp}`, callback_data: `u:${target.id}:${q.id}` }]);
  return editMsgId ? api.edit(admin.id, editMsgId, text, kb(rows)) : api.send(admin.id, text, kb(rows));
}

// ---------- Напоминания: общие помощники ----------
const getRem = (db, uid, id) => db.prepare('SELECT * FROM reminders WHERE id = ? AND user_id = ?').bind(Number(id), uid).first();
const remButtons = (L, id) => [[
  { text: L.editBtn, callback_data: `re:${id}` }, { text: L.timeBtn, callback_data: `rt:${id}` }, { text: L.delBtn, callback_data: `rd:${id}` },
]];
export function whenText(L, due, nowMs) {
  const d = dayKey(due), l = toLocal(due);
  const day = d === dayKey(nowMs) ? L.today : d === dayKey(nowMs + 86400000) ? L.tomorrow : `${String(l.d).padStart(2, '0')}.${String(l.m).padStart(2, '0')}`;
  return `${day}, ${fmtTime(due)}`;
}
async function doMove(api, db, user, rem, due, nowMs) {
  const L = t(user.lang);
  const moved = await moveReminder(db, rem, due, nowMs);
  let out = `${esc(rem.text)}\n${L.moved(whenText(L, due, nowMs))}`;
  if (moved.no_xp && !rem.no_xp) out += `\n${L.movedNoXp}`;
  return api.send(user.id, out, kb(remButtons(L, rem.id)));
}
export async function sendReminderList(api, db, user, nowMs) {
  const L = t(user.lang);
  const { results } = await db.prepare('SELECT id, text, due_at, repeat FROM reminders WHERE user_id = ? AND active = 1 ORDER BY due_at LIMIT 30').bind(user.id).all();
  if (!results.length) return api.send(user.id, L.remListEmpty);
  const rows = results.map(r => [{ text: `${fmtTime(r.due_at)} · ${r.text}`.slice(0, 60), callback_data: `ra:${r.id}` }]);
  return api.send(user.id, L.remList(results.length), kb(rows));
}
