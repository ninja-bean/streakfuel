/**
 * Static build verification for StreakFuel v2.
 * Checks manifest wiring, file existence, PNG validity, CSP hygiene and the
 * MV3/stateless/privacy invariants called out by the build spec.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];
const notes = [];

function fail(message) {
  failures.push(message);
}

function pass(message) {
  notes.push(message);
}

function read(relativePath) {
  return readFileSync(join(root, relativePath), "utf8");
}

function requireFile(relativePath) {
  const absolute = join(root, relativePath);
  if (!existsSync(absolute)) {
    fail(`Missing file: ${relativePath}`);
    return false;
  }
  if (statSync(absolute).size <= 0) {
    fail(`Empty file: ${relativePath}`);
    return false;
  }
  return true;
}

let manifest;
try {
  manifest = JSON.parse(read("manifest.json"));
  pass("manifest.json parses as JSON");
} catch (error) {
  fail(`manifest.json is not valid JSON: ${error.message}`);
  process.exitCode = 1;
}

if (manifest) {
  if (manifest.manifest_version !== 3) fail("manifest_version must be 3");
  const permissions = manifest.permissions || [];
  for (const required of ["alarms", "storage", "notifications"]) {
    if (!permissions.includes(required)) fail(`Missing permission: ${required}`);
  }
  const hosts = manifest.host_permissions || [];
  for (const required of [
    "https://github.com/*",
    "https://leetcode.com/*",
    "https://www.duolingo.com/*",
    "https://codeforces.com/*"
  ]) {
    if (!hosts.includes(required)) fail(`Missing host permission: ${required}`);
  }
  if (manifest.background?.type !== "module") fail("background.type must be module");

  const declared = new Set();
  if (manifest.background?.service_worker) declared.add(manifest.background.service_worker);
  if (manifest.action?.default_popup) declared.add(manifest.action.default_popup);
  for (const path of Object.values(manifest.action?.default_icon || {})) declared.add(path);
  for (const path of Object.values(manifest.icons || {})) declared.add(path);
  for (const script of manifest.content_scripts || []) {
    for (const path of script.js || []) declared.add(path);
  }

  for (const relativePath of declared) {
    if (requireFile(relativePath)) pass(`Declared file exists: ${relativePath}`);
  }

  const contentMatches = JSON.stringify(manifest.content_scripts || []);
  for (const host of ["https://claude.ai/*", "https://gemini.google.com/*", "https://chatgpt.com/*"]) {
    if (!contentMatches.includes(host)) fail(`Missing content script match: ${host}`);
  }
  for (const script of manifest.content_scripts || []) {
    if (script.run_at !== "document_idle") fail("Content script run_at must be document_idle");
  }
}

// PNG structure + dimensions.
const expectedIcons = [
  ["icons/icon16.png", 16],
  ["icons/icon48.png", 48],
  ["icons/icon128.png", 128]
];
for (const [relativePath, size] of expectedIcons) {
  if (!requireFile(relativePath)) continue;
  const buffer = readFileSync(join(root, relativePath));
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const signatureOk = signature.every((byte, index) => buffer[index] === byte);
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (!signatureOk) fail(`${relativePath} is not a PNG`);
  if (width !== size || height !== size) fail(`${relativePath} is ${width}x${height}, expected ${size}x${size}`);
  if (signatureOk && width === size && height === size) pass(`${relativePath} is a valid ${size}x${size} PNG`);
}

// Popup CSP audit.
const popupHtml = read("popup/popup.html");
const scriptTags = [...popupHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
for (const [, attributes, body] of scriptTags) {
  if (!/\bsrc\s*=/i.test(attributes)) fail("popup.html contains an inline <script>");
  if (body.trim()) fail("popup.html contains inline script content");
}
if (scriptTags.length === 0) fail("popup.html is missing its module script tag");

const handlerPattern =
  /\son(?:click|change|input|submit|load|error|keydown|keyup|keypress|mousedown|mouseup|mouseover|focus|blur|toggle)\s*=/i;
if (handlerPattern.test(popupHtml)) fail("popup.html contains an inline on*= handler");
if (/javascript\s*:/i.test(popupHtml)) fail("popup.html contains a javascript: URL");
if (/<link[^>]+href=["']https?:/i.test(popupHtml)) fail("popup.html loads a remote stylesheet");
if (/<(script|img)[^>]+src=["']https?:/i.test(popupHtml)) fail("popup.html loads a remote asset");
pass("popup.html has no inline scripts or on*= handlers");

// MV3 scheduling/statelessness audit.
const background = read("background.js");
if (/\bset(?:Interval|Timeout)\s*\(/.test(background)) {
  fail("background.js uses setInterval/setTimeout for scheduling");
}
for (const listener of [
  "chrome.runtime.onInstalled.addListener",
  "chrome.runtime.onStartup.addListener",
  "chrome.alarms.onAlarm.addListener",
  "chrome.runtime.onMessage.addListener",
  "chrome.notifications.onClicked.addListener"
]) {
  if (!background.includes(listener)) fail(`Missing synchronous listener: ${listener}`);
}
if (!/periodInMinutes:\s*15/.test(background)) fail("sync-streaks alarm period missing");
if (!/periodInMinutes:\s*1/.test(background)) fail("tick-timers alarm period missing");
for (const messageType of [
  "GET_STATE",
  "SYNC_NOW",
  "AI_USAGE_DELTA",
  "TOGGLE_STREAK",
  "ADD_STREAK",
  "UPDATE_STREAK",
  "DELETE_STREAK",
  "UPDATE_AI_TRACKER",
  "ADD_AI_TRACKER",
  "DELETE_AI_TRACKER",
  "RESET_AI_WINDOW",
  "UPDATE_SETTINGS"
]) {
  if (!background.includes(`case "${messageType}"`)) fail(`background.js misses message: ${messageType}`);
}
if (!background.includes("rollExpiredAiWindows") || !background.includes("rollDailyStreaks")) {
  fail("background.js must roll AI windows and daily streaks");
}
pass("background.js registers listeners synchronously, uses alarms only and handles v2 messages");

// Worker/lib DOM audit (comments removed so prose cannot trip the check).
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

for (const relativePath of ["background.js", "lib/storage.js", "lib/fetchers.js", "lib/nudgeEngine.js"]) {
  const source = stripComments(read(relativePath));
  if (/\bnew\s+DOMParser\b/.test(source)) fail(`${relativePath} uses DOMParser`);
  if (/\b(?:window|document|localStorage)\s*[.[]/.test(source)) {
    fail(`${relativePath} references a DOM/browser global`);
  }
}
pass("worker and lib modules contain no DOM APIs");

// Storage schema + migration audit.
const storage = read("lib/storage.js");
if (!/SCHEMA_VERSION\s*=\s*2/.test(storage)) fail("storage.js must declare schema version 2");
if (!/migrateState/.test(storage)) fail("storage.js must export migrateState");
pass("storage.js declares schema v2 and migration");

// Fetcher coverage audit.
const fetchers = read("lib/fetchers.js");
for (const fetcher of ["checkGitHub", "checkLeetCode", "checkDuolingo", "checkCodeforces", "syncStreakItem"]) {
  if (!fetchers.includes(`export async function ${fetcher}`)) {
    fail(`fetchers.js missing export: ${fetcher}`);
  }
}
if (!fetchers.includes("AbortController")) fail("fetchers.js missing AbortController timeout");
pass("fetchers.js covers all providers and exposes the dispatcher");

// Content-script privacy audit.
const watcher = read("content/aiActivityWatcher.js");
for (const forbidden of ["fetch(", "XMLHttpRequest", "localStorage", "console.log", "promptText", "responseText"]) {
  if (watcher.includes(forbidden)) fail(`aiActivityWatcher.js references forbidden API: ${forbidden}`);
}
if (!watcher.includes('type: "AI_USAGE_DELTA"')) fail("aiActivityWatcher.js does not send AI_USAGE_DELTA");
if (!watcher.includes("tokensUsed")) fail("aiActivityWatcher.js does not send tokensUsed");
if (!watcher.includes("detectedResetEpochMs")) {
  fail("aiActivityWatcher.js does not send detectedResetEpochMs");
}
if (!watcher.includes("Math.ceil")) fail("aiActivityWatcher.js must estimate tokens with Math.ceil");
if (!watcher.includes("MIN_PROMPT_TOKENS = 50")) {
  fail("aiActivityWatcher.js must floor prompt estimates at 50");
}
if (!watcher.includes("Math.max(MIN_PROMPT_TOKENS")) {
  fail("aiActivityWatcher.js must apply the 50-token prompt floor");
}
if (!watcher.includes("MutationObserver")) fail("aiActivityWatcher.js must observe assistant responses");
if (!watcher.includes("2500")) fail("aiActivityWatcher.js must debounce streaming settles (~2.5s)");
pass("content watcher estimates tokens locally and sends only integer deltas");

if (failures.length > 0) {
  console.error("\nVERIFICATION FAILED");
  for (const failure of failures) console.error(`  ✗ ${failure}`);
  process.exitCode = 1;
} else {
  console.log("VERIFICATION PASSED");
  for (const note of notes) console.log(`  ✓ ${note}`);
}
