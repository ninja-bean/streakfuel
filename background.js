/**
 * StreakFuel MV3 service worker.
 *
 * Rule #1: this worker is disposable. Every event reloads state from
 * chrome.storage.local, does its work, persists, and returns. No user state
 * lives in module-level variables. All listeners are registered synchronously.
 */

import {
  AI_KEYS,
  PLATFORM_KEYS,
  getState,
  migrateState,
  saveState
} from "./lib/storage.js";
import { checkDuolingo, checkGitHub, checkLeetCode } from "./lib/fetchers.js";
import {
  applyAiActivity,
  evaluateState,
  isNotificationState,
  rollExpiredTimers
} from "./lib/nudgeEngine.js";

const SYNC_ALARM = "sync-streaks";
const TICK_ALARM = "tick-timers";

const platformFetchers = {
  github: (streak, today, nowMs) => checkGitHub(streak.username, today),
  leetcode: (streak, today, nowMs) => checkLeetCode(streak.username, nowMs),
  duolingo: (streak, today, nowMs) => checkDuolingo(streak.username, nowMs)
};

function pad2(value) {
  return String(value).padStart(2, "0");
}

function localDateString(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function isSameLocalDay(isoString, today) {
  if (typeof isoString !== "string") return false;
  const parsed = new Date(isoString);
  return Number.isFinite(parsed.getTime()) && localDateString(parsed) === today;
}

/**
 * Midnight rollover. A manual check-in for today always wins; otherwise a
 * previous day's "done" flag is cleared until the next successful sync.
 */
function normalizeDailyState(state, today) {
  for (const key of PLATFORM_KEYS) {
    const streak = state.streaks[key];
    if (!streak) continue;

    if (streak.manualOverrideDate && streak.manualOverrideDate !== today) {
      // A check-in belongs to its own calendar day. Clear both sides together
      // so manual-only users (no username, no fetch timestamp) roll over too.
      streak.manualOverrideDate = null;
      streak.doneToday = false;
    }
    if (streak.manualOverrideDate === today) {
      streak.doneToday = true;
      continue;
    }
    if (streak.lastCheckedIso && !isSameLocalDay(streak.lastCheckedIso, today)) {
      streak.doneToday = false;
    }
    if (!streak.manualOverrideDate && !streak.lastCheckedIso) {
      streak.doneToday = false;
    }
  }
  return state;
}

async function ensureAlarms() {
  const desired = [
    { name: SYNC_ALARM, periodInMinutes: 15 },
    { name: TICK_ALARM, periodInMinutes: 1 }
  ];
  let existing = [];
  try {
    existing = (await chrome.alarms.getAll()) || [];
  } catch {
    existing = [];
  }
  const byName = new Map(existing.map((alarm) => [alarm.name, alarm]));

  for (const alarm of desired) {
    const current = byName.get(alarm.name);
    if (!current || current.periodInMinutes !== alarm.periodInMinutes) {
      await chrome.alarms.create(alarm.name, { periodInMinutes: alarm.periodInMinutes });
    }
  }
}

async function syncAll(state, nowMs) {
  const today = localDateString(new Date(nowMs));
  const checkedAt = new Date(nowMs).toISOString();

  const tasks = PLATFORM_KEYS.map(async (key) => {
    const streak = state.streaks[key];
    if (!streak) return;

    if (!streak.username) {
      streak.lastSyncOk = false;
      return;
    }

    let result = { ok: false };
    try {
      const fetcher = platformFetchers[key];
      result = await fetcher(streak, today, nowMs);
    } catch {
      result = { ok: false };
    }

    streak.lastCheckedIso = checkedAt;
    if (result && result.ok) {
      const days = Number(result.streakDays);
      streak.streakDays = Number.isFinite(days) ? Math.max(0, Math.round(days)) : 0;
      streak.doneToday = result.doneToday === true;
      streak.lastSyncOk = true;
    } else {
      // Preserve the last known streak; only flag the source as unavailable.
      streak.lastSyncOk = false;
    }

    if (streak.manualOverrideDate === today) {
      streak.doneToday = true;
    }
  });

  await Promise.all(tasks);
  return state;
}

async function applyBadge(nudge) {
  try {
    await chrome.action.setBadgeText({ text: nudge.badgeText || "" });
    await chrome.action.setBadgeBackgroundColor({ color: nudge.badgeColor || "#111111" });
    await chrome.action.setTitle({ title: `StreakFuel — ${nudge.nudgeMessage}` });
  } catch {
    // Badge APIs can be unavailable in edge contexts; state remains correct.
  }
}

async function maybeNotify(state, nudge, nowMs) {
  if (!isNotificationState(nudge.badgeState)) {
    state.meta.lastNotifiedKey = null;
    return;
  }
  if (!state.settings.notificationsEnabled || !nudge.notificationKey) return;
  if (nudge.notificationKey === state.meta.lastNotifiedKey) return;

  const notificationId = `streakfuel:${nudge.badgeState}:${nudge.targetPlatform || "none"}`;
  try {
    await chrome.notifications.create(notificationId, {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title: nudge.nudgeTitle,
      message: nudge.nudgeMessage,
      priority: 1
    });
    state.meta.lastNotifiedKey = nudge.notificationKey;
    state.meta.lastNotifiedEpochMs = nowMs;
  } catch {
    // Notification permission/UI failures must never block state persistence.
  }
}

/**
 * Roll windows, refresh badge, optionally notify, then persist. Single source
 * of truth for "the state changed" in the worker.
 */
async function refreshAndSave(state, nowMs = Date.now(), justResetModels = [], options = {}) {
  const notify = options.notify !== false;
  const rolled = rollExpiredTimers(state.aiTimers, nowMs);
  const flags = [
    ...new Set([
      ...(Array.isArray(justResetModels) ? justResetModels : []),
      ...rolled.justResetModels
    ])
  ];

  state.aiTimers = rolled.aiTimers;
  normalizeDailyState(state, localDateString(new Date(nowMs)));

  const nudge = evaluateState(state, nowMs, new Date(nowMs).getHours(), flags);
  await applyBadge(nudge);
  if (notify) await maybeNotify(state, nudge, nowMs);
  else if (!isNotificationState(nudge.badgeState)) state.meta.lastNotifiedKey = null;

  const saved = await saveState(state);
  return { state: saved, nudge, justResetModels: flags };
}

async function bootstrap({ sync = false } = {}) {
  try {
    await ensureAlarms();
    let state = await getState();
    normalizeDailyState(state, localDateString());
    if (sync) await syncAll(state, Date.now());
    await refreshAndSave(state, Date.now(), [], { notify: false });
  } catch (error) {
    console.error("StreakFuel bootstrap failed", error);
  }
}

async function runSync(nowMs = Date.now()) {
  let state = await getState();
  normalizeDailyState(state, localDateString(new Date(nowMs)));
  await syncAll(state, nowMs);
  return refreshAndSave(state, nowMs, [], { notify: true });
}

async function handleAlarm(alarm) {
  if (alarm.name === SYNC_ALARM) {
    await runSync(Date.now());
  } else if (alarm.name === TICK_ALARM) {
    const state = await getState();
    await refreshAndSave(state, Date.now(), [], { notify: true });
  }
}

async function handleMessage(message) {
  if (!message || typeof message !== "object") {
    return { ok: false, error: "Invalid message" };
  }

  const nowMs = Date.now();

  switch (message.type) {
    case "GET_STATE": {
      const state = await getState();
      normalizeDailyState(state, localDateString(new Date(nowMs)));
      const rolled = rollExpiredTimers(state.aiTimers, nowMs);
      const viewState = { ...state, aiTimers: rolled.aiTimers };
      const nudge = evaluateState(
        viewState,
        nowMs,
        new Date(nowMs).getHours(),
        rolled.justResetModels
      );
      await applyBadge(nudge);
      return {
        ok: true,
        state: viewState,
        nudge,
        nowMs,
        justResetModels: rolled.justResetModels
      };
    }

    case "SYNC_NOW": {
      const result = await runSync(nowMs);
      return { ok: true, ...result, nowMs };
    }

    case "AI_ACTIVITY": {
      if (!AI_KEYS.includes(message.model)) {
        return { ok: false, error: "Unknown AI model" };
      }
      const state = await getState();
      normalizeDailyState(state, localDateString(new Date(nowMs)));
      const rolled = rollExpiredTimers(state.aiTimers, nowMs);
      state.aiTimers = rolled.aiTimers;

      const timer = state.aiTimers[message.model];
      if (timer) state.aiTimers[message.model] = applyAiActivity(timer, nowMs);

      // If activity happened in the same instant as a reset, it is not "fresh".
      const flags = rolled.justResetModels.filter((model) => model !== message.model);
      const result = await refreshAndSave(state, nowMs, flags, { notify: true });
      return { ok: true, ...result, nowMs };
    }

    case "UPDATE_STATE": {
      if (!message.state || typeof message.state !== "object") {
        return { ok: false, error: "state is required" };
      }
      const state = migrateState(message.state);
      const result = await refreshAndSave(state, nowMs, [], { notify: true });
      return { ok: true, ...result, nowMs };
    }

    case "RESET_TIMER": {
      if (!AI_KEYS.includes(message.model)) {
        return { ok: false, error: "Unknown AI model" };
      }
      const state = await getState();
      normalizeDailyState(state, localDateString(new Date(nowMs)));
      const rolled = rollExpiredTimers(state.aiTimers, nowMs);
      state.aiTimers = rolled.aiTimers;
      const timer = state.aiTimers[message.model];
      if (!timer) return { ok: false, error: "Unknown AI model" };

      state.aiTimers[message.model] = {
        ...timer,
        remainingPercent: 100,
        resetAtEpochMs: null
      };
      const result = await refreshAndSave(state, nowMs, [message.model], { notify: true });
      return { ok: true, ...result, nowMs };
    }

    case "START_TIMER": {
      if (!AI_KEYS.includes(message.model)) {
        return { ok: false, error: "Unknown AI model" };
      }
      const state = await getState();
      normalizeDailyState(state, localDateString(new Date(nowMs)));
      const rolled = rollExpiredTimers(state.aiTimers, nowMs);
      state.aiTimers = rolled.aiTimers;
      const timer = state.aiTimers[message.model];
      if (!timer) return { ok: false, error: "Unknown AI model" };

      const windowMinutes = Math.max(1, Math.round(Number(timer.windowMinutes) || 300));
      state.aiTimers[message.model] = {
        ...timer,
        remainingPercent: 100,
        resetAtEpochMs: nowMs + windowMinutes * 60000
      };
      const result = await refreshAndSave(state, nowMs, [], { notify: true });
      return { ok: true, ...result, nowMs };
    }

    default:
      return { ok: false, error: `Unknown message type: ${String(message.type)}` };
  }
}

// ---------------------------------------------------------------------------
// Synchronous listener registration — required for reliable MV3 wakeups.
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  void bootstrap({ sync: false });
});

chrome.runtime.onStartup.addListener(() => {
  void bootstrap({ sync: true });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  void handleAlarm(alarm).catch((error) => {
    console.error("StreakFuel alarm failed", error);
  });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  handleMessage(message)
    .then((response) => sendResponse(response))
    .catch((error) => {
      sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) });
    });
  return true;
});

chrome.notifications.onClicked.addListener((notificationId) => {
  void (async () => {
    const parts = String(notificationId).split(":");
    if (parts[0] !== "streakfuel") return;
    const platform = parts[2];
    const state = await getState();
    const streak = state.streaks[platform];
    if (streak?.url) await chrome.tabs.create({ url: streak.url });
    try {
      await chrome.notifications.clear(notificationId);
    } catch {
      // Ignore already-dismissed notifications.
    }
  })().catch((error) => {
    console.error("StreakFuel notification click failed", error);
  });
});
