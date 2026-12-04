/**
 * StreakFuel storage layer (schema v2).
 *
 * One versioned snapshot in chrome.storage.local. No DOM, no module-level
 * mutable user state. Migrations are pure and idempotent.
 */

export const SCHEMA_VERSION = 2;
export const STATE_KEY = "streakfuelState";
export const VERSION_KEY = "streakfuelSchemaVersion";
export const LEGACY_STATE_KEY = "state";

export const PROVIDERS = Object.freeze(["github", "leetcode", "duolingo", "codeforces", "custom"]);

const PROVIDER_DEFAULTS = Object.freeze({
  github: { name: "GitHub", url: "https://github.com" },
  leetcode: { name: "LeetCode", url: "https://leetcode.com/problemset/" },
  duolingo: { name: "Duolingo", url: "https://www.duolingo.com/learn" },
  codeforces: { name: "Codeforces", url: "https://codeforces.com" }
});

function pad2(value) {
  return String(value).padStart(2, "0");
}

export function localDateString(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function yesterdayLocalDateString(date = new Date()) {
  const prev = new Date(date);
  prev.setDate(prev.getDate() - 1);
  return localDateString(prev);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

function asBool(value, fallback = false) {
  return typeof value === "boolean" ? value : fallback;
}

function asInt(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  const rounded = Math.round(parsed);
  if (min !== undefined && rounded < min) return min;
  if (max !== undefined && rounded > max) return max;
  return rounded;
}

function asEpochOrNull(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
}

function asIsoOrNull(value) {
  if (typeof value !== "string" || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function asDateOrNull(value) {
  if (typeof value !== "string") return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function slug(value, fallback = "item") {
  const base = asString(value, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || fallback;
}

function uniqueId(desired, used, fallback) {
  let id = slug(desired, fallback);
  if (!used.has(id)) {
    used.add(id);
    return id;
  }
  let i = 2;
  while (used.has(`${id}-${i}`)) i += 1;
  const next = `${id}-${i}`;
  used.add(next);
  return next;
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
      const url = new URL(`https://${raw}`);
      return url.toString();
    } catch {
      return fallback;
    }
  }
}

export function createDefaultAiTracker(id, overrides = {}) {
  const defaults = {
    claude: { label: "Claude", hostPattern: "claude.ai", windowMinutes: 300, tokenBudget: 200000 },
    chatgpt: { label: "ChatGPT", hostPattern: "chatgpt.com", windowMinutes: 180, tokenBudget: 160000 },
    gemini: { label: "Gemini", hostPattern: "gemini.google.com", windowMinutes: 300, tokenBudget: 250000 }
  };
  const base = defaults[id] || { label: id, hostPattern: "", windowMinutes: 300, tokenBudget: 200000 };
  return {
    id,
    label: base.label,
    hostPattern: base.hostPattern,
    enabled: true,
    windowMinutes: base.windowMinutes,
    tokenBudget: base.tokenBudget,
    tokensUsed: 0,
    resetAtEpochMs: null,
    lastUpdatedIso: null,
    ...overrides
  };
}

export function createDefaultStreak(id, provider, overrides = {}) {
  const p = PROVIDERS.includes(provider) ? provider : "custom";
  const base = PROVIDER_DEFAULTS[p] || { name: "Custom", url: "https://example.com" };
  return {
    id,
    name: base.name,
    url: base.url,
    provider: p,
    username: "",
    streakDays: 0,
    doneToday: false,
    lastCompletedDate: null,
    manualOverrideDate: null,
    lastCheckedIso: null,
    lastSyncOk: true,
    ...overrides
  };
}

export function createDefaultState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    aiTrackers: [
      createDefaultAiTracker("claude"),
      createDefaultAiTracker("chatgpt"),
      createDefaultAiTracker("gemini", { enabled: false })
    ],
    streaks: [
      createDefaultStreak("github", "github"),
      createDefaultStreak("leetcode", "leetcode"),
      createDefaultStreak("duolingo", "duolingo")
    ],
    settings: {
      wasteWarningMinutes: 60,
      wasteMinUnusedPercent: 30,
      streakDangerHour: 20,
      notificationsEnabled: true
    },
    meta: {
      lastNotifiedKey: null,
      lastNotifiedEpochMs: null
    }
  };
}

function normalizeAiTracker(raw, usedIds) {
  if (!isObject(raw)) return null;
  const id = uniqueId(asString(raw.id, "ai"), usedIds, "ai");
  const base = createDefaultAiTracker(id);
  return {
    id,
    label: asString(raw.label, base.label).trim() || base.label,
    hostPattern: asString(raw.hostPattern, base.hostPattern).trim().toLowerCase(),
    enabled: asBool(raw.enabled, base.enabled),
    windowMinutes: asInt(raw.windowMinutes, base.windowMinutes, 1, 1440),
    tokenBudget: asInt(raw.tokenBudget, base.tokenBudget, 1, 100000000),
    tokensUsed: asInt(raw.tokensUsed, 0, 0, 100000000),
    resetAtEpochMs: asEpochOrNull(raw.resetAtEpochMs),
    lastUpdatedIso: asIsoOrNull(raw.lastUpdatedIso)
  };
}

function normalizeStreak(raw, usedIds) {
  if (!isObject(raw)) return null;
  const provider = PROVIDERS.includes(raw.provider) ? raw.provider : "custom";
  const fallbackId = provider === "custom" ? "custom" : provider;
  const id = uniqueId(asString(raw.id, fallbackId), usedIds, "streak");
  const base = createDefaultStreak(id, provider);
  const name = asString(raw.name, base.name).trim() || base.name;
  const url = normalizeUrl(raw.url, base.url);
  const doneToday = asBool(raw.doneToday, false);
  const manualOverrideDate = asDateOrNull(raw.manualOverrideDate);
  const lastCompletedDate = asDateOrNull(raw.lastCompletedDate);
  const streakDays = asInt(raw.streakDays, 0, 0, 100000);
  const filledLastCompleted =
    lastCompletedDate ||
    (doneToday ? localDateString() : streakDays > 0 ? yesterdayLocalDateString() : null);
  return {
    id,
    name,
    url,
    provider,
    username: asString(raw.username, "").trim(),
    streakDays,
    doneToday,
    lastCompletedDate: filledLastCompleted,
    manualOverrideDate,
    lastCheckedIso: asIsoOrNull(raw.lastCheckedIso),
    lastSyncOk: asBool(raw.lastSyncOk, true)
  };
}

function migrateV1Streak(platformKey, raw) {
  const src = isObject(raw) ? raw : {};
  const provider = PROVIDERS.includes(platformKey) ? platformKey : "custom";
  const base = createDefaultStreak(platformKey, provider);
  const streakDays = asInt(src.streakDays, 0, 0, 100000);
  const doneToday = asBool(src.doneToday, false);
  const manualOverrideDate = asDateOrNull(src.manualOverrideDate);
  const lastCompletedDate =
    manualOverrideDate ||
    (doneToday ? localDateString() : streakDays > 0 ? yesterdayLocalDateString() : null);
  return {
    id: platformKey,
    name: asString(src.label, base.name),
    url: asString(src.url, base.url),
    provider,
    username: asString(src.username, ""), // preserved
    streakDays,
    doneToday,
    lastCompletedDate,
    manualOverrideDate,
    lastCheckedIso: asIsoOrNull(src.lastCheckedIso),
    lastSyncOk: asBool(src.lastSyncOk, true)
  };
}

function migrateV1(raw) {
  const defaults = createDefaultState();
  const src = isObject(raw) ? raw : {};
  const oldStreaks = isObject(src.streaks) ? src.streaks : {};
  const streakIds = new Set();
  const streaks = ["github", "leetcode", "duolingo"].map((key) =>
    normalizeStreak(migrateV1Streak(key, oldStreaks[key]), streakIds)
  );

  const oldTimers = isObject(src.aiTimers) ? src.aiTimers : {};
  const aiIds = new Set();
  const aiTrackers = ["claude", "chatgpt", "gemini"].map((id) => {
    const old = isObject(oldTimers[id]) ? oldTimers[id] : {};
    const base = createDefaultAiTracker(id);
    const remainingPercent = asInt(old.remainingPercent, 100, 0, 100);
    const windowMinutes = asInt(old.windowMinutes, base.windowMinutes, 1, 1440);
    const tokenBudget = base.tokenBudget;
    // V1 remainingPercent is quota left; V2 tokensUsed = budget * used fraction.
    const tokensUsed = Math.round(tokenBudget * (1 - remainingPercent / 100));
    return normalizeAiTracker(
      {
        ...base,
        windowMinutes,
        tokenBudget,
        tokensUsed,
        resetAtEpochMs: asEpochOrNull(old.resetAtEpochMs),
        lastUpdatedIso: asIsoOrNull(src?.meta?.lastSyncedIso)
      },
      aiIds
    );
  });

  const oldSettings = isObject(src.settings) ? src.settings : {};
  return {
    schemaVersion: SCHEMA_VERSION,
    aiTrackers,
    streaks,
    settings: {
      wasteWarningMinutes: asInt(oldSettings.burnWarningMinutes, defaults.settings.wasteWarningMinutes, 10, 180),
      wasteMinUnusedPercent: defaults.settings.wasteMinUnusedPercent,
      streakDangerHour: asInt(oldSettings.dangerHour, defaults.settings.streakDangerHour, 17, 23),
      notificationsEnabled: asBool(oldSettings.notificationsEnabled, defaults.settings.notificationsEnabled)
    },
    meta: {
      lastNotifiedKey: null,
      lastNotifiedEpochMs: asEpochOrNull(src?.meta?.lastNotifiedEpochMs)
    }
  };
}

export function migrateState(raw) {
  if (!isObject(raw)) return createDefaultState();
  const version = Number(raw.schemaVersion);
  if (!Number.isFinite(version) || version < 2) {
    return normalizeState(migrateV1(raw));
  }
  return normalizeState(raw);
}

export function normalizeState(raw) {
  const defaults = createDefaultState();
  const src = isObject(raw) ? raw : {};

  const aiIds = new Set();
  const aiTrackersRaw = Array.isArray(src.aiTrackers) ? src.aiTrackers : defaults.aiTrackers;
  const aiTrackers = aiTrackersRaw.map((item) => normalizeAiTracker(item, aiIds)).filter(Boolean);

  const streakIds = new Set();
  const streaksRaw = Array.isArray(src.streaks) ? src.streaks : defaults.streaks;
  const streaks = streaksRaw.map((item) => normalizeStreak(item, streakIds)).filter(Boolean);

  const settings = isObject(src.settings) ? src.settings : {};
  const meta = isObject(src.meta) ? src.meta : {};

  return {
    schemaVersion: SCHEMA_VERSION,
    aiTrackers,
    streaks,
    settings: {
      wasteWarningMinutes: asInt(settings.wasteWarningMinutes, defaults.settings.wasteWarningMinutes, 10, 180),
      wasteMinUnusedPercent: asInt(settings.wasteMinUnusedPercent, defaults.settings.wasteMinUnusedPercent, 10, 90),
      streakDangerHour: asInt(settings.streakDangerHour, defaults.settings.streakDangerHour, 17, 23),
      notificationsEnabled: asBool(settings.notificationsEnabled, defaults.settings.notificationsEnabled)
    },
    meta: {
      lastNotifiedKey: typeof meta.lastNotifiedKey === "string" ? meta.lastNotifiedKey : null,
      lastNotifiedEpochMs: asEpochOrNull(meta.lastNotifiedEpochMs)
    }
  };
}

function storageGet(keys) {
  return new Promise((resolve) => {
    chrome.storage.local.get(keys, (result) => {
      if (chrome.runtime.lastError) {
        resolve({});
        return;
      }
      resolve(isObject(result) ? result : {});
    });
  });
}

function storageSet(items) {
  return new Promise((resolve) => {
    chrome.storage.local.set(items, () => resolve());
  });
}

export async function getState() {
  const result = await storageGet([STATE_KEY, LEGACY_STATE_KEY, VERSION_KEY]);
  const raw = result[STATE_KEY] ?? result[LEGACY_STATE_KEY] ?? null;
  const state = migrateState(raw);
  if (!raw || !isObject(raw) || raw.schemaVersion !== SCHEMA_VERSION) {
    await saveState(state);
  }
  return state;
}

export async function saveState(state) {
  const normalized = normalizeState(state);
  await storageSet({
    [STATE_KEY]: normalized,
    [VERSION_KEY]: SCHEMA_VERSION
  });
  return normalized;
}

export async function updateState(mutator) {
  const current = await getState();
  const draft = typeof structuredClone === "function" ? structuredClone(current) : JSON.parse(JSON.stringify(current));
  const next = await mutator(draft);
  return saveState(next === undefined ? draft : next);
}
