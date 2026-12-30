import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'
import { loadConfig } from '../src/config.ts'
import type { ConfigOption, NormalizedEvent } from '../src/protocol.ts'
import { compactTitle } from '../src/session-manager.ts'
import { resolveAppVersion } from '../src/version.ts'
import { connectAttempt, eventSeq, ONE_PIXEL_PNG_BASE64, startGateway, TestClient } from './helpers.ts'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

test('session titles are compacted to a short single line', () => {
  assert.equal(compactTitle('hello'), 'hello')
  assert.equal(compactTitle('  多个   空格\n换行  '), '多个 空格 换行')
  const long = compactTitle('请帮我看看 这个很长的对话标题会不会把导航栏里的设置按钮挤掉呢？')
  assert.equal(long.length, 19)
  assert.ok(long.endsWith('…'))
  assert.ok(!long.includes('\n'))
})

test('hello reports package version, upstream version and the model alias single source', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const hello = client.messages.find(msg => msg.type === 'hello')
    assert.ok(hello && hello.type === 'hello')
    assert.equal(hello.gatewayVersion, resolveAppVersion())
    assert.match(hello.gatewayVersion, /^\d+\.\d+\.\d+/)
    assert.equal(hello.upstreamVersion, env.gateway.config.dsh.version ?? null)
    assert.deepEqual(hello.modelAliases, {
      'deepseek-v4-flash': 'deepseek-flash',
      'deepseek-v4-flash-vision-exp': 'deepseek-flash',
    })
    assert.equal('dshVersion' in hello, false, 'legacy hello field renamed to upstreamVersion')
  } finally {
    client.close()
    await env.cleanup()
  }
})

type ProviderEnvKey = 'DEEPSEEK_API_KEY' | 'MINIMAX_API_KEY' | 'GLM_API_KEY' | 'KIMI_API_KEY' | 'TENCENT_API_KEY'
const PROVIDER_ENV_KEYS: readonly ProviderEnvKey[] = ['DEEPSEEK_API_KEY', 'MINIMAX_API_KEY', 'GLM_API_KEY', 'KIMI_API_KEY', 'TENCENT_API_KEY']

/** 隔离测试所需的五家厂商 Key 环境变量（假上游不会真的发请求），结束后恢复。 */
async function withProviderEnv<T>(keys: Partial<Record<ProviderEnvKey, string>>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(PROVIDER_ENV_KEYS.map(key => [key, process.env[key]])) as Record<string, string | undefined>
  for (const key of PROVIDER_ENV_KEYS) delete process.env[key]
  for (const [key, value] of Object.entries(keys)) {
    if (value !== undefined) process.env[key] = value
  }
  try {
    return await fn()
  } finally {
    for (const key of PROVIDER_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

async function createSession(client: TestClient, workspace: string): Promise<string> {
  const result = await client.request('session.create', { workspace })
  assert.equal(result.ok, true, `session.create failed: ${JSON.stringify(result.error)}`)
  return result.data.session.id
}

function eventsOf(client: TestClient, sessionId: string): NormalizedEvent[] {
  return eventSeq(client.messages, sessionId).map(entry => entry.event)
}

function readPermissionAudit(dataDir: string): Array<Record<string, unknown>> {
  const file = join(dataDir, 'audit', 'permissions.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
}

function eventOfType<E extends NormalizedEvent['type']>(
  events: NormalizedEvent[],
  type: E,
): Extract<NormalizedEvent, { type: E }> {
  const found = events.find(event => event.type === type)
  assert.ok(found, `expected event of type ${type}, got ${events.map(e => e.type).join(',')}`)
  return found as Extract<NormalizedEvent, { type: E }>
}

test('security: origin, host, first-frame auth, bad JSON, oversized frame', async () => {
  const env = await startGateway({ maxWsPayloadBytes: 2048 })
  try {
    const badOrigin = await connectAttempt(`${env.gateway.url}/ws`, 'http://evil.example')
    assert.equal(badOrigin.opened, false)
    assert.equal(badOrigin.statusCode, 403)

    const noOrigin = await connectAttempt(`${env.gateway.url}/ws`)
    assert.equal(noOrigin.opened, false)

    const status = await new Promise<number>((resolvePromise, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: env.gateway.port,
          path: '/health',
          method: 'GET',
          headers: { host: 'evil.example' },
        },
        res => {
          res.resume()
          resolvePromise(res.statusCode ?? 0)
        },
      )
      req.on('error', reject)
      req.end()
    })
    assert.equal(status, 403)

    const rawWs = new WebSocket(`${env.gateway.url}/ws`, { origin: env.gateway.url })
    await new Promise<void>((resolvePromise, reject) => {
      rawWs.once('open', () => resolvePromise())
      rawWs.once('error', reject)
    })
    const firstResponse = new Promise<string>(resolvePromise => {
      rawWs.once('message', data => resolvePromise(data.toString()))
    })
    rawWs.send(JSON.stringify({ type: 'session.list' }))
    const unauthorized = JSON.parse(await firstResponse) as { type: string; code?: string }
    assert.equal(unauthorized.type, 'error')
    assert.equal(unauthorized.code, 'auth_required')
    rawWs.terminate()

    const wrongToken = await TestClient.connect(`${env.gateway.url}/ws`)
    const authError = await wrongToken.authenticate('not-the-token')
    assert.equal(authError.type, 'error')
    assert.equal((authError as { code?: string }).code, 'auth_failed')
    wrongToken.close()

    const client = await TestClient.authed(env)
    client.sendRaw('{not json')
    const badJson = await client.waitFor(msg => msg.type === 'error' && msg.code === 'bad_json', 2000)
    assert.equal(badJson.type, 'error')

    client.sendRaw(JSON.stringify({ type: 'ping', pad: 'x'.repeat(5000) }))
    for (let i = 0; i < 40 && !client.closed; i++) await sleep(25)
    assert.equal(client.closed, true, 'oversized frame must close the socket')
  } finally {
    await env.cleanup()
  }
})

test('/health reports ok, session count and dataAcl status', async () => {
  const env = await startGateway()
  try {
    const response = await fetch(`${env.gateway.url}/health`)
    assert.equal(response.status, 200)
    const body = (await response.json()) as {
      ok?: boolean
      sessions?: number
      dataAcl?: string
      installIntegrity?: string
    }
    assert.equal(body.ok, true)
    assert.equal(body.sessions, 0)
    assert.equal(body.dataAcl, 'restricted')
    assert.ok(
      ['ok', 'modified', 'unverified', 'invalid'].includes(body.installIntegrity ?? ''),
      `unexpected installIntegrity: ${String(body.installIntegrity)}`,
    )
  } finally {
    await env.cleanup()
  }
})

test('session create, prompt, transcript replay, config switch, close', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const createdEvents = eventsOf(client, sessionId)
    const configEvent = eventOfType(createdEvents, 'config')
    assert.ok(configEvent.configOptions.some(option => option.id === 'model'))
    assert.ok(configEvent.configOptions.some(option => option.id === 'reasoning_effort'))

    const prompt = await client.request('session.prompt', { sessionId, text: 'hello' })
    assert.equal(prompt.ok, true)
    assert.deepEqual(prompt.data, { stopReason: 'end_turn' })

    const events = eventsOf(client, sessionId)
    const user = eventOfType(events, 'user')
    assert.equal(user.text, 'hello')
    const thought = eventOfType(events, 'thought')
    assert.deepEqual(thought, { type: 'thought', messageId: 'msg_thought', delta: true, text: 'thinking' })
    const text = eventOfType(events, 'text')
    assert.deepEqual(text, { type: 'text', messageId: 'msg_default', delta: true, text: 'reply:hello' })
    const usage = eventOfType(events, 'usage')
    assert.deepEqual(usage, { type: 'usage', used: 10, size: 1000 })
    const turnEnd = eventOfType(events, 'turn_end')
    assert.equal(turnEnd.stopReason, 'end_turn')

    const seqs = eventSeq(client.messages, sessionId).map(entry => entry.seq)
    assert.deepEqual(seqs, seqs.map((_, index) => index + 1), 'seq must be contiguous from 1')

    const loaded = await client.request('session.load', { sessionId })
    assert.equal(loaded.ok, true)
    assert.equal(loaded.data.session.title, 'hello')
    assert.equal(loaded.data.session.workspace, env.workspace)
    assert.equal(loaded.data.events.length, seqs.length)
    assert.deepEqual(loaded.data.pendingApprovals, [])

    const listed = await client.request('session.list')
    assert.ok(listed.data.sessions.some((s: { id: string }) => s.id === sessionId))

    const setConfig = await client.request('session.setConfig', {
      sessionId,
      configId: 'reasoning_effort',
      value: 'low',
    })
    assert.equal(setConfig.ok, true)
    const reasoning = setConfig.data.configOptions.find((o: { id: string }) => o.id === 'reasoning_effort')
    assert.equal(reasoning.currentValue, 'low')
    assert.ok(eventsOf(client, sessionId).some(e => e.type === 'config' && (e as { configOptions: Array<{ id: string; currentValue: unknown }> }).configOptions.some(o => o.id === 'reasoning_effort' && o.currentValue === 'low')))

    const closed = await client.request('session.close', { sessionId })
    assert.equal(closed.ok, true)
    const afterClose = await client.request('session.prompt', { sessionId, text: 'hi' })
    assert.equal(afterClose.ok, false)
    assert.equal(afterClose.error?.code, 'session_closed')
    const reloaded = await client.request('session.load', { sessionId })
    assert.equal(reloaded.data.status, 'closed')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('session prompt forwards validated images upstream and localizes an unsupported-model refusal', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  try {
    const sessionId = await createSession(client, env.workspace)

    const forwarded = await client.request('session.prompt', {
      sessionId,
      text: 'look',
      images: [{ mediaType: 'image/png', data: png }],
    })
    assert.equal(forwarded.ok, true)
    // The transcript records the count, never the base64 payload.
    const user = eventOfType(eventsOf(client, sessionId), 'user')
    assert.equal(user.imageCount, 1)

    const state = JSON.parse(readFileSync(join(env.dir, 'fake-state.json'), 'utf8')) as {
      sessions: Record<string, { messages: Array<{ text: string; images?: Array<{ mimeType: string; dataLength: number }> }> }>
    }
    const upstream = Object.values(state.sessions).at(-1)
    assert.deepEqual(upstream?.messages.at(-1)?.images, [{ mimeType: 'image/png', dataLength: png.length }])

    const imageOnly = await client.request('session.prompt', {
      sessionId,
      text: '',
      images: [{ mediaType: 'image/png', data: png }],
    })
    assert.equal(imageOnly.ok, true)

    for (const images of [
      [{ mediaType: 'image/svg+xml', data: png }],
      [{ mediaType: 'image/png', data: 'not base64!' }],
      [{ mediaType: 'image/png', data: `data:image/png;base64,${png}` }],
      'nope',
    ]) {
      const rejected = await client.request('session.prompt', { sessionId, text: 'x', images })
      assert.equal(rejected.ok, false, `expected rejection for ${JSON.stringify(images).slice(0, 40)}`)
      assert.equal(rejected.error?.code, 'bad_prompt')
    }

    const refused = await client.request('session.prompt', {
      sessionId,
      text: 'NO_IMAGE_MODEL',
      images: [{ mediaType: 'image/png', data: png }],
    })
    assert.equal(refused.ok, false)
    const errors = eventsOf(client, sessionId).filter(event => event.type === 'error')
    const last = errors.at(-1) as Extract<NormalizedEvent, { type: 'error' }>
    assert.match(last.message, /当前模型 fake-model 不支持图片输入/)
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('approval: correlate tool_call by toolCallId, allow, reject, orphan', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)

    // allow path
    let base = client.lastSeq(sessionId)
    let pending = client.request('session.prompt', { sessionId, text: 'APPROVAL please' })
    const allowRequest = await client.waitForEvent(sessionId, base, e => e.type === 'approval_request')
    assert.ok(allowRequest.event.type === 'approval_request')
    assert.equal(allowRequest.event.toolName, 'write')
    assert.equal((allowRequest.event.toolInput as { file_path?: string }).file_path, 'C:/outside/fake.txt')
    assert.equal(allowRequest.event.justification, 'fake justification for test')
    assert.equal(allowRequest.event.options.length, 2)
    const allEvents = eventSeq(client.messages, sessionId)
    const toolCallEntry = allEvents.find(entry => entry.event.type === 'tool_call')
    assert.ok(toolCallEntry && toolCallEntry.seq < allowRequest.seq)
    const allow = await client.request('approval.respond', {
      requestId: allowRequest.event.requestId,
      decision: 'allow',
    })
    assert.equal(allow.ok, true)
    const allowResult = await pending
    assert.equal(allowResult.ok, true)
    assert.equal(allowResult.data.stopReason, 'end_turn')
    let events = eventsOf(client, sessionId)
    assert.equal(eventOfType(events, 'tool_call_update').status, 'completed')
    assert.equal(eventOfType(events, 'text').text, 'approved')
    const resolved = eventOfType(events, 'approval_resolved')
    assert.equal(resolved.decision, 'allow')

    // reject path (also orphan permission request without prior tool_call)
    base = client.lastSeq(sessionId)
    pending = client.request('session.prompt', { sessionId, text: 'APPROVAL_ORPHAN please' })
    const orphan = await client.waitForEvent(sessionId, base, e => e.type === 'approval_request')
    assert.ok(orphan.event.type === 'approval_request')
    assert.equal(orphan.event.toolName, null)
    assert.equal(orphan.event.toolInput, null)
    assert.equal(orphan.event.justification, null)
    const reject = await client.request('approval.respond', {
      requestId: orphan.event.requestId,
      decision: 'reject',
    })
    assert.equal(reject.ok, true)
    const rejectResult = await pending
    assert.equal(rejectResult.ok, true)
    events = eventsOf(client, sessionId)
    const updates = events.filter(e => e.type === 'tool_call_update')
    assert.equal(updates[updates.length - 1].status, 'failed')
    const texts = events.filter(e => e.type === 'text')
    assert.equal(texts[texts.length - 1].text, 'rejected')
    const resolutions = events.filter(e => e.type === 'approval_resolved')
    assert.equal(resolutions[resolutions.length - 1].decision, 'reject')

    const auditEntries = readPermissionAudit(env.dataDir)
    const auditRequests = auditEntries.filter(entry => entry.kind === 'approval_request')
    assert.equal(auditRequests.length, 2)
    assert.equal(auditRequests[0].toolName, 'write')
    assert.equal(auditRequests[0].sessionId, sessionId)
    assert.equal(auditRequests[1].toolName, undefined, 'orphan request without a tool name records no toolName')
    const auditResolutions = auditEntries.filter(entry => entry.kind === 'approval_resolved')
    assert.deepEqual(auditResolutions.map(entry => entry.decision), ['allow', 'reject'])
    assert.ok(!JSON.stringify(auditEntries).includes('fake justification'), 'audit log must not copy tool input or justification')

    const unknown = await client.request('approval.respond', { requestId: 'nope', decision: 'allow' })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.error?.code, 'unknown_approval')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('ui.openExternal only opens github.com plus the exact configured release page', async () => {
  const opened: string[] = []
  const env = await startGateway(
    { updates: { enabled: true, url: '', releasePage: 'https://releases.example.com/zhixu-ling/v1' } },
    { openExternal: async url => { opened.push(url) } },
  )
  const client = await TestClient.authed(env)
  try {
    const githubOpen = await client.request('ui.openExternal', {
      url: 'https://github.com/zhiqiluo15/zhixu-ling/releases',
    })
    assert.equal(githubOpen.ok, true)
    assert.equal(opened.length, 1)
    const releaseOpen = await client.request('ui.openExternal', {
      url: 'https://releases.example.com/zhixu-ling/v1',
    })
    assert.equal(releaseOpen.ok, true, 'the locally configured release page is an exact exception')
    assert.equal(opened.length, 2)
    const otherPath = await client.request('ui.openExternal', {
      url: 'https://releases.example.com/other',
    })
    assert.equal(otherPath.ok, false, 'the exception must match the full URL, not just the host')
    const badOpen = await client.request('ui.openExternal', { url: 'https://evil.example/' })
    assert.equal(badOpen.ok, false)
    assert.equal(badOpen.error?.code, 'open_external_failed')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('approval timeout defaults to reject', async () => {
  const env = await startGateway({ approvalTimeoutMs: 150 })
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const pending = client.request('session.prompt', { sessionId, text: 'APPROVAL please' })
    const result = await pending
    assert.equal(result.ok, true)
    const events = eventsOf(client, sessionId)
    const resolved = eventOfType(events, 'approval_resolved')
    assert.equal(resolved.decision, 'timeout')
    assert.equal(eventOfType(events, 'tool_call_update').status, 'failed')
    assert.equal(eventOfType(events, 'text').text, 'rejected')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('client disconnect withdraws a pending approval', async () => {
  const env = await startGateway({ approvalTimeoutMs: 5000 })
  const client1 = await TestClient.authed(env)
  let client2: TestClient | null = null
  try {
    const sessionId = await createSession(client1, env.workspace)
    const base = client1.lastSeq(sessionId)
    void client1.request('session.prompt', { sessionId, text: 'APPROVAL please' }).catch(() => {})
    const request = await client1.waitForEvent(sessionId, base, e => e.type === 'approval_request')
    assert.equal(request.event.type, 'approval_request')
    client1.close()
    await sleep(200)
    client2 = await TestClient.authed(env)
    const loaded = await client2.request('session.load', { sessionId })
    assert.equal(loaded.ok, true)
    assert.deepEqual(loaded.data.pendingApprovals, [])
    const resolved = loaded.data.events
      .map((entry: { event: NormalizedEvent }) => entry.event)
      .find((event: NormalizedEvent) => event.type === 'approval_resolved')
    assert.ok(resolved)
    assert.equal(resolved.decision, 'cancelled')
  } finally {
    client1.close()
    client2?.close()
    await env.cleanup()
  }
})

test('cancel mid-turn returns cancelled, second concurrent prompt is rejected', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const base = client.lastSeq(sessionId)
    const first = client.request('session.prompt', { sessionId, text: 'SLOW essay' })
    await client.waitForEvent(sessionId, base, e => e.type === 'turn_start')
    const second = await client.request('session.prompt', { sessionId, text: 'second' })
    assert.equal(second.ok, false)
    assert.equal(second.error?.code, 'prompt_in_flight')
    const cancel = await client.request('session.cancel', { sessionId })
    assert.equal(cancel.ok, true)
    const firstResult = await first
    assert.equal(firstResult.ok, true)
    assert.equal(firstResult.data.stopReason, 'cancelled')
    const events = eventsOf(client, sessionId)
    const ends = events.filter(e => e.type === 'turn_end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0].stopReason, 'cancelled')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('unknown update is preserved in raw log and degraded to a note event', async () => {
  const env = await startGateway({ rawLog: 'full' })
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const result = await client.request('session.prompt', { sessionId, text: 'UNKNOWN please' })
    assert.equal(result.ok, true)
    const events = eventsOf(client, sessionId)
    const unknown = eventOfType(events, 'unknown_update')
    assert.equal(unknown.sessionUpdate, 'future_thing')
    assert.equal(eventOfType(events, 'text').text, 'after-unknown')
    assert.equal(eventOfType(events, 'turn_end').stopReason, 'end_turn')

    const raw = readFileSync(join(env.dataDir, 'sessions', sessionId, 'raw.jsonl'), 'utf8')
    assert.ok(raw.includes('future_thing'), 'raw wire log must keep unknown updates')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('child crash surfaces error, next prompt resumes persisted upstream session', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const first = await client.request('session.prompt', { sessionId, text: 'hello' })
    assert.equal(first.ok, true)
    const crash = await client.request('session.prompt', { sessionId, text: 'please CRASH now' })
    assert.equal(crash.ok, false)
    assert.equal(crash.error?.code, 'upstream_exit')
    let events = eventsOf(client, sessionId)
    const errors = events.filter(e => e.type === 'error')
    assert.ok(errors.some(e => e.code === 'upstream_exit'))
    const ends = events.filter(e => e.type === 'turn_end')
    assert.equal(ends[ends.length - 1].stopReason, 'error')
    const statuses = events.filter((e): e is Extract<NormalizedEvent, { type: 'status' }> => e.type === 'status')
    assert.equal(statuses[statuses.length - 1].status, 'error')

    const base = client.lastSeq(sessionId)
    const resumed = await client.request('session.prompt', { sessionId, text: 'ECHO after crash' })
    assert.equal(resumed.ok, true)
    const after = eventsOf(client, sessionId)
    const resumeNotes = after.filter(e => e.type === 'note')
    assert.ok(
      !resumeNotes.some(e => e.kind === 'resume_failed' || e.kind === 'cold_start'),
      `unexpected notes: ${JSON.stringify(resumeNotes)}`,
    )
    const texts = after.filter(e => e.type === 'text')
    assert.equal(texts[texts.length - 1].text, 'ECHO:ECHO after crash')
    assert.ok(client.lastSeq(sessionId) > base)
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('resume failure cold-starts upstream and injects deterministic summary', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const first = await client.request('session.prompt', { sessionId, text: 'hello' })
    assert.equal(first.ok, true)
    const crash = await client.request('session.prompt', { sessionId, text: 'please CRASH now' })
    assert.equal(crash.ok, false)

    writeFileSync(join(env.dir, 'resume-fail.flag'), '1')
    const before = client.lastSeq(sessionId)
    const cold = await client.request('session.prompt', { sessionId, text: 'ECHO second turn' })
    assert.equal(cold.ok, true)
    const notes = await client.waitForEvent(sessionId, before, e => e.type === 'note' && e.kind === 'cold_start_summary')
    assert.equal(notes.event.type, 'note')

    const events = eventsOf(client, sessionId)
    assert.ok(events.some(e => e.type === 'note' && e.kind === 'resume_failed'))
    assert.ok(events.some(e => e.type === 'note' && e.kind === 'cold_start'))
    assert.ok(events.some(e => e.type === 'note' && e.kind === 'cold_start_summary'))

    const texts = events.filter(e => e.type === 'text')
    const injected = texts[texts.length - 1].text
    assert.ok(injected.startsWith('ECHO:[会话恢复摘要'), `unexpected reply: ${injected.slice(0, 80)}`)
    assert.ok(injected.includes('用户：hello'))
    assert.ok(injected.includes('助手：reply:hello'))
    assert.ok(injected.includes('[摘要结束]'))
    assert.ok(injected.endsWith('ECHO second turn'))

    // The summary is injected only once; the next turn goes to the fresh upstream session as-is.
    const next = await client.request('session.prompt', { sessionId, text: 'ECHO third' })
    assert.equal(next.ok, true)
    const finalTexts = eventsOf(client, sessionId).filter(e => e.type === 'text')
    assert.equal(finalTexts[finalTexts.length - 1].text, 'ECHO:ECHO third')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('idle recycle parks the session and resumes it on next prompt', async () => {
  const env = await startGateway({ idleTimeoutMs: 150 })
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const base = client.lastSeq(sessionId)
    await client.waitForEvent(sessionId, base, e => e.type === 'status' && e.status === 'parked', 4000)
    const result = await client.request('session.prompt', { sessionId, text: 'ECHO after idle' })
    assert.equal(result.ok, true)
    const events = eventsOf(client, sessionId)
    assert.ok(!events.some(e => e.type === 'note' && (e.kind === 'cold_start' || e.kind === 'resume_failed')))
    const texts = events.filter(e => e.type === 'text')
    assert.equal(texts[texts.length - 1].text, 'ECHO:ECHO after idle')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('fs.pickDirectory returns a chosen directory, null on cancel, and rejects invalid results', async () => {
  const calls: Array<string | undefined> = []
  let next: string | null | Error = null
  const env = await startGateway({}, {
    pickDirectory: async initialPath => {
      calls.push(initialPath)
      if (next instanceof Error) throw next
      return next
    },
  })
  const client = await TestClient.authed(env)
  try {
    next = env.workspace
    const picked = await client.request('fs.pickDirectory', { initialPath: env.workspace })
    assert.equal(picked.ok, true)
    assert.deepEqual(picked.data, { path: env.workspace })
    assert.equal(calls[0], env.workspace)

    next = null
    const cancelled = await client.request('fs.pickDirectory')
    assert.equal(cancelled.ok, true)
    assert.deepEqual(cancelled.data, { path: null })
    assert.equal(calls[1], undefined)

    next = 'relative/path'
    const relative = await client.request('fs.pickDirectory')
    assert.equal(relative.ok, false)
    assert.equal(relative.error?.code, 'bad_directory')

    next = join(env.dir, 'missing-dir')
    const missing = await client.request('fs.pickDirectory')
    assert.equal(missing.ok, false)
    assert.equal(missing.error?.code, 'bad_directory')

    next = Object.assign(new Error('picker busy'), { code: 'dialog_busy' })
    const busy = await client.request('fs.pickDirectory')
    assert.equal(busy.ok, false)
    assert.equal(busy.error?.code, 'dialog_busy')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('session.delete removes transcript and rejects while a turn is running', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    await client.request('session.prompt', { sessionId, text: 'hello' })
    const sessionDir = join(env.dataDir, 'sessions', sessionId)
    assert.equal(existsSync(join(sessionDir, 'events.jsonl')), true)

    const deleted = await client.request('session.delete', { sessionId })
    assert.equal(deleted.ok, true)
    assert.equal(existsSync(sessionDir), false)
    const loaded = await client.request('session.load', { sessionId })
    assert.equal(loaded.ok, false)
    assert.equal(loaded.error?.code, 'session_not_found')
    const listed = await client.request('session.list')
    assert.ok(!listed.data.sessions.some((item: { id: string }) => item.id === sessionId))

    const second = await createSession(client, env.workspace)
    const base = client.lastSeq(second)
    const slow = client.request('session.prompt', { sessionId: second, text: 'SLOW task' })
    await client.waitForEvent(second, base, e => e.type === 'turn_start')
    const busy = await client.request('session.delete', { sessionId: second })
    assert.equal(busy.ok, false)
    assert.equal(busy.error?.code, 'session_busy')
    await client.request('session.cancel', { sessionId: second })
    await slow
    const afterCancel = await client.request('session.delete', { sessionId: second })
    assert.equal(afterCancel.ok, true)
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('session titles upgrade from greeting placeholders and manual renames stay sticky', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)

    await client.request('session.prompt', { sessionId, text: '你好' })
    let loaded = await client.request('session.load', { sessionId })
    assert.equal(loaded.data.session.title, '你好')
    assert.equal(loaded.data.session.titleSource, 'auto')

    const task = '我想在 Trae 添加 MiniMax M4 的 API，怎么搞？'
    await client.request('session.prompt', { sessionId, text: task })
    loaded = await client.request('session.load', { sessionId })
    assert.equal(loaded.data.session.title, compactTitle(task))
    assert.equal(loaded.data.session.titleSource, 'auto')

    const renamed = await client.request('session.rename', { sessionId, title: '我的 API 调研笔记' })
    assert.equal(renamed.ok, true)
    assert.equal(renamed.data.session.title, '我的 API 调研笔记')
    assert.equal(renamed.data.session.titleSource, 'user')

    // A later substantive turn must not overwrite a user-owned title.
    await client.request('session.prompt', { sessionId, text: '继续讨论会话搜索功能的实现方案' })
    loaded = await client.request('session.load', { sessionId })
    assert.equal(loaded.data.session.title, '我的 API 调研笔记')
    assert.equal(loaded.data.session.titleSource, 'user')

    // Persisted meta carries the user source for future hydrations.
    const meta = JSON.parse(readFileSync(join(env.dataDir, 'sessions', sessionId, 'meta.json'), 'utf8')) as {
      title: string
      titleSource: string
    }
    assert.equal(meta.title, '我的 API 调研笔记')
    assert.equal(meta.titleSource, 'user')

    const blank = await client.request('session.rename', { sessionId, title: '   ' })
    assert.equal(blank.ok, false)
    assert.equal(blank.error?.code, 'bad_title')

    const missing = await client.request('session.rename', {
      sessionId: '00000000-0000-4000-8000-000000000000',
      title: 'x',
    })
    assert.equal(missing.ok, false)
    assert.equal(missing.error?.code, 'session_not_found')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('session.search finds persisted turns and session.export returns Markdown in two tiers', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const marker = `蓝莓搜索标记${Math.random().toString(36).slice(2, 8)}`
    await client.request('session.prompt', { sessionId, text: marker })

    const found = await client.request('session.search', { query: marker })
    assert.equal(found.ok, true)
    assert.equal(found.data.total >= 1, true)
    const group = found.data.groups.find((g: { sessionId: string }) => g.sessionId === sessionId)
    assert.ok(group, 'new session group present')
    assert.ok(group.matches.some((m: { snippet: string }) => m.snippet.includes(marker)))

    const bad = await client.request('session.search', { query: '   ' })
    assert.equal(bad.ok, false)
    assert.equal(bad.error?.code, 'bad_query')

    const chat = await client.request('session.export', { sessionId })
    assert.equal(chat.ok, true)
    assert.ok(chat.data.fileName.endsWith('.md'))
    assert.ok(chat.data.markdown.includes(marker))
    assert.ok(!chat.data.markdown.includes('## 工具过程'))

    const full = await client.request('session.export', { sessionId, includeTools: true })
    assert.equal(full.ok, true)
    assert.ok(full.data.markdown.includes('## 工具过程'))

    const missing = await client.request('session.export', {
      sessionId: '00000000-0000-4000-8000-000000000000',
    })
    assert.equal(missing.ok, false)
    assert.equal(missing.error?.code, 'session_not_found')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('HTTP /api/export enforces the token and returns a markdown attachment', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const marker = `HTTP导出标记${Math.random().toString(36).slice(2, 8)}`
    await client.request('session.prompt', { sessionId, text: marker })
    const base = env.gateway.url

    const denied = await fetch(`${base}/api/export?session=${sessionId}&token=wrong-token`)
    assert.equal(denied.status, 403)

    const ok = await fetch(`${base}/api/export?session=${sessionId}&tools=1&token=${encodeURIComponent(env.token)}`)
    assert.equal(ok.status, 200)
    assert.match(ok.headers.get('content-type') ?? '', /text\/markdown/)
    const disposition = ok.headers.get('content-disposition') ?? ''
    assert.match(disposition, /attachment/)
    assert.match(disposition, /filename\*=UTF-8''/)
    const body = await ok.text()
    assert.ok(body.includes(marker))
    assert.ok(body.includes('## 工具过程'))

    const notFound = await fetch(
      `${base}/api/export?session=00000000-0000-4000-8000-000000000000&token=${encodeURIComponent(env.token)}`,
    )
    assert.equal(notFound.status, 404)
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('session.exportSave writes a unique markdown file to disk without requiring browser download', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  process.env.ZHIXU_LING_NO_SHELL = '1'
  try {
    const sessionId = await createSession(client, env.workspace)
    const marker = `落盘导出标记${Math.random().toString(36).slice(2, 8)}`
    await client.request('session.prompt', { sessionId, text: marker })

    const saved = await client.request('session.exportSave', { sessionId, includeTools: true, reveal: true })
    assert.equal(saved.ok, true)
    assert.equal(saved.data.revealed, false, 'shell reveal suppressed under test env')
    assert.match(saved.data.path, /\.md$/)
    assert.ok(existsSync(saved.data.path), 'export file written by gateway')
    const body = readFileSync(saved.data.path, 'utf8')
    assert.ok(body.includes(marker))
    assert.ok(body.includes('## 工具过程'))

    const second = await client.request('session.exportSave', { sessionId })
    assert.equal(second.ok, true)
    assert.notEqual(second.data.path, saved.data.path, 'repeat exports get a unique file name')
    assert.ok(existsSync(second.data.path))
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('exportDir settings get/set/reset persist and redirect disk exports', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  process.env.ZHIXU_LING_NO_SHELL = '1'
  try {
    const initial = await client.request('exportDir.get', {})
    assert.equal(initial.ok, true)
    assert.match(initial.data.path, /[/\\]exports$/)
    assert.equal(initial.data.configured, null)

    const relative = await client.request('exportDir.set', { path: 'relative\\exports' })
    assert.equal(relative.ok, false)
    assert.equal(relative.error?.code, 'bad_directory')

    const custom = join(env.dir, 'my-exports')
    const set = await client.request('exportDir.set', { path: custom })
    assert.equal(set.ok, true)
    assert.equal(set.data.path, custom)
    assert.equal(set.data.configured, custom)
    assert.ok(existsSync(custom), 'chosen directory created')
    const onDisk = JSON.parse(readFileSync(join(env.dir, 'absent-config.json'), 'utf8')) as { exportDir: string }
    assert.equal(onDisk.exportDir, custom)

    const sessionId = await createSession(client, env.workspace)
    const saved = await client.request('session.exportSave', { sessionId })
    assert.equal(saved.ok, true)
    assert.ok(saved.data.path.startsWith(custom), 'export lands in the configured folder')
    assert.ok(existsSync(saved.data.path))

    const opened = await client.request('exportDir.open', {})
    assert.equal(opened.ok, true)
    assert.equal(opened.data.path, custom)
    assert.equal(opened.data.opened, false, 'shell spawn suppressed under NO_SHELL')

    const reset = await client.request('exportDir.set', { path: '' })
    assert.equal(reset.ok, true)
    assert.equal(reset.data.configured, null)
    assert.match(reset.data.path, /[/\\]exports$/)
    const afterReset = JSON.parse(readFileSync(join(env.dir, 'absent-config.json'), 'utf8')) as { exportDir?: string }
    assert.equal(afterReset.exportDir, undefined)
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('session keeps only the newest events in memory and flags the transcript as trimmed', async () => {
  const env = await startGateway({ maxEventsInMemory: 3 })
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    await client.request('session.prompt', { sessionId, text: 'hello' })
    const loaded = await client.request('session.load', { sessionId })
    assert.equal(loaded.data.trimmed, true)
    assert.equal(loaded.data.hasMore, true)
    assert.equal(loaded.data.events.length, 3)
    const seqs = loaded.data.events.map((entry: { seq: number }) => entry.seq)
    assert.deepEqual(seqs, seqs.slice().sort((a: number, b: number) => a - b))
    const onDisk = readFileSync(join(env.dataDir, 'sessions', sessionId, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
    assert.ok(onDisk.length > 3, 'the full transcript must stay on disk')
    // Older pages come from events.jsonl and stop once everything before beforeSeq has been returned.
    const older = await client.request('session.load', { sessionId, beforeSeq: seqs[0] })
    assert.equal(older.ok, true, `session.load(beforeSeq) failed: ${JSON.stringify(older.error)}`)
    assert.ok(older.data.events.length > 0)
    assert.ok(older.data.events.every((entry: { seq: number }) => entry.seq < seqs[0]))
    assert.equal(older.data.hasMore, false)
    const olderSeqs = older.data.events.map((entry: { seq: number }) => entry.seq)
    assert.ok(olderSeqs[olderSeqs.length - 1] < seqs[0])
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('a second window answering a settled approval gets an explicit message', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const base = client.lastSeq(sessionId)
    const pending = client.request('session.prompt', { sessionId, text: 'APPROVAL please' })
    const request = await client.waitForEvent(sessionId, base, e => e.type === 'approval_request')
    const requestId = (request.event as { requestId: string }).requestId

    const first = await client.request('approval.respond', { requestId, decision: 'allow' })
    assert.equal(first.ok, true)
    const second = await client.request('approval.respond', { requestId, decision: 'reject' })
    assert.equal(second.ok, false)
    assert.equal(second.error?.code, 'approval_already_resolved')
    assert.ok(second.error?.message.includes('另一个窗口'))
    await pending
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('token.rotate rewrites the token on disk and drops every authenticated client', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const before = env.gateway.config.token
    client.send({ type: 'token.rotate', reqId: 'rotate-1' })
    await client.waitFor(msg => msg.type === 'result' && msg.reqId === 'rotate-1', 2000).catch(() => null)
    const after = env.gateway.config.token
    assert.notEqual(after, before)
    const onDisk = readFileSync(join(env.dataDir, 'token'), 'utf8').trim()
    assert.equal(onDisk, after, 'the rotated token must be persisted')

    for (let i = 0; i < 40 && !client.closed; i++) await sleep(25)
    assert.equal(client.closed, true, 'rotating must disconnect live clients')

    const stale = await TestClient.connect(`${env.gateway.url}/ws`)
    const staleAuth = await stale.authenticate(before)
    assert.equal(staleAuth.type, 'error')
    stale.close()

    const fresh = await TestClient.connect(`${env.gateway.url}/ws`)
    const freshAuth = await fresh.authenticate(after)
    assert.equal(freshAuth.type, 'hello')
    fresh.close()
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('approval: a late tool_call leaves metadata empty and the request stays fail-closed', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const base = client.lastSeq(sessionId)
    const pending = client.request('session.prompt', { sessionId, text: 'APPROVAL_LATE please' })
    const request = await client.waitForEvent(sessionId, base, e => e.type === 'approval_request')
    assert.ok(request.event.type === 'approval_request')
    assert.equal(request.event.toolName, null)
    assert.equal(request.event.toolInput, null)
    assert.equal(request.event.justification, null)

    const reject = await client.request('approval.respond', {
      requestId: request.event.requestId,
      decision: 'reject',
    })
    assert.equal(reject.ok, true)
    const result = await pending
    assert.equal(result.ok, true)

    const events = eventsOf(client, sessionId)
    const updates = events.filter(e => e.type === 'tool_call_update')
    assert.equal(updates[updates.length - 1].status, 'failed')
    const texts = events.filter(e => e.type === 'text')
    assert.equal(texts[texts.length - 1].text, 'rejected')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('usage.today returns an empty day summary before any model call', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const result = await client.request('usage.today')
    assert.equal(result.ok, true)
    assert.equal(result.data.calls, 0)
    assert.equal(result.data.cost, 0)
    assert.equal(result.data.currency, 'CNY')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('usage.session totals one conversation, isolates other sessions and rejects bad ids', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const empty = await client.request('usage.session', { sessionId })
    assert.equal(empty.ok, true)
    assert.equal(empty.data.sessionId, sessionId)
    assert.equal(empty.data.calls, 0)
    assert.equal(empty.data.cost, 0)
    assert.equal(empty.data.currency, 'CNY')

    appendFileSync(
      join(env.dataDir, 'sessions', sessionId, 'events.jsonl'),
      JSON.stringify({
        seq: 9001,
        ts: Date.now(),
        event: {
          type: 'telemetry',
          turn: 1,
          step: 1,
          model: 'deepseek-flash',
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      }) + '\n',
    )
    const result = await client.request('usage.session', { sessionId })
    assert.equal(result.ok, true)
    assert.equal(result.data.calls, 1)
    assert.ok(result.data.cost > 0)
    assert.equal(result.data.byModel[0].model, 'deepseek-flash')

    const other = await createSession(client, env.workspace)
    const otherSummary = await client.request('usage.session', { sessionId: other })
    assert.equal(otherSummary.ok, true)
    assert.equal(otherSummary.data.cost, 0)

    const bad = await client.request('usage.session', { sessionId: '../config' })
    assert.equal(bad.ok, false)
    assert.equal(bad.error?.code, 'bad_request')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('workspace.tree and workspace.read expose files inside the session workspace only', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    mkdirSync(join(env.workspace, 'src'), { recursive: true })
    writeFileSync(join(env.workspace, 'src', 'hello.txt'), 'hi zhixu\n')
    writeFileSync(join(env.workspace, 'root.md'), '# root\n')
    const sessionId = await createSession(client, env.workspace)

    const tree = await client.request('workspace.tree', { sessionId, path: '' })
    assert.equal(tree.ok, true)
    assert.deepEqual(tree.data.entries.map((entry: { name: string }) => entry.name), ['src', 'root.md'])
    const sub = await client.request('workspace.tree', { sessionId, path: 'src' })
    assert.equal(sub.ok, true)
    assert.deepEqual(sub.data.entries.map((entry: { name: string }) => entry.name), ['hello.txt'])

    const read = await client.request('workspace.read', { sessionId, path: 'src/hello.txt' })
    assert.equal(read.ok, true)
    assert.equal(read.data.text, 'hi zhixu\n')
    assert.equal(read.data.binary, false)

    // D56：栅格图片内联预览；workspace.reveal 在测试环境抑制真实 explorer。
    process.env.ZHIXU_LING_NO_SHELL = '1'
    writeFileSync(join(env.workspace, 'src', 'shot.png'), Buffer.from(ONE_PIXEL_PNG_BASE64, 'base64'))
    const imageRead = await client.request('workspace.read', { sessionId, path: 'src/shot.png' })
    assert.equal(imageRead.ok, true)
    assert.equal(imageRead.data.binary, true)
    assert.equal(imageRead.data.image.mediaType, 'image/png')
    assert.equal(imageRead.data.image.dataBase64, ONE_PIXEL_PNG_BASE64)

    const reveal = await client.request('workspace.reveal', { sessionId, path: 'src/shot.png' })
    assert.equal(reveal.ok, true)
    assert.equal(reveal.data.path, 'src/shot.png')
    assert.equal(reveal.data.revealed, false, 'explorer launch suppressed under test env')

    const revealOutside = await client.request('workspace.reveal', { sessionId, path: '../../outside.png' })
    assert.equal(revealOutside.ok, false)
    assert.equal(revealOutside.error?.code, 'path_outside_workspace')

    // D58：workspace 外图片路径芯片的受控定位通道（严格扩展/存在校验，测试环境不弹 explorer）。
    const revealImage = await client.request('localFile.revealImage', { path: join(env.workspace, 'src', 'shot.png') })
    assert.equal(revealImage.ok, true)
    assert.equal(revealImage.data.revealed, false)
    assert.equal(revealImage.data.path, join(env.workspace, 'src', 'shot.png'))
    const revealRel = await client.request('localFile.revealImage', { path: 'shot.png' })
    assert.equal(revealRel.ok, false)
    assert.equal(revealRel.error?.code, 'bad_request')
    const revealTxt = await client.request('localFile.revealImage', { path: join(env.workspace, 'src', 'hello.txt') })
    assert.equal(revealTxt.ok, false)
    assert.equal(revealTxt.error?.code, 'bad_request')
    const revealMissing = await client.request('localFile.revealImage', { path: join(env.workspace, 'nope.png') })
    assert.equal(revealMissing.ok, false)
    assert.equal(revealMissing.error?.code, 'not_found')

    // D60：音视频媒体提示、media.sign 签名流式 URL、/local-media 全量与 Range、越权/坏类型拒绝。
    const audioBytes = Buffer.concat([Buffer.from('ID3' + '\u0004\u0000\u0000\u0000\u0000'), Buffer.alloc(2048, 9)])
    writeFileSync(join(env.workspace, 'src', 'tone.mp3'), audioBytes)
    const audioRead = await client.request('workspace.read', { sessionId, path: 'src/tone.mp3' })
    assert.equal(audioRead.ok, true)
    assert.equal(audioRead.data.binary, true)
    assert.deepEqual(audioRead.data.media, { kind: 'audio' })

    const signed = await client.request('media.sign', { sessionId, path: 'src/tone.mp3' })
    assert.equal(signed.ok, true)
    assert.equal(signed.data.kind, 'audio')
    assert.match(signed.data.url, /^\/local-media\?mtoken=[0-9a-f]{48}$/)

    const mediaUrl = `${env.gateway.url}${signed.data.url}`
    const full = await fetch(mediaUrl)
    assert.equal(full.status, 200)
    assert.match(full.headers.get('content-type') ?? '', /audio\/mpeg/)
    assert.equal(full.headers.get('accept-ranges'), 'bytes')
    assert.equal(Number(full.headers.get('content-length')), audioBytes.length)
    assert.ok(Buffer.from(await full.arrayBuffer()).equals(audioBytes))

    const ranged = await fetch(mediaUrl, { headers: { Range: 'bytes=0-3' } })
    assert.equal(ranged.status, 206)
    assert.equal(ranged.headers.get('content-range'), `bytes 0-3/${audioBytes.length}`)
    assert.equal(Number(ranged.headers.get('content-length')), 4)
    assert.ok(Buffer.from(await ranged.arrayBuffer()).equals(audioBytes.subarray(0, 4)))

    const suffix = await fetch(mediaUrl, { headers: { Range: 'bytes=-8' } })
    assert.equal(suffix.status, 206)
    assert.equal(Number(suffix.headers.get('content-length')), 8)

    const badToken = await fetch(`${env.gateway.url}/local-media?mtoken=deadbeef`)
    assert.equal(badToken.status, 403)

    const signText = await client.request('media.sign', { sessionId, path: 'src/hello.txt' })
    assert.equal(signText.ok, false)
    assert.equal(signText.error?.code, 'bad_request')
    const signOutside = await client.request('media.sign', { sessionId, path: '../../outside.mp4' })
    assert.equal(signOutside.ok, false)
    assert.equal(signOutside.error?.code, 'path_outside_workspace')

    const revealMedia = await client.request('localFile.revealMedia', { path: join(env.workspace, 'src', 'tone.mp3') })
    assert.equal(revealMedia.ok, true)
    assert.equal(revealMedia.data.kind, 'audio')
    assert.equal(revealMedia.data.revealed, false)
    const revealMediaBad = await client.request('localFile.revealMedia', { path: join(env.workspace, 'src', 'hello.txt') })
    assert.equal(revealMediaBad.ok, false)
    assert.equal(revealMediaBad.error?.code, 'bad_request')

    const created = await client.request('workspace.create', { sessionId, path: 'src/new.txt', kind: 'file' })
    assert.equal(created.ok, true)
    const editable = await client.request('workspace.read', { sessionId, path: 'src/new.txt', full: true })
    assert.equal(editable.ok, true)
    const saved = await client.request('workspace.write', {
      sessionId,
      path: 'src/new.txt',
      content: 'edited via ws\n',
      expectedMtimeMs: editable.data.mtimeMs,
    })
    assert.equal(saved.ok, true)
    assert.equal(readFileSync(join(env.workspace, 'src', 'new.txt'), 'utf8'), 'edited via ws\n')

    const renamed = await client.request('workspace.rename', {
      sessionId,
      path: 'src/new.txt',
      newPath: 'src/renamed.txt',
    })
    assert.equal(renamed.ok, true)
    assert.equal(existsSync(join(env.workspace, 'src', 'new.txt')), false)
    assert.equal(existsSync(join(env.workspace, 'src', 'renamed.txt')), true)

    const deleted = await client.request('workspace.delete', { sessionId, path: 'src/renamed.txt' })
    assert.equal(deleted.ok, true)
    assert.equal(existsSync(join(env.workspace, 'src', 'renamed.txt')), false)

    const badCreate = await client.request('workspace.create', { sessionId, path: '../escape.txt', kind: 'file' })
    assert.equal(badCreate.ok, false)
    assert.equal(badCreate.error?.code, 'path_outside_workspace')

    const outside = await client.request('workspace.read', { sessionId, path: '../../outside.txt' })
    assert.equal(outside.ok, false)
    assert.equal(outside.error?.code, 'path_outside_workspace')

    const invalidId = await client.request('workspace.tree', { sessionId: '../x', path: '' })
    assert.equal(invalidId.ok, false)
    assert.equal(invalidId.error?.code, 'bad_request')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('a broken user patch falls back to launching upstream without it and notes the failure', async () => {
  const env = await startGateway({ upstreamEnv: { FAKE_ACP_FAIL_USER_PATCH: '1' } })
  const client = await TestClient.authed(env)
  try {
    writeFileSync(join(env.dataDir, 'user.patch.yml'), '- id: system-prompt\n  config: { broken\n')
    const sessionId = await createSession(client, env.workspace)
    const loaded = await client.request('session.load', { sessionId })
    assert.equal(loaded.ok, true)
    const note = loaded.data.events.find(
      (entry: { event: { type: string; kind?: string } }) =>
        entry.event.type === 'note' && entry.event.kind === 'user_patch_failed',
    )
    assert.ok(note, 'fallback must surface a user_patch_failed note')
    assert.ok(String(note.event.text).includes('data/user.patch.yml'))
    const prompt = await client.request('session.prompt', { sessionId, text: 'hello' })
    assert.equal(prompt.ok, true, 'the session remains usable after fallback')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('index is served with a CSP nonce, no unsafe-inline, an escaped token and a navigation guard', async () => {
  const env = await startGateway({ token: 'tok</script><img src=x onerror=1>' })
  const get = (headers: Record<string, string> = {}): Promise<{ status: number; body: string; csp: string }> =>
    new Promise((resolvePromise, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: env.gateway.port, path: '/', method: 'GET', headers }, res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => {
          body += chunk
        })
        res.on('end', () =>
          resolvePromise({
            status: res.statusCode ?? 0,
            body,
            csp: String(res.headers['content-security-policy'] ?? ''),
          }),
        )
      })
      req.on('error', reject)
      req.end()
    })
  try {
    const page = await get()
    assert.equal(page.status, 200)
    assert.ok(!page.csp.includes('unsafe-inline'), `CSP must not allow unsafe-inline: ${page.csp}`)
    const nonce = /script-src 'self' 'nonce-([^']+)'/.exec(page.csp)?.[1]
    assert.ok(nonce, `CSP must carry a script nonce: ${page.csp}`)
    assert.ok(page.body.includes(`<script nonce="${nonce}">`), 'inline scripts must carry the CSP nonce')
    assert.ok(page.body.includes('<style nonce="' + nonce + '">'), 'inline style must carry the CSP nonce')
    assert.ok(!page.body.includes('tok</script>'), 'token must not be able to close the script element')
    assert.ok(page.body.includes('\\u003c/script\\u003e'), 'token must be escaped inside the inline script')
    assert.ok(page.csp.includes("base-uri 'none'") && page.csp.includes("object-src 'none'"))

    const framed = await get({ 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site' })
    assert.equal(framed.status, 403)
    const embedded = await get({ 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors', 'sec-fetch-site': 'same-origin' })
    assert.equal(embedded.status, 403)
  } finally {
    await env.cleanup()
  }
})

test('billing.balances returns injected gateway balance data', async () => {
  const env = await startGateway({}, {
    fetchBalances: async () => ({
      balances: [
        {
          name: 'DEEPSEEK_API_KEY',
          maskedKey: 'sk-****abcd',
          provider: 'deepseek',
          ok: true,
          isAvailable: true,
          currency: 'CNY',
          totalBalance: '1.23',
          grantedBalance: '0.23',
          toppedUpBalance: '1.00',
        },
      ],
      fetchedAt: 123,
    }),
  })
  const client = await TestClient.authed(env)
  try {
    const result = await client.request('billing.balances')
    assert.equal(result.ok, true)
    assert.equal(result.data.balances.length, 1)
    assert.equal(result.data.balances[0].totalBalance, '1.23')
    assert.equal(result.data.balances[0].maskedKey, 'sk-****abcd')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('credentials.status and credentials.save store a masked user credential file', async () => {
  const savedKey = process.env.DEEPSEEK_API_KEY
  const savedBase = process.env.DEEPSEEK_BASE_URL
  delete process.env.DEEPSEEK_API_KEY
  delete process.env.DEEPSEEK_BASE_URL
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const before = await client.request('credentials.status')
    assert.equal(before.ok, true)
    assert.equal(before.data.configured, false)

    const saved = await client.request('credentials.save', { apiKey: 'sk-test-1234567890', baseUrl: '' })
    assert.equal(saved.ok, true)
    assert.equal(saved.data.configured, true)
    assert.equal(saved.data.source, 'credentials')
    assert.ok(!JSON.stringify(saved.data).includes('sk-test-1234567890'))
    assert.ok(saved.data.maskedKey.includes('****'))

    const file = readFileSync(join(env.dataDir, 'credentials.env'), 'utf8')
    assert.ok(file.includes('DEEPSEEK_API_KEY=sk-test-1234567890'))

    const after = await client.request('credentials.status')
    assert.equal(after.data.source, 'credentials')
    assert.equal(after.data.maskedKey, saved.data.maskedKey)

    // 系统环境变量存在时，应用内保存的 Key 仍优先；清除本机 Key 后回退到环境变量。
    process.env.DEEPSEEK_API_KEY = 'sk-env-fallback-123456'
    const overridden = await client.request('credentials.status')
    assert.equal(overridden.data.source, 'credentials')
    assert.equal(overridden.data.maskedKey, saved.data.maskedKey)
    assert.equal(overridden.data.envKeyDetected, true)
    const cleared = await client.request('credentials.clear')
    assert.equal(cleared.ok, true)
    assert.equal(cleared.data.source, 'env')
    assert.ok(cleared.data.maskedKey.includes('****'))
    assert.ok(!JSON.stringify(cleared.data).includes('sk-env-fallback-123456'))
    assert.equal(existsSync(join(env.dataDir, 'credentials.env')), false, 'empty credential file is removed')
  } finally {
    client.close()
    await env.cleanup()
    if (savedKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = savedKey
    if (savedBase === undefined) delete process.env.DEEPSEEK_BASE_URL
    else process.env.DEEPSEEK_BASE_URL = savedBase
  }
})

test('permission.get/set persist the mode into config.json and reject invalid modes', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const before = await client.request('permission.get')
    assert.equal(before.ok, true)
    assert.equal(before.data.mode, 'workspace-write')

    const set = await client.request('permission.set', { mode: 'danger-full-access' })
    assert.equal(set.ok, true)
    assert.equal(set.data.mode, 'danger-full-access')
    const persisted = JSON.parse(readFileSync(join(env.dir, 'absent-config.json'), 'utf8')) as { permissionMode?: string }
    assert.equal(persisted.permissionMode, 'danger-full-access')

    const after = await client.request('permission.get')
    assert.equal(after.data.mode, 'danger-full-access')

    const auditModes = readPermissionAudit(env.dataDir).filter(entry => entry.kind === 'permission_mode')
    assert.equal(auditModes.length, 1)
    assert.equal(auditModes[0].previousMode, 'workspace-write')
    assert.equal(auditModes[0].mode, 'danger-full-access')

    const bad = await client.request('permission.set', { mode: 'root' })
    assert.equal(bad.ok, false)
    assert.equal(bad.error?.code, 'bad_message')
    assert.equal(readPermissionAudit(env.dataDir).filter(entry => entry.kind === 'permission_mode').length, 1)
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('permission audit records upstream permission_state and guard_blocked events', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const result = await client.request('session.prompt', { sessionId, text: 'AUDIT_EVENTS please' })
    assert.equal(result.ok, true)
    const entries = readPermissionAudit(env.dataDir)
    const state = entries.find(entry => entry.kind === 'permission_state')
    assert.ok(state, 'permission_state event should be audited')
    assert.equal(state.sessionId, sessionId)
    assert.equal(state.preset, 'workspace-write')
    assert.equal(state.sandbox, 'workspace-write')
    assert.equal(state.approval, 'ask')
    const blocked = entries.find(entry => entry.kind === 'guard_blocked')
    assert.ok(blocked, 'guard_blocked event should be audited')
    assert.equal(blocked.sessionId, sessionId)
    assert.equal(blocked.turn, 7)
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('an upstream that does not advertise the 智序 extension is refused instead of falling back', async () => {
  // 智灵只接智序：initialize 缺少 _meta.zhixu 时明确失败并说明原因，不读日志、不换路径。
  const env = await startGateway({ upstreamEnv: { FAKE_ACP_NO_ZHIXU_EXT: '1' } })
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const failed = await client.waitForEvent(sessionId, 0, event => event.type === 'error', 8000)
    assert.equal(failed.event.type, 'error')
    assert.equal((failed.event as { code: string }).code, 'upstream_start_failed')
    assert.match((failed.event as { message: string }).message, /没有声明智序扩展协议/)
    assert.match((failed.event as { message: string }).message, /不再回退 DSH/)
    const loaded = await client.request('session.load', { sessionId })
    assert.equal(loaded.ok, true)
    const notes = (loaded.data.events as Array<{ event: NormalizedEvent }>)
      .map(entry => entry.event)
      .filter(event => event.type === 'note')
    assert.equal(notes.length, 0, 'no permission/telemetry fallback notes are emitted any more')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('a refused non-智序 upstream must not be worked around by dropping the user patch', async () => {
  const env = await startGateway({ upstreamEnv: { FAKE_ACP_NO_ZHIXU_EXT: '1' } })
  const client = await TestClient.authed(env)
  try {
    writeFileSync(join(env.dataDir, 'user.patch.yml'), '- id: system-prompt\n  config: { broken\n')
    const sessionId = await createSession(client, env.workspace)
    const failed = await client.waitForEvent(sessionId, 0, event => event.type === 'error', 8000)
    assert.match((failed.event as { message: string }).message, /没有声明智序扩展协议/)
    const loaded = await client.request('session.load', { sessionId })
    const note = (loaded.data.events as Array<{ event: { type: string; kind?: string } }>).find(
      entry => entry.event.type === 'note' && entry.event.kind === 'user_patch_failed',
    )
    assert.equal(note, undefined, 'the failure is about the upstream, not the user patch')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('usage arrives through explicit _zhixu/session_event notifications', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const prompt = await client.request('session.prompt', { sessionId, text: 'ECHO hello' })
    assert.equal(prompt.ok, true)
    const usage = await client.waitForEvent(sessionId, 0, event => event.type === 'telemetry', 5000)
    assert.ok(usage.event.type === 'telemetry')
    assert.equal(usage.event.inputTokens, 100)
    assert.equal(usage.event.outputTokens, 7)
    assert.equal(usage.event.cacheReadTokens, 0)
    assert.equal(usage.event.provider, 'fake')
    assert.equal(usage.event.model, 'fake-model')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('the host prompt slot contract file is written into data/ and refreshed per version', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const prompt = await client.request('session.prompt', { sessionId, text: 'hello' })
    assert.equal(prompt.ok, true)
    const doc = JSON.parse(readFileSync(join(env.dataDir, 'host-prompt.json'), 'utf8')) as {
      schemaVersion: number
      owner: string
      slots: Array<{ key: string; value: string }>
    }
    assert.equal(doc.schemaVersion, 1)
    assert.equal(doc.owner, 'zhixu-ling')
    assert.ok(doc.slots.some(slot => slot.key === 'host.persona.identity'))
  } finally {
    client.close()
    await env.cleanup()
  }
})
test('prompt arriving during idle recycle waits for the old upstream to close', async () => {
  const env = await startGateway({ idleTimeoutMs: 150, upstreamEnv: { FAKE_ACP_CLOSE_DELAY_MS: '400' } })
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const warm = await client.request('session.prompt', { sessionId, text: 'hello' })
    assert.equal(warm.ok, true)
    // Idle timer fires ~150ms after the turn ends; session/close then takes 400ms to answer.
    await sleep(200)
    const base = client.lastSeq(sessionId)
    const race = await client.request('session.prompt', { sessionId, text: 'ECHO after recycle race' })
    assert.equal(race.ok, true)
    const texts = eventsOf(client, sessionId).filter(e => e.type === 'text')
    assert.equal(texts[texts.length - 1].text, 'ECHO:ECHO after recycle race')
    const after = eventSeq(client.messages, sessionId).filter(entry => entry.seq > base).map(entry => entry.event)
    assert.ok(
      !after.some(e => e.type === 'status' && e.status === 'parked'),
      'recycle must not emit parked once the session is running again',
    )
    const statuses = eventsOf(client, sessionId).filter((e): e is Extract<NormalizedEvent, { type: 'status' }> => e.type === 'status')
    assert.equal(statuses[statuses.length - 1].status, 'idle')
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('raw log is off by default and errors mode keeps only diagnostics', async () => {
  const offEnv = await startGateway()
  const offClient = await TestClient.authed(offEnv)
  try {
    const sessionId = await createSession(offClient, offEnv.workspace)
    const result = await offClient.request('session.prompt', { sessionId, text: 'hello' })
    assert.equal(result.ok, true)
    assert.ok(
      !existsSync(join(offEnv.dataDir, 'sessions', sessionId, 'raw.jsonl')),
      'raw.jsonl must not be written when rawLog is off',
    )
  } finally {
    offClient.close()
    await offEnv.cleanup()
  }

  const errorsEnv = await startGateway({ rawLog: 'errors' })
  const errorsClient = await TestClient.authed(errorsEnv)
  try {
    const sessionId = await createSession(errorsClient, errorsEnv.workspace)
    const result = await errorsClient.request('session.prompt', { sessionId, text: 'STDERR ECHO hi' })
    assert.equal(result.ok, true)
    await sleep(100)
    const raw = readFileSync(join(errorsEnv.dataDir, 'sessions', sessionId, 'raw.jsonl'), 'utf8')
    assert.ok(raw.includes('fake-stderr-line'), 'errors mode must keep process diagnostics')
    assert.ok(!raw.includes('agent_message_chunk'), 'errors mode must not keep normal wire traffic')
  } finally {
    errorsClient.close()
    await errorsEnv.cleanup()
  }
})

test('loadConfig rejects unknown rawLog modes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-config-test-'))
  try {
    assert.throws(
      () => loadConfig({ dataDir: join(dir, 'data'), rawLog: 'everything' as never }, join(dir, 'config.json'), []),
      /invalid rawLog/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('model options collapse the legacy DSH default alias in events, meta and session.load', async () => {
  // 显式隔离并提供假 DeepSeek Key：模型分组按已配置厂商过滤，clean CI 无用户级 DEEPSEEK_API_KEY 时分组会被清空。
  await withProviderEnv({ DEEPSEEK_API_KEY: 'sk-test-deepseek' }, async () => {
  const env = await startGateway({ upstreamEnv: { FAKE_ACP_LEGACY_MODEL: '1' } })
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const config = eventOfType(eventsOf(client, sessionId), 'config')
    const model = config.configOptions.find(option => option.id === 'model')
    assert.equal(model?.currentValue, '["deepseek-official","deepseek-flash"]')
    const groups = model?.options as Array<{ options: Array<{ name: string }> }>
    assert.deepEqual(groups[0].options.map(option => option.name), ['DeepSeek-V4.1-Flash', 'DeepSeek-V4-Pro'])

    const meta = JSON.parse(readFileSync(join(env.dataDir, 'sessions', sessionId, 'meta.json'), 'utf8')) as {
      configOptions: ConfigOption[]
    }
    const metaModel = meta.configOptions.find(option => option.id === 'model')
    assert.equal(metaModel?.currentValue, '["deepseek-official","deepseek-flash"]')

    const loaded = await client.request('session.load', { sessionId })
    assert.equal(loaded.ok, true)
    const loadedModel = (loaded.data.configOptions as ConfigOption[]).find(option => option.id === 'model')
    assert.equal(loadedModel?.currentValue, '["deepseek-official","deepseek-flash"]')
    assert.equal((loadedModel?.options as Array<{ options: unknown[] }>)[0].options.length, 2)
  } finally {
    client.close()
    await env.cleanup()
  }
  })
})

test('new sessions remember the last model selected in the right rail', async () => {
  await withProviderEnv({}, async () => {
    const env = await startGateway({ upstreamEnv: { FAKE_ACP_PROVIDERS: '1' } })
    const client = await TestClient.authed(env)
    try {
      for (const [provider, apiKey] of [
        ['deepseek', 'sk-test-deepseek'],
        ['minimax', 'sk-test-minimax'],
        ['glm', 'sk-test-glm'],
        ['kimi', 'sk-test-kimi'],
      ] as const) {
        const saved = await client.request('credentials.save', { provider, apiKey })
        assert.equal(saved.ok, true, `credentials.save ${provider} failed: ${JSON.stringify(saved.error)}`)
      }

      // 首次使用没有上次模型记录：按厂商顺序选第一个已配置厂商的默认模型。
      const firstId = await createSession(client, env.workspace)
      const firstModel = eventOfType(eventsOf(client, firstId), 'config').configOptions.find(option => option.id === 'model')
      assert.equal(firstModel?.currentValue, '["deepseek-official","deepseek-flash"]')

      const switched = await client.request('session.setConfig', {
        sessionId: firstId,
        configId: 'model',
        value: '["minimax-cn","MiniMax-M3.1-Flash"]',
      })
      assert.equal(switched.ok, true, `setConfig failed: ${JSON.stringify(switched.error)}`)
      const switchedModel = (switched.data.configOptions as ConfigOption[]).find(option => option.id === 'model')
      assert.equal(switchedModel?.currentValue, '["minimax-cn","MiniMax-M3.1-Flash"]')
      const lastFile = JSON.parse(readFileSync(join(env.dataDir, 'last-model.json'), 'utf8')) as { value?: string }
      assert.equal(lastFile.value, '["minimax-cn","MiniMax-M3.1-Flash"]')

      const secondId = await createSession(client, env.workspace)
      const secondModel = eventOfType(eventsOf(client, secondId), 'config').configOptions.find(option => option.id === 'model')
      assert.equal(secondModel?.currentValue, '["minimax-cn","MiniMax-M3.1-Flash"]', 'new session inherits the last selected concrete model')

      const switchedAgain = await client.request('session.setConfig', {
        sessionId: secondId,
        configId: 'model',
        value: '["zai-coding-cn","glm-5.4"]',
      })
      assert.equal(switchedAgain.ok, true)
      const thirdId = await createSession(client, env.workspace)
      const thirdModel = eventOfType(eventsOf(client, thirdId), 'config').configOptions.find(option => option.id === 'model')
      assert.equal(thirdModel?.currentValue, '["zai-coding-cn","glm-5.4"]')

      // 上次选的模型所属厂商 Key 被清除后，新会话回退到仍可用的厂商默认模型。
      const cleared = await client.request('credentials.clear', { provider: 'glm' })
      assert.equal(cleared.ok, true, `credentials.clear failed: ${JSON.stringify(cleared.error)}`)
      const fourthId = await createSession(client, env.workspace)
      const fourthModel = eventOfType(eventsOf(client, fourthId), 'config').configOptions.find(option => option.id === 'model')
      assert.equal(fourthModel?.currentValue, '["deepseek-official","deepseek-flash"]')
    } finally {
      client.close()
      await env.cleanup()
    }
  })
})

test('model options only include providers with configured keys and follow key changes', async () => {
  await withProviderEnv({}, async () => {
    const env = await startGateway({ upstreamEnv: { FAKE_ACP_PROVIDERS: '1' } })
    const client = await TestClient.authed(env)
    try {
      const savedMinimax = await client.request('credentials.save', { provider: 'minimax', apiKey: 'sk-test-minimax' })
      assert.equal(savedMinimax.ok, true, `credentials.save failed: ${JSON.stringify(savedMinimax.error)}`)
      const sessionId = await createSession(client, env.workspace)
      const config = eventOfType(eventsOf(client, sessionId), 'config')
      const model = config.configOptions.find(option => option.id === 'model')
      const groups = model?.options as Array<{ group: string }>
      assert.deepEqual(groups.map(group => group.group), ['minimax-cn'])
      assert.equal(model?.currentValue, '["minimax-cn","MiniMax-M3.1-Flash"]')
      // 白名单只保留 MiniMax 代表模型（M3.1-Flash / M4），旧 M3 与 M2.7 系列不下发。
      assert.deepEqual(
        ((model?.options as Array<{ options: Array<{ value: string }> }>)[0].options).map(choice => choice.value),
        ['["minimax-cn","MiniMax-M3.1-Flash"]'],
      )

      // 保存 GLM Key 后，已加载会话的模型组同步出现 GLM。
      const saved = await client.request('credentials.save', { provider: 'glm', apiKey: 'sk-test-glm-key' })
      assert.equal(saved.ok, true, `credentials.save failed: ${JSON.stringify(saved.error)}`)
      const updated = await client.waitForEvent(
        sessionId,
        0,
        event => event.type === 'config' && (event.configOptions.find(option => option.id === 'model')?.options as Array<{ group: string }> | undefined)
          ?.map(group => group.group).length === 2,
        4000,
      )
      const updatedModel = (updated.event as Extract<NormalizedEvent, { type: 'config' }>).configOptions.find(option => option.id === 'model')
      assert.deepEqual((updatedModel?.options as Array<{ group: string }>).map(group => group.group), ['minimax-cn', 'zai-coding-cn'])

      // 没有上次模型记录时，新会话按厂商顺序选 MiniMax 默认模型（M3.1-Flash）。
      const secondId = await createSession(client, env.workspace)
      const secondConfig = eventOfType(eventsOf(client, secondId), 'config')
      const secondModel = secondConfig.configOptions.find(option => option.id === 'model')
      assert.equal(secondModel?.currentValue, '["minimax-cn","MiniMax-M3.1-Flash"]')
      assert.deepEqual((secondModel?.options as Array<{ group: string }>).map(group => group.group), ['minimax-cn', 'zai-coding-cn'])

      // 清除 MiniMax Key 后该组从模型列表消失，当前值回退到仍可用的 GLM。
      const cleared = await client.request('credentials.clear', { provider: 'minimax' })
      assert.equal(cleared.ok, true, `credentials.clear failed: ${JSON.stringify(cleared.error)}`)
      const loaded = await client.request('session.load', { sessionId: secondId })
      assert.equal(loaded.ok, true)
      const loadedModel = (loaded.data.configOptions as ConfigOption[]).find(option => option.id === 'model')
      assert.deepEqual((loadedModel?.options as Array<{ group: string }>).map(group => group.group), ['zai-coding-cn'])
      assert.equal(loadedModel?.currentValue, '["zai-coding-cn","glm-5.4"]')
    } finally {
      client.close()
      await env.cleanup()
    }
  })
})

test('tencent provider key enables the Tencent model group and is the default when only it is configured', async () => {
  await withProviderEnv({}, async () => {
    const env = await startGateway({ upstreamEnv: { FAKE_ACP_PROVIDERS: '1' } })
    const client = await TestClient.authed(env)
    try {
      const saved = await client.request('credentials.save', { provider: 'tencent', apiKey: 'sk-test-tencent' })
      assert.equal(saved.ok, true, `credentials.save tencent failed: ${JSON.stringify(saved.error)}`)
      const sessionId = await createSession(client, env.workspace)
      const config = eventOfType(eventsOf(client, sessionId), 'config')
      const model = config.configOptions.find(option => option.id === 'model')
      const groups = model?.options as Array<{ group: string; name: string; options: Array<{ value: string; name: string }> }>
      assert.deepEqual(groups.map(group => group.group), ['tencent-tokenhub'])
      assert.equal(groups[0].name, '腾讯')
      assert.deepEqual(groups[0].options.map(choice => [choice.value, choice.name]), [
        ['["tencent-tokenhub","hy4-flash"]', 'Hy4 flash'],
        ['["tencent-tokenhub","hy4"]', 'Hy4'],
      ])
      assert.equal(model?.currentValue, '["tencent-tokenhub","hy4-flash"]')
    } finally {
      client.close()
      await env.cleanup()
    }
  })
})

test('older sessions inherit the newest five-provider model catalog on session.load', async () => {
  await withProviderEnv({
    DEEPSEEK_API_KEY: 'sk-test-deepseek',
    MINIMAX_API_KEY: 'sk-test-minimax',
    GLM_API_KEY: 'sk-test-glm',
    KIMI_API_KEY: 'sk-test-kimi',
    TENCENT_API_KEY: 'sk-test-tencent',
  }, async () => {
  const env = await startGateway({ upstreamEnv: { FAKE_ACP_PROVIDERS: '1' } })
  const client = await TestClient.authed(env)
  try {
    const freshId = await createSession(client, env.workspace)
    assert.ok(existsSync(join(env.dataDir, 'model-catalog.json')), 'model catalog persisted from the fresh session')
    const freshMeta = JSON.parse(readFileSync(join(env.dataDir, 'sessions', freshId, 'meta.json'), 'utf8')) as {
      configOptions: ConfigOption[]
    }
    const freshModel = freshMeta.configOptions.find(option => option.id === 'model')
    assert.ok(freshModel && Array.isArray(freshModel.options))

    const oldId = '11111111-1111-4111-8111-111111111111'
    const oldDir = join(env.dataDir, 'sessions', oldId)
    mkdirSync(oldDir, { recursive: true })
    writeFileSync(join(oldDir, 'meta.json'), JSON.stringify({
      id: oldId,
      workspace: env.workspace,
      title: 'old',
      createdAt: 1,
      updatedAt: 1,
      upstreamSessionId: null,
      configOptions: [{ ...freshModel, options: [freshModel.options[0]] }],
      needsSummary: false,
      closed: false,
    }))

    const loaded = await client.request('session.load', { sessionId: oldId })
    assert.equal(loaded.ok, true, `session.load failed: ${JSON.stringify(loaded.error)}`)
    const loadedModel = (loaded.data.configOptions as ConfigOption[]).find(option => option.id === 'model')
    const groups = loadedModel?.options as Array<{ group: string }>
    assert.deepEqual(groups.map(group => group.group), [
      'deepseek-official',
      'minimax-cn',
      'zai-coding-cn',
      'moonshotai-cn',
      'tencent-tokenhub',
    ])
    assert.equal(loadedModel?.currentValue, '["deepseek-official","deepseek-flash"]')
    const stored = JSON.parse(readFileSync(join(oldDir, 'meta.json'), 'utf8')) as { configOptions: ConfigOption[] }
    const storedModel = stored.configOptions.find(option => option.id === 'model')
    assert.equal((storedModel?.options as unknown[]).length, 5)
  } finally {
    client.close()
    await env.cleanup()
  }
  })
})

test('an old session pinned to a delisted Kimi model migrates to the Kimi default on load', async () => {
  await withProviderEnv({
    DEEPSEEK_API_KEY: 'sk-test-deepseek',
    KIMI_API_KEY: 'sk-test-kimi',
  }, async () => {
    const env = await startGateway({ upstreamEnv: { FAKE_ACP_PROVIDERS: '1' } })
    const client = await TestClient.authed(env)
    try {
      const freshId = await createSession(client, env.workspace)
      const freshMeta = JSON.parse(readFileSync(join(env.dataDir, 'sessions', freshId, 'meta.json'), 'utf8')) as {
        configOptions: ConfigOption[]
      }
      const freshModel = freshMeta.configOptions.find(option => option.id === 'model')
      assert.ok(freshModel)

      // 模拟升级前留下的旧会话：目录已是当代 Kimi 组，但 currentValue 仍钉在已下架的 k2.7-code。
      const oldId = '22222222-2222-4222-8222-222222222222'
      const oldDir = join(env.dataDir, 'sessions', oldId)
      mkdirSync(oldDir, { recursive: true })
      writeFileSync(join(oldDir, 'meta.json'), JSON.stringify({
        id: oldId,
        workspace: env.workspace,
        title: 'old-kimi',
        createdAt: 1,
        updatedAt: 1,
        upstreamSessionId: null,
        configOptions: [{
          ...freshModel,
          currentValue: '["moonshotai-cn","kimi-k2.7-code"]',
        }],
        needsSummary: false,
        closed: false,
      }))

      const loaded = await client.request('session.load', { sessionId: oldId })
      assert.equal(loaded.ok, true, `session.load failed: ${JSON.stringify(loaded.error)}`)
      const loadedModel = (loaded.data.configOptions as ConfigOption[]).find(option => option.id === 'model')
      assert.equal(loadedModel?.currentValue, '["moonshotai-cn","kimi-k3.2-flash"]')
      const kimiGroup = (loadedModel?.options as Array<{ group: string; options: Array<{ value: string }> }>)
        .find(group => group.group === 'moonshotai-cn')
      assert.ok(kimiGroup, 'Kimi group should remain')
      assert.deepEqual(kimiGroup.options.map(choice => choice.value), [
        '["moonshotai-cn","kimi-k3.1-pro"]',
        '["moonshotai-cn","kimi-k3.2-flash"]',
      ])

      // 迁移结果落盘，重启/再次加载不会回退到下架模型。
      const stored = JSON.parse(readFileSync(join(oldDir, 'meta.json'), 'utf8')) as { configOptions: ConfigOption[] }
      const storedModel = stored.configOptions.find(option => option.id === 'model')
      assert.equal(storedModel?.currentValue, '["moonshotai-cn","kimi-k3.2-flash"]')
    } finally {
      client.close()
      await env.cleanup()
    }
  })
})

test('concurrent requests during upstream startup wait for resume instead of hitting unknown session', async () => {
  const env = await startGateway({ upstreamEnv: { FAKE_ACP_START_DELAY_MS: '250' } })
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    await client.request('session.prompt', { sessionId, text: 'hello' })
    const crash = await client.request('session.prompt', { sessionId, text: 'please CRASH now' })
    assert.equal(crash.ok, false)
    const [first, second] = await Promise.all([
      client.request('session.setConfig', { sessionId, configId: 'reasoning_effort', value: 'low' }),
      client.request('session.setConfig', { sessionId, configId: 'reasoning_effort', value: 'high' }),
    ])
    assert.equal(first.ok, true, `first setConfig failed: ${JSON.stringify(first.error)}`)
    assert.equal(second.ok, true, `second setConfig failed: ${JSON.stringify(second.error)}`)
    const loaded = await client.request('session.load', { sessionId })
    assert.equal(loaded.ok, true)
    const merged = eventsOf(client, sessionId).filter(e => e.type === 'turn_start')
    assert.ok(merged.length >= 1)
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('input validation: bad workspace, unknown session, rejected shell protocol frames', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  try {
    const relative = await client.request('session.create', { workspace: 'relative/dir' })
    assert.equal(relative.ok, false)
    assert.equal(relative.error?.code, 'bad_workspace')
    const missing = await client.request('session.create', { workspace: join(env.dir, 'missing') })
    assert.equal(missing.ok, false)
    assert.equal(missing.error?.code, 'bad_workspace')

    const unknownPrompt = await client.request('session.prompt', { sessionId: '00000000-0000-0000-0000-000000000000', text: 'x' })
    assert.equal(unknownPrompt.ok, false)
    assert.equal(unknownPrompt.error?.code, 'session_not_found')

    const unknownType = await client.request('not.a.type')
    assert.equal(unknownType.ok, false)
    assert.equal(unknownType.error?.code, 'bad_message')
  } finally {
    client.close()
    await env.cleanup()
  }
})
