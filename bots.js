/* bots.js — Telegram side: main bot + clones, /start gate, leave detection, moderation, brand sync */
const crypto = require("crypto");
const L = require("./lib");
const W = require("./withdraw-notify");
const { h } = L;

const secretFor = id => crypto.createHmac("sha256", process.env.WEBHOOK_SECRET || process.env.BOT_TOKEN || "dev").update(String(id)).digest("hex").slice(0, 48);
exports.secretFor = secretFor;
const base = () => (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");
const APP = () => process.env.USER_PANEL_URL;
const brandOf = s => (s && s.botName) || "BD Pay";

/* ---------- bot messages (bn / en) ---------- */
const M = {
  bn: {
    gate: b => `👋 <b>${h(b)}</b>-এ স্বাগতম!\n\nবট ব্যবহার করতে নিচের চ্যানেলগুলোতে জয়েন করুন, তারপর <b>✅ ভেরিফাই</b> চাপুন।`,
    join: "📢 জয়েন করুন", verify: "✅ ভেরিফাই", open: "🚀 অ্যাপ খুলুন", still: "এখনও সব চ্যানেলে জয়েন করেননি",
    ok: "✅ ভেরিফাই সম্পন্ন!", welcome: (n, b) => `🎉 স্বাগতম, <b>${h(n)}</b>!\n<b>${h(b)}</b> ব্যবহার শুরু করতে নিচের বাটন চাপুন।`,
    left: ch => `⚠️ আপনি <b>${h(ch)}</b> চ্যানেল ছেড়ে দিয়েছেন।\nবট ব্যবহার চালিয়ে যেতে আবার জয়েন করুন।`,
    warn: (n, m, why) => `⚠️ <b>সতর্কতা ${n}/${m}</b>\n${why}\nবারবার করলে আপনার অ্যাকাউন্ট ব্লক করা হতে পারে।`,
    why: { abuse: "অনুগ্রহ করে ভদ্র ভাষা ব্যবহার করুন।", flood: "এত দ্রুত মেসেজ পাঠাবেন না।", link: "এখানে লিংক পাঠানো নিষেধ।", spam: "উল্টাপাল্টা বা স্প্যাম মেসেজ পাঠাবেন না।" },
    blocked: "🚫 আপনার অ্যাকাউন্ট ব্লক করা হয়েছে। সাপোর্টে যোগাযোগ করুন।", unblocked: "✅ আপনার অ্যাকাউন্ট আবার চালু করা হয়েছে।",
    help: "অ্যাপ খুলতে নিচের বাটন চাপুন।"
  },
  en: {
    gate: b => `👋 Welcome to <b>${h(b)}</b>!\n\nJoin the channels below, then tap <b>✅ Verify</b>.`,
    join: "📢 Join", verify: "✅ Verify", open: "🚀 Open app", still: "You haven't joined all channels yet",
    ok: "✅ Verified!", welcome: (n, b) => `🎉 Welcome, <b>${h(n)}</b>!\nTap the button below to start using <b>${h(b)}</b>.`,
    left: ch => `⚠️ You left <b>${h(ch)}</b>.\nPlease join again to keep using the bot.`,
    warn: (n, m, why) => `⚠️ <b>Warning ${n}/${m}</b>\n${why}\nRepeated violations may get your account blocked.`,
    why: { abuse: "Please keep the language respectful.", flood: "Please don't send messages so fast.", link: "Links are not allowed here.", spam: "Please don't send spam or gibberish." },
    blocked: "🚫 Your account has been blocked. Please contact support.", unblocked: "✅ Your account has been unblocked.",
    help: "Tap the button below to open the app."
  }
};
const langOf = (u, from) => (u && u.lang) || (from && from.language_code === "bn" ? "bn" : "en");

/* ---------- bot lifecycle ---------- */
async function addBot(id, token, primary) {
  const me = await L.tgCall(token, "getMe");
  if (!me.ok) return L.db.ref("bots/" + id).update({ status: "error", error: me.description || "invalid token", updatedAt: Date.now() });
  const bot = { id, token, username: me.result.username, primary: !!primary };
  L.bots.set(id, bot);
  const url = base();
  if (url) await L.tgCall(token, "setWebhook", { url: `${url}/tg/${id}`, secret_token: secretFor(id), max_connections: 40, allowed_updates: ["message", "callback_query", "chat_member", "my_chat_member"] });
  else console.warn("PUBLIC_URL / RENDER_EXTERNAL_URL not set — webhook not registered");
  if (APP()) await L.tgCall(token, "setChatMenuButton", { menu_button: { type: "web_app", text: "Open", web_app: { url: APP() } } });
  await L.tgCall(token, "setMyCommands", { commands: [{ command: "start", description: "Start / শুরু করুন" }] });
  await L.db.ref("bots/" + id).update({ username: bot.username, name: me.result.first_name, status: "active", primary: !!primary, error: null, updatedAt: Date.now() });
  await syncBrand(bot);
  console.log("bot ready @" + bot.username);
}
async function removeBot(id) {
  const b = L.bots.get(id); if (!b || b.primary) return;
  await L.tgCall(b.token, "deleteWebhook"); L.bots.delete(id);
  await L.db.ref("bots/" + id).remove();
}
exports.start = async () => {
  await addBot("main", process.env.BOT_TOKEN, true);
  L.db.ref("botTokens").on("child_added", s => s.key !== "main" && s.val() && s.val().token && addBot(s.key, s.val().token).catch(console.error));
  L.db.ref("botTokens").on("child_removed", s => removeBot(s.key).catch(console.error));
  let t; L.db.ref("settings").on("value", () => { clearTimeout(t); t = setTimeout(() => [...L.bots.values()].forEach(b => syncBrand(b).catch(console.error)), 4000); });
};

/* bot name + profile photo follow admin settings (only calls Telegram when something really changed) */
async function syncBrand(bot) {
  const s = await L.settings(), name = brandOf(s).slice(0, 64), logo = s.botLogo || "";
  const logoKey = logo ? crypto.createHash("md5").update(logo).digest("hex") : "";
  const done = (await L.val(`bots/${bot.id}/brand`)) || {}, patch = {};
  if (done.name !== name) { const r = await L.tgCall(bot.token, "setMyName", { name }); if (r.ok) patch.name = name; else patch.nameError = r.description; }
  if (logo && done.logo !== logoKey) {
    try {
      let buf, type = "image/jpeg";
      if (logo.startsWith("data:image/")) { const m = /^data:(image\/[\w+]+);base64,(.+)$/.exec(logo); type = m[1]; buf = Buffer.from(m[2], "base64"); }
      else { const r = await fetch(logo); type = r.headers.get("content-type") || type; buf = Buffer.from(await r.arrayBuffer()); }
      if (buf.length > 5e6) throw new Error("logo too large");
      const f = new FormData();
      f.append("photo", JSON.stringify({ type: "static", photo: "attach://logo" }));
      f.append("logo", new Blob([buf], { type }), "logo.jpg");
      const r = await L.tgCall(bot.token, "setMyProfilePhoto", null, f);
      if (r.ok) { patch.logo = logoKey; patch.logoError = null; } else patch.logoError = r.description;
    } catch (e) { patch.logoError = e.message; }
  }
  if (Object.keys(patch).length) await L.db.ref(`bots/${bot.id}/brand`).update(patch);
}

/* ---------- updates ---------- */
exports.handle = async (botId, upd) => {
  const bot = L.bots.get(botId); if (!bot) return;
  try {
    if (upd.callback_query) return await onCallback(bot, upd.callback_query);
    if (upd.chat_member) return await onChatMember(upd.chat_member);
    if (upd.my_chat_member) { const m = upd.my_chat_member; if (m.chat.type === "private") await L.db.ref(`users/${m.from.id}`).transaction(u => u && ({ ...u, botBlocked: m.new_chat_member.status === "kicked" })); return; }
    if (upd.message && upd.message.chat.type === "private" && upd.message.from && !upd.message.from.is_bot) return await onMessage(bot, upd.message);
  } catch (e) { console.error("update", e); }
};

async function gateOrWelcome(bot, chat, user, from, editId) {
  const lang = langOf(user, from), m = M[lang], s = await L.settings(), brand = brandOf(s);
  const st = await L.checkChannels(from.id, await L.requiredChannels()), missing = st.filter(x => !x.joined);
  let text, kb;
  if (missing.length) {
    text = m.gate(brand);
    kb = [...missing.map(c => [{ text: `${m.join}: ${c.title || "Channel"}`, url: c.url }]), [{ text: m.verify, callback_data: "vf" }]];
  } else {
    await L.creditReferral(String(from.id));
    text = m.welcome(user.firstName || from.first_name, brand);
    kb = [[{ text: m.open, web_app: { url: APP() } }]];
  }
  const body = { chat_id: chat, text, parse_mode: "HTML", reply_markup: { inline_keyboard: kb } };
  if (editId) { const r = await L.tgCall(bot.token, "editMessageText", { ...body, message_id: editId }); if (r.ok) return missing.length; }
  await L.tgCall(bot.token, "sendMessage", body);
  return missing.length;
}

async function onMessage(bot, msg) {
  const from = msg.from, text = msg.text || "", s = await L.settings(), isAdmin = L.adminIds(s).includes(String(from.id));
  if (/^\/start(\s|$)/.test(text)) {
    const ref = /^ref(\d{3,15})$/.exec(text.split(/\s+/)[1] || "")?.[1];
    const { user } = await L.ensureUser(from, { ref, botId: bot.id });
    if (user.status === "blocked") return L.tgCall(bot.token, "sendMessage", { chat_id: msg.chat.id, text: M[langOf(user, from)].blocked });
    return gateOrWelcome(bot, msg.chat.id, user, from);
  }
  const user = await L.val("users/" + from.id);
  if (!user) return;                                   // never pressed /start
  if (user.status === "blocked" || user.bannedUntil > Date.now()) return; // blocked / temporarily banned
  const why = !isAdmin && s.modOn !== false ? detect(text, from.id, s) : null;
  if (why) return warn(bot, msg, user, why, s);
  L.tgCall(bot.token, "sendMessage", { chat_id: msg.chat.id, text: M[langOf(user, from)].help, reply_markup: { inline_keyboard: [[{ text: M[langOf(user, from)].open, web_app: { url: APP() } }]] } });
}

async function onCallback(bot, cb) {
  const ans = (text, alert) => L.tgCall(bot.token, "answerCallbackQuery", { callback_query_id: cb.id, text, show_alert: !!alert });
  if (cb.data === "vf") {
    const user = (await L.val("users/" + cb.from.id)) || (await L.ensureUser(cb.from, { botId: bot.id })).user;
    const lang = langOf(user, cb.from);
    const left = await gateOrWelcome(bot, cb.message.chat.id, user, cb.from, cb.message.message_id);
    return ans(left ? M[lang].still : M[lang].ok, !!left);
  }
  if (cb.data.startsWith("wd:")) return W.handleCallback(cb);
  const m = /^ab:([biu]):(\d+)$/.exec(cb.data || ""); if (!m) return ans();
  const s = await L.settings();
  if (!L.adminIds(s).includes(String(cb.from.id))) return ans("Not an admin", true);
  const [, act, uid] = m, tag = { b: "\n\n🚫 <b>ব্লক করা হয়েছে</b>", u: "\n\n✅ <b>আনব্লক করা হয়েছে</b>", i: "\n\n👌 <b>উপেক্ষা করা হয়েছে</b>" }[act];
  if (act !== "i") {
    await L.db.ref(`users/${uid}`).update({ status: act === "b" ? "blocked" : "active", ...(act === "u" ? { warnings: 0 } : {}) });
    const u = await L.val("users/" + uid); L.sendTo(uid, M[langOf(u)][act === "b" ? "blocked" : "unblocked"], {}, u && u.botId).catch(() => {});
  }
  await L.tgCall(bot.token, "editMessageText", { chat_id: cb.message.chat.id, message_id: cb.message.message_id, parse_mode: "HTML", text: cb.message.text.replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c])) + tag, reply_markup: act === "b" ? { inline_keyboard: [[{ text: "♻️ Unblock", callback_data: "ab:u:" + uid }]] } : undefined });
  return ans("OK");
}

/* user left a required channel -> tell them to come back */
const sameChat = (c, chat) => String(c.chatId || "") === String(chat.id) || (chat.username && L.chatOf(c).toLowerCase() === "@" + chat.username.toLowerCase());
async function onChatMember(cm) {
  if (!["left", "kicked"].includes(cm.new_chat_member.status)) return;
  const c = (await L.requiredChannels()).find(x => sameChat(x, cm.chat)); if (!c) return;
  const uid = String(cm.new_chat_member.user.id); L.forget(L.chatOf(c), uid);
  const u = await L.val("users/" + uid); if (!u || u.status === "blocked") return;
  const m = M[langOf(u)];
  await L.sendTo(uid, m.left(c.title || cm.chat.title || "channel"), { reply_markup: { inline_keyboard: [[{ text: m.join, url: c.url }], [{ text: m.verify, callback_data: "vf" }]] } }, u.botId);
}

/* ---------- moderation ---------- */
const DEF_WORDS = "fuck*,bitch*,asshole*,bastard*,shit*,motherfucker*,slut,whore,madarchod*,bhenchod*,chutiya*,choda*,chuda*,khanki*,magi,harami*,kuttar*,চুদ*,চোদ*,মাদারচোদ*,খানকি*,হারামজাদ*,হারামি,শুয়োর*,বেশ্যা*,মাগি,মাগী,বাল,বালের,গান্ডু*,কুত্তা*";
let wordCache = { key: null, exact: new Set(), pre: [] };
function words(s) {
  const key = s.modWords || "";
  if (wordCache.key !== key) {
    const exact = new Set(), pre = [];
    (DEF_WORDS + "," + key).split(/[,\n]/).map(x => x.trim().toLowerCase()).filter(Boolean).forEach(w => w.endsWith("*") ? pre.push(w.slice(0, -1)) : exact.add(w));
    wordCache = { key, exact, pre };
  }
  return wordCache;
}
const hits = new Map();
function detect(text, uid, s) {
  const now = Date.now(), arr = (hits.get(uid) || []).filter(t => now - t < 10000); arr.push(now); hits.set(uid, arr);
  if (hits.size > 5000) hits.clear();
  const { exact, pre } = words(s);
  const toks = text.toLowerCase().normalize("NFC").split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
  if (toks.some(t => exact.has(t) || pre.some(p => t.startsWith(p)))) return "abuse";
  if (arr.length > 7) return "flood";
  if (/(https?:\/\/|t\.me\/|www\.)/i.test(text)) return "link";
  if (text.length > 700 || /(.)\1{14,}/u.test(text)) return "spam";
  return null;
}
const lastWarn = new Map();
async function warn(bot, msg, user, why, s) {
  const uid = String(msg.from.id), now = Date.now();
  if (now - (lastWarn.get(uid) || 0) < 20000) return;  // don't spam warnings or counters
  lastWarn.set(uid, now);
  const max = Number(s.modMax) || 3, n = (await L.db.ref(`users/${uid}/warnings`).transaction(x => (x || 0) + 1)).snapshot.val();
  await L.db.ref("abuse_log").push({ userId: uid, name: user.firstName || "", reason: why, text: String(msg.text || "").slice(0, 200), warnings: n, at: now, bot: bot.id });
  const lang = langOf(user, msg.from);
  await L.tgCall(bot.token, "sendMessage", { chat_id: msg.chat.id, parse_mode: "HTML", text: M[lang].warn(n, max, M[lang].why[why]) });
  const mins = Number(s.modBanMin ?? 30);
  if (n >= max && mins > 0) {
    await L.db.ref("users/" + uid).update({ bannedUntil: now + mins * 60000, warnings: 0 });
    await L.tgCall(bot.token, "sendMessage", { chat_id: msg.chat.id, text: lang === "bn" ? `⛔ আপনাকে ${mins} মিনিটের জন্য ব্যান করা হলো। সময় শেষে নিজে থেকেই খুলে যাবে।` : `⛔ You are banned for ${mins} minutes. It lifts automatically.` });
  }
  const auto = s.modAutoBlock === true && mins <= 0 && n >= max;
  if (auto) { await L.db.ref("users/" + uid).update({ status: "blocked" }); await L.tgCall(bot.token, "sendMessage", { chat_id: msg.chat.id, text: M[lang].blocked }); }
  if (s.modNotify !== false || auto) {
    const label = { abuse: "গালিগালাজ", flood: "ফ্লাড", link: "লিংক", spam: "স্প্যাম" }[why];
    await L.notifyAdmins(`🚨 <b>${auto ? "অটো ব্লক" : "সতর্কীকরণ"}</b> — ${label}\n👤 ${h(user.firstName)}${user.username ? " @" + h(user.username) : ""}\n🆔 <code>${uid}</code>\n⚠️ ওয়ার্নিং: ${n}/${max}\n💬 ${h(String(msg.text || "").slice(0, 200))}`,
      { reply_markup: { inline_keyboard: [auto ? [{ text: "♻️ Unblock", callback_data: "ab:u:" + uid }] : [{ text: "🚫 Block", callback_data: "ab:b:" + uid }, { text: "👌 Ignore", callback_data: "ab:i:" + uid }]] } });
  }
}
