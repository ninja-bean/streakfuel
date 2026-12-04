/**
 * StreakFuel popup controller. All wiring is attached here with
 * addEventListener — popup.html contains no inline handlers or scripts.
 */

import {
  AI_KEYS,
  AI_LABELS,
  PLATFORM_KEYS,
  getState
} from "../lib/storage.js";
import {
  evaluateState,
  formatCountdown,
  rollExpiredTimers
} from "../lib/nudgeEngine.js";

let state = null;
let currentNudge = null;
let actionChain = Promise.resolve();
let clockId = null;
let lastNudgeSignature = "";
let noticeMessage = "";
let noticeUntil = 0;
let lastStatePollAt = 0;
let polling = false;

const els = {};

function cacheElements() {
  els.statusPill = document.getElementById("status-pill");
  els.statusText = document.getElementById("status-text");
  els.syncBtn = document.getElementById("sync-btn");
  els.settingsBtn = document.getElementById("settings-btn");
  els.nudge = document.getElementById("nudge");
  els.nudgeTitle = document.getElementById("nudge-title");
  els.nudgeMessage = document.getElementById("nudge-message");
  els.openTarget = document.getElementById("open-target");
  els.aiGrid = document.getElementById("ai-grid");
  els.streaksList = document.getElementById("streaks-list");
  els.settingsPanel = document.getElementById("settings-panel");
  els.saveSettings = document.getElementById("save-settings");

  els.username = {
    github: document.getElementById("username-github"),
    leetcode: document.getElementById("username-leetcode"),
    duolingo: document.getElementById("username-duolingo")
  };
  els.paired = {
    github: document.getElementById("paired-github"),
    leetcode: document.getElementById("paired-leetcode"),
    duolingo: document.getElementById("paired-duolingo")
  };
  els.dangerHour = document.getElementById("danger-hour");
  els.burnWarning = document.getElementById("burn-warning");
  els.notifications = document.getElementById("notifications-enabled");
  els.autostart = document.getElementById("autostart-enabled");

  els.aiCards = new Map(
    [...document.querySelectorAll(".ai-card")].map((card) => [
      card.dataset.model,
      {
        card,
        pct: card.querySelector('[data-role="pct"]'),
        ring: card.querySelector('[data-role="ring"]'),
        countdown: card.querySelector('[data-role="countdown"]'),
        timer: card.querySelector('[data-role="timer"]'),
        flag: card.querySelector('[data-role="flag"]')
      }
    ])
  );
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function localDateString(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function sendMessage(message) {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        const error = chrome.runtime.lastError;
        if (error) {
          reject(new Error(error.message));
          return;
        }
        if (!response) {
          reject(new Error("StreakFuel worker did not respond"));
          return;
        }
        resolve(response);
      });
    } catch (error) {
      reject(error);
    }
  });
}

async function call(message) {
  const response = await sendMessage(message);
  if (!response || response.ok !== true) {
    throw new Error(response?.error || "Worker request failed");
  }
  if (response.state) {
    state = response.state;
    renderAll();
  }
  return response;
}

function enqueue(task) {
  const run = actionChain.then(task);
  actionChain = run.catch(() => {});
  return run;
}

function showError(error) {
  noticeMessage = error instanceof Error ? error.message : String(error || "Something went wrong");
  noticeUntil = Date.now() + 5000;
  els.statusPill.dataset.state = "danger";
  els.statusText.textContent = "ERROR";
  els.statusPill.title = noticeMessage;
  console.error("StreakFuel:", error);
}

function setSyncing(syncing) {
  els.syncBtn.disabled = syncing;
  els.syncBtn.classList.toggle("is-spinning", syncing);
  els.syncBtn.setAttribute("aria-busy", syncing ? "true" : "false");
}

function setSaving(saving) {
  els.saveSettings.disabled = saving;
  els.saveSettings.textContent = saving ? "SAVING…" : "SAVE & SYNC";
}

function viewAt(nowMs) {
  const rolled = rollExpiredTimers(state.aiTimers, nowMs);
  return {
    state: { ...state, aiTimers: rolled.aiTimers },
    justResetModels: rolled.justResetModels
  };
}

function nudgeFor(view, nowMs) {
  return evaluateState(view.state, nowMs, new Date(nowMs).getHours(), view.justResetModels);
}

/* --------------------------------------------------------------------------
   Rendering
   -------------------------------------------------------------------------- */

function renderAll() {
  if (!state) {
    renderUnavailable();
    return;
  }
  const nowMs = Date.now();
  const view = viewAt(nowMs);
  const nudge = nudgeFor(view, nowMs);
  renderNudge(nudge);
  renderStatus(nudge, view.state, nowMs);
  renderAi(view.state.aiTimers, nowMs);
  renderStreaks(view.state);
}

function renderLive() {
  if (!state) return;
  const nowMs = Date.now();
  const view = viewAt(nowMs);
  const nudge = nudgeFor(view, nowMs);
  renderNudge(nudge);
  renderStatus(nudge, view.state, nowMs);
  renderAi(view.state.aiTimers, nowMs);

  if (nowMs - lastStatePollAt > 10000) {
    lastStatePollAt = nowMs;
    void pollState();
  }
}

function renderUnavailable() {
  els.nudge.dataset.state = "danger";
  els.nudgeTitle.textContent = "Storage unavailable";
  els.nudgeMessage.textContent = "Reload StreakFuel from chrome://extensions.";
  els.openTarget.hidden = true;
  els.statusPill.dataset.state = "danger";
  els.statusText.textContent = "ERROR";
}

function renderNudge(nudge) {
  const signature = [
    nudge.badgeState,
    nudge.nudgeTitle,
    nudge.nudgeMessage,
    nudge.targetPlatform || ""
  ].join("\u0000");

  currentNudge = nudge;
  els.nudge.dataset.state = nudge.badgeState;

  if (signature !== lastNudgeSignature) {
    lastNudgeSignature = signature;
    els.nudgeTitle.textContent = nudge.nudgeTitle;
    els.nudgeMessage.textContent = nudge.nudgeMessage;
    els.openTarget.hidden = !nudge.targetPlatform;
  }
}

function renderStatus(nudge, viewState, nowMs) {
  if (nowMs < noticeUntil) {
    els.statusPill.dataset.state = "danger";
    els.statusText.textContent = "ERROR";
    els.statusPill.title = noticeMessage;
    return;
  }

  const unfinished = Object.values(viewState.streaks).filter(
    (streak) => streak && streak.doneToday !== true
  ).length;

  const labels = {
    burn_soon: "BURN",
    fuel_ready: "FUEL",
    danger: `${unfinished} OPEN`,
    safe: "CLEAR",
    idle: "IDLE"
  };

  els.statusPill.dataset.state = nudge.badgeState;
  els.statusText.textContent = labels[nudge.badgeState] || "IDLE";
  els.statusPill.title = nudge.nudgeMessage;
}

function renderAi(aiTimers, nowMs) {
  for (const [model, refs] of els.aiCards) {
    const timer = aiTimers[model];
    if (!timer) continue;

    const pct = clamp(Math.round(Number(timer.remainingPercent) || 0), 0, 100);
    const resetAt = Number(timer.resetAtEpochMs);
    const active = Number.isFinite(resetAt) && resetAt > nowMs;

    refs.pct.textContent = `${pct}%`;
    refs.ring.style.strokeDashoffset = String(100 - pct);
    refs.countdown.textContent = active ? formatCountdown(resetAt, nowMs) : "READY";
    refs.timer.textContent = active ? "RESET" : "START";
    refs.flag.textContent = timer.autoStartEnabled ? "AUTO" : "MANUAL";
  }
}

function renderStreaks(viewState) {
  const fragment = document.createDocumentFragment();

  for (const platformKey of PLATFORM_KEYS) {
    const streak = viewState.streaks[platformKey];
    if (!streak) continue;

    const row = document.createElement("div");
    row.className = "streak-row";
    row.dataset.platform = platformKey;
    row.dataset.done = streak.doneToday === true ? "true" : "false";

    const check = document.createElement("button");
    check.type = "button";
    check.className = "check";
    check.setAttribute("role", "checkbox");
    check.setAttribute("aria-checked", streak.doneToday === true ? "true" : "false");
    check.setAttribute("aria-label", `Mark ${streak.label} done today`);
    check.dataset.action = "toggle-done";
    check.dataset.platform = platformKey;
    check.innerHTML =
      '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6.4 4.6 9 10 3.2" fill="none" stroke="#FFFFFF" stroke-width="1.8" stroke-linecap="square"></path></svg>';

    const main = document.createElement("div");
    main.className = "streak-main";

    const link = document.createElement("a");
    link.className = "streak-name";
    link.href = streak.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = streak.label;
    const external = document.createElement("span");
    external.className = "ext";
    external.setAttribute("aria-hidden", "true");
    external.textContent = "↗";
    link.appendChild(external);

    const sub = document.createElement("div");
    sub.className = "streak-sub";

    const paired = document.createElement("span");
    paired.className = "paired-tag";
    const aiName = AI_LABELS[streak.pairedAI] || streak.pairedAI || "AI";
    paired.textContent = `[${aiName.toUpperCase()}]`;

    const sync = document.createElement("span");
    sync.className = "sync-tag";
    const hasUsername = Boolean(streak.username);
    const synced = hasUsername && streak.lastSyncOk === true;
    sync.textContent = synced ? "SYNCED" : "MANUAL";
    if (hasUsername && !streak.lastSyncOk) {
      sync.title = "Last sync failed — manual check-in available";
    }

    sub.append(paired, sync);
    main.append(link, sub);

    const days = document.createElement("span");
    days.className = "streak-days";
    days.textContent = `${Math.max(0, Math.round(Number(streak.streakDays) || 0))}d`;

    row.append(check, main, days);
    fragment.appendChild(row);
  }

  els.streaksList.replaceChildren(fragment);
}

/* --------------------------------------------------------------------------
   Interactions
   -------------------------------------------------------------------------- */

function toggleDone(platformKey) {
  if (!state?.streaks?.[platformKey]) return;
  const next = clone(state);
  const streak = next.streaks[platformKey];
  const done = streak.doneToday !== true;
  streak.doneToday = done;
  streak.manualOverrideDate = done ? localDateString() : null;
  return call({ type: "UPDATE_STATE", state: next });
}

function handleAiClick(event) {
  if (!state) return;
  const button = event.target instanceof Element ? event.target.closest("button[data-action]") : null;
  if (!button) return;
  const card = button.closest(".ai-card");
  const model = card?.dataset.model;
  if (!model || !state.aiTimers?.[model]) return;

  const action = button.dataset.action;
  if (action === "timer") {
    const active = Number(state.aiTimers[model].resetAtEpochMs) > Date.now();
    void enqueue(() =>
      call({ type: active ? "RESET_TIMER" : "START_TIMER", model })
    ).catch(showError);
    return;
  }

  if (action === "inc" || action === "dec") {
    void enqueue(async () => {
      const next = clone(state);
      const timer = next.aiTimers[model];
      const step = clamp(Math.round(Number(timer.stepPercent) || 5), 1, 25);
      timer.remainingPercent = clamp(
        Math.round(Number(timer.remainingPercent) || 0) + (action === "inc" ? step : -step),
        0,
        100
      );
      await call({ type: "UPDATE_STATE", state: next });
    }).catch(showError);
  }
}

function handleStreakClick(event) {
  const button =
    event.target instanceof Element ? event.target.closest('button[data-action="toggle-done"]') : null;
  if (!button) return;
  const platformKey = button.dataset.platform;
  if (!platformKey) return;
  void enqueue(() => toggleDone(platformKey)).catch(showError);
}

async function syncNow() {
  setSyncing(true);
  try {
    await enqueue(() => call({ type: "SYNC_NOW" }));
  } finally {
    setSyncing(false);
  }
}

function openTarget() {
  const platformKey = currentNudge?.targetPlatform;
  if (!platformKey || !state?.streaks?.[platformKey]) return;
  const url = state.streaks[platformKey].url;
  try {
    const pending = chrome.tabs.create({ url });
    if (pending && typeof pending.catch === "function") {
      pending.catch(() => window.open(url, "_blank", "noopener"));
    }
  } catch {
    window.open(url, "_blank", "noopener");
  }
}

function selectValue(select, value, formatter) {
  const raw = String(value);
  const exists = [...select.options].some((option) => option.value === raw);
  if (!exists) {
    const option = document.createElement("option");
    option.value = raw;
    option.textContent = formatter(value);
    select.appendChild(option);
  }
  select.value = raw;
}

function populateSettings(viewState) {
  for (const key of PLATFORM_KEYS) {
    els.username[key].value = viewState.streaks[key]?.username || "";
    els.paired[key].value = viewState.streaks[key]?.pairedAI || "claude";
  }
  selectValue(els.dangerHour, viewState.settings.dangerHour, (value) => `${pad2(value)}:00`);
  selectValue(els.burnWarning, viewState.settings.burnWarningMinutes, (value) => `${value} MIN`);
  els.notifications.checked = viewState.settings.notificationsEnabled === true;
  els.autostart.checked = AI_KEYS.every(
    (key) => viewState.aiTimers[key]?.autoStartEnabled !== false
  );
}

function toggleSettings() {
  const open = els.settingsPanel.hidden;
  els.settingsPanel.hidden = !open;
  els.settingsBtn.setAttribute("aria-expanded", open ? "true" : "false");
  if (open && state) {
    populateSettings(viewAt(Date.now()).state);
    els.settingsPanel.scrollIntoView({ block: "nearest" });
  }
}

async function saveSettings() {
  if (!state) return;
  const next = clone(state);

  for (const key of PLATFORM_KEYS) {
    next.streaks[key].username = els.username[key].value.trim().slice(0, 80);
    next.streaks[key].pairedAI = els.paired[key].value;
  }

  next.settings.dangerHour = Number(els.dangerHour.value);
  next.settings.burnWarningMinutes = Number(els.burnWarning.value);
  next.settings.notificationsEnabled = els.notifications.checked;
  const autoStart = els.autostart.checked;
  for (const key of AI_KEYS) {
    next.aiTimers[key].autoStartEnabled = autoStart;
  }

  setSaving(true);
  try {
    await enqueue(async () => {
      await call({ type: "UPDATE_STATE", state: next });
      await call({ type: "SYNC_NOW" });
    });
    els.settingsPanel.hidden = true;
    els.settingsBtn.setAttribute("aria-expanded", "false");
  } finally {
    setSaving(false);
  }
}

async function pollState() {
  if (polling) return;
  polling = true;
  try {
    const response = await sendMessage({ type: "GET_STATE" });
    if (response?.ok && response.state) {
      state = response.state;
      renderAll();
    }
  } catch {
    // Popup is closing or the worker is restarting; the next tick retries.
  } finally {
    polling = false;
  }
}

function bindEvents() {
  els.syncBtn.addEventListener("click", () => {
    void syncNow().catch(showError);
  });

  els.settingsBtn.addEventListener("click", toggleSettings);
  els.openTarget.addEventListener("click", openTarget);
  els.aiGrid.addEventListener("click", handleAiClick);
  els.streaksList.addEventListener("click", handleStreakClick);
  els.saveSettings.addEventListener("click", () => {
    void saveSettings().catch(showError);
  });
}

async function init() {
  cacheElements();
  bindEvents();

  try {
    const response = await sendMessage({ type: "GET_STATE" });
    if (response?.ok && response.state) state = response.state;
    else throw new Error(response?.error || "Worker unavailable");
  } catch {
    try {
      state = await getState();
    } catch {
      state = null;
    }
  }

  lastStatePollAt = Date.now();
  renderAll();
  clockId = window.setInterval(renderLive, 1000);
}

window.addEventListener("unload", () => {
  if (clockId !== null) window.clearInterval(clockId);
});

void init();
