import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { ffmpegPath } from '../src/render.mjs'
import { buildVoiceTrack } from '../src/media.mjs'
import { probeAudioDuration } from '../src/tts.mjs'

function makeTone(file, seconds) {
  execFileSync(ffmpegPath, [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=24000:duration=0.3',
    '-t', String(seconds), '-c:a', 'libmp3lame', '-q:a', '4', file,
  ])
}

test('buildVoiceTrack: 自动创建缺失的 gaps 目录并拼出整条配音（回归 M1 目录重构）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhijue-media-'))
  try {
    const a1 = join(dir, 'a1.mp3')
    const a2 = join(dir, 'a2.mp3')
    makeTone(a1, 0.3)
    makeTone(a2, 0.3)
    const timeline = { scenes: [{ id: 's1', gap: 0.2 }, { id: 's2', gap: 0.3 }] }
    const voice = await buildVoiceTrack({ timeline, audioList: [{ audio: a1 }, { audio: a2 }], workDir: dir })
    assert.ok(existsSync(voice))
    assert.ok(existsSync(join(dir, 'gaps', 'gap-0.mp3')))
    assert.ok(existsSync(join(dir, 'gaps', 'gap-1.mp3')))
    // 0.3 + 0.2 + 0.3 + 0.3 ≈ 1.1s（允许编码器误差）
    const dur = await probeAudioDuration(ffmpegPath, voice)
    assert.ok(dur > 0.9 && dur < 1.4, `unexpected voice duration ${dur}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
