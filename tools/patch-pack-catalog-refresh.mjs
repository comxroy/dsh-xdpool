/**
 * 让「重新获取模型」真的重拉一次，并让失败说出来。
 *
 * ## 两个问题，一个补丁
 *
 * 1. **按钮打不到 pack 的适配器。**
 *    `src/index.ts` 的 `refreshCatalog()` 只重拉 WorkBuddy 的
 *    `cn`/`global` 两份目录，而 CodeArts / LobsterAI / Raccoon 这些渠道的
 *    目录由各适配器的 `remoteModels` 自己缓存（TTL 10 分钟，期间
 *    `remoteModelsStale()` 一律返回 false）。于是点按钮 → 请求成功 →
 *    界面提示「已重新读取」→ 目录一个字没变。这不是提示错误，是它压根
 *    没问过那些适配器。
 *
 *    这里给 pack 加一个 `model.refreshCatalog`：清掉该适配器的冷却窗口、
 *    置一次性的「必须重拉」标记，然后**同步等**它拉完，把真实的条目数
 *    （或失败原因）返回给界面。`REMOTE_CATALOG_STAMP` 不能直接删 ——
 *    `remoteModelsStale()` 见 stamp 缺失只会补一个 stamp 再返回 false，
 *    所以强制重拉只能走标志位，不能靠删缓存。
 *
 * 2. **失败被吞成空数组。**
 *    `LobsteraiAuth.fetchModels()` 里 `if (!response.ok) return []` 与
 *    `catch { return [] }` 把一切错误压成「没有模型」。上游 `loadModels()`
 *    见空数组就保留旧缓存，于是「账号被风控」和「网线掉了」在界面上都是
 *    「没变化」。
 *
 *    有道龙虾风控时会回
 *    `403 {code:40302,message:"账号暂时无法使用相关服务，预计于 … 恢复"}`
 *    —— 那句话必须原样到达用户眼前，否则他会以为插件坏了而反复重试。
 *    这里把 `lastModelsError` 记在适配器实例上（`withContextBudgets` /
 *    `withDeadModelPruning` 两层 Proxy 对非函数属性走 `Reflect.get`，读得到），
 *    由刷新 RPC 带回。
 *
 * Idempotent: re-running detects the marker and stops.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const PACK = join(ROOT, 'vendor', 'channel-pack', 'pack.js')
const MARKER = '[xdpool-local] CATALOG_REFRESH_RPC'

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
// 1. 一次性的「必须重拉」标志。
// ---------------------------------------------------------------------------
replaceOnce(
  `function remoteModelsStale(owner) {
  if (owner.remoteModels === void 0) return true;`,
  `/**
 * 下一次 \`remoteModelsStale()\` 必须回答「过期」的 owner 集合。
 *
 * ${MARKER}
 *
 * 只用于用户**显式**点「重新获取模型」：平时靠 TTL（10 分钟）与冷却窗口
 * （30 秒）控频就够了，但那两样都只在「上次没成功」时放行，成功之后要等
 * 满 TTL。用户点按钮的意思是「现在就去问一次」，不能等。
 *
 * 为什么不能直接删 \`REMOTE_CATALOG_STAMP\` 里的记录：\`remoteModelsStale()\`
 * 见 stamp 缺失时**只会补一个新的 stamp 然后返回 false**（那是它记录「何时
 * 开始计 TTL」的正常路径），删了反而更不会重拉。
 */
var FORCED_CATALOG_REFRESH = new WeakSet();
function forceRemoteModelsStale(owner) {
  FORCED_CATALOG_REFRESH.add(owner);
}
function remoteModelsStale(owner) {
  if (FORCED_CATALOG_REFRESH.delete(owner)) return true;
  if (owner.remoteModels === void 0) return true;`,
  'force-stale flag',
)

// ---------------------------------------------------------------------------
// 2. LobsterAI：把失败原因记下来。
// ---------------------------------------------------------------------------
replaceOnce(
  `function parseLobsteraiModels(body) {`,
  `/**
 * 把一次失败的「取模型目录」变成一句人能读的原因。
 *
 * ${MARKER}
 *
 * 有道龙虾的账号风控是**带解禁时间**的：
 * \`\`\`json
 * {"code":40302,"message":"账号暂时无法使用相关服务，预计于 2026-11-26 23:03:34
 *  (UTC+08:00) 恢复。请通过有道龙虾官方客户端或官网使用服务，勿通过第三方反向
 *  代理或插件转接、共享本账号的服务额度。",
 *  "data":{"accountAccess":{"state":"TEMP_RESTRICTED","restrictedUntil":"…"}}}
 * \`\`\`
 * 这句话必须原样告诉用户 —— 否则「模型列表更新不了」看起来像插件坏了，
 * 他会一直点重试。
 */
async function describeLobsteraiModelsFailure(response) {
  const status = \`HTTP \${response.status}\`;
  let detail = "";
  try {
    const body = await response.json();
    if (body !== null && typeof body === "object") {
      const parts = [];
      if (body.code !== void 0) parts.push(\`code=\${String(body.code)}\`);
      if (typeof body.message === "string" && body.message.length > 0) parts.push(body.message);
      const access = body.data !== null && typeof body.data === "object" ? body.data.accountAccess : void 0;
      if (access !== null && typeof access === "object" && typeof access.restrictedUntil === "string" && access.restrictedUntil.length > 0) {
        parts.push(\`（服务端记录的受限截止：\${access.restrictedUntil}）\`);
      }
      detail = parts.join(" ");
    }
  } catch {
    // 非 JSON（网关错误页 / 空 body）时只有状态码可报。
  }
  return detail.length > 0 ? \`\${status} \${detail}\` : status;
}
function parseLobsteraiModels(body) {`,
  'describeLobsteraiModelsFailure',
)

replaceOnce(
  `  /** 客户端版本号解析器（带缓存与兜底）。 */
  versionResolver;`,
  `  /** 客户端版本号解析器（带缓存与兜底）。 */
  versionResolver;
  /**
   * 上一次取模型目录失败的原文（HTTP 状态 + 服务端的 code/message）。
   *
   * ${MARKER}
   *
   * 适配器的 \`fetchModels\` 契约是「失败返回空数组」，因为上层据此判断
   * 「这次没拿到，继续用旧目录」。代价是原因彻底消失：账号被风控回
   * 403/40302 与网络超时在界面上完全一样。原文记在这里，刷新时由
   * \`model.refreshCatalog\` 带回界面。
   */
  lastModelsError;`,
  'LobsteraiAuth.lastModelsError',
)

replaceOnce(
  `      if (!response.ok) return [];
      return parseLobsteraiModels(await response.json());
    } catch {
      return [];
    }`,
  `      if (!response.ok) {
        this.lastModelsError = await describeLobsteraiModelsFailure(response);
        return [];
      }
      this.lastModelsError = void 0;
      return parseLobsteraiModels(await response.json());
    } catch (error) {
      this.lastModelsError = \`请求失败：\${error instanceof Error ? error.message : String(error)}\`;
      return [];
    }`,
  'LobsteraiAuth.fetchModels errors',
)

// ---------------------------------------------------------------------------
// 3. 新的 RPC：model.refreshCatalog。
// ---------------------------------------------------------------------------
replaceOnce(
  '      case "model.list": {',
  `      /**
       * 显式重拉一个渠道的模型目录。
       *
       * ${MARKER}
       *
       * 「重新获取模型」按钮原来只重读 WorkBuddy 的两份目录，对 pack 自己的
       * 适配器（CodeArts / LobsterAI / Raccoon / TRAE / Loomy …）完全没有
       * 作用 —— 它们的 \`remoteModels\` 是按 TTL 缓存的，点一次不会过期。
       * 这里绕开 TTL：清冷却窗口、置一次性强制标记、**同步等它拉完**，
       * 再把真实条目数或失败原因回给界面。
       *
       * 不清空 \`remoteModels\`：适配器的约定是「拉失败保留旧目录」，这里
       * 保留同样的语义 —— 刷新失败时用户至少还能用上一次的模型。
       */
      case "model.refreshCatalog": {
        const req = payload;
        const provider = typeof req.provider === "string" ? req.provider : "";
        if (provider.length === 0) {
          return { ok: false, error: { code: "bad-request", message: "provider 必填" } };
        }
        const registered = modelAdapters?.[provider];
        if (registered === void 0) {
          return { ok: false, error: { code: "bad-request", message: \`\${provider} 没有可刷新的模型目录\` } };
        }
        // 两层 Proxy（withContextBudgets → withDeadModelPruning）都只特判
        // \`RAW_ADAPTER\` 之外的方法，且后者不转发该 Symbol，所以要剥两跳。
        const outer = registered[RAW_ADAPTER] ?? registered;
        const adapter = outer[RAW_ADAPTER] ?? outer;
        if (typeof adapter.lastModelsError === "string") adapter.lastModelsError = void 0;
        if (adapter.catalogGate !== void 0 && typeof adapter.catalogGate.reset === "function") {
          adapter.catalogGate.reset();
        }
        forceRemoteModelsStale(adapter);
        try {
          if (typeof adapter.ensureRemoteModels === "function") await adapter.ensureRemoteModels();
          else if (typeof adapter.loadModels === "function") await adapter.loadModels();
        } catch (error) {
          // 适配器自己吞错是常态（按约定返回空目录）；这里兜住意外抛出，
          // 免得一次刷新把整条 RPC 打 500。
          ctx.logger?.warn?.(\`[channel-pack] 刷新 \${provider} 模型目录失败：\${String(error)}\`);
        }
        const catalog = typeof adapter.listAllModels === "function" ? adapter.listAllModels() : [];
        const failure = typeof adapter.lastModelsError === "string" && adapter.lastModelsError.length > 0
          ? adapter.lastModelsError
          : void 0;
        try {
          broadcastCatalogChanged(ctx);
        } catch {
          // 广播失败不影响刷新的结论。
        }
        return {
          ok: true,
          value: {
            provider,
            models: catalog.map((model) => ({ id: model.id, name: model.name })),
            ...failure === void 0 ? {} : { error: failure }
          }
        };
      }
      case "model.list": {`,
  'model.refreshCatalog',
)

writeFileSync(PACK, text.replaceAll('\n', eol), 'utf8')
console.log('done')
