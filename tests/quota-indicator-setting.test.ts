import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-dom', () => ({ createPortal: (node: unknown) => node }))

import {
  QUOTA_INDICATOR_FIELD,
  buildPromotedOrder,
  formatExpiryShort,
  formatResetDuration,
  markPrimaryPackAccount,
  nearestCooldownUntil,
  normalizeProviderId,
  parseModelDisplayCaption,
  readQuotaIndicator,
  resolveAuthoritativeProviderId,
  resolveQuotaTone,
  splitCreditPackages,
} from '../src/client/quota-indicator.ts'
import {
  accountItemsFromPack,
  modelKey,
  pickLane,
  readDirectorySelection,
  sameModel,
} from '../src/client/CreditDot.tsx'
import { installPackRpc, promotePackAccount } from '../src/client/channel-rpc.ts'
import { apply, type WorkBuddyClientContext } from '../src/client/index.tsx'

const indexSrc = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
const poolCardSrc = readFileSync(new URL('../src/client/PoolCard.tsx', import.meta.url), 'utf8')
const dotSrc = readFileSync(new URL('../src/client/CreditDot.tsx', import.meta.url), 'utf8')
const dotCssSrc = readFileSync(new URL('../src/client/credit-dot-css.ts', import.meta.url), 'utf8')
const localesSrc = readFileSync(new URL('../src/client/locales.ts', import.meta.url), 'utf8')

describe('quotaIndicator setting reader', () => {
  it('defaults to true when scope or field is absent (fail-open)', () => {
    expect(readQuotaIndicator(undefined)).toBe(true)
    expect(readQuotaIndicator({ getSnapshot: () => ({}) })).toBe(true)
    expect(readQuotaIndicator({ getSnapshot: () => ({ value: {} }) })).toBe(true)
    expect(readQuotaIndicator({ getSnapshot: () => ({ value: { [QUOTA_INDICATOR_FIELD]: true } }) })).toBe(true)
    expect(readQuotaIndicator({ getSnapshot: () => { throw new Error('locked') } })).toBe(true)
  })

  it('returns false only when explicitly disabled', () => {
    expect(readQuotaIndicator({ getSnapshot: () => ({ value: { [QUOTA_INDICATOR_FIELD]: false } }) })).toBe(false)
  })
})

describe('resolveQuotaTone visual states', () => {
  it('distinguishes error, loading, nodata, unmetered, empty, low, and ok', () => {
    expect(resolveQuotaTone({
      failed: true, hasSnapshot: false, metered: false, hasChannel: false,
      total: undefined, unit: '', baseline: 0, spent: undefined,
    })).toBe('error')

    expect(resolveQuotaTone({
      failed: false, hasSnapshot: false, metered: false, hasChannel: false,
      total: undefined, unit: '', baseline: 0, spent: undefined,
    })).toBe('loading')

    // Missing channel or unread balance must be nodata, never fake 0% / empty.
    expect(resolveQuotaTone({
      failed: false, hasSnapshot: true, metered: true, hasChannel: false,
      total: undefined, unit: '积分', baseline: 0, spent: undefined,
    })).toBe('nodata')

    expect(resolveQuotaTone({
      failed: false, hasSnapshot: true, metered: true, hasChannel: true,
      total: undefined, unit: '积分', baseline: 0, spent: undefined,
    })).toBe('nodata')

    expect(resolveQuotaTone({
      failed: false, hasSnapshot: true, metered: false, hasChannel: true,
      total: undefined, unit: '', baseline: 0, spent: undefined,
    })).toBe('unmetered')

    expect(resolveQuotaTone({
      failed: false, hasSnapshot: true, metered: true, hasChannel: true,
      total: 0, unit: '积分', baseline: 100, spent: 100,
    })).toBe('empty')

    // Low by remaining ratio <= 15%
    expect(resolveQuotaTone({
      failed: false, hasSnapshot: true, metered: true, hasChannel: true,
      total: 120, unit: '积分', baseline: 1000, spent: 880,
    })).toBe('low')

    // Low by absolute points <= 100
    expect(resolveQuotaTone({
      failed: false, hasSnapshot: true, metered: true, hasChannel: true,
      total: 80, unit: '积分', baseline: 80, spent: 0,
    })).toBe('low')

    // Low by percentage <= 15%
    expect(resolveQuotaTone({
      failed: false, hasSnapshot: true, metered: true, hasChannel: true,
      total: 12, unit: '%', baseline: 100, spent: 88,
    })).toBe('low')

    // Healthy
    expect(resolveQuotaTone({
      failed: false, hasSnapshot: true, metered: true, hasChannel: true,
      total: 14089, unit: '积分', baseline: 14500, spent: 411,
    })).toBe('ok')
  })
})

describe('reset time helpers', () => {
  it('formats durations cleanly in zh and en', () => {
    expect(formatResetDuration(20_000, 'zh')).toBe('不到 1 分钟')
    expect(formatResetDuration(20_000, 'en')).toBe('<1m')
    expect(formatResetDuration(12 * 60_000, 'zh')).toBe('12 分钟')
    expect(formatResetDuration(90 * 60_000, 'zh')).toBe('1 小时 30 分')
    expect(formatResetDuration(120 * 60_000, 'en')).toBe('2h')
  })

  it('picks the earliest future cooldown expiry from status.accounts', () => {
    const now = Date.parse('2026-12-06T00:00:00.000Z')
    const past = now - 60_000
    const later = now + 30 * 60_000
    const sooner = now + 10 * 60_000
    expect(nearestCooldownUntil({
      accounts: [
        { id: 'a1', modelCooldowns: [{ modelId: 'm1', until: new Date(past).toISOString() }, { modelId: 'm2', until: new Date(later).toISOString() }] },
        { id: 'a2', modelCooldowns: [{ modelId: 'm3', until: sooner }] },
      ],
    }, now)).toBe(sooner)
    expect(nearestCooldownUntil({ accounts: [] }, now)).toBeUndefined()
  })
})

describe('runtime slot mounting and persistence behaviour', () => {
  function createHarness(initialValue: Record<string, unknown>) {
    let currentValue = { ...initialValue }
    const listeners = new Set<() => void>()
    const registered: { id: string; slot: string; disposed: boolean }[] = []

    const scope = {
      getSnapshot: () => ({ value: currentValue }),
      subscribe: (fn: () => void) => {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
      set: async (field: string, val: unknown) => {
        currentValue = { ...currentValue, [field]: val }
        for (const fn of listeners) fn()
        return true
      },
    }

    const ctx = {
      effect: (fn: () => void) => { fn() },
      locale: {
        register: () => () => {},
        bind: () => (key: string) => key,
      },
      slots: {
        inject: (_key: string, cb: () => unknown) => {
          const cleanup = cb()
          return typeof cleanup === 'function' ? (cleanup as () => void) : () => {}
        },
        register: (options: Record<string, unknown>) => {
          const entry = {
            id: String(options['id'] ?? ''),
            slot: String(options['name'] ?? ''),
            disposed: false,
          }
          registered.push(entry)
          return () => { entry.disposed = true }
        },
      },
      get: (serviceName: string) => {
        if (serviceName === 'configForms') {
          return {
            describe: () => ({ getSnapshot: () => ({ view: { namespaces: [{ ns: 'llm-xdpool' }] } }) }),
            get: () => scope,
          }
        }
        return undefined
      },
    } as unknown as WorkBuddyClientContext

    return { ctx, scope, registered }
  }

  it('splits expiring and permanent credits for both WorkBuddy and pack packages', () => {
    const now = Date.parse('2026-12-06T00:00:00.000Z')
    const in5d = now + 5 * 86_400_000
    const in25d = now + 25 * 86_400_000

    // WorkBuddy shape (remain + expiresAtMs)
    const wb = splitCreditPackages({
      total: 4378,
      packages: [
        { remain: 500, expiresAtMs: in25d },
        { remain: 3878 },
      ],
      now,
    })
    expect(wb.expiring).toBe(500)
    expect(wb.permanent).toBe(3878)
    expect(wb.nearestExpiryMs).toBe(in25d)

    // Login-channel pack shape (amount + expiresAt)
    const pack = splitCreditPackages({
      total: 1200,
      packages: [
        { amount: 200, expiresAt: in5d },
        { amount: 1000 },
      ],
      now,
    })
    expect(pack.expiring).toBe(200)
    expect(pack.permanent).toBe(1000)
    expect(pack.nearestExpiryMs).toBe(in5d)
    expect(formatExpiryShort(in5d, now)).toContain('5 天后')
  })

  it('normalizes host provider ids to channel lane ids', () => {
    expect(normalizeProviderId('xdpool')).toBe('buddy')
    expect(normalizeProviderId('xdpool-global')).toBe('workbuddy')
    expect(normalizeProviderId('xdpool-free')).toBe('free')
    expect(normalizeProviderId('xdpool-doubao')).toBe('doubao')
    expect(normalizeProviderId('channel-pack:trae')).toBe('trae')
    expect(normalizeProviderId('dsh-today')).toBe('dsh-today')
  })

  it('mounts by default, disposes immediately on toggle off, and remounts on toggle on', async () => {
    const { ctx, scope, registered } = createHarness({})
    apply(ctx)

    const dotEntries = () => registered.filter(item => item.id === 'xdpool-credit-dot')
    expect(dotEntries()).toHaveLength(1)
    expect(dotEntries()[0]?.slot).toBe('conversation.composer.dock')
    expect(dotEntries()[0]?.disposed).toBe(false)

    // Turn off at runtime: must dispose immediately (stops polling/observers)
    await scope.set(QUOTA_INDICATOR_FIELD, false)
    expect(dotEntries()).toHaveLength(1)
    expect(dotEntries()[0]?.disposed).toBe(true)

    // Turn back on at runtime: restores indicator immediately
    await scope.set(QUOTA_INDICATOR_FIELD, true)
    expect(dotEntries()).toHaveLength(2)
    expect(dotEntries()[1]?.disposed).toBe(false)
  })

  it('stays unmounted after restart when persisted as false', () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { ctx, registered } = createHarness({ [QUOTA_INDICATOR_FIELD]: false })
    apply(ctx)
    warn.mockRestore()

    const dotEntries = registered.filter(item => item.id === 'xdpool-credit-dot')
    expect(dotEntries).toHaveLength(0)
  })
})

describe('schema, UI switch, locales, and styling guardrails', () => {
  it('declares quotaIndicator in host Config with default true', () => {
    expect(indexSrc).toContain('quotaIndicator: asVolatile(z.boolean().default(true)')
  })

  it('wires the switch into PoolCard rail-foot using existing switch classes', () => {
    expect(poolCardSrc).toContain('QUOTA_INDICATOR_FIELD')
    expect(poolCardSrc).toContain('xdpool-quota-indicator-toggle')
    expect(poolCardSrc).toContain("'row.quotaIndicatorTitle'")
    expect(poolCardSrc).toContain('aria-checked={quotaIndicator}')
  })

  it('provides paired en and zh copy for all new setting and status keys', () => {
    const keys = [
      'row.quotaIndicatorTitle',
      'row.quotaIndicatorOn',
      'row.quotaIndicatorOff',
      'dot.statusOk',
      'dot.statusLow',
      'dot.statusEmpty',
      'dot.statusError',
      'dot.statusNoData',
      'dot.statusLoading',
      'dot.statusUnmetered',
      'dot.usedRatio',
      'dot.resetAt',
      'dot.resetDaily',
      'dot.resetCooldown',
    ]
    for (const key of keys) {
      const escaped = key.replace('.', '\\.')
      expect(localesSrc.match(new RegExp(`'${escaped}':`, 'g'))?.length, `${key} en+zh`).toBe(2)
    }
  })

  it('uses non-colour geometric marks and introduces zero infinite animations', () => {
    const cssRulesOnly = dotCssSrc.replace(/\/\*[\s\S]*?\*\//gu, '')
    expect(dotSrc).toContain('QuotaToneMark')
    expect(dotSrc).toContain('dsm-xdpool-dot-badge')
    expect(dotSrc).toContain('data-tone={tone}')
    expect(cssRulesOnly).not.toMatch(/infinite/iu)
    expect(cssRulesOnly).toContain('.dsm-xdpool-dotpanel .dsm-xdpool-dotroute')
    // Regression guard: .dsm-xdpool-dotaccts must NOT shrink to ~20px inside the flex panel
    expect(cssRulesOnly).toContain('.dsm-xdpool-dotpanel>*{flex-shrink:0}')
    expect(cssRulesOnly).toContain('.dsm-xdpool-dotaccts{display:flex;flex-direction:column;gap:6px;flex:none}')
  })
})

describe('authoritative provider resolution & pack account switching', () => {
  const makeLane = (id: string, name: string, total: number, models: { id: string; name: string }[], accounts = 1) => ({
    id,
    name,
    total,
    unit: '积分',
    metered: true,
    accounts,
    accountItems: [],
    spent: 0,
    tokensToday: 0,
    served: false,
    models,
  })

  it('never confuses Raccoon and Loomy when both publish DeepSeek-V4.1-Flash-1017', () => {
    const raccoon = makeLane('raccoon', 'Raccoon', 14681, [
      { id: 'sn-deepseek-v4-1-flash-1017', name: 'DeepSeek-V4.1-Flash-1017 · x0.25' },
    ], 2)
    const loomy = makeLane('loomy', 'Loomy', 10000, [
      { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek-V4.1-Flash-1017 · x0.25' },
    ], 1)
    const trae = makeLane('trae', 'TRAE', 1663, [
      { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek-V4.1-Flash-1017 · x0.5' },
    ], 1)
    const lanes = new Map([
      ['raccoon', raccoon],
      ['loomy', loomy],
      ['trae', trae],
    ])
    // Even if Loomy was the most recently called AND busiest today:
    const raw = {
      status: undefined,
      spendChannels: [{ channel: 'loomy', credits: 50, requests: 20, tokens: 100_000 }],
      spendRows: [{ channel: 'loomy', model: 'deepseek-v4.1-flash-1017', requests: 20 }],
      usage: [{ channel: 'loomy', region: '', model: 'deepseek-v4.1-flash-1017', at: Date.now() }],
    }

    // Selecting Raccoon MUST resolve to Raccoon, with Loomy & TRAE in candidates
    const pickRaccoon = pickLane('DeepSeek-V4.1-Flash-1017', 0.25, raw, lanes, {
      provider: 'raccoon',
      modelId: 'sn-deepseek-v4-1-flash-1017',
      model: 'DeepSeek-V4.1-Flash-1017',
      multiplier: 0.25,
    })
    expect(pickRaccoon.lane?.id).toBe('raccoon')
    expect(pickRaccoon.why).toBe('当前选择')
    expect(pickRaccoon.candidates.map(c => c.id)).toContain('loomy')
    expect(pickRaccoon.candidates.map(c => c.id)).toContain('trae')

    // Selecting Loomy MUST resolve to Loomy, NOT Raccoon (even though Raccoon has more credits!)
    const pickLoomy = pickLane('DeepSeek-V4.1-Flash-1017', 0.25, raw, lanes, {
      provider: 'loomy',
      modelId: 'deepseek-v4.1-flash-1017',
      model: 'DeepSeek-V4.1-Flash-1017',
      multiplier: 0.25,
    })
    expect(pickLoomy.lane?.id).toBe('loomy')
    expect(pickLoomy.why).toBe('当前选择')
    expect(pickLoomy.candidates.map(c => c.id)).toContain('raccoon')
  })

  it('synthesizes registered pack lane on cold start and isolates external providers', () => {
    const emptyLanes = new Map()
    const raw = {
      status: undefined,
      spendChannels: [],
      spendRows: [{ channel: 'loomy', model: 'deepseek-v4.1-flash-1017', requests: 5 }],
      usage: [],
    }
    const coldRaccoon = pickLane('DeepSeek-V4.1-Flash-1017', 0.25, raw, emptyLanes, {
      provider: 'raccoon',
      modelId: 'sn-deepseek-v4-1-flash-1017',
      model: 'DeepSeek-V4.1-Flash-1017',
      multiplier: 0.25,
    })
    expect(coldRaccoon.lane?.id).toBe('raccoon')
    expect(coldRaccoon.lane?.metered).toBe(true)

    const official = pickLane('DeepSeek-V4.1-Flash-1017', undefined, raw, emptyLanes, {
      provider: 'deepseek-account',
      providerName: 'DeepSeek 账号',
      modelId: 'deepseek-v4.1-flash-1017',
      model: 'DeepSeek-V4.1-Flash-1017',
      multiplier: undefined,
    })
    expect(official.lane?.id).toBe('deepseek-account')
    expect(official.lane?.name).toBe('DeepSeek 账号')
    expect(official.lane?.metered).toBe(false)
  })

  it('reads authoritative selection from DSH modelDirectories store and parses captions', () => {
    const sel = readDirectorySelection({
      getSnapshot: () => ({
        current: { provider: 'raccoon', model: 'sn-deepseek-v4-1-flash-1017', reasoningEffort: 'level_3' },
        groups: [
          {
            id: 'raccoon',
            provider: { id: 'raccoon', name: 'Raccoon 商汤' },
            models: [{ id: 'sn-deepseek-v4-1-flash-1017', name: 'DeepSeek-V4.1-Flash-1017 · x0.25' }],
          },
        ],
      }),
      subscribe: () => () => {},
    })
    expect(sel).toEqual({
      provider: 'raccoon',
      providerName: 'Raccoon 商汤',
      modelId: 'sn-deepseek-v4-1-flash-1017',
      model: 'DeepSeek-V4.1-Flash-1017',
      multiplier: 0.25,
    })
    expect(parseModelDisplayCaption('Qwen4 · 限时免费')).toEqual({ model: 'Qwen4', multiplier: 0 })
    expect(parseModelDisplayCaption('DeepSeek · x0.25→x0.12')).toEqual({ model: 'DeepSeek', multiplier: 0.12 })
    expect(resolveAuthoritativeProviderId('xdpool-aggregate', 'openrouter/deepseek-r1')).toBe('openrouter')
    expect(resolveAuthoritativeProviderId('xdpool', 'hy4-preview')).toBe('buddy')
    expect(sameModel(modelKey('sn-deepseek-v4-1-flash-1017'), modelKey('DeepSeek-V4.1-Flash-1017'))).toBe(true)
  })

  it('marks primary pack account by array order and promotes target account via account.reorder', async () => {
    expect(buildPromotedOrder(['a1', 'a2', 'a3'], 'a2')).toEqual(['a2', 'a1', 'a3'])
    expect(buildPromotedOrder(['a1', 'a2'], 'missing')).toBeUndefined()

    const marked = markPrimaryPackAccount([
      { id: 'a0', disabled: true },
      { id: 'a1', disabled: false },
      { id: 'a2', disabled: false },
    ])
    expect(marked.map(a => [a.id, a.preferred])).toEqual([['a0', false], ['a1', true], ['a2', false]])

    const summary = accountItemsFromPack(
      [
        { id: 'raccoon-1', nickname: 'Sofia', enabled: true },
        { id: 'raccoon-2', nickname: 'Ryu', enabled: true },
      ],
      [
        { accountId: 'raccoon-1', balance: { total: 8000 } },
        { accountId: 'raccoon-2', balance: { total: 6681 } },
      ],
      true,
    )
    expect(summary.total).toBe(14681)
    expect(summary.items.map(i => [i.id, i.preferred, i.total])).toEqual([
      ['raccoon-1', true, 8000],
      ['raccoon-2', false, 6681],
    ])

    // Verify promotePackAccount calls account.list then account.reorder with exact permutation
    const calls: { method: string; payload: Record<string, unknown> }[] = []
    installPackRpc({
      get: (name: string) => name === 'connection' ? {
        rpc: {
          call: async (_target: string, _svc: string, args: { method: string; payload: Record<string, unknown> }) => {
            calls.push(args)
            if (args.method === 'account.list') {
              return {
                ok: true,
                value: {
                  accounts: [
                    { id: 'raccoon-9b4d7913', provider: 'raccoon', nickname: 'RaccoonSofia (1696)', enabled: true },
                    { id: 'raccoon-7dca5d84', provider: 'raccoon', nickname: 'Ryu (1696)', enabled: true },
                  ],
                },
              }
            }
            if (args.method === 'account.reorder') {
              return { ok: true, value: undefined }
            }
            return { ok: false, error: { message: 'unexpected' } }
          },
        },
      } : undefined,
    })
    const res = await promotePackAccount('raccoon', 'raccoon-7dca5d84')
    expect(res.ok).toBe(true)
    expect(res.accounts?.map(a => a.id)).toEqual(['raccoon-7dca5d84', 'raccoon-9b4d7913'])
    expect(calls).toEqual([
      { method: 'account.list', payload: { provider: 'raccoon' } },
      { method: 'account.reorder', payload: { provider: 'raccoon', orderedIds: ['raccoon-7dca5d84', 'raccoon-9b4d7913'] } },
    ])
    installPackRpc(undefined)
  })
})
