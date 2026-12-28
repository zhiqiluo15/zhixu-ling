import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { GATEWAY_RESTART_EXIT_CODE } from '../src/protocol.ts'
import { startGateway, TestClient, type TestEnv } from './helpers.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RESTART_SCRIPT = join(ROOT, 'scripts', 'restart-gateway.mjs')
const execFileAsync = promisify(execFile)

async function createSession(client: TestClient, workspace: string): Promise<string> {
  const result = await client.request('session.create', { workspace })
  assert.equal(result.ok, true, JSON.stringify(result.error))
  return result.data.session.id as string
}

function writeUserRoot(env: TestEnv): string {
  const userRoot = mkdtempSync(join(tmpdir(), 'zhixu-restart-user-'))
  writeFileSync(
    join(userRoot, 'config.json'),
    JSON.stringify({ host: '127.0.0.1', port: env.gateway.port, dataDir: env.dataDir }),
    'utf8',
  )
  mkdirSync(env.dataDir, { recursive: true })
  writeFileSync(join(env.dataDir, 'token'), env.token, 'utf8')
  return userRoot
}

test('gateway.restart broadcasts ui.reload and asks the host to exit with the supervised code', async () => {
  const restartCalls: Array<{ exitCode: number; reason: string }> = []
  const env = await startGateway(
    {},
    {
      requestGatewayRestart: info => {
        restartCalls.push(info)
      },
    },
  )
  const actor = await TestClient.authed(env)
  const listener = await TestClient.authed(env)
  try {
    const reload = listener.waitFor(msg => msg.type === 'ui.reload', 3000)
    const result = await actor.request('gateway.restart', { delayMs: 5 })
    assert.equal(result.ok, true, JSON.stringify(result.error))
    assert.equal(result.data?.restarting, true)
    assert.equal(result.data?.exitCode, GATEWAY_RESTART_EXIT_CODE)
    assert.equal(result.data?.pid, process.pid)
    await reload
    await new Promise(resolvePromise => setTimeout(resolvePromise, 20))
    assert.deepEqual(restartCalls, [{ exitCode: GATEWAY_RESTART_EXIT_CODE, reason: 'gateway.restart' }])
  } finally {
    actor.close()
    listener.close()
    await env.cleanup()
  }
})

test('gateway.restart is rejected while a turn is running and does not schedule restart', async () => {
  const restartCalls: unknown[] = []
  const env = await startGateway(
    {},
    {
      requestGatewayRestart: info => {
        restartCalls.push(info)
      },
    },
  )
  const client = await TestClient.authed(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const base = client.lastSeq(sessionId)
    const prompt = client.request('session.prompt', { sessionId, text: 'SLOW restart guard' })
    await client.waitForEvent(sessionId, base, event => event.type === 'turn_start')

    const busy = await client.request('gateway.restart', { delayMs: 0 })
    assert.equal(busy.ok, false)
    assert.equal(busy.error?.code, 'session_busy')
    assert.deepEqual(restartCalls, [])

    const cancel = await client.request('session.cancel', { sessionId })
    assert.equal(cancel.ok, true)
    const promptResult = await prompt
    assert.equal(promptResult.ok, true)
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('scripts/restart-gateway.mjs authenticates and sends the restart request', async () => {
  const env = await startGateway()
  const userRoot = writeUserRoot(env)
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [RESTART_SCRIPT, '--user-root', userRoot, '--timeout-ms', '5000'],
      { cwd: ROOT, encoding: 'utf8', timeout: 20_000 },
    )
    assert.match(stdout, /"ok":true/)
    assert.match(stdout, /"method":"gateway\.restart"/)
    assert.match(stdout, new RegExp(`"exitCode":${GATEWAY_RESTART_EXIT_CODE}`))
  } finally {
    await env.cleanup()
  }
})
