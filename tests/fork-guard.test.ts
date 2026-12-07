import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { POOL_FORK, POOL_VERSION } from '../src/version.ts'

/**
 * 定制版的「一键更新」必须不可达。
 *
 * 那一步从 npm 拉 `dsh-xdpool` 的发布版覆盖 profile —— 装上去的是**上游原版**，本仓库五组
 * `[xdpool-local]` pack 补丁和前端改动会被整片抹掉，而界面上不会留下任何痕迹。
 *
 * 守的是**界面**：`UpdatePanel` 在检出上游新版时不能渲染那个按钮，只能给出合并说明。
 * 后端 `updateToLatest()` 保持与上游一致（不额外加守卫）——两个理由：
 *   1. 没有入口的接口不该为一处 UI 决策去改后端，`lib/index.js` 因此能与上游逐字节一致，
 *      合并上游时不会平白多出几百行 diff；
 *   2. 真要有人直接打那个接口，`pre-update-backup.ts` 仍会先把账号与设置备份一份。
 */
describe('定制版的一键更新守卫', () => {
  it('POOL_FORK 说明了这是哪个 fork', () => {
    expect(POOL_FORK.length).toBeGreaterThan(0)
  })

  it('版本号与所基于的上游版本一致（不带预发布后缀）', () => {
    // 带 `-comxroy.1` 会被 compareVersions 判为「比 3.0.7 旧」，更新面板反而提示「发现新版本」。
    expect(POOL_VERSION).toMatch(/^\d+\.\d+\.\d+$/u)
  })

  it('检出上游新版时，面板不渲染「立即更新」按钮', () => {
    const panel = readFileSync(new URL('../src/client/UpdatePanel.tsx', import.meta.url), 'utf8')
    // 定制分支必须排在「有新版本」的原版分支之前，否则按钮仍会先命中。
    const forkBranch = panel.indexOf('POOL_FORK.length > 0')
    const installButton = panel.indexOf('立即更新到 v')
    expect(forkBranch).toBeGreaterThan(0)
    expect(installButton).toBeGreaterThan(0)
    expect(forkBranch).toBeLessThan(installButton)
    // 定制分支里给出的是合并命令，不是安装动作。
    expect(panel).toContain('git merge upstream/main')
    expect(panel).toContain('tools/patch-pack-*.mjs')
  })

  it('守护注释指向的文档真的在仓库里，且七个补丁标记齐全', () => {
    const doc = readFileSync(new URL('../CUSTOMIZATIONS.md', import.meta.url), 'utf8')
    expect(doc).toContain('upstream')
    for (const marker of [
      'RACCOON_THINKING_LEVELS',
      'RACCOON_CLIENT_HARDENING',
      'CODEARTS_EFFORT_LABELS',
      'CATALOG_REFRESH_RPC',
      'AUTO_CHECKIN_RUN_NOW',
      'AUTO_CHECKIN_DAILY_TIMER',
      'CATALOG_TTL_EMPTY_ENV',
    ]) {
      expect(doc).toContain(marker)
    }
  })

  it('ChannelPoolSection 与 CreditDot 保留模型目录刷新 RPC、pack 强制签到、pack 账号切换与宿主 modelDirectories 接线', () => {
    const section = readFileSync(new URL('../src/client/ChannelPoolSection.tsx', import.meta.url), 'utf8')
    const dot = readFileSync(new URL('../src/client/CreditDot.tsx', import.meta.url), 'utf8')
    expect(section).toContain("callPack('model.refreshCatalog'")
    expect(section).toContain("callPack('usage.autoCheckin', { force: true })")
    expect(section).toContain('statuses: laneRegionOf(provider) !== undefined ? laneCheckin : statuses')
    expect(section).toContain('promotePackAccount(')
    expect(dot).toContain('promotePackAccount(')
    expect(dot).toContain('getModelDirectories')
    expect(dot).toContain('data-provider-id')
  })
})
