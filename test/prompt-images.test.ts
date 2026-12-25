import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_PROMPT_IMAGES,
  MAX_PROMPT_IMAGE_BYTES,
  normalizePromptImages,
} from '../src/prompt-images.ts'

/** One 1×1 PNG as canonical base64. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

test('normalizePromptImages keeps absent and canonical inputs unchanged', () => {
  assert.deepEqual(normalizePromptImages(undefined), { ok: true, images: [] })
  assert.deepEqual(normalizePromptImages(null), { ok: true, images: [] })
  assert.deepEqual(normalizePromptImages([]), { ok: true, images: [] })
  assert.deepEqual(normalizePromptImages([{ mediaType: 'image/png', data: PNG }]), {
    ok: true,
    images: [{ mediaType: 'image/png', data: PNG }],
  })
  for (const mediaType of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
    const result = normalizePromptImages([{ mediaType, data: PNG }])
    assert.equal(result.ok, true)
  }
})

test('normalizePromptImages rejects unsupported media types', () => {
  for (const mediaType of ['image/svg+xml', 'image/bmp', 'text/plain', '', 42, null, undefined]) {
    const result = normalizePromptImages([{ mediaType, data: PNG }])
    assert.equal(result.ok, false, `expected rejection for ${String(mediaType)}`)
    assert.match(result.ok === false ? result.message : '', /unsupported image media type/)
  }
})

test('normalizePromptImages rejects payloads that are not canonical base64', () => {
  for (const data of ['', 'not base64!', `data:image/png;base64,${PNG}`, PNG.slice(0, 10), 42, null]) {
    const result = normalizePromptImages([{ mediaType: 'image/png', data }])
    assert.equal(result.ok, false, `expected rejection for ${String(data).slice(0, 24)}`)
    assert.match(result.ok === false ? result.message : '', /canonical base64/)
  }
})

test('normalizePromptImages rejects oversized and over-count payloads', () => {
  const oversized = Buffer.alloc(MAX_PROMPT_IMAGE_BYTES + 1).toString('base64')
  const tooLarge = normalizePromptImages([{ mediaType: 'image/png', data: oversized }])
  assert.equal(tooLarge.ok, false)
  assert.match(tooLarge.ok === false ? tooLarge.message : '', /too large/)

  const exact = Buffer.alloc(MAX_PROMPT_IMAGE_BYTES).toString('base64')
  assert.equal(normalizePromptImages([{ mediaType: 'image/png', data: exact }]).ok, true)

  const many = Array.from({ length: MAX_PROMPT_IMAGES + 1 }, () => ({ mediaType: 'image/png', data: PNG }))
  const tooMany = normalizePromptImages(many)
  assert.equal(tooMany.ok, false)
  assert.match(tooMany.ok === false ? tooMany.message : '', /too many/)

  const atLimit = Array.from({ length: MAX_PROMPT_IMAGES }, () => ({ mediaType: 'image/png', data: PNG }))
  assert.equal(normalizePromptImages(atLimit).ok, true)
})

test('normalizePromptImages rejects non-array and malformed entries', () => {
  for (const value of ['x', 42, {}, [null], ['x'], [{ mediaType: 'image/png' }], [[]]]) {
    const result = normalizePromptImages(value)
    assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(value)}`)
  }
})
