/**
 * Zero-auth public streak fetchers.
 *
 * Every export degrades gracefully: no usernames, HTTP errors, CORS surprises
 * and parser changes all resolve to `{ ok: false }` instead of throwing.
 */

const DEFAULT_TIMEOUT_MS = 6000;

/** fetch() with a hard abort deadline. */
export async function fetchWithTimeout(url, options = {}, ms = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    globalThis.clearTimeout(timer);
  }
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function localDateString(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function utcDateString(date = new Date()) {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function parseUtcDate(dateString) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateString);
  if (!match) return null;
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function shiftDate(dateString, deltaDays) {
  const base = parseUtcDate(dateString);
  if (base === null) return dateString;
  const shifted = new Date(base + deltaDays * 86400000);
  return utcDateString(shifted);
}

function asNonNegativeInt(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.round(number));
}

function countBackwards(levelsByDate, anchorDate) {
  let count = 0;
  let cursor = anchorDate;
  // Hard cap protects against malformed calendars / infinite loops.
  for (let i = 0; i < 4000; i += 1) {
    const level = levelsByDate.get(cursor);
    if (!level) break;
    count += 1;
    cursor = shiftDate(cursor, -1);
  }
  return count;
}

/**
 * GitHub contribution calendar.
 *
 * GitHub renders one <td> per day containing both `data-date` and `data-level`.
 * Attribute order is not guaranteed, so we isolate each tag and inspect it as a
 * whole. No DOMParser, no innerHTML.
 */
export async function checkGitHub(username, localDateStr) {
  const login = typeof username === "string" ? username.trim() : "";
  if (!login) return { ok: false };

  const today = /^\d{4}-\d{2}-\d{2}$/.test(localDateStr || "")
    ? localDateStr
    : localDateString();

  try {
    const response = await fetchWithTimeout(
      `https://github.com/users/${encodeURIComponent(login)}/contributions`,
      {
        method: "GET",
        headers: {
          Accept: "text/html,application/xhtml+xml",
          "Cache-Control": "no-cache"
        },
        credentials: "omit"
      }
    );
    if (!response.ok) return { ok: false };

    const html = await response.text();
    const levels = new Map();
    const tagPattern = /<[^>]*\bdata-date\s*=\s*["'](\d{4}-\d{2}-\d{2})["'][^>]*>/gi;

    let match;
    while ((match = tagPattern.exec(html)) !== null) {
      const tag = match[0];
      const levelMatch = /\bdata-level\s*=\s*["']([0-4])["']/i.exec(tag);
      if (levelMatch) levels.set(match[1], Number(levelMatch[1]));
    }

    if (levels.size === 0) return { ok: false };

    const levelToday = levels.get(today) || 0;
    const doneToday = levelToday > 0;
    // A streak stays alive through today; once today is done it includes today.
    const anchor = doneToday ? today : shiftDate(today, -1);
    const streakDays = countBackwards(levels, anchor);

    return { ok: true, doneToday, streakDays };
  } catch {
    return { ok: false };
  }
}

function secondsForUtcDate(epochMs) {
  const date = new Date(epochMs);
  return Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) / 1000);
}

function countSubmissionStreak(calendar, anchorEpochMs) {
  let count = 0;
  let cursor = anchorEpochMs;
  for (let i = 0; i < 4000; i += 1) {
    const key = String(Math.floor(cursor / 1000));
    if (!(Number(calendar[key]) > 0)) break;
    count += 1;
    cursor -= 86400000;
  }
  return count;
}

/**
 * LeetCode profile calendar through the public GraphQL endpoint.
 * `submissionCalendar` is a JSON string mapping UTC-midnight seconds -> count.
 */
export async function checkLeetCode(username, nowMs = Date.now()) {
  const login = typeof username === "string" ? username.trim() : "";
  if (!login) return { ok: false };

  const query = [
    "query userProfileCalendar($username: String!) {",
    "  matchedUser(username: $username) {",
    "    userCalendar {",
    "      streak",
    "      submissionCalendar",
    "    }",
    "  }",
    "}"
  ].join("\n");

  try {
    const response = await fetchWithTimeout("https://leetcode.com/graphql", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Referer: "https://leetcode.com/problemset/"
      },
      credentials: "omit",
      body: JSON.stringify({
        operationName: "userProfileCalendar",
        query,
        variables: { username: login }
      })
    });
    if (!response.ok) return { ok: false };

    const payload = await response.json();
    const calendar = payload?.data?.matchedUser?.userCalendar;
    if (!calendar || typeof calendar !== "object") return { ok: false };

    let submissions = calendar.submissionCalendar;
    if (typeof submissions === "string") {
      try {
        submissions = JSON.parse(submissions);
      } catch {
        submissions = null;
      }
    }
    if (!submissions || typeof submissions !== "object") submissions = {};

    const anchor = secondsForUtcDate(nowMs) * 1000;
    const doneToday = Number(submissions[String(anchor / 1000)]) > 0;

    const parsedStreak = Number(calendar.streak);
    const streakDays = Number.isFinite(parsedStreak)
      ? asNonNegativeInt(parsedStreak)
      : countSubmissionStreak(submissions, doneToday ? anchor : anchor - 86400000);

    return { ok: true, doneToday, streakDays };
  } catch {
    return { ok: false };
  }
}

/** Duolingo public user endpoint; current streak endDate is a local calendar day. */
export async function checkDuolingo(username, nowMs = Date.now()) {
  const login = typeof username === "string" ? username.trim() : "";
  if (!login) return { ok: false };

  const today = localDateString(new Date(nowMs));
  try {
    const response = await fetchWithTimeout(
      `https://www.duolingo.com/2017-06-30/users?username=${encodeURIComponent(
        login
      )}&fields=streak,streakData`,
      {
        method: "GET",
        headers: { Accept: "application/json" },
        credentials: "omit"
      }
    );
    if (!response.ok) return { ok: false };

    const payload = await response.json();
    const user = Array.isArray(payload?.users) ? payload.users[0] : null;
    if (!user || typeof user !== "object") return { ok: false };

    const streakDays = asNonNegativeInt(user.streak);
    const endDate = user?.streakData?.currentStreak?.endDate;
    const doneToday = typeof endDate === "string" && endDate.slice(0, 10) === today;

    return { ok: true, doneToday, streakDays };
  } catch {
    return { ok: false };
  }
}

/** Codeforces recent submissions; local calendar days with >=1 submission count. */
export async function checkCodeforces(username, localDateStr) {
  const login = typeof username === "string" ? username.trim() : "";
  if (!login) return { ok: false };

  const today = /^\d{4}-\d{2}-\d{2}$/.test(localDateStr || "")
    ? localDateStr
    : localDateString();

  try {
    const response = await fetchWithTimeout(
      `https://codeforces.com/api/user.status?handle=${encodeURIComponent(login)}&from=1&count=100`,
      {
        method: "GET",
        headers: { Accept: "application/json" },
        credentials: "omit"
      }
    );
    if (!response.ok) return { ok: false };

    const payload = await response.json();
    if (payload?.status !== "OK" || !Array.isArray(payload.result)) return { ok: false };

    const activeDays = new Set();
    for (const submission of payload.result) {
      const seconds = Number(submission?.creationTimeSeconds);
      if (!Number.isFinite(seconds) || seconds <= 0) continue;
      const date = new Date(seconds * 1000);
      activeDays.add(localDateString(date));
    }

    if (activeDays.size === 0) return { ok: true, doneToday: false, streakDays: 0 };

    const doneToday = activeDays.has(today);
    let cursor = doneToday ? today : shiftDate(today, -1);
    let streakDays = 0;
    for (let i = 0; i < 4000; i += 1) {
      if (!activeDays.has(cursor)) break;
      streakDays += 1;
      cursor = shiftDate(cursor, -1);
    }

    return { ok: true, doneToday, streakDays };
  } catch {
    return { ok: false };
  }
}

/**
 * Dispatcher used by the worker.
 *
 * Custom streaks and blank usernames never touch the network. A manual check-in
 * for today always wins over a negative fetch result.
 */
export async function syncStreakItem(item, localDateStr, nowMs = Date.now()) {
  if (!item || typeof item !== "object") return item;
  const provider = typeof item.provider === "string" ? item.provider : "custom";
  const username = typeof item.username === "string" ? item.username.trim() : "";
  const today = /^\d{4}-\d{2}-\d{2}$/.test(localDateStr || "")
    ? localDateStr
    : localDateString(new Date(nowMs));

  if (provider === "custom" || !username) {
    return { ...item, lastSyncOk: true };
  }

  let result = { ok: false };
  if (provider === "github") result = await checkGitHub(username, today);
  else if (provider === "leetcode") result = await checkLeetCode(username, nowMs);
  else if (provider === "duolingo") result = await checkDuolingo(username, nowMs);
  else if (provider === "codeforces") result = await checkCodeforces(username, today);

  if (!result.ok) {
    return { ...item, lastSyncOk: false };
  }

  const manualToday = item.manualOverrideDate === today;
  const doneToday = manualToday ? true : Boolean(result.doneToday);
  return {
    ...item,
    doneToday,
    streakDays: Math.max(0, Math.round(Number(result.streakDays) || 0)),
    lastCompletedDate: doneToday ? today : item.lastCompletedDate || null,
    lastCheckedIso: new Date(nowMs).toISOString(),
    lastSyncOk: true
  };
}

export { localDateString, shiftDate };
