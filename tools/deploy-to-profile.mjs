/**
 * Copy this checkout's build output into the profile DSH actually loads.
 *
 * WHY A SCRIPT
 *
 * Editing `src/` changes nothing on its own: the host reads `lib/*.js` out of
 * `~/.dsh/profiles/<profile>/node_modules/dsh-xdpool/`, and `vendor/channel-pack/pack.js`
 * next to it. Copying four files by hand is exactly the step people skip, and the resulting
 * symptom ("I rebuilt and nothing changed") looks like a build bug.
 *
 * WHAT IT TOUCHES
 *
 * Only the installed copy's `package.json`, `lib/` and `vendor/channel-pack/pack.js`.
 * Nothing is deleted, nothing outside that one package directory is written, and a
 * timestamped backup of the previous `package.json` + `lib/` + pack.js lands in
 * `--backup` (default `D:\xdpool-backups\<stamp>`) before anything is overwritten.
 *
 * WHAT IT CANNOT DO
 *
 * Restart the host. `lib/index.js` and `pack.js` are loaded once per process, so the backend
 * half only takes effect after a restart; `lib/client.js` is a browser bundle and takes effect
 * on the next page refresh. The script prints which is which instead of implying both are live.
 *
 * @module tools/deploy-to-profile
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')

/** The files that make up a deployment, relative to the repository root. */
const FILES = [
  'package.json',
  'lib/index.js',
  'lib/index.d.ts',
  'lib/bin.js',
  'lib/client.js',
  'vendor/channel-pack/pack.js',
]

/** Markers each patch leaves in pack.js — used to prove the built pack is the patched one. */
const MARKERS = [
  '[xdpool-local] RACCOON_THINKING_LEVELS',
  '[xdpool-local] CODEARTS_EFFORT_LABELS',
  '[xdpool-local] CATALOG_REFRESH_RPC',
  '[xdpool-local] AUTO_CHECKIN_RUN_NOW',
  '[xdpool-local] CATALOG_TTL_EMPTY_ENV',
]

function parseArgs(argv) {
  const options = { profile: undefined, backup: undefined, dryRun: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') { options.dryRun = true; continue }
    if (arg === '--profile') { options.profile = argv[i + 1]; i += 1; continue }
    if (arg === '--backup') { options.backup = argv[i + 1]; i += 1; continue }
    throw new Error(`未知参数：${arg}（可用：--profile <dir> --backup <dir> --dry-run）`)
  }
  return options
}

/**
 * Find the installed package directory.
 *
 * The host exports `DSH_PROFILE_DIR` into plugins it loads, but this script runs from a plain
 * shell where the variable is usually absent — so the same fallback chain the plugin itself
 * uses (`src/update-install.ts`) applies here too.
 */
function resolveInstalledDir(profile) {
  const candidates = []
  if (profile !== undefined) candidates.push(join(profile, 'node_modules', 'dsh-xdpool'))
  if (process.env['DSH_PROFILE_DIR'] !== undefined) {
    candidates.push(join(process.env['DSH_PROFILE_DIR'], 'node_modules', 'dsh-xdpool'))
  }
  if (process.env['DSH_HOME'] !== undefined) {
    candidates.push(join(process.env['DSH_HOME'], 'profiles', 'desktop', 'node_modules', 'dsh-xdpool'))
  }
  candidates.push(join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-xdpool'))
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
  throw new Error([
    '找不到已安装的 dsh-xdpool。',
    '试过：',
    ...candidates.map(candidate => `  ${candidate}`),
    '用 --profile <profile 目录> 指定。',
  ].join('\n'))
}

/** A backup directory name that sorts chronologically and reads in Chinese. */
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

function main() {
  const options = parseArgs(process.argv.slice(2))
  const installed = resolveInstalledDir(options.profile)
  const installedVersion = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')).version
  const sourceVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version

  console.log(`仓库：    ${ROOT}（${sourceVersion}）`)
  console.log(`安装位置：${installed}（${installedVersion}）`)
  if (sourceVersion !== installedVersion) {
    console.log(`注意：两边版本号不同（${sourceVersion} ≠ ${installedVersion}）—— 只是本地定制，不影响加载。`)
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
    for (const relative of FILES) console.log(`  ${relative} → ${join(installed, relative)}`)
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

  for (const relative of FILES) {
    const source = join(ROOT, relative)
    const target = join(installed, relative)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(source, target)
    console.log(`  ${relative}  ${human(statSync(source).size)}`)
  }

  const installedPack = readFileSync(join(installed, 'vendor/channel-pack/pack.js'), 'utf8')
  const stillAbsent = MARKERS.filter(marker => !installedPack.includes(marker))
  if (stillAbsent.length > 0) {
    throw new Error(`复制后校验失败，pack.js 里仍缺：${stillAbsent.join('、')}`)
  }
  console.log('\n校验：安装后的 pack.js 带全部定制补丁标记。')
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
