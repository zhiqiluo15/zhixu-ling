import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { startGateway, TestClient } from './helpers.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RELOAD_SCRIPT = join(ROOT, 'scripts', 'reload-ui.mjs')
const execFileAsync = promisify(execFile)

test('ui.reload broadcasts a hot-refresh event to every authenticated window', async () => {
  const env = await startGateway()
  const first = await TestClient.authed(env)
  const second = await TestClient.authed(env)
  try {
    const firstEvent = first.waitFor(msg => msg.type === 'ui.reload', 3000)
    const secondEvent = second.waitFor(msg => msg.type === 'ui.reload', 3000)
    const result = await first.request('ui.reload')
    assert.equal(result.ok, true, JSON.stringify(result.error))
    assert.equal(result.data?.reload, true)
    assert.ok((result.data?.clients ?? 0) >= 2)
    await Promise.all([firstEvent, secondEvent])
  } finally {
    first.close()
    second.close()
    await env.cleanup()
  }
})

test('scripts/reload-ui.mjs authenticates with the user token and triggers ui.reload', async () => {
  const env = await startGateway()
  const userRoot = mkdtempSync(join(tmpdir(), 'zhixu-reload-user-'))
  const listener = await TestClient.authed(env)
  try {
    writeFileSync(
      join(userRoot, 'config.json'),
      JSON.stringify({ host: '127.0.0.1', port: env.gateway.port, dataDir: env.dataDir }),
      'utf8',
    )
    mkdirSync(env.dataDir, { recursive: true })
    writeFileSync(join(env.dataDir, 'token'), env.token, 'utf8')
    const reloaded = listener.waitFor(msg => msg.type === 'ui.reload', 5000)
    const { stdout } = await execFileAsync(process.execPath, [RELOAD_SCRIPT, '--user-root', userRoot], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env },
    })
    assert.match(stdout, /"ok":true/)
    await reloaded
  } finally {
    listener.close()
    await env.cleanup()
  }
})
