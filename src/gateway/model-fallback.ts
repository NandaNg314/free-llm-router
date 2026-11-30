/**
 * 模型 `6004 / 14003` 逐级降级链（纯函数，默认关闭，由后台路由配置驱动）。
 *
 * ## 设计要点
 * 1. 当目标模型撞 `6004 / 14003` 限流或整池该模型全冷却时，按手工映射逐级跳转；
 * 2. 单次请求最多 `MAX_FALLBACK_HOPS = 3` 跳，且维护 `visited` 集合严防成环；
 * 3. 自动过滤 `auto` / `fast-model` / `balanced-model` / `deep-model` 等抽象别名；
 * 4. 严格遵守子 API Key 的 `allowedModels` 白名单，绝不越权降级到未授权模型；
 * 5. 支持带供应商前缀（如 `buddy/glm-5.4`）与裸名（`glm-5.4`）双向匹配，保持同前缀。
 */

export const MAX_FALLBACK_HOPS = 3
const MAX_FALLBACK_RULES = 50
const MAX_TARGETS_PER_MODEL = 5

/** 非真实具体模型的抽象别名（不允许作为降级目标）。 */
export const ABSTRACT_MODEL_ALIASES: ReadonlySet<string> = new Set([
  'auto',
  'fast-model',
  'balanced-model',
  'deep-model',
  'smart-model',
])

/** 拆出可选的 `provider/` 前缀与裸模型名。 */
export function splitModelPrefix(model: string): { prefix: string; bare: string } {
  const trimmed = model.trim()
  const idx = trimmed.indexOf('/')
  if (idx <= 0) return { prefix: '', bare: trimmed }
  return { prefix: trimmed.slice(0, idx), bare: trimmed.slice(idx + 1) }
}

/** 校验并规范化后台提交的 `modelFallbackMap`。 */
export function sanitizeModelFallbackMap(raw: unknown): Record<string, string[]> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string[]> = {}
  let count = 0

  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_FALLBACK_RULES) break
    const src = k.trim()
    if (src === '') continue
    const list = Array.isArray(v)
      ? v
      : typeof v === 'string'
        ? v.split(/[,，\n]+/)
        : []
    const cleaned: string[] = []
    const seen = new Set<string>([src.toLowerCase(), splitModelPrefix(src).bare.toLowerCase()])

    for (const item of list) {
      if (typeof item !== 'string') continue
      const target = item.trim()
      if (target === '') continue
      const bare = splitModelPrefix(target).bare.toLowerCase()
      if (ABSTRACT_MODEL_ALIASES.has(bare)) continue
      const key = target.toLowerCase()
      if (seen.has(key) || seen.has(bare)) continue
      seen.add(key)
      seen.add(bare)
      cleaned.push(target)
      if (cleaned.length >= MAX_TARGETS_PER_MODEL) break
    }

    if (cleaned.length > 0) {
      out[src] = cleaned
      count += 1
    }
  }
  return out
}

/** 判断某候选模型是否满足子 API Key 的模型白名单约束。 */
function isAllowedByKey(candidate: string, allowedModels?: readonly string[]): boolean {
  if (allowedModels === undefined || allowedModels.length === 0) return true
  const candLower = candidate.toLowerCase()
  const candBare = splitModelPrefix(candidate).bare.toLowerCase()
  for (const pattern of allowedModels) {
    const p = pattern.trim().toLowerCase()
    if (p === '' || p === '*') return true
    if (p === candLower || p === candBare) return true
    if (p.endsWith('/*') && candLower.startsWith(p.slice(0, -1))) return true
  }
  return false
}

/**
 * 为当前失败的模型解析下一个合法降级目标。
 *
 * @returns 下一个可尝试的模型名（保留原供应商前缀），若无合法候选则返回 `undefined`。
 */
export function resolveNextFallbackModel(params: {
  currentModel: string
  fallbackMap: Record<string, string[]>
  visited: ReadonlySet<string>
  allowedModels?: readonly string[]
  /** 已完成的降级跳数（从 0 开始，达到 MAX_FALLBACK_HOPS 时停止）。 */
  hops?: number
}): string | undefined {
  const { currentModel, fallbackMap, visited, allowedModels, hops = 0 } = params
  if (hops >= MAX_FALLBACK_HOPS) return undefined

  const { prefix, bare } = splitModelPrefix(currentModel)
  // 优先精确匹配完整模型名，其次匹配裸模型名（忽略大小写）
  let targets = fallbackMap[currentModel] ?? fallbackMap[bare]
  if (targets === undefined) {
    const curLower = currentModel.toLowerCase()
    const bareLower = bare.toLowerCase()
    for (const [k, v] of Object.entries(fallbackMap)) {
      const kl = k.toLowerCase()
      if (kl === curLower || kl === bareLower) {
        targets = v
        break
      }
    }
  }
  if (targets === undefined || targets.length === 0) return undefined

  for (const rawTarget of targets) {
    const t = rawTarget.trim()
    if (t === '') continue
    const tSplit = splitModelPrefix(t)
    if (ABSTRACT_MODEL_ALIASES.has(tSplit.bare.toLowerCase())) continue

    // 若源模型带前缀而目标未带前缀，则沿用同一前缀（避免意外跨区/跨供应商）
    const resolved = tSplit.prefix === '' && prefix !== '' ? `${prefix}/${tSplit.bare}` : t
    const resLower = resolved.toLowerCase()
    const resBareLower = splitModelPrefix(resolved).bare.toLowerCase()
    if (visited.has(resLower) || visited.has(resBareLower)) continue
    if (!isAllowedByKey(resolved, allowedModels)) continue
    return resolved
  }

  return undefined
}
