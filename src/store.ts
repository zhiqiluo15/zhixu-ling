import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ConfigOption, StoredEvent } from './protocol.ts'

export interface SessionMeta {
  id: string
  workspace: string
  title: string
  /** Missing on metas created before 2026-12-24; treated as 'auto'. */
  titleSource?: 'auto' | 'user'
  createdAt: number
  updatedAt: number
  upstreamSessionId: string | null
  configOptions: ConfigOption[]
  needsSummary: boolean
  closed: boolean
}

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** Raw wire logs are debug-only and hold every prompt/tool output in clear text, so they are capped. */
const RAW_MAX_BYTES = 8 * 1024 * 1024
const RAW_ROTATIONS = 2

/** Append-only JSONL persistence for shell transcripts and raw upstream wire logs. */
export class SessionStore {
  private readonly sessionsRoot: string
  private readonly rawMaxBytes: number
  private readonly rawRotations: number

  constructor(dataDir: string, options: { rawMaxBytes?: number; rawRotations?: number } = {}) {
    this.sessionsRoot = join(dataDir, 'sessions')
    this.rawMaxBytes = options.rawMaxBytes ?? RAW_MAX_BYTES
    this.rawRotations = options.rawRotations ?? RAW_ROTATIONS
    mkdirSync(this.sessionsRoot, { recursive: true })
  }

  private dir(id: string): string {
    if (!ID_PATTERN.test(id)) throw new Error(`invalid session id: ${id}`)
    return join(this.sessionsRoot, id)
  }

  create(workspace: string): SessionMeta {
    const now = Date.now()
    const meta: SessionMeta = {
      id: randomUUID(),
      workspace,
      title: '',
      createdAt: now,
      updatedAt: now,
      upstreamSessionId: null,
      configOptions: [],
      needsSummary: false,
      closed: false,
    }
    mkdirSync(this.dir(meta.id), { recursive: true })
    this.saveMeta(meta)
    return meta
  }

  saveMeta(meta: SessionMeta): void {
    const dir = this.dir(meta.id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2))
  }

  readMeta(id: string): SessionMeta | null {
    let dir: string
    try {
      dir = this.dir(id)
    } catch {
      return null
    }
    const path = join(dir, 'meta.json')
    if (!existsSync(path)) return null
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as SessionMeta
    } catch {
      return null
    }
  }

  listMetas(): SessionMeta[] {
    const metas: SessionMeta[] = []
    for (const entry of readdirSync(this.sessionsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const meta = this.readMeta(entry.name)
      if (meta) metas.push(meta)
    }
    metas.sort((a, b) => b.updatedAt - a.updatedAt)
    return metas
  }

  readEvents(id: string): StoredEvent[] {
    const path = join(this.dir(id), 'events.jsonl')
    if (!existsSync(path)) return []
    const events: StoredEvent[] = []
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        events.push(JSON.parse(line) as StoredEvent)
      } catch {
        // A torn trailing line from a crash is skipped; earlier lines stay usable.
      }
    }
    return events
  }

  appendEvent(id: string, entry: StoredEvent): void {
    appendFileSync(join(this.dir(id), 'events.jsonl'), JSON.stringify(entry) + '\n')
  }

  appendRaw(id: string, dir: 'c2s' | 's2c' | 'proc', msg: unknown): void {
    const path = join(this.dir(id), 'raw.jsonl')
    const line = JSON.stringify({ ts: Date.now(), dir, msg }) + '\n'
    try {
      const size = existsSync(path) ? statSync(path).size : 0
      if (size > 0 && size + Buffer.byteLength(line) > this.rawMaxBytes) this.rotateRaw(path)
    } catch {
      // Size probing must never break a live turn; the append below still runs.
    }
    appendFileSync(path, line)
  }

  private rotateRaw(path: string): void {
    for (let index = this.rawRotations - 1; index >= 1; index--) {
      const from = `${path}.${index}`
      if (!existsSync(from)) continue
      const to = `${path}.${index + 1}`
      rmSync(to, { force: true })
      renameSync(from, to)
    }
    rmSync(`${path}.1`, { force: true })
    renameSync(path, `${path}.1`)
  }

  delete(id: string): void {
    rmSync(this.dir(id), { recursive: true, force: true })
  }
}
