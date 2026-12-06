/**
 * The plugin's own version, hand-maintained for the browser bundle.
 *
 * The card ships as `lib/client.js`, served to the host dialog as a browser
 * script: `package.json` is neither reachable nor guaranteed to be the file
 * the running build came from. A manifest lying next to the code is worse than
 * a number a test keeps honest.
 *
 * `tests/version-sync.test.ts` fails when this drifts from `package.json`, so
 * the release checklist cannot ship a card that calls itself the wrong version.
 *
 * @module dsh-xdpool/version
 */
export const POOL_VERSION = '3.1.10' // x-release-please-version

/**
 * 这是个人 fork —— 不是上游发布版。
 *
 * 为什么要写成一个常量、而不是靠版本号里带后缀：`compareVersions` 把预发布标签判为
 * 「比正式版旧」，带 `-comxroy.1` 会让更新面板反过来提示「发现新版本 3.1.10」。
 * 版本号保持与所基于的上游版本一致（合并上游时少一处冲突），身份靠这个常量表达。
 *
 * 它唯一的用处是让更新面板知道：**「立即更新」这条自动升级的路不能走**。
 * 那一步是从 npm 拉上游包覆盖 profile —— 会把本仓库的定制整片抹掉。定制版的升级方式是
 * `git merge upstream/main` 之后重放 `tools/` 下的补丁脚本，见 CUSTOMIZATIONS.md。
 */
export const POOL_FORK: string = 'comxroy/dsh-xdpool'
