import { existsSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { ShellError } from './errors.ts'

/** 默认本地语音模型目录（相对 config.json 所在目录）：标准 SenseVoice-small int8。 */
export const SPEECH_MODEL_DIR_NAME = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17'
export const SPEECH_DEFAULT_MODEL_SUBDIR = `models/asr/${SPEECH_MODEL_DIR_NAME}`
export const SPEECH_MODEL_FILE = 'model.int8.onnx'
export const SPEECH_TOKENS_FILE = 'tokens.txt'
export const SPEECH_SAMPLE_RATE = 16000
export const SPEECH_MIN_SECONDS = 0.2
export const SPEECH_MAX_SECONDS = 120
/** WS 帧除音频 base64 之外的 JSON 信封余量。 */
const SPEECH_WS_OVERHEAD_BYTES = 4096

export interface SpeechStatus {
  available: boolean
  engine: 'sherpa-onnx'
  model: string
  modelDir: string
  modelPresent: boolean
  reason: string | null
  maxAudioSeconds: number
  loaded: boolean
}

export interface OfflineStreamLike {
  acceptWaveform(wave: { samples: Float32Array; sampleRate: number }): void
}

export interface OfflineRecognizerLike {
  createStream(): OfflineStreamLike
  decodeAsync(stream: OfflineStreamLike): Promise<{ text?: string; lang?: string }>
}

export interface SpeechServiceOptions {
  modelDir: string
  maxAudioSeconds: number
  /** 测试缝：注入假识别器，避免 CI 依赖本机模型与原生模块。 */
  loadRecognizer?: (modelDir: string) => Promise<OfflineRecognizerLike>
}

export interface SpeechResult {
  text: string
  durationSec: number
  elapsedMs: number
  lang: string | null
}

/** config.json 的 speechModelDir（可相对配置目录）；未配置时回退 <configDir>/models/asr/<默认模型名>。 */
export function resolveSpeechModelDir(configDir: string, configured?: string): string {
  const raw = configured?.trim()
  if (raw) return isAbsolute(raw) ? raw : resolve(configDir, raw)
  return resolve(configDir, SPEECH_DEFAULT_MODEL_SUBDIR)
}

/** 模型目录必需的权重/词表是否就位；缺失时给出面向用户的中文原因。 */
export function inspectSpeechModel(modelDir: string): { present: boolean; reason: string | null } {
  const missing: string[] = []
  for (const file of [SPEECH_MODEL_FILE, SPEECH_TOKENS_FILE]) {
    const full = join(modelDir, file)
    try {
      if (!existsSync(full) || !statSync(full).isFile()) missing.push(file)
    } catch {
      missing.push(file)
    }
  }
  if (missing.length === 0) return { present: true, reason: null }
  return {
    present: false,
    reason: `本地语音模型未就绪（${modelDir} 缺少 ${missing.join('、')}）：请把 ${SPEECH_MODEL_DIR_NAME} 放到该目录，或在 config.json 配置 speechModelDir`,
  }
}

/** 由 WS 最大帧推算可上传的音频秒数（16k mono s16le 每秒 32000 字节，base64 膨胀 4/3）。 */
export function maxSpeechSecondsForPayload(maxWsPayloadBytes: number): number {
  const budget = Math.max(0, maxWsPayloadBytes - SPEECH_WS_OVERHEAD_BYTES)
  const rawBytes = Math.floor((budget * 3) / 4)
  const seconds = Math.floor(rawBytes / (SPEECH_SAMPLE_RATE * 2))
  return Math.max(0, Math.min(SPEECH_MAX_SECONDS, seconds))
}

/** 清掉识别结果首尾空白与重复的末尾标点（SenseVoice 偶尔给出「。。」）。 */
export function normalizeSpeechText(raw: string): string {
  return raw.trim().replace(/([。！？!?，,；;：:])[。！？!?，,；;：:]+$/u, '$1')
}

/** 解析并校验前端录制的 16k 单声道 16-bit PCM WAV（base64）；不符即抛带错误码的 ShellError。 */
export function parseWavBase64(
  audioBase64: string,
  options: { maxSeconds?: number } = {},
): { samples: Float32Array; sampleRate: number; durationSec: number } {
  if (typeof audioBase64 !== 'string' || !audioBase64.trim()) {
    throw new ShellError('bad_request', '缺少音频数据')
  }
  if (audioBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(audioBase64)) {
    throw new ShellError('speech_audio_invalid', '音频数据不是有效的 base64')
  }
  const buffer = Buffer.from(audioBase64, 'base64')
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new ShellError('speech_audio_invalid', '仅支持 WAV 音频')
  }
  let fmt: { format: number; channels: number; sampleRate: number; bits: number } | null = null
  let dataOffset = -1
  let dataSize = 0
  let offset = 12
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > buffer.length) throw new ShellError('speech_audio_invalid', 'WAV fmt 块不完整')
      fmt = {
        format: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bits: buffer.readUInt16LE(body + 14),
      }
    } else if (id === 'data') {
      dataOffset = body
      dataSize = Math.min(size, buffer.length - body)
      break
    }
    offset = body + size + (size % 2)
  }
  if (!fmt || dataOffset < 0) throw new ShellError('speech_audio_invalid', 'WAV 缺少 fmt/data 块')
  if (fmt.format !== 1 || fmt.bits !== 16) {
    throw new ShellError('speech_audio_invalid', '仅支持 16 位 PCM WAV')
  }
  if (fmt.channels !== 1) throw new ShellError('speech_audio_invalid', '仅支持单声道 WAV')
  if (fmt.sampleRate !== SPEECH_SAMPLE_RATE) {
    throw new ShellError('speech_audio_invalid', '仅支持 16kHz WAV')
  }
  const durationSec = dataSize / (SPEECH_SAMPLE_RATE * 2)
  if (durationSec < SPEECH_MIN_SECONDS) {
    throw new ShellError('speech_audio_too_short', `录音太短（至少 ${SPEECH_MIN_SECONDS} 秒）`)
  }
  const maxSeconds = options.maxSeconds ?? SPEECH_MAX_SECONDS
  if (durationSec > maxSeconds) {
    throw new ShellError('speech_audio_too_long', `录音过长（上限 ${maxSeconds} 秒）`)
  }
  const count = Math.floor(dataSize / 2)
  const samples = new Float32Array(count)
  for (let i = 0; i < count; i++) {
    samples[i] = buffer.readInt16LE(dataOffset + i * 2) / 32768
  }
  return { samples, sampleRate: SPEECH_SAMPLE_RATE, durationSec }
}

async function defaultLoadRecognizer(modelDir: string): Promise<OfflineRecognizerLike> {
  const specifier = 'sherpa-onnx-node'
  const loaded = (await import(specifier)) as {
    OfflineRecognizer?: { createAsync?: (config: unknown) => Promise<OfflineRecognizerLike> }
    default?: { OfflineRecognizer?: { createAsync?: (config: unknown) => Promise<OfflineRecognizerLike> } }
  }
  const recognizerClass = loaded.OfflineRecognizer ?? loaded.default?.OfflineRecognizer
  if (!recognizerClass || typeof recognizerClass.createAsync !== 'function') {
    throw new Error('sherpa-onnx-node 缺少 OfflineRecognizer.createAsync')
  }
  const config = {
    featConfig: { sampleRate: SPEECH_SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      senseVoice: {
        model: join(modelDir, SPEECH_MODEL_FILE),
        language: 'auto',
        useInverseTextNormalization: 1,
      },
      tokens: join(modelDir, SPEECH_TOKENS_FILE),
      numThreads: 2,
      provider: 'cpu',
      debug: 0,
    },
  }
  return recognizerClass.createAsync(config)
}

/**
 * 本地离线语音转写（D62）。
 * 识别器懒加载且进程内单例；音频只在内存中解码，不落盘；并发请求串行解码。
 */
export class SpeechService {
  private readonly modelDir: string
  private readonly maxAudioSeconds: number
  private readonly loadRecognizer: (modelDir: string) => Promise<OfflineRecognizerLike>
  private recognizer: OfflineRecognizerLike | null = null
  private recognizerPromise: Promise<OfflineRecognizerLike> | null = null
  private queue: Promise<unknown> = Promise.resolve()

  constructor(options: SpeechServiceOptions) {
    this.modelDir = options.modelDir
    this.maxAudioSeconds = Math.max(0, options.maxAudioSeconds)
    this.loadRecognizer = options.loadRecognizer ?? defaultLoadRecognizer
  }

  status(): SpeechStatus {
    const model = inspectSpeechModel(this.modelDir)
    const available = model.present && this.maxAudioSeconds > 0
    return {
      available,
      engine: 'sherpa-onnx',
      model: model.present ? 'SenseVoice-small-int8' : '',
      modelDir: this.modelDir,
      modelPresent: model.present,
      reason: model.present
        ? (available ? null : 'WS 最大帧过小，无法承载语音录音；请调大 config.json 的 maxWsPayloadBytes')
        : model.reason,
      maxAudioSeconds: this.maxAudioSeconds,
      loaded: this.recognizer !== null,
    }
  }

  private async ensureRecognizer(): Promise<OfflineRecognizerLike> {
    if (this.recognizer) return this.recognizer
    if (!this.recognizerPromise) {
      this.recognizerPromise = this.loadRecognizer(this.modelDir)
        .then(recognizer => {
          this.recognizer = recognizer
          return recognizer
        })
        .catch((error: unknown) => {
          this.recognizerPromise = null
          const detail = error instanceof Error ? error.message : String(error)
          throw new ShellError('speech_load_failed', `语音识别组件加载失败：${detail}`)
        })
    }
    return this.recognizerPromise
  }

  async transcribeWavBase64(audioBase64: string): Promise<SpeechResult> {
    const model = inspectSpeechModel(this.modelDir)
    if (!model.present) throw new ShellError('speech_model_missing', model.reason ?? '本地语音模型未就绪')
    if (this.maxAudioSeconds <= 0) {
      throw new ShellError('speech_audio_too_long', 'WS 最大帧过小，无法承载语音录音')
    }
    const { samples, sampleRate, durationSec } = parseWavBase64(audioBase64, {
      maxSeconds: this.maxAudioSeconds,
    })
    const recognizer = await this.ensureRecognizer()
    const started = performance.now()
    const job = this.queue.then(async () => {
      const stream = recognizer.createStream()
      stream.acceptWaveform({ samples, sampleRate })
      return recognizer.decodeAsync(stream)
    })
    this.queue = job.catch(() => {})
    let result: { text?: string; lang?: string }
    try {
      result = await job
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new ShellError('speech_failed', `语音识别失败：${detail}`)
    }
    return {
      text: normalizeSpeechText(typeof result?.text === 'string' ? result.text : ''),
      durationSec,
      elapsedMs: Math.round(performance.now() - started),
      lang: typeof result?.lang === 'string' ? result.lang : null,
    }
  }
}
