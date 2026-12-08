# 本 fork 的定制点（与上游 XDTrees/dsh-xdpool 的差异）

本仓库是 [XDTrees/dsh-xdpool](https://github.com/XDTrees/dsh-xdpool) 的 fork（当前基于上游 **v3.3.1**）。
上游在 `upstream` remote，本 fork 在 `origin`。

维护方式：**每次上游发版后合并 `upstream/main`**，然后重跑本文件末尾列出的补丁脚本
（它们幂等：已打过就打印 `already patched` 并退出）。

改动范围严格限定在**已登录的七个渠道**（CodeArts、LobsterAI、Qoder 国际版、TRAE、Loomy、
Raccoon、豆包）内 —— 其中真正被改适配器行为的只有 CodeArts / LobsterAI / Raccoon 三家，
另外两处（目录刷新 RPC、自动签到立即执行）是**所有渠道共用**的基础设施，不是给某个渠道
单独开后门。

---

## 一、模型目录刷不新（以 LobsterAI 的 `qwen-4-max` 为例）

### 症状

LobsterAI 官方客户端里已经有 `qwen-4-max`，插件里看不到；点「重新获取模型」，界面弹出
「模型列表已重新读取」，但清单一个都没变。

### 三层原因（都修了）

1. **那条路由刷不到 pack**：`POST /dsh-xdpool/models/refresh`（3.0.9 起由 `/plugins/dsh-xdpool/...` 统一迁到 `/dsh-xdpool/`）走的是本插件自己的
   `seedCatalog()`，它只处理 `cn` / `global` 两个 WorkBuddy 区域。而 CodeArts / LobsterAI /
   Raccoon / TRAE / Loomy 的模型目录缓存活在 `vendor/channel-pack` 的各适配器实例里
   （`remoteModels`），跟这条路由完全没关系。
2. **失败被静默吞掉**：`LobsteraiAuth.fetchModels()` 里 `if (!response.ok) return []` 与
   `catch { return [] }`；上游 `ensureRemoteModels()` 见到空数组就当作「这次没拿到，保留旧缓存」。
   于是 **HTTP 403 + 40302「账号暂时无法使用相关服务」** 在界面上表现为「什么都没发生」。
3. **TTL 从没生效**：`remoteModelsStale()` 里 `Number(process.env.X ?? "")` 在变量未设置时
   等于 `Number("") === 0`，于是 TTL = 0，每次调用都判「已过期」——上游注释承诺的 10 分钟
   缓存实际上不存在，真正在控频的是 `RemoteCatalogGate` 的 30 秒冷却。

### 改法

- `tools/patch-pack-catalog-refresh.mjs`
  - 新增一次性强制刷新标记 `FORCED_CATALOG_REFRESH`（`WeakSet`）。删 `REMOTE_CATALOG_STAMP`
    没用 —— stamp 缺失时那个函数只会补一个新 stamp 再 `return false`。
  - 新增 `describeLobsteraiModelsFailure(response)`，把 `HTTP <status>`、`code=`、
    `message`、`data.accountAccess.restrictedUntil` 拼成一句人话。
  - `LobsteriAuth` 加 `lastModelsError` 字段；三处 `return []` 各自记下原因。
  - 新增 RPC `model.refreshCatalog`：剥掉两层 Proxy（`withDeadModelPruning` /
    `withContextBudgets`，两者都不转发 `RAW_ADAPTER`）→ 清 `catalogGate` 冷却 → 置强制
    刷新标记 → 调 `ensureRemoteModels()` 或 `loadModels()` → 回真实条目数与失败原因。
- `tools/patch-pack-catalog-ttl.mjs`：环境变量为空时按「未设置」处理。
- `src/client/ChannelPoolSection.tsx`　`refreshChannelModels()`：先打 pack 的
  `model.refreshCatalog`，**读响应**、报真实条数 / 真实失败原因；只有当该渠道压根没有
  pack 适配器（豆包 / Marvis）时才退回插件自己的路由，且这次会看 `response.ok` 与 body。

### 结果

LobsterAI 账号被服务端临时限制时，界面现在会直说：
`lobsterai 的模型没能更新：HTTP 403：code=40302 账号暂时无法使用相关服务，预计
2026-11-26 23:03:34 (UTC+08:00) 恢复…` —— 而不是假装刷新成功。

---

## 二、CodeArts「积分自动化 → 立即执行」没反应

### 症状

点「立即执行」，界面转一圈，CodeArts 的每日签到一次都没发生；只能回客户端手工签。

### 原因

那个按钮接的是 **WorkBuddy 的调度器**（`runAutomationJob` → `POOL_AUTOMATION_RUN_PATH` →
`WorkBuddyScheduler`），它只有 `checkin / report / tasks / streak / travel / compensation`
六个作业，**里面根本没有 CodeArts**。真正遍历所有渠道调 `credits.claimAll` 的是 channel-pack
的 `createAutoCheckin` —— 两套东西同名不同物。

`createAutoCheckin` 本身还有一道闸：`runIfDue()` 里「今天已跑过就直接 return」，
所以「立即执行」需要能绕过它。

### 改法

- `tools/patch-pack-checkin-run-now.mjs`：给 `createAutoCheckin` 加 `runNow()`
  （不看 `enabled`、不看 `lastDate`，但复用同一个 `inflight` 防并发点击），并在
  `usage.autoCheckin` 处理器最前面加 `force === true` 分支，返回跑完后的 `state()`。
- `src/client/ChannelPoolSection.tsx`：
  - 按 `isRegionLane`（WorkBuddy 国内版 / 国际版）与非 WorkBuddy 的 pack 渠道分流：
    - WorkBuddy 两条 lane 保留上游 `3.0.9` 的按任务运行面板（6 项任务「运行 / 强制重跑」）与底部「立即执行全部任务」（`WorkBuddyScheduler`）；
    - CodeArts 等 pack 渠道的「积分自动化」开关读写 pack 的 `usage.autoCheckin`，「立即执行」调 `usage.autoCheckin { force: true }`，并刷新余额与今日签到徽章，显示**这一家渠道**的结果（`state.channels` 里 `provider` 匹配的那条）；
    - `.policy-hint` 显示 `上一轮（今天）：…`，让「今天已领 / 无签到接口 / 出错」三种「跑了但没领到」的原因可以直接看见；
    - pack 不可用（被兄弟插件持有 / 尚未挂载）时退回原来的 WorkBuddy 调度器，行为与改动前一致。
  - 修复上游 `3.0.9` 合并残留瑕疵：`perProvider` 返回值原把 `statuses` 写成 `laneCheckin` 导致 `credits.status` 结果被丢弃，且合并缓存时 `previous?.statuses`（空数组 `[]`）会覆盖新结果；现改为 `statuses: laneRegionOf(provider) !== undefined ? laneCheckin : statuses` 及非空优先合并。

- `tools/patch-pack-checkin-daily-timer.mjs`（标记 `[xdpool-local] AUTO_CHECKIN_DAILY_TIMER`）：
  - 原 `createAutoCheckin.start()` 仅注册了一次启动后 30 秒的 `setTimeout`，DSH 桌面端常驻跨过 UTC+8 午夜后次日永不再自动签到；现补充每 30 分钟一次的轻量巡检定时器（`.unref?.()`、`stop()` 清理），跨日自动触发 `runIfDue()`；
  - 当一轮 `coversToday === 0`（如全部渠道未开启或失败）时，保留原 `lastDate` 以便重试，同时仍写回最新 `channels` / `lastResult` / `lastAt`，避免手动「立即执行」后仍显示昨天的旧状态。

---

## 二点五、会话页「XD Pool 额度摘要」渠道错乱与多账号不可见 / 无法切换

### 症状

1. 多家供应商提供同名模型（如商汤 Raccoon 与讯飞 Loomy 均提供 `DeepSeek-V4.1-Flash-1017`）时，在会话页点开「XD Pool 额度摘要」：选 Raccoon 显示 Loomy 的额度，选 Loomy 显示其他供应商的额度，卡片提示「依据：模型目录（多家都有，按倍率和余额推断）」。
2. Raccoon 配置了 2 个账号时，弹窗内「本渠道账号 (2)」下方卡片被挤压折叠不可见；且无论在弹窗还是账号池页点击切换/设为首选都无效，请求始终只打第一个账号。

### 根因

1. **未读取宿主权威 `provider`**：`CreditDot.tsx` 未订阅 DSH 宿主的 `modelDirectories` 服务，DOM 嗅探也只读了 `[data-model-id]` 而忽略了同一 `<span>` 上的 `[data-provider-id]`（且未限定在当前输入框内，可能命中下拉菜单 Portal）；`MutationObserver` 也未监听 `data-provider-id`，导致永远落入历史用量/模型目录盲猜。此外 Raccoon 的模型 id 带 `sn-` 前缀（`sn-deepseek-v4-1-flash-1017`），与显示名 `DeepSeek-V4.1-Flash-1017` 的 `modelKey` 不匹配，进一步被 Loomy 的 `deepseek-v4.1-flash-1017` 劫持。
2. **Flex 布局折叠**：`.dsm-xdpool-dotpanel` 为 `display:flex; flex-direction:column; max-height:490px; overflow-y:auto`，子项里只有 `.dsm-xdpool-dotaccts` 设了 `min-height:0`（且 `flex-shrink:1`），内容超出 490px 时整个账号列表容器被压缩到 ~20px。
3. **pack 渠道调错了 WorkBuddy 路由**：`CreditDot.switchChannelAccount` 与 `ChannelPoolSection.preferAccount` 对非 WorkBuddy 渠道一律 POST `POOL_ACCOUNT_PREFER_PATH`（仅校验 `WorkBuddyAccountPool`，对所有 channel-pack 账号直接返回 HTTP 400）；而 `vendor/channel-pack/pack.js` 的 `AccountPool.getAvailableAccount()` 按数组顺序取第一个可用账号，真正生效的接口是 `account.reorder`。

### 改法

- `src/client/index.tsx` + `src/client/CreditDot.tsx` + `src/client/quota-indicator.ts`：
  - 通过 `softGet('modelDirectories')` 软接入宿主 `modelDirectories.directoryFor(sessionId).store`，实时订阅当前会话权威 `(provider, model)`；回退到严格限定在当前 `[data-composer-seat]` 内触发按钮上的 `[data-provider-id][data-model-id]`；`MutationObserver` 同步监听 `data-provider-id` 与完整选择键。
  - `pickLane()` 拿到宿主权威 `provider` 后无条件绑定该渠道（冷启动无本地快照时从 `REGISTERED_CHANNELS` 补齐元数据并实时拉取 pack 的 `account.list` + `credits.balances`），外部供应商（如 `deepseek-account`）也不再被误归为 Loomy / Raccoon；`sameModel()` 兼容 `sn-` / `person-` 厂商前缀以准确列出「同一模型的其他渠道」。
- `src/client/credit-dot-css.ts`：
  - `.dsm-xdpool-dotpanel > *` 设置 `flex-shrink: 0`，`.dsm-xdpool-dotaccts` 改为 `flex: none`（去掉 `min-height: 0` 折叠），面板最大高度提升至 `min(600px, calc(100vh - 72px))`，并在账号数/渠道变化时重新测量定位，确保多账号卡片完整可见、流畅滚动。
- `src/client/channel-rpc.ts` + `src/client/CreditDot.tsx` + `src/client/ChannelPoolSection.tsx`：
  - 新增 `promotePackAccount(provider, accountId)`（先读 `account.list` 取准确排列，再调 `account.reorder` 将目标账号置顶）；
  - `CreditDot` 实时拉取 pack 的 `account.list`（含顺序与冷却态）和 `credits.balances`，自动标记首位启用账号为「首选」，点击另一账号「切换」立刻调 `account.reorder` 生效并同步本地快照；账号池页 `ChannelPoolSection` 的「设为首选」同步接入 `promotePackAccount`。

---

## 三、思考等级：Raccoon 补到官方六档，CodeArts 只能两态

### Raccoon

官方客户端（`商汤小浣熊` 的 `app.asar` → `/build/shared/client/raccoon-thinking.js`）里档位是

```js
raccoonThinkingLevels = ['off', 'level_1', 'level_2', 'level_3', 'level_4', 'level_5']
```

而且**每个模型的能力不同**（`GET /api/web/llm/v2/model_catalog` 每个模型的
`params.raccoon_thinking`）：

| 模型 | display_levels | default | can_disable |
| --- | --- | --- | --- |
| `sn-sensenova-6-8-flash` | 1,2,3,4,5 | level_1 | false |
| `sn-sensenova-6-8-flash-lite` | 1,2,4,5 | off | true |
| `sn-qwen4-max` | 1,3,5 | off | true |
| `sn-glm-5-3` / `sn-kimi-k3-1-pro` / `sn-glm-5-3-flash` | 1,3,5 | level_1 | false |
| `sn-deepseek-v4-1-flash-1017` | 1,3,5 | off | true |

上游 pack 里写死只有 `on` / `off` 两档，且从不读这个能力对象。

**字段真伪是实测出来的**（用「非法值是否被点名拒绝」判定）：

- 顶层 `raccoon_thinking_level: 'level_3'` → 200；传 `'zzz_bogus'` → **400**
  `{"code":100002,"message":"param raccoon_thinking_level invalid"}` ⇒ 真参数。
- `extra_body.raccoon_thinking_level` / `extra_body.thinking.level` /
  `top.thinking.level` / `top.reasoning_effort` / `_meta.raccoon_thinking_level` 等
  一律合法值非法值都 200 ⇒ 全是假字段。

改法（`tools/patch-pack-raccoon-thinking-levels.mjs`）：

- 档位表扩为 `off + level_1..level_5`，中文名「极简 / 较低 / 中等 / 较高 / 最高」。
- `normalizeRemoteModel()` 把 `params.raccoon_thinking` 带出来（`thinking` 字段），
  `fallbackToRemote2()` 也透传。
- `raccoonReasoningInfo(capability)` 按模型能力裁剪：`can_disable === true` 才出现 `off`，
  `display_levels` 有哪几档就只显示哪几档；`default_level` 不在列表里时抬到第一档
  （否则 DSH 会抛 `UNSUPPORTED_REASONING_EFFORT`）。
- `stream` 里发顶层 `raccoon_thinking_level`（`off` 不占这个字段，仍由
  `extra_body.thinking.type = disabled` 表达）。

### CodeArts

**服务端只认顶层 `thinking: { type: 'disabled' | 'enabled' }` 两态**，这是反复实测的结论：

- baseline `reasoning_tokens=111`；`thinking.type=disabled` → `0`（真的关掉）；
  `thinking.type=enabled` → `92`。
- 其余候选字段全部被**静默忽略**（合法值与非法值结果无差异，对照组
  `unknown_field: "zzz_bogus"` 也返回 200，说明这个网关对未知字段一律放行）：
  `thinking.effort` / `thinking.level` / `thinking.budget_tokens` / `reasoning.effort` /
  `reasoning.max_tokens` / 顶层 `effort` / `reasoning_effort` / `thinking_level` /
  `extra_body.thinking.level` / `enable_thinking` / `chat_template_kwargs.thinking` /
  `thinking_budget` / `thinking.content`。

所以**没有**给 CodeArts 编多档（那会是假的）。只做了语义化标签
（`tools/patch-pack-codearts-effort-labels.mjs`）：

- `on` → 「开启（默认深度）」，说明「服务端默认就开启深度思考，与不传该字段等价」；
- `off` → 「关闭（不思考）」，说明「不发送 thinking 字段，服务端就不会产生思考 token」。

> 踩坑记录：CodeArts 同账号**并发会话上限 3 个**，密集请求会返回
> `TM.00001041 并发会话数已达上限(3个)`。测字段时必须串行 + 间隔 ≥15 秒，
> 否则会把「并发拒绝」误读成「字段非法」。

---

## 三点五、Raccoon 429 频控与 200108 / 200109 账号风控加固

### 症状与根因（逆向商汤小浣熊 v1.2.9 + `box-agent-acp` v1.0.6 + DSH 会话日志实证）

在 DSH 跑长任务时，Raccoon 供应商容易先后遇到：

1. **HTTP 429 频控（`code: 200103` / `200110`）**；
2. **账号风控（`code: 200108`「系统检测到当前账号存在异常调用，模型调用功能已暂时受限」，乃至 `code: 200109`「检测到异常调用或非官方客户端访问，账号已临时限制使用，限制将在几小时后自动解除」）**。

对照本地官方桌面端（`C:\Program Files\@raccoonoffice-desktop\resources\app.asar` + `box-agent-acp.exe` PYZ 字节码）发现四层根因：

1. **请求头严重偏离官方客户端**：原 `RaccoonAdapter.stream()` 只发 6 个裸头，既没有 `User-Agent`（Node undici 默认发 `User-Agent: node`），也缺少官方 `box-agent-acp` 每轮必带的 `x-client-name`（`@raccoon/office-desktop`）、含架构的 `x-client-platform`（`desktop-windows-x64`）、`x-client-version`（`v1.2.9`）、`x-client-os-version`、`x-client-channel: official`、`x-client-device-id`，以及 `X-RACCOON-Session-ID`（`acp-v1-<base64(uuid)>`）、`X-RACCOON-Turn-ID`、`X-RACCOON-Title`、`X-RACCOON-Call-Kind` 和 Python `AsyncOpenAI/Python 2.8.0` / `X-Stainless-*` 头；并且个人账号多发了空 `X-Org-Code: ""` 与 `X-Raccoon-Language`，请求体漏发 `stream_options: { include_usage: true }`。
2. **缺少单号并发与间隔节流**：DSH 在主轮发起 5ms 后并发发 `session/title-llm-request`，长工具循环会在 43 秒内连发 14 次请求，触发滑动窗口限流与异常频率检测。
3. **429 无冷静退避且对 200108/200109 疯狂重试**：官方 `box-agent-acp` 对瞬时 429 内部做指数退避吸收（用户几乎感知不到），并把 `200109` 显式标为 `x-should-retry: false` 禁止重试；而原 `pack.js` 把所有 429（包括 `200108`/`200109`）原样抛成 `RATE_LIMIT`，触发 DSH 宿主 18 秒内连续重试 5 次，把软风控直接打成几小时硬封。
4. **完全没有多账号故障切换与账号级冷却**：即使账号池配了多个 Raccoon 账号，命中 429/200108/200109 也不会切号或写冷却；401 续期固定刷第一个账号，非鉴权 403 也会盲目打 `/refresh`。

### 改法（`tools/patch-pack-raccoon-hardening.mjs`）

- **官方 v1.2.9 协议头对齐**：自动从本机 `app.asar` 读取已装桌面端版本（兜底 `1.2.9`，支持 `DSH_RACCOON_CLIENT_VERSION` 覆盖）与 `%APPDATA%\office-raccoon\desktop-device-identity.json` 的真实 `clientDeviceId`；chat 请求发送完整官方 `x-client-*`、`X-RACCOON-Session-ID / Turn-ID / Title / Call-Kind`、`AsyncOpenAI/Python 2.8.0` + `X-Stainless-*` 及 `stream_options: { include_usage: true }`；个人账号省略 `X-Org-Code`；非 chat 接口（`model_catalog` / `refresh` / 积分 / `user_info`）同步对齐 `requestHeaders.js`。
- **会话亲和（Route B / Route A）**：参照 `dsh-connect-workbuddy`，优先对宿主 `options.sessionId` 做域隔离 SHA-256 派生 v4 UUID 并封装成官方 `acp-v1-<base64(uuid)>`（真值不外发），无 `sessionId` 时退回请求前缀哈希；`Turn-ID` 按用户轮次计数。
- **单号节流器（`RaccoonAccountPacer`）**：按账号默认最小发包间隔 `1500ms`（+ 随机抖动 `0~350ms`，可用 `DSH_RACCOON_MIN_INTERVAL_MS` 调整）与最大并发 `2`（`DSH_RACCOON_MAX_CONCURRENCY`），消除标题请求与主对话 5ms 碰撞和极速连发。
- **四码分流、多号切换与冷却**：
  - `200109`：0 次本号重试，记账号级 2 小时冷却并立即切号；全号受限时抛不可重试 `PERMISSION_DENIED`；
  - `200108`：0 次本号轰炸，记账号级 15 分钟冷却并立即切号；全号受限时抛不可重试 `QUOTA_EXCEEDED`；
  - `200103` / `200110` / 通用 429：有备用号则冷却当前号 30s 并立刻切号；无备用号则在适配器内按 `Retry-After` 或 `3s → 7s → 15s`（+抖动）冷静退避重试 3 次，仍失败再携带 `providerRetryAfterMs ≥ 15s` 上抛；
  - `401` / `200003` 按具体账号定向续期，非鉴权 `403`（如 `200202`）不再无效打 `/refresh`。

---

## 四、改完怎么重新应用 / 怎么发版

### 补丁标记

七个补丁各自在 `vendor/channel-pack/pack.js` 里留一个标记。部署脚本会先检查这七个标记
全在，缺任何一个就拒绝安装（否则等于把上游原版装回去，界面上看不出来）：

| 标记 | 补丁脚本 | 做什么 |
| --- | --- | --- |
| `[xdpool-local] RACCOON_THINKING_LEVELS` | `patch-pack-raccoon-thinking-levels.mjs` | Raccoon 逐模型六档 |
| `[xdpool-local] RACCOON_CLIENT_HARDENING` | `patch-pack-raccoon-hardening.mjs` | Raccoon 官方 v1.2.9 协议头对齐、节流、429 退避、200108/200109 风控隔离与多号切换 |
| `[xdpool-local] CODEARTS_EFFORT_LABELS` | `patch-pack-codearts-effort-labels.mjs` | CodeArts 两档的语义化标签 |
| `[xdpool-local] CATALOG_REFRESH_RPC` | `patch-pack-catalog-refresh.mjs` | `model.refreshCatalog` RPC + 失败原因 |
| `[xdpool-local] AUTO_CHECKIN_RUN_NOW` | `patch-pack-checkin-run-now.mjs` | `runNow()` + `force` 分支 |
| `[xdpool-local] AUTO_CHECKIN_DAILY_TIMER` | `patch-pack-checkin-daily-timer.mjs` | 跨日周期巡检定时器 + 未达标轮次状态刷新 |
| `[xdpool-local] CATALOG_TTL_EMPTY_ENV` | `patch-pack-catalog-ttl.mjs` | 空环境变量不再让 TTL 变 0 |

### 一键更新（推荐）

```powershell
# 默认：从 origin/main 快进（适合已在 GitHub 上合并过上游客的场景）
pwsh -File tools\update-from-upstream.ps1

# 进阶：完全本地化，直接从 upstream/main 合并（冲突会停下并列出文件）
pwsh -File tools\update-from-upstream.ps1 -MergeUpstream
```

脚本按顺序做：`git fetch` → 快进或合并 → 重放 7 个补丁 → 88 项冒烟 → 全量 vitest →
构建 → 部署 → 版本与标记校验。**任何一步失败都会停下，不会把半成品装进 profile**；
日志写在 `.update-logs/`，旧产物仍由部署脚本备份到 `C:\xdpool-backups`。

`-SkipTests` 跳过全量 vitest（仍跑冒烟），`-NoDeploy` 只构建不部署。

### 手动五步（脚本不可用时的退路）

```powershell
# 1. 重放 pack 补丁（幂等）
node tools/patch-pack-raccoon-thinking-levels.mjs
node tools/patch-pack-raccoon-hardening.mjs
node tools/patch-pack-codearts-effort-labels.mjs
node tools/patch-pack-catalog-ttl.mjs
node tools/patch-pack-catalog-refresh.mjs
node tools/patch-pack-checkin-run-now.mjs
node tools/patch-pack-checkin-daily-timer.mjs

# 2. 自检（88 项，覆盖上面每个补丁的行为）
node tools/smoke-pack-patches.mjs

# 3. 构建（仓库路径不能含中文，否则 rolldown-plugin-dts 写临时目录失败）
$env:TEMP="D:\xdpool-fork\.tmpbuild"; $env:TMP="D:\xdpool-fork\.tmpbuild"
node node_modules\tsdown\dist\run.mjs

# 4. 部署到当前 profile（先断言七个补丁标记都在，断开硬链接后同步 file: 本地目录与 node_modules）
node tools/deploy-to-profile.mjs

# 5. 重启 DSH（后端 pack 补丁要重启才生效；前端 bundle 刷新页面即可）
```

> **防回退说明**：`~/.dsh/profiles/desktop/package.json` 中的 `dsh-xdpool` 必须指向本地
> `file:<用户目录>/.dsh/plugins/dsh-xdpool`（而非固定 npm 版本号如 `"3.0.7"`），
> 否则安装/更新任意其他插件触发 `pnpm install` 时，`pnpm` 会把 `node_modules/dsh-xdpool`
> 静默覆盖回旧版 npm 包并抹掉全部本地补丁。`deploy-to-profile.mjs` 会自动同步该 `file:`
> 目录与 `node_modules/dsh-xdpool`，并在复制前先断开 pnpm store 硬链接。

### 关于「一键更新」

定制版**不能**点设置面板里的「立即更新」：那一步从 npm 拉 `dsh-xdpool` 的发布版覆盖
profile，装上去的是上游原版，本仓库的定制会被整片抹掉。

为此加了一道界面守卫（`POOL_FORK` 常量，见 `src/version.ts`）：

- `src/client/UpdatePanel.tsx`：上游有新版本时不再显示「立即更新」按钮，改成说明
  「这是定制版，跟上上游要用 `git merge upstream/main`」，并列出合并命令。

后端 `updateToLatest()` **保持与上游一致**，没有额外加拦截。理由：没有入口的接口不该为一处
UI 决策去改后端 —— 而且这样 `lib/index.js` 与 `lib/bin.js` 能与上游发布产物逐字节一致，
合并上游时 `lib/` 里只有前端 bundle 那一个文件有 diff，真正的业务改动一眼可见
（真要有人直接打那个接口，`pre-update-backup.ts` 仍会先把账号与设置备份一份）。

`tests/fork-guard.test.ts` 守着「定制分支必须排在原版分支之前」和「文档里五个补丁标记都在」。

### 依赖版本

`tsdown` / `rolldown` / `rolldown-plugin-dts` **必须按 `pnpm-lock.yaml` 的版本装**
（`tsdown@0.23.0` / `rolldown@1.2.7` / `rolldown-plugin-dts@0.28.5`）。
装成 npm 上的最新版时产物会出现纯格式漂移（`//#region` 注释消失、import 顺序变化），
`lib/` 的 diff 会膨胀到 400+ 行，看不出真正的业务改动。

`pnpm install` 在本仓库走不通（lockfile 里 `^0.1.5-rc.2` 被解析成 `>=0.1.5 <0.2.0-0`，
而 npm 上 `@deepseek-ai/*` 只有 `0.1.x-rc.N` 预发布版），用：

```powershell
$env:HTTP_PROXY="http://127.0.0.1:10809"; $env:HTTPS_PROXY="http://127.0.0.1:10809"
npm install --legacy-peer-deps --ignore-scripts --registry=https://registry.npmjs.org
```

装完**删掉 `package-lock.json`**（本项目用 pnpm，不提交 npm 的 lockfile）。
