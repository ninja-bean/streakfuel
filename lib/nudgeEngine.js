/**
 * Pure decision engine for StreakFuel v2.
 * All evaluators take explicit clock values; no hidden Date.now().
 */

export const BADGE_COLORS = Object.freeze({
  token_waste: "#D97706",
  streak_danger: "#DC2626",
  all_clear: "#15803D",
  normal: "#111111"
});

const NOTIFICATION_STATES = new Set(["token_waste", "streak_danger"]);

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function pad2(value) {
  return String(Math.max(0, Math.floor(value))).padStart(2, "0");
}

export function formatCountdown(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "00:00";
  const totalMinutes = Math.floor(ms / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${pad2(hours)}h`;
  return `${pad2(hours)}:${pad2(minutes)}`;
}

export function formatCompactTokens(tokens) {
  const n = Math.max(0, Math.round(num(tokens, 0)));
  if (n >= 1000000) {
    const m = n / 1000000;
    return `${m >= 10 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (n >= 1000) {
    const k = n / 1000;
    return `${k >= 10 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(n);
}

export function computeTokenStats(tracker, nowMs) {
  const t = isObject(tracker) ? tracker : {};
  const tokenBudget = Math.max(1, Math.round(num(t.tokenBudget, 1)));
  const tokensUsed = clamp(Math.round(num(t.tokensUsed, 0)), 0, tokenBudget);
  const tokensLeft = Math.max(0, tokenBudget - tokensUsed);
  const remainingPercent = Math.round((tokensLeft / tokenBudget) * 100);
  const rawResetAt = t.resetAtEpochMs;
  const resetAt = rawResetAt === null || rawResetAt === undefined ? NaN : Number(rawResetAt);
  const isActiveWindow = Number.isFinite(resetAt) && resetAt > nowMs;
  const minutesToReset = isActiveWindow ? Math.max(0, Math.ceil((resetAt - nowMs) / 60000)) : 0;
  return { tokensLeft, remainingPercent, minutesToReset, isActiveWindow };
}

/**
 * Reset expired AI windows. Pure: returns new tracker array.
 */
export function rollExpiredAiWindows(aiTrackers, nowMs) {
  const list = Array.isArray(aiTrackers) ? aiTrackers : [];
  return list.map((tracker) => {
    const t = isObject(tracker) ? { ...tracker } : tracker;
    const rawResetAt = t?.resetAtEpochMs;
    const resetAt = rawResetAt === null || rawResetAt === undefined ? NaN : Number(rawResetAt);
    if (Number.isFinite(resetAt) && resetAt > 0 && nowMs >= resetAt) {
      t.tokensUsed = 0;
      t.resetAtEpochMs = null;
    }
    return t;
  });
}

/**
 * Daily rollover for streaks. Keeps yesterday alive, resets older gaps to 0.
 * Applies to all streaks; manualOverrideDate is respected as a same-day check-in.
 */
export function rollDailyStreaks(streaks, localTodayStr, localYesterdayStr) {
  const list = Array.isArray(streaks) ? streaks : [];
  return list.map((item) => {
    const streak = isObject(item) ? { ...item } : item;
    if (!isObject(streak)) return item;

    const manual = typeof streak.manualOverrideDate === "string" ? streak.manualOverrideDate : null;
    const lastCompleted = typeof streak.lastCompletedDate === "string" ? streak.lastCompletedDate : null;

    if (manual && manual !== localTodayStr) {
      streak.manualOverrideDate = null;
      // If manual was the source of completion and it's stale, clear doneToday.
      // For provider-synced streaks, lastCheckedIso/sync may refresh below.
      if (streak.doneToday && lastCompleted !== localTodayStr) {
        streak.doneToday = false;
      }
    }

    const effectiveManual = streak.manualOverrideDate === localTodayStr;
    const effectiveLast = effectiveManual ? localTodayStr : lastCompleted;

    if (effectiveLast === localTodayStr || effectiveManual) {
      streak.doneToday = true;
      if (!streak.lastCompletedDate) streak.lastCompletedDate = localTodayStr;
    } else if (effectiveLast === localYesterdayStr) {
      // Alive, waiting for today.
      if (!effectiveManual) streak.doneToday = false;
    } else {
      // Missed a day or never completed.
      if (!effectiveManual) {
        streak.doneToday = false;
        streak.streakDays = 0;
      }
    }

    return streak;
  });
}

/**
 * Toggle manual completion for a streak. Pure; returns new streak object.
 */
export function toggleStreakManual(streak, localTodayStr, localYesterdayStr) {
  const s = isObject(streak) ? { ...streak } : {};
  const wasDone = Boolean(s.doneToday);
  if (!wasDone) {
    s.doneToday = true;
    s.manualOverrideDate = localTodayStr;
    s.lastCompletedDate = localTodayStr;
    s.streakDays = Math.max(0, Math.round(num(s.streakDays, 0))) + 1;
  } else {
    const currentDays = Math.max(0, Math.round(num(s.streakDays, 0)));
    s.doneToday = false;
    s.manualOverrideDate = null;
    s.streakDays = Math.max(0, currentDays - 1);
    // Keep yesterday alive when at least one completed day remains.
    s.lastCompletedDate = currentDays > 1 ? localYesterdayStr : null;
  }
  return s;
}

function isSameLocalDate(isoString, localDateStr) {
  if (typeof isoString !== "string" || !isoString) return false;
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return false;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}` === localDateStr;
}

export function isNotificationState(badgeState) {
  return NOTIFICATION_STATES.has(badgeState);
}

/**
 * Evaluate badge/nudge state. Pure.
 */
export function evaluateState(state, nowMs, localHour) {
  const src = isObject(state) ? state : {};
  const aiTrackers = Array.isArray(src.aiTrackers) ? src.aiTrackers : [];
  const streaks = Array.isArray(src.streaks) ? src.streaks : [];
  const settings = isObject(src.settings) ? src.settings : {};
  const wasteWarningMinutes = clamp(Math.round(num(settings.wasteWarningMinutes, 60)), 10, 180);
  const wasteMinUnusedPercent = clamp(Math.round(num(settings.wasteMinUnusedPercent, 30)), 10, 90);
  const streakDangerHour = clamp(Math.round(num(settings.streakDangerHour, 20)), 17, 23);

  // Priority 1: token_waste
  let wasteCandidate = null;
  for (const tracker of aiTrackers) {
    if (!tracker?.enabled) continue;
    const stats = computeTokenStats(tracker, nowMs);
    if (!stats.isActiveWindow) continue;
    if (stats.remainingPercent < wasteMinUnusedPercent) continue;
    if (stats.minutesToReset > wasteWarningMinutes) continue;
    const score = stats.remainingPercent * 100000 - stats.minutesToReset;
    if (!wasteCandidate || score > wasteCandidate.score) {
      wasteCandidate = { tracker, stats, score };
    }
  }
  if (wasteCandidate) {
    const { tracker, stats } = wasteCandidate;
    const host = typeof tracker.hostPattern === "string" ? tracker.hostPattern.trim() : "";
    const actionUrl = host ? `https://${host.replace(/^https?:\/\//, "")}` : null;
    const label = tracker.label || tracker.id || "AI";
    return {
      badgeState: "token_waste",
      badgeText: "!",
      badgeColor: BADGE_COLORS.token_waste,
      nudgeTitle: "TOKENS GETTING WASTED",
      nudgeMessage: `${formatCompactTokens(stats.tokensLeft)} ${label} tokens (${stats.remainingPercent}%) expire in ${stats.minutesToReset}m — use them before reset.`,
      actionUrl,
      notificationKey: `waste:${tracker.id}:${tracker.resetAtEpochMs}`
    };
  }

  const unfinished = streaks.filter((s) => s && !s.doneToday);
  const localDate = (() => {
    const d = new Date(nowMs);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  })();

  // Priority 2: streak_danger
  if (localHour >= streakDangerHour && unfinished.length > 0) {
    const first = unfinished[0];
    return {
      badgeState: "streak_danger",
      badgeText: String(unfinished.length),
      badgeColor: BADGE_COLORS.streak_danger,
      nudgeTitle: "STREAKS AT RISK",
      nudgeMessage: `${unfinished.length} streak(s) still open tonight — don't break ${first.name || "your streak"} (${Math.max(0, Math.round(num(first.streakDays, 0)))}d).`,
      actionUrl: first.url || null,
      notificationKey: `streak:${localDate}:${unfinished.length}`
    };
  }

  // Priority 3: all_clear
  if (streaks.length > 0 && unfinished.length === 0) {
    return {
      badgeState: "all_clear",
      badgeText: "OK",
      badgeColor: BADGE_COLORS.all_clear,
      nudgeTitle: "ALL STREAKS MAINTAINED",
      nudgeMessage: "Every daily streak is secured. No AI tokens at waste risk.",
      actionUrl: null,
      notificationKey: null
    };
  }

  // Priority 4: normal
  return {
    badgeState: "normal",
    badgeText: "",
    badgeColor: BADGE_COLORS.normal,
    nudgeTitle: null,
    nudgeMessage: "Daytime tracking active. No urgent alerts.",
    actionUrl: null,
    notificationKey: null
  };
}

// Utility used by popup/background for date calculations in UI context where Date is fine.
export function toLocalDateString(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function toLocalYesterdayString(date = new Date()) {
  const prev = new Date(date);
  prev.setDate(prev.getDate() - 1);
  return toLocalDateString(prev);
}

export function isCheckedInToday(streak, localTodayStr) {
  if (!streak) return false;
  if (streak.manualOverrideDate === localTodayStr) return true;
  if (streak.lastCompletedDate === localTodayStr) return true;
  if (streak.doneToday && isSameLocalDate(streak.lastCheckedIso, localTodayStr)) return true;
  return Boolean(streak.doneToday && streak.lastCompletedDate === localTodayStr);
}
