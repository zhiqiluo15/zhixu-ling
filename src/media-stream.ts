/**
 * D60 本地媒体流式播放：短期签名令牌 + loopback HTTP Range。
 *
 * 为什么不走 WS/base64：音频/视频可达数十~数百 MB，<audio>/<video> 需要
 * Range 拖拽与边下边播，base64 会撑爆 WS 载荷、会话事件与内存。
 * 安全模型：令牌只能由已通过 WS 鉴权的 `media.sign` 在工作区边界校验后签发，
 * 随机 24 字节、绑定单个绝对路径、TTL 过期；HTTP 端点只绑 loopback Host
 * （server.ts 的 requestAllowed 已做 Host 白名单）并强制媒体扩展名白名单。
 */
import { randomBytes } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname } from 'node:path'

export const MEDIA_MIME: Readonly<Record<string, string>> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
}

export type MediaKind = 'audio' | 'video'

export function mediaKindForPath(filePath: string): MediaKind | null {
  const mime = MEDIA_MIME[extname(filePath).toLowerCase()]
  if (!mime) return null
  return mime.startsWith('audio/') ? 'audio' : 'video'
}

interface MediaTokenRecord {
  absPath: string
  expiresAt: number
}

export class MediaTokenVault {
  private readonly tokens = new Map<string, MediaTokenRecord>()
  private readonly ttlMs: number
  constructor(ttlMs = 2 * 60 * 60 * 1000) {
    this.ttlMs = ttlMs
  }

  issue(absPath: string): string {
    const token = randomBytes(24).toString('hex')
    this.tokens.set(token, { absPath, expiresAt: Date.now() + this.ttlMs })
    return token
  }

  resolve(token: string): MediaTokenRecord | null {
    if (!token) return null
    const record = this.tokens.get(token)
    if (!record) return null
    if (record.expiresAt <= Date.now()) {
      this.tokens.delete(token)
      return null
    }
    return record
  }
}

/** 解析 bytes=start-end / bytes=-suffix 形式的 Range；非法返回 null。 */
export function parseByteRange(header: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match || size <= 0) return null
  const [, startRaw, endRaw] = match
  if (startRaw === '') {
    // suffix range：最后 N 字节
    const suffix = Number(endRaw)
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(startRaw)
  if (!Number.isFinite(start) || start < 0 || start >= size) return null
  const end = endRaw === '' ? size - 1 : Math.min(Number(endRaw), size - 1)
  if (!Number.isFinite(end) || end < start) return null
  return { start, end }
}

/**
 * 处理 GET /local-media?mtoken=...。任何失败都在本函数内写出响应；
 * 调用方应在 pathname 匹配后直接 return。
 */
export function serveLocalMedia(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  vault: MediaTokenVault,
): void {
  const forbidden = (message: string): void => {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end(message)
  }
  const record = vault.resolve(url.searchParams.get('mtoken') ?? '')
  if (!record) {
    forbidden('forbidden media token')
    return
  }
  const mime = MEDIA_MIME[extname(record.absPath).toLowerCase()]
  if (!mime) {
    res.writeHead(415, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('unsupported media type')
    return
  }
  let size: number
  try {
    size = statSync(record.absPath).size
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('media file missing')
    return
  }

  const baseHeaders: Record<string, string | number> = {
    'content-type': mime,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  }

  const rangeHeader = req.headers.range
  if (rangeHeader) {
    const range = parseByteRange(rangeHeader, size)
    if (!range) {
      res.writeHead(416, { ...baseHeaders, 'content-range': `bytes */${size}` })
      res.end()
      return
    }
    const { start, end } = range
    res.writeHead(206, {
      ...baseHeaders,
      'content-range': `bytes ${start}-${end}/${size}`,
      'content-length': end - start + 1,
    })
    const stream = createReadStream(record.absPath, { start, end })
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
    stream.pipe(res)
    return
  }

  res.writeHead(200, { ...baseHeaders, 'content-length': size })
  const stream = createReadStream(record.absPath)
  stream.on('error', () => {
    if (!res.headersSent) res.writeHead(500)
    res.end()
  })
  stream.pipe(res)
}
