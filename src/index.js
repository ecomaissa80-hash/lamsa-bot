/* lamsa-bot: ردّ آلي على تعليقات صفحة فيسبوك (بلا ذكاء اصطناعي، بلا منصة خارجية).
   قواعد الحماية (لا تُخفَّف إلا بقرار صريح من المالك):
   1) كل طلب من ميتا يجب أن يحمل توقيعًا صحيحًا (X-Hub-Signature-256 بسرّ التطبيق)، وإلا يُرفض.
   2) الوضع التجريبي DRY_RUN مفعّل افتراضيًا: يسجّل ما كان سيفعله دون أي اتصال بفيسبوك. لا يُطفأ إلا بـ DRY_RUN="0".
   3) البوت كله مطفأ افتراضيًا، وكل منشور جديد مغلق افتراضيًا.
   4) لا يردّ أبدًا على تعليق الصفحة نفسها، ولا على ردود التعليقات (فقط التعليق الرئيسي على المنشور)، ولا على الرسائل المباشرة.
   5) كل تعليق يُعالَج مرة واحدة فقط (comment_id مفتاح)، فإعادة ميتا للإشعار لا تكرّر الرد.
   6) رسالة خاصة واحدة لكل زبون في عمره. تعليقه مرة أخرى: تذكير علني واحد كل 24 ساعة كحد أقصى.
   7) لا يردّ على تعليق عمره أكثر من 6 أيام (حد ميتا 7).
   8) سقف يومي وسقف ساعي لكل الردود؛ عند بلوغه يتوقف عن الرد (لا طابور ولا إعادة).
   9) قاطع أعطال: خطأ مصادقة/حظر من ميتا، أو 3 إخفاقات متتالية => يطفئ البوت كله ويسجّل السبب.
   10) صفحة لا تعمل إلا إذا كانت في جدول pages ومفعّلة، ولها رمز؛ غير ذلك تُهمَل كليًا.
   11) الرموز والأسرار من Worker secrets فقط، ولا تُسجَّل ولا تظهر في أي رد. */

const enc = new TextEncoder();
const DEFAULT_PUB = "أرسلنا لك التفاصيل في الخاص\nتفقد رسائلك، وصلتك التفاصيل\nمرحبًا، راسلناك في الخاص";
const DEFAULT_PRIV = "مرحبًا، أنا المساعد الآلي للصفحة. هذا المنتج غير متوفر حاليًا. اترك رقمك واسم المنتج، ونتصل بك إذا توفر.";
const DEFAULT_NUDGE = "سبق أن أرسلنا لك التفاصيل، تفقد رسائلك في الخاص";
const MAX_AGE_S = 6 * 24 * 3600, NUDGE_GAP_S = 24 * 3600, MAX_TEXT = 900;
const FATAL_CODES = new Set([102, 190, 200, 368, 10, 551, 4, 17, 32, 613]); // مصادقة، صلاحية، حظر، حدود المعدّل: توقّف فورًا

const json = (s, o) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const now = () => Math.floor(Date.now() / 1000);

async function hmacHex(secret, data) {
  const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", k, data));
}
function safeEq(a, b) { a = String(a); b = String(b); if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }

async function getSet(env, k, d) { const r = await env.DB.prepare("SELECT v FROM settings WHERE k = ?").bind(k).first(); return r ? r.v : d; }
async function putSet(env, k, v) { await env.DB.prepare("INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(k, String(v)).run(); }
async function logE(env, kind, detail) { try { await env.DB.prepare("INSERT INTO log (ts, kind, detail) VALUES (?, ?, ?)").bind(now(), kind, String(detail || "").slice(0, 300)).run(); } catch (e) {} }
const dryRun = env => String(env.DRY_RUN) !== "0";

/* ---------- السقوف ---------- */
const dayKey = () => "d:" + new Date().toISOString().slice(0, 10);
const hourKey = () => "h:" + new Date().toISOString().slice(0, 13);
async function count(env, b) { const r = await env.DB.prepare("SELECT n FROM counters WHERE bucket = ?").bind(b).first(); return r ? r.n : 0; }
async function bump(env, b) { await env.DB.prepare("INSERT INTO counters (bucket, n) VALUES (?, 1) ON CONFLICT(bucket) DO UPDATE SET n = n + 1").bind(b).run(); }
async function capOk(env) {
  const d = await count(env, dayKey()), h = await count(env, hourKey());
  return d < (parseInt(env.DAILY_CAP) || 150) && h < (parseInt(env.HOURLY_CAP) || 40);
}

/* ---------- الصفحات المسموحة: قائمة سماح في D1، مغلقة افتراضيًا، ولا تُفعَّل صفحة بلا رمز ---------- */
const PAGE_ID_RE = /^[0-9]{5,20}$/;
const pageRow = (env, id) => env.DB.prepare("SELECT id, name, enabled FROM pages WHERE id = ?").bind(String(id)).first();
function tokenFor(env, pageId) {                                              // PAGE_TOKENS: سر JSON {رقم الصفحة: الرمز}، أو PAGE_TOKEN لصفحة PAGE_ID فقط
  try { const m = env.PAGE_TOKENS ? JSON.parse(env.PAGE_TOKENS) : null; if (m && typeof m[pageId] === "string" && m[pageId]) return m[pageId]; } catch (e) {}
  return env.PAGE_ID && String(env.PAGE_ID) === String(pageId) && env.PAGE_TOKEN ? env.PAGE_TOKEN : "";
}

/* ---------- Graph API (الرمز في الترويسة لا في الرابط) ---------- */
async function graph(env, path, body, token) {
  if (!token) return { ok: false, code: -1, msg: "no token" };
  const v = env.GRAPH_VERSION || "v23.0";
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch("https://graph.facebook.com/" + v + "/" + path, { method: "POST", signal: ctl.signal, headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: JSON.stringify(body) });
    let j = {}; try { j = await r.json(); } catch (e) {}
    if (r.ok && !j.error) return { ok: true, data: j };
    const code = j.error && j.error.code;
    return { ok: false, code: code || r.status, msg: (j.error && j.error.message) || ("http " + r.status) };
  } catch (e) { return { ok: false, code: 0, msg: "network" }; } finally { clearTimeout(t); }
}
async function graphGet(env, path, token) {                                  // قراءة فقط (جلب منشورات صفحة)، ولا تُشغّل قاطع الأعطال
  if (!token) return { ok: false, code: -1, msg: "no token" };
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch("https://graph.facebook.com/" + (env.GRAPH_VERSION || "v23.0") + "/" + path, { signal: ctl.signal, headers: { authorization: "Bearer " + token } });
    let j = {}; try { j = await r.json(); } catch (e) {}
    if (r.ok && !j.error) return { ok: true, data: j };
    return { ok: false, code: (j.error && j.error.code) || r.status, msg: (j.error && j.error.message) || ("http " + r.status) };
  } catch (e) { return { ok: false, code: 0, msg: "network" }; } finally { clearTimeout(t); }
}
async function onGraphFail(env, what, res) {
  const fails = (parseInt(await getSet(env, "fails", "0")) || 0) + 1;
  await putSet(env, "fails", fails);
  await logE(env, "graph_fail", what + " code=" + res.code + " " + res.msg);
  if (FATAL_CODES.has(res.code) || fails >= 3) {
    await putSet(env, "master", "0"); await putSet(env, "tripped", "الإيقاف التلقائي: " + what + " (" + res.code + ") " + new Date().toISOString());
    await logE(env, "tripped", what + " code=" + res.code);
  }
}
const onGraphOk = env => putSet(env, "fails", "0");

/* ---------- معالجة تعليق ---------- */
async function handleComment(env, v, entryTime, pageId) {
  if (!v || v.item !== "comment" || v.verb !== "add" || !v.comment_id || !v.post_id) return "ignored";
  const uid = v.from && v.from.id ? String(v.from.id) : "";
  if (!uid) return "no-user";
  if (uid === String(pageId)) return "self";                                           // لا نرد على أنفسنا أبدًا
  if (v.parent_id && String(v.parent_id) !== String(v.post_id)) return "reply-to-comment";  // ردود التعليقات تبقى للموظفة
  const ts = Number(v.created_time) || entryTime || now();
  const text = String(v.message || "").slice(0, 500);
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO comments (comment_id, post_id, user_id, user_name, text, ts, handled) VALUES (?, ?, ?, ?, ?, ?, 'new')").bind(String(v.comment_id), String(v.post_id), uid, String((v.from && v.from.name) || "").slice(0, 80), text, ts).run();
  if (ins.meta && ins.meta.changes === 0) return "duplicate";
  const mark = (h, note) => env.DB.prepare("UPDATE comments SET handled = ?, note = ? WHERE comment_id = ?").bind(h, note || null, String(v.comment_id)).run();
  await env.DB.prepare("INSERT OR IGNORE INTO posts (id, title, enabled, first_seen) VALUES (?, NULL, 0, ?)").bind(String(v.post_id), now()).run();
  const post = await env.DB.prepare("SELECT enabled, title FROM posts WHERE id = ?").bind(String(v.post_id)).first();
  if ((await getSet(env, "master", "0")) !== "1") { await mark("paused"); return "paused"; }
  if (!post.enabled) { await mark("staff"); return "staff"; }
  if (now() - ts > MAX_AGE_S) { await mark("too-old"); return "too-old"; }
  if (!(await capOk(env))) { await mark("cap", "بلغ السقف"); await logE(env, "cap", "skip " + v.comment_id); return "cap"; }

  const cust = await env.DB.prepare("SELECT dm_at, nudge_at FROM customers WHERE user_id = ?").bind(uid).first();
  const dry = dryRun(env);
  const token = tokenFor(env, pageId);
  if (!dry && !token) { await mark("no-token", "لا رمز لهذه الصفحة"); await logE(env, "no-token", String(pageId)); return "no-token"; }

  if (cust && cust.dm_at) {                                                              // سبق وأرسلنا له
    if (cust.nudge_at && now() - cust.nudge_at < NUDGE_GAP_S) { await mark("already-nudged"); return "already-nudged"; }
    const nudge = (await getSet(env, "nudge", DEFAULT_NUDGE)).slice(0, MAX_TEXT);
    if (dry) { await mark("dry-nudge", nudge); await logE(env, "dry", "nudge " + v.comment_id); return "dry-nudge"; }
    const r = await graph(env, v.comment_id + "/comments", { message: nudge }, token);
    if (!r.ok) { await onGraphFail(env, "nudge", r); await mark("failed", String(r.code)); return "failed"; }
    await onGraphOk(env); await bump(env, dayKey()); await bump(env, hourKey());
    await env.DB.prepare("UPDATE customers SET nudge_at = ? WHERE user_id = ?").bind(now(), uid).run();
    await mark("nudged"); return "nudged";
  }

  const priv = (await getSet(env, "priv", DEFAULT_PRIV)).slice(0, MAX_TEXT);
  const pubs = (await getSet(env, "pub", DEFAULT_PUB)).split("\n").map(x => x.trim()).filter(Boolean);
  const idx = parseInt(await getSet(env, "pub_i", "0")) || 0;
  const pub = (pubs[idx % Math.max(1, pubs.length)] || DEFAULT_NUDGE).slice(0, 300);
  if (dry) {
    /* التجريبي لا يكتب في جدول الزبائن، كي لا يمنع الرسالة الحقيقية لاحقًا */
    await putSet(env, "pub_i", idx + 1); await mark("dry-reply", pub); await logE(env, "dry", "reply " + v.comment_id); return "dry-reply";
  }
  const pr = await graph(env, String(pageId) + "/messages", { recipient: { comment_id: String(v.comment_id) }, message: { text: priv } }, token);   // الخاص أولًا
  if (!pr.ok) { await onGraphFail(env, "private_reply", pr); await mark("failed", String(pr.code)); return "failed"; }
  await onGraphOk(env); await bump(env, dayKey()); await bump(env, hourKey());
  const psid = pr.data && pr.data.recipient_id ? String(pr.data.recipient_id) : null;
  await env.DB.prepare("INSERT INTO customers (user_id, psid, dm_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET psid = excluded.psid, dm_at = excluded.dm_at").bind(uid, psid, now()).run();
  await putSet(env, "pub_i", idx + 1);
  if (await capOk(env)) {
    const cr = await graph(env, v.comment_id + "/comments", { message: pub }, token);         // ثم الرد العلني القصير
    if (cr.ok) { await bump(env, dayKey()); await bump(env, hourKey()); await onGraphOk(env); await mark("replied", pub); }
    else { await onGraphFail(env, "public_reply", cr); await mark("dm-only", String(cr.code)); }
  } else await mark("dm-only", "cap");
  return "replied";
}

/* ---------- رسائل الزبائن الواردة: نسجّلها فقط، ولا نردّ عليها أبدًا (الموظفة تكمل) ---------- */
async function handleMessaging(env, m, pageId) {
  if (!m || !m.sender || !m.sender.id || (m.message && m.message.is_echo)) return "ignored";
  const sid = String(m.sender.id);
  if (sid === String(pageId)) return "self";
  await env.DB.prepare("UPDATE customers SET replied_at = ? WHERE psid = ?").bind(now(), sid).run();
  return "noted";
}

async function webhookPost(req, env) {
  const raw = await req.arrayBuffer();
  if (raw.byteLength > 200000) return json(413, { error: "too large" });
  const sig = (req.headers.get("x-hub-signature-256") || "").replace(/^sha256=/, "");
  if (!env.APP_SECRET || !sig || !safeEq(sig, await hmacHex(env.APP_SECRET, raw))) return json(403, { error: "bad signature" });
  let b; try { b = JSON.parse(new TextDecoder().decode(raw)); } catch (e) { return json(400, { error: "bad json" }); }
  if (!b || b.object !== "page" || !Array.isArray(b.entry)) return json(200, { ok: true, ignored: true });
  const out = [];
  for (const e of b.entry.slice(0, 20)) {
    const pg = e.id && PAGE_ID_RE.test(String(e.id)) ? await pageRow(env, e.id) : null;
    if (!pg || !pg.enabled) { out.push("other-page"); continue; }                  // أي صفحة غير مفعّلة في القائمة تُهمَل كليًا
    for (const c of (e.changes || []).slice(0, 20)) if (c.field === "feed") { try { out.push(await handleComment(env, c.value, e.time, String(e.id))); } catch (x) { await logE(env, "error", "comment " + (x && x.message)); out.push("error"); } }
    for (const m of (e.messaging || []).slice(0, 20)) { try { out.push(await handleMessaging(env, m, String(e.id))); } catch (x) { await logE(env, "error", "msg " + (x && x.message)); } }
  }
  return json(200, { ok: true, r: out });   // دائمًا 200 كي لا تعيد ميتا الإرسال بلا نهاية
}

async function pagesList(env) {
  const rows = (await env.DB.prepare("SELECT id, name, enabled FROM pages ORDER BY added, id").all()).results || [];
  return rows.map(r => ({ id: r.id, name: r.name, enabled: !!r.enabled, has_token: !!tokenFor(env, r.id) }));   // الرمز نفسه لا يخرج أبدًا
}

/* ---------- واجهة الإدارة (للوحة التحكم): Bearer ADMIN_TOKEN ---------- */
async function admin(req, env, url) {
  const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!env.ADMIN_TOKEN || !tok || !safeEq(tok, env.ADMIN_TOKEN)) return json(401, { error: "auth" });
  const p = url.pathname;
  if (req.method === "GET" && p === "/api/state") {
    const posts = ((await env.DB.prepare("SELECT p.id, p.title, p.enabled, p.first_seen, (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS n FROM posts p ORDER BY p.first_seen DESC LIMIT 200").all()).results || []).map(x => Object.assign(x, { page_id: String(x.id).split("_")[0] }));
    return json(200, { pages: await pagesList(env), master: (await getSet(env, "master", "0")) === "1", dry_run: dryRun(env), tripped: await getSet(env, "tripped", ""),
      texts: { pub: await getSet(env, "pub", DEFAULT_PUB), priv: await getSet(env, "priv", DEFAULT_PRIV), nudge: await getSet(env, "nudge", DEFAULT_NUDGE) },
      usage: { day: await count(env, dayKey()), hour: await count(env, hourKey()), daily_cap: parseInt(env.DAILY_CAP) || 150, hourly_cap: parseInt(env.HOURLY_CAP) || 40 }, posts });
  }
  if (req.method === "GET" && p === "/api/pages") return json(200, { pages: await pagesList(env) });
  if (req.method === "GET" && p === "/api/comments") {
    const rows = (await env.DB.prepare("SELECT c.comment_id, c.post_id, c.user_id, c.user_name, c.text, c.ts, c.handled, c.note, cu.replied_at FROM comments c LEFT JOIN customers cu ON cu.user_id = c.user_id ORDER BY c.ts DESC LIMIT 200").all()).results || [];
    return json(200, { comments: rows });
  }
  if (req.method === "GET" && p === "/api/log") return json(200, { log: (await env.DB.prepare("SELECT ts, kind, detail FROM log ORDER BY ts DESC LIMIT 100").all()).results || [] });
  if (req.method !== "POST") return json(404, { error: "not found" });
  let b; try { b = await req.json(); } catch (e) { return json(400, { error: "bad json" }); }
  if (p === "/api/master") {
    const on = b.on === true;
    await putSet(env, "master", on ? "1" : "0"); if (on) { await putSet(env, "tripped", ""); await putSet(env, "fails", "0"); }
    await logE(env, "master", on ? "on" : "off"); return json(200, { ok: true, master: on });
  }
  if (p === "/api/post") {
    if (!b.id) return json(400, { error: "id" });
    await env.DB.prepare("INSERT INTO posts (id, title, enabled, first_seen) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled").bind(String(b.id), b.title ? String(b.title).slice(0, 120) : null, b.enabled === true ? 1 : 0, now()).run();
    await logE(env, "post", b.id + " " + (b.enabled === true ? "on" : "off")); return json(200, { ok: true });
  }
  if (p === "/api/page") {                                                    // إضافة صفحة أو تفعيلها/تعطيلها (لا حذف)
    const id = String(b.id || ""); if (!PAGE_ID_RE.test(id)) return json(400, { error: "id" });
    const old = await pageRow(env, id);
    const name = typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 80) : (old ? old.name : null);
    const enabled = b.enabled === true ? 1 : b.enabled === false ? 0 : (old ? old.enabled : 0);
    if (enabled && !tokenFor(env, id)) return json(409, { error: "no-token" });   // لا تفعيل بلا رمز
    await env.DB.prepare("INSERT INTO pages (id, name, enabled, added) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, enabled = excluded.enabled").bind(id, name, enabled, now()).run();
    await logE(env, "page", id + " " + (enabled ? "on" : "off")); return json(200, { ok: true });
  }
  if (p === "/api/sync") {                                                    // جلب آخر منشورات صفحة مفعّلة لتظهر في القائمة (مغلقة افتراضيًا)
    const id = String(b.page || ""); if (!PAGE_ID_RE.test(id)) return json(400, { error: "id" });
    const pg = await pageRow(env, id); if (!pg) return json(404, { error: "page" });
    const r = await graphGet(env, id + "/posts?fields=id,message&limit=25", tokenFor(env, id));
    if (!r.ok) { await logE(env, "sync_fail", id + " code=" + r.code); return json(502, { error: "graph", code: r.code }); }
    let n = 0;
    for (const x of ((r.data && r.data.data) || []).slice(0, 25)) {
      if (!x || !/^[0-9]{5,20}_[0-9]{5,25}$/.test(String(x.id)) || String(x.id).split("_")[0] !== id) continue;
      await env.DB.prepare("INSERT INTO posts (id, title, enabled, first_seen) VALUES (?, ?, 0, ?) ON CONFLICT(id) DO UPDATE SET title = COALESCE(posts.title, excluded.title)").bind(String(x.id), String(x.message || "").replace(/\s+/g, " ").trim().slice(0, 80) || null, now()).run(); n++;
    }
    return json(200, { ok: true, n });
  }
  if (p === "/api/texts") {
    for (const k of ["pub", "priv", "nudge"]) if (typeof b[k] === "string" && b[k].trim()) await putSet(env, k, b[k].trim().slice(0, 2000));
    return json(200, { ok: true });
  }
  return json(404, { error: "not found" });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/webhook") {
      if (req.method === "GET") {   // تحقق ميتا عند إضافة العنوان
        const ok = url.searchParams.get("hub.mode") === "subscribe" && env.VERIFY_TOKEN && safeEq(url.searchParams.get("hub.verify_token") || "", env.VERIFY_TOKEN);
        return ok ? new Response(url.searchParams.get("hub.challenge") || "", { status: 200 }) : new Response("forbidden", { status: 403 });
      }
      if (req.method === "POST") return webhookPost(req, env);
    }
    if (url.pathname.startsWith("/api/")) return admin(req, env, url);
    if (url.pathname === "/") return new Response("ok", { status: 200 });
    return new Response("not found", { status: 404 });
  }
};
export { handleComment, hmacHex };
