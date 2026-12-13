// Работа с Groq: распознавание голоса и разбор фразы. Без ключа — запасной разбор.
import { parseFallback, toLocal } from './logic.js';

const GROQ = 'https://api.groq.com/openai/v1';

export async function transcribe(env, audioBlob, filename = 'voice.ogg') {
  if (!env.GROQ_API_KEY) return null;
  const form = new FormData();
  form.append('file', audioBlob, filename);
  form.append('model', env.GROQ_STT_MODEL || 'whisper-large-v3');
  form.append('response_format', 'json');
  form.append('temperature', '0');
  // Подсказка модели: узбекские и русские слова про время и дела
  form.append('prompt', "Ertaga soat 7 da yugurishga chiqishni eslat. Bugun kechqurun kitob o'qish. Завтра в 19:00 напомни про спортзал.");
  const r = await fetch(`${GROQ}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.GROQ_API_KEY}` },
    body: form,
  });
  if (!r.ok) throw new Error(`stt ${r.status}: ${await r.text()}`);
  const j = await r.json();
  return (j.text || '').trim();
}

const SYSTEM = `You extract reminders from short Uzbek (Latin or Cyrillic) or Russian messages.
Return ONLY JSON: {"text": string, "date": "YYYY-MM-DD" | null, "hh": 0-23 | null, "mm": 0-59, "ambiguous": boolean, "repeat": "none"|"daily"|"weekdays"|"weekly"}.
Rules:
- "text": the task itself in the user's language, short, without date/time words and without words like "eslat", "напомни".
- "date": only if the user named a day (ertaga/завтра = tomorrow, bugun/сегодня = today, indinga/послезавтра = +2 days, weekday names = next such day). Otherwise null.
- "hh": the hour in 24h. If the user said an hour 1–11 without morning/day/evening/night words (ertalab, kunduzi, tushdan keyin, kechqurun, kechasi, утром, днём, вечером, ночью) and without a 2-digit "HH:MM" form, keep that hour as said and set "ambiguous": true. Evening/day words → add 12.
- If no time at all, "hh": null.
- "repeat": har kuni/каждый день → daily; ish kunlari/по будням → weekdays; har hafta/каждую неделю → weekly.`;

export async function parseReminder(env, text, nowMs) {
  if (!env.GROQ_API_KEY) return parseFallback(text, nowMs);
  const l = toLocal(nowMs);
  const nowStr = `${l.y}-${String(l.m).padStart(2, '0')}-${String(l.d).padStart(2, '0')} ${String(l.hh).padStart(2, '0')}:${String(l.mm).padStart(2, '0')}, weekday ${l.dow} (0=Sunday), Asia/Tashkent`;
  try {
    const r = await fetch(`${GROQ}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.GROQ_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: env.GROQ_TEXT_MODEL || 'llama-3.3-70b-versatile',
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: `Now: ${nowStr}\nMessage: ${text}` },
        ],
      }),
    });
    if (!r.ok) throw new Error(`llm ${r.status}`);
    const j = await r.json();
    const o = JSON.parse(j.choices[0].message.content);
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
  } catch (e) {
    console.log('parse fallback:', e.message);
    return parseFallback(text, nowMs);
  }
}
