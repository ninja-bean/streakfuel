/**
 * StreakFuel MV3 service worker (schema v2).
 *
 * The worker is disposable: every event reads state from chrome.storage.local,
 * does its work, persists, and returns. No user state lives in module globals.
 * All listeners are registered synchronously at top level. Scheduling uses
 * chrome.alarms only.
 */

import {
  PROVIDERS,
  createDefaultAiTracker,
  createDefaultStreak,
  getState,
  localDateString,
  saveState,
  yesterdayLocalDateString
} from "./lib/storage.js";
import { syncStreakItem } from "./lib/fetchers.js";
import {
  evaluateState,
  isNotificationState,
  rollDailyStreaks,
  rollExpiredAiWindows,
  toggleStreakManual
} from "./lib/nudgeEngine.js";

const SYNC_ALARM = "sync-streaks";
const TICK_ALARM = "tick-timers";
const NOTIFICATION_PREFIX = "streakfuel";

function nowMs() {
  return Date.now();
}

function localHour(ms) {
  return new Date(ms).getHours();
}

function slugify(value, fallback = "item") {
  const base = String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || fallback;
}

function uniqueId(desired, used, fallback) {
  let id = slugify(desired, fallback);
  if (!used.has(id)) {
    used.add(id);
    return id;
  }
  let i = 2;
  while (used.has(`${id}-${i}`)) i += 1;
  id = `${id}-${i}`;
  used.add(id);
  return id;
}

function clampNumber(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

function asString(value, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

function normalizeUrl(value, fallback = "https://example.com") {
  const raw = asString(value, "").trim();
  if (!raw) return fallback;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return fallback;
    return url.toString();
  } catch {
    try {
      return new URL(`https://${raw}`).toString();
    } catch {
      return fallback;
    }
  }
}

function currentToday() {
  return localDateString(new Date());
}

function currentYesterday() {
  return yesterdayLocalDateString(new Date());
}

async function ensureAlarms() {
  chrome.alarms.create(SYNC_ALARM, { periodInMinutes: 15 });
  chrome.alarms.create(TICK_ALARM, { periodInMinutes: 1 });
}

/** Roll AI windows and daily streak state. Returns a normalized working state. */
function rollState(state, ms = nowMs()) {
  const today = currentToday();
  const yesterday = currentYesterday();
  return {
    ...state,
    aiTrackers: rollExpiredAiWindows(state.aiTrackers, ms),
    streaks: rollDailyStreaks(state.streaks, today, yesterday)
  };
}

function evaluate(state, ms = nowMs()) {
  return evaluateState(state, ms, localHour(ms));
}

function notificationIdFor(notificationKey, actionUrl) {
  return `${NOTIFICATION_PREFIX}||${notificationKey || ""}||${encodeURIComponent(actionUrl || "")}`;
}

function parseNotificationId(id) {
  if (typeof id !== "string") return { actionUrl: null };
  const parts = id.split("||");
  if (parts.length < 3) return { actionUrl: null };
  let decoded = "";
  try {
    decoded = decodeURIComponent(parts[2] || "");
  } catch {
    decoded = "";
  }
  return { actionUrl: decoded || null };
}

async function applyBadge(state, { notify = true } = {}) {
  const ms = nowMs();
  const nudge = evaluate(state, ms);

  try {
    await chrome.action.setBadgeText({ text: nudge.badgeText || "" });
    await chrome.action.setBadgeBackgroundColor({ color: nudge.badgeColor });
    await chrome.action.setTitle({
      title: nudge.nudgeTitle ? `${nudge.nudgeTitle} — StreakFuel` : "StreakFuel"
    });
  } catch {
    // The action API can be unavailable during extension reloads.
  }

  let metaChanged = false;
  const nextMeta = { ...(state.meta || {}) };

  if (!isNotificationState(nudge.badgeState)) {
    if (nextMeta.lastNotifiedKey !== null) {
      nextMeta.lastNotifiedKey = null;
      metaChanged = true;
    }
  } else if (notify && state.settings?.notificationsEnabled) {
    const key = nudge.notificationKey;
    if (key && nextMeta.lastNotifiedKey !== key) {
      try {
        await chrome.notifications.create(notificationIdFor(key, nudge.actionUrl), {
          type: "basic",
          iconUrl: chrome.runtime.getURL("icons/icon128.png"),
          title: nudge.nudgeTitle || "StreakFuel",
          message: nudge.nudgeMessage || "StreakFuel alert",
          priority: 2
        });
        nextMeta.lastNotifiedKey = key;
        nextMeta.lastNotifiedEpochMs = ms;
        metaChanged = true;
      } catch {
        // Notifications are best-effort.
      }
    }
  }

  if (metaChanged) {
    state.meta = nextMeta;
    return saveState(state);
  }
  return state;
}

async function commit(state, { notify = true } = {}) {
  const rolled = rollState(state);
  const saved = await saveState(rolled);
  return applyBadge(saved, { notify });
}

async function syncStreaks(state) {
  const ms = nowMs();
  const today = currentToday();
  const streaks = [];
  for (const item of state.streaks) {
    try {
      const next = await syncStreakItem(item, today, ms);
      streaks.push(next);
    } catch {
      streaks.push({ ...item, lastSyncOk: false });
    }
  }
  return { ...state, streaks };
}

async function handleMessage(message) {
  if (!message || typeof message !== "object" || typeof message.type !== "string") {
    return { ok: false, error: "Invalid message" };
  }

  const ms = nowMs();
  let state = rollState(await getState(), ms);
  await saveState(state);

  switch (message.type) {
    case "GET_STATE": {
      state = await applyBadge(state, { notify: false });
      return { ok: true, state, nowMs: ms, localHour: localHour(ms) };
    }

    case "SYNC_NOW": {
      state = await syncStreaks(state);
      state = await commit(state, { notify: true });
      return { ok: true, state, nowMs: nowMs(), localHour: localHour(nowMs()) };
    }

    case "AI_USAGE_DELTA": {
      const modelId = asString(message.modelId, "");
      const delta = Math.max(0, Math.round(Number(message.tokensUsed) || 0));
      const tracker = state.aiTrackers.find((t) => t.id === modelId);

      if (!tracker) return { ok: false, error: "Unknown AI tracker" };
      if (!tracker.enabled) return { ok: false, error: "AI tracker disabled" };
      if (delta <= 0) return { ok: true, state, nowMs: ms };

      const budget = Math.max(1, Math.round(Number(tracker.tokenBudget) || 1));
      const resetAt = Number(tracker.resetAtEpochMs);
      const active = Number.isFinite(resetAt) && resetAt > ms;

      let tokensUsed = tracker.tokensUsed;
      let resetAtEpochMs = tracker.resetAtEpochMs;

      if (!active) {
        resetAtEpochMs = ms + Math.max(1, Math.round(Number(tracker.windowMinutes) || 300)) * 60000;
        tokensUsed = 0;
      }

      tracker.tokensUsed = Math.min(budget, Math.max(0, Math.round(Number(tokensUsed) || 0) + delta));
      tracker.resetAtEpochMs = resetAtEpochMs;
      tracker.lastUpdatedIso = new Date(ms).toISOString();

      state = await commit(state, { notify: true });
      return { ok: true, state, nowMs: nowMs() };
    }

    case "TOGGLE_STREAK": {
      const id = asString(message.id, "");
      const index = state.streaks.findIndex((s) => s.id === id);
      if (index === -1) return { ok: false, error: "Unknown streak" };

      const toggled = toggleStreakManual(state.streaks[index], currentToday(), currentYesterday());
      toggled.lastCheckedIso = new Date(ms).toISOString();
      state.streaks[index] = toggled;

      state = await commit(state, { notify: true });
      return { ok: true, state, nowMs: nowMs() };
    }

    case "ADD_STREAK": {
      const used = new Set(state.streaks.map((s) => s.id));
      const provider = PROVIDERS.includes(message.provider) ? message.provider : "custom";
      const name = asString(message.name, "").trim();
      if (!name) return { ok: false, error: "Streak name is required" };

      const fallback = provider === "custom" ? "custom" : provider;
      const id = uniqueId(message.id || name, used, fallback);
      const base = createDefaultStreak(id, provider);
      const streakDays = clampNumber(message.streakDays, 0, 0, 100000);
      const streak = {
        ...base,
        name,
        url: normalizeUrl(message.url, base.url),
        provider,
        username: asString(message.username, "").trim(),
        streakDays,
        doneToday: false,
        // An imported/live count is treated as alive through yesterday so the
        // first daily rollover does not erase the user's number.
        lastCompletedDate: streakDays > 0 ? currentYesterday() : null,
        manualOverrideDate: null,
        lastCheckedIso: null,
        lastSyncOk: true
      };
      state.streaks.push(streak);

      state = await commit(state, { notify: true });
      return { ok: true, state, streakId: id, nowMs: nowMs() };
    }

    case "UPDATE_STREAK": {
      const id = asString(message.id, "");
      const streak = state.streaks.find((s) => s.id === id);
      if (!streak) return { ok: false, error: "Unknown streak" };

      if (typeof message.name === "string" && message.name.trim()) streak.name = message.name.trim();
      if (typeof message.url === "string") streak.url = normalizeUrl(message.url, streak.url);
      if (PROVIDERS.includes(message.provider)) streak.provider = message.provider;
      if (typeof message.username === "string") streak.username = message.username.trim();
      if (message.streakDays !== undefined) {
        streak.streakDays = clampNumber(message.streakDays, streak.streakDays, 0, 100000);
      }
      streak.lastSyncOk = true;

      state = await commit(state, { notify: true });
      return { ok: true, state, nowMs: nowMs() };
    }

    case "DELETE_STREAK": {
      const id = asString(message.id, "");
      const before = state.streaks.length;
      state.streaks = state.streaks.filter((s) => s.id !== id);
      if (state.streaks.length === before) return { ok: false, error: "Unknown streak" };

      state = await commit(state, { notify: true });
      return { ok: true, state, nowMs: nowMs() };
    }

    case "ADD_AI_TRACKER": {
      const used = new Set(state.aiTrackers.map((t) => t.id));
      const label = asString(message.label, "").trim();
      if (!label) return { ok: false, error: "AI name is required" };

      const id = uniqueId(message.id || label, used, "ai");
      const base = createDefaultAiTracker(id);
      const tracker = {
        ...base,
        label,
        hostPattern: asString(message.hostPattern, "").trim().toLowerCase(),
        enabled: message.enabled !== false,
        windowMinutes: clampNumber(message.windowMinutes, base.windowMinutes, 1, 1440),
        tokenBudget: clampNumber(message.tokenBudget, base.tokenBudget, 1, 100000000),
        tokensUsed: 0,
        resetAtEpochMs: null,
        lastUpdatedIso: null
      };
      state.aiTrackers.push(tracker);

      state = await commit(state, { notify: true });
      return { ok: true, state, trackerId: id, nowMs: nowMs() };
    }

    case "UPDATE_AI_TRACKER": {
      const id = asString(message.id, "");
      const tracker = state.aiTrackers.find((t) => t.id === id);
      if (!tracker) return { ok: false, error: "Unknown AI tracker" };

      if (typeof message.label === "string" && message.label.trim()) tracker.label = message.label.trim();
      if (typeof message.hostPattern === "string") {
        tracker.hostPattern = message.hostPattern.trim().toLowerCase();
      }
      if (typeof message.enabled === "boolean") tracker.enabled = message.enabled;
      if (message.windowMinutes !== undefined) {
        tracker.windowMinutes = clampNumber(message.windowMinutes, tracker.windowMinutes, 1, 1440);
      }
      if (message.tokenBudget !== undefined) {
        tracker.tokenBudget = clampNumber(message.tokenBudget, tracker.tokenBudget, 1, 100000000);
        tracker.tokensUsed = Math.min(tracker.tokensUsed, tracker.tokenBudget);
      }

      state = await commit(state, { notify: true });
      return { ok: true, state, nowMs: nowMs() };
    }

    case "DELETE_AI_TRACKER": {
      const id = asString(message.id, "");
      const before = state.aiTrackers.length;
      state.aiTrackers = state.aiTrackers.filter((t) => t.id !== id);
      if (state.aiTrackers.length === before) return { ok: false, error: "Unknown AI tracker" };

      state = await commit(state, { notify: true });
      return { ok: true, state, nowMs: nowMs() };
    }

    case "RESET_AI_WINDOW": {
      const id = asString(message.id, "");
      const tracker = state.aiTrackers.find((t) => t.id === id);
      if (!tracker) return { ok: false, error: "Unknown AI tracker" };

      tracker.tokensUsed = 0;
      tracker.resetAtEpochMs = null;
      tracker.lastUpdatedIso = new Date(ms).toISOString();

      state = await commit(state, { notify: true });
      return { ok: true, state, nowMs: nowMs() };
    }

    case "UPDATE_SETTINGS": {
      const settings = message.settings && typeof message.settings === "object" ? message.settings : {};
      if (settings.wasteWarningMinutes !== undefined) {
        state.settings.wasteWarningMinutes = clampNumber(settings.wasteWarningMinutes, 60, 10, 180);
      }
      if (settings.wasteMinUnusedPercent !== undefined) {
        state.settings.wasteMinUnusedPercent = clampNumber(settings.wasteMinUnusedPercent, 30, 10, 90);
      }
      if (settings.streakDangerHour !== undefined) {
        state.settings.streakDangerHour = clampNumber(settings.streakDangerHour, 20, 17, 23);
      }
      if (typeof settings.notificationsEnabled === "boolean") {
        state.settings.notificationsEnabled = settings.notificationsEnabled;
      }

      state = await commit(state, { notify: true });
      return { ok: true, state, nowMs: nowMs() };
    }

    default:
      return { ok: false, error: "Unknown message type" };
  }
}

async function handleAlarm(alarm) {
  if (!alarm || typeof alarm.name !== "string") return;
  let state = rollState(await getState());

  if (alarm.name === SYNC_ALARM) {
    state = await syncStreaks(state);
  }

  state = await commit(state, { notify: true });
}

// ---------------------------------------------------------------------------
// Synchronous listener registration (MV3 requirement)
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  void (async () => {
    await ensureAlarms();
    const state = await getState();
    await commit(state, { notify: false });
  })();
});

chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    await ensureAlarms();
    const state = await getState();
    await commit(state, { notify: false });
  })();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  void handleAlarm(alarm);
});

chrome.notifications.onClicked.addListener((notificationId) => {
  void (async () => {
    const parsed = parseNotificationId(notificationId);
    if (parsed.actionUrl) {
      try {
        await chrome.tabs.create({ url: parsed.actionUrl });
        return;
      } catch {
        // Fall through to current state target.
      }
    }
    try {
      const state = rollState(await getState());
      const nudge = evaluate(state);
      if (nudge.actionUrl) await chrome.tabs.create({ url: nudge.actionUrl });
    } catch {
      // Nothing else to open.
    }
  })();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  void (async () => {
    try {
      const response = await handleMessage(message);
      sendResponse(response);
    } catch (error) {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  })();
  return true;
});
