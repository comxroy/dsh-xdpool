/**
 * Harden Raccoon (商汤小浣熊) against HTTP 429 bursts and risk-control bans
 * (code 200108 / 200109), aligned with the locally installed official desktop
 * client (@raccoon/office-desktop v1.2.9 + box-agent-acp v1.0.6).
 *
 * Root causes proved by reverse-engineering the official desktop client
 * (`app.asar` + `box-agent-acp.exe` PYZ bytecode) and inspecting DSH sessions:
 *
 *  1. Missing official client identity & session headers on `/chat/completions`:
 *     Stock `pack.js` sent only 6 bare headers with Node's default `User-Agent: node`
 *     and outdated `X-Client-Platform: desktop-windows`, omitting:
 *       - `User-Agent: AsyncOpenAI/Python 2.8.0` + `X-Stainless-*` SDK headers
 *       - `x-client-name: @raccoon/office-desktop`
 *       - `x-client-platform: desktop-windows-x64` (platform + arch)
 *       - `x-client-version: v1.2.9` (auto-detected from local `app.asar`)
 *       - `x-client-os-version`, `x-client-channel: official`, `x-client-device-id`
 *       - `X-RACCOON-Session-ID` (`acp-v1-<base64(uuid)>`, stable per session),
 *         `X-RACCOON-Turn-ID` (`<sid>-turn-<n>`), `X-RACCOON-Title: Box-Agent`,
 *         `X-RACCOON-Call-Kind` (`title` / `context_summary` for auxiliary calls)
 *       - Omitting `X-Org-Code` for personal accounts (`office_identity` empty / `personal`)
 *       - `stream_options: { include_usage: true }` in the streaming body
 *
 *  2. No per-account pacing or concurrency guard:
 *     DSH fires `session/title-llm-request` 5ms after main turns and fast tool
 *     loops can fire 14+ requests in 43s on one account. Spacing dispatches per
 *     account (`DSH_RACCOON_MIN_INTERVAL_MS`, default 1500ms + jitter) and capping
 *     per-account concurrency (`DSH_RACCOON_MAX_CONCURRENCY`, default 2) prevents
 *     burst collisions without adding delay to normal multi-second tool steps.
 *
 *  3. No gateway error classification, backoff retry, or multi-account failover:
 *     Official `box-agent-acp` recognises `(200103, 200108, 200109, 200110)` on
 *     HTTP 429, absorbs transient 429s with exponential backoff, and explicitly
 *     disables retries on `200109` (multi-hour unofficial-client ban).
 *     Stock `RaccoonAdapter.stream()`:
 *       - threw `RATE_LIMIT` immediately on every 429 (including `200108`/`200109`),
 *         causing DSH's host retry loop to hammer a risk-flagged account 5x in 18s;
 *       - never rotated to other healthy accounts in `accountPool`;
 *       - refreshed the wrong account on 401 and refreshed needlessly on non-auth 403.
 *
 * Idempotent: re-running detects `[xdpool-local] RACCOON_CLIENT_HARDENING` and stops.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const PACK = join(ROOT, 'vendor', 'channel-pack', 'pack.js')
const MARKER = '[xdpool-local] RACCOON_CLIENT_HARDENING'

const raw = readFileSync(PACK, 'utf8')
const eol = raw.includes('\r\n') ? '\r\n' : '\n'
let text = raw.replaceAll('\r\n', '\n')

if (text.includes(MARKER)) {
  console.log('already patched — nothing to do')
  process.exit(0)
}

/** Replace `old` with `new`, insisting it occurs exactly once. */
function replaceOnce(old, next, label) {
  const at = text.indexOf(old)
  if (at === -1) throw new Error(`${label}: anchor not found — pack layout changed`)
  if (text.indexOf(old, at + 1) !== -1) throw new Error(`${label}: anchor is not unique — pack layout changed`)
  text = text.slice(0, at) + next + text.slice(at + old.length)
  console.log(`patched ${label}`)
}

// ---------------------------------------------------------------------------
// 1. Imports needed by Raccoon local-client detection & session hashing.
// ---------------------------------------------------------------------------
replaceOnce(
  `// vendor/channel-pack/src/raccoon.ts
import { createCipheriv, randomBytes as randomBytes2 } from "node:crypto";
var RACCOON_API_BASE = "https://xiaohuanxiong.com";`,
  `// vendor/channel-pack/src/raccoon.ts
import { createCipheriv, createHash as raccoonCreateHash, randomBytes as randomBytes2, randomUUID as raccoonRandomUUID } from "node:crypto";
import { closeSync as raccoonCloseSync, openSync as raccoonOpenSync, readFileSync as raccoonReadFileSync, readSync as raccoonReadSync } from "node:fs";
import { homedir as raccoonHomedir, release as raccoonOsRelease } from "node:os";
import { join as raccoonPathJoin } from "node:path";
var RACCOON_API_BASE = "https://xiaohuanxiong.com";`,
  'raccoon.ts imports',
)

// ---------------------------------------------------------------------------
// 2. Replace raccoonHeaders + add official v1.2.9 identity, session affinity,
//    error classifier (200103/200108/200109/200110), cooldowns, and pacer.
// ---------------------------------------------------------------------------
replaceOnce(
  `function raccoonHeaders(credential, opts = {}) {
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    Authorization: \`Bearer \${credential.access_token}\`,
    // 个人账号为空串；客户端总是发送该头
    "X-Org-Code": credential.office_identity ?? "",
    "X-Raccoon-Language": "zh"
  };
  if (opts.platform !== void 0 && opts.platform.length > 0) {
    headers["X-Client-Platform"] = opts.platform;
  }
  if (opts.version !== void 0 && opts.version.length > 0) {
    headers["X-Client-Version"] = opts.version;
  }
  if (credential.device_id !== void 0 && credential.device_id.length > 0) {
    headers["X-Client-Device-ID"] = credential.device_id;
  }
  return headers;
}`,
  `// ${MARKER}
var RACCOON_DEFAULT_DESKTOP_VERSION = "1.2.9";
var RACCOON_OPENAI_SDK_VERSION = "2.8.0";
var RACCOON_PYTHON_RUNTIME_VERSION = "3.12.10";
var RACCOON_SESSION_KEY_SCHEME = "dsh-raccoon-session-id/v1";
var RACCOON_RISK_SOFT_COOLDOWN_MS = 15 * 60 * 1e3;
var RACCOON_RISK_HARD_COOLDOWN_MS = 2 * 60 * 60 * 1e3;
var RACCOON_RATE_LIMIT_ROTATE_COOLDOWN_MS = 30 * 1e3;
var RACCOON_QUOTA_COOLDOWN_MS = 10 * 60 * 1e3;
var RACCOON_AUTH_COOLDOWN_MS = 5 * 60 * 1e3;
var RACCOON_429_MIN_RETRY_MS = 2e3;
var RACCOON_429_MAX_RETRY_MS = 45e3;
var RACCOON_ACCOUNT_COOLDOWNS = /* @__PURE__ */ new Map();
var _raccoonInstalledVersionCache;
var _raccoonInstalledDeviceIdCache;
function raccoonNonEmptyEnv(name2) {
  const raw = process.env[name2];
  return typeof raw === "string" ? raw.trim() : "";
}
function raccoonPositiveIntEnv(name2, fallback, allowZero = false) {
  const raw = raccoonNonEmptyEnv(name2);
  if (raw.length === 0) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  if (allowZero && n === 0) return 0;
  return n > 0 ? Math.floor(n) : fallback;
}
function raccoonNormalizeSemver(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().replace(/^v/i, "");
  return /^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$/.test(trimmed) ? trimmed : "";
}
function readInstalledRaccoonDesktopVersion() {
  const envVer = raccoonNormalizeSemver(raccoonNonEmptyEnv("DSH_RACCOON_CLIENT_VERSION"));
  if (envVer.length > 0) return envVer;
  if (_raccoonInstalledVersionCache !== void 0) return _raccoonInstalledVersionCache;
  let detected = "";
  const candidates = process.platform === "win32" ? [
    raccoonPathJoin(process.env.ProgramFiles || "C:\\\\Program Files", "@raccoonoffice-desktop", "resources", "app.asar"),
    raccoonPathJoin(process.env.LOCALAPPDATA || "", "Programs", "@raccoonoffice-desktop", "resources", "app.asar")
  ] : process.platform === "darwin" ? [
    "/Applications/Raccoon.app/Contents/Resources/app.asar",
    "/Applications/商汤小浣熊.app/Contents/Resources/app.asar"
  ] : [];
  for (const asarPath of candidates) {
    if (!asarPath) continue;
    let fd;
    try {
      fd = raccoonOpenSync(asarPath, "r");
      const hdr = Buffer.alloc(16);
      if (raccoonReadSync(fd, hdr, 0, 16, 0) < 16) continue;
      const headerSize = hdr.readUInt32LE(4);
      const jsonLen = hdr.readUInt32LE(12);
      if (jsonLen <= 0 || jsonLen > 16 * 1024 * 1024) continue;
      const jsonBuf = Buffer.alloc(jsonLen);
      if (raccoonReadSync(fd, jsonBuf, 0, jsonLen, 16) < jsonLen) continue;
      const meta = JSON.parse(jsonBuf.toString("utf8"));
      const pkgEntry = meta?.files?.["package.json"];
      if (!pkgEntry || typeof pkgEntry.size !== "number" || pkgEntry.size <= 0 || pkgEntry.size > 65536) continue;
      const baseOffset = 8 + headerSize;
      const pkgBuf = Buffer.alloc(pkgEntry.size);
      if (raccoonReadSync(fd, pkgBuf, 0, pkgEntry.size, baseOffset + Number(pkgEntry.offset)) < pkgEntry.size) continue;
      const pkg = JSON.parse(pkgBuf.toString("utf8"));
      const parsed = raccoonNormalizeSemver(pkg?.version);
      if (parsed.length > 0) {
        detected = parsed;
        break;
      }
    } catch {
    } finally {
      if (fd !== void 0) {
        try {
          raccoonCloseSync(fd);
        } catch {
        }
      }
    }
  }
  _raccoonInstalledVersionCache = detected || RACCOON_DEFAULT_DESKTOP_VERSION;
  return _raccoonInstalledVersionCache;
}
function readInstalledRaccoonDeviceId() {
  const envId = raccoonNonEmptyEnv("DSH_RACCOON_DEVICE_ID");
  if (envId.length > 0) return envId;
  if (_raccoonInstalledDeviceIdCache !== void 0) return _raccoonInstalledDeviceIdCache;
  let detected = "";
  const appDataDir = process.platform === "win32" ? process.env.APPDATA || raccoonPathJoin(raccoonHomedir(), "AppData", "Roaming") : process.platform === "darwin" ? raccoonPathJoin(raccoonHomedir(), "Library", "Application Support") : process.env.XDG_CONFIG_HOME || raccoonPathJoin(raccoonHomedir(), ".config");
  const identityPath = raccoonPathJoin(appDataDir, "office-raccoon", "desktop-device-identity.json");
  try {
    const parsed = JSON.parse(raccoonReadFileSync(identityPath, "utf8"));
    if (typeof parsed?.clientDeviceId === "string" && /^[\x21-\x7e]{8,128}$/.test(parsed.clientDeviceId.trim())) {
      detected = parsed.clientDeviceId.trim();
    }
  } catch {
  }
  _raccoonInstalledDeviceIdCache = detected;
  return _raccoonInstalledDeviceIdCache;
}
function raccoonWebPlatform() {
  if (process.platform === "darwin") return "desktop-macos";
  if (process.platform === "linux") return "desktop-linux";
  return "desktop-windows";
}
function raccoonDesktopPlatform() {
  const osName = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : process.platform === "linux" ? "linux" : "unknown";
  const archName = process.arch === "ia32" ? "x86" : process.arch === "x64" || process.arch === "arm" || process.arch === "arm64" ? process.arch : "unknown";
  return \`desktop-\${osName}-\${archName}\`;
}
function raccoonStainlessOs() {
  if (process.platform === "darwin") return "MacOS";
  if (process.platform === "linux") return "Linux";
  if (process.platform === "win32") return "Windows";
  return "Unknown";
}
function raccoonStainlessArch() {
  if (process.arch === "arm64") return "arm64";
  if (process.arch === "ia32") return "x32";
  if (process.arch === "x64") return "x64";
  return "unknown";
}
function raccoonClientVersionBare(product) {
  const detected = readInstalledRaccoonDesktopVersion();
  if (detected.length > 0) return detected;
  const fallback = raccoonNormalizeSemver(product?.clientVersion ?? "");
  return fallback || RACCOON_DEFAULT_DESKTOP_VERSION;
}
function raccoonClientVersionWithV(product) {
  return \`v\${raccoonClientVersionBare(product)}\`;
}
function raccoonOrgCode(credential) {
  const raw = typeof credential?.office_identity === "string" ? credential.office_identity.trim() : "";
  if (raw.length === 0 || raw === "personal") return "";
  if (!/^[\x20-\x7e]{1,256}$/.test(raw)) return "";
  return raw;
}
function raccoonDeviceIdFor(credential) {
  const fromCred = typeof credential?.device_id === "string" ? credential.device_id.trim() : "";
  if (fromCred.length > 0) return fromCred;
  return readInstalledRaccoonDeviceId();
}
function raccoonFormatUuidV4FromHex(hex) {
  const chars = hex.slice(0, 32).split("");
  chars[12] = "4";
  chars[16] = ["8", "9", "a", "b"][Number.parseInt(chars[16] ?? "0", 16) % 4];
  return \`\${chars.slice(0, 8).join("")}-\${chars.slice(8, 12).join("")}-\${chars.slice(12, 16).join("")}-\${chars.slice(16, 20).join("")}-\${chars.slice(20, 32).join("")}\`;
}
function raccoonUuidFromSeed(seed) {
  return raccoonFormatUuidV4FromHex(raccoonCreateHash("sha256").update(seed).digest("hex"));
}
function raccoonContentDigestText(content) {
  if (typeof content === "string") return content.slice(0, 2048);
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === "string") parts.push(part);
      else if (part && typeof part === "object") {
        if (typeof part.text === "string") parts.push(part.text);
        else if (part.type === "image_url" && typeof part.image_url?.url === "string") parts.push(part.image_url.url.slice(0, 128));
      }
    }
    return parts.join("\\n").slice(0, 2048);
  }
  return "";
}
function deriveRaccoonAcpSessionId(options, wireMessages) {
  let uuid = "";
  const rawSid = typeof options?.sessionId === "string" ? options.sessionId.trim() : "";
  if (rawSid.length > 0) {
    uuid = raccoonUuidFromSeed(\`\${RACCOON_SESSION_KEY_SCHEME}\\0sid\\0\${rawSid}\`);
  } else if (Array.isArray(wireMessages) && wireMessages.length > 0) {
    let sysText = "";
    let firstUser = "";
    for (const msg of wireMessages) {
      if (!msg || typeof msg !== "object") continue;
      if (msg.role === "system" && sysText.length === 0) sysText = raccoonContentDigestText(msg.content);
      if (msg.role === "user" && firstUser.length === 0) firstUser = raccoonContentDigestText(msg.content);
      if (sysText.length > 0 && firstUser.length > 0) break;
    }
    if (sysText.length > 0 || firstUser.length > 0) {
      const tuple = JSON.stringify([RACCOON_SESSION_KEY_SCHEME, "prefix", String(options?.model ?? ""), sysText, firstUser]);
      uuid = raccoonUuidFromSeed(tuple);
    }
  }
  if (uuid.length === 0) uuid = raccoonRandomUUID();
  return \`acp-v1-\${Buffer.from(uuid, "utf8").toString("base64")}\`;
}
function deriveRaccoonTurnId(acpSessionId, wireMessages) {
  let userTurns = 0;
  if (Array.isArray(wireMessages)) {
    for (const msg of wireMessages) {
      if (msg && typeof msg === "object" && msg.role === "user") userTurns += 1;
    }
  }
  return \`\${acpSessionId}-turn-\${Math.max(1, userTurns)}\`;
}
function raccoonCallKind(purpose) {
  if (purpose === "session-title") return "title";
  if (purpose === "compaction") return "context_summary";
  return "";
}
function buildRaccoonChatHeaders(credential, product, opts = {}) {
  const retryCount = typeof opts.retryCount === "number" && Number.isFinite(opts.retryCount) && opts.retryCount >= 0 ? Math.floor(opts.retryCount) : 0;
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    Authorization: \`Bearer \${credential?.access_token ?? ""}\`,
    "User-Agent": \`AsyncOpenAI/Python \${RACCOON_OPENAI_SDK_VERSION}\`,
    "X-Stainless-Lang": "python",
    "X-Stainless-Package-Version": RACCOON_OPENAI_SDK_VERSION,
    "X-Stainless-OS": raccoonStainlessOs(),
    "X-Stainless-Arch": raccoonStainlessArch(),
    "X-Stainless-Runtime": "CPython",
    "X-Stainless-Runtime-Version": RACCOON_PYTHON_RUNTIME_VERSION,
    "X-Stainless-Async": "async:asyncio",
    "X-Stainless-Retry-Count": String(retryCount),
    "X-Stainless-Read-Timeout": "600.0",
    "x-client-name": "@raccoon/office-desktop",
    "x-client-platform": raccoonDesktopPlatform(),
    "x-client-version": raccoonClientVersionWithV(product),
    "x-client-os-version": String(raccoonOsRelease() || "").trim() || "10.0.0",
    "x-client-channel": "official"
  };
  const deviceId = raccoonDeviceIdFor(credential);
  if (deviceId.length > 0) headers["x-client-device-id"] = deviceId;
  const orgCode = raccoonOrgCode(credential);
  if (orgCode.length > 0) headers["X-Org-Code"] = orgCode;
  if (typeof opts.sessionId === "string" && opts.sessionId.length > 0) {
    headers["X-RACCOON-Session-ID"] = opts.sessionId;
  }
  if (typeof opts.turnId === "string" && opts.turnId.length > 0) {
    headers["X-RACCOON-Turn-ID"] = opts.turnId;
  }
  headers["X-RACCOON-Title"] = typeof opts.title === "string" && opts.title.length > 0 ? opts.title : "Box-Agent";
  if (typeof opts.callKind === "string" && opts.callKind.length > 0) {
    headers["X-RACCOON-Call-Kind"] = opts.callKind;
  }
  return headers;
}
function raccoonHeaders(credential, opts = {}) {
  const version = raccoonNormalizeSemver(opts.version ?? "") || raccoonClientVersionBare();
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    Authorization: \`Bearer \${credential.access_token}\`,
    "User-Agent": \`Raccoon Work/\${version} (\${raccoonStainlessOs()})\`,
    "X-Client-Name": "raccoon-work",
    "X-Client-Platform": opts.platform && opts.platform.length > 0 ? opts.platform : raccoonWebPlatform(),
    "X-Client-Version": version,
    "X-Client-Page": opts.page && opts.page.length > 0 ? opts.page : "background",
    "X-Raccoon-Language": "zh"
  };
  const orgCode = raccoonOrgCode(credential);
  if (orgCode.length > 0) headers["X-Org-Code"] = orgCode;
  const deviceId = raccoonDeviceIdFor(credential);
  if (deviceId.length > 0) headers["X-Client-Device-ID"] = deviceId;
  return headers;
}
function parseRaccoonGatewayError(status, bodyText, responseHeaders) {
  const retryAfterMs = retryAfterMsFromResponse(responseHeaders);
  let bizCode;
  let detail = "";
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const node = parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error) ? parsed.error : parsed;
    const rawCode = node.code ?? parsed.code;
    if (typeof rawCode === "number" && Number.isSafeInteger(rawCode)) bizCode = rawCode;
    else if (typeof rawCode === "string" && /^\\d+$/.test(rawCode.trim())) bizCode = Number(rawCode.trim());
    const candidates = [node.details, parsed.details, node.message, parsed.message];
    for (const item of candidates) {
      if (typeof item === "string" && item.trim().length > 0 && item.trim() !== "limiter_request_error") {
        detail = item.trim();
        break;
      }
    }
  }
  if (detail.length === 0) detail = errorDetail4(bodyText);
  const combined = \`\${detail} \${bodyText}\`;
  if (bizCode === 200109 || /非官方客户端|几小时后自动解除/u.test(combined)) {
    return {
      kind: "risk_hard_ban",
      bizCode: bizCode ?? 200109,
      detail,
      retryAfterMs,
      cooldownMs: Math.max(retryAfterMs ?? 0, RACCOON_RISK_HARD_COOLDOWN_MS)
    };
  }
  if (bizCode === 200108 || /存在异常调用|模型调用功能已暂时受限/u.test(combined)) {
    return {
      kind: "risk_soft_ban",
      bizCode: bizCode ?? 200108,
      detail,
      retryAfterMs,
      cooldownMs: Math.max(retryAfterMs ?? 0, RACCOON_RISK_SOFT_COOLDOWN_MS)
    };
  }
  if (status === 402 || bizCode === 1000007 || /insufficient_points|insufficient_quota|积分不足|余额不足/iu.test(combined)) {
    return {
      kind: "quota",
      bizCode,
      detail,
      retryAfterMs,
      cooldownMs: Math.max(retryAfterMs ?? 0, RACCOON_QUOTA_COOLDOWN_MS)
    };
  }
  if (status === 401 || bizCode === 200003 || bizCode === 200009 || /authorization_verify_error/i.test(combined)) {
    return {
      kind: "auth",
      bizCode,
      detail,
      retryAfterMs,
      cooldownMs: RACCOON_AUTH_COOLDOWN_MS
    };
  }
  if (status === 429 || bizCode === 200103 || bizCode === 200110) {
    return {
      kind: "rate_limit",
      bizCode,
      detail,
      retryAfterMs,
      cooldownMs: Math.max(retryAfterMs ?? 0, RACCOON_RATE_LIMIT_ROTATE_COOLDOWN_MS)
    };
  }
  if (status === 403) {
    return { kind: "permission", bizCode, detail, retryAfterMs, cooldownMs: 0 };
  }
  return { kind: "other", bizCode, detail, retryAfterMs, cooldownMs: 0 };
}
function markRaccoonAccountCooldown(accountId, untilMs, kind, detail) {
  if (!accountId || !Number.isFinite(untilMs) || untilMs <= Date.now()) return;
  const prev = RACCOON_ACCOUNT_COOLDOWNS.get(accountId);
  if (prev !== void 0 && prev.untilMs >= untilMs) return;
  RACCOON_ACCOUNT_COOLDOWNS.set(accountId, { untilMs, kind, detail });
}
function getRaccoonAccountCooldown(accountId, nowMs = Date.now()) {
  if (!accountId) return void 0;
  const entry = RACCOON_ACCOUNT_COOLDOWNS.get(accountId);
  if (entry === void 0) return void 0;
  if (entry.untilMs <= nowMs) {
    RACCOON_ACCOUNT_COOLDOWNS.delete(accountId);
    return void 0;
  }
  return entry;
}
function activeRaccoonExcludedIds(nowMs = Date.now()) {
  const excluded = /* @__PURE__ */ new Set();
  for (const [id, entry] of RACCOON_ACCOUNT_COOLDOWNS) {
    if (entry.untilMs <= nowMs) RACCOON_ACCOUNT_COOLDOWNS.delete(id);
    else excluded.add(id);
  }
  return excluded;
}
function raccoonSleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" }));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}
var RaccoonAccountPacer = class {
  states = /* @__PURE__ */ new Map();
  getState(key) {
    let state = this.states.get(key);
    if (state === void 0) {
      state = { active: 0, lastDispatchMs: 0, waiters: [], chain: Promise.resolve() };
      this.states.set(key, state);
    }
    return state;
  }
  async acquire(key, signal, opts = {}) {
    const minIntervalMs = opts.minIntervalMs ?? raccoonPositiveIntEnv("DSH_RACCOON_MIN_INTERVAL_MS", 1500, true);
    const maxConcurrency = opts.maxConcurrency ?? raccoonPositiveIntEnv("DSH_RACCOON_MAX_CONCURRENCY", 2, false);
    const jitterMaxMs = opts.jitterMaxMs ?? (minIntervalMs > 0 ? Math.min(350, Math.floor(minIntervalMs * 0.25)) : 0);
    const state = this.getState(key);
    if (state.active >= maxConcurrency) {
      await new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" }));
          return;
        }
        const entry = {
          resolve: () => {
            signal?.removeEventListener?.("abort", onAbort);
            resolve();
          }
        };
        const onAbort = () => {
          const idx = state.waiters.indexOf(entry);
          if (idx >= 0) state.waiters.splice(idx, 1);
          reject(signal.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" }));
        };
        state.waiters.push(entry);
        signal?.addEventListener?.("abort", onAbort, { once: true });
      });
    }
    state.active += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      state.active = Math.max(0, state.active - 1);
      const next = state.waiters.shift();
      if (next !== void 0) next.resolve();
    };
    try {
      if (minIntervalMs > 0) {
        const myTurn = state.chain.catch(() => {
        }).then(async () => {
          const now = Date.now();
          const jitter = jitterMaxMs > 0 ? Math.floor(Math.random() * jitterMaxMs) : 0;
          const waitMs = state.lastDispatchMs + minIntervalMs + jitter - now;
          if (waitMs > 0) await raccoonSleepAbortable(waitMs, signal);
          state.lastDispatchMs = Date.now();
        });
        state.chain = myTurn.catch(() => {
        });
        await myTurn;
      }
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }
};
var RACCOON_PACER = new RaccoonAccountPacer();`,
  'raccoonHeaders & hardening helpers',
)

// ---------------------------------------------------------------------------
// 3. Bump RACCOON default desktop version metadata to 1.2.9.
// ---------------------------------------------------------------------------
replaceOnce(
  `  userAgent: "Raccoon Work/1.0.35 (Windows)",
  clientPlatform: "desktop-windows",
  clientVersion: "v1.0.35",`,
  `  userAgent: "Raccoon Work/1.2.9 (Windows)",
  clientPlatform: "desktop-windows",
  clientVersion: "v1.2.9",`,
  'RACCOON product version metadata',
)

// ---------------------------------------------------------------------------
// 4. Upgrade RaccoonAdapter.stream(): official headers, stream_options,
//    per-account pacing, 200108/200109 risk protection, calm 429 backoff,
//    and multi-account failover + cooldown.
// ---------------------------------------------------------------------------
replaceOnce(
  `    let credential = await this.options.resolveCredential(options.model);
    if (credential === void 0 || isRaccoonExpired(credential)) {
      await this.options.refresh();
      credential = await this.options.resolveCredential(options.model);
    }
    if (credential === void 0 || credential.access_token.length === 0) {
      throw new LlmError11("raccoon: no usable credential; log in first", "MISSING_CREDENTIAL");
    }
    const messages = serializeMessages4(options.messages, imageUrls);
    const wireMessages = options.system !== void 0 && options.system.length > 0 ? [{ role: "system", content: options.system }, ...messages] : messages;
    const thinking = raccoonThinkingExtraBody(options.reasoningEffort);
    // [xdpool-local] RACCOON_THINKING_LEVELS 档位走**顶层** \`raccoon_thinking_level\`（实测：合法值 200、
    // 非法值 400 "param raccoon_thinking_level invalid"；放 extra_body 里则
    // 合法非法都被拒，位置不对）。
    const thinkingLevel = raccoonThinkingLevelField(options.reasoningEffort);
    const buildBody = () => JSON.stringify({
      model: options.model,
      messages: wireMessages,
      stream: true,
      ...options.maxTokens !== void 0 ? { max_tokens: options.maxTokens } : {},
      ...options.temperature !== void 0 ? { temperature: options.temperature } : {},
      ...options.stop !== void 0 && options.stop.length > 0 ? { stop: options.stop } : {},
      // ⚠️ tools 必须真的下发到请求体**顶层**：Qoder/TRAE 都因漏发而让模型
      // 在正文里臆造 XML 工具调用，harness 认不出 → 任务终止。
      ...options.tools !== void 0 && options.tools.length > 0 ? {
        // DSH 内部形状是 {name,description,parameters}；个别宿主直接递 OpenAI 形状
        // {type,function:{...}}，那时 tool.description 是 undefined，.length 会抛
        // TypeError → 502（issue #234）。两种都认。
        tools: options.tools.map((tool) => {
          const fn = tool.function ?? tool
          return {
            type: "function",
            function: {
              name: fn.name,
              ...fn.description?.length > 0 ? { description: fn.description } : {},
              ...fn.parameters === void 0 ? {} : { parameters: fn.parameters }
            }
          }
        })
      } : {},
      // 思考开关（开 / 关）。⚠️ **必须在 \`extra_body\` 内** —— 实测放顶层会被忽略
      //（连非法值都不报错）。不传档位时不发该字段，保持服务端默认（= 开）。
      ...thinking !== void 0 ? { extra_body: thinking } : {},
      // [xdpool-local] RACCOON_THINKING_LEVELS 思考档位 level_1..level_5：与开关相反，**必须**在顶层。
      ...thinkingLevel !== void 0 ? thinkingLevel : {}
    });
    const headers = () => ({
      Accept: "text/event-stream",
      "Content-Type": "application/json",
      Authorization: \`Bearer \${credential?.access_token ?? ""}\`,
      "X-Org-Code": credential?.office_identity ?? "",
      "X-Raccoon-Language": "zh",
      "X-Client-Platform": this.product.clientPlatform
    });
    const send = async () => {
      try {
        return await this.fetchImpl(
          \`\${this.product.apiBase}\${this.product.llmApiPrefix}/chat/completions\`,
          {
            method: "POST",
            headers: headers(),
            body: buildBody(),
            signal: options.signal
          }
        );
      } catch (error) {
        if (options.signal?.aborted) throw error;
        if (isTransportError4(error)) {
          throw new LlmError11(
            \`raccoon: transport error: \${error instanceof Error ? error.message : String(error)}\`,
            "TRANSPORT",
            { cause: error }
          );
        }
        throw error;
      }
    };
    let response = await send();
    if (response.status === 401 || response.status === 403) {
      await this.options.refresh();
      const refreshed = await this.options.resolveCredential(options.model);
      if (refreshed === void 0 || refreshed.access_token.length === 0) {
        throw new LlmError11("raccoon: credential expired and refresh failed", "AUTH", { status: response.status });
      }
      credential = refreshed;
      response = await send();
    }
    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new LlmError11(\`raccoon: \${errorDetail4(errorText)}\`, httpErrorCode4(response.status), { status: response.status });
    }
    yield* consumeOpenAiSse(response, { signal: options.signal }, {
      label: "raccoon",
      firstTokenTimeoutMs: resolveFirstTokenTimeoutMs8(),
      chunkTimeoutMs: resolveChunkTimeoutMs8(),
      ...options.maxTokens === void 0 ? {} : { maxTokens: options.maxTokens }
    });`,
  `    const messages = serializeMessages4(options.messages, imageUrls);
    const wireMessages = options.system !== void 0 && options.system.length > 0 ? [{ role: "system", content: options.system }, ...messages] : messages;
    const thinking = raccoonThinkingExtraBody(options.reasoningEffort);
    // [xdpool-local] RACCOON_THINKING_LEVELS 档位走**顶层** \`raccoon_thinking_level\`（实测：合法值 200、
    // 非法值 400 "param raccoon_thinking_level invalid"；放 extra_body 里则
    // 合法非法都被拒，位置不对）。
    const thinkingLevel = raccoonThinkingLevelField(options.reasoningEffort);
    const bodyJson = JSON.stringify({
      model: options.model,
      messages: wireMessages,
      stream: true,
      stream_options: { include_usage: true },
      ...options.maxTokens !== void 0 ? { max_tokens: options.maxTokens } : {},
      ...options.temperature !== void 0 ? { temperature: options.temperature } : {},
      ...options.stop !== void 0 && options.stop.length > 0 ? { stop: options.stop } : {},
      // ⚠️ tools 必须真的下发到请求体**顶层**：Qoder/TRAE 都因漏发而让模型
      // 在正文里臆造 XML 工具调用，harness 认不出 → 任务终止。
      ...options.tools !== void 0 && options.tools.length > 0 ? {
        // DSH 内部形状是 {name,description,parameters}；个别宿主直接递 OpenAI 形状
        // {type,function:{...}}，那时 tool.description 是 undefined，.length 会抛
        // TypeError → 502（issue #234）。两种都认。
        tools: options.tools.map((tool) => {
          const fn = tool.function ?? tool;
          return {
            type: "function",
            function: {
              name: fn.name,
              ...fn.description?.length > 0 ? { description: fn.description } : {},
              ...fn.parameters === void 0 ? {} : { parameters: fn.parameters }
            }
          };
        })
      } : {},
      // 思考开关（开 / 关）。⚠️ **必须在 \`extra_body\` 内** —— 实测放顶层会被忽略
      //（连非法值都不报错）。不传档位时不发该字段，保持服务端默认（= 开）。
      ...thinking !== void 0 ? { extra_body: thinking } : {},
      // [xdpool-local] RACCOON_THINKING_LEVELS 思考档位 level_1..level_5：与开关相反，**必须**在顶层。
      ...thinkingLevel !== void 0 ? thinkingLevel : {}
    });
    const acpSessionId = deriveRaccoonAcpSessionId(options, wireMessages);
    const turnId = deriveRaccoonTurnId(acpSessionId, wireMessages);
    const callKind = raccoonCallKind(options.purpose);
    const pool = this.options.accountPool;
    const tried = /* @__PURE__ */ new Set();
    const pickNextCandidate = async () => {
      if (pool !== void 0) {
        const excluded = activeRaccoonExcludedIds();
        for (const id of tried) excluded.add(id);
        const picked = await pool.getAvailableAccount(this.product.id, options.model, excluded);
        if (picked !== null && picked !== void 0 && typeof picked.credential?.access_token === "string") {
          this.options.onAccountSelected?.(picked.entry.id);
          return { entry: picked.entry, credential: picked.credential, pooled: true };
        }
        if (tried.size === 0) {
          let enabledEntries = [];
          try {
            enabledEntries = (await pool.listAccounts(this.product.id)).filter((a) => a.enabled);
          } catch {
          }
          if (enabledEntries.length > 0) {
            let earliestUntil = Number.POSITIVE_INFINITY;
            let riskKind = "";
            let riskDetail = "";
            const nowMs = Date.now();
            for (const entry2 of enabledEntries) {
              const mem = getRaccoonAccountCooldown(entry2.id, nowMs);
              const persisted = entry2.modelRateLimits?.[options.model] ?? 0;
              const until = Math.max(mem?.untilMs ?? 0, persisted);
              if (until > nowMs && until < earliestUntil) {
                earliestUntil = until;
                if (mem?.kind) {
                  riskKind = mem.kind;
                  riskDetail = mem.detail ?? "";
                }
              }
            }
            if (Number.isFinite(earliestUntil) && earliestUntil > nowMs) {
              const waitSec = Math.max(1, Math.ceil((earliestUntil - nowMs) / 1e3));
              const waitText = waitSec >= 120 ? \`约 \${Math.ceil(waitSec / 60)} 分钟\` : \`约 \${waitSec} 秒\`;
              const errCode = riskKind === "risk_hard_ban" ? "PERMISSION_DENIED" : "QUOTA_EXCEEDED";
              const suffix = riskDetail.length > 0 ? \`（\${riskDetail}）\` : "";
              throw new LlmError11(
                \`raccoon: 所有已启用的 Raccoon 账号均处于风控/限流冷却中（最早 \${waitText} 后恢复）\${suffix}，已暂停请求以避免触发更长封禁\`,
                errCode,
                { status: 429 }
              );
            }
          }
        }
        if (tried.size > 0) return void 0;
      }
      if (tried.has("__single__")) return void 0;
      const resolved = await this.options.resolveCredential(options.model);
      if (resolved === void 0 || resolved.access_token.length === 0) return void 0;
      return { entry: void 0, credential: resolved, pooled: false };
    };
    const refreshCandidate = async (candidate) => {
      if (candidate.pooled && candidate.entry !== void 0 && this.options.refreshAccount !== void 0) {
        await this.options.refreshAccount(candidate.entry);
        const reloaded = await pool.getAvailableAccount(this.product.id, "", /* @__PURE__ */ new Set());
        if (reloaded !== null && reloaded !== void 0 && reloaded.entry.id === candidate.entry.id && typeof reloaded.credential?.access_token === "string") {
          candidate.credential = reloaded.credential;
          return true;
        }
        const accounts = await pool.listAccounts(this.product.id).catch(() => []);
        const target = accounts.find((a) => a.id === candidate.entry.id);
        if (target !== void 0) {
          const skip = new Set(accounts.filter((a) => a.id !== target.id).map((a) => a.id));
          const exact = await pool.getAvailableAccount(this.product.id, "", skip);
          if (exact !== null && exact !== void 0 && typeof exact.credential?.access_token === "string") {
            candidate.credential = exact.credential;
            return true;
          }
        }
        return false;
      }
      await this.options.refresh();
      const refreshed = await this.options.resolveCredential(options.model);
      if (refreshed !== void 0 && refreshed.access_token.length > 0) {
        candidate.credential = refreshed;
        return true;
      }
      return false;
    };
    const markCooldown = async (candidate, parsedErr) => {
      if (!candidate.pooled || candidate.entry === void 0 || parsedErr.cooldownMs <= 0) return;
      const untilMs = Date.now() + parsedErr.cooldownMs;
      markRaccoonAccountCooldown(candidate.entry.id, untilMs, parsedErr.kind, parsedErr.detail);
      if (pool !== void 0) {
        await pool.updateModelRateLimit(candidate.entry.id, options.model, untilMs).catch(() => {
        });
      }
    };
    const hasAnotherHealthyAccount = async () => {
      if (pool === void 0) return false;
      const excluded = activeRaccoonExcludedIds();
      for (const id of tried) excluded.add(id);
      const next = await pool.getAvailableAccount(this.product.id, options.model, excluded).catch(() => null);
      return next !== null && next !== void 0 && !tried.has(next.entry.id);
    };
    let candidate = await pickNextCandidate();
    if (candidate === void 0) {
      await this.options.refresh().catch(() => {
      });
      candidate = await pickNextCandidate();
    }
    if (candidate === void 0) {
      throw new LlmError11("raccoon: no usable credential; log in first", "MISSING_CREDENTIAL");
    }
    const max429Retries = raccoonPositiveIntEnv("DSH_RACCOON_429_MAX_RETRIES", 3, true);
    const base429DelayMs = raccoonPositiveIntEnv("DSH_RACCOON_429_BASE_DELAY_MS", 3e3, false);
    const sendOnce = async (cred, retryCount) => {
      try {
        return await this.fetchImpl(
          \`\${this.product.apiBase}\${this.product.llmApiPrefix}/chat/completions\`,
          {
            method: "POST",
            headers: buildRaccoonChatHeaders(cred, this.product, {
              sessionId: acpSessionId,
              turnId,
              title: "Box-Agent",
              callKind,
              retryCount
            }),
            body: bodyJson,
            signal: options.signal
          }
        );
      } catch (error) {
        if (options.signal?.aborted) throw error;
        if (isTransportError4(error)) {
          throw new LlmError11(
            \`raccoon: transport error: \${error instanceof Error ? error.message : String(error)}\`,
            "TRANSPORT",
            { cause: error }
          );
        }
        throw error;
      }
    };
    let releaseSlot;
    const releaseCurrentSlot = () => {
      if (releaseSlot !== void 0) {
        const fn = releaseSlot;
        releaseSlot = void 0;
        fn();
      }
    };
    try {
      let lastStatus = 429;
      let lastParsed;
      let authRefreshedForAccount = false;
      let rateLimitRetriesForAccount = 0;
      const maxAccountRounds = 8;
      let accountRounds = 0;
      while (candidate !== void 0 && accountRounds < maxAccountRounds) {
        const accountId = candidate.entry?.id ?? "__single__";
        tried.add(accountId);
        if (isRaccoonExpired(candidate.credential) && !authRefreshedForAccount) {
          authRefreshedForAccount = true;
          await refreshCandidate(candidate).catch(() => false);
        }
        const pacerKey = candidate.entry?.id || candidate.credential.user_id || raccoonCreateHash("sha256").update(candidate.credential.access_token).digest("hex").slice(0, 16);
        releaseSlot = await RACCOON_PACER.acquire(pacerKey, options.signal);
        const response = await sendOnce(candidate.credential, rateLimitRetriesForAccount);
        if (response.ok) {
          yield* consumeOpenAiSse(response, { signal: options.signal }, {
            label: "raccoon",
            firstTokenTimeoutMs: resolveFirstTokenTimeoutMs8(),
            chunkTimeoutMs: resolveChunkTimeoutMs8(),
            ...options.maxTokens === void 0 ? {} : { maxTokens: options.maxTokens }
          });
          return;
        }
        releaseCurrentSlot();
        const errorText = await response.text().catch(() => "");
        const parsed = parseRaccoonGatewayError(response.status, errorText, response.headers);
        lastStatus = response.status;
        lastParsed = parsed;
        if (parsed.kind === "auth" && !authRefreshedForAccount) {
          authRefreshedForAccount = true;
          const refreshed = await refreshCandidate(candidate).catch(() => false);
          if (refreshed) continue;
        }
        if (parsed.kind === "rate_limit") {
          if (await hasAnotherHealthyAccount()) {
            await markCooldown(candidate, parsed);
            candidate = await pickNextCandidate();
            authRefreshedForAccount = false;
            rateLimitRetriesForAccount = 0;
            accountRounds += 1;
            continue;
          }
          if (rateLimitRetriesForAccount < max429Retries) {
            const rawDelay = parsed.retryAfterMs !== void 0 ? Math.max(RACCOON_429_MIN_RETRY_MS, Math.min(RACCOON_429_MAX_RETRY_MS, parsed.retryAfterMs)) : Math.min(RACCOON_429_MAX_RETRY_MS, base429DelayMs * 2 ** rateLimitRetriesForAccount);
            const jitter = Math.floor(Math.random() * Math.min(1e3, Math.max(50, Math.floor(rawDelay * 0.2))));
            rateLimitRetriesForAccount += 1;
            await raccoonSleepAbortable(rawDelay + jitter, options.signal);
            continue;
          }
          await markCooldown(candidate, parsed);
          const codeLabel = parsed.bizCode !== void 0 && !parsed.detail.includes(String(parsed.bizCode)) ? \` [\${parsed.bizCode}]\` : "";
          throw new LlmError11(
            \`raccoon: \${parsed.detail}\${codeLabel}\`,
            "RATE_LIMIT",
            {
              status: response.status,
              providerRetryAfterMs: Math.max(parsed.retryAfterMs ?? 0, 15e3)
            }
          );
        }
        if (parsed.kind === "risk_hard_ban" || parsed.kind === "risk_soft_ban" || parsed.kind === "quota" || parsed.kind === "auth") {
          await markCooldown(candidate, parsed);
          if (await hasAnotherHealthyAccount()) {
            candidate = await pickNextCandidate();
            authRefreshedForAccount = false;
            rateLimitRetriesForAccount = 0;
            accountRounds += 1;
            continue;
          }
          const codeLabel = parsed.bizCode !== void 0 && !parsed.detail.includes(String(parsed.bizCode)) ? \` [\${parsed.bizCode}]\` : "";
          if (parsed.kind === "risk_hard_ban") {
            throw new LlmError11(
              \`raccoon: \${parsed.detail}\${codeLabel}（已停止重试并冷却该账号 2 小时）\`,
              "PERMISSION_DENIED",
              { status: response.status }
            );
          }
          if (parsed.kind === "risk_soft_ban") {
            throw new LlmError11(
              \`raccoon: \${parsed.detail}\${codeLabel}（已停止重试并冷却该账号 15 分钟，避免触发更长封禁）\`,
              "QUOTA_EXCEEDED",
              { status: response.status }
            );
          }
          if (parsed.kind === "quota") {
            throw new LlmError11(\`raccoon: \${parsed.detail}\${codeLabel}\`, "QUOTA_EXCEEDED", { status: response.status });
          }
          throw new LlmError11(\`raccoon: \${parsed.detail}\${codeLabel}\`, "AUTH", { status: response.status });
        }
        if (parsed.kind === "permission") {
          throw new LlmError11(\`raccoon: \${parsed.detail}\`, "PERMISSION_DENIED", { status: response.status });
        }
        throw new LlmError11(\`raccoon: \${parsed.detail}\`, httpErrorCode4(response.status), { status: response.status });
      }
      const fallbackDetail = lastParsed?.detail ?? "所有账号均不可用";
      const fallbackCode = lastParsed?.kind === "risk_hard_ban" ? "PERMISSION_DENIED" : "QUOTA_EXCEEDED";
      throw new LlmError11(\`raccoon: \${fallbackDetail}\`, fallbackCode, { status: lastStatus });
    } finally {
      releaseCurrentSlot();
    }`,
  'RaccoonAdapter.stream hardening',
)

// ---------------------------------------------------------------------------
// 5. Align refreshRaccoonCredential headers with official accountRequests.js.
// ---------------------------------------------------------------------------
replaceOnce(
  `async function refreshRaccoonCredential(product, credential, fetcher = fetch) {
  const { envelope, status } = await postJson(
    \`\${product.apiBase}\${product.authApiPrefix}/refresh\`,
    { refresh_token: credential.refresh_token },
    fetcher
  );`,
  `async function refreshRaccoonCredential(product, credential, fetcher = fetch) {
  const refreshHeaders = raccoonHeaders(credential, {
    platform: raccoonWebPlatform(),
    version: raccoonClientVersionBare(product),
    page: "background"
  });
  if (!credential.access_token) delete refreshHeaders.Authorization;
  const { envelope, status } = await postJson(
    \`\${product.apiBase}\${product.authApiPrefix}/refresh\`,
    { refresh_token: credential.refresh_token },
    fetcher,
    refreshHeaders
  );`,
  'refreshRaccoonCredential headers',
)

// ---------------------------------------------------------------------------
// 6. Align RaccoonAuth.fetchModels headers with official hostedModels.js.
// ---------------------------------------------------------------------------
replaceOnce(
  `      const response = await this.fetchImpl(
        \`\${this.product.apiBase}\${this.product.llmApiPrefix}/model_catalog\`,
        {
          method: "GET",
          headers: {
            Accept: "application/json",
            Authorization: \`Bearer \${credential.access_token}\`,
            "X-Org-Code": credential.office_identity ?? "",
            "X-Raccoon-Language": "zh"
          },
          signal: AbortSignal.timeout(2e4)
        }
      );`,
  `      const response = await this.fetchImpl(
        \`\${this.product.apiBase}\${this.product.llmApiPrefix}/model_catalog\`,
        {
          method: "GET",
          headers: raccoonHeaders(credential, {
            platform: raccoonWebPlatform(),
            version: raccoonClientVersionBare(this.product),
            page: "background"
          }),
          signal: AbortSignal.timeout(2e4)
        }
      );`,
  'RaccoonAuth.fetchModels headers',
)

// ---------------------------------------------------------------------------
// 7. Wire onAccountSelected + refreshAccount into registerRaccoonLlm so
//    multi-account failover updates the ledger and refreshes the exact account.
// ---------------------------------------------------------------------------
replaceOnce(
  `  const raccoonAdapter = registerRaccoonLlm(ctx, {
    credentialRef: credentialRef16(RACCOON.defaultCredentialRef),
    resolveCredential: async (modelId) => {`,
  `  const raccoonAdapter = registerRaccoonLlm(ctx, {
    credentialRef: credentialRef16(RACCOON.defaultCredentialRef),
    onAccountSelected: (accountId) => {
      reportLedgerAccount(RACCOON.id, accountId);
    },
    refreshAccount: async (entry) => {
      await raccoon.refreshAccountCredential(entry.credentialRef, pool, entry.id);
    },
    resolveCredential: async (modelId) => {`,
  'registerRaccoonLlm multi-account callbacks',
)

writeFileSync(PACK, text.replaceAll('\n', eol))
console.log('done')
