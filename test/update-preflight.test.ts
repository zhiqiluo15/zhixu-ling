import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { resolveAppVersion } from '../src/version.ts'
import { startGateway, TestClient, type TestEnv } from './helpers.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PREFLIGHT_SCRIPT = join(ROOT, 'scripts', 'update-preflight.mjs')
const execFileAsync = promisify(execFile)

async function createSession(client: TestClient, workspace: string): Promise<string> {
  const result = await client.request('session.create', { workspace })
  assert.equal(result.ok, true, JSON.stringify(result.error))
  return result.data.session.id as string
}

function writeUserRoot(env: TestEnv): string {
  const userRoot = mkdtempSync(join(tmpdir(), 'zhixu-preflight-user-'))
  writeFileSync(
    join(userRoot, 'config.json'),
    JSON.stringify({ host: '127.0.0.1', port: env.gateway.port, dataDir: env.dataDir }),
    'utf8',
  )
  mkdirSync(env.dataDir, { recursive: true })
  writeFileSync(join(env.dataDir, 'token'), env.token, 'utf8')
  return userRoot
}

test('update.preflight reports an idle gateway and the CLI exits successfully', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  const userRoot = writeUserRoot(env)
  try {
    const result = await client.request('update.preflight')
    assert.equal(result.ok, true, JSON.stringify(result.error))
    assert.equal(result.data?.busy, false)
    assert.equal(result.data?.safeToRestart, true)
    assert.equal(result.data?.runningCount, 0)
    assert.deepEqual(result.data?.runningSessions, [])
    assert.equal(result.data?.gatewayVersion, resolveAppVersion())

    const { stdout } = await execFileAsync(
      process.execPath,
      [PREFLIGHT_SCRIPT, '--user-root', userRoot],
      { cwd: ROOT, encoding: 'utf8', timeout: 20_000 },
    )
    assert.match(stdout, /"ok":true/)
    assert.match(stdout, /"safeToRestart":true/)
  } finally {
    client.close()
    await env.cleanup()
  }
})

test('update.preflight reports a running turn; CLI exits 3 and --wait succeeds after cancel', async () => {
  const env = await startGateway()
  const client = await TestClient.authed(env)
  const userRoot = writeUserRoot(env)
  try {
    const sessionId = await createSession(client, env.workspace)
    const base = client.lastSeq(sessionId)
    const prompt = client.request('session.prompt', { sessionId, text: 'SLOW preflight' })
    await client.waitForEvent(sessionId, base, event => event.type === 'turn_start')

    const busy = await client.request('update.preflight')
    assert.equal(busy.ok, true)
    assert.equal(busy.data?.busy, true)
    assert.equal(busy.data?.safeToRestart, false)
    assert.equal(busy.data?.runningCount, 1)
    assert.equal(busy.data?.runningSessions[0]?.id, sessionId)

    let busyError: { code?: number; stderr?: string } | undefined
    try {
      await execFileAsync(
        process.execPath,
        [PREFLIGHT_SCRIPT, '--user-root', userRoot, '--timeout-ms', '5000'],
        { cwd: ROOT, encoding: 'utf8', timeout: 20_000 },
      )
      assert.fail('expected busy preflight CLI to exit non-zero')
    } catch (error) {
      busyError = error as { code?: number; stderr?: string }
    }
    assert.equal(busyError?.code, 3)
    assert.match(busyError?.stderr ?? '', /session_busy/)

    const cancel = await client.request('session.cancel', { sessionId })
    assert.equal(cancel.ok, true, JSON.stringify(cancel.error))
    const promptResult = await prompt
    assert.equal(promptResult.ok, true)

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        PREFLIGHT_SCRIPT,
        '--user-root',
        userRoot,
        '--wait',
        '--wait-timeout-ms',
        '5000',
        '--interval-ms',
        '50',
      ],
      { cwd: ROOT, encoding: 'utf8', timeout: 20_000 },
    )
    assert.match(stdout, /"ok":true/)
    assert.match(stdout, /"busy":false/)
  } finally {
    client.close()
    await env.cleanup()
  }
})
