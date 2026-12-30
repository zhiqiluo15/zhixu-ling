import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  SpeechService,
  inspectSpeechModel,
  maxSpeechSecondsForPayload,
  normalizeSpeechText,
  parseWavBase64,
  resolveSpeechModelDir,
  type OfflineRecognizerLike,
  type OfflineStreamLike,
} from '../src/speech.ts'
import { startGateway, TestClient } from './helpers.ts'

function makeWavBase64(samples: Float32Array, sampleRate = 16000, channels = 1): string {
  const bytes = 44 + samples.length * 2 * channels
  const buf = Buffer.alloc(bytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(bytes - 8, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(channels, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2 * channels, 28)
  buf.writeUInt16LE(2 * channels, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(samples.length * 2 * channels, 40)
  for (let i = 0; i < samples.length * channels; i++) {
    const sample = samples[i]
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32767), 44 + i * 2)
  }
  return buf.toString('base64')
}

function makeDummyModelDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-ling-speech-model-'))
  writeFileSync(join(dir, 'model.int8.onnx'), 'dummy')
  writeFileSync(join(dir, 'tokens.txt'), 'dummy')
  return dir
}

function fakeRecognizer(calls: { count: number; texts: string[] }): () => Promise<OfflineRecognizerLike> {
  return async () => {
    calls.count++
    return {
      createStream(): OfflineStreamLike {
        return {
          acceptWaveform() {},
        }
      },
      async decodeAsync() {
        return { text: calls.texts.shift() ?? '' }
      },
    }
  }
}

test('resolveSpeechModelDir prefers explicit config (relative to config dir) over default subdir', () => {
  assert.equal(
    resolveSpeechModelDir('C:/user-root'),
    join('C:/user-root', 'models', 'asr', 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17'),
  )
  assert.equal(resolveSpeechModelDir('C:/user-root', 'D:/models/asr/mine'), 'D:/models/asr/mine')
  assert.equal(resolveSpeechModelDir('C:/user-root', 'models/mine'), join('C:/user-root', 'models', 'mine'))
  assert.equal(resolveSpeechModelDir('C:/user-root', '  '), join('C:/user-root', 'models', 'asr', 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17'))
})

test('inspectSpeechModel reports missing files with a Chinese reason', () => {
  const missing = inspectSpeechModel(join(tmpdir(), 'zhixu-ling-speech-absent-dir'))
  assert.equal(missing.present, false)
  assert.match(missing.reason ?? '', /语音模型/)
  const dir = makeDummyModelDir()
  try {
    assert.deepEqual(inspectSpeechModel(dir), { present: true, reason: null })
    rmSync(join(dir, 'tokens.txt'))
    const partial = inspectSpeechModel(dir)
    assert.equal(partial.present, false)
    assert.match(partial.reason ?? '', /tokens\.txt/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('maxSpeechSecondsForPayload scales with maxWsPayloadBytes and caps at 120s', () => {
  assert.equal(maxSpeechSecondsForPayload(1024), 0)
  assert.equal(maxSpeechSecondsForPayload(1024 * 1024), 24)
  assert.equal(maxSpeechSecondsForPayload(64 * 1024), 1)
  assert.equal(maxSpeechSecondsForPayload(16 * 1024 * 1024), 120)
})

test('normalizeSpeechText trims and collapses repeated terminal punctuation', () => {
  assert.equal(normalizeSpeechText(' 你好。。 '), '你好。')
  assert.equal(normalizeSpeechText('第一，测试！！'), '第一，测试！')
  assert.equal(normalizeSpeechText('hello world'), 'hello world')
})

test('parseWavBase64 accepts 16k mono 16-bit PCM and rejects malformed or out-of-range audio', () => {
  const seconds = 0.5
  const samples = new Float32Array(16000 * seconds).fill(0.25)
  const parsed = parseWavBase64(makeWavBase64(samples), { maxSeconds: 10 })
  assert.equal(parsed.sampleRate, 16000)
  assert.equal(parsed.durationSec, seconds)
  assert.equal(parsed.samples.length, samples.length)
  assert.ok(Math.abs(parsed.samples[0] - 0.25) < 0.001)

  assert.throws(() => parseWavBase64('', { maxSeconds: 10 }), /音频数据/)
  assert.throws(() => parseWavBase64('@@@not-base64@@@', { maxSeconds: 10 }), /base64/)
  assert.throws(() => parseWavBase64(Buffer.from('not a wav').toString('base64'), { maxSeconds: 10 }), /WAV/)
  assert.throws(() => parseWavBase64(makeWavBase64(samples, 8000), { maxSeconds: 10 }), /16kHz/)
  assert.throws(() => parseWavBase64(makeWavBase64(samples, 16000, 2), { maxSeconds: 10 }), /单声道/)
  assert.throws(() => parseWavBase64(makeWavBase64(new Float32Array(160)), { maxSeconds: 10 }), /太短/)
  assert.throws(() => parseWavBase64(makeWavBase64(new Float32Array(16000)), { maxSeconds: 0.5 }), /过长/)
})

test('SpeechService lazy-loads the recognizer once, decodes via the fake and reports status', async () => {
  const dir = makeDummyModelDir()
  const calls = { count: 0, texts: ['  久坐办公。。 ', '第二句'] }
  const service = new SpeechService({
    modelDir: dir,
    maxAudioSeconds: 10,
    loadRecognizer: fakeRecognizer(calls),
  })
  try {
    const before = service.status()
    assert.equal(before.available, true)
    assert.equal(before.loaded, false)
    assert.equal(before.maxAudioSeconds, 10)

    const wav = makeWavBase64(new Float32Array(16000 * 0.5).fill(0.1))
    const first = await service.transcribeWavBase64(wav)
    assert.equal(first.text, '久坐办公。')
    assert.equal(first.durationSec, 0.5)
    assert.equal(first.elapsedMs >= 0, true)
    assert.equal(service.status().loaded, true)

    const second = await service.transcribeWavBase64(wav)
    assert.equal(second.text, '第二句')
    assert.equal(calls.count, 1, 'recognizer 只懒加载一次')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SpeechService reports missing model and load failure with distinct error codes', async () => {
  const absent = new SpeechService({ modelDir: join(tmpdir(), 'zhixu-ling-speech-missing'), maxAudioSeconds: 10 })
  assert.equal(absent.status().available, false)
  const wav = makeWavBase64(new Float32Array(16000 * 0.5))
  await assert.rejects(
    () => absent.transcribeWavBase64(wav),
    (error: Error & { code?: string }) => error.code === 'speech_model_missing',
  )

  const dir = makeDummyModelDir()
  const failing = new SpeechService({
    modelDir: dir,
    maxAudioSeconds: 10,
    loadRecognizer: async () => {
      throw new Error('dll missing')
    },
  })
  try {
    await assert.rejects(
      () => failing.transcribeWavBase64(wav),
      (error: Error & { code?: string; message?: string }) =>
        error.code === 'speech_load_failed' && /dll missing/.test(error.message ?? ''),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('gateway speech.status and speech.transcribe round-trip with an injected recognizer', async () => {
  const dir = makeDummyModelDir()
  const calls = { count: 0, texts: ['语音输入测试。'] }
  const speech = new SpeechService({
    modelDir: dir,
    maxAudioSeconds: 10,
    loadRecognizer: fakeRecognizer(calls),
  })
  const env = await startGateway({ maxWsPayloadBytes: 512 * 1024 }, { speech })
  try {
    const client = await TestClient.authed(env)
    const status = await client.request('speech.status')
    assert.equal(status.ok, true)
    assert.equal(status.data.available, true)
    assert.equal(status.data.engine, 'sherpa-onnx')
    assert.equal(status.data.modelPresent, true)
    assert.equal(status.data.maxAudioSeconds, 10)

    const wav = makeWavBase64(new Float32Array(16000 * 0.5).fill(0.1))
    const result = await client.request('speech.transcribe', { audioBase64: wav })
    assert.equal(result.ok, true)
    assert.equal(result.data.text, '语音输入测试。')
    assert.equal(result.data.durationSec, 0.5)
    assert.equal(calls.count, 1)

    const missing = await client.request('speech.transcribe', {})
    assert.equal(missing.ok, false)
    assert.equal(missing.error?.code, 'bad_request')

    const invalid = await client.request('speech.transcribe', { audioBase64: Buffer.from('nope').toString('base64') })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.error?.code, 'speech_audio_invalid')
    client.close()
  } finally {
    await env.cleanup()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('gateway speech.status reports unavailable when the model dir is missing', async () => {
  const env = await startGateway(
    { maxWsPayloadBytes: 512 * 1024 },
    { speech: new SpeechService({ modelDir: join(tmpdir(), 'zhixu-ling-speech-missing-model'), maxAudioSeconds: 10 }) },
  )
  try {
    const client = await TestClient.authed(env)
    const status = await client.request('speech.status')
    assert.equal(status.ok, true)
    assert.equal(status.data.available, false)
    assert.equal(status.data.modelPresent, false)
    assert.match(status.data.reason ?? '', /语音模型/)
    const wav = makeWavBase64(new Float32Array(16000 * 0.5))
    const result = await client.request('speech.transcribe', { audioBase64: wav })
    assert.equal(result.ok, false)
    assert.equal(result.error?.code, 'speech_model_missing')
    client.close()
  } finally {
    await env.cleanup()
  }
})
