/**
 * Validation of user-supplied prompt images before they cross the ACP boundary.
 *
 * The upstream adapter re-validates every block, so this layer only rejects what
 * would fail there anyway — unsupported media types, non-canonical base64 and
 * payloads beyond the transport budget — and keeps the failure message local.
 */

/** Raster formats the upstream ACP adapter admits. */
const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/**
 * Base64 alphabet with at most two trailing padding characters.
 *
 * The upstream adapter's canonical-base64 pattern nests a `{4}` repetition inside
 * a group repetition, which overflows the regex stack on payloads above roughly
 * 3 MiB, so shape and canonicality are checked separately here: this pattern only
 * rejects characters outside the alphabet, and a decode/re-encode round trip
 * decides canonical form.
 */
const BASE64_SHAPE = /^[A-Za-z0-9+/]+={0,2}$/

/** Decoded-byte ceiling of one image. */
export const MAX_PROMPT_IMAGE_BYTES = 10 * 1024 * 1024

/** Encoded-length ceiling, checked before any pattern runs on the payload. */
const MAX_PROMPT_IMAGE_BASE64_LENGTH = Math.ceil(MAX_PROMPT_IMAGE_BYTES / 3) * 4

/** Image count ceiling of one prompt. */
export const MAX_PROMPT_IMAGES = 8

/** One validated image block ready for the ACP prompt. */
export interface PromptImage {
  mediaType: string
  /** Canonical base64 payload without a `data:` prefix. */
  data: string
}

/** Validated images, or the reason the request must be refused. */
export type PromptImageValidation =
  | { ok: true; images: PromptImage[] }
  | { ok: false; message: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate untrusted prompt images.
 * @param value - raw `images` field of a `session.prompt` message.
 * @returns the validated blocks, or the refusal message.
 */
export function normalizePromptImages(value: unknown): PromptImageValidation {
  if (value === undefined || value === null) return { ok: true, images: [] }
  if (!Array.isArray(value)) return { ok: false, message: 'prompt images must be an array' }
  if (value.length > MAX_PROMPT_IMAGES) {
    return { ok: false, message: `prompt images are too many (limit ${MAX_PROMPT_IMAGES})` }
  }
  const images: PromptImage[] = []
  for (const entry of value) {
    if (!isRecord(entry)) return { ok: false, message: 'prompt image entries must be objects' }
    const mediaType = entry.mediaType
    if (typeof mediaType !== 'string' || !IMAGE_MEDIA_TYPES.has(mediaType)) {
      return { ok: false, message: `unsupported image media type: ${String(mediaType)}` }
    }
    const data = entry.data
    if (typeof data !== 'string' || data.length === 0) {
      return { ok: false, message: 'image data must be canonical base64' }
    }
    if (data.length > MAX_PROMPT_IMAGE_BASE64_LENGTH) {
      return { ok: false, message: `image is too large (limit ${MAX_PROMPT_IMAGE_BYTES} bytes)` }
    }
    if (!BASE64_SHAPE.test(data)) {
      return { ok: false, message: 'image data must be canonical base64' }
    }
    const bytes = Buffer.from(data, 'base64')
    if (bytes.toString('base64') !== data) {
      return { ok: false, message: 'image data must be canonical base64' }
    }
    if (bytes.byteLength > MAX_PROMPT_IMAGE_BYTES) {
      return { ok: false, message: `image is too large (limit ${MAX_PROMPT_IMAGE_BYTES} bytes)` }
    }
    images.push({ mediaType, data })
  }
  return { ok: true, images }
}

/**
 * Rewrite an upstream image-modality refusal into a local message.
 * @param message - upstream failure text.
 * @returns the localized hint, or the original message for other failures.
 */
export function translateImageRejection(message: string): string {
  const match = /model "([^"]+)" does not declare image input/.exec(message)
  if (match === null) return message
  return `当前模型 ${match[1]} 不支持图片输入。请移除图片后重发，或切换到支持视觉输入的模型。`
}
