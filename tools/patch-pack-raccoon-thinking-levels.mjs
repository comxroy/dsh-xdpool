/**
 * Give Raccoon (商汤) the real thinking-level ladder its own client offers.
 *
 * What the pack shipped: two efforts, `on` / `off`, and they were sent as
 * `extra_body.thinking = { type: enabled|disabled }`. The desktop client knows
 * six levels (`off`, `level_1` … `level_5`) and — this is the part that makes
 * the old two-way switch look broken — the level is a PER-MODEL capability that
 * the server publishes on every catalog entry:
 *
 *   params.raccoon_thinking = {
 *     supported: true,
 *     can_disable: false,
 *     default_level: "level_1",
 *     display_levels: [{ value: "level_1", label: "Minimal" }, …]
 *   }
 *
 * Measured against the live gateway (2026-11-26), the field that actually
 * carries the level is a TOP-LEVEL `raccoon_thinking_level`:
 *
 *   - top-level `raccoon_thinking_level: "level_5"`  → 200
 *   - top-level `raccoon_thinking_level: "zzz_bogus"` → 400
 *     `{"error":{"code":100002,"message":"param raccoon_thinking_level invalid"}}`
 *
 * An invalid value being rejected is the proof the field is parsed; every other
 * path we tried (`extra_body.raccoon_thinking_level`, `extra_body.thinking.level`,
 * `thinking_level`, `_meta.…`, `reasoning_effort`) answered 200 for both a valid
 * and a nonsense value, i.e. was ignored. `extra_body.thinking.type` is still
 * the on/off switch and stays exactly as it was.
 *
 * So this patch does four things:
 *
 *  1. widen the constants from two efforts to off + level_1..level_5, with the
 *     client's own labels;
 *  2. parse `params.raccoon_thinking` out of the catalog into each model entry;
 *  3. build `resolveModel().reasoning` from THAT model's declared levels, so a
 *     model published with only `level_1/3/5` offers exactly those three (plus
 *     `off` when the server says it can be disabled);
 *  4. send the chosen level as top-level `raccoon_thinking_level`.
 *
 * The failure mode this avoids is the one that makes a "level" picker wrong
 * rather than missing: declaring levels a model does not implement. The host
 * validates `defaultEffort ∈ efforts` and would otherwise send an unsupported
 * level that the gateway 400s.
 *
 * Idempotent: re-running detects the marker and stops.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const PACK = join(ROOT, 'vendor', 'channel-pack', 'pack.js')
const MARKER = '[xdpool-local] RACCOON_THINKING_LEVELS'

const raw = readFileSync(PACK, 'utf8')
const eol = raw.includes('\r\n') ? '\r\n' : '\n'
let text = raw.replaceAll('\r\n', '\n')

if (text.includes(MARKER)) {
  console.log('already patched — nothing to do')
  process.exit(0)
}

/** Replace `old` with `new`, insisting it occurs exactly once. */
function replaceOnce(old, next, label) {
  const at = text.indexOf(old)
  if (at === -1) throw new Error(`${label}: anchor not found — pack layout changed`)
  if (text.indexOf(old, at + 1) !== -1) throw new Error(`${label}: anchor is not unique — pack layout changed`)
  text = text.slice(0, at) + next + text.slice(at + old.length)
  console.log(`patched ${label}`)
}

// ---------------------------------------------------------------------------
// 1. The effort table: off + level_1..level_5.
// ---------------------------------------------------------------------------
replaceOnce(
  `var RACCOON_EFFORT_ON = "on";
var RACCOON_EFFORT_OFF = "off";
var RACCOON_EFFORT_NAMES = Object.freeze({
  [RACCOON_EFFORT_ON]: "\\u5F00\\u542F",
  [RACCOON_EFFORT_OFF]: "\\u5173\\u95ED"
});
var RACCOON_REASONING_EFFORTS = Object.freeze([
  RACCOON_EFFORT_ON,
  RACCOON_EFFORT_OFF
]);
var RACCOON_DEFAULT_EFFORT = RACCOON_EFFORT_ON;`,
  `var RACCOON_EFFORT_ON = "on";
var RACCOON_EFFORT_OFF = "off";
// ${MARKER}
//
// 客户端（"Raccoon Work" 1.0.35 的 \`raccoon-thinking.js\`）的档位是
// \`['off', 'level_1' … 'level_5']\`，且**逐模型**能力不同：每个模型在
// \`model_catalog\` 里自带 \`params.raccoon_thinking.display_levels\`。这里放一份
// 全档兜底表，真正展示哪些档由 \`raccoonReasoningInfo()\` 按模型能力裁。
var RACCOON_LEVEL_EFFORTS = Object.freeze([
  "level_1",
  "level_2",
  "level_3",
  "level_4",
  "level_5"
]);
var RACCOON_EFFORT_NAMES = Object.freeze({
  [RACCOON_EFFORT_ON]: "开启",
  [RACCOON_EFFORT_OFF]: "关闭",
  "level_1": "极简",
  "level_2": "较低",
  "level_3": "中等",
  "level_4": "较高",
  "level_5": "最高"
});
var RACCOON_REASONING_EFFORTS = Object.freeze([
  RACCOON_EFFORT_OFF,
  ...RACCOON_LEVEL_EFFORTS
]);
var RACCOON_DEFAULT_EFFORT = "level_1";
/**
 * 一份 \`params.raccoon_thinking\` 能力对象 → 该模型真正能选的档位。
 *
 * 空数组表示"这个模型没声明能力"，调用方退回全档兜底表。
 * \`can_disable\` 为 true 时服务端明确允许 \`off\`，否则最低档就是 \`level_1\`
 *（客户端 \`deriveRaccoonThinking\` 同款规则：不允许关闭时 off 会被抬到 level_1）。
 */
function raccoonDeclaredEfforts(capability) {
  if (capability === void 0 || capability === null || typeof capability !== "object") return [];
  if (capability.supported === false) return [];
  const levels = Array.isArray(capability.display_levels) ? capability.display_levels : [];
  const values = [];
  for (const item of levels) {
    if (item === null || typeof item !== "object") continue;
    const value = typeof item.value === "string" ? item.value : "";
    if (RACCOON_LEVEL_EFFORTS.includes(value) && !values.includes(value)) values.push(value);
  }
  if (values.length === 0) return [];
  return capability.can_disable === true ? [RACCOON_EFFORT_OFF, ...values] : values;
}
/** 能力对象声明的默认档；没声明时用 level_1。 */
function raccoonDeclaredDefault(capability) {
  if (capability !== void 0 && capability !== null && typeof capability === "object" && typeof capability.default_level === "string") {
    return capability.default_level;
  }
  return RACCOON_DEFAULT_EFFORT;
}`,
  'RACCOON effort table',
)

// ---------------------------------------------------------------------------
// 2. Split the on/off switch from the level field: the gateway wants them in
//    two different places (extra_body.thinking vs top level).
// ---------------------------------------------------------------------------
replaceOnce(
  `function raccoonThinkingExtraBody(effort) {
  if (effort === void 0 || effort.length === 0) return void 0;
  const type = effort === RACCOON_EFFORT_OFF ? "disabled" : "enabled";
  return { thinking: { type } };
}
function raccoonReasoningInfo() {
  const efforts = RACCOON_REASONING_EFFORTS.map((id) => ({
    id: ReasoningEffortId8(id),
    name: RACCOON_EFFORT_NAMES[id] ?? id
  }));
  const defaultEffort = RACCOON_REASONING_EFFORTS.includes(RACCOON_DEFAULT_EFFORT) ? ReasoningEffortId8(RACCOON_DEFAULT_EFFORT) : ReasoningEffortId8(RACCOON_REASONING_EFFORTS[0] ?? RACCOON_EFFORT_ON);
  return { efforts, defaultEffort };
}`,
  `function raccoonThinkingExtraBody(effort) {
  if (effort === void 0 || effort.length === 0) return void 0;
  const type = effort === RACCOON_EFFORT_OFF ? "disabled" : "enabled";
  return { thinking: { type } };
}
/**
 * 档位 → 请求体**顶层**的 \`raccoon_thinking_level\`。
 *
 * \`off\` 不占这个字段：关闭由 \`extra_body.thinking.type = "disabled"\` 表达，
 * 服务端对"关闭 + 一个 level"的组合没有定义，多发反而可能被拒。
 */
function raccoonThinkingLevelField(effort) {
  if (effort === void 0 || effort.length === 0) return void 0;
  return RACCOON_LEVEL_EFFORTS.includes(effort) ? { raccoon_thinking_level: effort } : void 0;
}
/**
 * 可选档位：优先按该模型的目录能力，没有能力信息时退回全档表。
 *
 * \`defaultEffort\` 必须落在 \`efforts\` 内 —— DSH 会直接拿它发请求，给一个不
 * 存在的档位会抛 \`UNSUPPORTED_REASONING_EFFORT\`。
 */
function raccoonReasoningInfo(capability) {
  const declared = raccoonDeclaredEfforts(capability);
  const selected = declared.length > 0 ? declared : RACCOON_REASONING_EFFORTS;
  const efforts = selected.map((id) => ({
    id: ReasoningEffortId8(id),
    name: RACCOON_EFFORT_NAMES[id] ?? id
  }));
  const preferred = raccoonDeclaredDefault(capability);
  const defaultEffort = selected.includes(preferred) ? ReasoningEffortId8(preferred) : ReasoningEffortId8(selected[0] ?? RACCOON_DEFAULT_EFFORT);
  return { efforts, defaultEffort };
}`,
  'raccoonThinking extra body + reasoning info',
)

// ---------------------------------------------------------------------------
// 3. Carry `params.raccoon_thinking` through catalog normalisation.
// ---------------------------------------------------------------------------
replaceOnce(
  `    // 证据与取舍见 \`raccoon-product.ts\` 的 RACCOON_IMAGE_CAPABILITY_OVERRIDES。
    supportsImage: raccoonSupportsImage(id, tags)
  };
}`,
  `    // 证据与取舍见 \`raccoon-product.ts\` 的 RACCOON_IMAGE_CAPABILITY_OVERRIDES。
    supportsImage: raccoonSupportsImage(id, tags),
    // ${MARKER} 思考档位是**逐模型**能力：目录里每个模型自带
    // \`params.raccoon_thinking\`（display_levels / default_level / can_disable）。
    // 以前这里没带出来，适配器只能全局写死 on/off —— 用户看到的"没有档位"
    // 其实是"只有开关两档"。
    ...params.raccoon_thinking !== void 0 ? { thinking: params.raccoon_thinking } : {}
  };
}`,
  'normalizeRemoteModel thinking',
)

replaceOnce(
  `function fallbackToRemote2(model) {
  return {
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    // 兜底表**声明**图片能力（它有该字段）；与 loomy 不同（那边兜底表没有该信息）。
    supportsImage: model.supportsImage
  };
}`,
  `function fallbackToRemote2(model) {
  return {
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    // 兜底表**声明**图片能力（它有该字段）；与 loomy 不同（那边兜底表没有该信息）。
    supportsImage: model.supportsImage,
    // ${MARKER} 兜底表不声明思考能力（离线写死的清单没法跟着服务端变），
    // 保持 undefined，让 resolveModel 退回全档表。
    ...model.thinking !== void 0 ? { thinking: model.thinking } : {}
  };
}`,
  'fallbackToRemote2 thinking',
)

// ---------------------------------------------------------------------------
// 4. resolveModel: per-model ladder instead of the hard-coded two.
// ---------------------------------------------------------------------------
replaceOnce(
  `    const maxTokens = positiveMaxTokens2(entry?.maxTokens ?? fallback?.maxTokens);
    if (maxTokens !== void 0) resolved.defaultMaxTokens = maxTokens;
    resolved.reasoning = raccoonReasoningInfo();
    return resolved;`,
  `    const maxTokens = positiveMaxTokens2(entry?.maxTokens ?? fallback?.maxTokens);
    if (maxTokens !== void 0) resolved.defaultMaxTokens = maxTokens;
    // ${MARKER} 逐模型档位：目录声明了什么就给什么，没声明才退回全档表。
    resolved.reasoning = raccoonReasoningInfo(entry?.thinking ?? fallback?.thinking);
    return resolved;`,
  'RaccoonAdapter.resolveModel',
)

// ---------------------------------------------------------------------------
// 5. stream: send the level on the top level of the request body.
// ---------------------------------------------------------------------------
replaceOnce(
  `    const thinking = raccoonThinkingExtraBody(options.reasoningEffort);`,
  `    const thinking = raccoonThinkingExtraBody(options.reasoningEffort);
    // ${MARKER} 档位走**顶层** \`raccoon_thinking_level\`（实测：合法值 200、
    // 非法值 400 "param raccoon_thinking_level invalid"；放 extra_body 里则
    // 合法非法都被拒，位置不对）。
    const thinkingLevel = raccoonThinkingLevelField(options.reasoningEffort);`,
  'RaccoonAdapter.stream thinkingLevel',
)

replaceOnce(
  `      // 思考档位（开 / 关）。⚠️ **必须在 \`extra_body\` 内** —— 实测放顶层会被忽略
      //（连非法值都不报错）。不传档位时不发该字段，保持服务端默认（= 开）。
      ...thinking !== void 0 ? { extra_body: thinking } : {}`,
  `      // 思考开关（开 / 关）。⚠️ **必须在 \`extra_body\` 内** —— 实测放顶层会被忽略
      //（连非法值都不报错）。不传档位时不发该字段，保持服务端默认（= 开）。
      ...thinking !== void 0 ? { extra_body: thinking } : {},
      // ${MARKER} 思考档位 level_1..level_5：与开关相反，**必须**在顶层。
      ...thinkingLevel !== void 0 ? thinkingLevel : {}`,
  'RaccoonAdapter.stream body',
)

if (!text.includes(MARKER)) throw new Error('marker did not land — refusing to write')

writeFileSync(PACK, eol === '\r\n' ? text.replaceAll('\n', '\r\n') : text)
console.log('pack.js patched')
