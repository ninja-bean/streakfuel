# StreakFuel

A zero-build, dependency-free Chrome extension (Manifest V3) that pairs daily
student/developer streaks with rolling paid AI quota windows.

- Streaks: GitHub, LeetCode, Duolingo
- AI windows: Claude, Gemini, ChatGPT
- Badge + desktop nudges driven by a strict five-state priority ladder:
  `burn_soon` → `fuel_ready` → `danger` → `safe` → `idle`
- Local-first. No accounts, analytics, remote fonts, CDNs or bundled libraries.

## Load unpacked

1. Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**,
   and select this folder.
2. Pin StreakFuel. Open the popup, use the settings drawer to add usernames and
   pair each streak with an AI model, then **Save & Sync**.
3. Click **Sync Now** (or wait for the 15-minute alarm) to see live state. Open a
   Claude / Gemini / ChatGPT tab and send a message to start its rolling window;
   click a streak checkbox for a manual check-in.

## Verify

```sh
node scripts/generate-icons.mjs
node --test tests/nudgeEngine.test.js
node --check background.js
node scripts/verify.mjs
```

## Architecture

```text
manifest.json                 MV3 wiring (module worker, alarms, notifications)
background.js                 Stateless worker: alarms, fetch orchestration, badge, nudge
content/aiActivityWatcher.js  Send-gesture signal only (5s throttle, zero content reads)
lib/storage.js                Versioned chrome.storage.local wrapper + migration
lib/fetchers.js               Public GitHub/LeetCode/Duolingo checks with 6s timeouts
lib/nudgeEngine.js            Pure priority engine + timer math (no hidden clock)
popup/                        360px Swiss-minimal dashboard (strict CSP)
tests/nudgeEngine.test.js     node:test coverage of every state and transition
scripts/generate-icons.mjs    Zero-dependency supersampled PNG generator
scripts/verify.mjs            Manifest, asset, CSP, MV3 and privacy audit
```

## Privacy

The content script detects only *that* a send gesture happened. It never reads,
logs or transmits composer text, page content, prompts or responses. All state
stays in `chrome.storage.local`.
