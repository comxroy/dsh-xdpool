/**
 * 三个 pack 补丁的离线冒烟自检：从补丁后的 pack.js 里切出关键代码块，
 * 用替身依赖跑一遍，不需要网络也不需要 DSH 运行时。
 *
 * 覆盖：
 *  A. `remoteModelsStale` 的强制重拉标记 + 空环境变量的 TTL 修正
 *  B. `RemoteCatalogGate.reset()` 真的清冷却
 *  C. `createAutoCheckin.runNow()` 真的绕过「今天已跑过」与「开关关闭」两闸，
 *     且并发点击只跑一次
 *  D. `model.refreshCatalog` 的分支：空/未知 provider、正常刷新、失败保留旧目录、
 *     两种适配器风格（ensureRemoteModels / loadModels）
 *
 * 跑法：`node tools/smoke-pack-patches.mjs`
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const s = readFileSync(join(ROOT, 'vendor', 'channel-pack', 'pack.js'), 'utf8').replaceAll('\r\n', '\n')

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) {
    pass += 1
    console.log(`  ok   ${name}`)
  } else {
    fail += 1
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

/** 从 `from` 开始做括号配平，返回 `{...}` 之后一位的位置。 */
function matchBrace(from) {
  let i = s.indexOf('{', from)
  let depth = 0
  for (; i < s.length; i += 1) {
    if (s[i] === '{') depth += 1
    else if (s[i] === '}') {
      depth -= 1
      if (depth === 0) return i + 1
    }
  }
  throw new Error('unbalanced braces')
}

// ---------------------------------------------------------------------------
// A. remoteModelsStale / forceRemoteModelsStale / TTL 空值
// ---------------------------------------------------------------------------
console.log('\nA. remoteModelsStale')
{
  const src = s.slice(s.indexOf('var REMOTE_CATALOG_TTL_MS'), s.indexOf('var RemoteCatalogGate = class'))
  const mod = new Function(`${src}; return { remoteModelsStale, forceRemoteModelsStale }`)()
  const owner = { remoteModels: [{ id: 'x' }] }

  check('刚填过目录 → 不过期（TTL 生效，不再永远过期）', mod.remoteModelsStale(owner) === false)
  mod.forceRemoteModelsStale(owner)
  check('置标记后 → 过期', mod.remoteModelsStale(owner) === true)
  check('标记是一次性的', mod.remoteModelsStale(owner) === false)
  check('没拉过目录 → 过期', mod.remoteModelsStale({}) === true)

  const saved = process.env.DSH_XDPOOL_CATALOG_TTL_MS
  process.env.DSH_XDPOOL_CATALOG_TTL_MS = '0'
  const o2 = { remoteModels: [{ id: 'y' }] }
  mod.remoteModelsStale(o2) // 第一次只为记 stamp
  check('显式设 0 → 每次都过期（测试开关仍有效）', mod.remoteModelsStale(o2) === true && mod.remoteModelsStale(o2) === true)
  process.env.DSH_XDPOOL_CATALOG_TTL_MS = '   '
  const o3 = { remoteModels: [{ id: 'z' }] }
  mod.remoteModelsStale(o3)
  check('纯空白按未设置处理', mod.remoteModelsStale(o3) === false)
  if (saved === undefined) delete process.env.DSH_XDPOOL_CATALOG_TTL_MS
  else process.env.DSH_XDPOOL_CATALOG_TTL_MS = saved
}

// ---------------------------------------------------------------------------
// B. RemoteCatalogGate.reset
// ---------------------------------------------------------------------------
console.log('\nB. RemoteCatalogGate')
{
  const start = s.indexOf('var RemoteCatalogGate = class')
  const src = s.slice(start, matchBrace(start))
  const mod = new Function(`${src}; return { RemoteCatalogGate }`)()
  let calls = 0
  const gate = new mod.RemoteCatalogGate({ cooldownMs: 60000 })
  const run = () => gate.run(async () => {
    calls += 1
    return false
  })
  await run()
  await run()
  check('失败后冷却期内第二次不真的跑', calls === 1, `calls=${calls}`)
  gate.reset()
  await run()
  check('reset 后立刻又能跑', calls === 2, `calls=${calls}`)
}

// ---------------------------------------------------------------------------
// C. createAutoCheckin.runNow
// ---------------------------------------------------------------------------
console.log('\nC. createAutoCheckin.runNow')
{
  const start = s.indexOf('var AUTO_CHECKIN_FILE')
  const end = matchBrace(s.indexOf('function createAutoCheckin('))
  const block = s.slice(start, end)
  // 这些是代码块里引用、但定义在别处的符号，给个最小替身。
  const stubs = `
    var existsSync8 = () => false;
    var readFileSync8 = () => "";
    var mkdirSync6 = () => {};
    var join7 = (...parts) => parts.join("/");
    var writeFileSync7 = () => {};
    var renameSync6 = () => {};
    var resolveChannelPackHome = () => void 0;
    var formatClaimGains = () => "";
    var QODER_BILLING_UTC_OFFSET_MS = 8 * 36e5;
    var ZCODE = { id: "zcode" };
  `
  const factory = new Function(`${stubs}${block}; return createAutoCheckin`)()
  check('createAutoCheckin 切出来了', typeof factory === 'function')

  const TODAY_MS = Date.parse('2026-11-26T10:00:00+08:00')
  const todayStr = '2026-11-26'
  function make(initial) {
    let doc = { lastDate: '', lastResult: '', lastAt: 0, channels: [], dismissedRunAt: 0, enabled: true, ...initial }
    const claims = []
    const inst = factory({
      store: { load: () => doc, save: async (next) => { doc = next } },
      listProviderIds: async () => ['codearts', 'trae'],
      claim: async (provider) => {
        claims.push(provider)
        return {
          ok: true,
          value: { summary: { claimed: 1, totalCredit: 100, alreadyClaimed: 0, inactive: 0, failed: 0, coversToday: 1, totalByUnit: { credit: 100, token: 0 } } },
        }
      },
      now: () => TODAY_MS,
      warn: () => {},
    })
    return { inst, claims, doc: () => doc }
  }

  const a = make({ lastDate: todayStr })
  await a.inst.runIfDue()
  check('runIfDue：今天跑过 → 不跑', a.claims.length === 0, `claims=${a.claims.length}`)

  const b = make({ lastDate: todayStr })
  await b.inst.runNow()
  check('runNow：今天跑过 → 照跑', b.claims.length === 2, `claims=${b.claims.length}`)
  check('runNow：两个渠道都跑到', b.claims.join(',') === 'codearts,trae', b.claims.join(','))
  check('runNow：结果写回 lastResult', b.doc().lastResult !== '', JSON.stringify(b.doc().lastResult))

  const c = make({ lastDate: '', enabled: false })
  await c.inst.runNow()
  check('runNow：开关关着也跑', c.claims.length === 2, `claims=${c.claims.length}`)

  const d = make({ lastDate: todayStr })
  await Promise.all([d.inst.runNow(), d.inst.runNow()])
  check('runNow：并发点击只跑一次', d.claims.length === 2, `claims=${d.claims.length}`)

  check('原 runIfDue 仍然导出', typeof b.inst.runIfDue === 'function')
  check('state() 仍可用', typeof b.inst.state().running === 'boolean')

  // 跨日周期巡检：启动当天已签过 → 跨过 UTC+8 零点后定时器自动触发次日签到，stop() 正确取消。
  let clockMs = Date.parse('2026-12-07T23:55:00+08:00')
  let intervalTick = null
  let intervalCancelled = false
  let eDoc = { lastDate: '2026-12-07', lastResult: '', lastAt: 0, channels: [], dismissedRunAt: 0, enabled: true }
  const eClaims = []
  const eInst = factory({
    store: { load: () => eDoc, save: async (next) => { eDoc = next } },
    listProviderIds: async () => ['loomy', 'trae'],
    claim: async (provider) => {
      eClaims.push(provider)
      return {
        ok: true,
        value: { summary: { claimed: 1, totalCredit: 50, alreadyClaimed: 0, inactive: 0, failed: 0, coversToday: 1, totalByUnit: { credit: 50, token: 0 } } },
      }
    },
    now: () => clockMs,
    delayMs: 0,
    intervalMs: 1800_000,
    scheduleInterval: (fn) => {
      intervalTick = fn
      return { cancel: () => { intervalCancelled = true } }
    },
    warn: () => {},
  })
  eInst.start()
  await new Promise(r => setTimeout(r, 10))
  check('跨日巡检：启动当天已签 → 启动不重复跑', eClaims.length === 0, `claims=${eClaims.length}`)
  check('跨日巡检：start() 注册了周期定时器', typeof intervalTick === 'function')
  // 推进时钟跨过 UTC+8 午夜进入 2026-12-08
  clockMs = Date.parse('2026-12-08T00:05:00+08:00')
  intervalTick()
  await new Promise(r => setTimeout(r, 20))
  check('跨日巡检：跨过零点后周期触发次日签到', eClaims.join(',') === 'loomy,trae', eClaims.join(','))
  check('跨日巡检：次日 lastDate 更新为 2026-12-08', eDoc.lastDate === '2026-12-08', eDoc.lastDate)
  eInst.stop()
  check('跨日巡检：stop() 清理周期定时器', intervalCancelled === true)

  // 未达标轮次（coversToday === 0）刷新 channels/lastResult 但不锁死 lastDate
  let fDoc = { lastDate: '2026-12-07', lastResult: '旧结果', lastAt: 1, channels: [], dismissedRunAt: 0, enabled: true }
  const fInst = factory({
    store: { load: () => fDoc, save: async (next) => { fDoc = next } },
    listProviderIds: async () => ['qoder'],
    claim: async () => ({
      ok: true,
      value: { summary: { claimed: 0, totalCredit: 0, alreadyClaimed: 0, inactive: 1, failed: 0, coversToday: 0, totalByUnit: { credit: 0, token: 0 } } },
    }),
    now: () => Date.parse('2026-12-08T00:10:00+08:00'),
    warn: () => {},
  })
  await fInst.runNow()
  check('未达标轮次：保留旧 lastDate 以便自动重试', fDoc.lastDate === '2026-12-07', fDoc.lastDate)
  check('未达标轮次：刷新 channels 展示最新状态', fDoc.channels.length === 1 && fDoc.channels[0].provider === 'qoder', JSON.stringify(fDoc.channels))
}

// ---------------------------------------------------------------------------
// D. model.refreshCatalog
// ---------------------------------------------------------------------------
console.log('\nD. model.refreshCatalog')
{
  const RAW = Symbol('channel-pack:rawAdapter')
  const body = s.slice(s.indexOf('case "model.refreshCatalog": {'), s.indexOf('case "model.list": {'))
  check('case 段落已切出', body.length > 500, `len=${body.length}`)

  // 把 case 体包进函数：去掉 `case "..." :` 与末尾 `}`，再 return。
  const inner = body
    .replace(/^\s*case "model\.refreshCatalog": \{/, '')
    .replace(/\}\s*$/, '')
  const runCase = new Function(
    'payload', 'modelAdapters', 'ctx', 'broadcastCatalogChanged', 'RAW_ADAPTER', 'forceRemoteModelsStale',
    `return (async () => {${inner}})()`,
  )

  const mk = (provider, entry) => runCase(
    { provider },
    entry === undefined ? {} : { [provider]: entry },
    { logger: { warn: () => {} } },
    () => {},
    RAW,
    () => {},
  )

  const r1 = await mk('', undefined)
  check('空 provider → bad-request', r1.ok === false && r1.error.code === 'bad-request', JSON.stringify(r1))

  const r2 = await mk('nope', undefined)
  check('未知 provider → bad-request', r2.ok === false && /没有可刷新/.test(r2.error.message), JSON.stringify(r2))

  const wrap = (target) => {
    const inner2 = new Proxy(target, { get(o, p, r) { const v = Reflect.get(o, p, r); return typeof v === 'function' ? v.bind(o) : v } })
    return new Proxy(inner2, { get(o, p, r) { const v = Reflect.get(o, p, r); return typeof v === 'function' ? v.bind(o) : v } })
  }

  // 正常刷新
  const calls = []
  const okAdapter = wrap({
    remoteModels: [{ id: 'qwen-4-max', name: 'Qwen4-Max' }],
    catalogGate: { reset() { calls.push('reset') } },
    async ensureRemoteModels() {
      calls.push('ensure')
      this.remoteModels = [{ id: 'qwen-4-max', name: 'Qwen4-Max' }, { id: 'new-one', name: 'New' }]
    },
    listAllModels() { return this.remoteModels },
    lastModelsError: '先前的失败',
  })
  const r3 = await mk('lobsterai', okAdapter)
  check('正常刷新 ok', r3.ok === true, JSON.stringify(r3))
  check('调到 catalogGate.reset', calls.includes('reset'), calls.join(','))
  check('调到 ensureRemoteModels', calls.includes('ensure'), calls.join(','))
  check('返回真实条目数', r3.value.models.length === 2, JSON.stringify(r3.value.models))
  check('成功时清掉旧失败原因', r3.value.error === undefined, JSON.stringify(r3.value.error))

  // 失败但保留旧目录
  const failAdapter = wrap({
    remoteModels: [{ id: 'old', name: 'Old' }],
    catalogGate: { reset() {} },
    async ensureRemoteModels() { this.lastModelsError = 'HTTP 403 code=40302 账号暂时无法使用相关服务' },
    listAllModels() { return this.remoteModels },
  })
  const r4 = await mk('lobsterai', failAdapter)
  check('失败仍 ok:true（不打 500）', r4.ok === true, JSON.stringify(r4))
  check('失败带回原因', /40302/.test(r4.value.error ?? ''), JSON.stringify(r4.value.error))
  check('失败保留旧目录', r4.value.models.length === 1 && r4.value.models[0].id === 'old', JSON.stringify(r4.value.models))

  // loadModels 风格
  const calls5 = []
  const r5 = await mk('raccoon', wrap({
    remoteModels: [{ id: 'a', name: 'A' }],
    catalogGate: { reset() {} },
    async loadModels() { calls5.push('load'); return this.remoteModels },
    listAllModels() { return this.remoteModels },
  }))
  check('loadModels 风格也跑通', r5.ok === true && calls5.includes('load'), JSON.stringify(r5))

  // 没有目录方法的适配器：不该抛
  const r6 = await mk('weird', wrap({ remoteModels: [{ id: 'w', name: 'W' }], listAllModels() { return this.remoteModels } }))
  check('无刷新方法时静默返回目录', r6.ok === true && r6.value.models.length === 1, JSON.stringify(r6))
}

// ---------------------------------------------------------------------------
// E. Raccoon 逐模型思考档位（RACCOON_THINKING_LEVELS）
// ---------------------------------------------------------------------------
console.log('\nE. Raccoon 逐模型思考档位')
{
  const productBlock = s.slice(s.indexOf('var RACCOON_EFFORT_ON'), s.indexOf('var RACCOON_FALLBACK_MODELS'))
  const adapterBlock = s.slice(s.indexOf('function raccoonThinkingExtraBody'), s.indexOf('function positiveMaxTokens2'))
  const mod = new Function(
    `var ReasoningEffortId8 = (x) => x;\n${productBlock}\n${adapterBlock}\n` +
    'return { raccoonReasoningInfo, raccoonThinkingExtraBody, raccoonThinkingLevelField, raccoonDeclaredEfforts, RACCOON_EFFORT_NAMES }',
  )()

  const ids = info => info.efforts.map(e => String(e.id))

  // 没有能力信息 → 全档兜底，默认 level_1
  const plain = mod.raccoonReasoningInfo(undefined)
  check('无能力 → off + level_1..5',
    ids(plain).join(',') === 'off,level_1,level_2,level_3,level_4,level_5', ids(plain).join(','))
  check('无能力 → 默认 level_1', String(plain.defaultEffort) === 'level_1', String(plain.defaultEffort))

  // 真实 catalog 里的三种能力形态（2026-11-26 实测）
  const qwen = mod.raccoonReasoningInfo({
    supported: true, managed: true, can_disable: true, default_level: 'off',
    display_levels: [{ value: 'level_1' }, { value: 'level_3' }, { value: 'level_5' }],
  })
  check('sn-qwen4-max → off,level_1,level_3,level_5', ids(qwen).join(',') === 'off,level_1,level_3,level_5', ids(qwen).join(','))
  check('sn-qwen4-max → 默认 off', String(qwen.defaultEffort) === 'off', String(qwen.defaultEffort))

  const glm = mod.raccoonReasoningInfo({
    supported: true, can_disable: false, default_level: 'level_1',
    display_levels: [{ value: 'level_1' }, { value: 'level_3' }, { value: 'level_5' }],
  })
  check('sn-glm-5-3 → 不能关就没有 off', ids(glm).join(',') === 'level_1,level_3,level_5', ids(glm).join(','))

  const flash = mod.raccoonReasoningInfo({
    supported: true, can_disable: true, default_level: 'off',
    display_levels: [{ value: 'level_1' }, { value: 'level_2' }, { value: 'level_4' }, { value: 'level_5' }],
  })
  check('flash-lite → 缺档照抄（1,2,4,5）',
    ids(flash).join(',') === 'off,level_1,level_2,level_4,level_5', ids(flash).join(','))

  // 服务端说不允许关，但 default_level 写了 off：必须抬到 level_1，
  // 否则 defaultEffort 会落在 efforts 之外 → DSH 抛 UNSUPPORTED_REASONING_EFFORT
  const bad = mod.raccoonReasoningInfo({
    supported: true, can_disable: false, default_level: 'off',
    display_levels: [{ value: 'level_1' }, { value: 'level_3' }],
  })
  check('can_disable=false + default off → 抬到 level_1', String(bad.defaultEffort) === 'level_1', String(bad.defaultEffort))
  check('defaultEffort 永远在 efforts 内', ids(bad).includes(String(bad.defaultEffort)), `${String(bad.defaultEffort)} ⊄ ${ids(bad).join(',')}`)

  check('supported:false → 退回全档', mod.raccoonDeclaredEfforts({ supported: false }).length === 0)
  check('档位名是中文', mod.RACCOON_EFFORT_NAMES['level_5'] === '最高', String(mod.RACCOON_EFFORT_NAMES['level_5']))

  // 请求体：开关走 extra_body.thinking，等级走**顶层** raccoon_thinking_level
  check('level_3 → 顶层 raccoon_thinking_level', JSON.stringify(mod.raccoonThinkingLevelField('level_3')) === '{"raccoon_thinking_level":"level_3"}', JSON.stringify(mod.raccoonThinkingLevelField('level_3')))
  check('off 不占 level 字段', mod.raccoonThinkingLevelField('off') === undefined)
  check('off → thinking.disabled', JSON.stringify(mod.raccoonThinkingExtraBody('off')) === '{"thinking":{"type":"disabled"}}', JSON.stringify(mod.raccoonThinkingExtraBody('off')))
  check('level_3 → thinking.enabled', JSON.stringify(mod.raccoonThinkingExtraBody('level_3')) === '{"thinking":{"type":"enabled"}}', JSON.stringify(mod.raccoonThinkingExtraBody('level_3')))
}

// ---------------------------------------------------------------------------
// F. CodeArts 两档语义（CODEARTS_EFFORT_LABELS）
// ---------------------------------------------------------------------------
console.log('\nF. CodeArts 两档语义')
{
  const marker = s.indexOf('// [xdpool-local] CODEARTS_EFFORT_LABELS')
  const from = s.indexOf('resolved.reasoning = {', marker)
  const end = s.indexOf('};', from) + 2
  check('CodeArts reasoning 段已切出', from > marker && end > from, `from=${from} end=${end}`)
  const seg = s.slice(from, end)
  const info = new Function('resolved', 'ReasoningEffortId', `${seg}; return resolved.reasoning`)({}, id => id)

  check('仍然只有两档', info.efforts.length === 2, String(info.efforts.length))
  check('id 仍是 on/off，未改协议值',
    info.efforts.map(e => String(e.id)).join(',') === 'on,off', info.efforts.map(e => String(e.id)).join(','))
  check('默认仍是 on', String(info.defaultEffort) === 'on', String(info.defaultEffort))
  check('on 的名字说明了「默认深度」', /默认深度/u.test(info.efforts[0].name), info.efforts[0].name)
  check('off 的名字说明了「不思考」', /不思考/u.test(info.efforts[1].name), info.efforts[1].name)
  check('两档都带说明', info.efforts.every(e => typeof e.description === 'string' && e.description !== ''), JSON.stringify(info.efforts.map(e => e.description)))
}

// ---------------------------------------------------------------------------
// G. Raccoon 客户端对齐、防 429 与 200108/200109 风控隔离（RACCOON_CLIENT_HARDENING）
// ---------------------------------------------------------------------------
console.log('\nG. Raccoon 客户端对齐、防 429 与风控隔离')
{
  const crypto = await import('node:crypto')
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const retryAfterBlock = s.slice(s.indexOf('function parseRetryAfterMs('), s.indexOf('var CLINE_WAIT_PATTERN'))
  const errDetailStart = s.indexOf('function errorDetail4(')
  const errDetailEnd = matchBrace(s.indexOf('function httpErrorCode4(', errDetailStart))
  const errDetailBlock = s.slice(errDetailStart, errDetailEnd)
  const raccoonStart = s.indexOf('var RACCOON_API_BASE = "https://xiaohuanxiong.com";')
  const raccoonEnd = s.indexOf('// vendor/channel-pack/src/service.ts', raccoonStart)
  check('Raccoon 段已切出', raccoonStart > 0 && raccoonEnd > raccoonStart, `start=${raccoonStart} end=${raccoonEnd}`)
  const raccoonSrc = s.slice(raccoonStart, raccoonEnd)
    .replace('import { LlmAdapter as LlmAdapter8, LlmError as LlmError11, ReasoningEffortId as ReasoningEffortId8 } from "@deepseek-ai/dsh-llm";', '')

  class FakeLlmAdapter {}
  class FakeLlmError extends Error {
    constructor(message, code, opts = {}) {
      super(message)
      this.code = code
      this.status = opts.status
      this.providerRetryAfterMs = opts.providerRetryAfterMs
      this.cause = opts.cause
    }
  }
  async function* fakeConsumeOpenAiSse(response) {
    const txt = await response.text()
    yield { type: 'text-delta', text: txt }
  }
  const mod = new Function(
    'createCipheriv', 'raccoonCreateHash', 'randomBytes2', 'raccoonRandomUUID',
    'raccoonCloseSync', 'raccoonOpenSync', 'raccoonReadFileSync', 'raccoonReadSync',
    'raccoonHomedir', 'raccoonOsRelease', 'raccoonPathJoin',
    'LlmAdapter8', 'LlmError11', 'ReasoningEffortId8',
    'RemoteCatalogGate', 'remoteModelsStale', 'providerCatalogVisible', 'laneAllowedIds',
    'collectImages3', 'projectRequestImage', 'serializeMessages4', 'isTransportError4',
    'consumeOpenAiSse', 'registerAdapterIdempotent',
    `${retryAfterBlock}\n${errDetailBlock}\nvar RACCOON_REQUEST_IMAGE_MAX_BYTES = 512 * 1024;\n${raccoonSrc}\nreturn {
      RACCOON, RaccoonAdapter, buildRaccoonChatHeaders, raccoonHeaders,
      deriveRaccoonAcpSessionId, deriveRaccoonTurnId, raccoonCallKind,
      parseRaccoonGatewayError, RaccoonAccountPacer, RACCOON_ACCOUNT_COOLDOWNS,
      readInstalledRaccoonDesktopVersion, readInstalledRaccoonDeviceId
    }`,
  )(
    crypto.createCipheriv, crypto.createHash, crypto.randomBytes, crypto.randomUUID,
    fs.closeSync, fs.openSync, fs.readFileSync, fs.readSync,
    os.homedir, os.release, path.join,
    FakeLlmAdapter, FakeLlmError, (x) => x,
    class { async run(fn) { return fn() } }, (o) => o.remoteModels === void 0, async () => true, () => void 0,
    () => {}, async () => void 0, (msgs) => msgs, () => false,
    fakeConsumeOpenAiSse, () => {},
  )

  // G1. 官方 1.2.9 请求头对齐
  const personalCred = { access_token: 'tok-p', office_identity: 'personal' }
  const orgCred = { access_token: 'tok-o', office_identity: 'org-xyz', device_id: 'dev-explicit-1' }
  const sid1 = mod.deriveRaccoonAcpSessionId({ sessionId: 'dsh-sess-alpha', model: 'sn-sensenova-6-8-flash' }, [{ role: 'user', content: 'hi' }])
  const sid1Again = mod.deriveRaccoonAcpSessionId({ sessionId: 'dsh-sess-alpha', model: 'sn-sensenova-6-8-flash' }, [{ role: 'user', content: 'different' }])
  const sid2 = mod.deriveRaccoonAcpSessionId({ sessionId: 'dsh-sess-beta', model: 'sn-sensenova-6-8-flash' }, [{ role: 'user', content: 'hi' }])
  check('Session-ID 呈官方 acp-v1-<base64(uuid)> 形态', /^acp-v1-[A-Za-z0-9+/]+=*$/.test(sid1), sid1)
  const decodedSidUuid = Buffer.from(sid1.slice('acp-v1-'.length), 'base64').toString('utf8')
  check('Session-ID 内层为 v4 UUID 形态且不泄露原始 sessionId', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(decodedSidUuid) && !decodedSidUuid.includes('alpha'), decodedSidUuid)
  check('同会话 Session-ID 跨轮稳定', sid1 === sid1Again)
  check('不同会话 Session-ID 隔离', sid1 !== sid2)
  check('Turn-ID 按用户轮次计数', mod.deriveRaccoonTurnId(sid1, [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }]) === `${sid1}-turn-2`)
  check('Call-Kind 映射正确', mod.raccoonCallKind(undefined) === '' && mod.raccoonCallKind('session-title') === 'title' && mod.raccoonCallKind('compaction') === 'context_summary')

  const chatH = mod.buildRaccoonChatHeaders(personalCred, mod.RACCOON, { sessionId: sid1, turnId: `${sid1}-turn-1`, retryCount: 0 })
  check('chat 头携带 AsyncOpenAI UA（不再是 node）', chatH['User-Agent'] === 'AsyncOpenAI/Python 2.8.0', chatH['User-Agent'])
  check('chat 头携带 x-client-name=@raccoon/office-desktop', chatH['x-client-name'] === '@raccoon/office-desktop', chatH['x-client-name'])
  check('chat 头携带 x-client-channel=official', chatH['x-client-channel'] === 'official', chatH['x-client-channel'])
  check('chat 头携带含架构的 x-client-platform', /^desktop-(windows|macos|linux)-(x64|arm64|x86|unknown)$/.test(chatH['x-client-platform']), chatH['x-client-platform'])
  check('chat 头携带 vX.Y.Z 版本号', /^v\d+\.\d+\.\d+$/.test(chatH['x-client-version']), chatH['x-client-version'])
  check('chat 头携带 X-RACCOON-Session-ID / Turn-ID / Title', chatH['X-RACCOON-Session-ID'] === sid1 && chatH['X-RACCOON-Turn-ID'] === `${sid1}-turn-1` && chatH['X-RACCOON-Title'] === 'Box-Agent')
  check('主对话不发 X-RACCOON-Call-Kind', !('X-RACCOON-Call-Kind' in chatH))
  check('个人账号不发 X-Org-Code 且不发 X-Raccoon-Language', !('X-Org-Code' in chatH) && !('X-Raccoon-Language' in chatH))

  const orgChatH = mod.buildRaccoonChatHeaders(orgCred, mod.RACCOON, { sessionId: sid1, turnId: `${sid1}-turn-1`, callKind: 'title', retryCount: 2 })
  check('企业账号下发 X-Org-Code、device_id、Call-Kind 和 Retry-Count',
    orgChatH['X-Org-Code'] === 'org-xyz' && orgChatH['x-client-device-id'] === 'dev-explicit-1' && orgChatH['X-RACCOON-Call-Kind'] === 'title' && orgChatH['X-Stainless-Retry-Count'] === '2')

  // G2. 错误码分类（200103 / 200108 / 200109 / 401 / 403 / 402）
  const e109 = mod.parseRaccoonGatewayError(429, JSON.stringify({ code: 200109, details: '检测到异常调用或非官方客户端访问，账号已临时限制使用，限制将在几小时后自动解除，期间不支持提前恢复' }), new Headers())
  check('200109 → risk_hard_ban 且冷却 ≥2h', e109.kind === 'risk_hard_ban' && e109.cooldownMs >= 7200e3, JSON.stringify(e109))
  const e108 = mod.parseRaccoonGatewayError(429, JSON.stringify({ code: 200108, details: '系统检测到当前账号存在异常调用，模型调用功能已暂时受限' }), new Headers())
  check('200108 → risk_soft_ban 且冷却 ≥15m', e108.kind === 'risk_soft_ban' && e108.cooldownMs >= 900e3, JSON.stringify(e108))
  const e103 = mod.parseRaccoonGatewayError(429, JSON.stringify({ code: 200103, message: 'limiter_request_error' }), new Headers({ 'retry-after': '5' }))
  check('200103 + Retry-After → rate_limit 且解析 5000ms', e103.kind === 'rate_limit' && e103.retryAfterMs === 5000, JSON.stringify(e103))
  const e403 = mod.parseRaccoonGatewayError(403, JSON.stringify({ code: 200202, message: 'no permission' }), new Headers())
  check('非鉴权 403 → permission（不误判为 auth）', e403.kind === 'permission', JSON.stringify(e403))

  // G3. Pacer 间隔与并发控制
  const pacer = new mod.RaccoonAccountPacer()
  const t0 = Date.now()
  const rel1 = await pacer.acquire('acct-p', undefined, { minIntervalMs: 40, maxConcurrency: 1, jitterMaxMs: 0 })
  let secondEntered = false
  const p2 = pacer.acquire('acct-p', undefined, { minIntervalMs: 40, maxConcurrency: 1, jitterMaxMs: 0 }).then((rel) => {
    secondEntered = true
    return rel
  })
  await new Promise((r) => setTimeout(r, 15))
  check('并发上限=1 时第二个请求排队等待', secondEntered === false)
  rel1()
  const rel2 = await p2
  const dt = Date.now() - t0
  rel2()
  check('释放后第二个请求按最小间隔放行', secondEntered === true && dt >= 35, `dt=${dt}ms`)

  // G4. RaccoonAdapter.stream 端到端行为（429 静默退避 / 200108 不重试 / 200109 多号切换）
  const savedMin = process.env.DSH_RACCOON_MIN_INTERVAL_MS
  const savedBase = process.env.DSH_RACCOON_429_BASE_DELAY_MS
  const savedMax = process.env.DSH_RACCOON_429_MAX_RETRIES
  process.env.DSH_RACCOON_MIN_INTERVAL_MS = '0'
  process.env.DSH_RACCOON_429_BASE_DELAY_MS = '15'
  process.env.DSH_RACCOON_429_MAX_RETRIES = '2'
  try {
    // 4a. 单号瞬时 429 → 适配器内冷静退避重试并成功
    mod.RACCOON_ACCOUNT_COOLDOWNS.clear()
    let calls429 = 0
    let retryHeadersSeen = []
    let bodySeen = null
    const adapter429 = new mod.RaccoonAdapter({
      resolveCredential: async () => ({ access_token: 'tok-single', office_identity: 'personal' }),
      refresh: async () => {},
      fetchImpl: async (_url, init) => {
        calls429 += 1
        retryHeadersSeen.push(init.headers['X-Stainless-Retry-Count'])
        bodySeen = JSON.parse(init.body)
        if (calls429 === 1) {
          return new Response(JSON.stringify({ code: 200103, message: 'limiter_request_error' }), { status: 429 })
        }
        return new Response('OK', { status: 200 })
      },
    })
    const chunks = []
    for await (const c of adapter429.stream({ model: 'sn-sensenova-6-8-flash', messages: [{ role: 'user', content: 'hi' }], sessionId: 's-429' })) {
      chunks.push(c)
    }
    check('单号瞬时 429 内部退避重试并成功', calls429 === 2 && chunks[0]?.text === 'OK', `calls=${calls429}`)
    check('重试时 X-Stainless-Retry-Count 递增', retryHeadersSeen.join(',') === '0,1', retryHeadersSeen.join(','))
    check('请求体携带 stream_options.include_usage=true', bodySeen?.stream_options?.include_usage === true)

    // 4b. 单号 200108 → 绝不重试轰炸，立即抛不可重试 QUOTA_EXCEEDED
    mod.RACCOON_ACCOUNT_COOLDOWNS.clear()
    let calls108 = 0
    const adapter108 = new mod.RaccoonAdapter({
      resolveCredential: async () => ({ access_token: 'tok-108', office_identity: 'personal' }),
      refresh: async () => {},
      fetchImpl: async () => {
        calls108 += 1
        return new Response(JSON.stringify({ code: 200108, details: '系统检测到当前账号存在异常调用，模型调用功能已暂时受限' }), { status: 429 })
      },
    })
    let err108
    try {
      for await (const _ of adapter108.stream({ model: 'sn-sensenova-6-8-flash', messages: [{ role: 'user', content: 'hi' }] })) {}
    } catch (e) {
      err108 = e
    }
    check('200108 单号只发 1 次不轰炸且抛非重试 QUOTA_EXCEEDED', calls108 === 1 && err108?.code === 'QUOTA_EXCEEDED', `calls=${calls108} code=${err108?.code}`)

    // 4c. 双号池：A 命中 200109 → 标记冷却、立刻切 B 成功，后续跨模型也跳过 A
    mod.RACCOON_ACCOUNT_COOLDOWNS.clear()
    const rateLimitsRecorded = []
    const selectedIds = []
    const accounts = [
      { id: 'acc-a', provider: 'raccoon', enabled: true, credentialRef: 'REF_A', modelRateLimits: {}, cred: { access_token: 'tok-a', office_identity: 'personal' } },
      { id: 'acc-b', provider: 'raccoon', enabled: true, credentialRef: 'REF_B', modelRateLimits: {}, cred: { access_token: 'tok-b', office_identity: 'personal' } },
    ]
    const mockPool = {
      async listAccounts() { return accounts },
      async getAvailableAccount(_p, _m, exclude) {
        for (const a of accounts) {
          if (exclude && exclude.has(a.id)) continue
          return { entry: a, credential: a.cred }
        }
        return null
      },
      async updateModelRateLimit(id, model, resetAt) {
        rateLimitsRecorded.push({ id, model, resetAt })
      },
    }
    const tokensUsed = []
    const adapterPool = new mod.RaccoonAdapter({
      accountPool: mockPool,
      onAccountSelected: (id) => selectedIds.push(id),
      resolveCredential: async () => void 0,
      refresh: async () => {},
      fetchImpl: async (_url, init) => {
        tokensUsed.push(init.headers.Authorization)
        if (init.headers.Authorization === 'Bearer tok-a') {
          return new Response(JSON.stringify({ code: 200109, details: '检测到异常调用或非官方客户端访问，账号已临时限制使用，限制将在几小时后自动解除' }), { status: 429 })
        }
        return new Response('FROM_B', { status: 200 })
      },
    })
    const outPool = []
    for await (const c of adapterPool.stream({ model: 'sn-sensenova-6-8-flash', messages: [{ role: 'user', content: 'hi' }] })) outPool.push(c)
    check('200109 自动切号到账号 B 成功', outPool[0]?.text === 'FROM_B' && tokensUsed.join(',') === 'Bearer tok-a,Bearer tok-b', tokensUsed.join(','))
    check('200109 写入账号 A 2h 冷却并更新 ledger 选号', rateLimitsRecorded.length === 1 && rateLimitsRecorded[0].id === 'acc-a' && selectedIds.join(',') === 'acc-a,acc-b')
    // 第二次换另一个模型，仍应自动跳过已冷却的账号 A
    tokensUsed.length = 0
    for await (const _ of adapterPool.stream({ model: 'sn-glm-5-3', messages: [{ role: 'user', content: 'hi2' }] })) {}
    check('账号级冷却跨模型生效（直接走 B，不碰 A）', tokensUsed.join(',') === 'Bearer tok-b', tokensUsed.join(','))

    // 4d. 非鉴权 403 不触发 refresh
    let refreshCount403 = 0
    const adapter403 = new mod.RaccoonAdapter({
      resolveCredential: async () => ({ access_token: 'tok-403', office_identity: 'personal' }),
      refresh: async () => { refreshCount403 += 1 },
      fetchImpl: async () => new Response(JSON.stringify({ code: 200202, message: '无权限' }), { status: 403 }),
    })
    let err403
    try {
      for await (const _ of adapter403.stream({ model: 'sn-sensenova-6-8-flash', messages: [{ role: 'user', content: 'hi' }] })) {}
    } catch (e) {
      err403 = e
    }
    check('非鉴权 403 不调 refresh 且抛 PERMISSION_DENIED', refreshCount403 === 0 && err403?.code === 'PERMISSION_DENIED', `refresh=${refreshCount403} code=${err403?.code}`)
  } finally {
    if (savedMin === undefined) delete process.env.DSH_RACCOON_MIN_INTERVAL_MS
    else process.env.DSH_RACCOON_MIN_INTERVAL_MS = savedMin
    if (savedBase === undefined) delete process.env.DSH_RACCOON_429_BASE_DELAY_MS
    else process.env.DSH_RACCOON_429_BASE_DELAY_MS = savedBase
    if (savedMax === undefined) delete process.env.DSH_RACCOON_429_MAX_RETRIES
    else process.env.DSH_RACCOON_429_MAX_RETRIES = savedMax
  }
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
