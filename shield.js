/* shield.js — extra guard for the BD Pay server (no new packages).
   Add this one line to server/index.js, right after  app.disable("x-powered-by");
       app.use(require("./shield")());
   It blocks, before any API or bot code runs:
   - unsafe methods (PUT, DELETE, TRACE, CONNECT...)
   - over-long URLs
   - path/SQL/script injection patterns in the URL and query string
   - known scanner tools (sqlmap, nikto, nmap...)
   - POST requests that are not JSON
   IPs that keep hitting these rules are banned for 15 minutes.
   Telegram message bodies are NOT scanned for words, so normal chat text is never blocked. */

const BAD_TARGET = /(\.\.|%2e%2e|%00|<script|%3cscript|javascript:|union(\s|%20|\+)+select|;\s*drop\s|\/etc\/passwd|\/proc\/self|\/\.env|\/\.git|wp-admin|wp-login|phpmyadmin|xmlrpc\.php|\/cgi-bin\/)/i;
const BAD_AGENT = /(sqlmap|nikto|nmap|masscan|acunetix|nessus|dirbuster|gobuster|zgrab|wpscan|havij|hydra)/i;
const METHODS = new Set(["GET", "HEAD", "POST", "OPTIONS"]);

function decodeOnce(s) {
  try { return decodeURIComponent(s); } catch (e) { return s; }
}

module.exports = function shield(opts = {}) {
  const limit = opts.limit || 10;            // bad requests in 10 min before a ban
  const banMs = opts.banMs || 15 * 60e3;     // ban length
  const strikes = new Map(), bans = new Map();

  return function shieldMiddleware(req, res, next) {
    const now = Date.now(), ip = req.ip || "unknown";

    const until = bans.get(ip);
    if (until && until > now) return res.status(403).end();

    if (strikes.size > 50000) { strikes.clear(); bans.clear(); }

    const raw = req.originalUrl || req.url || "";
    const target = decodeOnce(raw).toLowerCase();
    const agent = req.get("user-agent") || "";
    const type = req.get("content-type") || "";
    let why = null, code = 400;

    if (!METHODS.has(req.method)) { why = "method"; code = 405; }
    else if (raw.length > 2048) { why = "url-too-long"; code = 414; }
    else if (BAD_TARGET.test(target)) { why = "bad-target"; code = 400; }
    else if (BAD_AGENT.test(agent)) { why = "scanner-agent"; code = 403; }
    else if (req.method === "POST" && !/application\/json/i.test(type)) { why = "not-json"; code = 415; }

    if (!why) return next();

    const list = (strikes.get(ip) || []).filter(t => now - t < 10 * 60e3);
    list.push(now);
    strikes.set(ip, list);
    if (list.length >= limit) { bans.set(ip, now + banMs); strikes.delete(ip); console.warn("[shield] banned 15m:", ip); }
    console.warn("[shield]", why, ip, req.method, raw.slice(0, 200));
    return res.status(code).end();
  };
};
