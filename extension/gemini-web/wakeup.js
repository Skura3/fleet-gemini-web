/**
 * Fleet Gemini Web Bridge - instant MV3 service-worker wakeup shim.
 * Runs only on local loopback (http://127.0.0.1/*) so Chromium 138+/Edge 158+
 * wakes background.js immediately on every cold/warm browser launch, waits for
 * the loopback WebSocket handshake to open, and then navigates to Gemini Web.
 */
(function () {
  'use strict';
  function redirectIfWakePage() {
    try {
      if (location.pathname !== '/wakeup') return;
      var meta = document.querySelector('meta[name="fleet-gweb-target"]');
      var target = meta && meta.getAttribute('content');
      if (target && /^https:\/\/([a-z0-9-]+\.)?gemini\.google\.com(\/|$)/i.test(target)) {
        location.replace(target);
      }
    } catch (_) {
      /* ignore */
    }
  }

  try {
    chrome.runtime.sendMessage({ type: 'GWEB_WAKE' }, function () {
      void chrome.runtime.lastError;
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', redirectIfWakePage, { once: true });
      } else {
        redirectIfWakePage();
      }
    });
  } catch (_) {
    /* ignore */
  }
})();
