/**
 * 让「积分自动化 → 立即执行」真的立刻跑一轮领取。
 *
 * ## 问题
 *
 * pack 的自动签到只有 `runIfDue()` 一个入口，它有两道闸：
 *
 * ```js
 * if (!doc.enabled) return Promise.resolve();
 * if (doc.lastDate !== "" && doc.lastDate === today()) return Promise.resolve();
 * ```
 *
 * 第二道的意思是「今天已经跑过就不再跑」。于是：早上开机自动跑过一轮
 * （哪怕只成功了一个渠道、其余全失败），此后整天无论用户点多少次
 * 「立即执行」，都是**静默空转** —— 界面亮一下、什么都没发生、也没有
 * 任何提示。用户于是得出「点了没用，只能去客户端手动签」的结论。
 *
 * ## 改法
 *
 * 新增 `runNow()`：不看 `enabled`、不看 `lastDate`，直接跑；但**复用同一个
 * `inflight`**，所以正在跑的时候再点只会拿到同一次 run，不会并发打两次
 * 领取（服务端有频率限制）。RPC `usage.autoCheckin` 增加 `force: true`
 * 分支，跑完返回最新 `state()`，界面据此显示每个渠道的实际结果
 * （`channels: [{provider, text}]`，例如「签到成功 +100」「今天已领」
 * 「出错」）。
 *
 * Idempotent: re-running detects the marker and stops.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const PACK = join(ROOT, 'vendor', 'channel-pack', 'pack.js')
const MARKER = '[xdpool-local] AUTO_CHECKIN_RUN_NOW'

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
// 1. createAutoCheckin 增加 runNow()。
// ---------------------------------------------------------------------------
replaceOnce(
  `    inflight = task;
    return task;
  }
  return {
    state,`,
  `    inflight = task;
    return task;
  }
  /**
   * 立刻跑一轮，无视「今天已经跑过」与「开关是否打开」。
   *
   * ${MARKER}
   *
   * 与 \`runIfDue()\` 的两点差别：
   * - 不看 \`doc.enabled\`：开关关着也能手动跑一轮（这正是用户点「立即执行」的意思）。
   * - 不看 \`doc.lastDate\`：今天跑过也照跑，否则一天点第二次之后全是静默空转。
   *
   * 但**仍然复用同一个 \`inflight\`** —— 正在跑的时候再点，拿到的是同一次
   * run 的结果，不会并发打两次领取（服务端有频率限制，撞上会整批失败）。
   *
   * 跑成功会照常写 \`lastDate = today()\`（见 \`performRun()\` 结尾），所以手动
   * 跑过之后当天的定时任务确实不会再跑一遍 —— 这是想要的：今天已经领完了。
   */
  function runNow() {
    if (inflight !== null) return inflight;
    running2 = true;
    const task = performRun().catch((error) => {
      deps.warn?.(\`[channel-pack] 手动签到异常: \${String(error)}\`);
    }).finally(() => {
      running2 = false;
      inflight = null;
    });
    inflight = task;
    return task;
  }
  return {
    state,
    runNow,`,
  'createAutoCheckin.runNow',
)

// ---------------------------------------------------------------------------
// 2. usage.autoCheckin 增加 force 分支。
// ---------------------------------------------------------------------------
replaceOnce(
  `      case "usage.autoCheckin": {
        const req = payload;
        if (req.dismiss !== void 0) {`,
  `      case "usage.autoCheckin": {
        const req = payload;
        /**
         * 手动跑一轮（「立即执行」按钮）。
         *
         * ${MARKER}
         *
         * 放在最前面：\`force\` 与 \`enabled\`/\`dismiss\` 是并列的三种意图，
         * 不叠加。默认路径（不传 force）仍然是原来的「只读 state」语义，
         * 所以老的调用方行为不变。
         *
         * 返回值带上跑完后的 \`state()\`：其中 \`channels\` 是逐渠道结果，
         * \`lastResult\` 是一句话总结。界面对「0 个渠道领到」必须说原因
         * （今天已领 / 无签到接口 / 出错），否则用户又会以为没反应。
         */
        if (req.force === true) {
          await autoCheckin.runNow();
          const value2 = { autoCheckin: autoCheckin.state() };
          return { ok: true, value: value2 };
        }
        if (req.dismiss !== void 0) {`,
  'usage.autoCheckin force',
)

writeFileSync(PACK, text.replaceAll('\n', eol), 'utf8')
console.log('done')
