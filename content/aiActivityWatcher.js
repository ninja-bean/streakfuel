/**
 * Passive AI usage watcher (v2).
 *
 * Privacy contract: prompt and response text stays in the page and is never
 * stored, logged or transmitted. We read only enough characters to compute an
 * integer token estimate in memory, then immediately discard the string.
 *
 * Sends only: { type: "AI_USAGE_DELTA", modelId, tokensUsed, detectedResetEpochMs }
 */
(() => {
  "use strict";

  const MODELS_BY_HOST = {
    "claude.ai": "claude",
    "gemini.google.com": "gemini",
    "chatgpt.com": "chatgpt"
  };

  const modelId = MODELS_BY_HOST[window.location.hostname];
  if (!modelId) return;

  const ASSISTANT_SELECTORS = {
    claude: [".font-claude-message"],
    chatgpt: ['[data-message-author-role="assistant"]'],
    gemini: ["model-response", ".model-response-text"]
  };

  const ESTIMATE_DIVISOR = 4;
  const MIN_PROMPT_TOKENS = 50;
  const SETTLE_MS = 2500;
  const SEND_DEDUPE_MS = 800;

  let lastAssistantChars = measureAssistantChars();
  let settleTimer = null;
  let lastPromptSentAt = 0;

  function estimateTokens(charLength) {
    return Math.max(1, Math.ceil(Math.max(0, charLength) / ESTIMATE_DIVISOR));
  }

  function measureAssistantChars() {
    const selectors = ASSISTANT_SELECTORS[modelId] || [];
    // Use the first selector that matches. Several AI sites nest a text
    // container inside the outer response element, so summing every selector
    // would count the same response twice.
    for (const selector of selectors) {
      const nodes = document.querySelectorAll(selector);
      if (nodes.length === 0) continue;
      let total = 0;
      for (const node of nodes) {
        // Read length only. The text is never retained or sent.
        const length = node.textContent ? node.textContent.length : 0;
        total += length;
      }
      return total;
    }
    return 0;
  }

  function sendUsage(tokensUsed, detectedResetEpochMs = null) {
    const rounded = Math.max(0, Math.round(tokensUsed));
    if (rounded <= 0) return;
    try {
      chrome.runtime.sendMessage(
        {
          type: "AI_USAGE_DELTA",
          modelId,
          tokensUsed: rounded,
          detectedResetEpochMs
        },
        () => {
          // Reading lastError prevents noisy logs after an extension reload.
          void chrome.runtime.lastError;
        }
      );
    } catch {
      // The tab may outlive the extension; silently ignore.
    }
  }

  function findComposer(target) {
    if (!(target instanceof Element)) return null;
    const direct = target.closest(
      '[contenteditable="true"], textarea, #prompt-textarea'
    );
    if (direct) return direct;
    return document.querySelector(
      '#prompt-textarea, main [contenteditable="true"], textarea'
    );
  }

  function composerCharLength(composer) {
    if (!composer) return 0;
    if (typeof composer.value === "string") return composer.value.length;
    return composer.textContent ? composer.textContent.length : 0;
  }

  function isSendControl(target) {
    if (!(target instanceof Element)) return false;
    const button = target.closest(
      'button[aria-label*="send" i], button[data-testid="send-button"], button[type="submit"], [role="button"][aria-label*="send" i]'
    );
    if (!button) return false;
    if (button.disabled) return false;
    if (button.getAttribute("aria-disabled") === "true") return false;
    return true;
  }

  function recordPrompt(composer) {
    const now = Date.now();
    if (now - lastPromptSentAt < SEND_DEDUPE_MS) return;
    lastPromptSentAt = now;

    const charLength = composerCharLength(composer);
    if (charLength <= 0) return;
    const promptTokens = Math.max(MIN_PROMPT_TOKENS, estimateTokens(charLength));
    sendUsage(promptTokens);
  }

  function onKeyDown(event) {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    const composer = findComposer(event.target);
    if (!composer) return;
    if (!composer.contains(event.target) && event.target !== composer) return;
    recordPrompt(composer);
  }

  function onClick(event) {
    if (!isSendControl(event.target)) return;
    recordPrompt(findComposer(event.target));
  }

  function scheduleAssistantMeasure() {
    if (settleTimer !== null) window.clearTimeout(settleTimer);
    settleTimer = window.setTimeout(() => {
      settleTimer = null;
      const current = measureAssistantChars();
      const deltaChars = current - lastAssistantChars;
      lastAssistantChars = current;
      if (deltaChars > 0) {
        sendUsage(estimateTokens(deltaChars));
      }
    }, SETTLE_MS);
  }

  document.addEventListener("keydown", onKeyDown, { capture: true, passive: true });
  document.addEventListener("click", onClick, { capture: true, passive: true });

  const observer = new MutationObserver(() => {
    scheduleAssistantMeasure();
  });

  const start = () => {
    if (!document.body) return;
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true
    });
  };

  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
})();
