// اختبارات بوت الرد الآلي بأحداث ميتا وهمية وقاعدة SQLite حقيقية وGraph وهمي. تشغيل: node test/bot.test.mjs
import { DatabaseSync } from "node:sqlite"; import fs from "node:fs"; import path from "node:path";
import worker, { hmacHex } from "../src/index.js";
const sql = new DatabaseSync(":memory:"); sql.exec(fs.readFileSync(path.resolve(import.meta.dirname, "../schema.sql"), "utf8"));
const mk = q => { const st = sql.prepare(q); let a = []; const o = { bind(...x) { a = x; return o; },
  async first() { return st.get(...a) || null; }, async all() { return { results: st.all(...a) }; }, async run() { const r = st.run(...a); return { meta: { changes: Number(r.changes) } }; } }; return o; };
const DB = { prepare: mk };
sql.exec("INSERT INTO pages (id, name, enabled, added) VALUES ('10001', 'صفحة التجربة', 1, 1)");
const env = { DB, APP_SECRET: "appsecret", VERIFY_TOKEN: "vt", PAGE_TOKEN: "TOKEN123", ADMIN_TOKEN: "adm", PAGE_ID: "10001", DRY_RUN: "1", DAILY_CAP: "5", HOURLY_CAP: "40", GRAPH_VERSION: "v23.0" };
let fail = 0; const ok = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) fail++; };
const calls = []; let graphMode = "ok";
globalThis.fetch = async (u, o) => {
  calls.push({ u: String(u), body: JSON.parse(o.body), auth: o.headers.authorization });
  if (graphMode === "ok") return new Response(JSON.stringify({ id: "x", recipient_id: "PSID-" + calls.length }), { status: 200 });
  if (graphMode === "auth") return new Response(JSON.stringify({ error: { code: 190, message: "token" } }), { status: 400 });
  return new Response(JSON.stringify({ error: { code: 100, message: "bad" } }), { status: 400 });
};
const signed = async (body, secret = env.APP_SECRET) => { const raw = JSON.stringify(body); return new Request("https://x/webhook", { method: "POST", headers: { "x-hub-signature-256": "sha256=" + await hmacHex(secret, new TextEncoder().encode(raw)) }, body: raw }); };
const cm = (id, post, uid, extra = {}) => ({ object: "page", entry: [{ id: "10001", time: Math.floor(Date.now() / 1000), changes: [{ field: "feed", value: { item: "comment", verb: "add", comment_id: id, post_id: post, from: { id: uid, name: "زبون" }, message: "كم السعر؟", created_time: Math.floor(Date.now() / 1000), ...extra } }] }] });
const send = async body => (await (await worker.fetch(await signed(body), env)).json());
const adm = (p, m = "GET", b) => worker.fetch(new Request("https://x" + p, { method: m, headers: { authorization: "Bearer adm" }, body: b ? JSON.stringify(b) : undefined }), env).then(r => r.json());
const row = (q, ...a) => sql.prepare(q).get(...a);

// --- توقيع ميتا وتحقق العنوان
ok((await worker.fetch(new Request("https://x/webhook?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=777"), env)).status === 200, "تحقق ميتا: رمز صحيح يُقبل");
ok((await worker.fetch(new Request("https://x/webhook?hub.mode=subscribe&hub.verify_token=zz&hub.challenge=777"), env)).status === 403, "تحقق ميتا: رمز خاطئ يُرفض");
ok((await worker.fetch(await signed(cm("c0", "p1", "u0"), "wrong"), env)).status === 403, "توقيع خاطئ يُرفض");
ok((await worker.fetch(new Request("https://x/webhook", { method: "POST", body: "{}" }), env)).status === 403, "بلا توقيع يُرفض");
ok((await worker.fetch(new Request("https://x/api/state"), env)).status === 401, "واجهة الإدارة بلا رمز تُرفض");

// --- افتراضيًا: البوت مطفأ والمنشور مغلق
let r = await send(cm("c1", "p1", "u1")); ok(r.r[0] === "paused" && calls.length === 0, "البوت مطفأ افتراضيًا: لا رد ولا اتصال بفيسبوك");
ok(row("SELECT enabled FROM posts WHERE id='p1'").enabled === 0, "المنشور الجديد يبدأ مغلقًا");
await adm("/api/master", "POST", { on: true });
r = await send(cm("c2", "p1", "u2")); ok(r.r[0] === "staff" && calls.length === 0, "منشور مغلق: للموظفة، لا رد");

// --- وضع تجريبي: يسجّل بلا اتصال
await adm("/api/post", "POST", { id: "p1", enabled: true });
r = await send(cm("c3", "p1", "u3")); ok(r.r[0] === "dry-reply" && calls.length === 0, "الوضع التجريبي: يسجّل ما كان سيفعله بلا أي اتصال بفيسبوك");

// --- الوضع الحي
env.DRY_RUN = "0";
r = await send(cm("c4", "p1", "u4"));
ok(r.r[0] === "replied" && calls.length === 2, "حي: رسالة خاصة + رد علني");
ok(calls[0].u.includes("/10001/messages") && calls[0].body.recipient.comment_id === "c4" && calls[0].body.message.text.includes("المساعد الآلي"), "الخاص أولًا عبر comment_id");
ok(calls[1].u.includes("/c4/comments") && calls[1].body.message.length > 0, "ثم الرد العلني تحت التعليق");
ok(calls.every(c => c.auth === "Bearer TOKEN123" && !c.u.includes("TOKEN123")), "الرمز في الترويسة لا في الرابط");
r = await send(cm("c4", "p1", "u4")); ok(r.r[0] === "duplicate" && calls.length === 2, "إعادة إرسال نفس التعليق: لا تكرار");
r = await send(cm("c5", "p1", "u4")); ok(r.r[0] === "nudged" && calls.length === 3 && calls[2].body.message.includes("سبق أن أرسلنا"), "نفس الزبون يعلّق ثانيةً: تذكير علني فقط");
r = await send(cm("c6", "p1", "u4")); ok(r.r[0] === "already-nudged" && calls.length === 3, "تعليق ثالث خلال 24 ساعة: صمت");
const pubs = [calls[1].body.message]; r = await send(cm("c7", "p1", "u7")); pubs.push(calls[calls.length - 1].body.message);
ok(pubs[0] !== pubs[1], "صيغ الرد العلني تتبدّل");

// --- حماية الحلقات
let n0 = calls.length;
r = await send(cm("c8", "p1", "10001")); ok(r.r[0] === "self" && calls.length === n0, "تعليق الصفحة نفسها: لا رد");
r = await send(cm("c9", "p1", "u9", { parent_id: "someothercomment" })); ok(r.r[0] === "reply-to-comment" && calls.length === n0, "رد على تعليق: لا رد");
r = await send(cm("c10", "p1", "u10", { verb: "edited" })); ok(r.r[0] === "ignored" && calls.length === n0, "تعديل تعليق: لا رد");
r = await send(cm("c11", "p1", "u11", { created_time: Math.floor(Date.now() / 1000) - 8 * 86400 })); ok(r.r[0] === "too-old" && calls.length === n0, "تعليق عمره 8 أيام: لا رد");
let other = cm("c12", "p1", "u12"); other.entry[0].id = "OTHERPAGE"; r = await send(other); ok(r.r[0] === "other-page" && calls.length === n0, "صفحة أخرى: تُهمَل");

// --- رسالة زبون: نسجّل فقط
const psid = row("SELECT psid FROM customers WHERE user_id='u4'").psid;
r = await send({ object: "page", entry: [{ id: "10001", messaging: [{ sender: { id: psid }, message: { text: "0555" } }] }] });
ok(row("SELECT replied_at FROM customers WHERE user_id='u4'").replied_at > 0 && calls.length === n0, "ردّ الزبون في الخاص يُسجَّل للموظفة ولا يُردّ عليه");
r = await send({ object: "page", entry: [{ id: "10001", messaging: [{ sender: { id: "10001" }, message: { is_echo: true, text: "x" } }] }] }); ok(calls.length === n0, "صدى رسائل الصفحة: يُتجاهل");

// --- السقف اليومي (5)
r = await send(cm("c13", "p1", "u13")); r = await send(cm("c14", "p1", "u14")); r = await send(cm("c15", "p1", "u15"));
ok(["cap"].includes(r.r[0]) , "السقف اليومي: يتوقف عند بلوغه");
const st = await adm("/api/state"); ok(st.usage.day >= 5 && st.usage.daily_cap === 5, "اللوحة ترى الاستهلاك والسقف");

// --- قاطع الأعطال: خطأ مصادقة يطفئ البوت فورًا
env.DAILY_CAP = "500"; graphMode = "auth"; n0 = calls.length;
r = await send(cm("c16", "p1", "u16")); ok(r.r[0] === "failed" && (await adm("/api/state")).master === false && (await adm("/api/state")).tripped.includes("190"), "خطأ مصادقة (190): البوت يطفئ نفسه فورًا");
r = await send(cm("c17", "p1", "u17")); ok(r.r[0] === "paused" && calls.length === n0 + 1, "بعد الإيقاف التلقائي: لا اتصالات أخرى");
// 3 إخفاقات عادية متتالية
graphMode = "bad"; await adm("/api/master", "POST", { on: true }); n0 = calls.length;
await send(cm("c18", "p1", "u18")); await send(cm("c19", "p1", "u19")); r = await send(cm("c20", "p1", "u20"));
ok((await adm("/api/state")).master === false && calls.length === n0 + 3, "ثلاثة إخفاقات متتالية: إيقاف تلقائي");
// تغيير النصوص
graphMode = "ok"; await adm("/api/master", "POST", { on: true }); await adm("/api/texts", "POST", { priv: "رسالة جديدة", pub: "رد أ\nرد ب" });
n0 = calls.length; await send(cm("c21", "p1", "u21")); ok(calls[n0].body.message.text === "رسالة جديدة", "تعديل نص الرسالة الخاصة يسري");
// ردود مستقلة بين المنشورات: منشور مغلق جديد
n0 = calls.length; r = await send(cm("c22", "p2", "u22")); ok(r.r[0] === "staff" && calls.length === n0, "منشور جديد آخر: مغلق افتراضيًا");

// ===== الصفحات المتعددة: قائمة سماح، رمز لكل صفحة، مغلقة افتراضيًا =====
const cmP = (page, id, post, uid) => { const b = cm(id, post, uid); b.entry[0].id = page; return b; };
n0 = calls.length; r = await send(cmP("20002", "d1", "p9", "u30")); ok(r.r[0] === "other-page" && calls.length === n0 && !row("SELECT 1 x FROM comments WHERE comment_id='d1'"), "صفحة غير مدرجة: تُهمَل كليًا (لا تسجيل ولا اتصال)");
ok((await adm("/api/page", "POST", { id: "20002", name: "صفحة ثانية" })).ok === true && row("SELECT enabled FROM pages WHERE id='20002'").enabled === 0, "إضافة صفحة: تبدأ مغلقة");
r = await send(cmP("20002", "d2", "p9", "u31")); ok(r.r[0] === "other-page", "صفحة مدرجة لكنها مغلقة: تُهمَل");
let rr = await worker.fetch(new Request("https://x/api/page", { method: "POST", headers: { authorization: "Bearer adm" }, body: JSON.stringify({ id: "20002", enabled: true }) }), env);
ok(rr.status === 409 && row("SELECT enabled FROM pages WHERE id='20002'").enabled === 0, "لا تفعيل لصفحة بلا رمز (409)");
rr = await worker.fetch(new Request("https://x/api/page", { method: "POST", headers: { authorization: "Bearer adm" }, body: JSON.stringify({ id: "abc; DROP TABLE pages", name: "x" }) }), env);
ok(rr.status === 400, "رقم صفحة غير صالح يُرفض");
rr = await worker.fetch(new Request("https://x/api/page", { method: "POST", body: JSON.stringify({ id: "30003" }) }), env); ok(rr.status === 401, "إضافة صفحة بلا رمز إدارة تُرفض");
env.PAGE_TOKENS = JSON.stringify({ "20002": "TOK-TWO" });
ok((await adm("/api/page", "POST", { id: "20002", enabled: true })).ok === true, "بعد وجود رمز للصفحة: يمكن تفعيلها");
const lst = await adm("/api/pages"); ok(lst.pages.length === 2 && lst.pages.find(x => x.id === "20002").has_token === true && !JSON.stringify(lst).includes("TOK-TWO") && !JSON.stringify(lst).includes("TOKEN123"), "قائمة الصفحات تُظهر وجود رمز فقط، والرمز لا يخرج أبدًا");
await adm("/api/post", "POST", { id: "20002_p9", enabled: true }); env.DRY_RUN = "0"; graphMode = "ok"; await adm("/api/master", "POST", { on: true });
n0 = calls.length; r = await send(cmP("20002", "d3", "20002_p9", "u32")); ok(r.r[0] === "replied" && calls[n0].auth === "Bearer TOK-TWO" && calls[n0].u.includes("/20002/messages"), "كل صفحة ترد برمزها هي وعلى مسارها هي");
await adm("/api/post", "POST", { id: "10001_p9", enabled: true });
n0 = calls.length; r = await send(cmP("10001", "d4", "10001_p9", "u33")); ok(r.r[0] === "replied" && calls[n0].auth === "Bearer TOKEN123" && calls[n0].u.includes("/10001/messages"), "الصفحة الأولى ترد برمز PAGE_TOKEN");
await adm("/api/page", "POST", { id: "20002", enabled: false });
n0 = calls.length; r = await send(cmP("20002", "d5", "20002_p9", "u34")); ok(r.r[0] === "other-page" && calls.length === n0, "تعطيل صفحة يوقفها فورًا");
sql.exec("INSERT INTO pages (id, name, enabled, added) VALUES ('40004', 'بلا رمز', 1, 3)"); await adm("/api/post", "POST", { id: "40004_p1", enabled: true });
n0 = calls.length; r = await send(cmP("40004", "d6", "40004_p1", "u35")); ok(r.r[0] === "no-token" && calls.length === n0, "صفحة مفعّلة بلا رمز (حالة شاذة): لا اتصال أبدًا");
r = await send({ object: "page", entry: [{ id: "10001", time: 1, messaging: [{ sender: { id: "10001" }, message: { text: "x" } }] }] }); ok(r.r[0] === "self", "رسالة الصفحة لنفسها تُهمَل");

// ===== جلب منشورات صفحة (قراءة فقط) =====
const realFetch = globalThis.fetch; let getCalls = [];
globalThis.fetch = async (u, o) => { if (!o || !o.body) { getCalls.push({ u: String(u), auth: o.headers.authorization }); return new Response(JSON.stringify({ data: [{ id: "10001_555555", message: "منشور  تجريبي\nجديد" }, { id: "99999_777777", message: "غريب" }, { id: "bad", message: "x" }] }), { status: 200 }); } return realFetch(u, o); };
let sy = await adm("/api/sync", "POST", { page: "10001" });
ok(sy.ok === true && sy.n === 1 && getCalls[0].auth === "Bearer TOKEN123" && getCalls[0].u.includes("/10001/posts"), "جلب المنشورات: منشورات الصفحة نفسها فقط، بالرمز الصحيح");
ok(row("SELECT enabled, title FROM posts WHERE id='10001_555555'").enabled === 0 && row("SELECT title FROM posts WHERE id='10001_555555'").title === "منشور تجريبي جديد" && !row("SELECT 1 x FROM posts WHERE id='99999_777777'"), "المنشور المجلوب يبدأ مغلقًا، ومنشور صفحة أخرى لا يُدخَل");
rr = await worker.fetch(new Request("https://x/api/sync", { method: "POST", headers: { authorization: "Bearer adm" }, body: JSON.stringify({ page: "70007" }) }), env); ok(rr.status === 404, "جلب لصفحة غير مدرجة يُرفض");
globalThis.fetch = realFetch;
env.DRY_RUN = "1";
console.log(fail ? "FAILED " + fail : "ALL OK"); process.exit(fail ? 1 : 0);
