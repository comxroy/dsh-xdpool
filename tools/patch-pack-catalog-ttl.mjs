/**
 * 修 `DSH_XDPOOL_CATALOG_TTL_MS` 未设置时 TTL 实际为 0 的问题。
 *
 * ## 现状
 *
 * ```js
 * var override = Number(process.env.DSH_XDPOOL_CATALOG_TTL_MS ?? "");
 * var ttl = Number.isFinite(override) && override >= 0 ? override : REMOTE_CATALOG_TTL_MS;
 * ```
 *
 * `process.env.X ?? ""` 在变量**未设置**时得到空串，而 `Number("")` 是 `0`，
 * `Number.isFinite(0)` 为 `true` —— 于是 `ttl` 是 **0**，`now - stamp < 0`
 * 永远为 false。结果：`remoteModelsStale()` **每一次调用都说「过期」**，
 * 10 分钟的 TTL 从来没生效过；真正在挡频率的是 `RemoteCatalogGate` 的
 * 30 秒冷却。
 *
 * 这不是致命的（有冷却兜底），但它有两个实际后果：
 * 1. 上游注释承诺的「十分钟内不重复打网络」是假的 —— 每次 `model.list`
 *    都可能触发一次远端请求（只要过了 30 秒冷却）；
 * 2. 我给「重新获取模型」加的强制重拉标记失去区分度：本来就次次过期，
 *    「强制」和不强制看不出差别，将来若有人把冷却调大就会退化成
 *    「点了没反应」。
 *
 * ## 改法
 *
 * 空串/纯空白按「未设置」处理，用默认 TTL。显式设成 `0` 仍然有效
 * （测试里想每次都重拉时可以 `DSH_XDPOOL_CATALOG_TTL_MS=0`）。
 *
 * Idempotent: re-running detects the marker and stops.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const PACK = join(ROOT, 'vendor', 'channel-pack', 'pack.js')
const MARKER = '[xdpool-local] CATALOG_TTL_EMPTY_ENV'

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

replaceOnce(
  `  var override = Number(process.env.DSH_XDPOOL_CATALOG_TTL_MS ?? "");
  var ttl = Number.isFinite(override) && override >= 0 ? override : REMOTE_CATALOG_TTL_MS;`,
  `  // ${MARKER}
  // 先判空串再转数字：\`Number("")\` 是 0，而 \`Number.isFinite(0)\` 为真，所以原来
  // 的写法在变量**未设置**时把 TTL 变成了 0 —— 每次调用都判「过期」，注释里
  // 写的十分钟从未生效（真正在控频的是 \`RemoteCatalogGate\` 的 30 秒冷却）。
  // 空串/纯空白按「未设置」处理；显式写 0 仍然有效，测试里可以靠它关掉缓存。
  var rawTtl = process.env.DSH_XDPOOL_CATALOG_TTL_MS ?? "";
  var override = rawTtl.trim().length === 0 ? Number.NaN : Number(rawTtl);
  var ttl = Number.isFinite(override) && override >= 0 ? override : REMOTE_CATALOG_TTL_MS;`,
  'catalog ttl empty-env',
)

writeFileSync(PACK, text.replaceAll('\n', eol), 'utf8')
console.log('done')
