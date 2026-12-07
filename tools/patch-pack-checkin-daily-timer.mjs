/**
 * 修复 channel-pack 自动签到跨日不再触发与失败轮次结果不刷新的问题。
 *
 * ## 问题
 *
 * 1. `createAutoCheckin.start()` 只注册了一次启动后 30 秒的 `setTimeout(fire, 30000)`，
 *    没有任何周期检查定时器。DSH 桌面端常驻跨过 UTC+8 午夜后，第二天、第三天永远
 *    不会自动签到，除非重启整个 DSH 或手动点「立即执行」。
 * 2. `performRun()` 在 `shouldMarkToday(totals)` 为 false（例如所有渠道活动未开启、
 *    无签到接口或失败）时直接 return，没有刷新 `doc.channels` / `doc.lastResult` /
 *    `doc.lastAt`，导致用户点「立即执行」后看到的仍是昨天的旧状态。
 *
 * ## 改法
 *
 * 1. 在 `createAutoCheckin` 中增加轻量的周期巡检定时器（默认每 30 分钟，可通过
 *    `deps.intervalMs` / `deps.scheduleInterval` 在测试中覆盖，且 `.unref?.()` 不阻塞
 *    进程退出、`stop()` 清理）。当天已签过时 `runIfDue()` 是纯内存短路，零网络/磁盘开销；
 *    跨过 UTC+8 零点或电脑休眠唤醒进入新的一天后自动完成当日签到。
 * 2. `coversToday === 0` 时保留原 `doc.lastDate`（以便自动重试），但同步更新
 *    `lastResult` / `lastAt` / `channels` 并落盘，让界面始终展示最新一轮真实结果。
 *
 * Idempotent: re-running detects `[xdpool-local] AUTO_CHECKIN_DAILY_TIMER` and stops.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const PACK = join(ROOT, 'vendor', 'channel-pack', 'pack.js')
const MARKER = '[xdpool-local] AUTO_CHECKIN_DAILY_TIMER'

const raw = readFileSync(PACK, 'utf8')
const eol = raw.includes('\r\n') ? '\r\n' : '\n'
let text = raw.replaceAll('\r\n', '\n')

if (text.includes(MARKER)) {
  console.log('already patched — nothing to do')
  process.exit(0)
}

function replaceOnce(old, next, label) {
  const at = text.indexOf(old)
  if (at === -1) throw new Error(`${label}: anchor not found — pack layout changed`)
  if (text.indexOf(old, at + 1) !== -1) throw new Error(`${label}: anchor is not unique — pack layout changed`)
  text = text.slice(0, at) + next + text.slice(at + old.length)
  console.log(`patched ${label}`)
}

// ---------------------------------------------------------------------------
// 1. Add dailyTimer state alongside pending in createAutoCheckin.
// ---------------------------------------------------------------------------
replaceOnce(
  `  let inflight = null;
  let pending = null;
  const today = () => utc8DateString(now());`,
  `  let inflight = null;
  let pending = null;
  // ${MARKER}
  let dailyTimer = null;
  const today = () => utc8DateString(now());`,
  'createAutoCheckin dailyTimer state',
)

// ---------------------------------------------------------------------------
// 2. Persist fresh channels/lastResult even when coversToday === 0, without
//    marking lastDate = today() so automatic retries still happen.
// ---------------------------------------------------------------------------
replaceOnce(
  `    if (!shouldMarkToday(totals)) {
      deps.warn?.(
        \`[channel-pack] \\u81EA\\u52A8\\u7B7E\\u5230\\u672A\\u8BB0\\u5165\\u4ECA\\u65E5\\uFF08\\u4E0B\\u6B21\\u542F\\u52A8\\u4F1A\\u91CD\\u8BD5\\uFF09\\uFF1A\${describeRun(totals)}\`
      );
      return;
    }`,
  `    if (!shouldMarkToday(totals)) {
      doc = {
        ...doc,
        lastResult: describeRun(totals),
        lastAt: now(),
        channels,
        dismissedRunAt: 0
      };
      try {
        await deps.store.save(doc);
      } catch (error) {
        deps.warn?.(\`[channel-pack] 自动签到未达标结果写入失败: \${String(error)}\`);
      }
      deps.warn?.(
        \`[channel-pack] \\u81EA\\u52A8\\u7B7E\\u5230\\u672A\\u8BB0\\u5165\\u4ECA\\u65E5\\uFF08\\u4E0B\\u6B21\\u5DE1\\u68C0\\u6216\\u542F\\u52A8\\u4F1A\\u91CD\\u8BD5\\uFF09\\uFF1A\${describeRun(totals)}\`
      );
      return;
    }`,
  'createAutoCheckin persist non-covered run details',
)

// ---------------------------------------------------------------------------
// 3. Install cross-midnight periodic check in start() and cancel it in stop().
// ---------------------------------------------------------------------------
replaceOnce(
  `    start() {
      if (pending !== null) return;
      const ms = deps.delayMs ?? autoCheckinDelayMs();
      const fire = () => {
        pending = null;
        void runIfDue();
      };
      if (ms <= 0) {
        fire();
        return;
      }
      pending = (deps.schedule ?? defaultSchedule)(fire, ms);
    },
    runIfDue,
    async dismiss() {
      doc = { ...doc, dismissedRunAt: doc.lastAt };
      try {
        await deps.store.save(doc);
      } catch (error) {
        deps.warn?.(\`[channel-pack] \\u81EA\\u52A8\\u7B7E\\u5230\\u72B6\\u6001\\u6587\\u5B57\\u5173\\u95ED\\u6807\\u8BB0\\u5199\\u5165\\u5931\\u8D25: \${String(error)}\`);
      }
      return state();
    },
    stop() {
      pending?.cancel();
      pending = null;
    }
  };
}
function defaultSchedule(fn, ms) {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return { cancel: () => clearTimeout(timer) };
}`,
  `    start() {
      const intervalMs = deps.intervalMs ?? 30 * 60 * 1e3;
      if (dailyTimer === null && intervalMs > 0) {
        dailyTimer = (deps.scheduleInterval ?? defaultInterval)(() => {
          void runIfDue();
        }, intervalMs);
      }
      if (pending !== null) return;
      const ms = deps.delayMs ?? autoCheckinDelayMs();
      const fire = () => {
        pending = null;
        void runIfDue();
      };
      if (ms <= 0) {
        fire();
        return;
      }
      pending = (deps.schedule ?? defaultSchedule)(fire, ms);
    },
    runIfDue,
    async dismiss() {
      doc = { ...doc, dismissedRunAt: doc.lastAt };
      try {
        await deps.store.save(doc);
      } catch (error) {
        deps.warn?.(\`[channel-pack] \\u81EA\\u52A8\\u7B7E\\u5230\\u72B6\\u6001\\u6587\\u5B57\\u5173\\u95ED\\u6807\\u8BB0\\u5199\\u5165\\u5931\\u8D25: \${String(error)}\`);
      }
      return state();
    },
    stop() {
      pending?.cancel();
      pending = null;
      dailyTimer?.cancel();
      dailyTimer = null;
    }
  };
}
function defaultSchedule(fn, ms) {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return { cancel: () => clearTimeout(timer) };
}
function defaultInterval(fn, ms) {
  const timer = setInterval(fn, ms);
  timer.unref?.();
  return { cancel: () => clearInterval(timer) };
}`,
  'createAutoCheckin cross-midnight interval timer',
)

writeFileSync(PACK, text.replaceAll('\n', eol), 'utf8')
console.log('done')
