/**
 * StreakFuel popup controller (v2). All wiring is attached here with
 * addEventListener — popup.html contains no inline handlers or scripts.
 */

import { localDateString, yesterdayLocalDateString } from "../lib/storage.js";
import {
  computeTokenStats,
  evaluateState,
  formatCompactTokens,
  rollDailyStreaks,
  rollExpiredAiWindows
} from "../lib/nudgeEngine.js";

const POLL_MS = 15000;

const PRESETS = {
  github: { name: "GitHub", url: "https://github.com", provider: "github" },
  leetcode: { name: "LeetCode", url: "https://leetcode.com/problemset/", provider: "leetcode" },
  duolingo: { name: "Duolingo", url: "https://www.duolingo.com/learn", provider: "duolingo" },
  codeforces: { name: "Codeforces", url: "https://codeforces.com", provider: "codeforces" },
  monkeytype: { name: "Monkeytype", url: "https://monkeytype.com", provider: "custom" },
  chess: { name: "Chess.com", url: "https://www.chess.com", provider: "custom" },
  anki: { name: "Anki", url: "https://ankiweb.net", provider: "custom" },
  custom: { name: "", url: "", provider: "custom" }
};

const STATUS_LABELS = {
  token_waste: "WASTE",
  streak_danger: "RISK",
  all_clear: "SAFE",
  normal: "QUIET"
};

let state = null;
let nudge = null;
let view = "dashboard";
let streakFormMode = "add";
let streakFormId = null;
let noticeTimer = null;
let pollTimer = null;
let busy = false;

const els = {};

function cacheElements() {
  els.statusPill = document.getElementById("status-pill");
  els.statusText = document.getElementById("status-text");
  els.syncBtn = document.getElementById("sync-btn");
  els.settingsBtn = document.getElementById("settings-btn");

  els.dashboard = document.getElementById("dashboard");
  els.alertBanner = document.getElementById("alert-banner");
  els.alertTitle = document.getElementById("alert-title");
  els.alertMessage = document.getElementById("alert-message");
  els.alertOpen = document.getElementById("alert-open");

  els.aiSummary = document.getElementById("ai-summary");
  els.aiList = document.getElementById("ai-list");

  els.streakSummary = document.getElementById("streak-summary");
  els.addStreakBtn = document.getElementById("add-streak-btn");
  els.streakForm = document.getElementById("streak-form");
  els.presetRow = document.getElementById("preset-row");
  els.streakName = document.getElementById("streak-name");
  els.streakUrl = document.getElementById("streak-url");
  els.streakProvider = document.getElementById("streak-provider");
  els.usernameField = document.getElementById("username-field");
  els.streakUsername = document.getElementById("streak-username");
  els.streakDays = document.getElementById("streak-days");
  els.streakSave = document.getElementById("streak-save");
  els.streakCancel = document.getElementById("streak-cancel");
  els.streaksList = document.getElementById("streaks-list");
  els.streaksEmpty = document.getElementById("streaks-empty");

  els.settingsPanel = document.getElementById("settings-panel");
  els.settingsBack = document.getElementById("settings-back");
  els.addAiBtn = document.getElementById("add-ai-btn");
  els.aiSettingsList = document.getElementById("ai-settings-list");
  els.aiAddForm = document.getElementById("ai-add-form");
  els.aiName = document.getElementById("ai-name");
  els.aiHost = document.getElementById("ai-host");
  els.aiBudget = document.getElementById("ai-budget");
  els.aiWindow = document.getElementById("ai-window");
  els.aiCancel = document.getElementById("ai-cancel");
  els.wasteMin = document.getElementById("waste-min");
  els.wasteWarning = document.getElementById("waste-warning");
  els.dangerHour = document.getElementById("danger-hour");
  els.notificationsEnabled = document.getElementById("notifications-enabled");
  els.settingsSave = document.getElementById("settings-save");

  els.footerNotice = document.getElementById("footer-notice");
}

function send(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          resolve({
            ok: false,
            error: chrome.runtime.lastError.message || "Extension unavailable"
          });
          return;
        }
        resolve(response || { ok: false, error: "No response from background" });
      });
    } catch (error) {
      resolve({
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  });
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function closest(target, selector) {
  return target instanceof Element ? target.closest(selector) : null;
}

function setState(next) {
  if (!next) return;
  const today = localDateString();
  const yesterday = yesterdayLocalDateString();
  state = {
    ...next,
    aiTrackers: rollExpiredAiWindows(next.aiTrackers || [], Date.now()),
    streaks: rollDailyStreaks(next.streaks || [], today, yesterday)
  };
  nudge = evaluateState(state, Date.now(), new Date().getHours());
}

function formatResetIn(totalMinutes) {
  const minutes = Math.max(0, Math.round(totalMinutes));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours <= 0) return `${rest}m`;
  return `${String(hours).padStart(2, "0")}h ${String(rest).padStart(2, "0")}m`;
}

function showNotice(message, isError = false) {
  if (!els.footerNotice) return;
  els.footerNotice.textContent = message;
  els.footerNotice.dataset.error = String(Boolean(isError));
  if (noticeTimer) window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => {
    els.footerNotice.textContent = "";
    els.footerNotice.dataset.error = "false";
  }, 4500);
}

function openUrl(url) {
  if (!url) return;
  try {
    const pending = chrome.tabs.create({ url });
    if (pending && typeof pending.catch === "function") {
      pending.catch(() => window.open(url, "_blank", "noopener"));
    }
  } catch {
    window.open(url, "_blank", "noopener");
  }
}

/* --------------------------------------------------------------------------
   Rendering
   -------------------------------------------------------------------------- */

function applyView() {
  els.dashboard.hidden = view !== "dashboard";
  els.settingsPanel.hidden = view !== "settings";
  els.settingsBtn.setAttribute("aria-expanded", String(view === "settings"));
  els.settingsBtn.setAttribute(
    "aria-label",
    view === "settings" ? "Close settings" : "Open settings"
  );
}

function renderStatus() {
  const badgeState = nudge?.badgeState || "normal";
  els.statusPill.dataset.state = badgeState;
  els.statusText.textContent = STATUS_LABELS[badgeState] || "QUIET";
}

function renderAlert() {
  const urgent =
    nudge?.badgeState === "token_waste" || nudge?.badgeState === "streak_danger";
  els.alertBanner.hidden = !urgent;
  if (!urgent) return;

  els.alertBanner.dataset.state = nudge.badgeState;
  els.alertTitle.textContent = nudge.nudgeTitle || "";
  els.alertMessage.textContent = nudge.nudgeMessage || "";
  els.alertOpen.hidden = !nudge.actionUrl;
  els.alertOpen.dataset.url = nudge.actionUrl || "";
}

function renderAi() {
  const trackers = (state?.aiTrackers || []).filter((tracker) => tracker.enabled);
  els.aiSummary.textContent = `${trackers.length} ACTIVE`;
  els.aiList.replaceChildren();

  if (trackers.length === 0) {
    els.aiList.append(
      el("p", "empty", "No AI trackers enabled. Add or enable one in Settings.")
    );
    return;
  }

  const now = Date.now();
  const wasteMin = state?.settings?.wasteMinUnusedPercent ?? 30;
  const wasteMinutes = state?.settings?.wasteWarningMinutes ?? 60;

  for (const tracker of trackers) {
    const stats = computeTokenStats(tracker, now);
    const atRisk =
      stats.isActiveWindow &&
      stats.remainingPercent >= wasteMin &&
      stats.minutesToReset <= wasteMinutes;

    const row = el("article", "ai-row");
    row.dataset.id = tracker.id;

    const head = el("div", "ai-row-head");
    head.append(el("span", "ai-name", tracker.label || tracker.id));
    if (atRisk) head.append(el("span", "ai-risk", "WASTE RISK"));
    row.append(head);

    const bar = el("div", "bar");
    const fill = el("span", "bar-fill");
    fill.style.width = `${stats.remainingPercent}%`;
    bar.append(fill);
    row.append(bar);

    const readout = el("div", "ai-readout");
    readout.append(el("strong", "", `${formatCompactTokens(stats.tokensLeft)} left`));
    readout.append(
      el(
        "span",
        "",
        `${stats.remainingPercent}% of ${formatCompactTokens(tracker.tokenBudget)}`
      )
    );
    row.append(readout);

    const sub = el(
      "div",
      atRisk ? "ai-sub waste" : "ai-sub",
      stats.isActiveWindow
        ? `Resets in ${formatResetIn(stats.minutesToReset)}`
        : "Full · Idle"
    );
    row.append(sub);

    els.aiList.append(row);
  }
}

function renderStreaks() {
  const streaks = state?.streaks || [];
  const done = streaks.filter((streak) => streak.doneToday).length;
  els.streakSummary.textContent = `${done}/${streaks.length} DONE`;
  els.streaksEmpty.hidden = streaks.length > 0;
  els.streaksList.replaceChildren();

  for (const streak of streaks) {
    const row = el("div", "streak-row");
    row.dataset.id = streak.id;
    row.dataset.done = String(Boolean(streak.doneToday));

    const check = el("button", "check");
    check.type = "button";
    check.setAttribute("role", "checkbox");
    check.setAttribute("aria-checked", String(Boolean(streak.doneToday)));
    check.setAttribute(
      "aria-label",
      `${streak.doneToday ? "Uncheck" : "Check in"} ${streak.name}`
    );
    check.dataset.action = "toggle";
    check.dataset.id = streak.id;
    check.append(el("span", "check-mark", "✓"));
    row.append(check);

    const main = el("div", "streak-main");
    const name = el("a", "streak-name", streak.name);
    name.href = "#";
    name.dataset.action = "open";
    name.dataset.id = streak.id;
    name.append(el("span", "ext", "↗"));
    main.append(name);

    const sub = el("div", "streak-sub");
    const syncable = streak.provider !== "custom" && Boolean(streak.username);
    sub.append(el("span", "tag", syncable ? "SYNCED" : "CUSTOM"));
    if (syncable && streak.lastSyncOk === false) {
      sub.append(el("span", "tag warn", "SYNC FAILED"));
    }
    main.append(sub);
    row.append(main);

    row.append(el("span", "streak-days", `${Math.max(0, streak.streakDays)}d`));

    const actions = el("div", "row-actions");
    const edit = el("button", "icon-mini", "EDIT");
    edit.type = "button";
    edit.dataset.action = "edit";
    edit.dataset.id = streak.id;
    edit.setAttribute("aria-label", `Edit ${streak.name}`);
    const remove = el("button", "icon-mini", "×");
    remove.type = "button";
    remove.dataset.action = "delete";
    remove.dataset.id = streak.id;
    remove.setAttribute("aria-label", `Delete ${streak.name}`);
    actions.append(edit, remove);
    row.append(actions);

    els.streaksList.append(row);
  }
}

function renderThresholds() {
  if (!state?.settings) return;
  els.wasteMin.value = String(state.settings.wasteMinUnusedPercent);
  els.wasteWarning.value = String(state.settings.wasteWarningMinutes);
  els.dangerHour.value = String(state.settings.streakDangerHour);
  els.notificationsEnabled.checked = Boolean(state.settings.notificationsEnabled);
}

function renderAiSettings() {
  els.aiSettingsList.replaceChildren();

  for (const tracker of state?.aiTrackers || []) {
    const row = el("div", "tracker-row");
    row.dataset.id = tracker.id;

    const top = el("div", "tracker-top");
    const toggle = el("label", "tracker-toggle");
    const enabled = document.createElement("input");
    enabled.type = "checkbox";
    enabled.checked = Boolean(tracker.enabled);
    enabled.dataset.aiEnabled = "";
    toggle.append(enabled, el("span", "", tracker.label || tracker.id));
    top.append(toggle, el("span", "tracker-host", tracker.hostPattern || "no host"));
    row.append(top);

    const fields = el("div", "tracker-fields");
    const budgetField = el("label", "field");
    budgetField.append(el("span", "", "TOKEN BUDGET"));
    const budget = document.createElement("input");
    budget.type = "number";
    budget.min = "1";
    budget.step = "1";
    budget.value = String(tracker.tokenBudget);
    budget.dataset.aiBudget = "";
    budgetField.append(budget);

    const windowField = el("label", "field");
    windowField.append(el("span", "", "WINDOW (HOURS)"));
    const windowInput = document.createElement("input");
    windowInput.type = "number";
    windowInput.min = "0.1";
    windowInput.step = "any";
    windowInput.value = String(Math.round((tracker.windowMinutes / 60) * 100) / 100);
    windowInput.dataset.aiWindow = "";
    windowField.append(windowInput);

    fields.append(budgetField, windowField);
    row.append(fields);

    const actions = el("div", "tracker-actions");
    const reset = el("button", "ghost-btn small", "RESET NOW");
    reset.type = "button";
    reset.dataset.aiReset = "";
    const remove = el("button", "ghost-btn small danger", "DELETE");
    remove.type = "button";
    remove.dataset.aiDelete = "";
    actions.append(reset, remove);
    row.append(actions);

    els.aiSettingsList.append(row);
  }
}

function renderSettings({ thresholds = false } = {}) {
  if (thresholds) renderThresholds();
  renderAiSettings();
}

function render({ renderSettings: rebuildSettings = true } = {}) {
  renderStatus();
  if (view === "dashboard") {
    renderAlert();
    renderAi();
    renderStreaks();
  } else if (rebuildSettings) {
    renderSettings({ thresholds: false });
  }
  applyView();
}

/* --------------------------------------------------------------------------
   State actions
   -------------------------------------------------------------------------- */

async function load() {
  const response = await send({ type: "GET_STATE" });
  if (!response.ok) {
    showNotice(response.error || "Could not load state", true);
    return;
  }
  setState(response.state);
  render();
}

async function mutate(message, { renderSettings: rebuildSettings = true } = {}) {
  const response = await send(message);
  if (!response.ok) {
    showNotice(response.error || "Request failed", true);
    return response;
  }
  setState(response.state);
  render({ renderSettings: rebuildSettings });
  return response;
}

/* --------------------------------------------------------------------------
   Dashboard actions
   -------------------------------------------------------------------------- */

async function handleSync() {
  if (busy) return;
  busy = true;
  els.syncBtn.disabled = true;
  els.syncBtn.classList.add("is-spinning");

  const response = await send({ type: "SYNC_NOW" });

  els.syncBtn.disabled = false;
  els.syncBtn.classList.remove("is-spinning");
  busy = false;

  if (!response.ok) {
    showNotice(response.error || "Sync failed", true);
    return;
  }
  setState(response.state);
  render({ renderSettings: false });
  showNotice("Synced just now");
}

function openSettings() {
  if (!state) return;
  view = "settings";
  renderSettings({ thresholds: true });
  applyView();
  els.settingsBack.focus();
}

function closeSettings() {
  view = "dashboard";
  els.aiAddForm.hidden = true;
  render();
}

function openStreakForm(mode, streak = null) {
  streakFormMode = mode;
  streakFormId = streak?.id || null;
  els.streakForm.hidden = false;
  els.streakName.value = streak?.name || "";
  els.streakUrl.value = streak?.url || "";
  els.streakProvider.value = streak?.provider || "custom";
  els.streakUsername.value = streak?.username || "";
  els.streakDays.value = String(streak?.streakDays ?? 0);
  els.streakSave.textContent = mode === "edit" ? "SAVE CHANGES" : "SAVE APP";
  toggleUsernameField();
  els.streakName.focus();
}

function hideStreakForm() {
  els.streakForm.hidden = true;
  streakFormMode = "add";
  streakFormId = null;
}

function toggleUsernameField() {
  const custom = els.streakProvider.value === "custom";
  els.usernameField.hidden = custom;
  if (custom) els.streakUsername.value = "";
}

function fillPreset(key) {
  const preset = PRESETS[key];
  if (!preset) return;
  els.streakName.value = preset.name;
  els.streakUrl.value = preset.url;
  els.streakProvider.value = preset.provider;
  if (preset.provider === "custom") els.streakUsername.value = "";
  toggleUsernameField();
}

function handlePresetClick(event) {
  const chip = closest(event.target, "[data-preset]");
  if (!chip) return;
  fillPreset(chip.dataset.preset);
}

function handleProviderChange() {
  const provider = els.streakProvider.value;
  const preset = PRESETS[provider];
  const knownUrls = new Set(
    Object.values(PRESETS)
      .map((item) => item.url)
      .filter(Boolean)
  );
  const currentUrl = els.streakUrl.value.trim();
  if (preset && (!currentUrl || knownUrls.has(currentUrl))) {
    els.streakUrl.value = preset.url;
  }
  toggleUsernameField();
}

async function handleStreakSubmit(event) {
  event.preventDefault();
  const name = els.streakName.value.trim();
  if (!name) {
    showNotice("App name is required", true);
    return;
  }

  const provider = els.streakProvider.value;
  const url = els.streakUrl.value.trim();
  if (provider === "custom" && !url) {
    showNotice("URL is required for custom apps", true);
    return;
  }

  const payload = {
    name,
    url,
    provider,
    username: provider === "custom" ? "" : els.streakUsername.value.trim(),
    streakDays: Math.max(0, Math.round(Number(els.streakDays.value) || 0))
  };

  if (streakFormMode === "edit" && streakFormId) {
    const response = await mutate({
      type: "UPDATE_STREAK",
      id: streakFormId,
      ...payload
    });
    if (response.ok) {
      hideStreakForm();
      showNotice("App updated");
    }
    return;
  }

  const response = await mutate({ type: "ADD_STREAK", ...payload });
  if (response.ok) {
    hideStreakForm();
    showNotice("App added");
  }
}

async function handleStreakListClick(event) {
  const actionEl = closest(event.target, "[data-action]");
  if (!actionEl) return;

  const action = actionEl.dataset.action;
  const id = actionEl.dataset.id;
  const streak = (state?.streaks || []).find((item) => item.id === id);

  if (action === "open") {
    event.preventDefault();
    if (streak) openUrl(streak.url);
    return;
  }

  if (!streak) return;

  if (action === "toggle") {
    await mutate({ type: "TOGGLE_STREAK", id });
    return;
  }

  if (action === "edit") {
    openStreakForm("edit", streak);
    return;
  }

  if (action === "delete") {
    if (!window.confirm(`Delete ${streak.name}?`)) return;
    await mutate({ type: "DELETE_STREAK", id });
  }
}

/* --------------------------------------------------------------------------
   Settings actions
   -------------------------------------------------------------------------- */

function openAiForm() {
  els.aiAddForm.hidden = false;
  els.aiName.value = "";
  els.aiHost.value = "";
  els.aiBudget.value = "200000";
  els.aiWindow.value = "5";
  els.aiName.focus();
}

async function handleAiAddSubmit(event) {
  event.preventDefault();
  const label = els.aiName.value.trim();
  if (!label) {
    showNotice("AI name is required", true);
    return;
  }

  const payload = {
    label,
    hostPattern: els.aiHost.value.trim(),
    tokenBudget: Math.max(1, Math.round(Number(els.aiBudget.value) || 200000)),
    windowMinutes: Math.max(1, Math.round((Number(els.aiWindow.value) || 5) * 60))
  };

  const response = await mutate(
    { type: "ADD_AI_TRACKER", ...payload },
    { renderSettings: true }
  );
  if (response.ok) {
    els.aiAddForm.hidden = true;
    showNotice("AI tracker added");
  }
}

async function handleSettingsChange(event) {
  const target = event.target;
  const row = closest(target, ".tracker-row");
  if (!row || !state) return;
  const id = row.dataset.id;

  if (target.matches?.("[data-ai-enabled]")) {
    await mutate(
      { type: "UPDATE_AI_TRACKER", id, enabled: target.checked },
      { renderSettings: false }
    );
    return;
  }

  if (target.matches?.("[data-ai-budget]")) {
    const value = Math.max(1, Math.round(Number(target.value) || 1));
    target.value = String(value);
    await mutate(
      { type: "UPDATE_AI_TRACKER", id, tokenBudget: value },
      { renderSettings: false }
    );
    return;
  }

  if (target.matches?.("[data-ai-window]")) {
    const hours = Number(target.value);
    const minutes = Math.max(
      1,
      Math.round((Number.isFinite(hours) && hours > 0 ? hours : 5) * 60)
    );
    target.value = String(Math.round((minutes / 60) * 100) / 100);
    await mutate(
      { type: "UPDATE_AI_TRACKER", id, windowMinutes: minutes },
      { renderSettings: false }
    );
  }
}

async function handleSettingsClick(event) {
  const reset = closest(event.target, "[data-ai-reset]");
  if (reset) {
    const row = closest(reset, ".tracker-row");
    if (!row) return;
    const response = await mutate(
      { type: "RESET_AI_WINDOW", id: row.dataset.id },
      { renderSettings: true }
    );
    if (response.ok) showNotice("Window reset");
    return;
  }

  const remove = closest(event.target, "[data-ai-delete]");
  if (remove) {
    const row = closest(remove, ".tracker-row");
    if (!row) return;
    if (!window.confirm("Delete this AI tracker?")) return;
    const response = await mutate(
      { type: "DELETE_AI_TRACKER", id: row.dataset.id },
      { renderSettings: true }
    );
    if (response.ok) showNotice("AI tracker deleted");
  }
}

async function handleSettingsSave() {
  const settings = {
    wasteMinUnusedPercent: Math.round(Number(els.wasteMin.value) || 30),
    wasteWarningMinutes: Math.round(Number(els.wasteWarning.value) || 60),
    streakDangerHour: Math.round(Number(els.dangerHour.value) || 20),
    notificationsEnabled: els.notificationsEnabled.checked
  };

  const response = await mutate(
    { type: "UPDATE_SETTINGS", settings },
    { renderSettings: false }
  );
  if (response.ok) {
    closeSettings();
    showNotice("Settings saved");
  }
}

/* --------------------------------------------------------------------------
   Wiring
   -------------------------------------------------------------------------- */

function bindEvents() {
  els.syncBtn.addEventListener("click", handleSync);
  els.settingsBtn.addEventListener("click", () => {
    if (view === "settings") closeSettings();
    else openSettings();
  });
  els.settingsBack.addEventListener("click", closeSettings);
  els.alertOpen.addEventListener("click", () => {
    openUrl(nudge?.actionUrl || els.alertOpen.dataset.url);
  });

  els.addStreakBtn.addEventListener("click", () => openStreakForm("add"));
  els.presetRow.addEventListener("click", handlePresetClick);
  els.streakProvider.addEventListener("change", handleProviderChange);
  els.streakForm.addEventListener("submit", handleStreakSubmit);
  els.streakCancel.addEventListener("click", hideStreakForm);
  els.streaksList.addEventListener("click", handleStreakListClick);

  els.addAiBtn.addEventListener("click", openAiForm);
  els.aiAddForm.addEventListener("submit", handleAiAddSubmit);
  els.aiCancel.addEventListener("click", () => {
    els.aiAddForm.hidden = true;
  });
  els.aiSettingsList.addEventListener("change", handleSettingsChange);
  els.aiSettingsList.addEventListener("click", handleSettingsClick);
  els.settingsSave.addEventListener("click", handleSettingsSave);
}

function startPolling() {
  if (pollTimer) window.clearInterval(pollTimer);
  pollTimer = window.setInterval(async () => {
    if (view !== "dashboard" || document.hidden || busy) return;
    const response = await send({ type: "GET_STATE" });
    if (!response.ok) return;
    setState(response.state);
    render({ renderSettings: false });
  }, POLL_MS);
}

async function init() {
  cacheElements();
  bindEvents();
  await load();
  startPolling();
}

void init();
