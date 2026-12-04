/**
 * StreakFuel storage layer.
 *
 * A small, typed wrapper around chrome.storage.local. The whole extension state
 * is persisted as one versioned snapshot so service-worker restarts are
 * completely transparent. No DOM, no module-level mutable state.
 */

export const SCHEMA_VERSION = 1;
export const STATE_KEY = "streakfuelState";
export const VERSION_KEY = "streakfuelSchemaVersion";
export const LEGACY_STATE_KEY = "state";

export const PLATFORM_KEYS = Object.freeze(["github", "leetcode", "duolingo"]);
export const AI_KEYS = Object.freeze(["claude", "gemini", "chatgpt"]);

export const PLATFORM_LABELS = Object.freeze({
  github: "GitHub",
  leetcode: "LeetCode",
  duolingo: "Duolingo"
});

export const AI_LABELS = Object.freeze({
  claude: "Claude",
  gemini: "Gemini",
  chatgpt: "ChatGPT"
});

/**
 * Fresh-install defaults. Deliberately clean: no streaks, no usernames, no
 * active AI windows. Copy this object rather than mutating it.
 */
export function createDefaultState() {
  return {
    streaks: {
      github: {
        label: "GitHub",
        url: "https://github.com",
        username: "",
        streakDays: 0,
        doneToday: false,
        manualOverrideDate: null,
        pairedAI: "claude",
        lastCheckedIso: null,
        lastSyncOk: false
      },
      leetcode: {
        label: "LeetCode",
        url: "https://leetcode.com/problemset/",
        username: "",
        streakDays: 0,
        doneToday: false,
        manualOverrideDate: null,
        pairedAI: "gemini",
        lastCheckedIso: null,
        lastSyncOk: false
      },
      duolingo: {
        label: "Duolingo",
        url: "https://www.duolingo.com/learn",
        username: "",
        streakDays: 0,
        doneToday: false,
        manualOverrideDate: null,
        pairedAI: "chatgpt",
        lastCheckedIso: null,
        lastSyncOk: false
      }
    },
    aiTimers: {
      claude: {
        label: "Claude",
        windowMinutes: 300,
        remainingPercent: 100,
        stepPercent: 5,
        resetAtEpochMs: null,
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
        remainingPercent: 100,
        stepPercent: 5,
        resetAtEpochMs: null,
        autoStartEnabled: true
      }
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

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

function asBoolean(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}

function clampInt(value, min, max, fallback) {
  const number = Math.round(Number(value));
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function asDateOnly(value) {
  return typeof value === "string" && DATE_ONLY_RE.test(value) ? value : null;
}

function asIso(value) {
  if (typeof value !== "string" || !value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function asEpochMs(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : null;
}

function asHttpsUrl(value, fallback) {
  if (typeof value !== "string") return fallback;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" ? parsed.toString() : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Coerce any historical/partial snapshot into the exact current schema.
 * Unknown keys are intentionally dropped; every value is range-checked.
 */
export function migrateState(input) {
  const defaults = createDefaultState();
  let raw = input;

  // Accept both the current envelope and an older `{ state: {...} }` shape.
  if (isObject(raw) && isObject(raw.state)) raw = raw.state;
  if (!isObject(raw)) return defaults;

  const streaks = {};
  for (const key of PLATFORM_KEYS) {
    const fallback = defaults.streaks[key];
    const source = isObject(raw.streaks) && isObject(raw.streaks[key]) ? raw.streaks[key] : {};
    streaks[key] = {
      label: asString(source.label, "").trim() || fallback.label,
      url: asHttpsUrl(source.url, fallback.url),
      username: asString(source.username).trim().slice(0, 80),
      streakDays: clampInt(source.streakDays, 0, 100000, fallback.streakDays),
      doneToday: asBoolean(source.doneToday, fallback.doneToday),
      manualOverrideDate: asDateOnly(source.manualOverrideDate),
      pairedAI: AI_KEYS.includes(source.pairedAI) ? source.pairedAI : fallback.pairedAI,
      lastCheckedIso: asIso(source.lastCheckedIso),
      lastSyncOk: asBoolean(source.lastSyncOk, fallback.lastSyncOk)
    };
  }

  const aiTimers = {};
  for (const key of AI_KEYS) {
    const fallback = defaults.aiTimers[key];
    const source = isObject(raw.aiTimers) && isObject(raw.aiTimers[key]) ? raw.aiTimers[key] : {};
    aiTimers[key] = {
      label: asString(source.label, "").trim() || fallback.label,
      windowMinutes: clampInt(source.windowMinutes, 1, 1440, fallback.windowMinutes),
      remainingPercent: clampInt(source.remainingPercent, 0, 100, fallback.remainingPercent),
      stepPercent: clampInt(source.stepPercent, 1, 25, fallback.stepPercent),
      resetAtEpochMs: asEpochMs(source.resetAtEpochMs),
      autoStartEnabled: asBoolean(source.autoStartEnabled, fallback.autoStartEnabled)
    };
  }

  const rawSettings = isObject(raw.settings) ? raw.settings : {};
  const settings = {
    dangerHour: clampInt(rawSettings.dangerHour, 0, 23, defaults.settings.dangerHour),
    burnWarningMinutes: clampInt(rawSettings.burnWarningMinutes, 5, 120, defaults.settings.burnWarningMinutes),
    notificationsEnabled: asBoolean(rawSettings.notificationsEnabled, defaults.settings.notificationsEnabled)
  };

  const rawMeta = isObject(raw.meta) ? raw.meta : {};
  const meta = {
    lastNotifiedKey:
      typeof rawMeta.lastNotifiedKey === "string" && rawMeta.lastNotifiedKey
        ? rawMeta.lastNotifiedKey
        : null,
    lastNotifiedEpochMs: asEpochMs(rawMeta.lastNotifiedEpochMs)
  };

  return { streaks, aiTimers, settings, meta };
}

export const normalizeState = migrateState;

function storageArea() {
  const area = globalThis.chrome?.storage?.local;
  if (!area) throw new Error("chrome.storage.local is unavailable");
  return area;
}

function areaGet(keys) {
  return new Promise((resolve, reject) => {
    try {
      storageArea().get(keys, (items) => {
        const error = globalThis.chrome?.runtime?.lastError;
        if (error) reject(new Error(error.message));
        else resolve(items || {});
      });
    } catch (error) {
      reject(error);
    }
  });
}

function areaSet(items) {
  return new Promise((resolve, reject) => {
    try {
      storageArea().set(items, () => {
        const error = globalThis.chrome?.runtime?.lastError;
        if (error) reject(new Error(error.message));
        else resolve();
      });
    } catch (error) {
      reject(error);
    }
  });
}

/** Read + normalize the state snapshot. Never returns undefined. */
export async function getState() {
  const items = await areaGet([STATE_KEY, LEGACY_STATE_KEY, VERSION_KEY]);
  const raw = items[STATE_KEY] ?? items[LEGACY_STATE_KEY] ?? null;
  return migrateState(raw);
}

/** Persist a normalized snapshot and stamp the schema version. */
export async function saveState(state) {
  const normalized = migrateState(state);
  await areaSet({
    [STATE_KEY]: normalized,
    [VERSION_KEY]: SCHEMA_VERSION
  });
  return normalized;
}

/** Atomic-ish read-modify-write helper. */
export async function updateState(mutator) {
  const current = await getState();
  const next = (await mutator(current)) || current;
  return saveState(next);
}
