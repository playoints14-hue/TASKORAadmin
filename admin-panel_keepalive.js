/* keepalive.js — sends a tiny request to the server every 5 minutes (while the page is open)
   so the Render server doesn't fall asleep. Also pings right away when the page becomes visible again. */
(function () {
  var base = ((window.APP_CONFIG || {}).API_URL || "").replace(/\/$/, "");
  if (!base || /YOUR-SERVER/.test(base)) return;
  var ping = function () { try { fetch(base + "/health", { mode: "no-cors", cache: "no-store", keepalive: true }).catch(function () {}); } catch (e) {} };
  ping(); setInterval(ping, 5 * 60 * 1000);
  document.addEventListener("visibilitychange", function () { if (!document.hidden) ping(); });
})();
