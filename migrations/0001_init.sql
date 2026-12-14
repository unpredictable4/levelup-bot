-- База данных LEVEL UP (Cloudflare D1 / SQLite)

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,            -- Telegram user id (он же chat id в личке)
  name TEXT NOT NULL,
  lang TEXT NOT NULL DEFAULT 'uz',
  goal TEXT,
  photo_url TEXT,
  created_at INTEGER NOT NULL,
  xp INTEGER NOT NULL DEFAULT 0,
  level INTEGER NOT NULL DEFAULT 1,
  streak INTEGER NOT NULL DEFAULT 0,
  streak_day TEXT,                   -- последний день, засчитанный в серию
  league TEXT NOT NULL DEFAULT 'bronze',
  pm_pref INTEGER NOT NULL DEFAULT 0, -- сколько раз выбрал дневное время при уточнении
  voice_day TEXT, voice_count INTEGER NOT NULL DEFAULT 0,
  own_day TEXT, own_count INTEGER NOT NULL DEFAULT 0,
  rate_hour INTEGER NOT NULL DEFAULT 0, rate_count INTEGER NOT NULL DEFAULT 0,
  flagged INTEGER NOT NULL DEFAULT 0, -- подозрение на накрутку
  consent_at INTEGER,                -- когда согласился с политикой
  consent_ver INTEGER NOT NULL DEFAULT 0,
  nick TEXT,                         -- ник для топа вместо имени
  hide_photo INTEGER NOT NULL DEFAULT 0,
  last_seen INTEGER
);

CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  due_at INTEGER NOT NULL,           -- UTC ms
  repeat TEXT NOT NULL DEFAULT 'none',
  created_at INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  pre_sent INTEGER NOT NULL DEFAULT 0,
  sent INTEGER NOT NULL DEFAULT 0,
  last_done_due INTEGER NOT NULL DEFAULT 0 -- для какого срока уже нажали «Сделано»
);
CREATE INDEX IF NOT EXISTS rem_due ON reminders(active, due_at);
CREATE INDEX IF NOT EXISTS rem_user ON reminders(user_id, active);

-- Ожидание ответа на уточнение (время, утро/вечер)
CREATE TABLE IF NOT EXISTS pending (
  user_id INTEGER PRIMARY KEY,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS quest_log (
  user_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  quest_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  xp INTEGER NOT NULL,
  PRIMARY KEY (user_id, day, quest_id)
);

-- Очки лиги за неделю (только за квесты бота)
CREATE TABLE IF NOT EXISTS week_points (
  user_id INTEGER NOT NULL,
  week TEXT NOT NULL,
  points INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, week)
);

CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);

-- Заметки: голосовые/текстовые без времени
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS notes_user ON notes(user_id, created_at);

-- Новые поля users добавляются кодом (src/index.js, EXTRA_COLUMNS):
-- питомец, утреннее сообщение, тихие часы, лимит своих задач в час, откат серии.
