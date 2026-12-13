// Тонкая обёртка над Telegram Bot API

export function tg(env) {
  const host = env.TG_API_BASE || 'https://api.telegram.org';
  const base = `${host}/bot${env.BOT_TOKEN}`;
  async function call(method, params = {}) {
    const r = await fetch(`${base}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) console.log(`tg ${method} failed:`, JSON.stringify(j).slice(0, 300));
    return j.result;
  }
  return {
    call,
    send: (chat_id, text, extra = {}) => call('sendMessage', { chat_id, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra }),
    edit: (chat_id, message_id, text, extra = {}) => call('editMessageText', { chat_id, message_id, text, parse_mode: 'HTML', ...extra }),
    answer: (callback_query_id, text) => call('answerCallbackQuery', { callback_query_id, text }),
    async sendDocument(chat_id, filename, content, caption) {
      const form = new FormData();
      form.append('chat_id', String(chat_id));
      form.append('document', new Blob([content], { type: 'application/json' }), filename);
      if (caption) form.append('caption', caption);
      const r = await fetch(`${base}/sendDocument`, { method: 'POST', body: form });
      return (await r.json().catch(() => ({}))).result;
    },
    async download(file_id) {
      const f = await call('getFile', { file_id });
      if (!f || !f.file_path) return null;
      const r = await fetch(`${host}/file/bot${env.BOT_TOKEN}/${f.file_path}`);
      if (!r.ok) return null;
      return { blob: await r.blob(), name: f.file_path.split('/').pop() };
    },
  };
}

export const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const kb = rows => ({ reply_markup: { inline_keyboard: rows } });

// Проверка подписи initData мини-приложения
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
export async function verifyInitData(initData, botToken, maxAgeSec = 86400) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const enc = new TextEncoder();
  const k1 = await crypto.subtle.importKey('raw', enc.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const secret = await crypto.subtle.sign('HMAC', k1, enc.encode(botToken));
  const k2 = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k2, enc.encode(check)));
  const hex = [...sig].map(b => b.toString(16).padStart(2, '0')).join('');
  if (hex !== hash) return null;
  const authDate = Number(params.get('auth_date') || 0);
  if (Date.now() / 1000 - authDate > maxAgeSec) return null;
  try { return JSON.parse(params.get('user') || 'null'); } catch { return null; }
}
