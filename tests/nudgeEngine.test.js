import test from "node:test";
import assert from "node:assert/strict";

import {
  computeTokenStats,
  evaluateState,
  formatCompactTokens,
  isNotificationState,
  rollDailyStreaks,
  rollExpiredAiWindows,
  toggleStreakManual
} from "../lib/nudgeEngine.js";
import { migrateState, SCHEMA_VERSION } from "../lib/storage.js";

const NOW = Date.UTC(2026, 11, 4, 18, 0, 0); // fixed clock; local hour is passed explicitly
const MINUTE = 60000;

function makeTracker(id, overrides = {}) {
  return {
    id,
    label: id.charAt(0).toUpperCase() + id.slice(1),
    hostPattern: `${id}.example`,
    enabled: true,
    windowMinutes: 300,
    tokenBudget: 200000,
    tokensUsed: 48000,
    resetAtEpochMs: NOW + 300 * MINUTE,
    lastUpdatedIso: new Date(NOW).toISOString(),
    ...overrides
  };
}

function makeStreak(id, overrides = {}) {
  return {
    id,
    name: id,
    url: `https://${id}.example`,
    provider: "custom",
    username: "",
    streakDays: 1,
    doneToday: false,
    lastCompletedDate: null,
    manualOverrideDate: null,
    lastCheckedIso: null,
    lastSyncOk: true,
    ...overrides
  };
}

function makeState({ trackers, streaks, settings } = {}) {
  return {
    schemaVersion: 2,
    aiTrackers: trackers || [makeTracker("claude")],
    streaks: streaks || [makeStreak("github", { provider: "github", name: "GitHub" })],
    settings: {
      wasteWarningMinutes: 60,
      wasteMinUnusedPercent: 30,
      streakDangerHour: 20,
      notificationsEnabled: true,
      ...settings
    },
    meta: { lastNotifiedKey: null, lastNotifiedEpochMs: null }
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/* --------------------------------------------------------------------------
   token_waste
   -------------------------------------------------------------------------- */

test("token_waste fires only inside the warning window with enough unused quota", () => {
  const tracker = makeTracker("claude", {
    label: "Claude",
    hostPattern: "claude.ai",
    tokenBudget: 200000,
    tokensUsed: 48000, // 76% left
    resetAtEpochMs: NOW + 30 * MINUTE
  });
  const state = makeState({ trackers: [tracker] });

  const result = evaluateState(state, NOW, 10);

  assert.equal(result.badgeState, "token_waste");
  assert.equal(result.badgeText, "!");
  assert.equal(result.badgeColor, "#D97706");
  assert.equal(result.nudgeTitle, "TOKENS GETTING WASTED");
  assert.equal(
    result.nudgeMessage,
    "152k Claude tokens (76%) expire in 30m — use them before reset."
  );
  assert.equal(result.actionUrl, "https://claude.ai");
  assert.equal(result.notificationKey, `waste:claude:${NOW + 30 * MINUTE}`);
});

test("token_waste never fires for an idle window, even at 100% untouched", () => {
  const idleFull = makeTracker("claude", {
    tokensUsed: 0,
    resetAtEpochMs: null
  });
  const idlePartial = makeTracker("chatgpt", {
    tokensUsed: 120000,
    resetAtEpochMs: null
  });
  const streak = makeStreak("github", { doneToday: false });

  const state = makeState({ trackers: [idleFull, idlePartial], streaks: [streak] });
  const result = evaluateState(state, NOW, 10);

  assert.equal(result.badgeState, "normal");
  assert.equal(result.notificationKey, null);
});

test("token_waste respects the unused-percentage threshold", () => {
  const tracker = makeTracker("claude", {
    tokenBudget: 200000,
    tokensUsed: 160000, // only 20% left
    resetAtEpochMs: NOW + 20 * MINUTE
  });
  const state = makeState({
    trackers: [tracker],
    settings: { wasteMinUnusedPercent: 30 }
  });

  assert.equal(evaluateState(state, NOW, 10).badgeState, "normal");
});

test("token_waste respects the minutes-before-reset threshold", () => {
  const tracker = makeTracker("claude", {
    tokensUsed: 48000,
    resetAtEpochMs: NOW + 90 * MINUTE
  });
  const state = makeState({
    trackers: [tracker],
    settings: { wasteWarningMinutes: 60 }
  });

  assert.equal(evaluateState(state, NOW, 10).badgeState, "normal");
});

test("disabled trackers are ignored for token_waste", () => {
  const tracker = makeTracker("claude", {
    enabled: false,
    tokensUsed: 48000,
    resetAtEpochMs: NOW + 10 * MINUTE
  });
  const state = makeState({ trackers: [tracker] });

  assert.equal(evaluateState(state, NOW, 10).badgeState, "normal");
});

/* --------------------------------------------------------------------------
   streak_danger / all_clear / normal
   -------------------------------------------------------------------------- */

test("streak_danger fires after the configured hour with unfinished streaks", () => {
  const state = makeState({
    trackers: [
      makeTracker("claude", {
        tokensUsed: 160000, // 20% left, no waste alert
        resetAtEpochMs: NOW + 300 * MINUTE
      })
    ],
    streaks: [
      makeStreak("github", {
        name: "GitHub",
        provider: "github",
        username: "ninja-bean",
        streakDays: 3,
        doneToday: false,
        url: "https://github.com/ninja-bean"
      }),
      makeStreak("leetcode", {
        name: "LeetCode",
        provider: "leetcode",
        username: "ninja-bean",
        streakDays: 6,
        doneToday: true
      })
    ]
  });

  const result = evaluateState(state, NOW, 20);

  assert.equal(result.badgeState, "streak_danger");
  assert.equal(result.badgeText, "1");
  assert.equal(result.badgeColor, "#DC2626");
  assert.equal(result.nudgeTitle, "STREAKS AT RISK");
  assert.equal(
    result.nudgeMessage,
    "1 streak(s) still open tonight — don't break GitHub (3d)."
  );
  assert.equal(result.actionUrl, "https://github.com/ninja-bean");
  assert.ok(result.notificationKey.startsWith("streak:"));
});

test("token_waste takes priority over streak_danger", () => {
  const state = makeState({
    trackers: [
      makeTracker("claude", {
        tokensUsed: 48000,
        resetAtEpochMs: NOW + 15 * MINUTE
      })
    ],
    streaks: [
      makeStreak("github", { name: "GitHub", doneToday: false }),
      makeStreak("leetcode", { name: "LeetCode", doneToday: false })
    ]
  });

  const result = evaluateState(state, NOW, 21);

  assert.equal(result.badgeState, "token_waste");
});

test("all_clear requires every tracked streak to be done", () => {
  const state = makeState({
    trackers: [
      makeTracker("claude", {
        tokensUsed: 160000,
        resetAtEpochMs: NOW + 300 * MINUTE
      })
    ],
    streaks: [
      makeStreak("github", { name: "GitHub", doneToday: true }),
      makeStreak("leetcode", { name: "LeetCode", doneToday: true })
    ]
  });

  const result = evaluateState(state, NOW, 23);

  assert.equal(result.badgeState, "all_clear");
  assert.equal(result.badgeText, "OK");
  assert.equal(result.badgeColor, "#15803D");
  assert.equal(result.nudgeTitle, "ALL STREAKS MAINTAINED");
  assert.equal(
    result.nudgeMessage,
    "Every daily streak is secured. No AI tokens at waste risk."
  );
  assert.equal(result.notificationKey, null);
});

test("normal is a calm daytime state with no alerts or notification key", () => {
  const state = makeState({
    trackers: [
      makeTracker("claude", {
        tokensUsed: 160000,
        resetAtEpochMs: NOW + 300 * MINUTE
      })
    ],
    streaks: [makeStreak("github", { name: "GitHub", doneToday: false })]
  });

  const result = evaluateState(state, NOW, 10);

  assert.equal(result.badgeState, "normal");
  assert.equal(result.badgeText, "");
  assert.equal(result.badgeColor, "#111111");
  assert.equal(result.nudgeTitle, null);
  assert.equal(result.notificationKey, null);
});

test("an empty streak list is normal, not all_clear", () => {
  const result = evaluateState(makeState({ streaks: [] }), NOW, 23);

  assert.equal(result.badgeState, "normal");
  assert.equal(result.badgeText, "");
});

/* --------------------------------------------------------------------------
   Token math
   -------------------------------------------------------------------------- */

test("computeTokenStats reports left, percent, reset minutes and activity", () => {
  const tracker = makeTracker("claude", {
    tokenBudget: 200000,
    tokensUsed: 48000,
    resetAtEpochMs: NOW + 30 * MINUTE
  });

  const active = computeTokenStats(tracker, NOW);
  assert.equal(active.tokensLeft, 152000);
  assert.equal(active.remainingPercent, 76);
  assert.equal(active.minutesToReset, 30);
  assert.equal(active.isActiveWindow, true);

  const idle = computeTokenStats({ ...tracker, resetAtEpochMs: null }, NOW);
  assert.equal(idle.isActiveWindow, false);
  assert.equal(idle.minutesToReset, 0);
});

test("computeTokenStats floors a malformed overuse at zero", () => {
  const stats = computeTokenStats(
    makeTracker("claude", { tokenBudget: 1000, tokensUsed: 5000, resetAtEpochMs: NOW + MINUTE }),
    NOW
  );

  assert.equal(stats.tokensLeft, 0);
  assert.equal(stats.remainingPercent, 0);
});

test("formatCompactTokens keeps the readout compact", () => {
  assert.equal(formatCompactTokens(152000), "152k");
  assert.equal(formatCompactTokens(200000), "200k");
  assert.equal(formatCompactTokens(1500), "1.5k");
  assert.equal(formatCompactTokens(999), "999");
  assert.equal(formatCompactTokens(0), "0");
});

/* --------------------------------------------------------------------------
   Rolling windows and daily streaks
   -------------------------------------------------------------------------- */

test("rollExpiredAiWindows resets only expired trackers and is immutable", () => {
  const trackers = [
    makeTracker("claude", { tokensUsed: 120000, resetAtEpochMs: NOW - 1 }),
    makeTracker("chatgpt", { tokensUsed: 80000, resetAtEpochMs: NOW + MINUTE }),
    makeTracker("gemini", { tokensUsed: 40000, resetAtEpochMs: null })
  ];
  const snapshot = clone(trackers);

  const rolled = rollExpiredAiWindows(trackers, NOW);

  assert.equal(rolled[0].tokensUsed, 0);
  assert.equal(rolled[0].resetAtEpochMs, null);
  assert.equal(rolled[1].tokensUsed, 80000);
  assert.equal(rolled[1].resetAtEpochMs, NOW + MINUTE);
  assert.equal(rolled[2].tokensUsed, 40000);
  assert.equal(rolled[2].resetAtEpochMs, null);
  assert.deepEqual(trackers, snapshot, "input trackers must not be mutated");
});

test("rollDailyStreaks keeps yesterday alive and resets missed multi-day gaps", () => {
  const streaks = [
    makeStreak("yesterday", {
      doneToday: true, // stale
      streakDays: 4,
      lastCompletedDate: "2026-12-03"
    }),
    makeStreak("today", {
      doneToday: true,
      streakDays: 9,
      lastCompletedDate: "2026-12-04"
    }),
    makeStreak("gap", {
      doneToday: true,
      streakDays: 12,
      lastCompletedDate: "2026-12-02"
    }),
    makeStreak("never", {
      doneToday: false,
      streakDays: 7,
      lastCompletedDate: null
    }),
    makeStreak("manual", {
      doneToday: true,
      streakDays: 2,
      lastCompletedDate: "2026-12-04",
      manualOverrideDate: "2026-12-04"
    })
  ];
  const snapshot = clone(streaks);

  const rolled = rollDailyStreaks(streaks, "2026-12-04", "2026-12-03");
  const byId = Object.fromEntries(rolled.map((item) => [item.id, item]));

  assert.equal(byId.yesterday.doneToday, false);
  assert.equal(byId.yesterday.streakDays, 4, "yesterday's streak stays alive");
  assert.equal(byId.today.doneToday, true);
  assert.equal(byId.gap.doneToday, false);
  assert.equal(byId.gap.streakDays, 0, "missed multi-day gap resets the count");
  assert.equal(byId.never.doneToday, false);
  assert.equal(byId.never.streakDays, 0);
  assert.equal(byId.manual.doneToday, true);
  assert.deepEqual(streaks, snapshot, "input streaks must not be mutated");
});

test("rollDailyStreaks clears a stale manual override without killing yesterday", () => {
  const streak = makeStreak("custom", {
    doneToday: true,
    streakDays: 5,
    lastCompletedDate: "2026-12-03",
    manualOverrideDate: "2026-12-03"
  });

  const [rolled] = rollDailyStreaks([streak], "2026-12-04", "2026-12-03");

  assert.equal(rolled.doneToday, false);
  assert.equal(rolled.manualOverrideDate, null);
  assert.equal(rolled.lastCompletedDate, "2026-12-03");
  assert.equal(rolled.streakDays, 5);
});

/* --------------------------------------------------------------------------
   Manual toggles
   -------------------------------------------------------------------------- */

test("toggleStreakManual increments on check and sets today's override", () => {
  const streak = makeStreak("custom", {
    doneToday: false,
    streakDays: 4,
    lastCompletedDate: "2026-12-03"
  });

  const toggled = toggleStreakManual(streak, "2026-12-04", "2026-12-03");

  assert.equal(toggled.doneToday, true);
  assert.equal(toggled.manualOverrideDate, "2026-12-04");
  assert.equal(toggled.lastCompletedDate, "2026-12-04");
  assert.equal(toggled.streakDays, 5);
  assert.equal(streak.doneToday, false, "input streak must not be mutated");
});

test("toggleStreakManual decrements on uncheck and restores yesterday", () => {
  const streak = makeStreak("custom", {
    doneToday: true,
    streakDays: 14,
    lastCompletedDate: "2026-12-04",
    manualOverrideDate: "2026-12-04"
  });

  const toggled = toggleStreakManual(streak, "2026-12-04", "2026-12-03");

  assert.equal(toggled.doneToday, false);
  assert.equal(toggled.manualOverrideDate, null);
  assert.equal(toggled.streakDays, 13);
  assert.equal(toggled.lastCompletedDate, "2026-12-03");
});

test("toggleStreakManual drops a one-day streak to zero cleanly", () => {
  const streak = makeStreak("custom", {
    doneToday: true,
    streakDays: 1,
    lastCompletedDate: "2026-12-04",
    manualOverrideDate: "2026-12-04"
  });

  const toggled = toggleStreakManual(streak, "2026-12-04", "2026-12-03");

  assert.equal(toggled.doneToday, false);
  assert.equal(toggled.streakDays, 0);
  assert.equal(toggled.lastCompletedDate, null);
});

/* --------------------------------------------------------------------------
   Notification keys
   -------------------------------------------------------------------------- */

test("waste keys are stable for one window and change for a new window", () => {
  const tracker = makeTracker("claude", {
    tokensUsed: 48000,
    resetAtEpochMs: NOW + 30 * MINUTE
  });
  const state = makeState({ trackers: [tracker] });

  const first = evaluateState(state, NOW, 10).notificationKey;
  const later = evaluateState(state, NOW + 5 * MINUTE, 10).notificationKey;
  assert.equal(first, later);

  tracker.resetAtEpochMs = NOW + 31 * MINUTE;
  const nextWindow = evaluateState(state, NOW, 10).notificationKey;
  assert.notEqual(first, nextWindow);
});

test("streak danger keys are stable for the same day and count", () => {
  const state = makeState({
    streaks: [makeStreak("github", { name: "GitHub", doneToday: false })]
  });

  const first = evaluateState(state, NOW, 20).notificationKey;
  const later = evaluateState(state, NOW + 10 * MINUTE, 21).notificationKey;
  assert.equal(first, later);

  state.streaks.push(makeStreak("leetcode", { name: "LeetCode", doneToday: false }));
  const more = evaluateState(state, NOW, 20).notificationKey;
  assert.notEqual(first, more);
});

test("only urgent states are notification states", () => {
  assert.equal(isNotificationState("token_waste"), true);
  assert.equal(isNotificationState("streak_danger"), true);
  assert.equal(isNotificationState("all_clear"), false);
  assert.equal(isNotificationState("normal"), false);
});

/* --------------------------------------------------------------------------
   Schema migration
   -------------------------------------------------------------------------- */

test("V1 -> V2 migration preserves existing usernames without throwing", () => {
  const v1 = {
    streaks: {
      github: {
        label: "GitHub",
        url: "https://github.com",
        username: "ninja-bean",
        streakDays: 3,
        doneToday: true,
        manualOverrideDate: "2026-12-04",
        lastCheckedIso: "2026-12-04T09:00:00.000Z",
        lastSyncOk: true
      },
      leetcode: {
        label: "LeetCode",
        url: "https://leetcode.com/problemset/",
        username: "solver",
        streakDays: 6,
        doneToday: false,
        manualOverrideDate: null,
        lastCheckedIso: null,
        lastSyncOk: true
      },
      duolingo: {
        label: "Duolingo",
        url: "https://www.duolingo.com/learn",
        username: "",
        streakDays: 0,
        doneToday: false,
        manualOverrideDate: null,
        lastCheckedIso: null,
        lastSyncOk: true
      }
    },
    aiTimers: {
      claude: {
        label: "Claude",
        windowMinutes: 300,
        remainingPercent: 76,
        stepPercent: 5,
        resetAtEpochMs: NOW + 300 * MINUTE,
        autoStartEnabled: true
      },
      gemini: {
        label: "Gemini",
        windowMinutes: 300,
        remainingPercent: 100,
        stepPercent: 5,
        resetAtEpochMs: null,
        autoStartEnabled: true
      },
      chatgpt: {
        label: "ChatGPT",
        windowMinutes: 180,
        remainingPercent: 50,
        stepPercent: 5,
        resetAtEpochMs: NOW + 180 * MINUTE,
        autoStartEnabled: true
      }
    },
    settings: {
      dangerHour: 21,
      burnWarningMinutes: 45,
      notificationsEnabled: true
    },
    meta: {
      lastNotifiedKey: "old-key",
      lastNotifiedEpochMs: NOW
    }
  };

  const migrated = migrateState(v1);

  assert.equal(migrated.schemaVersion, SCHEMA_VERSION);
  assert.ok(Array.isArray(migrated.aiTrackers));
  assert.ok(Array.isArray(migrated.streaks));

  const github = migrated.streaks.find((streak) => streak.id === "github");
  assert.equal(github.username, "ninja-bean");
  assert.equal(github.streakDays, 3);
  assert.equal(github.doneToday, true);

  const leetcode = migrated.streaks.find((streak) => streak.id === "leetcode");
  assert.equal(leetcode.username, "solver");

  const claude = migrated.aiTrackers.find((tracker) => tracker.id === "claude");
  assert.equal(claude.tokenBudget, 200000);
  assert.equal(claude.tokensUsed, 48000); // 200000 * (1 - 0.76)

  assert.equal(migrated.settings.streakDangerHour, 21);
  assert.equal(migrated.settings.wasteWarningMinutes, 45);
  assert.equal(migrated.meta.lastNotifiedKey, null);
});

test("V2 state can intentionally keep empty tracker and streak arrays", () => {
  const migrated = migrateState({
    schemaVersion: 2,
    aiTrackers: [],
    streaks: [],
    settings: {},
    meta: {}
  });

  assert.equal(migrated.schemaVersion, SCHEMA_VERSION);
  assert.deepEqual(migrated.aiTrackers, []);
  assert.deepEqual(migrated.streaks, []);
});

test("minimal or malformed state does not throw", () => {
  const empty = migrateState({});
  assert.equal(empty.schemaVersion, SCHEMA_VERSION);
  assert.ok(Array.isArray(empty.aiTrackers));
  assert.ok(Array.isArray(empty.streaks));

  const nullState = migrateState(null);
  assert.equal(nullState.schemaVersion, SCHEMA_VERSION);

  const result = evaluateState({}, NOW, 12);
  assert.equal(result.badgeState, "normal");
  assert.equal(result.notificationKey, null);
});
