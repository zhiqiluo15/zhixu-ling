import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadConfig } from '../src/config.ts'
import { TtsService, cleanTextForSpeech, isSupportedTtsVoice, TTS_DEFAULT_VOICE } from '../src/tts.ts'
import { startGateway, TestClient } from './helpers.ts'

function fakeMp3(seed = 1): Buffer {
  const buf = Buffer.alloc(320, seed)
  buf[0] = 0xff
  buf[1] = 0xfb
  buf[2] = 0x90
  buf[3] = 0x64
  return buf
}

test('cleanTextForSpeech strips markdown noise and keeps readable text', () => {
  const raw = [
    '## 标题',
    '- **加粗** 与 `行内代码`',
    '> 引用行',
    '[链接文字](https://example.com) 和 ![图](img.png)',
    '```js',
    'console.log(1)',
    '```',
    '最后一段。',
  ].join('\n')
  const cleaned = cleanTextForSpeech(raw)
  assert.match(cleaned, /标题/)
  assert.match(cleaned, /加粗 与 行内代码/)
  assert.match(cleaned, /引用行/)
  assert.match(cleaned, /链接文字 和 图/)
  assert.match(cleaned, /（代码略）/)
  assert.doesNotMatch(cleaned, /console\.log|```|##|\*\*/)
  assert.match(cleaned, /最后一段。$/)
  assert.equal(cleanTextForSpeech('   \n  '), '')
})

test('isSupportedTtsVoice accepts the allow-list only', () => {
  assert.equal(isSupportedTtsVoice(TTS_DEFAULT_VOICE), true)
  assert.equal(isSupportedTtsVoice('zh-CN-YunxiNeural'), true)
  assert.equal(isSupportedTtsVoice('zh-CN-XiaoxiaoNeural'), false)
})

test('TtsService caches content-addressed audio, dedupes in-flight calls and reports errors', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'zhixu-ling-tts-cache-'))
  const calls: Array<{ text: string; voice: string }> = []
  const service = new TtsService({
    cacheDir,
    synthesize: async (text, voice) => {
      calls.push({ text, voice })
      return fakeMp3(calls.length)
    },
  })
  try {
    const first = await service.synthesize('**你好**，世界。')
    assert.equal(first.cached, false)
    assert.equal(first.mimeType, 'audio/mpeg')
    assert.equal(first.voice, TTS_DEFAULT_VOICE)
    assert.equal(Buffer.from(first.audioBase64, 'base64').length, 320)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].text, '你好，世界。')

    const second = await service.synthesize('你好，世界。')
    assert.equal(second.cached, true)
    assert.equal(calls.length, 1, '同文本同音色第二次走缓存')
    assert.equal(second.audioBase64, first.audioBase64)

    const otherVoice = await service.synthesize('你好，世界。', 'zh-CN-YunxiNeural')
    assert.equal(otherVoice.cached, false)
    assert.equal(otherVoice.voice, 'zh-CN-YunxiNeural')
    assert.equal(calls.length, 2)

    const parallelText = '并发去重测试。'
    const [a, b] = await Promise.all([service.synthesize(parallelText), service.synthesize(parallelText)])
    assert.equal(calls.length, 3, '并发同文本只合成一次')
    assert.equal(a.audioBase64, b.audioBase64)

    await assert.rejects(
      () => service.synthesize('   '),
      (error: Error & { code?: string }) => error.code === 'bad_request',
    )
    await assert.rejects(
      () => service.synthesize('长'.repeat(1801)),
      (error: Error & { code?: string; message?: string }) =>
        error.code === 'bad_request' && /过长/.test(error.message ?? ''),
    )
    await assert.rejects(
      () => service.synthesize('合法文本', 'zh-CN-UnknownNeural'),
      (error: Error & { code?: string }) => error.code === 'bad_request',
    )
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
  }

  const failing = new TtsService({
    cacheDir: join(tmpdir(), 'zhixu-ling-tts-fail'),
    synthesize: async () => {
      throw new Error('network down')
    },
  })
  await assert.rejects(
    () => failing.synthesize('失败测试。'),
    (error: Error & { code?: string; message?: string }) =>
      error.code === 'tts_failed' && /network down/.test(error.message ?? ''),
  )
  const invalidAudio = new TtsService({
    cacheDir: join(tmpdir(), 'zhixu-ling-tts-invalid'),
    synthesize: async () => Buffer.from('not mp3'),
  })
  await assert.rejects(
    () => invalidAudio.synthesize('无效音频测试。'),
    (error: Error & { code?: string }) => error.code === 'tts_failed',
  )
})

test('config validates ttsVoice and ttsAutoRead', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-ling-tts-config-'))
  const configPath = join(dir, 'config.json')
  const overrides = {
    host: '127.0.0.1',
    port: 0,
    dataDir: join(dir, 'data'),
    dotenvPath: join(dir, 'absent.env'),
  }
  try {
    writeFileSync(configPath, JSON.stringify({ ttsVoice: 'zh-CN-UnknownNeural' }))
    assert.throws(() => loadConfig(overrides, configPath, []), /invalid config ttsVoice/)
    writeFileSync(configPath, JSON.stringify({ ttsAutoRead: 'yes' }))
    assert.throws(() => loadConfig(overrides, configPath, []), /invalid config ttsAutoRead/)
    writeFileSync(configPath, JSON.stringify({ ttsVoice: 'zh-CN-YunxiNeural', ttsAutoRead: true }))
    const config = loadConfig(overrides, configPath, [])
    assert.equal(config.ttsVoice, 'zh-CN-YunxiNeural')
    assert.equal(config.ttsAutoRead, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('gateway tts.status / tts.configure / speech.synthesize round-trip and persist config', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'zhixu-ling-tts-gateway-'))
  const calls: Array<{ text: string; voice: string }> = []
  const tts = new TtsService({
    cacheDir,
    synthesize: async (text, voice) => {
      calls.push({ text, voice })
      return fakeMp3(calls.length)
    },
  })
  const env = await startGateway({}, { tts })
  try {
    const client = await TestClient.authed(env)
    const status = await client.request('tts.status')
    assert.equal(status.ok, true)
    assert.equal(status.data.autoRead, false)
    assert.equal(status.data.voice, TTS_DEFAULT_VOICE)
    assert.equal(Array.isArray(status.data.voices), true)
    assert.equal(status.data.voices.length, 2)

    const synth = await client.request('speech.synthesize', { text: '测试**朗读**。' })
    assert.equal(synth.ok, true)
    assert.equal(synth.data.mimeType, 'audio/mpeg')
    assert.equal(synth.data.voice, TTS_DEFAULT_VOICE)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].text, '测试朗读。')

    const configured = await client.request('tts.configure', { autoRead: true, voice: 'zh-CN-YunxiNeural' })
    assert.equal(configured.ok, true)
    assert.equal(configured.data.autoRead, true)
    assert.equal(configured.data.voice, 'zh-CN-YunxiNeural')
    const saved = JSON.parse(readFileSync(env.gateway.config.configPath, 'utf8')) as Record<string, unknown>
    assert.equal(saved.ttsAutoRead, true)
    assert.equal(saved.ttsVoice, 'zh-CN-YunxiNeural')

    const statusAfter = await client.request('tts.status')
    assert.equal(statusAfter.data.autoRead, true)
    assert.equal(statusAfter.data.voice, 'zh-CN-YunxiNeural')

    const synthAfter = await client.request('speech.synthesize', { text: '换音色后。' })
    assert.equal(synthAfter.ok, true)
    assert.equal(synthAfter.data.voice, 'zh-CN-YunxiNeural')

    const overrideVoice = await client.request('speech.synthesize', { text: '显式指定音色。', voice: 'zh-CN-YunjianNeural' })
    assert.equal(overrideVoice.ok, true)
    assert.equal(overrideVoice.data.voice, 'zh-CN-YunjianNeural')

    const badSynth = await client.request('speech.synthesize', { text: '音色非法。', voice: 'zh-CN-XiaoxiaoNeural' })
    assert.equal(badSynth.ok, false)
    assert.equal(badSynth.error?.code, 'bad_request')
    const emptySynth = await client.request('speech.synthesize', { text: '   ' })
    assert.equal(emptySynth.ok, false)
    assert.equal(emptySynth.error?.code, 'bad_request')
    const badAuto = await client.request('tts.configure', { autoRead: 'yes' })
    assert.equal(badAuto.ok, false)
    assert.equal(badAuto.error?.code, 'bad_config')
    const badVoice = await client.request('tts.configure', { voice: 'zh-CN-XiaoxiaoNeural' })
    assert.equal(badVoice.ok, false)
    assert.equal(badVoice.error?.code, 'bad_config')
    const emptyConfigure = await client.request('tts.configure', {})
    assert.equal(emptyConfigure.ok, false)
    assert.equal(emptyConfigure.error?.code, 'bad_request')
    client.close()
  } finally {
    await env.cleanup()
    rmSync(cacheDir, { recursive: true, force: true })
  }
})
