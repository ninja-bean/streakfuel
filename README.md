# StreakFuel

A zero-build, dependency-free Chrome extension (Manifest V3) that keeps daily
student/developer streaks alive and stops paid AI token windows from expiring
unused.

- Streaks: GitHub, LeetCode, Duolingo, Codeforces, plus any custom app.
- AI trackers: Claude, ChatGPT, Gemini and user-defined trackers.
- Badge + notifications driven by a strict four-state priority ladder:
  `token_waste` → `streak_danger` → `all_clear` → `normal`
- Local-first. No accounts, analytics, remote fonts, CDNs or bundled libraries.

## Load unpacked

1. Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**,
   and select this folder.
2. Pin StreakFuel. Open the popup and add public usernames for the apps you want
   to sync. Streaks without a username stay manual.
3. Check off a streak in the popup for a manual check-in, or click **Sync Now**
   (the background alarm also syncs every 15 minutes).
4. Open Claude, ChatGPT or Gemini and send a message. StreakFuel watches the page
   locally, estimates prompt/response tokens from length only, and starts that
   model's rolling window.
5. Open **Settings** to enable trackers, tune budgets/windows, and set the
   token-waste and streak-danger thresholds.

## Verify

```sh
node --test tests/nudgeEngine.test.js
node scripts/verify.mjs
```

Every `.js` and `.mjs` file is also checked with `node --check` as part of the
release pass.

## Architecture

```text
manifest.json                  MV3 wiring (module worker, alarms, notifications)
background.js                  Stateless worker: alarms, sync, badge, notifications
content/aiActivityWatcher.js   Length-only token estimator; sends AI_USAGE_DELTA
lib/storage.js                 Versioned chrome.storage.local schema + V1→V2 migration
lib/fetchers.js                Public GitHub/LeetCode/Duolingo/Codeforces checks
lib/nudgeEngine.js             Pure priority engine, token math, daily rollover
popup/                         360px Swiss-minimal dashboard (strict CSP)
tests/nudgeEngine.test.js      node:test coverage of states, rollover and migration
scripts/generate-icons.mjs     Zero-dependency supersampled PNG generator
scripts/verify.mjs             Manifest, asset, CSP, MV3 and privacy audit
```

## Data model

Everything lives in one `chrome.storage.local` snapshot:

```js
{
  schemaVersion: 2,
  aiTrackers: [{ id, label, hostPattern, enabled, windowMinutes,
                 tokenBudget, tokensUsed, resetAtEpochMs, lastUpdatedIso }],
  streaks:    [{ id, name, url, provider, username, streakDays, doneToday,
                 lastCompletedDate, manualOverrideDate, lastCheckedIso, lastSyncOk }],
  settings:   { wasteWarningMinutes, wasteMinUnusedPercent,
                streakDangerHour, notificationsEnabled },
  meta:       { lastNotifiedKey, lastNotifiedEpochMs }
}
```

The worker is disposable: every event reads state from storage, rolls expired AI
windows and stale daily streaks, performs its work, persists, and returns. All
listeners are registered synchronously at top level; scheduling uses
`chrome.alarms` only.

## Privacy

The content script reads only the *length* of composer/assistant text so it can
estimate tokens in memory. It never stores, logs or transmits prompts,
responses, page content or anything else. The only message it sends is:

```js
{ type: "AI_USAGE_DELTA", modelId, tokensUsed, detectedResetEpochMs }
```

All extension state stays in `chrome.storage.local`.
