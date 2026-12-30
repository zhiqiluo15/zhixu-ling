import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Files shown per directory listing; larger directories report `truncated`. */
const MAX_ENTRIES = 500
/** Preview reads at most this many bytes from the start of a file. */
export const MAX_PREVIEW_BYTES = 256 * 1024
/** Editor loads and saves at most this many UTF-8 bytes. */
export const MAX_EDIT_BYTES = 2 * 1024 * 1024
/** Inline image preview reads at most this many bytes (matches pasted-image cap). */
export const MAX_IMAGE_PREVIEW_BYTES = 10 * 1024 * 1024

const IMAGE_EXTENSION_MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}
/** Hidden version-control metadata is never listed. */
const HIDDEN_NAMES = new Set(['.git'])
const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
])

export class WorkspaceFilesError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'WorkspaceFilesError'
    this.code = code
  }
}

export interface WorkspaceEntry {
  name: string
  kind: 'dir' | 'file'
}

export interface WorkspaceListing {
  /** Normalized path relative to the workspace root, forward slashes; '' for the root. */
  path: string
  entries: WorkspaceEntry[]
  truncated: boolean
}

export interface WorkspaceFilePreview {
  path: string
  size: number
  mtimeMs: number
  binary: boolean
  truncated: boolean
  text?: string
  /** Present for verified raster images small enough to inline as a data URL. */
  image?: { mediaType: string; dataBase64: string }
  /** D60：音视频只回种类，前端据此走 media.sign 流式播放（不内联字节）。 */
  media?: { kind: 'audio' | 'video' }
}

export interface WorkspaceWriteResult {
  path: string
  size: number
  mtimeMs: number
}

export interface WorkspaceMutationResult {
  path: string
}

export type WorkspaceEntryKind = 'file' | 'directory'

function assertValidSegment(segment: string): void {
  if (!segment) throw new WorkspaceFilesError('invalid_path', '路径层级无效')
  // '.' and '..' are accepted here so path resolution can apply the workspace boundary uniformly.
  if (segment === '.' || segment === '..') return
  if (/[<>:"|?*\u0000-\u001f/\\]/.test(segment)) {
    throw new WorkspaceFilesError('invalid_path', '文件名包含非法字符')
  }
  if (/[ .]$/.test(segment)) {
    throw new WorkspaceFilesError('invalid_path', '文件名不能以空格或点结尾')
  }
  const stem = segment.split('.')[0]?.toUpperCase() ?? ''
  if (WINDOWS_RESERVED_NAMES.has(stem)) {
    throw new WorkspaceFilesError('invalid_path', '该名称是系统保留名称')
  }
  if (segment.length > 255) throw new WorkspaceFilesError('invalid_path', '文件名过长')
}

function normalizeRelative(relPath: string): string {
  if (typeof relPath !== 'string') throw new WorkspaceFilesError('bad_request', 'invalid path')
  if (relPath.length === 0) return ''
  if (relPath.includes('\0')) throw new WorkspaceFilesError('invalid_path', '路径包含非法字符')
  if (isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath) || relPath.startsWith('\\\\')) {
    throw new WorkspaceFilesError('invalid_path', '只支持工作区内的相对路径')
  }
  const normalized = relPath.replaceAll('\\', '/')
  if (normalized.length > 4096) throw new WorkspaceFilesError('invalid_path', '路径过长')
  for (const segment of normalized.split('/')) assertValidSegment(segment)
  return normalized
}

function assertNoSymlinkComponents(root: string, abs: string): void {
  const rel = relative(root, abs)
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return
  let current = root
  for (const segment of rel.split(sep)) {
    current = join(current, segment)
    try {
      if (lstatSync(current).isSymbolicLink()) {
        throw new WorkspaceFilesError('symlink_not_allowed', '不能通过符号链接或目录联接操作工作区外路径')
      }
    } catch (error) {
      if (error instanceof WorkspaceFilesError) throw error
      // A not-yet-existing final component is validated by its parent in earlier iterations.
      return
    }
  }
}

function resolveInsideWorkspace(workspace: string, relPath: string): { abs: string; rel: string } {
  const input = normalizeRelative(relPath)
  const root = resolve(workspace)
  const abs = resolve(root, input || '.')
  const rel = relative(root, abs)
  if (rel === '..' || rel.startsWith('..' + sep) || rel.startsWith('../') || isAbsolute(rel)) {
    throw new WorkspaceFilesError('path_outside_workspace', '路径超出工作区范围')
  }
  assertNoSymlinkComponents(root, abs)
  return { abs, rel: rel === '' ? '' : rel.split(sep).join('/') }
}

function requireNonEmptyPath(relPath: string): string {
  const normalized = normalizeRelative(relPath)
  if (!normalized) throw new WorkspaceFilesError('invalid_path', '缺少文件路径')
  return normalized
}

/** List one directory inside a workspace (non-recursive; the UI expands lazily). */
export function listWorkspaceDirectory(workspace: string, relPath = ''): WorkspaceListing {
  const { abs, rel } = resolveInsideWorkspace(workspace, relPath)
  let info
  try {
    info = statSync(abs)
  } catch {
    throw new WorkspaceFilesError('not_found', `目录不存在：${rel || '.'}`)
  }
  if (!info.isDirectory()) throw new WorkspaceFilesError('not_directory', '不是目录')
  let dirents
  try {
    dirents = readdirSync(abs, { withFileTypes: true })
  } catch {
    throw new WorkspaceFilesError('read_failed', '无法读取目录')
  }
  const entries: WorkspaceEntry[] = []
  for (const dirent of dirents) {
    if (HIDDEN_NAMES.has(dirent.name)) continue
    if (dirent.isDirectory()) entries.push({ name: dirent.name, kind: 'dir' })
    else if (dirent.isFile()) entries.push({ name: dirent.name, kind: 'file' })
    // Symlinks/junctions and special files are skipped so the tree cannot escape the workspace.
  }
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
    return a.name.localeCompare(b.name, 'zh-Hans-CN')
  })
  return {
    path: rel,
    entries: entries.slice(0, MAX_ENTRIES),
    truncated: entries.length > MAX_ENTRIES,
  }
}

function looksBinary(buffer: Buffer): boolean {
  if (buffer.includes(0)) return true
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192))
  if (sample.length === 0) return false
  let suspicious = 0
  for (const byte of sample) {
    if (byte < 7 || (byte > 13 && byte < 32)) suspicious++
  }
  return suspicious / sample.length > 0.1
}

/** Verify raster magic bytes so a renamed script cannot reach the <img> path. */
function sniffImageMediaType(buffer: Buffer): string | null {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return 'image/png'
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg'
  }
  if (buffer.length >= 6 && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) {
    return 'image/gif'
  }
  if (
    buffer.length >= 12
    && buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46
    && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) {
    return 'image/webp'
  }
  // No recognized raster magic: callers fall back to text/binary handling.
  return null
}

/** Read a text preview of one workspace file (first MAX_PREVIEW_BYTES by default). */
export function readWorkspaceFile(
  workspace: string,
  relPath: string,
  options: { full?: boolean } = {},
): WorkspaceFilePreview {
  const normalized = requireNonEmptyPath(relPath)
  const { abs, rel } = resolveInsideWorkspace(workspace, normalized)
  let info
  try {
    info = statSync(abs)
  } catch {
    throw new WorkspaceFilesError('not_found', `文件不存在：${rel}`)
  }
  if (!info.isFile()) throw new WorkspaceFilesError('not_file', '不是文件')
  // Small raster images are inlined as base64 after magic-byte verification;
  // oversized or mismatched-extension files fall through to binary/text handling.
  const claimedImageType = IMAGE_EXTENSION_MEDIA_TYPES[extname(rel).toLowerCase()]
  if (claimedImageType && info.size > 0 && info.size <= MAX_IMAGE_PREVIEW_BYTES) {
    const imageBuffer = readFileSync(abs)
    const mediaType = sniffImageMediaType(imageBuffer)
    if (mediaType) {
      return {
        path: rel,
        size: info.size,
        mtimeMs: info.mtimeMs,
        truncated: false,
        binary: true,
        image: { mediaType, dataBase64: imageBuffer.toString('base64') },
      }
    }
  }
  const maxBytes = options.full ? MAX_EDIT_BYTES : MAX_PREVIEW_BYTES
  if (options.full && info.size > MAX_EDIT_BYTES) {
    throw new WorkspaceFilesError('file_too_large', `文件超过 ${MAX_EDIT_BYTES / 1024 / 1024} MB 编辑上限`)
  }
  const length = Math.min(info.size, maxBytes)
  const buffer = Buffer.allocUnsafe(length)
  let bytesRead = 0
  const fd = openSync(abs, 'r')
  try {
    bytesRead = readSync(fd, buffer, 0, length, 0)
  } finally {
    closeSync(fd)
  }
  const slice = buffer.subarray(0, bytesRead)
  const truncated = info.size > bytesRead
  const base = { path: rel, size: info.size, mtimeMs: info.mtimeMs, truncated }
  // D60：音视频按扩展名优先识别为媒体（不依赖字节密度——真实/夹具音频头都可能缺 NUL），
  // 不内联 base64（可能很大），仅回种类，前端改走 media.sign 流式播放，也不允许当文本编辑。
  const media = mediaPreviewKind(rel)
  if (media) return { ...base, binary: true, media: { kind: media } }
  if (looksBinary(slice)) {
    return { ...base, binary: true }
  }
  return { ...base, binary: false, text: slice.toString('utf8') }
}

/** D60：可在智灵内流式播放的音视频扩展名；与 media-stream.ts 的 MIME 白名单保持一致。 */
export function mediaPreviewKind(relPath: string): 'audio' | 'video' | null {
  const ext = extname(relPath).toLowerCase()
  if (['.mp3', '.wav', '.ogg', '.opus', '.m4a', '.aac', '.flac'].includes(ext)) return 'audio'
  if (['.mp4', '.m4v', '.webm', '.mov', '.mkv'].includes(ext)) return 'video'
  return null
}

/** Resolve an existing workspace file to an absolute path for shell reveal. */
export function resolveWorkspaceFile(workspace: string, relPath: string): string {
  const normalized = requireNonEmptyPath(relPath)
  const { abs } = resolveInsideWorkspace(workspace, normalized)
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw new WorkspaceFilesError('not_found', `文件不存在：${normalized}`)
  }
  return abs
}

/** Atomically save a text file after an optional optimistic-concurrency check. */
export function writeWorkspaceFile(
  workspace: string,
  relPath: string,
  content: unknown,
  options: { expectedMtimeMs?: number } = {},
): WorkspaceWriteResult {
  if (typeof content !== 'string') throw new WorkspaceFilesError('bad_request', '文件内容必须是文本')
  const byteLength = Buffer.byteLength(content, 'utf8')
  if (byteLength > MAX_EDIT_BYTES) {
    throw new WorkspaceFilesError('file_too_large', `内容超过 ${MAX_EDIT_BYTES / 1024 / 1024} MB 上限`)
  }
  const normalized = requireNonEmptyPath(relPath)
  const { abs, rel } = resolveInsideWorkspace(workspace, normalized)
  let info
  try {
    info = statSync(abs)
  } catch {
    throw new WorkspaceFilesError('not_found', `文件不存在：${rel}`)
  }
  if (!info.isFile()) throw new WorkspaceFilesError('not_file', '不是文件')
  if (
    typeof options.expectedMtimeMs === 'number'
    && Number.isFinite(options.expectedMtimeMs)
    && info.mtimeMs !== options.expectedMtimeMs
  ) {
    throw new WorkspaceFilesError('conflict', '文件已被外部修改，请重新打开后再保存')
  }
  const temp = join(dirname(abs), `.${basename(abs)}.${process.pid}.${randomUUID()}.tmp`)
  try {
    writeFileSync(temp, content, 'utf8')
    renameSync(temp, abs)
  } catch (error) {
    try { unlinkSync(temp) } catch {}
    if (error instanceof WorkspaceFilesError) throw error
    throw new WorkspaceFilesError('write_failed', '保存文件失败')
  }
  const after = statSync(abs)
  return { path: rel, size: after.size, mtimeMs: after.mtimeMs }
}

/** Create one empty file or one non-nested directory inside the workspace. */
export function createWorkspaceEntry(
  workspace: string,
  relPath: string,
  kind: WorkspaceEntryKind,
): WorkspaceMutationResult {
  if (kind !== 'file' && kind !== 'directory') {
    throw new WorkspaceFilesError('bad_request', '类型必须是 file 或 directory')
  }
  const normalized = requireNonEmptyPath(relPath)
  const { abs, rel } = resolveInsideWorkspace(workspace, normalized)
  try {
    lstatSync(abs)
    throw new WorkspaceFilesError('already_exists', `已存在：${rel}`)
  } catch (error) {
    if (error instanceof WorkspaceFilesError && error.code === 'already_exists') throw error
  }
  try {
    if (kind === 'file') writeFileSync(abs, '', { flag: 'wx' })
    else mkdirSync(abs, { recursive: false })
  } catch (error) {
    if (error instanceof WorkspaceFilesError) throw error
    throw new WorkspaceFilesError('create_failed', kind === 'file' ? '新建文件失败' : '新建文件夹失败')
  }
  return { path: rel }
}

/** Rename or move one entry to a non-existing destination inside the workspace. */
export function renameWorkspaceEntry(
  workspace: string,
  sourcePath: string,
  destinationPath: string,
): WorkspaceMutationResult {
  const sourceNormalized = requireNonEmptyPath(sourcePath)
  const destinationNormalized = requireNonEmptyPath(destinationPath)
  const source = resolveInsideWorkspace(workspace, sourceNormalized)
  const destination = resolveInsideWorkspace(workspace, destinationNormalized)
  if (source.rel === destination.rel) return { path: destination.rel }
  if (destination.rel === source.rel || destination.rel.startsWith(source.rel + '/')) {
    throw new WorkspaceFilesError('invalid_rename', '不能把文件夹移动到它自身内部')
  }
  try {
    lstatSync(source.abs)
  } catch {
    throw new WorkspaceFilesError('not_found', `文件不存在：${source.rel}`)
  }
  try {
    lstatSync(destination.abs)
    throw new WorkspaceFilesError('already_exists', `目标已存在：${destination.rel}`)
  } catch (error) {
    if (error instanceof WorkspaceFilesError && error.code === 'already_exists') throw error
  }
  try {
    const parentInfo = statSync(dirname(destination.abs))
    if (!parentInfo.isDirectory()) throw new Error('destination parent is not a directory')
    renameSync(source.abs, destination.abs)
  } catch (error) {
    if (error instanceof WorkspaceFilesError) throw error
    throw new WorkspaceFilesError('rename_failed', '重命名失败')
  }
  return { path: destination.rel }
}

function deleteDirectoryRecursive(abs: string): void {
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const child = join(abs, entry.name)
    if (entry.isSymbolicLink()) unlinkSync(child)
    else if (entry.isDirectory()) deleteDirectoryRecursive(child)
    else unlinkSync(child)
  }
  rmdirSync(abs)
}

/** Delete a file, an empty directory, or a directory tree when recursive is enabled. */
export function deleteWorkspaceEntry(
  workspace: string,
  relPath: string,
  options: { recursive?: boolean } = {},
): WorkspaceMutationResult {
  const normalized = requireNonEmptyPath(relPath)
  const { abs, rel } = resolveInsideWorkspace(workspace, normalized)
  let info
  try {
    info = lstatSync(abs)
  } catch {
    throw new WorkspaceFilesError('not_found', `文件不存在：${rel}`)
  }
  if (info.isSymbolicLink()) throw new WorkspaceFilesError('symlink_not_allowed', '不能删除符号链接')
  try {
    if (info.isFile()) {
      unlinkSync(abs)
    } else if (info.isDirectory()) {
      if (options.recursive === true) deleteDirectoryRecursive(abs)
      else if (readdirSync(abs).length > 0) throw new WorkspaceFilesError('directory_not_empty', '文件夹不是空的')
      else rmdirSync(abs)
    } else {
      throw new WorkspaceFilesError('unsupported_type', '只支持删除文件或文件夹')
    }
  } catch (error) {
    if (error instanceof WorkspaceFilesError) throw error
    throw new WorkspaceFilesError('delete_failed', '删除失败')
  }
  return { path: rel }
}
