// Распознавание голоса и разбор фразы.
// По умолчанию — Cloudflare Workers AI (ничего подключать не нужно, бесплатно 10 000 «нейронов» в день).
// Если задан GROQ_API_KEY — используется Groq.
// Сначала всегда пробуем встроенный разбор (бесплатно и мгновенно); AI зовём, только если он не справился.
import { parseFallback, toLocal, tidyTitle, hasEmoji, emojiFor } from './logic.js';

const GROQ = 'https://api.groq.com/openai/v1';
const HINT = "Ertaga soat 7 da yugurishga chiqishni eslat. Bugun kechqurun kitob o'qish. Завтра в 19:00 напомни про спортзал.";

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export async function transcribe(env, audioBlob, filename = 'voice.ogg') {
  if (env.GROQ_API_KEY) {
    const form = new FormData();
    form.append('file', audioBlob, filename);
    form.append('model', env.GROQ_STT_MODEL || 'whisper-large-v3');
    form.append('response_format', 'json');
    form.append('temperature', '0');
    form.append('prompt', HINT);
    const r = await fetch(`${GROQ}/audio/transcriptions`, { method: 'POST', headers: { Authorization: `Bearer ${env.GROQ_API_KEY}` }, body: form });
    if (!r.ok) throw new Error(`stt ${r.status}: ${await r.text()}`);
    return ((await r.json()).text || '').trim();
  }
  if (env.AI) {
    const audio = toBase64(await audioBlob.arrayBuffer());
    const res = await env.AI.run(env.CF_STT_MODEL || '@cf/openai/whisper-large-v3-turbo', { audio, initial_prompt: HINT });
    return String(res?.text || '').trim();
  }
  return null;
}

const SYSTEM = `You extract reminders from short Uzbek (Latin or Cyrillic) or Russian messages.
Return ONLY JSON: {"text": string, "title": string, "date": "YYYY-MM-DD" | null, "hh": 0-23 | null, "mm": 0-59, "in_minutes": number | null, "ambiguous": boolean, "repeat": "none"|"daily"|"weekdays"|"weekly", "is_reminder": boolean}.
Rules:
- "text": the task itself in the user's language, short, without date/time words and without words like "eslat", "напомни".
- "title": the same task as a short to-do item (2–7 words): one fitting emoji first, then a verb in infinitive/noun form, keep names and key details, no filler ("что нужно", "мне надо", "kerakligini", "не забыть"). Same language as the message. Example: "напомни мне в 7 утра что нужно позвонить Сардору насчёт договора" → "📞 Позвонить Сардору — про договор"; "ertaga Sardorga qo'ng'iroq qilishim kerakligini eslat" → "📞 Sardorga qo'ng'iroq qilish".
- "is_reminder": false if the message is just a note to keep (no time, no day, no "remind" words), true otherwise.
- "in_minutes": for relative time ("через 30 минут", "yarim soatdan keyin", "2 soatdan keyin", "через час") — minutes from now; then date and hh are null.
- "date": only if the user named a day (ertaga/завтра = tomorrow, bugun/сегодня = today, indinga/послезавтра = +2 days, weekday names = next such day). Otherwise null.
- "hh": the hour in 24h. Time written with minutes ("8:30", "11.12") is never ambiguous. "yarim" after an hour or "пол-" before an hour means :30 ("8 yarimda" = 8:30, "полдевятого" = 8:30). "tush payti"/"полдень" = 12:00, "yarim tun"/"полночь" = 00:00. If the user said an hour 1–11 without morning/day/evening/night words (ertalab, kunduzi, tushdan keyin, kechqurun, kechasi, утром, днём, вечером, ночью) and without a 2-digit "HH:MM" form, keep that hour as said and set "ambiguous": true. Evening/day words → add 12.
- Numbers may be written as words (uch, besh, yetti, o'n, три, семь) — convert them.
- If no time at all, "hh": null.
- "repeat": har kuni/каждый день → daily; ish kunlari/по будням → weekdays; har hafta/каждую неделю → weekly.`;

function normalize(o, text, quick, nowMs) {
  let date = null;
  const rel = Number(o.in_minutes);
  if (Number.isFinite(rel) && rel > 0 && rel < 7 * 24 * 60) {
    const l = toLocal(nowMs + Math.round(rel) * 60000);
    return { text: String(o.text || quick.text || text).slice(0, 200), title: o.title ? String(o.title).slice(0, 120) : null,
      date: { y: l.y, m: l.m, d: l.d }, hh: l.hh, mm: l.mm, ambiguous: false, repeat: 'none', intent: true, wd: false };
  }
  if (typeof o.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.date)) {
    const [y, m, d] = o.date.split('-').map(Number);
    date = { y, m, d };
  }
  const hh = Number.isInteger(o.hh) && o.hh >= 0 && o.hh <= 23 ? o.hh : null;
  const mm = Number.isInteger(o.mm) && o.mm >= 0 && o.mm <= 59 ? o.mm : 0;
  const repeat = ['daily', 'weekdays', 'weekly'].includes(o.repeat) ? o.repeat : 'none';
  return {
    text: String(o.text || quick.text || text).slice(0, 200),
    title: o.title ? String(o.title).slice(0, 120) : null,
    date, hh, mm,
    ambiguous: hh !== null && hh >= 1 && hh <= 11 && !!o.ambiguous,
    repeat,
    intent: quick.intent || o.is_reminder !== false || hh !== null || !!date || repeat !== 'none',
    wd: false,
  };
}

function extractJson(s) {
  const m = String(s || '').match(/\{[\s\S]*\}/);
  return m ? JSON.parse(m[0]) : null;
}

export async function parseReminder(env, text, nowMs) {
  // 1. Встроенный разбор: если нашёл время и текст чистый — AI не нужен
  const quick = parseFallback(text, nowMs);
  if (quick.hh !== null && quick.text && quick.text.length >= 2 && !quick.dirty) return quick;
  // Нет ни времени, ни признаков напоминания, ни цифр — это заметка, AI не зовём
  if (quick.hh === null && !quick.intent && !/\d/.test(text)) return quick;

  const l = toLocal(nowMs);
  const nowStr = `${l.y}-${String(l.m).padStart(2, '0')}-${String(l.d).padStart(2, '0')} ${String(l.hh).padStart(2, '0')}:${String(l.mm).padStart(2, '0')}, weekday ${l.dow} (0=Sunday), Asia/Tashkent`;
  const messages = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `Now: ${nowStr}\nMessage: ${text}` },
  ];
  try {
    let o = null;
    if (env.GROQ_API_KEY) {
      const r = await fetch(`${GROQ}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.GROQ_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: env.GROQ_TEXT_MODEL || 'llama-3.3-70b-versatile', temperature: 0, response_format: { type: 'json_object' }, messages }),
      });
      if (!r.ok) throw new Error(`llm ${r.status}`);
      o = JSON.parse((await r.json()).choices[0].message.content);
    } else if (env.AI) {
      const res = await env.AI.run(env.CF_TEXT_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast', { messages, temperature: 0, max_tokens: 200 });
      const out = typeof res?.response === 'string' ? res.response : JSON.stringify(res?.response ?? '');
      o = typeof res?.response === 'object' && res.response ? res.response : extractJson(out);
    }
    if (!o) return quick;
    const n = normalize(o, text, quick, nowMs);
    // AI не нашёл время, а встроенный разбор нашёл — берём время из встроенного, текст из AI
    if (n.hh === null && quick.hh !== null) return { ...quick, text: n.text || quick.text, title: n.title };
    return n;
  } catch (e) {
    console.log('parse fallback:', e.message);
    return quick;
  }
}

// Короткое дело из длинной фразы: «напомни мне в 7, что нужно позвонить Сардору» → «📞 Позвонить Сардору».
// Если разбор уже сделал AI — берём его title. Иначе отдельный короткий запрос. Без AI — правила.
const TITLE_SYSTEM = `Rewrite a reminder phrase (Uzbek Latin/Cyrillic or Russian) as a short to-do item, 2–7 words.
Start with ONE fitting emoji, then a verb in infinitive/noun form. Keep names, places and key details exactly. Drop date/time words, "remind", and filler ("что нужно", "мне надо", "не забыть", "kerakligini", "eslat").
Answer in the same language as the phrase. Return ONLY the to-do text, nothing else.
Examples:
напомни мне завтра в 7 утра что нужно позвонить Сардору насчёт договора → 📞 Позвонить Сардору — про договор
ertaga soat 7 da Sardorga qo'ng'iroq qilishim kerakligini eslat → 📞 Sardorga qo'ng'iroq qilish
не забыть бы купить молоко и хлеб вечером → 🛒 Купить молоко и хлеб
kechqurun zalga borishim kerak → 🏋️ Zalga borish`;

export async function shortTitle(env, raw, parsed) {
  const fallback = tidyTitle(parsed.text || raw);
  let title = parsed.title || null;
  if (!title) {
    try {
      const messages = [{ role: 'system', content: TITLE_SYSTEM }, { role: 'user', content: raw }];
      if (env.GROQ_API_KEY) {
        const r = await fetch(`${GROQ}/chat/completions`, {
          method: 'POST', headers: { Authorization: `Bearer ${env.GROQ_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: env.GROQ_TEXT_MODEL || 'llama-3.3-70b-versatile', temperature: 0, max_tokens: 40, messages }),
        });
        if (r.ok) title = (await r.json()).choices[0].message.content;
      } else if (env.AI) {
        const res = await env.AI.run(env.CF_TEXT_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast', { messages, temperature: 0, max_tokens: 40 });
        title = typeof res?.response === 'string' ? res.response : null;
      }
    } catch (e) { console.log('title fallback:', e.message); }
  }
  title = String(title || '').split('\n')[0].replace(/^["«»“”'\s→-]+|["«»“”'\s]+$/g, '').trim();
  // Защита от странных ответов: слишком длинно, пусто или нет букв — берём правила
  if (!title || title.length > 90 || !/\p{L}/u.test(title)) return fallback;
  return hasEmoji(title) ? title : `${emojiFor(title)} ${title}`;
}
