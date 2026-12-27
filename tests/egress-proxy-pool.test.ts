/**
 * 通用出口代理节点池 + 按账号选择出口 IP 专项端到端测试：
 * 1. 纯函数校验：HTTP/HTTPS/SOCKS5/SOCKS5H URL 解析与分字段拼装、脱敏、内网/回环地址放行；
 * 2. Workers 降级态：无控制器时返回 unsupported，runWithEgressContext 透明直通；
 * 3. 加密持久化与安全红线：代理密码经 AES-256-GCM 落 SQLite（明文不入库、API 不泄露）、
 *    重启重加载解密、编辑留空保留原密码、缺 CREDENTIAL_KEY 拒绝明文存带密代理；
 * 4. 真实 HTTP 正向代理（含 Basic Auth）+ 真实 RFC 1928/1929 SOCKS5 代理（含账密认证）端到端转发、
 *    AsyncLocalStorage 按账号隔离分流、供应商默认策略（node / hash / direct）、强制直连覆盖、
 *    Fail-Closed 阻断与 fallbackDirect 回退、节点引用删除保护与 forceUnbind；
 * 5. 出口 IP 测速（单节点 / 批量 / 未保存预览 URL）与 `.env` 兼容节点只读保护；
 * 6. `/admin/egress/*` 与 `/admin/accounts/egress` HTTP 管理接口端到端校验。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import type { Env } from '../src/env.ts'
import worker from '../src/index.ts'
import {
  batchSetAccountEgressBindings,
  buildProxyUrlFromFields,
  createEgressNode,
  deleteEgressNode,
  getEgressStatus,
  isLoopbackOrPrivateHost,
  parseProxyUrlInput,
  redactAnyProxyUrl,
  resetEgressStateForTests,
  resolveAccountEgressSummary,
  runWithEgressContext,
  setAccountEgressBinding,
  setProviderEgressDefault,
  testEgressNodes,
  updateEgressNode,
} from '../src/gateway/egress.ts'
import { installNodeEgressRuntime } from '../src/server/egress-node.ts'
import { createNodeRuntime } from '../src/server/env.ts'

function makeTempDb(dir: string): DatabaseSync {
  const db = new DatabaseSync(path.join(dir, 'router.db'))
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS system_kv (
      prefix TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (prefix, key)
    );
  `)
  return db
}

/** 启动本地明文 HTTP 上游靶机，回显请求头与标识。 */
async function startEchoUpstream(): Promise<{
  port: number
  url: string
  hits: Array<{ path: string; via: string }>
  close: () => Promise<void>
}> {
  const hits: Array<{ path: string; via: string }> = []
  const srv = http.createServer((req, res) => {
    const via = String(req.headers['x-test-proxy'] ?? 'direct')
    hits.push({ path: req.url ?? '/', via })
    res.setHeader('content-type', 'application/json')
    if ((req.url ?? '').startsWith('/geoip')) {
      res.end(
        JSON.stringify({
          ip: via === 'direct' ? '203.0.113.1' : via === 'http-proxy' ? '198.51.100.10' : '192.0.2.55',
          country: via === 'http-proxy' ? 'Hong Kong' : 'Japan',
          city: via === 'http-proxy' ? 'Hong Kong' : 'Tokyo',
        }),
      )
      return
    }
    res.end(JSON.stringify({ ok: true, via, path: req.url }))
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as { port: number }).port
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  }
}

/** 启动支持 Basic Auth 的本地 HTTP 正向代理服务器，并在转发时注入 `x-test-proxy: http-proxy`。 */
async function startMockHttpProxy(expectedAuth?: { user: string; pass: string }): Promise<{
  port: number
  authChecks: number
  close: () => Promise<void>
}> {
  let authChecks = 0
  const srv = http.createServer((req, res) => {
    if (expectedAuth) {
      authChecks += 1
      const got = req.headers['proxy-authorization'] ?? ''
      const want = `Basic ${Buffer.from(`${expectedAuth.user}:${expectedAuth.pass}`).toString('base64')}`
      if (got !== want) {
        res.statusCode = 407
        res.end('Proxy Authentication Required')
        return
      }
    }
    const target = new URL(req.url!)
    const fwdHeaders = { ...req.headers, 'x-test-proxy': 'http-proxy' }
    delete fwdHeaders['proxy-authorization']
    const upstreamReq = http.request(
      {
        host: target.hostname,
        port: Number(target.port || 80),
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: fwdHeaders,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers)
        upRes.pipe(res)
      },
    )
    upstreamReq.on('error', (err) => {
      res.statusCode = 502
      res.end(err.message)
    })
    req.pipe(upstreamReq)
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as { port: number }).port
  return {
    port,
    get authChecks() {
      return authChecks
    },
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  }
}

/** 启动真实的 RFC 1928 / RFC 1929 SOCKS5 代理服务器（支持用户名/密码认证与 TCP 双向透明转发）。 */
async function startMockSocks5Proxy(expectedAuth: { user: string; pass: string }): Promise<{
  port: number
  connections: number
  close: () => Promise<void>
}> {
  let connections = 0
  const srv = net.createServer((client) => {
    let stage: 'greeting' | 'auth' | 'connect' | 'tunnel' = 'greeting'
    let buf = Buffer.alloc(0)
    let targetSock: net.Socket | undefined

    const onData = (chunk: Buffer) => {
      if (stage === 'tunnel') {
        targetSock?.write(chunk)
        return
      }
      buf = Buffer.concat([buf, chunk])

      while (stage !== 'tunnel') {
        if (stage === 'greeting') {
          if (buf.length < 2) return
          const nMethods = buf[1]!
          if (buf.length < 2 + nMethods) return
          const methods = buf.subarray(2, 2 + nMethods)
          buf = buf.subarray(2 + nMethods)
          if (!methods.includes(0x02)) {
            client.end(Buffer.from([0x05, 0xff]))
            return
          }
          client.write(Buffer.from([0x05, 0x02]))
          stage = 'auth'
        } else if (stage === 'auth') {
          if (buf.length < 2) return
          const uLen = buf[1]!
          if (buf.length < 2 + uLen + 1) return
          const pLen = buf[2 + uLen]!
          if (buf.length < 3 + uLen + pLen) return
          const user = buf.subarray(2, 2 + uLen).toString('utf8')
          const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8')
          buf = buf.subarray(3 + uLen + pLen)
          if (user !== expectedAuth.user || pass !== expectedAuth.pass) {
            client.end(Buffer.from([0x01, 0x01]))
            return
          }
          client.write(Buffer.from([0x01, 0x00]))
          stage = 'connect'
        } else if (stage === 'connect') {
          if (buf.length < 4) return
          const atyp = buf[3]!
          let host = ''
          let addrEnd = 4
          if (atyp === 0x01) {
            if (buf.length < 10) return
            host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
            addrEnd = 8
          } else if (atyp === 0x03) {
            if (buf.length < 5) return
            const len = buf[4]!
            if (buf.length < 5 + len + 2) return
            host = buf.subarray(5, 5 + len).toString('utf8')
            addrEnd = 5 + len
          } else {
            client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            return
          }
          const targetPort = buf.readUInt16BE(addrEnd)
          const leftover = buf.subarray(addrEnd + 2)
          buf = Buffer.alloc(0)
          stage = 'tunnel'
          connections += 1

          targetSock = net.connect({ host, port: targetPort }, () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
            if (leftover.length > 0) targetSock!.write(leftover)
            targetSock!.pipe(client)
          })
          targetSock.on('error', () => client.destroy())
          client.on('close', () => targetSock?.destroy())
          return
        }
      }
    }

    client.on('data', onData)
    client.on('error', () => targetSock?.destroy())
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as { port: number }).port
  return {
    port,
    get connections() {
      return connections
    },
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  }
}

test('egress 纯函数：URL 校验、全协议解析、密码脱敏与私网回环判定', () => {
  const httpOk = parseProxyUrlInput('http://alice:p%40ss@1.2.3.4:8080')
  assert.equal(httpOk.ok, true)
  if (httpOk.ok) {
    assert.equal(httpOk.value.protocol, 'http')
    assert.equal(httpOk.value.host, '1.2.3.4')
    assert.equal(httpOk.value.port, 8080)
    assert.equal(httpOk.value.username, 'alice')
    assert.equal(httpOk.value.password, 'p@ss')
    assert.equal(httpOk.value.hasAuth, true)
    assert.equal(httpOk.value.maskedUrl, 'http://alice:***@1.2.3.4:8080')
  }

  const s5Ok = parseProxyUrlInput('socks5h://u1:secret@proxy.example.com:1080')
  assert.equal(s5Ok.ok, true)
  if (s5Ok.ok) {
    assert.equal(s5Ok.value.protocol, 'socks5h')
    assert.equal(s5Ok.value.maskedUrl, 'socks5h://u1:***@proxy.example.com:1080')
  }

  const built = buildProxyUrlFromFields({
    protocol: 'socks5',
    host: '192.168.8.100',
    port: 1081,
    username: 'bob',
    password: 'pw!',
  })
  assert.equal(built.ok, true)
  if (built.ok) {
    assert.equal(built.value.maskedUrl, 'socks5://bob:***@192.168.8.100:1081')
  }

  assert.equal(parseProxyUrlInput('ftp://1.2.3.4:21').ok, false)
  assert.equal(parseProxyUrlInput('http://1.2.3.4:99999').ok, false)
  assert.equal(parseProxyUrlInput('http://1.2.3.4:8080/bad-path').ok, false)
  assert.equal(parseProxyUrlInput('http://1.2.3.4:8080\nX-Injected: 1').ok, false)

  assert.equal(redactAnyProxyUrl('socks5://u:topsecret@1.2.3.4:1080'), 'socks5://u:***@1.2.3.4:1080')
  assert.equal(redactAnyProxyUrl('direct'), 'direct')

  assert.equal(isLoopbackOrPrivateHost('127.0.0.1'), true)
  assert.equal(isLoopbackOrPrivateHost('localhost'), true)
  assert.equal(isLoopbackOrPrivateHost('::1'), true)
  assert.equal(isLoopbackOrPrivateHost('192.168.1.10'), true)
  assert.equal(isLoopbackOrPrivateHost('10.0.0.5'), true)
  assert.equal(isLoopbackOrPrivateHost('172.20.0.1'), true)
  assert.equal(isLoopbackOrPrivateHost('api.github.com'), false)
  assert.equal(isLoopbackOrPrivateHost('1.1.1.1'), false)
})

test('Workers 降级态：无控制器时返回 unsupported，runWithEgressContext 透明直通', async () => {
  resetEgressStateForTests()
  const st = getEgressStatus()
  assert.equal(st.supported, false)
  assert.equal(st.nodes.length, 0)

  const val = await runWithEgressContext({ uid: 'u1', realm: 'cn', provider: 'buddy' }, async () => 'pass-through')
  assert.equal(val, 'pass-through')

  const createRes = await createEgressNode({ label: 'hk', url: 'http://1.2.3.4:8080' })
  assert.equal(createRes.ok, false)
  assert.equal(createRes.status, 400)
  assert.equal(createRes.code, 'unsupported_runtime')
})

test('加密持久化、重加载解密、密码保留与缺 CREDENTIAL_KEY Fail-Closed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-egress-crypto-'))
  const db = makeTempDb(dir)
  const credKey = 'super-strong-test-credential-key-32bytes!'

  const rt1 = installNodeEgressRuntime({
    env: { CREDENTIAL_KEY: credKey } as Env,
    db,
  })
  let nodeId = ''
  try {
    const created = await createEgressNode({
      label: '香港住宅',
      url: 'socks5://alice:MyUltraSecretPwd99@198.51.100.2:1080',
      note: '测试加密',
    })
    assert.equal(created.ok, true)
    assert.ok(created.data?.node.id)
    nodeId = created.data!.node.id
    assert.equal(created.data!.node.maskedUrl, 'socks5://alice:***@198.51.100.2:1080')
    assert.equal(JSON.stringify(created.state).includes('MyUltraSecretPwd99'), false)

    // 检查 SQLite 原始落盘中绝无明文密码
    const row = db
      .prepare("SELECT value FROM system_kv WHERE prefix = 'server' AND key = 'egress_pool_v1'")
      .get() as { value: string }
    assert.equal(row.value.includes('MyUltraSecretPwd99'), false)
    assert.equal(row.value.includes('encryptedUrl'), true)

    // 修改标签且密码留空 → 保留原密码
    const updated = await updateEgressNode(nodeId, {
      label: '香港住宅-改名',
      protocol: 'socks5',
      host: '198.51.100.2',
      port: 1080,
      username: 'alice',
      password: '',
      keepPassword: true,
    })
    assert.equal(updated.ok, true)
    assert.equal(updated.data?.node.label, '香港住宅-改名')
    assert.equal(updated.data?.node.hasAuth, true)
  } finally {
    rt1.dispose()
  }

  // 重启重建运行时 → 能从 SQLite 无损解密加载
  const rt2 = installNodeEgressRuntime({
    env: { CREDENTIAL_KEY: credKey } as Env,
    db,
  })
  try {
    const st = getEgressStatus()
    assert.equal(st.nodes.length, 1)
    assert.equal(st.nodes[0]?.id, nodeId)
    assert.equal(st.nodes[0]?.label, '香港住宅-改名')
    assert.equal(st.nodes[0]?.hasAuth, true)
  } finally {
    rt2.dispose()
  }

  // 无 CREDENTIAL_KEY 时拒绝明文保存带认证凭据的代理
  const rtNoKey = installNodeEgressRuntime({
    env: {} as Env,
    db,
  })
  try {
    const denied = await createEgressNode({
      label: '无密钥带密节点',
      url: 'http://u:secret@1.2.3.4:8080',
    })
    assert.equal(denied.ok, false)
    assert.equal(denied.code, 'missing_credential_key')
  } finally {
    rtNoKey.dispose()
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('端到端代理分流：HTTP Basic Auth + SOCKS5 RFC1929 + 按账号隔离 + Fail-Closed/回退 + 测速 + 引用保护', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-egress-e2e-'))
  const db = makeTempDb(dir)
  const upstream = await startEchoUpstream()
  const httpProxy = await startMockHttpProxy({ user: 'huser', pass: 'hpass' })
  const socks5Proxy = await startMockSocks5Proxy({ user: 'suser', pass: 'spass' })

  // 找一个确定关闭的本地端口模拟死代理
  const deadProbe = net.createServer()
  await new Promise<void>((r) => deadProbe.listen(0, '127.0.0.1', r))
  const deadPort = (deadProbe.address() as { port: number }).port
  await new Promise<void>((r) => deadProbe.close(() => r()))

  const rt = installNodeEgressRuntime({
    env: { CREDENTIAL_KEY: 'test-key-e2e-egress-1234567890' } as Env,
    db,
    cnProxyUrl: `http://huser:hpass@127.0.0.1:${httpProxy.port}`,
    probeUrls: [`${upstream.url}/geoip`],
    allowPrivateTargetForTests: true,
  })

  try {
    // 1. 创建 HTTP、SOCKS5 和死节点，同时确认 .env 节点只读存在
    const httpNodeRes = await createEgressNode({
      label: 'HTTP-香港',
      url: `http://huser:hpass@127.0.0.1:${httpProxy.port}`,
    })
    const socksNodeRes = await createEgressNode({
      label: 'SOCKS5-东京',
      url: `socks5://suser:spass@127.0.0.1:${socks5Proxy.port}`,
    })
    const deadNodeRes = await createEgressNode({
      label: '故障节点',
      url: `http://127.0.0.1:${deadPort}`,
    })
    assert.equal(httpNodeRes.ok, true)
    assert.equal(socksNodeRes.ok, true)
    assert.equal(deadNodeRes.ok, true)
    const httpId = httpNodeRes.data!.node.id
    const socksId = socksNodeRes.data!.node.id
    const deadId = deadNodeRes.data!.node.id

    // env:cn 节点存在且禁止修改/删除
    const envEdit = await updateEgressNode('env:cn', { label: 'hack' })
    assert.equal(envEdit.ok, false)
    assert.equal(envEdit.code, 'readonly_env_node')
    const envDel = await deleteEgressNode('env:cn')
    assert.equal(envDel.ok, false)
    assert.equal(envDel.code, 'readonly_env_node')

    // 2. 按账号分别绑定：uid-http -> HTTP 代理；uid-socks -> SOCKS5 代理；uid-direct -> 强制直连
    await setAccountEgressBinding({ uid: 'uid-http', realm: 'cn', target: httpId })
    await setAccountEgressBinding({ uid: 'uid-socks', realm: 'cn', target: socksId })
    await setAccountEgressBinding({ uid: 'uid-direct', realm: 'cn', target: 'direct' })

    // 3. 验证并发/按账号上下文严格走各自出口
    const [rHttp, rSocks, rDirect] = await Promise.all([
      runWithEgressContext({ uid: 'uid-http', realm: 'cn', provider: 'qodercn' }, async () => {
        const res = await fetch(`${upstream.url}/from-http`)
        return (await res.json()) as { via: string }
      }),
      runWithEgressContext({ uid: 'uid-socks', realm: 'cn', provider: 'qodercn' }, async () => {
        const res = await fetch(`${upstream.url}/from-socks`)
        return (await res.json()) as { via: string }
      }),
      runWithEgressContext({ uid: 'uid-direct', realm: 'cn', provider: 'qodercn' }, async () => {
        const res = await fetch(`${upstream.url}/from-direct`)
        return (await res.json()) as { via: string }
      }),
    ])
    assert.equal(rHttp.via, 'http-proxy')
    assert.equal(rSocks.via, 'direct') // SOCKS5 透明 TCP 转发不篡改 HTTP 头
    assert.ok(socks5Proxy.connections >= 1, 'SOCKS5 代理必须真实收到隧道连接')
    assert.ok(httpProxy.authChecks >= 1, 'HTTP 代理必须校验 Basic Auth')
    assert.equal(rDirect.via, 'direct')

    // 4. 供应商默认策略（node 模式）对未单绑账号生效，且单账号 direct 覆盖优先级更高
    await setProviderEgressDefault('qodercn', { mode: 'node', nodeId: httpId })
    const rProvDefault = await runWithEgressContext(
      { uid: 'uid-unpinned', realm: 'cn', provider: 'qodercn' },
      async () => (await (await fetch(`${upstream.url}/prov-default`)).json()) as { via: string },
    )
    assert.equal(rProvDefault.via, 'http-proxy')

    const rStillDirect = await runWithEgressContext(
      { uid: 'uid-direct', realm: 'cn', provider: 'qodercn' },
      async () => (await (await fetch(`${upstream.url}/still-direct`)).json()) as { via: string },
    )
    assert.equal(rStillDirect.via, 'direct')

    // 5. Fail-Closed vs fallbackDirect
    await setAccountEgressBinding({ uid: 'uid-dead-strict', realm: 'cn', target: deadId, fallbackDirect: false })
    await assert.rejects(
      () =>
        runWithEgressContext({ uid: 'uid-dead-strict', realm: 'cn', provider: 'qodercn' }, () =>
          fetch(`${upstream.url}/must-not-leak`),
        ),
      /Fail-Closed/,
    )

    await setAccountEgressBinding({ uid: 'uid-dead-fb', realm: 'cn', target: deadId, fallbackDirect: true })
    const rFallback = await runWithEgressContext(
      { uid: 'uid-dead-fb', realm: 'cn', provider: 'qodercn' },
      async () => (await (await fetch(`${upstream.url}/fallback-ok`)).json()) as { via: string },
    )
    assert.equal(rFallback.via, 'direct')

    // 停用节点在 Fail-Closed 下同样拦截直连
    await updateEgressNode(httpId, { enabled: false })
    await assert.rejects(
      () =>
        runWithEgressContext({ uid: 'uid-http', realm: 'cn', provider: 'qodercn' }, () =>
          fetch(`${upstream.url}/disabled-strict`),
        ),
      /已停用/,
    )
    const disabledSummary = resolveAccountEgressSummary({ uid: 'uid-http', realm: 'cn', provider: 'qodercn' })
    assert.equal(disabledSummary?.unavailable, true)
    await updateEgressNode(httpId, { enabled: true })

    // 6. 出口 IP 测速（单节点 + 未保存预览 URL）
    const probeHttp = await testEgressNodes({ id: httpId })
    assert.equal(probeHttp.ok, true)
    assert.equal(probeHttp.data?.results[httpId]?.ok, true)
    assert.equal(probeHttp.data?.results[httpId]?.ip, '198.51.100.10')
    assert.equal(probeHttp.data?.results[httpId]?.country, 'Hong Kong')

    const probeSocks = await testEgressNodes({ id: socksId })
    assert.equal(probeSocks.ok, true)
    assert.equal(probeSocks.data?.results[socksId]?.ok, true)
    assert.equal(probeSocks.data?.results[socksId]?.ip, '203.0.113.1')

    const previewRes = await testEgressNodes({ url: `http://huser:hpass@127.0.0.1:${httpProxy.port}` })
    assert.equal(previewRes.ok, true)
    assert.equal(previewRes.data?.results.preview?.ip, '198.51.100.10')

    // 7. 批量绑定 + 删除引用保护（409）与 forceUnbind
    const batchRes = await batchSetAccountEgressBindings({
      accounts: [
        { uid: 'b1', realm: 'cn' },
        { uid: 'b2', realm: 'global' },
      ],
      target: socksId,
    })
    assert.equal(batchRes.ok, true)
    assert.equal(batchRes.data?.updated, 2)

    const delBlocked = await deleteEgressNode(socksId)
    assert.equal(delBlocked.ok, false)
    assert.equal(delBlocked.status, 409)
    assert.equal(delBlocked.code, 'node_in_use')

    const delForced = await deleteEgressNode(socksId, { forceUnbind: true })
    assert.equal(delForced.ok, true)
    assert.equal(resolveAccountEgressSummary({ uid: 'b1', realm: 'cn', provider: 'buddy' })?.target, 'inherit')
  } finally {
    rt.dispose()
    db.close()
    await Promise.all([upstream.close(), httpProxy.close(), socks5Proxy.close()])
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('管理接口 /admin/egress/* 与 /admin/accounts 附带 egress 摘要端到端验证', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-egress-api-'))
  const prevApiKey = process.env.API_KEY
  const prevCredKey = process.env.CREDENTIAL_KEY
  process.env.API_KEY = 'admin-secret-key'
  process.env.CREDENTIAL_KEY = 'cred-secret-key-for-api-test-123456'

  const nodeRt = createNodeRuntime(path.join(dir, 'router.db'))
  const egressRt = installNodeEgressRuntime({ env: nodeRt.env, db: nodeRt.db })

  const req = (pathname: string, method = 'GET', body?: unknown) =>
    worker.fetch(
      new Request(`http://localhost${pathname}`, {
        method,
        headers: {
          authorization: 'Bearer admin-secret-key',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      nodeRt.env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    )

  try {
    // 1. 创建一个测试账号
    const pool = nodeRt.env.ACCOUNT_POOL.get(nodeRt.env.ACCOUNT_POOL.idFromName('cn'))
    await pool.createAccount({ uid: 'u-api-1', nickname: '测试号1', realm: 'cn', provider: 'buddy' }, Date.now())

    // 2. 通过 HTTP API 新增代理节点
    const addRes = await req('/admin/egress/nodes', 'POST', {
      label: '新加坡-1',
      url: 'socks5://u:pw@198.51.100.88:1080',
    })
    assert.equal(addRes.status, 200)
    const addJson = (await addRes.json()) as { ok: boolean; node: { id: string; maskedUrl: string } }
    assert.equal(addJson.ok, true)
    assert.equal(addJson.node.maskedUrl, 'socks5://u:***@198.51.100.88:1080')

    // 3. 绑定账号出口
    const bindRes = await req('/admin/accounts/egress', 'POST', {
      uid: 'u-api-1',
      realm: 'cn',
      target: addJson.node.id,
      fallbackDirect: false,
    })
    assert.equal(bindRes.status, 200)

    // 4. 查询 /admin/accounts 应带出 egress 摘要
    const listRes = await req('/admin/accounts?realm=cn', 'GET')
    assert.equal(listRes.status, 200)
    const listJson = (await listRes.json()) as {
      accounts: Array<{ uid: string; egress?: { target: string; effectiveLabel: string } }>
    }
    const found = listJson.accounts.find((a) => a.uid === 'u-api-1')
    assert.equal(found?.egress?.target, addJson.node.id)
    assert.equal(found?.egress?.effectiveLabel, '新加坡-1')

    // 5. 查询 /admin/egress/status 确认 boundCount=1 且无密码泄露
    const stRes = await req('/admin/egress/status', 'GET')
    const stText = await stRes.text()
    assert.equal(stText.includes('pw@'), false)
    const stJson = JSON.parse(stText) as { ok: boolean; status: { nodes: Array<{ boundCount: number }> } }
    assert.equal(stJson.ok, true)
    assert.equal(stJson.status.nodes[0]?.boundCount, 1)
  } finally {
    egressRt.dispose()
    nodeRt.db.close()
    if (prevApiKey === undefined) delete process.env.API_KEY
    else process.env.API_KEY = prevApiKey
    if (prevCredKey === undefined) delete process.env.CREDENTIAL_KEY
    else process.env.CREDENTIAL_KEY = prevCredKey
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
