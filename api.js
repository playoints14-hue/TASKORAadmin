/* api.js — Mini App API (every route is authenticated with Telegram initData) */
const express = require("express");
const crypto = require("crypto");
const rateLimit = require("express-rate-limit");
const L = require("./lib");
const W = require("./withdraw-notify");

const router = express.Router();
const wrap = fn => (req, res) => fn(req, res).catch(e => { console.error("api", req.path, e); res.status(500).json({ code: "server", error: "Server error" }); });
const revoked = new Set();

/* ---------- auth + limits ---------- */
function auth(req, res, next) {
  const v = L.verifyInitData(req.get("x-telegram-init-data"));
  if (!v || !v.user || !v.user.id) return L.fail(res, "auth");
  const dev = req.get("x-device-id") || "";
  if (dev && !/^[\w-]{8,64}$/.test(dev)) return L.fail(res, "bad");
  req.uid = String(v.user.id); req.tgUser = v.user; req.botId = v.botId; req.dev = dev;
  if (dev && revoked.has(req.uid + ":" + dev)) return L.fail(res, "revoked");
  next();
}
const perUser = rateLimit({ windowMs: 60e3, limit: 90, keyGenerator: r => r.uid, handler: (q, r) => L.fail(r, "busy") });
const strict = rateLimit({ windowMs: 60e3, limit: 12, keyGenerator: r => r.uid, handler: (q, r) => L.fail(r, "busy") });
const withdrawLimit = rateLimit({ windowMs: 60e3, limit: 4, keyGenerator: r => r.uid, handler: (q, r) => L.fail(r, "busy") });
const A = [auth, perUser];

async function activeUser(req, res) {
  const { user } = await L.ensureUser(req.tgUser, { botId: req.botId });
  if (user.status === "blocked" || user.bannedUntil > Date.now()) { L.fail(res, "blocked"); return null; }
  return user;
}
async function gateOk(uid) {
  const st = await L.checkChannels(uid, await L.requiredChannels());
  return st.every(c => c.joined);
}
const chList = t => (Array.isArray(t.channels) ? t.channels.filter(Boolean) : Object.values(t.channels || {})).concat(!t.channels && t.url ? [{ title: t.title, url: t.url }] : []);
const balanceOf = async uid => Number(await L.val(`users/${uid}/balance`)) || 0;
const credit = (uid, n) => L.db.ref(`users/${uid}/balance`).transaction(b => Math.round(((Number(b) || 0) + n) * 100) / 100);

/* ---------- devices ---------- */
function parseUA(ua, plat) {
  const os = /Android ([\d.]+)/.test(ua) ? "Android " + RegExp.$1 : /iPhone|iPad|iPod/.test(ua) ? "iOS" : /Windows NT/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : plat || "Unknown";
  let model = (/Android[^;)]*;\s*([^;)]+?)(?:\sBuild|\)|;)/.exec(ua) || [])[1] || (/iPad/.test(ua) ? "iPad" : /iPhone/.test(ua) ? "iPhone" : "");
  if (/^(K|wv)$/i.test(model)) model = "";
  const br = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "WebView";
  const app = plat ? "Telegram " + ({ android: "Android", ios: "iOS", tdesktop: "Desktop", macos: "macOS", web: "Web", weba: "Web", webk: "Web" }[plat] || plat) : br;
  return { device: model || os, os, browser: app };
}
const maskIp = ip => String(ip || "").includes(":") ? String(ip).split(":").slice(0, 2).join(":") + ":…" : String(ip || "").split(".").map((x, i) => i === 1 || i === 2 ? "•••" : x).join(".");
async function touchSession(req) {
  if (!req.dev) return true;
  const ref = L.db.ref(`sessions/${req.uid}/${req.dev}`), cur = (await ref.get()).val();
  if (cur && cur.revoked) { revoked.add(req.uid + ":" + req.dev); return false; }
  const plat = String(req.get("x-platform") || "").slice(0, 16).replace(/[^\w]/g, "");
  await ref.update({ ...parseUA(req.get("user-agent") || "", plat), ip: req.ip, lastSeen: Date.now(), ...(cur ? {} : { firstSeen: Date.now() }) });
  return true;
}

/* fallback: fetch the Telegram profile photo with the bot (small thumbnail, stored inline) */
async function botPhoto(uid) {
  const p = await L.tg("getUserProfilePhotos", { user_id: Number(uid), limit: 1 });
  const id = p.ok && p.result.photos[0] && p.result.photos[0][0] && p.result.photos[0][0].file_id; if (!id) return "";
  const f = await L.tg("getFile", { file_id: id }); if (!f.ok) return "";
  const r = await fetch(`https://api.telegram.org/file/bot${L.primary().token}/${f.result.file_path}`), b = Buffer.from(await r.arrayBuffer());
  return b.length < 80000 ? "data:image/jpeg;base64," + b.toString("base64") : "";
}

/* ---------- dashboard ---------- */
router.get("/dashboard", ...A, wrap(async (req, res) => {
  const tu = req.tgUser, uid = req.uid;
  let { user } = await L.ensureUser(tu, { botId: req.botId, photoUrl: tu.photo_url || "" });
  if (user.status === "blocked") return L.fail(res, "blocked");
  if (!(await touchSession(req))) return L.fail(res, "revoked");
  if (!user.photoUrl && !user.photoTried) {
    const ph = await botPhoto(uid).catch(() => ""); await L.db.ref("users/" + uid).update({ photoTried: true, ...(ph ? { photoUrl: ph } : {}) }); user.photoUrl = ph;
  }
  const s = await L.settings(), today = L.today();
  const required = await L.checkChannels(uid, await L.requiredChannels());
  if (required.every(c => c.joined)) { await L.creditReferral(uid); user = (await L.val("users/" + uid)) || user; }

  const doneSnap = (await L.db.ref("task_done").orderByKey().startAt(uid + "_").endAt(uid + "_\uf8ff").get()).val() || {};
  const tasks = await Promise.all(Object.entries((await L.val("tasks")) || {}).filter(([, t]) => t && t.status !== "paused").map(async ([id, t]) => {
    const done = !!doneSnap[uid + "_" + id];
    const channels = done ? [] : await L.checkChannels(uid, chList(t));
    return { id, title: t.title, reward: Number(t.reward) || 0, type: t.type || "join", status: done ? "done" : "open", channels };
  }));
  const wd = Object.entries((await L.db.ref("withdrawals").orderByChild("userId").equalTo(uid).limitToLast(30).get()).val() || {})
    .map(([id, w]) => ({ id, method: w.method, amount: w.amount, status: w.status, createdAt: w.createdAt })).sort((a, b) => b.createdAt - a.createdAt);
  const bot = L.bots.get(req.botId) || L.primary();
  res.json({
    settings: {
      texts: s.texts || {}, botName: s.botName || "BD Pay", botLogo: s.botLogo || "", minWithdraw: s.minWithdraw, refReward: s.refReward ?? 5, supportUrl: s.supportUrl || "",
      adReward: s.adReward ?? 0.1, adDailyLimit: s.adDailyLimit ?? 20, adSeconds: s.adSeconds ?? 15, amounts: s.amounts, chargeOn: s.chargeOn, methods: s.methods, botUsername: bot.username
    },
    user: { id: uid, name: user.firstName, username: user.username || "", photoUrl: user.photoUrl || "", customPhoto: !!user.customPhoto, balance: Number(user.balance) || 0, refs: user.referralsCount || 0, lang: user.lang || "", joinedAt: user.joinedAt },
    tasks, withdrawals: wd,
    ads: { done: Number(await L.val(`ad_counts/${uid}/${today}`)) || 0, limit: Number(s.adDailyLimit) || 20, reward: Number(s.adReward) || 0, seconds: Math.max(5, Number(s.adSeconds) || 15) },
    requiredChannels: required, referralLink: `https://t.me/${bot.username}?start=ref${uid}`
  });
}));

/* ---------- channels + tasks ---------- */
router.post("/channels/verify", ...A, strict, wrap(async (req, res) => {
  if (!(await activeUser(req, res))) return;
  const channels = await L.checkChannels(req.uid, await L.requiredChannels()), completed = channels.every(c => c.joined);
  if (completed) await L.creditReferral(req.uid);
  res.json({ ok: true, channels, completed });
}));

router.post("/tasks/:id/verify", ...A, strict, wrap(async (req, res) => {
  const user = await activeUser(req, res); if (!user) return;
  if (!(await gateOk(req.uid))) return L.fail(res, "join_required");
  const id = req.params.id; if (!/^[\w-]{1,40}$/.test(id)) return L.fail(res, "bad");
  const t = await L.val("tasks/" + id); if (!t || t.status === "paused") return L.fail(res, "not_found");
  if (await L.val(`task_done/${req.uid}_${id}`)) return res.json({ ok: true, channels: [], completed: true, balance: await balanceOf(req.uid) });
  const channels = await L.checkChannels(req.uid, chList(t)), completed = channels.length > 0 && channels.every(c => c.joined);
  let balance;
  if (completed) {
    const claim = await L.db.ref(`task_done/${req.uid}_${id}`).transaction(v => v ? undefined : { at: Date.now() });
    if (claim.committed) {
      const lim = Number(t.dailyLimit) || 0;
      if (lim) {
        const c = await L.db.ref(`task_stats/${id}/${L.today()}`).transaction(n => (n || 0) < lim ? (n || 0) + 1 : undefined);
        if (!c.committed) { await L.db.ref(`task_done/${req.uid}_${id}`).remove(); return L.fail(res, "limit"); }
      }
      balance = (await credit(req.uid, Number(t.reward) || 0)).snapshot.val();
      await L.db.ref("task_submissions").push({ userId: req.uid, telegramId: req.uid, taskId: id, status: "approved", auto: true, createdAt: Date.now() });
    } else balance = await balanceOf(req.uid);
  }
  res.json({ ok: true, channels, completed, balance });
}));

/* ---------- ads ---------- */
router.post("/ads/start", ...A, strict, wrap(async (req, res) => {
  if (!(await activeUser(req, res))) return;
  if (!(await gateOk(req.uid))) return L.fail(res, "join_required");
  const s = await L.settings(), limit = Number(s.adDailyLimit) || 20, seconds = Math.max(5, Number(s.adSeconds) || 15);
  if ((Number(await L.val(`ad_counts/${req.uid}/${L.today()}`)) || 0) >= limit) return L.fail(res, "limit");
  const ads = Object.values((await L.val("ads")) || {}).filter(a => a && a.status !== "paused" && /^https?:\/\//i.test(a.url || ""));
  if (!ads.length) return res.json({ url: "", token: "", seconds });
  const token = crypto.randomBytes(18).toString("hex");
  await L.db.ref("ad_tokens/" + token).set({ uid: req.uid, startedAt: Date.now(), claimed: false });
  res.json({ url: ads[Math.floor(Math.random() * ads.length)].url, token, seconds });
}));

router.post("/ads/claim", ...A, strict, wrap(async (req, res) => {
  if (!(await activeUser(req, res))) return;
  const token = String((req.body || {}).token || ""); if (!/^[a-f0-9]{36}$/.test(token)) return L.fail(res, "bad");
  const s = await L.settings(), seconds = Math.max(5, Number(s.adSeconds) || 15), limit = Number(s.adDailyLimit) || 20;
  const t = await L.val("ad_tokens/" + token);
  if (!t || t.uid !== req.uid || t.claimed) return L.fail(res, "bad");
  if (Date.now() - t.startedAt < seconds * 1000 - 800) return L.fail(res, "early");
  const claim = await L.db.ref("ad_tokens/" + token).transaction(v => v && !v.claimed ? { ...v, claimed: true } : undefined);
  if (!claim.committed) return L.fail(res, "bad");
  const c = await L.db.ref(`ad_counts/${req.uid}/${L.today()}`).transaction(n => (n || 0) < limit ? (n || 0) + 1 : undefined);
  if (!c.committed) return L.fail(res, "limit");
  const balance = (await credit(req.uid, Number(s.adReward) || 0)).snapshot.val();
  res.json({ ok: true, balance, done: c.snapshot.val() });
}));

/* ---------- withdraw ---------- */
router.post("/withdraw", ...A, withdrawLimit, wrap(async (req, res) => {
  if (!(await activeUser(req, res))) return;
  if (!(await gateOk(req.uid))) return L.fail(res, "join_required");
  const b = req.body || {}, s = await L.settings();
  if (Number(b.amount) < (Number(s.minWithdraw) || 0)) return L.fail(res, "bad");
  try { res.json(await W.createWithdrawal(req.uid, { method: String(b.method || ""), accountNumber: String(b.accountNumber || ""), amount: b.amount })); }
  catch (e) { res.status(400).json({ code: "withdraw", error: e.message }); }
}));

/* ---------- profile + devices ---------- */
router.post("/profile", ...A, wrap(async (req, res) => {
  if (!(await activeUser(req, res))) return;
  const b = req.body || {}, patch = {};
  if (b.lang === "bn" || b.lang === "en") patch.lang = b.lang;
  if (b.resetPhoto) { patch.customPhoto = false; patch.photoUrl = req.tgUser.photo_url || (await botPhoto(req.uid).catch(() => "")); }
  if (typeof b.photo === "string") {
    if (b.photo.length > 200000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.photo)) return L.fail(res, "bad");
    patch.photoUrl = b.photo; patch.customPhoto = true;
  }
  if (Object.keys(patch).length) await L.db.ref("users/" + req.uid).update(patch);
  res.json({ ok: true, photoUrl: patch.photoUrl, customPhoto: patch.customPhoto });
}));

router.get("/sessions", ...A, wrap(async (req, res) => {
  if (!(await activeUser(req, res))) return;
  const list = Object.entries((await L.val("sessions/" + req.uid)) || {}).filter(([, v]) => v && !v.revoked)
    .map(([id, v]) => ({ id, device: v.device, os: v.os, browser: v.browser, ip: maskIp(v.ip), lastSeen: v.lastSeen, firstSeen: v.firstSeen, current: id === req.dev }))
    .sort((a, b) => b.lastSeen - a.lastSeen).slice(0, 12);
  res.json({ sessions: list });
}));

router.post("/sessions/revoke", ...A, strict, wrap(async (req, res) => {
  if (!(await activeUser(req, res))) return;
  const b = req.body || {}, all = (await L.val("sessions/" + req.uid)) || {};
  const ids = b.all ? Object.keys(all) : [String(b.deviceId || "")];
  for (const id of ids) {
    if (id === req.dev || !all[id]) continue;
    await L.db.ref(`sessions/${req.uid}/${id}`).update({ revoked: true, revokedAt: Date.now() }); revoked.add(req.uid + ":" + id);
  }
  res.json({ ok: true });
}));

module.exports = router;
