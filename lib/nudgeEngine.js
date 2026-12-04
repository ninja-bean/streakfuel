/**
 * Pure decision engine. Every export takes an explicit clock value; there is no
 * hidden Date.now() in the evaluators, which makes the whole priority ladder
 * deterministic and unit-testable.
 */

export const BADGE_COLORS = Object.freeze({
  burn_soon: "#D97706",
  fuel_ready: "#2563EB",
  danger: "#DC2626",
  safe: "#15803D",
  idle: "#111111"
});

const NOTIFICATION_STATES = Object.freeze(["burn_soon", "fuel_ready", "danger"]);

const PLATFORM_FALLBACK_LABELS = Object.freeze({
  github: "GitHub",
  leetcode: "LeetCode",
  duolingo: "Duolingo"
});

const AI_FALLBACK_LABELS = Object.freeze({
  claude: "Claude",
  gemini: "Gemini",
  chatgpt: "ChatGPT"
});

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function num(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function percentOf(timer) {
  return Math.min(100, Math.max(0, Math.round(num(timer?.remainingPercent, 0))));
}

function resetAtOf(timer) {
  if (!timer || timer.resetAtEpochMs === null || timer.resetAtEpochMs === undefined) return null;
  const parsed = Number(timer.resetAtEpochMs);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function isActive(timer, nowMs) {
  const resetAt = resetAtOf(timer);
  return resetAt !== null && resetAt > nowMs;
}

function minutesUntil(resetAt, nowMs) {
  return Math.max(0, Math.ceil((resetAt - nowMs) / 60000));
}

function platformLabel(key, streak) {
  return (
    (typeof streak?.label === "string" && streak.label.trim()) ||
    PLATFORM_FALLBACK_LABELS[key] ||
    key
  );
}

function aiLabel(timer, pairedAI) {
  return (
    (typeof timer?.label === "string" && timer.label.trim()) ||
    AI_FALLBACK_LABELS[pairedAI] ||
    pairedAI
  );
}

function localDayKey(epochMs) {
  const date = new Date(epochMs);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(
    date.getDate()
  ).padStart(2, "0")}`;
}

function baseResult(badgeState, badgeText, nudgeTitle, nudgeMessage, targetPlatform, notificationKey) {
  return {
    badgeState,
    badgeText,
    badgeColor: BADGE_COLORS[badgeState],
    nudgeTitle,
    nudgeMessage,
    targetPlatform: targetPlatform ?? null,
    notificationKey: notificationKey ?? null
  };
}

/**
 * Expire finished AI windows. Returns a new timer map plus the models that
 * crossed their reset boundary during this evaluation.
 */
export function rollExpiredTimers(aiTimers, nowMs) {
  const source = isObject(aiTimers) ? aiTimers : {};
  const next = {};
  const justResetModels = [];

  for (const [modelKey, timer] of Object.entries(source)) {
    if (!isObject(timer)) continue;
    const resetAt = resetAtOf(timer);
    if (resetAt !== null && nowMs >= resetAt) {
      next[modelKey] = { ...timer, remainingPercent: 100, resetAtEpochMs: null };
      justResetModels.push(modelKey);
    } else {
      next[modelKey] = { ...timer };
    }
  }

  return { aiTimers: next, justResetModels };
}

/**
 * Consume one unit of an AI window. Starting is automatic only when the timer
 * has autoStartEnabled; an already-active window always decrements.
 */
export function applyAiActivity(timer, nowMs) {
  if (!isObject(timer)) return timer;

  const currentPercent = percentOf(timer);
  const step = Math.min(25, Math.max(1, Math.round(num(timer.stepPercent, 5))));
  const windowMinutes = Math.max(1, Math.round(num(timer.windowMinutes, 300)));
  const windowMs = windowMinutes * 60000;
  const resetAt = resetAtOf(timer);
  const active = resetAt !== null && resetAt > nowMs;
  const idleOrExpired = !active;

  if (!active && timer.autoStartEnabled === true) {
    return {
      ...timer,
      resetAtEpochMs: nowMs + windowMs,
      remainingPercent: Math.max(0, currentPercent - step)
    };
  }

  if (active) {
    return {
      ...timer,
      remainingPercent: Math.max(0, currentPercent - step)
    };
  }

  // Expired/inactive with auto-start disabled: leave manual control untouched.
  return { ...timer };
}

/** Format a millisecond distance as a compact HH:MM countdown. */
export function formatCountdown(resetAtEpochMs, nowMs) {
  if (resetAtEpochMs === null || resetAtEpochMs === undefined) return "READY";
  const resetAt = Number(resetAtEpochMs);
  if (!Number.isFinite(resetAt)) return "READY";
  const diff = resetAt - nowMs;
  if (diff <= 0) return "00:00";
  const totalMinutes = Math.ceil(diff / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

export function isNotificationState(badgeState) {
  return NOTIFICATION_STATES.includes(badgeState);
}

/**
 * Strict priority ladder:
 *   burn_soon > fuel_ready > danger > safe > idle
 */
export function evaluateState(state, nowMs, localHour, justResetModels = []) {
  const streaks = isObject(state?.streaks) ? state.streaks : {};
  const aiTimers = isObject(state?.aiTimers) ? state.aiTimers : {};
  const settings = isObject(state?.settings) ? state.settings : {};
  const burnWarningMinutes = Math.max(5, Math.round(num(settings.burnWarningMinutes, 45)));
  const dangerHour = Math.min(23, Math.max(0, Math.round(num(settings.dangerHour, 20))));
  const resetModels = new Set(Array.isArray(justResetModels) ? justResetModels : []);

  const unfinished = Object.entries(streaks).filter(
    ([, streak]) => isObject(streak) && streak.doneToday !== true
  );
  const unfinishedCount = unfinished.length;

  // Priority 1 — an active window that is about to run dry.
  const burning = [];
  for (const [platformKey, streak] of unfinished) {
    const pairedAI = streak.pairedAI;
    const timer = isObject(aiTimers[pairedAI]) ? aiTimers[pairedAI] : null;
    if (!timer) continue;
    const resetAt = resetAtOf(timer);
    const pct = percentOf(timer);
    if (resetAt === null || resetAt <= nowMs || pct < 20) continue;
    const mins = minutesUntil(resetAt, nowMs);
    if (mins > burnWarningMinutes) continue;
    burning.push({ platformKey, streak, timer, pairedAI, pct, mins, resetAt });
  }
  if (burning.length > 0) {
    burning.sort((a, b) => a.mins - b.mins || b.pct - a.pct || a.platformKey.localeCompare(b.platformKey));
    const pick = burning[0];
    return baseResult(
      "burn_soon",
      "!",
      "AI quota burning",
      `${pick.pct}% ${aiLabel(pick.timer, pick.pairedAI)} left (${pick.mins}m to reset) — knock out ${platformLabel(
        pick.platformKey,
        pick.streak
      )} now!`,
      pick.platformKey,
      `burn_soon:${pick.platformKey}:${pick.pairedAI}:${pick.resetAt}`
    );
  }

  // Priority 2 — a fresh window (just reset, or untouched at 100%).
  const fresh = [];
  for (const [platformKey, streak] of unfinished) {
    const pairedAI = streak.pairedAI;
    const timer = isObject(aiTimers[pairedAI]) ? aiTimers[pairedAI] : null;
    if (!timer) continue;
    const pct = percentOf(timer);
    const justReset = resetModels.has(pairedAI);
    if (!justReset && pct !== 100) continue;
    fresh.push({
      platformKey,
      streak,
      timer,
      pairedAI,
      preference: justReset ? 0 : 1,
      idle: resetAtOf(timer) === null ? 0 : 1
    });
  }
  if (fresh.length > 0) {
    fresh.sort(
      (a, b) =>
        a.preference - b.preference ||
        a.idle - b.idle ||
        num(b.streak.streakDays, 0) - num(a.streak.streakDays, 0) ||
        a.platformKey.localeCompare(b.platformKey)
    );
    const pick = fresh[0];
    return baseResult(
      "fuel_ready",
      "GO",
      "Fresh AI quota",
      `Fresh ${aiLabel(pick.timer, pick.pairedAI)} quota ready — use it to protect your ${platformLabel(
        pick.platformKey,
        pick.streak
      )} streak.`,
      pick.platformKey,
      `fuel_ready:${pick.platformKey}:${pick.pairedAI}:${localDayKey(nowMs)}`
    );
  }

  // Priority 3 — evening deadline with anything still open.
  if (localHour >= dangerHour && unfinishedCount > 0) {
    const target = [...unfinished].sort(
      (a, b) =>
        num(b[1].streakDays, 0) - num(a[1].streakDays, 0) || a[0].localeCompare(b[0])
    )[0];
    const [platformKey, streak] = target;
    return baseResult(
      "danger",
      String(unfinishedCount),
      "Streak deadline",
      `${unfinishedCount} streak(s) still open tonight — finish ${platformLabel(
        platformKey,
        streak
      )} before midnight.`,
      platformKey,
      `danger:${localDayKey(nowMs)}:${unfinishedCount}`
    );
  }

  // Priority 4 — every tracked streak secured.
  if (unfinishedCount === 0) {
    return baseResult(
      "safe",
      "OK",
      "All streaks secure",
      "All daily streaks secured. Enjoy your remaining AI quota.",
      null,
      null
    );
  }

  // Priority 5 — daytime calm.
  return baseResult(
    "idle",
    "",
    "Streaks in progress",
    `${unfinishedCount} streak(s) remaining today. Start an AI session or sync anytime.`,
    null,
    null
  );
}
