-- قاعدة بوت الرد الآلي (D1 خاصة بالبوت فقط، منفصلة تمامًا عن قاعدة المحرك)
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
-- المنشورات: كل منشور جديد يبدأ مغلقًا (enabled = 0)
CREATE TABLE IF NOT EXISTS posts (id TEXT PRIMARY KEY, title TEXT, enabled INTEGER NOT NULL DEFAULT 0, first_seen INTEGER NOT NULL);
-- كل تعليق يُسجَّل مرة واحدة فقط (comment_id مفتاح) فلا يُعالَج مرتين مهما أعادت ميتا إرساله
CREATE TABLE IF NOT EXISTS comments (
  comment_id TEXT PRIMARY KEY, post_id TEXT NOT NULL, user_id TEXT NOT NULL, user_name TEXT, text TEXT,
  ts INTEGER NOT NULL, handled TEXT NOT NULL DEFAULT 'new', note TEXT
);
CREATE INDEX IF NOT EXISTS comments_post ON comments (post_id, ts);
-- كل زبون: رسالة خاصة واحدة فقط في عمره، وتذكير علني واحد كل 24 ساعة كحد أقصى
CREATE TABLE IF NOT EXISTS customers (user_id TEXT PRIMARY KEY, psid TEXT, dm_at INTEGER, nudge_at INTEGER, replied_at INTEGER);
CREATE INDEX IF NOT EXISTS customers_psid ON customers (psid);
-- عدّادات السقوف (bucket مثل d:2026-12-30 أو h:2026-12-30T11)
CREATE TABLE IF NOT EXISTS counters (bucket TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS log (ts INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT);
-- الصفحات المسموح للبوت أن يعمل عليها (قائمة سماح): كل صفحة جديدة تبدأ مغلقة، ولا تُفعَّل بلا رمز
CREATE TABLE IF NOT EXISTS pages (id TEXT PRIMARY KEY, name TEXT, enabled INTEGER NOT NULL DEFAULT 0, added INTEGER NOT NULL);
