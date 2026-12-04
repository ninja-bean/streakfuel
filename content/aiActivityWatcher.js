/**
 * Passive AI activity watcher.
 *
 * Privacy contract: this script never reads composer values, message text,
 * page text, or anything else. It only notices a send gesture (Enter without
 * Shift inside a composer, or a click on a send/submit control) and tells the
 * worker which host produced it. No page content is collected or transmitted.
 */
(() => {
  "use strict";

  const MODELS_BY_HOST = {
    "claude.ai": "claude",
    "gemini.google.com": "gemini",
    "chatgpt.com": "chatgpt"
  };

  const model = MODELS_BY_HOST[window.location.hostname];
  if (!model) return;

  const MIN_INTERVAL_MS = 5000;
  let lastSentAt = 0;

  function signalActivity() {
    const now = Date.now();
    if (now - lastSentAt < MIN_INTERVAL_MS) return;
    lastSentAt = now;

    try {
      chrome.runtime.sendMessage({ type: "AI_ACTIVITY", model }, () => {
        // Reading lastError prevents noisy "unchecked runtime.lastError" logs
        // when the extension is reloaded while a tab stays open.
        void chrome.runtime.lastError;
      });
    } catch {
      // Extension context invalidated (update/reload). Stay silent.
    }
  }

  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const composer = target.closest('textarea, [contenteditable="true"]');
      if (!composer) return;
      signalActivity();
    },
    true
  );

  document.addEventListener(
    "click",
    (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const control = target.closest('button, [role="button"]');
      if (!control) return;

      const label = control.getAttribute("aria-label") || control.getAttribute("data-testid") || "";
      if (!/send|submit/i.test(label)) return;
      signalActivity();
    },
    true
  );
})();
