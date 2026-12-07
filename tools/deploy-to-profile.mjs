/**
 * Copy this checkout's build output into the profile DSH actually loads,
 * and (when the profile pins `dsh-xdpool` via `file:<localDir>`) sync the
 * staged local plugin directory as well so future `pnpm install` runs never
 * silently revert `node_modules/dsh-xdpool` back to an old npm release.
 *
 * WHY UNLINK BEFORE COPY
 *
 * pnpm installs npm packages by hardlinking files from its content-addressed
 * store. Overwriting a hardlinked file in place (`copyFileSync` without unlink)
 * mutates the global pnpm store. Unlinking the target path first breaks any
 * hardlink cleanly before writing the new bytes.
 *
 * @module tools/deploy-to-profile
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')

/** The core build files synced into `node_modules/dsh-xdpool`. */
const FILES = [
  'package.json',
  'lib/index.js',
  'lib/index.d.ts',
  'lib/bin.js',
  'lib/client.js',
  'vendor/channel-pack/pack.js',
]

/** Full published package surface synced into a `file:` staged plugin dir. */
const PACKAGE_ENTRIES = [
  'package.json',
  'cordis.patch.yml',
  'screenshots.json',
  'README.md',
  'README.en.md',
  'CHANGELOG.md',
  'LICENSE',
  'lib',
  'vendor',
  'assets',
  'scripts',
]

/** Markers each patch leaves in pack.js — used to prove the built pack is the patched one. */
const MARKERS = [
  '[xdpool-local] RACCOON_THINKING_LEVELS',
  '[xdpool-local] RACCOON_CLIENT_HARDENING',
  '[xdpool-local] CODEARTS_EFFORT_LABELS',
  '[xdpool-local] CATALOG_REFRESH_RPC',
  '[xdpool-local] AUTO_CHECKIN_RUN_NOW',
  '[xdpool-local] AUTO_CHECKIN_DAILY_TIMER',
  '[xdpool-local] CATALOG_TTL_EMPTY_ENV',
]

function parseArgs(argv) {
  const options = { profile: undefined, backup: undefined, stageDir: undefined, dryRun: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') { options.dryRun = true; continue }
    if (arg === '--profile') { options.profile = argv[i + 1]; i += 1; continue }
    if (arg === '--backup') { options.backup = argv[i + 1]; i += 1; continue }
    if (arg === '--stage-dir') { options.stageDir = argv[i + 1]; i += 1; continue }
    throw new Error(`未知参数：${arg}（可用：--profile <dir> --stage-dir <dir> --backup <dir> --dry-run）`)
  }
  return options
}

function resolveProfileDir(profile) {
  const candidates = []
  if (profile !== undefined) candidates.push(profile)
  if (process.env['DSH_PROFILE_DIR'] !== undefined) candidates.push(process.env['DSH_PROFILE_DIR'])
  if (process.env['DSH_HOME'] !== undefined) candidates.push(join(process.env['DSH_HOME'], 'profiles', 'desktop'))
  candidates.push(join(homedir(), '.dsh', 'profiles', 'desktop'))
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'node_modules', 'dsh-xdpool', 'package.json'))) return candidate
  }
  throw new Error([
    '找不到已安装的 dsh-xdpool。',
    '试过：',
    ...candidates.map(candidate => `  ${join(candidate, 'node_modules', 'dsh-xdpool')}`),
    '用 --profile <profile 目录> 指定。',
  ].join('\n'))
}

function resolveFileDepDir(profileDir) {
  const pkgPath = join(profileDir, 'package.json')
  if (!existsSync(pkgPath)) return { spec: undefined, dir: undefined }
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    const spec = pkg?.dependencies?.['dsh-xdpool']
    if (typeof spec !== 'string') return { spec: undefined, dir: undefined }
    if (!spec.startsWith('file:')) return { spec, dir: undefined }
    const raw = spec.slice('file:'.length)
    return { spec, dir: isAbsolute(raw) ? resolve(raw) : resolve(profileDir, raw) }
  } catch {
    return { spec: undefined, dir: undefined }
  }
}

function defaultBackupDir() {
  const stamp = new Date().toISOString().replace(/[-:]/gu, '').replace(/\..*$/u, '').replace('T', '-')
  const drive = process.env['SystemDrive'] ?? 'C:'
  return join(`${drive}\\`, 'xdpool-backups', stamp)
}

function human(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} kB`
  return `${String(bytes)} B`
}

/** Break any NTFS hardlink before copying so pnpm's global store is never mutated. */
function copyUnlinked(source, target) {
  mkdirSync(dirname(target), { recursive: true })
  if (existsSync(target)) unlinkSync(target)
  copyFileSync(source, target)
}

function syncStageDir(stageDir) {
  mkdirSync(stageDir, { recursive: true })
  for (const entry of PACKAGE_ENTRIES) {
    const src = join(ROOT, entry)
    if (!existsSync(src)) continue
    const dst = join(stageDir, entry)
    const st = statSync(src)
    if (st.isDirectory()) {
      rmSync(dst, { recursive: true, force: true })
      cpSync(src, dst, { recursive: true })
    } else {
      copyUnlinked(src, dst)
    }
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const profileDir = resolveProfileDir(options.profile)
  const installed = join(profileDir, 'node_modules', 'dsh-xdpool')
  const fileDep = resolveFileDepDir(profileDir)
  const stageDir = options.stageDir ?? fileDep.dir
  const installedVersion = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')).version
  const sourceVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version

  console.log(`仓库：    ${ROOT}（${sourceVersion}）`)
  console.log(`安装位置：${installed}（${installedVersion}）`)
  if (stageDir !== undefined) {
    console.log(`本地源：  ${stageDir}（${fileDep.spec ?? '--stage-dir'}）`)
  } else if (fileDep.spec !== undefined) {
    console.log(`⚠️  警告：${join(profileDir, 'package.json')} 仍固定 "dsh-xdpool": "${fileDep.spec}"`)
    console.log('    后续安装/更新任何插件触发 pnpm install 时，会把它静默覆盖回该 npm 版本并抹掉所有定制补丁！')
    const suggested = join(homedir(), '.dsh', 'plugins', 'dsh-xdpool').replaceAll('\\', '/')
    console.log(`    建议改为 "file:${suggested}" 并同步本地源目录。`)
  }

  // 先证明要装的东西是对的，再动目标目录。
  const missing = FILES.filter(relative => !existsSync(join(ROOT, relative)))
  if (missing.length > 0) {
    throw new Error(`构建产物不齐，先跑一次构建：缺 ${missing.join('、')}`)
  }
  const packSource = readFileSync(join(ROOT, 'vendor/channel-pack/pack.js'), 'utf8')
  const absent = MARKERS.filter(marker => !packSource.includes(marker))
  if (absent.length > 0) {
    throw new Error([
      'vendor/channel-pack/pack.js 里缺少本 fork 的补丁标记，装上去等于装了个上游原版：',
      ...absent.map(marker => `  ${marker}`),
      '先跑 CUSTOMIZATIONS.md 里列出的 patch 脚本，再重新构建。',
    ].join('\n'))
  }

  const backup = options.backup ?? defaultBackupDir()
  if (options.dryRun) {
    console.log('\n--dry-run：不会写任何文件。将要做的：')
    if (stageDir !== undefined) console.log(`  同步完整发布目录 → ${stageDir}`)
    for (const relative of FILES) console.log(`  ${relative} → ${join(installed, relative)}（先断开硬链接）`)
    console.log(`  覆盖前备份到 ${backup}`)
    return
  }

  mkdirSync(backup, { recursive: true })
  for (const relative of FILES) {
    const target = join(installed, relative)
    if (!existsSync(target)) continue
    const saved = join(backup, relative)
    mkdirSync(dirname(saved), { recursive: true })
    copyFileSync(target, saved)
  }
  console.log(`\n旧产物已备份到 ${backup}`)

  if (stageDir !== undefined) {
    syncStageDir(stageDir)
    console.log(`已同步本地 file: 源目录：${stageDir}`)
  }

  for (const relative of FILES) {
    const source = join(ROOT, relative)
    const target = join(installed, relative)
    copyUnlinked(source, target)
    console.log(`  ${relative}  ${human(statSync(source).size)}`)
  }

  const installedPack = readFileSync(join(installed, 'vendor/channel-pack/pack.js'), 'utf8')
  const stillAbsent = MARKERS.filter(marker => !installedPack.includes(marker))
  if (stillAbsent.length > 0) {
    throw new Error(`复制后校验失败，pack.js 里仍缺：${stillAbsent.join('、')}`)
  }
  console.log(`\n校验：安装后的 pack.js 带全部 ${String(MARKERS.length)} 项定制补丁标记，且已断开 pnpm store 硬链接。`)
  console.log('\n还差最后一步 ——')
  console.log('  · 后端（index.js / pack.js）：重启 DSH 才生效，进程里的模块换不掉。')
  console.log('  · 前端（client.js）：在界面按刷新即可，不用重启。')
}

try {
  main()
} catch (error) {
  console.error(`\n部署失败：${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
