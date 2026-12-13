// Распознавание голоса и разбор фразы.
// По умолчанию — Cloudflare Workers AI (ничего подключать не нужно, бесплатно 10 000 «нейронов» в день).
// Если задан GROQ_API_KEY — используется Groq.
// Сначала всегда пробуем встроенный разбор (бесплатно и мгновенно); AI зовём, только если он не справился.
import { parseFallback, toLocal } from './logic.js';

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
Return ONLY JSON: {"text": string, "date": "YYYY-MM-DD" | null, "hh": 0-23 | null, "mm": 0-59, "ambiguous": boolean, "repeat": "none"|"daily"|"weekdays"|"weekly"}.
Rules:
- "text": the task itself in the user's language, short, without date/time words and without words like "eslat", "напомни".
- "date": only if the user named a day (ertaga/завтра = tomorrow, bugun/сегодня = today, indinga/послезавтра = +2 days, weekday names = next such day). Otherwise null.
- "hh": the hour in 24h. If the user said an hour 1–11 without morning/day/evening/night words (ertalab, kunduzi, tushdan keyin, kechqurun, kechasi, утром, днём, вечером, ночью) and without a 2-digit "HH:MM" form, keep that hour as said and set "ambiguous": true. Evening/day words → add 12.
- Numbers may be written as words (uch, besh, yetti, o'n, три, семь) — convert them.
- If no time at all, "hh": null.
- "repeat": har kuni/каждый день → daily; ish kunlari/по будням → weekdays; har hafta/каждую неделю → weekly.`;

function normalize(o, text) {
  let date = null;
  if (typeof o.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.date)) {
    const [y, m, d] = o.date.split('-').map(Number);
    date = { y, m, d };
  }
  const hh = Number.isInteger(o.hh) && o.hh >= 0 && o.hh <= 23 ? o.hh : null;
  const mm = Number.isInteger(o.mm) && o.mm >= 0 && o.mm <= 59 ? o.mm : 0;
  return {
    text: String(o.text || text).slice(0, 200),
    date, hh, mm,
    ambiguous: hh !== null && hh >= 1 && hh <= 11 && !!o.ambiguous,
    repeat: ['daily', 'weekdays', 'weekly'].includes(o.repeat) ? o.repeat : 'none',
  };
}

function extractJson(s) {
  const m = String(s || '').match(/\{[\s\S]*\}/);
  return m ? JSON.parse(m[0]) : null;
}

export async function parseReminder(env, text, nowMs) {
  // 1. Встроенный разбор: если нашёл время — AI не нужен
  const quick = parseFallback(text, nowMs);
  if (quick.hh !== null && quick.text && quick.text.length >= 2) return quick;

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
    return normalize(o, text);
  } catch (e) {
    console.log('parse fallback:', e.message);
    return quick;
  }
}
