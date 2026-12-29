// 智觉 zhixu-vision — Edge 神经语音合成（免费、中文自然、带 WordBoundary 时间戳）
// 内容寻址缓存：同一 (text, voice, rate) 的合成结果全局复用；改旁白文本即生成新键，
// 杜绝 v0.1 按场景 id 缓存导致「改了词仍复用旧音频」的隐患。
import path from 'node:path'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts'
import { ensureDir, readJson, ticksToSec, parseFfmpegDuration } from './util.mjs'

const execFileP = promisify(execFile)

// 2026-12-30 配音 A/B 耳朵验收（用户拍板 D 版）：默认改云健浑厚解说 + 自然语速。
// 旧默认云希 YunxiNeural +8% 保留为可选项（见 eval/tts-lab 对照样片）。
export const DEFAULT_VOICE = 'zh-CN-YunjianNeural' // 云健：浑厚解说嗓
export const DEFAULT_RATE = '+0%'

export function ttsCacheKey({ text, voice = DEFAULT_VOICE, rate = DEFAULT_RATE } = {}) {
  return createHash('sha1').update(JSON.stringify([voice, rate, String(text ?? '')])).digest('hex').slice(0, 16)
}

export async function probeAudioDuration(ffmpegPath, file) {
  try {
    await execFileP(ffmpegPath, ['-hide_banner', '-i', file], { timeout: 20_000 })
    return null
  } catch (err) {
    return parseFfmpegDuration(err?.stderr ?? '')
  }
}

function parseWordBoundaries(metadata) {
  const list = metadata?.Metadata ?? []
  return list
    .filter((m) => m?.Type === 'WordBoundary' && m?.Data?.text?.Text)
    .map((m) => ({
      text: m.Data.text.Text,
      start: ticksToSec(m.Data.Offset ?? 0),
      end: ticksToSec((m.Data.Offset ?? 0) + (m.Data.Duration ?? 0)),
    }))
}

async function synthOnce(text, voice, rate, dir) {
  const tts = new MsEdgeTTS({ connectionTimeoutMs: 15_000, synthesisTimeoutMs: 60_000 })
  try {
    await tts.setMetadata(
      voice,
      OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3,
      { wordBoundaryEnabled: true, sentenceBoundaryEnabled: true },
    )
    await tts.toFile(dir, text, rate ? { rate } : undefined)
  } finally {
    tts.close()
  }
}

// 合成一段旁白；失败重试 2 次。缓存目录 <workDir>/tts-cache/<contentHash>/。
// 返回 { key, audio, words, duration }
export async function synthesizeScene({
  text,
  workDir,
  ffmpegPath,
  voice = DEFAULT_VOICE,
  rate = DEFAULT_RATE,
  retries = 2,
}) {
  const key = ttsCacheKey({ text, voice, rate })
  const dir = path.join(workDir, 'tts-cache', key)
  const audio = path.join(dir, 'audio.mp3')
  const metaPath = path.join(dir, 'metadata.json')
  await ensureDir(dir)

  if (!(existsSync(audio) && existsSync(metaPath))) {
    let lastErr
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        await synthOnce(text, voice, rate, dir)
        if (existsSync(audio) && existsSync(metaPath)) break
        throw new Error('TTS 输出文件缺失')
      } catch (err) {
        lastErr = err
        if (attempt < retries) await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)))
      }
    }
    if (!(existsSync(audio) && existsSync(metaPath))) {
      throw new Error(`TTS 合成失败 [${key}]: ${lastErr?.message ?? lastErr}`)
    }
  }

  const metadata = await readJson(metaPath)
  const words = parseWordBoundaries(metadata)
  const duration = (await probeAudioDuration(ffmpegPath, audio))
    ?? (words.length ? words.at(-1).end + 0.15 : 1)

  return { key, audio, words, duration: Number(duration.toFixed(3)) }
}
