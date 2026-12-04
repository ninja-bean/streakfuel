import test from "node:test";
import assert from "node:assert/strict";

import {
  applyAiActivity,
  evaluateState,
  rollExpiredTimers
} from "../lib/nudgeEngine.js";

const NOW = Date.UTC(2026, 11, 4, 18, 0, 0); // fixed clock, local hour passed explicitly
const MINUTE = 60000;

function makeTimer(label, overrides = {}) {
  return {
    label,
    windowMinutes: 300,
    remainingPercent: 100,
    stepPercent: 5,
    resetAtEpochMs: null,
    autoStartEnabled: true,
    ...overrides
  };
}

function makeState() {
  return {
    streaks: {
      github: {
        label: "GitHub",
        url: "https://github.com",
        username: "",
        streakDays: 14,
        doneToday: false,
        manualOverrideDate: null,
        pairedAI: "claude",
        lastCheckedIso: "2026-12-04T08:00:00.000Z",
        lastSyncOk: true
      },
      leetcode: {
        label: "LeetCode",
        url: "https://leetcode.com/problemset/",
        username: "",
        streakDays: 6,
        doneToday: true,
        manualOverrideDate: null,
        pairedAI: "gemini",
        lastCheckedIso: "2026-12-04T08:00:00.000Z",
        lastSyncOk: true
      },
      duolingo: {
        label: "Duolingo",
        url: "https://www.duolingo.com/learn",
        username: "",
        streakDays: 29,
        doneToday: true,
        manualOverrideDate: null,
        pairedAI: "chatgpt",
        lastCheckedIso: "2026-12-04T08:00:00.000Z",
        lastSyncOk: true
      }
    },
    aiTimers: {
      claude: makeTimer("Claude", { windowMinutes: 300, remainingPercent: 100 }),
      gemini: makeTimer("Gemini", { windowMinutes: 300, remainingPercent: 100 }),
      chatgpt: makeTimer("ChatGPT", { windowMinutes: 180, remainingPercent: 100 })
    },
    settings: {
      dangerHour: 20,
      burnWarningMinutes: 45,
      notificationsEnabled: true
    },
    meta: {
      lastNotifiedKey: null,
      lastNotifiedEpochMs: null
    }
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

test("priority 1: burn_soon wins with the exact amber badge and message", () => {
  const state = makeState();
  state.aiTimers.claude.resetAtEpochMs = NOW + 30 * MINUTE;
  state.aiTimers.claude.remainingPercent = 40;
  state.aiTimers.gemini.resetAtEpochMs = NOW + 400 * MINUTE;
  state.aiTimers.gemini.remainingPercent = 50;

  const result = evaluateState(state, NOW, 10);

  assert.equal(result.badgeState, "burn_soon");
  assert.equal(result.badgeText, "!");
  assert.equal(result.badgeColor, "#D97706");
  assert.equal(result.targetPlatform, "github");
  assert.equal(
    result.nudgeMessage,
    "40% Claude left (30m to reset) — knock out GitHub now!"
  );
  assert.equal(result.notificationKey, `burn_soon:github:claude:${NOW + 30 * MINUTE}`);
});

test("priority 2: fuel_ready uses a full paired window", () => {
  const state = makeState();
  state.aiTimers.claude.resetAtEpochMs = null;
  state.aiTimers.claude.remainingPercent = 100;
  state.aiTimers.gemini.resetAtEpochMs = NOW + 300 * MINUTE;
  state.aiTimers.gemini.remainingPercent = 50;
  state.aiTimers.chatgpt.resetAtEpochMs = NOW + 180 * MINUTE;
  state.aiTimers.chatgpt.remainingPercent = 50;

  const result = evaluateState(state, NOW, 10);

  assert.equal(result.badgeState, "fuel_ready");
  assert.equal(result.badgeText, "GO");
  assert.equal(result.badgeColor, "#2563EB");
  assert.equal(result.targetPlatform, "github");
  assert.equal(
    result.nudgeMessage,
    "Fresh Claude quota ready — use it to protect your GitHub streak."
  );
  assert.ok(result.notificationKey.startsWith("fuel_ready:github:claude:"));
});

test("priority 3: danger fires after the configured hour", () => {
  const state = makeState();
  state.aiTimers.claude.resetAtEpochMs = NOW + 300 * MINUTE;
  state.aiTimers.claude.remainingPercent = 50;
  state.aiTimers.gemini.resetAtEpochMs = NOW + 300 * MINUTE;
  state.aiTimers.gemini.remainingPercent = 50;
  state.aiTimers.chatgpt.resetAtEpochMs = NOW + 180 * MINUTE;
  state.aiTimers.chatgpt.remainingPercent = 50;

  const result = evaluateState(state, NOW, 20);

  assert.equal(result.badgeState, "danger");
  assert.equal(result.badgeText, "1");
  assert.equal(result.badgeColor, "#DC2626");
  assert.equal(result.targetPlatform, "github");
  assert.equal(
    result.nudgeMessage,
    "1 streak(s) still open tonight — finish GitHub before midnight."
  );
  assert.ok(result.notificationKey.startsWith("danger:"));
});

test("priority 4: safe when every streak is done", () => {
  const state = makeState();
  state.streaks.github.doneToday = true;
  state.streaks.leetcode.doneToday = true;
  state.streaks.duolingo.doneToday = true;

  const result = evaluateState(state, NOW, 23);

  assert.equal(result.badgeState, "safe");
  assert.equal(result.badgeText, "OK");
  assert.equal(result.badgeColor, "#15803D");
  assert.equal(result.targetPlatform, null);
  assert.equal(result.notificationKey, null);
  assert.equal(
    result.nudgeMessage,
    "All daily streaks secured. Enjoy your remaining AI quota."
  );
});

test("priority 5: idle during a calm daytime with unfinished streaks", () => {
  const state = makeState();
  state.aiTimers.claude.resetAtEpochMs = NOW + 300 * MINUTE;
  state.aiTimers.claude.remainingPercent = 50;
  state.aiTimers.gemini.resetAtEpochMs = NOW + 300 * MINUTE;
  state.aiTimers.gemini.remainingPercent = 50;
  state.aiTimers.chatgpt.resetAtEpochMs = NOW + 180 * MINUTE;
  state.aiTimers.chatgpt.remainingPercent = 50;

  const result = evaluateState(state, NOW, 10);

  assert.equal(result.badgeState, "idle");
  assert.equal(result.badgeText, "");
  assert.equal(result.badgeColor, "#111111");
  assert.equal(result.targetPlatform, null);
  assert.equal(result.notificationKey, null);
  assert.equal(
    result.nudgeMessage,
    "1 streak(s) remaining today. Start an AI session or sync anytime."
  );
});

test("conflict resolution: burn_soon beats fuel_ready and danger", () => {
  const state = makeState();
  state.streaks.leetcode.doneToday = false; // second unfinished streak
  state.aiTimers.claude.resetAtEpochMs = NOW + 20 * MINUTE;
  state.aiTimers.claude.remainingPercent = 40;
  state.aiTimers.gemini.resetAtEpochMs = null;
  state.aiTimers.gemini.remainingPercent = 100;
  state.aiTimers.chatgpt.resetAtEpochMs = NOW + 400 * MINUTE;
  state.aiTimers.chatgpt.remainingPercent = 50;

  const result = evaluateState(state, NOW, 21);

  assert.equal(result.badgeState, "burn_soon");
  assert.equal(result.targetPlatform, "github");
});

test("conflict resolution: fuel_ready beats danger", () => {
  const state = makeState();
  state.streaks.leetcode.doneToday = false;
  state.aiTimers.claude.resetAtEpochMs = null;
  state.aiTimers.claude.remainingPercent = 100;
  state.aiTimers.gemini.resetAtEpochMs = NOW + 300 * MINUTE;
  state.aiTimers.gemini.remainingPercent = 60;

  const result = evaluateState(state, NOW, 21);

  assert.equal(result.badgeState, "fuel_ready");
});

test("fuel_ready prefers the model that just reset", () => {
  const state = makeState();
  state.streaks.leetcode.doneToday = false;
  state.aiTimers.claude.resetAtEpochMs = null;
  state.aiTimers.claude.remainingPercent = 100;
  state.aiTimers.gemini.resetAtEpochMs = null;
  state.aiTimers.gemini.remainingPercent = 100;

  const result = evaluateState(state, NOW, 10, ["gemini"]);

  assert.equal(result.badgeState, "fuel_ready");
  assert.equal(result.targetPlatform, "leetcode");
  assert.match(result.nudgeMessage, /Fresh Gemini quota ready/);
});

test("rollExpiredTimers resets only expired windows and flags them", () => {
  const state = makeState();
  state.aiTimers.claude.resetAtEpochMs = NOW - 1;
  state.aiTimers.claude.remainingPercent = 12;
  state.aiTimers.gemini.resetAtEpochMs = NOW + MINUTE;
  state.aiTimers.gemini.remainingPercent = 50;
  state.aiTimers.chatgpt.resetAtEpochMs = null;
  state.aiTimers.chatgpt.remainingPercent = 25;

  const result = rollExpiredTimers(state.aiTimers, NOW);

  assert.equal(result.aiTimers.claude.remainingPercent, 100);
  assert.equal(result.aiTimers.claude.resetAtEpochMs, null);
  assert.deepEqual(result.justResetModels, ["claude"]);

  assert.equal(result.aiTimers.gemini.remainingPercent, 50);
  assert.equal(result.aiTimers.gemini.resetAtEpochMs, NOW + MINUTE);
  assert.equal(result.aiTimers.chatgpt.remainingPercent, 25);

  // Input is treated as immutable.
  assert.equal(state.aiTimers.claude.remainingPercent, 12);
});

test("applyAiActivity starts an idle timer and decrements it", () => {
  const timer = makeTimer("Claude", {
    windowMinutes: 300,
    remainingPercent: 100,
    resetAtEpochMs: null,
    autoStartEnabled: true
  });

  const result = applyAiActivity(timer, NOW);

  assert.equal(result.resetAtEpochMs, NOW + 300 * MINUTE);
  assert.equal(result.remainingPercent, 95);
  assert.equal(timer.remainingPercent, 100, "input timer must not be mutated");
});

test("applyAiActivity decrements an active timer, flooring at zero", () => {
  const timer = makeTimer("Claude", {
    resetAtEpochMs: NOW + 120 * MINUTE,
    remainingPercent: 3,
    stepPercent: 5
  });

  const result = applyAiActivity(timer, NOW);

  assert.equal(result.remainingPercent, 0);
  assert.equal(result.resetAtEpochMs, NOW + 120 * MINUTE);
});

test("applyAiActivity respects a disabled auto-start", () => {
  const timer = makeTimer("Claude", {
    remainingPercent: 40,
    resetAtEpochMs: null,
    autoStartEnabled: false
  });

  const result = applyAiActivity(timer, NOW);

  assert.equal(result.remainingPercent, 40);
  assert.equal(result.resetAtEpochMs, null);
});

test("applyAiActivity restarts an expired window when auto-start is enabled", () => {
  const timer = makeTimer("Claude", {
    windowMinutes: 180,
    remainingPercent: 0,
    resetAtEpochMs: NOW - MINUTE,
    autoStartEnabled: true
  });

  const result = applyAiActivity(timer, NOW);

  assert.equal(result.resetAtEpochMs, NOW + 180 * MINUTE);
  assert.equal(result.remainingPercent, 0);
});

test("notification keys are stable within one burn episode", () => {
  const state = makeState();
  state.aiTimers.claude.resetAtEpochMs = NOW + 40 * MINUTE;
  state.aiTimers.claude.remainingPercent = 60;
  state.settings.burnWarningMinutes = 45;

  const first = evaluateState(state, NOW, 10);
  const later = evaluateState(state, NOW + 5 * MINUTE, 10);

  assert.equal(first.badgeState, "burn_soon");
  assert.equal(later.badgeState, "burn_soon");
  assert.equal(first.notificationKey, later.notificationKey);
});

test("notification keys differ for a new window", () => {
  const state = makeState();
  state.aiTimers.claude.resetAtEpochMs = NOW + 40 * MINUTE;
  state.aiTimers.claude.remainingPercent = 60;

  const first = evaluateState(state, NOW, 10).notificationKey;

  state.aiTimers.claude.resetAtEpochMs = NOW + 41 * MINUTE;
  const next = evaluateState(state, NOW, 10).notificationKey;

  assert.notEqual(first, next);
});

test("notification deduplication blocks an identical key", () => {
  const state = makeState();
  state.aiTimers.claude.resetAtEpochMs = NOW + 40 * MINUTE;
  state.aiTimers.claude.remainingPercent = 60;

  const seen = new Set();
  const first = evaluateState(state, NOW, 10);
  const shouldNotifyFirst = Boolean(first.notificationKey) && !seen.has(first.notificationKey);
  if (first.notificationKey) seen.add(first.notificationKey);

  const second = evaluateState(state, NOW + MINUTE, 10);
  const shouldNotifySecond = Boolean(second.notificationKey) && !seen.has(second.notificationKey);

  assert.equal(shouldNotifyFirst, true);
  assert.equal(shouldNotifySecond, false);
});

test("safe and idle states never produce a notification key", () => {
  const safe = makeState();
  for (const streak of Object.values(safe.streaks)) streak.doneToday = true;

  const idle = makeState();
  for (const timer of Object.values(idle.aiTimers)) {
    timer.remainingPercent = 50;
    timer.resetAtEpochMs = NOW + 300 * MINUTE;
  }

  assert.equal(evaluateState(safe, NOW, 12).notificationKey, null);
  assert.equal(evaluateState(idle, NOW, 12).notificationKey, null);
});

test("minimal state does not throw", () => {
  const result = evaluateState({}, NOW, 12);

  assert.equal(result.badgeState, "safe");
  assert.equal(result.badgeText, "OK");
  assert.equal(result.badgeColor, "#15803D");
});
