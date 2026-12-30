// اختبارات بوت الرد الآلي بأحداث ميتا وهمية وقاعدة SQLite حقيقية وGraph وهمي. تشغيل: node test/bot.test.mjs
import { DatabaseSync } from "node:sqlite"; import fs from "node:fs"; import path from "node:path";
import worker, { hmacHex } from "../src/index.js";
const sql = new DatabaseSync(":memory:"); sql.exec(fs.readFileSync(path.resolve(import.meta.dirname, "../schema.sql"), "utf8"));
const mk = q => { const st = sql.prepare(q); let a = []; const o = { bind(...x) { a = x; return o; },
  async first() { return st.get(...a) || null; }, async all() { return { results: st.all(...a) }; }, async run() { const r = st.run(...a); return { meta: { changes: Number(r.changes) } }; } }; return o; };
const DB = { prepare: mk };
const env = { DB, APP_SECRET: "appsecret", VERIFY_TOKEN: "vt", PAGE_TOKEN: "TOKEN123", ADMIN_TOKEN: "adm", PAGE_ID: "PAGE1", DRY_RUN: "1", DAILY_CAP: "5", HOURLY_CAP: "40", GRAPH_VERSION: "v23.0" };
let fail = 0; const ok = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) fail++; };
const calls = []; let graphMode = "ok";
globalThis.fetch = async (u, o) => {
  calls.push({ u: String(u), body: JSON.parse(o.body), auth: o.headers.authorization });
  if (graphMode === "ok") return new Response(JSON.stringify({ id: "x", recipient_id: "PSID-" + calls.length }), { status: 200 });
  if (graphMode === "auth") return new Response(JSON.stringify({ error: { code: 190, message: "token" } }), { status: 400 });
  return new Response(JSON.stringify({ error: { code: 100, message: "bad" } }), { status: 400 });
};
const signed = async (body, secret = env.APP_SECRET) => { const raw = JSON.stringify(body); return new Request("https://x/webhook", { method: "POST", headers: { "x-hub-signature-256": "sha256=" + await hmacHex(secret, new TextEncoder().encode(raw)) }, body: raw }); };
const cm = (id, post, uid, extra = {}) => ({ object: "page", entry: [{ id: "PAGE1", time: Math.floor(Date.now() / 1000), changes: [{ field: "feed", value: { item: "comment", verb: "add", comment_id: id, post_id: post, from: { id: uid, name: "زبون" }, message: "كم السعر؟", created_time: Math.floor(Date.now() / 1000), ...extra } }] }] });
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
ok(calls[0].u.includes("/PAGE1/messages") && calls[0].body.recipient.comment_id === "c4" && calls[0].body.message.text.includes("المساعد الآلي"), "الخاص أولًا عبر comment_id");
ok(calls[1].u.includes("/c4/comments") && calls[1].body.message.length > 0, "ثم الرد العلني تحت التعليق");
ok(calls.every(c => c.auth === "Bearer TOKEN123" && !c.u.includes("TOKEN123")), "الرمز في الترويسة لا في الرابط");
r = await send(cm("c4", "p1", "u4")); ok(r.r[0] === "duplicate" && calls.length === 2, "إعادة إرسال نفس التعليق: لا تكرار");
r = await send(cm("c5", "p1", "u4")); ok(r.r[0] === "nudged" && calls.length === 3 && calls[2].body.message.includes("سبق أن أرسلنا"), "نفس الزبون يعلّق ثانيةً: تذكير علني فقط");
r = await send(cm("c6", "p1", "u4")); ok(r.r[0] === "already-nudged" && calls.length === 3, "تعليق ثالث خلال 24 ساعة: صمت");
const pubs = [calls[1].body.message]; r = await send(cm("c7", "p1", "u7")); pubs.push(calls[calls.length - 1].body.message);
ok(pubs[0] !== pubs[1], "صيغ الرد العلني تتبدّل");

// --- حماية الحلقات
let n0 = calls.length;
r = await send(cm("c8", "p1", "PAGE1")); ok(r.r[0] === "self" && calls.length === n0, "تعليق الصفحة نفسها: لا رد");
r = await send(cm("c9", "p1", "u9", { parent_id: "someothercomment" })); ok(r.r[0] === "reply-to-comment" && calls.length === n0, "رد على تعليق: لا رد");
r = await send(cm("c10", "p1", "u10", { verb: "edited" })); ok(r.r[0] === "ignored" && calls.length === n0, "تعديل تعليق: لا رد");
r = await send(cm("c11", "p1", "u11", { created_time: Math.floor(Date.now() / 1000) - 8 * 86400 })); ok(r.r[0] === "too-old" && calls.length === n0, "تعليق عمره 8 أيام: لا رد");
let other = cm("c12", "p1", "u12"); other.entry[0].id = "OTHERPAGE"; r = await send(other); ok(r.r[0] === "other-page" && calls.length === n0, "صفحة أخرى: تُهمَل");

// --- رسالة زبون: نسجّل فقط
const psid = row("SELECT psid FROM customers WHERE user_id='u4'").psid;
r = await send({ object: "page", entry: [{ id: "PAGE1", messaging: [{ sender: { id: psid }, message: { text: "0555" } }] }] });
ok(row("SELECT replied_at FROM customers WHERE user_id='u4'").replied_at > 0 && calls.length === n0, "ردّ الزبون في الخاص يُسجَّل للموظفة ولا يُردّ عليه");
r = await send({ object: "page", entry: [{ id: "PAGE1", messaging: [{ sender: { id: "PAGE1" }, message: { is_echo: true, text: "x" } }] }] }); ok(calls.length === n0, "صدى رسائل الصفحة: يُتجاهل");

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
console.log(fail ? "FAILED " + fail : "ALL OK"); process.exit(fail ? 1 : 0);
