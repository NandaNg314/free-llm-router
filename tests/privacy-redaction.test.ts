/**
 * 双向隐私脱敏（Privacy Redaction）与可选语义推理模型增强的完整单测与端到端集成测试。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import worker from '../src/index.js'
import { createNodeRuntime } from '../src/server/env.js'
import { createAccountState } from '../src/pool/state.js'
import {
  PrivacyRedactBlockedError,
  PrivacyRedactConfigError,
  PrivacyRedactFailClosedError,
  StreamingPlaceholderRestorer,
  clearPrivacyRedactStats,
  defaultStoredPrivacyRedactConfig,
  getPrivacyRedactStats,
  isPublicIpv4,
  isValidBankCard,
  isValidChineseIdCard,
  makeDeterministicPlaceholder,
  mergeAndValidatePrivacyRedactConfig,
  redactOutboundChatRequest,
  redactSingleText,
  resetPrivacyRedactRuntimeForTest,
  toPublicPrivacyRedactConfig,
  wrapPrivacyRestoreSseStream,
  type RuntimePrivacyRedactConfig,
} from '../src/gateway/privacy-redact.js'

const ADMIN_KEY = 'privacy-test-admin-key-2026'
const CRED_KEY = 'privacy-test-cred-key-32bytes-seed!!'

function dbFile(name: string): string {
  fs.mkdirSync(path.join(process.cwd(), '.build'), { recursive: true })
  return path.join(process.cwd(), '.build', `test-privacy-${name}.db`)
}

function wipe(dbPath: string): void {
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (fs.existsSync(f)) fs.unlinkSync(f)
  }
}

function withEnv(dbPath: string, vars: Record<string, string>) {
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k]
    process.env[k] = v
  }
  try {
    return createNodeRuntime(dbPath)
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

function makeRuntimeConfig(
  overrides: Partial<RuntimePrivacyRedactConfig> = {},
): RuntimePrivacyRedactConfig {
  const base = toPublicPrivacyRedactConfig(defaultStoredPrivacyRedactConfig())
  return {
    ...base,
    enabled: true,
    ...overrides,
    categories: {
      ...base.categories,
      ...(overrides.categories ?? {}),
    },
    modelDetector: {
      ...base.modelDetector,
      ...(overrides.modelDetector ?? {}),
    },
  }
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let out = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out += decoder.decode(value, { stream: true })
  }
  out += decoder.decode()
  return out
}

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c))
      controller.close()
    },
  })
}

// ───────────────────── 1. 确定性高置信规则与反误报 ─────────────────────

test('高置信密钥：PEM / API Key / JWT / Bearer / URL 密码 / .env 赋值精准脱敏且往返无损', async () => {
  resetPrivacyRedactRuntimeForTest()
  const cfg = makeRuntimeConfig()
  const pem = [
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEAtestPrivateKeyMaterialLine0123456789abcdef',
    '-----END RSA PRIVATE KEY-----',
  ].join('\n')
  const openaiKey = 'sk-proj-9k2mN7xQ4vL8pR1wT6yB3cF5hJ0dS2aE'
  const ghToken = 'ghp_1234567890abcdefghijklmnopQRSTUV'
  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV'
  const bearerTok = 'tok_live_real_bearer_value_99887766'
  // 刻意构造密码与主机名重名场景，验证 RegExp `d` 标志精确定位密码段
  const dbUrl = 'postgres://admin:prodpass99@prodpass99.internal:5432/app'
  const envLine = 'DB_PASSWORD="SuperStrongPass#2026"\nAPI_KEY="your_api_key"\nSECRET="${ENV_SECRET}"'

  const sample = [
    pem,
    `key1=${openaiKey}`,
    `key2=${ghToken}`,
    `jwt=${jwt}`,
    `Authorization: Bearer ${bearerTok}`,
    `url=${dbUrl}`,
    envLine,
  ].join('\n')

  const res = await redactSingleText(sample, cfg, { salt: 'unit-salt' })

  assert.equal(res.restoredText, sample, '往返还原必须 100% 字节一致')
  assert.ok(!res.redactedText.includes('MIIEowIBAAKCAQEA'), 'PEM 私钥不得外泄')
  assert.ok(!res.redactedText.includes(openaiKey), 'OpenAI Key 不得外泄')
  assert.ok(!res.redactedText.includes(ghToken), 'GitHub Token 不得外泄')
  assert.ok(!res.redactedText.includes(jwt), 'JWT 不得外泄')
  assert.ok(!res.redactedText.includes(bearerTok), 'Bearer Token 不得外泄')
  assert.ok(res.redactedText.includes('Authorization: Bearer {{BEARER_TOKEN_'), 'Bearer 前缀应保留')
  assert.ok(
    res.redactedText.includes('@prodpass99.internal:5432/app'),
    'URL 主机名必须保留，不能被同名密码替换错位',
  )
  assert.ok(!res.redactedText.includes('admin:prodpass99@'), 'URL 密码段必须被替换')
  assert.ok(!res.redactedText.includes('SuperStrongPass#2026'), '.env 真实密码必须被替换')
  assert.ok(res.redactedText.includes('DB_PASSWORD="{{SECRET_'), '.env 键名与引号结构应保留')
  // 反误报校验
  assert.ok(res.redactedText.includes('API_KEY="your_api_key"'), '示例占位值 your_api_key 不得误报')
  assert.ok(res.redactedText.includes('SECRET="${ENV_SECRET}"'), '环境变量引用 ${ENV_SECRET} 不得误报')
})

test('PII 规则：邮箱排除测试域与资源名、身份证 GB 校验、银行卡 Luhn、公网 IP 开关', async () => {
  resetPrivacyRedactRuntimeForTest()
  // 合法 18 位中国大陆身份证号（11010519491231002X 是 GB 11643 标准校验测试号）
  assert.equal(isValidChineseIdCard('11010519491231002X'), true)
  assert.equal(isValidChineseIdCard('110105194912310021'), false, '校验位错误应拒')
  assert.equal(isValidChineseIdCard('11010520240231002X'), false, '非法日期 2月31日 应拒')

  // Luhn 银行卡校验
  assert.equal(isValidBankCard('6222 0202 0011 2233 444'), false)
  assert.equal(isValidBankCard('4532 0151 1283 0366'), true)
  assert.equal(isValidBankCard('4444 4444 4444 4444'), false, '全同数字应拒')

  // 公网 IP 校验
  assert.equal(isPublicIpv4('8.8.8.8'), true)
  assert.equal(isPublicIpv4('192.168.1.10'), false)
  assert.equal(isPublicIpv4('10.0.0.1'), false)
  assert.equal(isPublicIpv4('127.0.0.1'), false)
  assert.equal(isPublicIpv4('172.16.5.1'), false)

  const cfg = makeRuntimeConfig({
    categories: {
      secrets: true,
      email: true,
      phone: true,
      idCard: true,
      bankCard: true,
      publicIp: true,
    },
  })
  const text = [
    '真邮箱 alice@acme-corp.io，假邮箱 bob@example.com，测试 dev@foo.test，图标 icon@2x.png',
    '手机号 13912345678，身份证 11010519491231002X，卡号 4532 0151 1283 0366',
    '公网 8.8.4.4，私网 192.168.1.8，版本号 v1.2.3.4',
  ].join('\n')

  const res = await redactSingleText(text, cfg, { salt: 'pii-salt' })
  assert.equal(res.restoredText, text)
  assert.ok(!res.redactedText.includes('alice@acme-corp.io'))
  assert.ok(res.redactedText.includes('bob@example.com'), 'example.com 应排除')
  assert.ok(res.redactedText.includes('dev@foo.test'), '.test 应排除')
  assert.ok(res.redactedText.includes('icon@2x.png'), '@2x.png 资源名应排除')
  assert.ok(!res.redactedText.includes('13912345678'))
  assert.ok(!res.redactedText.includes('11010519491231002X'))
  assert.ok(!res.redactedText.includes('4532 0151 1283 0366'))
  assert.ok(!res.redactedText.includes('8.8.4.4'))
  assert.ok(res.redactedText.includes('192.168.1.8'), '私网 IP 不应脱敏')
  assert.ok(res.redactedText.includes('v1.2.3.4'), '版本号不应脱敏')
})

test('自定义敏感词、自定义正则（防 ReDoS）与「从不脱敏」通配白名单', async () => {
  resetPrivacyRedactRuntimeForTest()
  // 验证 ReDoS 嵌套量词被拒绝
  await assert.rejects(
    () =>
      mergeAndValidatePrivacyRedactConfig(
        defaultStoredPrivacyRedactConfig(),
        { customRegexes: [{ label: 'BAD', pattern: '(a+)+' }] },
        async (p) => p,
      ),
    PrivacyRedactConfigError,
  )

  const cfg = makeRuntimeConfig({
    customTerms: ['星河计划', '绝密代号Alpha'],
    customRegexes: [{ label: 'EMP_ID', pattern: 'EMP-[0-9]{6}' }],
    allowlist: ['*@trusted-demo.cn', 'EMP-000*'],
  })

  const sample =
    '项目：星河计划，员工 EMP-123456 和测试号 EMP-000111，邮箱 vip@trusted-demo.cn 与 real@client.cn。'
  const res = await redactSingleText(sample, cfg, { salt: 'custom-salt' })

  assert.equal(res.restoredText, sample)
  assert.ok(!res.redactedText.includes('星河计划'))
  assert.ok(!res.redactedText.includes('EMP-123456'))
  assert.ok(res.redactedText.includes('EMP-000111'), '白名单通配 EMP-000* 应放行')
  assert.ok(res.redactedText.includes('vip@trusted-demo.cn'), '白名单通配 *@trusted-demo.cn 应放行')
  assert.ok(!res.redactedText.includes('real@client.cn'))
})

test('确定性占位符：同原值多次出现与多轮请求映射一致，且已有占位符不二次打码', async () => {
  resetPrivacyRedactRuntimeForTest()
  const cfg = makeRuntimeConfig()
  const key = 'sk-proj-deterministic1234567890abcdef'
  const r1 = await redactSingleText(`A=${key} B=${key}`, cfg, { salt: 'same-salt' })
  const r2 = await redactSingleText(`C=${key}`, cfg, { salt: 'same-salt' })
  const expectedPh = makeDeterministicPlaceholder('API_KEY', key, 'same-salt')

  assert.equal(r1.redactedText, `A=${expectedPh} B=${expectedPh}`)
  assert.equal(r2.redactedText, `C=${expectedPh}`)

  // 对已经含占位符的文本再次扫描，绝不二次打码
  const r3 = await redactSingleText(r1.redactedText, cfg, { salt: 'same-salt' })
  assert.equal(r3.redactedText, r1.redactedText)
  assert.equal(r3.hits.length, 0)
})

// ───────────────────── 2. 流式跨 chunk 还原 & Tool Call JSON 转义 ─────────────────────

test('StreamingPlaceholderRestorer：单字符拆分 chunk 还原、孤立大括号 flush 与未知模板保留', () => {
  const ph = makeDeterministicPlaceholder('SECRET', 'val"with\\slash\nnewline', 's')
  const map = new Map([[ph, 'val"with\\slash\nnewline']])
  const restorer = new StreamingPlaceholderRestorer((k) => map.get(k))

  const input = `前缀 ${ph} 未知 {{NOT_IN_MAP}} 尾部孤立{`
  let output = ''
  for (const ch of input) {
    output += restorer.push(ch)
  }
  output += restorer.flush()

  assert.equal(output, `前缀 val"with\\slash\nnewline 未知 {{NOT_IN_MAP}} 尾部孤立{`)
})

test('wrapPrivacyRestoreSseStream：跨 chunk 切分文本、Tool Call JSON 转义还原与 finish_reason 同帧保序', async () => {
  resetPrivacyRedactRuntimeForTest()
  const rawSecret = 'pass"quote\\slash\nline2'
  const ph = makeDeterministicPlaceholder('SECRET', rawSecret, 'sse-salt')

  const session = {
    providerId: 'buddy',
    model: 'deepseek-v4.1-flash',
    action: 'mask' as const,
    placeholderToRaw: new Map([[ph, rawSecret]]),
    hits: [],
    hitCount: 1,
    modelUsed: false,
    modelDegraded: false,
  }

  // 构造把占位符故意从中间撕裂成 4 个 SSE chunk 的流，并测试 tool_calls.arguments 中的 JSON 转义安全
  const p1 = ph.slice(0, 4)
  const p2 = ph.slice(4, 11)
  const p3 = ph.slice(11)

  const frames = [
    `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: `结果:${p1}` }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: p2 }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: `${p3} 结尾{` }, finish_reason: 'stop' }] })}\n\n`,
    // 工具参数被切碎并含特殊字符原值
    `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'save', arguments: `{"pwd":"${p1}` } }] }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: `${p2}${p3}"}` } }] }, finish_reason: 'tool_calls' }] })}\n\n`,
    'data: [DONE]\n\n',
  ]

  const restoredSse = await readStreamText(wrapPrivacyRestoreSseStream(streamFromChunks(frames), session))

  let fullContent = ''
  let fullArgs = ''
  for (const line of restoredSse.split('\n')) {
    const t = line.trim()
    if (!t.startsWith('data:') || t === 'data: [DONE]') continue
    const obj = JSON.parse(t.slice(5).trim()) as {
      choices?: Array<{
        delta?: {
          content?: string
          tool_calls?: Array<{ function?: { arguments?: string } }>
        }
      }>
    }
    const delta = obj.choices?.[0]?.delta
    if (typeof delta?.content === 'string') fullContent += delta.content
    const arg = delta?.tool_calls?.[0]?.function?.arguments
    if (typeof arg === 'string') fullArgs += arg
  }

  assert.equal(fullContent, `结果:${rawSecret} 结尾{`, '同帧 finish_reason 与跨 chunk 内容顺序必须严格一致')
  const parsedArgs = JSON.parse(fullArgs) as { pwd: string }
  assert.equal(parsedArgs.pwd, rawSecret, 'Tool Call 参数中含引号/反斜杠/换行的原值还原后必须仍是合法 JSON')
})

// ───────────────────── 3. 动作模式、供应商范围与 thinking 签名保护 ─────────────────────

test('三种动作模式（mask / warn / block）、供应商豁免与 thinking 签名块保护', async () => {
  resetPrivacyRedactRuntimeForTest()
  const rawBody = {
    model: 'test-model',
    messages: [
      {
        role: 'assistant',
        content: '记录邮箱 ops@real-company.com',
        reasoning_content: '内部思维链含 sk-proj-9k2mN7xQ4vL8pR1wT6yB3cF5hJ0dS2aE 不得改写',
        thinking: 'thinking 签名内容 sk-proj-9k2mN7xQ4vL8pR1wT6yB3cF5hJ0dS2aE',
        signature: 'sig_opaque_hmac_token',
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: '联系 13812345678' },
          { type: 'thinking', thinking: '不应动 13812345678' },
        ],
      },
    ],
  }

  // ① 供应商豁免（exclude）
  const excludeCfg = makeRuntimeConfig({ providerScope: 'exclude', providers: ['trusted'] })
  const skipped = await redactOutboundChatRequest({
    rawBody,
    providerId: 'trusted',
    model: 'm1',
    config: excludeCfg,
  })
  assert.equal(skipped.body, rawBody, '豁免供应商必须原样放行')
  assert.equal(skipped.session, undefined)

  // ② warn 模式：不改写请求体但记观测
  const warnCfg = makeRuntimeConfig({ action: 'warn' })
  const warned = await redactOutboundChatRequest({
    rawBody,
    providerId: 'buddy',
    model: 'm1',
    config: warnCfg,
  })
  assert.equal(warned.body, rawBody, 'warn 模式不改写请求体')
  assert.equal(getPrivacyRedactStats().totalWarned, 1)

  // ③ block 模式：抛出 422 阻止外发，且报错信息不含敏感明文
  const blockCfg = makeRuntimeConfig({ action: 'block' })
  await assert.rejects(
    () =>
      redactOutboundChatRequest({
        rawBody,
        providerId: 'buddy',
        model: 'm1',
        config: blockCfg,
      }),
    (err: unknown) => {
      assert.ok(err instanceof PrivacyRedactBlockedError)
      assert.equal(err.status, 422)
      assert.ok(!err.message.includes('13812345678'), '拦截报错绝不能泄露原值')
      assert.ok(!err.message.includes('ops@real-company.com'))
      return true
    },
  )

  // ④ mask 模式：改写可见正文，严格保留 reasoning_content / thinking / signature 不动
  const maskCfg = makeRuntimeConfig({ action: 'mask' })
  const masked = await redactOutboundChatRequest({
    rawBody,
    providerId: 'buddy',
    model: 'm1',
    config: maskCfg,
  })
  const msgs = (masked.body as { messages: Array<Record<string, unknown>> }).messages
  assert.ok(!String(msgs[0]!.content).includes('ops@real-company.com'))
  assert.equal(
    msgs[0]!.reasoning_content,
    rawBody.messages[0]!.reasoning_content,
    'reasoning_content 不得被改写',
  )
  assert.equal(msgs[0]!.thinking, rawBody.messages[0]!.thinking, 'thinking 不得被改写')
  assert.equal(msgs[0]!.signature, 'sig_opaque_hmac_token', 'signature 不得被改写')
  const parts = msgs[1]!.content as Array<Record<string, unknown>>
  assert.ok(!String(parts[0]!.text).includes('13812345678'))
  assert.equal(parts[1]!.thinking, '不应动 13812345678', 'content 数组中 thinking 块不得改写')
})

// ───────────────────── 4. 可选语义推理模型（OpenAI 兼容 & Sidecar）+ 缓存 + Fail-Closed ─────────────────────

test('可选推理模型模式 A（OpenAI 兼容）：抽取自然语言人名/地址并命中增量哈希缓存', async () => {
  resetPrivacyRedactRuntimeForTest()
  let calls = 0
  const mockFetch: typeof fetch = async (_url, init) => {
    calls += 1
    assert.equal(init?.method, 'POST')
    return Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              entities: [
                { text: '林知夏', type: 'PERSON', score: 0.94 },
                { text: '杭州市西湖区文三路100号', type: 'ADDRESS', score: 0.91 },
                { text: '低置信词', type: 'PERSON', score: 0.42 },
              ],
            }),
          },
        },
      ],
    })
  }

  const cfg = makeRuntimeConfig({
    modelDetector: {
      enabled: true,
      kind: 'openai',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen2.5:3b',
      minScore: 0.75,
      timeoutMs: 3000,
      onError: 'fail_closed',
      hasApiKey: false,
    },
  })

  const body = {
    model: 'm1',
    messages: [{ role: 'user', content: '客户林知夏住在杭州市西湖区文三路100号，不要动低置信词。' }],
  }

  const r1 = await redactOutboundChatRequest({
    rawBody: body,
    providerId: 'buddy',
    model: 'm1',
    config: cfg,
    fetchImpl: mockFetch,
  })
  assert.equal(calls, 1)
  const text1 = String((r1.body as { messages: Array<{ content: string }> }).messages[0]!.content)
  assert.ok(!text1.includes('林知夏'))
  assert.ok(!text1.includes('杭州市西湖区文三路100号'))
  assert.ok(text1.includes('低置信词'), '低于 minScore 阈值的实体不得脱敏')
  assert.ok(text1.includes('{{PERSON_') && text1.includes('{{ADDRESS_'))

  // 相同历史消息第二轮进来应直接命中增量哈希缓存，不再重复推理
  const r2 = await redactOutboundChatRequest({
    rawBody: body,
    providerId: 'buddy',
    model: 'm1',
    config: cfg,
    fetchImpl: mockFetch,
  })
  assert.equal(calls, 1, '历史未变段落应命中增量缓存，不再请求推理模型')
  assert.ok(getPrivacyRedactStats().totalModelCacheHits >= 1)
  assert.equal(
    String((r2.body as { messages: Array<{ content: string }> }).messages[0]!.content),
    text1,
  )
})

test('可选推理模型模式 B（PII Sidecar）+ Fail-Closed 503 与 rules_only 降级策略', async () => {
  resetPrivacyRedactRuntimeForTest()
  const sidecarFetch: typeof fetch = async (url, init) => {
    assert.equal(String(url), 'http://127.0.0.1:8788/detect')
    const parsed = JSON.parse(String(init?.body)) as { texts: string[] }
    const results = parsed.texts.map((t) => {
      const idx = t.indexOf('陈明远')
      return idx >= 0 ? [{ start: idx, end: idx + 3, label: 'PERSON', score: 0.96 }] : []
    })
    return Response.json({ results })
  }

  const sidecarCfg = makeRuntimeConfig({
    modelDetector: {
      enabled: true,
      kind: 'sidecar',
      baseUrl: 'http://127.0.0.1:8788',
      model: '',
      minScore: 0.75,
      timeoutMs: 3000,
      onError: 'fail_closed',
      hasApiKey: false,
    },
  })

  const okRes = await redactOutboundChatRequest({
    rawBody: { model: 'm', messages: [{ role: 'user', content: '负责人陈明远已确认。' }] },
    providerId: 'buddy',
    model: 'm',
    config: sidecarCfg,
    fetchImpl: sidecarFetch,
  })
  const maskedText = String((okRes.body as { messages: Array<{ content: string }> }).messages[0]!.content)
  assert.ok(!maskedText.includes('陈明远'))
  assert.ok(maskedText.includes('{{PERSON_'))

  // 故障 + fail_closed ⇒ 必须抛 503，绝不裸奔发送原文
  const brokenFetch: typeof fetch = async () => {
    throw new Error('ECONNREFUSED')
  }
  await assert.rejects(
    () =>
      redactOutboundChatRequest({
        rawBody: { model: 'm', messages: [{ role: 'user', content: '新文本含密码 sk-proj-9k2mN7xQ4vL8pR1wT6yB3cF5hJ0dS2aE' }] },
        providerId: 'buddy',
        model: 'm',
        config: sidecarCfg,
        fetchImpl: brokenFetch,
      }),
    (err: unknown) => {
      assert.ok(err instanceof PrivacyRedactFailClosedError)
      assert.equal(err.status, 503)
      return true
    },
  )

  // 故障 + rules_only ⇒ 降级仅用确定性规则继续保护高置信密钥
  const fallbackCfg = makeRuntimeConfig({
    modelDetector: {
      ...sidecarCfg.modelDetector,
      onError: 'rules_only',
    },
  })
  const degradedRes = await redactOutboundChatRequest({
    rawBody: { model: 'm', messages: [{ role: 'user', content: '降级测试 sk-proj-9k2mN7xQ4vL8pR1wT6yB3cF5hJ0dS2aE' }] },
    providerId: 'buddy',
    model: 'm',
    config: fallbackCfg,
    fetchImpl: brokenFetch,
  })
  assert.equal(degradedRes.session?.modelDegraded, true)
  const degradedMsg = String((degradedRes.body as { messages: Array<{ content: string }> }).messages[0]!.content)
  assert.ok(!degradedMsg.includes('sk-proj-9k2mN7xQ4vL8pR1wT6yB3cF5hJ0dS2aE'))
})

// ───────────────────── 5. 管理 API、加密存储与三协议端到端闭环 ─────────────────────

test('管理 API：AES-GCM 加密保存推理 API Key（绝不回显）、双分片同步、试一试与统计清空', async () => {
  resetPrivacyRedactRuntimeForTest()
  const db = dbFile('admin-api')
  wipe(db)
  const rt = withEnv(db, {
    API_KEY: ADMIN_KEY,
    CREDENTIAL_KEY: CRED_KEY,
  })

  try {
    // 1. 默认关闭
    const rGet0 = await worker.fetch(
      new Request('http://localhost/admin/config/privacy-redact', {
        headers: { authorization: `Bearer ${ADMIN_KEY}` },
      }),
      rt.env,
    )
    assert.equal(rGet0.status, 200)
    const d0 = (await rGet0.json()) as { ok: boolean; config: RuntimePrivacyRedactConfig }
    assert.equal(d0.ok, true)
    assert.equal(d0.config.enabled, false)
    assert.equal(d0.config.modelDetector.hasApiKey, false)

    // 2. PUT 保存（含敏感 modelDetector.apiKey），验证回包不露明文且双分片均已加密保存
    const secretModelKey = 'ollama-secret-token-xyz-999'
    const rPut = await worker.fetch(
      new Request('http://localhost/admin/config/privacy-redact', {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${ADMIN_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          enabled: true,
          action: 'mask',
          customTerms: ['机密项目X'],
          modelDetector: {
            enabled: false,
            kind: 'openai',
            baseUrl: 'http://127.0.0.1:11434/v1',
            model: 'qwen2.5:3b',
            apiKey: secretModelKey,
          },
        }),
      }),
      rt.env,
    )
    assert.equal(rPut.status, 200)
    const putText = await rPut.text()
    assert.ok(!putText.includes(secretModelKey), '响应中绝不能回显推理模型 API Key 明文')
    const putJson = JSON.parse(putText) as { config: RuntimePrivacyRedactConfig }
    assert.equal(putJson.config.enabled, true)
    assert.equal(putJson.config.modelDetector.hasApiKey, true)

    // 核查 global 分片已镜像且存储态确实是 AES-GCM 密文而非明文
    const globalPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global'))
    const storedGlobal = await globalPool.getStoredPrivacyRedactConfig()
    assert.equal(storedGlobal.enabled, true)
    assert.ok(storedGlobal.modelDetector.encryptedApiKey !== undefined)
    assert.ok(!storedGlobal.modelDetector.encryptedApiKey.includes(secretModelKey))
    const runtimeGlobal = await globalPool.getRuntimePrivacyRedactConfig()
    assert.equal(runtimeGlobal.modelApiKey, secretModelKey, '运行时解密必须还原正确 API Key')

    // 3. 试一试预览接口
    const rTest = await worker.fetch(
      new Request('http://localhost/admin/config/privacy-redact/test', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${ADMIN_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          text: '机密项目X 的密钥是 sk-proj-9k2mN7xQ4vL8pR1wT6yB3cF5hJ0dS2aE',
          useModel: false,
        }),
      }),
      rt.env,
    )
    assert.equal(rTest.status, 200)
    const testJson = (await rTest.json()) as {
      ok: boolean
      hitCount: number
      roundtripOk: boolean
      redactedText: string
    }
    assert.equal(testJson.ok, true)
    assert.equal(testJson.hitCount, 2)
    assert.equal(testJson.roundtripOk, true)
    assert.ok(!testJson.redactedText.includes('机密项目X'))
    assert.ok(!testJson.redactedText.includes('sk-proj-9k2mN7xQ4vL8pR1wT6yB3cF5hJ0dS2aE'))

    // 4. 清空统计接口
    const rClear = await worker.fetch(
      new Request('http://localhost/admin/config/privacy-redact/stats/clear', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${ADMIN_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ clearVault: true }),
      }),
      rt.env,
    )
    assert.equal(rClear.status, 200)
  } finally {
    clearPrivacyRedactStats(true)
    wipe(db)
  }
})

test('端到端网关三协议（Chat / Responses / Messages）：上游只见占位符，客户端无损收到原值', async () => {
  resetPrivacyRedactRuntimeForTest()
  const db = dbFile('e2e-gateway')
  wipe(db)
  const rt = withEnv(db, {
    API_KEY: ADMIN_KEY,
    CREDENTIAL_KEY: CRED_KEY,
    UPSTREAM_CHAT_BASE: 'https://mock-upstream.invalid',
  })

  const origFetch = globalThis.fetch
  const capturedUpstreamBodies: string[] = []
  const secretKey = 'sk-proj-EndToEndSecret9876543210abcd'
  const secretEmail = 'founder@secret-startup.io'

  try {
    // 准备一个可用的 buddy 账号并启用隐私脱敏
    const cnPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const now = Date.now()
    await cnPool.upsertAccount(
      createAccountState({ uid: 'u-privacy-1', nickname: '隐私测试号', realm: 'cn', provider: 'buddy' }),
      now,
    )
    await cnPool.putCredential(
      'u-privacy-1',
      {
        uid: 'u-privacy-1',
        accessToken: 'tok-mock-access',
        refreshToken: 'tok-mock-refresh',
        expiresAt: now + 3_600_000,
        realm: 'cn',
      },
      now,
    )
    const { stored } = await cnPool.setPrivacyRedactConfig({ enabled: true, action: 'mask' })
    await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global')).syncStoredPrivacyRedactConfig(stored)

    // Mock 上游：捕获真实出站载荷，并把收到的占位符拆成多个 SSE chunk 回显回来
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/v2/chat/completions')) {
        const bodyText = typeof init?.body === 'string' ? init.body : ''
        capturedUpstreamBodies.push(bodyText)
        const parsed = JSON.parse(bodyText) as { messages: Array<{ content: string }> }
        const userText = parsed.messages.map((m) => String(m.content)).join(' ')
        // 把收到的（已脱敏的）文本按 5 字符切块流式回显，刻意撕裂占位符边界
        const chunks: string[] = []
        for (let i = 0; i < userText.length; i += 5) {
          chunks.push(
            `data: ${JSON.stringify({
              id: 'cmpl-mock',
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: 'deepseek-v4.1-flash',
              choices: [{ index: 0, delta: { content: userText.slice(i, i + 5) }, finish_reason: null }],
            })}\n\n`,
          )
        }
        chunks.push(
          `data: ${JSON.stringify({
            id: 'cmpl-mock',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'deepseek-v4.1-flash',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
          })}\n\n`,
        )
        chunks.push('data: [DONE]\n\n')
        return new Response(streamFromChunks(chunks), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      return await origFetch(input, init)
    }) as typeof fetch

    const prompt = `回显我的密钥 ${secretKey} 和邮箱 ${secretEmail}`

    // ① OpenAI /v1/chat/completions（非流式）
    const chatRes = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: prompt }],
        }),
      }),
      rt.env,
    )
    assert.equal(chatRes.status, 200)
    const chatJson = (await chatRes.json()) as { choices: Array<{ message: { content: string } }> }
    assert.equal(chatJson.choices[0]!.message.content, prompt, 'Chat 非流式应无损还原真实密钥与邮箱')

    // ② OpenAI /v1/responses（非流式）
    const respRes = await worker.fetch(
      new Request('http://localhost/v1/responses', {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          stream: false,
          input: prompt,
        }),
      }),
      rt.env,
    )
    assert.equal(respRes.status, 200)
    const respJson = (await respRes.json()) as { output_text?: string; output?: Array<{ content?: Array<{ text?: string }> }> }
    const respText = respJson.output_text ?? respJson.output?.[0]?.content?.[0]?.text ?? ''
    assert.ok(respText.includes(secretKey) && respText.includes(secretEmail), 'Responses API 应无损还原')

    // ③ Anthropic /v1/messages（流式 SSE）
    const msgRes = await worker.fetch(
      new Request('http://localhost/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': ADMIN_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          max_tokens: 128,
          stream: true,
          messages: [{ role: 'user', content: prompt }],
        }),
      }),
      rt.env,
    )
    assert.equal(msgRes.status, 200)
    const msgSse = await msgRes.text()
    let anthropicFull = ''
    for (const line of msgSse.split('\n')) {
      if (!line.startsWith('data:')) continue
      try {
        const ev = JSON.parse(line.slice(5).trim()) as { delta?: { text?: string } }
        if (typeof ev.delta?.text === 'string') anthropicFull += ev.delta.text
      } catch {
        // 忽略非 JSON 行
      }
    }
    assert.ok(
      anthropicFull.includes(secretKey) && anthropicFull.includes(secretEmail),
      'Anthropic Messages 流式 SSE 应无损还原',
    )

    // 关键安全断言：发往上游的 3 次真实请求体里绝不包含原始密钥和真实邮箱！
    assert.equal(capturedUpstreamBodies.length, 3)
    for (const rawUp of capturedUpstreamBodies) {
      assert.ok(!rawUp.includes(secretKey), '出站上游请求绝不能包含原始 API Key')
      assert.ok(!rawUp.includes(secretEmail), '出站上游请求绝不能包含原始邮箱')
      assert.ok(rawUp.includes('{{API_KEY_') && rawUp.includes('{{EMAIL_'), '上游应只收到确定性占位符')
    }

    // ④ 切换为 block 模式：网关直接返回 422，零新增上游请求
    const { stored: blockStored } = await cnPool.setPrivacyRedactConfig({ action: 'block' })
    await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global')).syncStoredPrivacyRedactConfig(blockStored)
    const { resetPrivacyRedactConfigCache } = await import('../src/gateway/privacy-redact.js')
    resetPrivacyRedactConfigCache()

    const blockedRes = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: prompt }],
        }),
      }),
      rt.env,
    )
    assert.equal(blockedRes.status, 422, 'block 模式应返回 HTTP 422')
    const blockedText = await blockedRes.text()
    assert.ok(!blockedText.includes(secretKey), '拦截响应体绝不能回显原始密钥')
    assert.equal(capturedUpstreamBodies.length, 3, '被拦截请求绝不能发出上游请求')

    // ⑤ 一键暂停（paused: true）：保留规则但立即放行
    const { stored: pausedStored } = await cnPool.setPrivacyRedactConfig({ paused: true })
    await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global')).syncStoredPrivacyRedactConfig(pausedStored)
    resetPrivacyRedactConfigCache()

    const pausedRes = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: prompt }],
        }),
      }),
      rt.env,
    )
    assert.equal(pausedRes.status, 200, '一键暂停后应正常放行')
    assert.equal(capturedUpstreamBodies.length, 4)
  } finally {
    globalThis.fetch = origFetch
    clearPrivacyRedactStats(true)
    wipe(db)
  }
})
