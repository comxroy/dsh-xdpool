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

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
