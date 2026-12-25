import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { SessionStore } from '../src/store.ts'

test('raw wire log rotates once it passes the size cap', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-ling-store-'))
  try {
    const store = new SessionStore(dir, { rawMaxBytes: 512, rawRotations: 2 })
    const meta = store.create(join(dir, 'ws'))
    for (let index = 0; index < 40; index++) {
      store.appendRaw(meta.id, 's2c', { index, pad: 'x'.repeat(60) })
    }

    const current = join(dir, 'sessions', meta.id, 'raw.jsonl')
    assert.ok(existsSync(current))
    assert.ok(existsSync(`${current}.1`), 'the previous segment must be kept')
    assert.ok(!existsSync(`${current}.3`), 'rotation must keep at most rawRotations segments')
    assert.ok(statSync(current).size <= 512 + 200, 'the live segment stays near the cap')

    const lastLine = readFileSync(current, 'utf8').trim().split('\n').pop() ?? ''
    assert.equal(JSON.parse(lastLine).msg.index, 39, 'the newest entry stays in the live segment')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
