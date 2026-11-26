/**
 * 让 CodeArts 的两个思考档位说人话。
 *
 * ## 为什么只有两档
 *
 * 2026-11-26 对 `snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions`
 * 逐字段实测（串行、间隔 20s，避免撞上「并发会话数已达上限(3个)」的 TM.00001041）：
 *
 *   - 顶层 `thinking: { type: "disabled" }` → reasoning_tokens 0/3 次全为 0（真的关掉）
 *   - 顶层 `thinking: { type: "enabled"  }` → reasoning_tokens 83 / 106（比不传更"重"）
 *   - 其余一切"强度"字段全部**被静默忽略**，合法值与非法值结果一致：
 *     `thinking.effort`、`thinking.level`、`thinking.budget_tokens`、
 *     `reasoning.effort`、`reasoning.max_tokens`、顶层 `effort` / `reasoning_effort` /
 *     `thinking_level`、`extra_body.thinking.level`、`enable_thinking`、
 *     `chat_template_kwargs.thinking`、`thinking_budget`、`thinking.content`。
 *     对照组 `unknown_field: "zzz_bogus"` 同样返回 200 —— 这个网关对未知字段一律放行，
 *     所以判据只能是「合法值与非法值之间有没有差异」，而不是「非法值有没有被拒」。
 *
 * 换句话说：**多发一个 level 字段不是"也许有用"，而是纯粹的谎言** ——
 * 服务端不会因此多想一点，用户却会以为自己在调深度。
 *
 * ## 那这个补丁改什么
 *
 * 只改展示名，让这两个档位的语义在模型选择器里读得出来：
 *   - `开启` → `开启（默认深度）`：与不传等价，服务端本来就开着
 *   - `关闭` → `关闭（不思考）`  ：唯一一个有实际效果的操作
 *
 * 顺带补上 `description`（`LlmReasoningEffortInfo.description`），
 * 有的界面会把它做成 tooltip / 副标题。
 */

import { readFileSync, writeFileSync } from 'node:fs'

const PACK = 'vendor/channel-pack/pack.js'
const MARKER = '[xdpool-local] CODEARTS_EFFORT_LABELS'

const source = readFileSync(PACK, 'utf8')
if (source.includes(MARKER)) {
  console.log('already patched — nothing to do')
  process.exit(0)
}

const eol = source.includes('\r\n') ? '\r\n' : '\n'

function replaceOnce(text, oldText, newText, label) {
  const count = text.split(oldText).length - 1
  if (count !== 1) {
    throw new Error(`${label}: expected 1 occurrence, found ${count}`)
  }
  return text.replace(oldText, () => newText)
}

let out = source

// 1) 两个档位的 name 写清语义 + 补 description。
//    锚点是 CodeArtsAdapter.resolveModel 里那段**无条件注入**的 reasoning 块，
//    它紧跟在 `if (contextWindow !== void 0) resolved.context = { contextWindow };` 之后。
const OLD = [
  '    resolved.reasoning = {',
  '      efforts: [',
  '        { id: ReasoningEffortId("on"), name: "\\u5F00\\u542F" },',
  '        { id: ReasoningEffortId("off"), name: "\\u5173\\u95ED" }',
  '      ],',
  '      defaultEffort: ReasoningEffortId("on")',
  '    };',
].join(eol)

const NEW = [
  `    // ${MARKER} —— 本网关只认 thinking.type 两态，见 tools/patch-pack-codearts-effort-labels.mjs`,
  '    resolved.reasoning = {',
  '      efforts: [',
  '        {',
  '          id: ReasoningEffortId("on"),',
  '          name: "\\u5F00\\u542F\\uFF08\\u9ED8\\u8BA4\\u6DF1\\u5EA6\\uFF09",',
  '          description: "\\u670D\\u52A1\\u7AEF\\u9ED8\\u8BA4\\u5C31\\u5F00\\u542F\\u6DF1\\u5EA6\\u601D\\u8003\\uFF0C\\u4E0E\\u4E0D\\u4F20\\u8BE5\\u5B57\\u6BB5\\u7B49\\u4EF7\\u3002"',
  '        },',
  '        {',
  '          id: ReasoningEffortId("off"),',
  '          name: "\\u5173\\u95ED\\uFF08\\u4E0D\\u601D\\u8003\\uFF09",',
  '          description: "\\u4E0D\\u53D1\\u9001 thinking \\u5B57\\u6BB5\\uFF0C\\u670D\\u52A1\\u7AEF\\u5C31\\u4E0D\\u4F1A\\u4EA7\\u751F\\u601D\\u8003 token\\u3002"',
  '        }',
  '      ],',
  '      defaultEffort: ReasoningEffortId("on")',
  '    };',
].join(eol)

out = replaceOnce(out, OLD, NEW, 'CodeArts reasoning labels')

if (!out.includes(MARKER)) throw new Error('marker missing after patch')
writeFileSync(PACK, out)
console.log(`patched ${PACK} (+${NEW.split(eol).length - OLD.split(eol).length} lines)`)
