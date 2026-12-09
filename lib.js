/* lib.js — shared helpers: Firebase, Telegram, Mini-App auth, membership, i18n */
const admin = require("firebase-admin");
const crypto = require("crypto");

/* ---------- Firebase ---------- */
exports.initFirebase = () => {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || "").trim();
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT missing");
  const cred = JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8"));
  admin.initializeApp({ credential: admin.credential.cert(cred), databaseURL: process.env.FIREBASE_DATABASE_URL });
  return (exports.db = admin.database());
};
exports.val = async p => (await exports.db.ref(p).get()).val();
exports.settings = async () => (await exports.val("settings")) || {};
exports.adminIds = s => String((s && s.adminIds) || process.env.ADMIN_IDS || "").split(",").map(x => x.trim()).filter(Boolean);
exports.today = () => new Date(Date.now() + 6 * 3600e3).toISOString().slice(0, 10); // Asia/Dhaka date

/* ---------- bots registry (filled by bots.js) ---------- */
exports.bots = new Map(); // id -> { id, token, username, primary }
exports.primary = () => [...exports.bots.values()].find(b => b.primary) || [...exports.bots.values()][0];

/* ---------- Telegram ---------- */
const SC = { a: "ᴀ", b: "ʙ", c: "ᴄ", d: "ᴅ", e: "ᴇ", f: "ꜰ", g: "ɢ", h: "ʜ", i: "ɪ", j: "ᴊ", k: "ᴋ", l: "ʟ", m: "ᴍ", n: "ɴ", o: "ᴏ", p: "ᴘ", q: "ǫ", r: "ʀ", s: "ꜱ", t: "ᴛ", u: "ᴜ", v: "ᴠ", w: "ᴡ", y: "ʏ", z: "ᴢ" };
/* English letters -> small caps. HTML tags, entities, links and @usernames stay untouched. */
exports.sc = s => String(s).split(/(<[^>]*>|&\w+;|https?:\/\/\S+|(?:t\.me|www\.)\S+|@\w+)/).map((p, i) => i % 2 ? p : p.replace(/[a-z]/gi, c => SC[c.toLowerCase()] || c.toLowerCase())).join("");
const STYLE = { sendMessage: ["text"], editMessageText: ["text"], sendPhoto: ["caption"], editMessageCaption: ["caption"] };
exports.tgCall = async (token, method, body, form) => {
  try {
    if (body && STYLE[method]) {
      body = { ...body };
      STYLE[method].forEach(k => { if (typeof body[k] === "string") body[k] = exports.sc(body[k]); });
      const kb = body.reply_markup && body.reply_markup.inline_keyboard;
      if (kb) body.reply_markup = { ...body.reply_markup, inline_keyboard: kb.map(r => r.map(b => ({ ...b, text: exports.sc(b.text) }))) };
    }
    const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, form
      ? { method: "POST", body: form }
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
    const j = await r.json();
    if (!j.ok) console.error("tg", method, j.description);
    return j;
  } catch (e) { console.error("tg", method, e.message); return { ok: false, description: e.message }; }
};
exports.tg = (method, body) => exports.tgCall(exports.primary().token, method, body);
/* send through the bot the user came from (falls back to the main bot) */
exports.sendTo = async (uid, text, extra = {}, botId) => {
  const b = exports.bots.get(botId) || exports.primary();
  let r = await exports.tgCall(b.token, "sendMessage", { chat_id: uid, text, parse_mode: "HTML", disable_web_page_preview: true, ...extra });
  if (!r.ok && b !== exports.primary()) r = await exports.tgCall(exports.primary().token, "sendMessage", { chat_id: uid, text, parse_mode: "HTML", ...extra });
  return r;
};
exports.notifyAdmins = async (text, extra = {}) => {
  const s = await exports.settings();
  for (const a of exports.adminIds(s)) await exports.sendTo(a, text, extra);
};
exports.h = s => String(s ?? "").replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

/* ---------- Mini App initData verification (checked against every active bot token) ---------- */
exports.verifyInitData = (initData, maxAgeSec = 86400) => {
  if (!initData || initData.length > 4096) return null;
  const p = new URLSearchParams(initData), hash = p.get("hash");
  if (!hash) return null;
  p.delete("hash");
  const str = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  for (const b of exports.bots.values()) {
    const key = crypto.createHmac("sha256", "WebAppData").update(b.token).digest();
    const calc = crypto.createHmac("sha256", key).update(str).digest("hex");
    if (calc.length === hash.length && crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) {
      if (Date.now() / 1000 - Number(p.get("auth_date") || 0) > maxAgeSec) return null;
      try { return { user: JSON.parse(p.get("user")), botId: b.id }; } catch { return null; }
    }
  }
  return null;
};

/* ---------- channel membership (always checked with the MAIN bot, so clones need no admin rights) ---------- */
const cache = new Map();
exports.chatOf = c => {
  if (c.chatId) return String(c.chatId);
  try { return "@" + new URL(c.url).pathname.replace(/^\/+/, "").split("/")[0]; } catch { return ""; }
};
exports.isMember = async (chat, uid) => {
  if (!chat) return false;
  const k = chat + ":" + uid, hit = cache.get(k);
  if (hit && Date.now() - hit.t < 8000) return hit.v;
  const r = await exports.tg("getChatMember", { chat_id: chat, user_id: Number(uid) });
  const v = !!(r.ok && ["member", "administrator", "creator"].includes(r.result.status));
  cache.set(k, { v, t: Date.now() });
  if (cache.size > 5000) cache.clear();
  return v;
};
exports.forget = (chat, uid) => cache.delete(chat + ":" + uid);
exports.checkChannels = async (uid, list) =>
  Promise.all(list.map(async c => ({ title: c.title || "", url: c.url, joined: await exports.isMember(exports.chatOf(c), uid) })));
exports.requiredChannels = async () =>
  Object.values((await exports.val("channels")) || {}).filter(c => c && c.url && c.status !== "paused");

/* ---------- user + referral ---------- */
exports.ensureUser = async (from, { ref, botId, photoUrl } = {}) => {
  const uid = String(from.id), r = exports.db.ref("users/" + uid);
  const name = [from.first_name, from.last_name].filter(Boolean).join(" ") || "User";
  const tx = await r.transaction(u => u ? undefined : {
    firstName: name, username: from.username || "", photoUrl: photoUrl || "", balance: 0, referralsCount: 0, status: "active",
    joinedAt: Date.now(), botId: botId || "main", lang: from.language_code === "bn" ? "bn" : "en",
    referredBy: ref && String(ref) !== uid ? String(ref) : null, refCredited: false, warnings: 0
  });
  if (tx.committed) { // brand-new user
    const bump = p => exports.db.ref(p).transaction(n => (n || 0) + 1);
    await Promise.all([bump("stats/usersCount"), bump("stats/joins/" + exports.today()), bump(`bots/${botId || "main"}/usersCount`)]);
    announceJoin(uid, tx.snapshot.val(), botId).catch(() => {});
    return { user: tx.snapshot.val(), isNew: true };
  }
  const u = (await r.get()).val();
  const patch = {};
  if (u.firstName !== name) patch.firstName = name;
  if ((u.username || "") !== (from.username || "")) patch.username = from.username || "";
  if (photoUrl && !u.customPhoto && u.photoUrl !== photoUrl) patch.photoUrl = photoUrl;
  patch.lastSeen = Date.now();
  await r.update(patch);
  return { user: { ...u, ...patch }, isNew: false };
};
async function announceJoin(uid, u, botId) {
  const s = await exports.settings();
  if (s.notifyJoin === false) return;
  const total = (await exports.val("stats/usersCount")) || 0, b = exports.bots.get(botId);
  await exports.notifyAdmins(`🆕 <b>নতুন ইউজার জয়েন করেছে</b>\n👤 ${exports.h(u.firstName)}${u.username ? " @" + exports.h(u.username) : ""}\n🆔 <code>${uid}</code>\n🤖 বট: ${b ? "@" + exports.h(b.username) : "—"}\n🔗 রেফার: ${u.referredBy ? "<code>" + u.referredBy + "</code>" : "—"}\n📊 মোট ইউজার: <b>${total}</b>`);
}
/* referral counts only after the user joined every required channel */
exports.creditReferral = async uid => {
  const u = await exports.val("users/" + uid);
  if (!u || !u.referredBy || u.refCredited) return false;
  const claim = await exports.db.ref(`users/${uid}/refCredited`).transaction(v => v ? undefined : true);
  if (!claim.committed) return false;
  const refId = u.referredBy, ref = await exports.val("users/" + refId);
  if (!ref || ref.status === "blocked") return false;
  const reward = Number((await exports.settings()).refReward ?? 5) || 0;
  await exports.db.ref("users/" + refId).transaction(x => x && ({ ...x, balance: (Number(x.balance) || 0) + reward, referralsCount: (x.referralsCount || 0) + 1 }));
  const bn = (ref.lang || "bn") === "bn";
  exports.sendTo(refId, bn ? `🎉 আপনার রেফারেলে একজন নতুন সদস্য জয়েন করেছে! <b>৳${reward}</b> বোনাস যোগ হয়েছে।` : `🎉 A new member joined with your link! <b>৳${reward}</b> bonus added.`, {}, ref.botId).catch(() => {});
  return true;
};

/* ---------- API error table (client shows its own language by `code`) ---------- */
exports.ERR = {
  auth: [401, "অনুমোদন ব্যর্থ", "Unauthorized"], blocked: [403, "আপনার অ্যাকাউন্ট ব্লক করা হয়েছে", "Your account is blocked"],
  join_required: [403, "আগে সব চ্যানেলে জয়েন করুন", "Please join all channels first"], revoked: [401, "এই ডিভাইসের সেশন শেষ হয়েছে", "This device session was ended"],
  not_found: [404, "পাওয়া যায়নি", "Not found"], limit: [429, "আজকের সীমা শেষ", "Daily limit reached"], early: [400, "পুরো সময় অপেক্ষা করুন", "Please wait the full time"],
  noad: [400, "এখন কোনো অ্যাড নেই", "No ad available"], bad: [400, "ভুল তথ্য", "Invalid input"], busy: [429, "অনেক বেশি অনুরোধ, একটু পরে চেষ্টা করুন", "Too many requests, try later"]
};
exports.fail = (res, code, msg) => { const e = exports.ERR[code] || [400, msg || "Error", msg || "Error"]; return res.status(e[0]).json({ code, error: msg || e[1], error_en: e[2] }); };
