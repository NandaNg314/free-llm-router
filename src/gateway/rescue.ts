/**
 * `11-128`（`channel_blocked` / `unapproved channel`）三阶渐进内容抢救 + 成功步骤记忆缓存。
 *
 * ## 设计目标
 * 1. 上游 `11-128` 判的是请求内容/系统提示词或通道指纹，与账号好坏无关：
 *    抢救使用**独立预算**，绝不消耗换号配额、绝不触发账号冷却或熔断。
 * 2. 三阶渐进脱敏（由轻到重，尽可能保留用户原始语义）：
 *    - `split_system`：把 `system`/`developer` 指令拆为前置 `user` 上下文消息；
 *    - `strip_system`：移除 `system`/`developer` 消息，仅保留对话与工具；
 *    - `neutral_minimal`：移除系统提示与 `tools`，仅保留最近几轮核心对话 + 中性极简 system。
 * 3. 成功步骤记忆缓存（30 分钟 TTL / 1024 条 LRU）：
 *    - 缓存为空时不额外计算指纹哈希（热路径零开销）；
 *    - 仅在确认上游成功返回后才写入缓存；
 *    - 命中缓存阶段仍被 `11-128` 拦截时立即失效缓存并回退尝试后续阶段。
 *
 * ⚠️ 纯 Web Standard 实现，零 `node:*` 依赖，兼容 Cloudflare Workers 与 Node.js 双运行时。
 */

export type RescueStage = 'split_system' | 'strip_system' | 'neutral_minimal'

/** 三阶抢救固定顺序（由轻到重）。 */
export const RESCUE_STAGES: readonly RescueStage[] = [
  'split_system',
  'strip_system',
  'neutral_minimal',
] as const

const CACHE_TTL_MS = 30 * 60 * 1000
const CACHE_MAX_ENTRIES = 1024
const NEUTRAL_SYSTEM_PROMPT = 'You are a helpful assistant.'
const MINIMAL_KEEP_MESSAGES = 6

interface RescueCacheEntry {
  stage: RescueStage
  expiresAt: number
}

/** 轻量内存 LRU 缓存（Map 保持插入顺序，命中时 delete+set 刷新 LRU 位置）。 */
const rescueCache = new Map<string, RescueCacheEntry>()

/** 缓存是否非空（为空时热路径可直接跳过指纹哈希计算）。 */
export function hasRescueCacheEntries(): boolean {
  return rescueCache.size > 0
}

/** 清空缓存（供单测隔离使用）。 */
export function clearRescueCache(): void {
  rescueCache.clear()
}

/** 查询当前缓存条目数（供单测与观测）。 */
export function rescueCacheSize(): number {
  return rescueCache.size
}

/**
 * 纯 JS 双 32-bit FNV-1a 轻量指纹（无 `node:crypto` 依赖，同步无 await）。
 * 覆盖 `(realm, model, system 文本, tools 名称)`，冲突概率极低且耗时 <0.05ms。
 */
function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x811c9dc5 ^ 0x9e3779b9
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= c ^ (i & 0xff)
    h2 = Math.imul(h2, 0x01000193)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

/** 提取消息文本内容（兼容 string 与多模态数组）。 */
function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item)
    } else if (item !== null && typeof item === 'object') {
      const rec = item as Record<string, unknown>
      if (typeof rec['text'] === 'string') parts.push(rec['text'])
    }
  }
  return parts.join('\n')
}

function isSystemRole(role: unknown): boolean {
  return role === 'system' || role === 'developer'
}

/**
 * 计算抢救缓存指纹：按 `(realm, model, system 指令, tools 名称列表)` 归一化。
 */
export function computeRescueFingerprint(
  realm: string,
  model: string,
  body: Record<string, unknown>,
): string {
  const messages = Array.isArray(body['messages']) ? body['messages'] : []
  const sysParts: string[] = []
  for (const m of messages) {
    if (m !== null && typeof m === 'object') {
      const rec = m as Record<string, unknown>
      if (isSystemRole(rec['role'])) {
        sysParts.push(extractTextContent(rec['content']))
      }
    }
  }
  const tools = Array.isArray(body['tools']) ? body['tools'] : []
  const toolNames: string[] = []
  for (const t of tools) {
    if (t !== null && typeof t === 'object') {
      const rec = t as Record<string, unknown>
      const fn = rec['function']
      if (fn !== null && typeof fn === 'object' && typeof (fn as Record<string, unknown>)['name'] === 'string') {
        toolNames.push((fn as Record<string, unknown>)['name'] as string)
      } else if (typeof rec['name'] === 'string') {
        toolNames.push(rec['name'] as string)
      }
    }
  }
  toolNames.sort()
  const raw = `${realm}\u0000${model}\u0000${sysParts.join('\u0001')}\u0000${toolNames.join(',')}`
  return `${realm}:${model}:${fnv1aHex(raw)}`
}

/** 读取缓存的成功抢救阶段（自动过期清理并刷新 LRU）。 */
export function getCachedRescueStage(fingerprint: string, now = Date.now()): RescueStage | undefined {
  const entry = rescueCache.get(fingerprint)
  if (entry === undefined) return undefined
  if (entry.expiresAt <= now) {
    rescueCache.delete(fingerprint)
    return undefined
  }
  // 刷新 LRU 顺序
  rescueCache.delete(fingerprint)
  rescueCache.set(fingerprint, entry)
  return entry.stage
}

/** 写入成功的抢救阶段（30 分钟 TTL / 1024 条 LRU）。 */
export function setCachedRescueStage(fingerprint: string, stage: RescueStage, now = Date.now()): void {
  if (rescueCache.has(fingerprint)) {
    rescueCache.delete(fingerprint)
  } else if (rescueCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = rescueCache.keys().next().value
    if (oldest !== undefined) rescueCache.delete(oldest)
  }
  rescueCache.set(fingerprint, { stage, expiresAt: now + CACHE_TTL_MS })
}

/** 立即失效某指纹的抢救缓存（命中缓存仍被 11-128 拦截时调用）。 */
export function invalidateRescueCache(fingerprint: string): void {
  rescueCache.delete(fingerprint)
}

/**
 * 对原始请求体应用指定抢救阶段，返回新的浅拷贝对象（绝不修改原 `body`）。
 */
export function applyRescueStage(
  body: Record<string, unknown>,
  stage: RescueStage,
): Record<string, unknown> {
  const messages = Array.isArray(body['messages']) ? body['messages'] : []
  const sysTexts: string[] = []
  const nonSys: unknown[] = []

  for (const m of messages) {
    if (m !== null && typeof m === 'object' && isSystemRole((m as Record<string, unknown>)['role'])) {
      const text = extractTextContent((m as Record<string, unknown>)['content']).trim()
      if (text !== '') sysTexts.push(text)
    } else {
      nonSys.push(m)
    }
  }

  if (stage === 'split_system') {
    const nextMessages: unknown[] = []
    if (sysTexts.length > 0) {
      nextMessages.push({
        role: 'user',
        content: `[Instructions]\n${sysTexts.join('\n\n')}`,
      })
    }
    nextMessages.push(...nonSys)
    if (nextMessages.length === 0) {
      nextMessages.push({ role: 'user', content: 'Hello' })
    }
    return { ...body, messages: nextMessages }
  }

  if (stage === 'strip_system') {
    const nextMessages = nonSys.length > 0 ? nonSys : [{ role: 'user', content: 'Hello' }]
    return { ...body, messages: nextMessages }
  }

  // neutral_minimal：移除 tools/tool_choice，仅保留最近核心对话 + 中性 system
  const tail = nonSys
    .filter((m) => {
      if (m === null || typeof m !== 'object') return false
      const role = (m as Record<string, unknown>)['role']
      return role === 'user' || role === 'assistant'
    })
    .slice(-MINIMAL_KEEP_MESSAGES)
    .map((m) => {
      const rec = m as Record<string, unknown>
      const text = extractTextContent(rec['content']).trim()
      return {
        role: rec['role'],
        content: text !== '' ? text : 'Continue.',
      }
    })

  const nextMessages: unknown[] = [
    { role: 'system', content: NEUTRAL_SYSTEM_PROMPT },
    ...(tail.length > 0 ? tail : [{ role: 'user', content: 'Hello' }]),
  ]

  const cleaned: Record<string, unknown> = { ...body, messages: nextMessages }
  delete cleaned['tools']
  delete cleaned['tool_choice']
  delete cleaned['functions']
  delete cleaned['function_call']
  return cleaned
}

/**
 * 计算本次遇到 `11-128` 时还应尝试的抢救阶段队列。
 * 若请求已预应用过某个缓存阶段 `alreadyTriedStage`，跳过它及更轻的阶段，直接尝试更重阶段。
 */
export function nextRescueStages(alreadyTriedStage?: RescueStage): RescueStage[] {
  if (alreadyTriedStage === undefined) return [...RESCUE_STAGES]
  const idx = RESCUE_STAGES.indexOf(alreadyTriedStage)
  if (idx < 0) return [...RESCUE_STAGES]
  return RESCUE_STAGES.slice(idx + 1)
}
