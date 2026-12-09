/* index.js — BD Pay server: security, keep-alive, webhook, API, backups */
const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const crypto = require("crypto");
const rateLimit = require("express-rate-limit");

const L = require("./lib");
L.initFirebase();
const W = require("./withdraw-notify");
const bots = require("./bots");
const api = require("./api");

W.init(L.db);
W.userSender = async (uid, text) => L.sendTo(uid, L.h(text), {}, await L.val(`users/${uid}/botId`));

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(require("./shield")());

/* ---------- 1. temporary IP ban for abusers ---------- */
const strikes = new Map(), bans = new Map();
const strike = (ip, n = 1) => {
  const now = Date.now(), s = (strikes.get(ip) || []).filter(t => now - t < 600e3); for (let i = 0; i < n; i++) s.push(now); strikes.set(ip, s);
  if (s.length >= 25) { bans.set(ip, now + 30 * 60e3); strikes.delete(ip); console.warn("IP banned 30m:", ip); }
  if (strikes.size > 20000) strikes.clear();
};
app.use((req, res, next) => { const b = bans.get(req.ip); if (b && b > Date.now()) return res.status(403).end(); next(); });

/* ---------- 2. health (open, tiny) — used by keep-alive pings ---------- */
let lastPing = Date.now();
app.get("/health", (req, res) => { lastPing = Date.now(); res.set("Access-Control-Allow-Origin", "*").set("Cache-Control", "no-store").json({ ok: true, t: Date.now(), bots: L.bots.size }); });

/* ---------- 3. Telegram webhook (secret header checked) ---------- */
app.post("/tg/:id", express.json({ limit: "1mb" }), (req, res) => {
  const got = String(req.get("x-telegram-bot-api-secret-token") || ""), exp = bots.secretFor(req.params.id);
  if (got.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(exp))) { strike(req.ip, 5); return res.sendStatus(403); }
  if (!L.bots.has(req.params.id)) return res.sendStatus(503); // still booting: Telegram will retry
  res.sendStatus(200);
  bots.handle(req.params.id, req.body);
});

/* ---------- 4. hardened API ---------- */
const allowed = new Set([process.env.USER_PANEL_URL, process.env.ADMIN_PANEL_URL, ...(process.env.ALLOWED_ORIGINS || "").split(",")].map(x => (x || "").trim().replace(/\/$/, "")).filter(Boolean));
app.use("/api", helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
app.use("/api", (req, res, next) => { const o = req.get("origin"); if (o && !allowed.has(o)) { strike(req.ip, 3); return res.status(403).json({ error: "forbidden" }); } next(); });
app.use("/api", cors({ origin: (o, cb) => cb(null, !o || allowed.has(o)), allowedHeaders: ["Content-Type", "X-Telegram-Init-Data", "X-Device-Id", "X-Platform"], maxAge: 600 }));
app.use("/api", rateLimit({ windowMs: 60e3, limit: 120, standardHeaders: true, legacyHeaders: false, handler: (req, res) => { strike(req.ip, 2); res.status(429).json({ code: "busy", error: "Too many requests" }); } }));
app.use("/api/profile", express.json({ limit: "300kb" }));
app.use("/api", express.json({ limit: "20kb" }));
app.use("/api", api);
app.use((err, req, res, next) => res.status(err.status || 400).json({ code: "bad", error: "Bad request" }));
app.use((req, res) => res.status(404).end());

/* ---------- 5. start ---------- */
const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, async () => {
  console.log("listening on", PORT);
  try {
    await bots.start();
    W.watchWithdrawals();
    if (process.env.ALERT_ON_BOOT !== "false") L.notifyAdmins("🟢 <b>সার্ভার চালু হয়েছে</b> (" + new Date().toLocaleString("en-GB", { timeZone: "Asia/Dhaka" }) + ")").catch(() => {});
  } catch (e) { console.error("boot failed", e); process.exit(1); }
});
server.keepAliveTimeout = 65e3; server.headersTimeout = 70e3; server.requestTimeout = 20e3;

/* ---------- 6. keep Render awake: self-ping every 5 minutes ---------- */
const SELF = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");
if (SELF) setInterval(() => fetch(SELF + "/health", { signal: AbortSignal.timeout(15000) }).catch(e => console.warn("self-ping failed:", e.message)), 5 * 60e3);

/* ---------- 7. housekeeping + nightly backup (03:00 Dhaka, sent to the first admin on Telegram) ---------- */
setInterval(async () => {
  try {
    const old = (await L.db.ref("ad_tokens").orderByChild("startedAt").endAt(Date.now() - 2 * 3600e3).limitToFirst(500).get()).val() || {};
    await Promise.all(Object.keys(old).map(k => L.db.ref("ad_tokens/" + k).remove()));
    if (new Date(Date.now() + 6 * 3600e3).getUTCHours() !== 3) return;
    const d = L.today(); if ((await L.val("stats/lastBackup")) === d) return;
    await L.db.ref("stats/lastBackup").set(d);
    const out = {}; for (const p of ["settings", "users", "tasks", "channels", "ads", "withdrawals", "task_done", "bots"]) out[p] = await L.val(p);
    const f = new FormData(); f.append("chat_id", L.adminIds(await L.settings())[0]); f.append("caption", "🗄 Backup " + d);
    f.append("document", new Blob([JSON.stringify(out)], { type: "application/json" }), `backup-${d}.json`);
    await L.tgCall(L.primary().token, "sendDocument", null, f);
  } catch (e) { console.error("housekeeping", e.message); }
}, 30 * 60e3);

process.on("unhandledRejection", e => console.error("unhandledRejection", e));
process.on("uncaughtException", e => { console.error("uncaughtException", e); process.exit(1); }); // Render restarts the service automatically
process.on("SIGTERM", () => server.close(() => process.exit(0)));
