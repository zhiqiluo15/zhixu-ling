import assert from 'node:assert/strict'
import test from 'node:test'
import { checkForUpdates, compareVersions } from '../src/update-check.ts'

test('update version comparison handles prerelease and numeric segments', () => {
  assert.equal(compareVersions('1.0.0', '0.9.4'), 1)
  assert.equal(compareVersions('v1.0.0', '1.0'), 0)
  assert.equal(compareVersions('1.0.0-rc.1', '1.0.0'), -1)
  assert.equal(compareVersions('1.0.0-rc.10', '1.0.0-rc.2'), 1)
  assert.equal(compareVersions('1.0.0-alpha', '1.0.0-alpha.1'), -1)
  assert.equal(compareVersions('1.0.1', '1.0.0'), 1)
})

test('update check performs no request when disabled or unconfigured', async () => {
  let calls = 0
  const fetchImpl = async () => { calls++; throw new Error('should not fetch') }
  const unconfigured = await checkForUpdates(
    { enabled: true, url: '', releasePage: '' }, '0.9.4', { fetchImpl: fetchImpl as typeof fetch },
  )
  assert.equal(unconfigured.configured, false)
  assert.equal(unconfigured.updateAvailable, false)
  const disabled = await checkForUpdates(
    { enabled: false, url: 'https://example.com/update.json', releasePage: '' }, '0.9.4',
    { fetchImpl: fetchImpl as typeof fetch },
  )
  assert.equal(disabled.enabled, false)
  assert.equal(calls, 0)
})

test('update check parses a newer manifest and rejects invalid payloads', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({
    version: '1.0.0',
    releaseNotes: '公开发布',
    releasePage: 'https://github.com/example/zhixu-ling/releases',
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  const result = await checkForUpdates(
    { enabled: true, url: 'https://example.com/update.json', releasePage: 'https://example.com/releases' },
    '0.9.4',
    { fetchImpl: fetchImpl as typeof fetch },
  )
  assert.equal(result.latestVersion, '1.0.0')
  assert.equal(result.updateAvailable, true)
  assert.equal(result.releasePage, 'https://github.com/example/zhixu-ling/releases')
  assert.equal(result.releaseNotes, '公开发布')

  const badFetch = async () => new Response('not json', { status: 200 })
  await assert.rejects(
    checkForUpdates(
      { enabled: true, url: 'https://example.com/update.json', releasePage: '' }, '0.9.4',
      { fetchImpl: badFetch as typeof fetch },
    ),
    /更新清单/,
  )
})
