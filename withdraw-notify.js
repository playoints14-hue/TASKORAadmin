/* withdraw-notify.js — BD Pay withdraw flow (Node 18+, firebase-admin)
 *
 * 1. User requests withdraw  -> balance is deducted, record saved as "pending"
 * 2. Message goes to: PUBLIC channel (masked number), ADMIN channel (full history + buttons), admin DMs (same + buttons)
 * 3. Approve -> user gets "আপনার টাকা অ্যাপ্রুভ করা হয়েছে…"      Reject -> money is refunded + user gets a message
 * 4. Works the same whether the admin taps a Telegram button or clicks Approve/Reject in admin.html
 *
 * Wire it up in your bot server:
 *   const W = require("./withdraw-notify");
 *   W.init(admin.database());                       // after admin.initializeApp(...)
 *   W.watchWithdrawals();                           // reacts to status changes (panel + buttons)
 *   app.post("/api/withdraw", auth, async (req,res)=>{ try{ res.json(await W.createWithdrawal(req.uid, req.body)) }catch(e){ res.status(400).json({error:e.message}) } });
 *   // in your Telegram webhook:  if (update.callback_query) await W.handleCallback(update.callback_query);
 */
const TOKEN = process.env.BOT_TOKEN;
let db;
exports.init = d => { db = d; };

const tg = async (m, body) => {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${m}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(x => x.json()).catch(e => ({ ok: false, description: e.message }));
  if (!r.ok) console.error("telegram", m, r.description);
  return r;
};
const h = s => String(s ?? "").replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const mask = n => { n = String(n || ""); return n.length >= 7 ? n.slice(0, 3) + "*".repeat(n.length - 6) + n.slice(-3) : "***"; };
const settings = async () => (await db.ref("settings").get()).val() || {};
const adminIds = s => String(s.adminIds || process.env.ADMIN_IDS || "").split(",").map(x => x.trim()).filter(Boolean);
const val = async p => (await db.ref(p).get()).val();

/* ---- 1. create ---- */
exports.createWithdrawal = async (uid, { method, accountNumber, amount }) => {
  const s = await settings(), m = s.methods || {};
  amount = Number(amount);
  if (!/^01[3-9]\d{8}$/.test(String(accountNumber))) throw new Error("সঠিক মোবাইল নম্বর দিন");
  if (!((method === "bKash" && m.bkash !== false) || (method === "Nagad" && m.nagad !== false))) throw new Error("এই মাধ্যমে এখন উত্তোলন বন্ধ");
  const row = (Array.isArray(s.amounts) ? s.amounts : [[35, 5], [60, 10], [100, 10], [200, 20], [500, 40], [1000, 60]]).filter(Boolean).find(a => Number(a[0]) === amount);
  if (!row) throw new Error("এই পরিমাণ নির্বাচন করা যাবে না");
  const user = await val("users/" + uid);
  if (!user || user.status === "blocked") throw new Error("অ্যাকাউন্ট ব্যবহার করা যাচ্ছে না");
  const charge = s.chargeOn === false ? 0 : Number(row[1]) || 0;
  const tx = await db.ref(`users/${uid}/balance`).transaction(b => (Number(b) || 0) >= amount ? (Number(b) || 0) - amount : undefined);
  if (!tx.committed) throw new Error("ব্যালেন্স যথেষ্ট নয়");
  const ref = db.ref("withdrawals").push();
  const w = { userId: String(uid), telegramId: String(uid), method, accountNumber: String(accountNumber), amount, charge, receive: amount - charge, status: "pending", createdAt: Date.now() };
  await ref.set(w);
  notifyNew(ref.key, w, s, user).catch(e => console.error(e));
  return { ok: true };
};

/* ---- 2. notify ---- */
async function notifyNew(id, w, s, user) {
  const refs = user.referralsCount || 0, name = [user.firstName, user.username && "@" + user.username.replace(/^@/, "")].filter(Boolean).join(" ") || "—";
  const all = Object.entries((await val("withdrawals")) || {}).filter(([, x]) => String(x.userId) === String(w.userId));
  const paid = all.filter(([, x]) => x.status === "approved").reduce((n, [, x]) => n + (Number(x.amount) || 0), 0);
  const hist = all.sort((a, b) => b[1].createdAt - a[1].createdAt).slice(0, 8).map(([, x]) => `• ${x.method} ৳${x.amount} — ${x.status}`).join("\n");
  const net = w.charge ? `\n🧾 চার্জ: ৳${w.charge} | পাবে: ৳${w.receive}` : "";
  const pub = `💸 <b>নতুন উত্তোলন অনুরোধ</b>\n🆔 ইউজার আইডি: <code>${h(w.userId)}</code>\n💰 পরিমাণ: ৳${w.amount}\n📱 নাম্বার: ${h(mask(w.accountNumber))}\n🏦 মাধ্যম: ${h(w.method)}\n👥 মোট রেফার: ${refs}`;
  const adm = `🔔 <b>উত্তোলন অনুরোধ</b> #${id.slice(-6)}\n👤 নাম: ${h(name)}\n🆔 ইউজার আইডি: <code>${h(w.userId)}</code>\n👥 রেফার: ${refs}\n💰 এবারের পরিমাণ: ৳${w.amount}${net}\n🏦 ${h(w.method)}: <code>${h(w.accountNumber)}</code>\n✅ এ পর্যন্ত উত্তোলন (অনুমোদিত): ৳${paid}\n💼 বর্তমান ব্যালেন্স: ৳${Number(await val(`users/${w.userId}/balance`)) || 0}\n\n📜 হিস্টোরি:\n${hist || "—"}`;
  const kb = { inline_keyboard: [[{ text: "✅ Approve", callback_data: "wd:a:" + id }, { text: "❌ Reject", callback_data: "wd:r:" + id }]] };
  const msgs = [];
  const send = async (chat, text, kind, markup) => { if (!chat) return; const r = await tg("sendMessage", { chat_id: chat, text, parse_mode: "HTML", reply_markup: markup }); if (r.ok) msgs.push({ chat, id: r.result.message_id, kind }); };
  await send(s.pubChannel, pub, "pub");
  await send(s.adminChannel, adm, "adm", kb);
  for (const a of adminIds(s)) await send(a, adm, "adm", kb);
  await db.ref(`withdrawals/${id}`).update({ msgs, pubText: pub, admText: adm });
}

/* ---- 3. decide (button) ---- */
exports.handleCallback = async cb => {
  const m = /^wd:([ar]):(.+)$/.exec(cb.data || ""); if (!m) return;
  const s = await settings();
  if (!adminIds(s).includes(String(cb.from.id))) return tg("answerCallbackQuery", { callback_query_id: cb.id, text: "আপনি অনুমোদিত অ্যাডমিন নন", show_alert: true });
  const status = m[1] === "a" ? "approved" : "rejected";
  const tx = await db.ref(`withdrawals/${m[2]}/status`).transaction(v => v === "pending" ? status : undefined);
  await tg("answerCallbackQuery", { callback_query_id: cb.id, text: tx.committed ? (status === "approved" ? "অনুমোদিত ✅" : "বাতিল ❌") : "আগেই সিদ্ধান্ত হয়ে গেছে" });
  /* the watcher below does the rest, so panel clicks and button clicks behave identically */
};

/* ---- 4. finalize on any status change ---- */
exports.watchWithdrawals = () => db.ref("withdrawals").on("child_changed", async snap => {
  const w = snap.val(), id = snap.key;
  if (!w || !["approved", "rejected"].includes(w.status)) return;
  const claim = await db.ref(`withdrawals/${id}/finalized`).transaction(v => v ? undefined : true);
  if (!claim.committed) return;
  try {
    const s = await settings();
    if (w.status === "rejected") await db.ref(`users/${w.userId}/balance`).transaction(b => (Number(b) || 0) + Number(w.amount || 0));
    const text = w.status === "approved" ? (s.msgApprove || "আপনার টাকা অ্যাপ্রুভ করা হয়েছে, অনুগ্রহ করে আপনার অ্যাকাউন্টে চেক করুন।") : (s.msgReject || "আপনার উত্তোলন বাতিল হয়েছে। টাকা আপনার ব্যালেন্সে ফেরত দেওয়া হয়েছে।");
    await (exports.userSender || ((id, t) => tg("sendMessage", { chat_id: id, text: t })))(w.userId, (w.status === "approved" ? "✅ " : "❌ ") + text);
    const tag = w.status === "approved" ? "\n\n✅ <b>অনুমোদিত</b>" : "\n\n❌ <b>বাতিল (টাকা ফেরত)</b>";
    for (const x of w.msgs || []) await tg("editMessageText", { chat_id: x.chat, message_id: x.id, parse_mode: "HTML", text: (x.kind === "pub" ? w.pubText : w.admText) + tag });
  } catch (e) { console.error("finalize", id, e); }
});
