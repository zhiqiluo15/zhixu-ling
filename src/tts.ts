import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { ShellError } from './errors.ts'

/** D63 对话朗读：Edge 神经语音（msedge-tts，MIT）。默认云健，与智觉 D 版配音一致。 */
export const TTS_DEFAULT_VOICE = 'zh-CN-YunjianNeural'
export const TTS_DEFAULT_RATE = '+0%'
export const TTS_VOICES = [
  { id: 'zh-CN-YunjianNeural', name: '云健（浑厚解说）' },
  { id: 'zh-CN-YunxiNeural', name: '云希（年轻男声）' },
] as const
export const TTS_MAX_TEXT_CHARS = 1800
export const TTS_MAX_AUDIO_BYTES = 4 * 1024 * 1024
const TTS_SYNTH_TIMEOUT_MS = 60_000

export interface TtsVoiceOption {
  id: string
  name: string
}

export interface TtsSynthesizeResult {
  audioBase64: string
  mimeType: 'audio/mpeg'
  voice: string
  cached: boolean
  bytes: number
  elapsedMs: number
}

export interface TtsServiceOptions {
  cacheDir: string
  /** 测试缝：注入假合成器（返回 MP3 字节），CI 不触网。 */
  synthesize?: (text: string, voice: string) => Promise<Buffer>
}

export function isSupportedTtsVoice(voice: string): boolean {
  return TTS_VOICES.some(option => option.id === voice)
}

/** 把仓库 Markdown 回复整理成适合朗读的纯文本（去代码围栏、标记符号、链接目标，压空白）。 */
export function cleanTextForSpeech(raw: string): string {
  let text = String(raw ?? '').replace(/\r\n?/g, '\n')
  text = text.replace(/```[\s\S]*?```/g, '（代码略）').replace(/~~~[\s\S]*?~~~/g, '（代码略）')
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  text = text.replace(/`([^`\n]+)`/g, '$1')
  text = text.replace(/<[^>]+>/g, ' ')
  text = text.replace(/^\s{0,3}#{1,6}\s*/gm, '')
  text = text.replace(/^\s{0,3}>\s?/gm, '')
  text = text.replace(/^\s{0,3}([-*+]|\d+[.)])\s+/gm, '')
  text = text.replace(/(\*\*|__)(.+?)\1/g, '$2')
  text = text.replace(/[_*`~#]/g, '')
  text = text.replace(/\s+/g, ' ').trim()
  return text
}

function cacheKeyFor(text: string, voice: string): string {
  return createHash('sha256').update(`${voice}\n${TTS_DEFAULT_RATE}\n${text}`).digest('hex').slice(0, 32)
}

function looksLikeMp3(buffer: Buffer): boolean {
  if (buffer.length < 128) return false
  if (buffer.subarray(0, 3).toString('ascii') === 'ID3') return true
  return buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0
}

async function defaultSynthesize(text: string, voice: string): Promise<Buffer> {
  const specifier = 'msedge-tts'
  const loaded = (await import(specifier)) as {
    MsEdgeTTS?: new (options: Record<string, unknown>) => {
      setMetadata(voice: string, format: string): Promise<void>
      toStream(input: string, options?: Record<string, unknown>): { audioStream: AsyncIterable<unknown> & { destroy?: (error?: Error) => void } }
      close(): void
    }
    OUTPUT_FORMAT?: { AUDIO_24KHZ_48KBITRATE_MONO_MP3?: string }
    default?: {
      MsEdgeTTS?: new (options: Record<string, unknown>) => {
        setMetadata(voice: string, format: string): Promise<void>
        toStream(input: string, options?: Record<string, unknown>): { audioStream: AsyncIterable<unknown> & { destroy?: (error?: Error) => void } }
        close(): void
      }
      OUTPUT_FORMAT?: { AUDIO_24KHZ_48KBITRATE_MONO_MP3?: string }
    }
  }
  const MsEdgeTTS = loaded.MsEdgeTTS ?? loaded.default?.MsEdgeTTS
  const outputFormat = (loaded.OUTPUT_FORMAT ?? loaded.default?.OUTPUT_FORMAT)?.AUDIO_24KHZ_48KBITRATE_MONO_MP3
  if (typeof MsEdgeTTS !== 'function' || !outputFormat) throw new Error('msedge-tts 模块不可用')
  const client = new MsEdgeTTS({ connectionTimeoutMs: 15_000, synthesisTimeoutMs: TTS_SYNTH_TIMEOUT_MS })
  try {
    await client.setMetadata(voice, outputFormat)
    const { audioStream } = client.toStream(text, { rate: TTS_DEFAULT_RATE })
    const chunks: Buffer[] = []
    let total = 0
    const timer = setTimeout(() => {
      try {
        audioStream.destroy?.(new Error('语音合成超时'))
      } catch {
        // already closed
      }
    }, TTS_SYNTH_TIMEOUT_MS)
    try {
      for await (const chunk of audioStream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
        total += buf.length
        if (total > TTS_MAX_AUDIO_BYTES) throw new Error('语音音频过大')
        chunks.push(buf)
      }
    } finally {
      clearTimeout(timer)
    }
    return Buffer.concat(chunks)
  } finally {
    try {
      client.close()
    } catch {
      // already closed
    }
  }
}

/**
 * 对话朗读合成服务（D63）。
 * 内容寻址磁盘缓存 `<dataDir>/tts-cache/<sha256>.mp3`；同文本同音色并发请求去重；音频只在内存与缓存文件出现，不进事件日志。
 */
export class TtsService {
  private readonly cacheDir: string
  private readonly synthesizeImpl: (text: string, voice: string) => Promise<Buffer>
  private readonly inflight = new Map<string, Promise<Buffer>>()

  constructor(options: TtsServiceOptions) {
    this.cacheDir = options.cacheDir
    this.synthesizeImpl = options.synthesize ?? defaultSynthesize
  }

  private readCache(cachePath: string): Buffer | null {
    try {
      if (!existsSync(cachePath)) return null
      const stat = statSync(cachePath)
      if (!stat.isFile() || stat.size < 128 || stat.size > TTS_MAX_AUDIO_BYTES) return null
      return readFileSync(cachePath)
    } catch {
      return null
    }
  }

  private writeCache(cachePath: string, data: Buffer): void {
    try {
      mkdirSync(this.cacheDir, { recursive: true })
      const tmp = `${cachePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
      writeFileSync(tmp, data)
      try {
        renameSync(tmp, cachePath)
      } catch {
        try {
          rmSync(tmp, { force: true })
        } catch {
          // best effort
        }
        if (!existsSync(cachePath)) writeFileSync(cachePath, data)
      }
    } catch (error) {
      console.error('[zhixu-ling] failed to write tts cache:', error instanceof Error ? error.message : String(error))
    }
  }

  async synthesize(textInput: string, voiceInput?: string): Promise<TtsSynthesizeResult> {
    const started = performance.now()
    const text = cleanTextForSpeech(textInput)
    if (!text) throw new ShellError('bad_request', '没有可朗读的内容')
    if (text.length > TTS_MAX_TEXT_CHARS) {
      throw new ShellError('bad_request', `朗读文本过长（上限 ${TTS_MAX_TEXT_CHARS} 字，长回复会自动分段）`)
    }
    const voice = (voiceInput ?? TTS_DEFAULT_VOICE).trim() || TTS_DEFAULT_VOICE
    if (!isSupportedTtsVoice(voice)) throw new ShellError('bad_request', `不支持的朗读音色：${voice}`)

    const key = cacheKeyFor(text, voice)
    const cachePath = join(this.cacheDir, `${key}.mp3`)
    const cachedAudio = this.readCache(cachePath)
    if (cachedAudio) {
      return {
        audioBase64: cachedAudio.toString('base64'),
        mimeType: 'audio/mpeg',
        voice,
        cached: true,
        bytes: cachedAudio.length,
        elapsedMs: Math.round(performance.now() - started),
      }
    }

    let job = this.inflight.get(key)
    if (!job) {
      job = (async () => {
        let audio: Buffer
        try {
          audio = await this.synthesizeImpl(text, voice)
        } catch (error) {
          if (error instanceof ShellError) throw error
          const detail = error instanceof Error ? error.message : String(error)
          throw new ShellError('tts_failed', `语音合成失败：${detail}`)
        }
        if (!Buffer.isBuffer(audio) || !looksLikeMp3(audio)) {
          throw new ShellError('tts_failed', '语音合成返回了无效音频')
        }
        if (audio.length > TTS_MAX_AUDIO_BYTES) {
          throw new ShellError('tts_failed', '语音音频过大')
        }
        this.writeCache(cachePath, audio)
        return audio
      })().finally(() => {
        this.inflight.delete(key)
      })
      this.inflight.set(key, job)
    }
    const audio = await job
    return {
      audioBase64: audio.toString('base64'),
      mimeType: 'audio/mpeg',
      voice,
      cached: false,
      bytes: audio.length,
      elapsedMs: Math.round(performance.now() - started),
    }
  }
}
