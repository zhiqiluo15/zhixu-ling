import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { claimedConfigKeys, validateFeatureConfig, type LingFeature } from './features.ts'
import { removeLegacyIdentityBlock } from './identity.ts'
import { loadPricingConfig, type PricingTable } from './usage.ts'
import { APP_ROOT } from './version.ts'
import { DEFAULT_EMBEDDING_MODEL, DEFAULT_OLLAMA_BASE_URL } from './embeddings.ts'
import { normalizeMcpServers, type McpServerDeclaration } from './mcp.ts'
import { resolveSpeechModelDir } from './speech.ts'
import { TTS_DEFAULT_VOICE, isSupportedTtsVoice } from './tts.ts'

/** 知识库辅助生成（沉淀/知识库问答）默认的本机 Ollama 模型 tag；与语义向量层共用同一个 Ollama 地址。 */
export const DEFAULT_KNOWLEDGE_LOCAL_MODEL = 'qwen3.5:4b'

/** Application/code root (repo or install dir): src/, web/, desktop/. */
export const ROOT = APP_ROOT
export { resolveAppVersion } from './version.ts'

const USER_ROOT_NAME = 'zhixu-ling'

/**
 * Per-user root holding config.json + data/. Defaults to %LOCALAPPDATA%\zhixu-ling
 * (or ~/AppData/Local/zhixu-ling); `ZHIXU_LING_ROOT` overrides it explicitly.
 */
export function defaultUserRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.ZHIXU_LING_ROOT?.trim()
  if (explicit) return resolve(explicit)
  const local = env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local')
  return join(local, USER_ROOT_NAME)
}

export interface LegacyMigration {
  migrated: boolean
  from: string
  to: string
  items: string[]
}

/**
 * One-time copy of legacy repo-root config.json/data into the per-user root.
 * Copies instead of moving so the old directory remains as a backup; never overwrites an
 * already-initialized user root (config.json or data present).
 */
export function migrateLegacyUserData(userRoot: string, legacyRoot: string = ROOT): LegacyMigration {
  const result: LegacyMigration = { migrated: false, from: legacyRoot, to: userRoot, items: [] }
  if (resolve(userRoot) === resolve(legacyRoot)) return result
  const targetConfig = join(userRoot, 'config.json')
  const targetData = join(userRoot, 'data')
  if (existsSync(targetConfig) || existsSync(targetData)) return result
  const legacyConfig = join(legacyRoot, 'config.json')
  const legacyData = join(legacyRoot, 'data')
  if (!existsSync(legacyConfig) && !existsSync(legacyData)) return result
  mkdirSync(userRoot, { recursive: true })
  const created: string[] = []
  try {
    if (existsSync(legacyConfig)) {
      cpSync(legacyConfig, targetConfig)
      created.push(targetConfig)
      result.items.push('config.json')
    }
    if (existsSync(legacyData)) {
      cpSync(legacyData, targetData, { recursive: true })
      created.push(targetData)
      result.items.push('data')
    }
    writeFileSync(
      join(userRoot, '.legacy-migration.json'),
      JSON.stringify({ migratedAt: new Date().toISOString(), from: legacyRoot, items: result.items }, null, 2) + '\n',
      'utf8',
    )
    result.migrated = true
  } catch (error) {
    for (const item of created) {
      try {
        rmSync(item, { recursive: true, force: true })
      } catch {
        // best effort rollback of a partially copied migration
      }
    }
    throw error
  }
  return result
}

/** Default config path for a non-explicit launch (gateway main): <userRoot>/config.json. */
export function resolveUserConfigPath(env: NodeJS.ProcessEnv = process.env): {
  userRoot: string
  configPath: string
} {
  const userRoot = defaultUserRoot(env)
  const explicitConfig = env.ZHIXU_LING_CONFIG?.trim()
  return { userRoot, configPath: explicitConfig ? resolve(explicitConfig) : join(userRoot, 'config.json') }
}

export interface DshPin {
  /** Pinned upstream version; when set, the gateway refuses a mismatched install. */
  version?: string
  /** 智序入口的绝对路径（如 zhixu/cli/bin/zhixu.mjs）。 */
  bin: string
}

/** DSH sandbox/approval preset; `danger-full-access` is the highest permission level. */
export type PermissionMode = 'read-only' | 'workspace-write' | 'danger-full-access'
const PERMISSION_MODES: readonly PermissionMode[] = ['read-only', 'workspace-write', 'danger-full-access']

/**
 * Raw wire log (`raw.jsonl`) policy. It holds every prompt/tool output in clear text, so it is
 * off by default: `errors` keeps only process diagnostics and JSON-RPC/unparsed errors, `full`
 * records the whole wire traffic for debugging.
 */
export type RawLogMode = 'off' | 'errors' | 'full'
const RAW_LOG_MODES: readonly RawLogMode[] = ['off', 'errors', 'full']

export interface GatewayConfig {
  host: string
  port: number
  token: string
  /** Explicit origin allow-list; when omitted the server derives it from the bound port. */
  allowedOrigins?: string[]
  dsh: DshPin
  /** 智序进程使用的隔离 DSH_HOME（沿用智序底座的环境变量名）；未设则沿用 ~/.dsh。 */
  dshHome?: string
  /** DSH sandbox/approval preset applied to upstream sessions via DSH_PERMISSION_MODE. */
  permissionMode: PermissionMode
  /** Raw wire log policy; defaults to `off` so clear-text prompts are not duplicated on disk. */
  rawLog: RawLogMode
  /** 注入内置身份卡（经宿主槽位合同 data/host-prompt.json 交给智序；不写任何 AGENTS.md）。 */
  identity: boolean
  /** 智序用户白名单覆盖文件（config.json 的 userPromptFile，相对路径相对配置目录）。 */
  userPromptFile?: string
  /** 智序组织策略文件（config.json 的 orgPolicyFile，相对路径相对配置目录）。 */
  orgPolicyFile?: string
  /** 可选特性（src/features/*）认领的配置值；没有特性时为空对象。 */
  featureValues: Record<string, unknown>
  /** 只读更新检查；enabled=false 或 url 为空时不发请求。 */
  /** 只读更新检查；enabled=false 或 url 为空时不发请求。 */
  updates: { enabled: boolean; url: string; releasePage: string }
  /** Path of the config.json this gateway was loaded from; UI settings write back here. */
  configPath: string
  dataDir: string
  /** 解析后的用户导出目录（config.json 的 exportDir）；未配置时为 undefined，运行时回退 <dataRoot>/exports。 */
  exportDir?: string
  /** 只读笔记 vault 根目录（config.json 的 knowledgeVaultDir）；默认 <configDir>/vault。 */
  knowledgeVaultDir: string
  /** 本地语义向量层配置；enabled=false 时不创建 provider，检索保持纯关键词。 */
  knowledgeEmbeddings: { enabled: boolean; baseUrl: string; model: string }
  /** 每轮对话正常结束后自动提炼该会话为「对话沉淀」笔记（默认 false；自动云调用有成本）。 */
  knowledgeAutoDistill: boolean
  /** ask 云回答是否包含应用自动生成的沉淀笔记（默认 false：防摘要回声与重复转述；高级配置，无 UI 开关）。 */
  knowledgeAskIncludeDistilled: boolean
  /** 沉淀/知识库问答的生成模型是否走本机 Ollama（默认 false：用云端 DeepSeek，零本机显存占用）。 */
  knowledgeLocalGeneration: boolean
  /** 本机生成模型 tag（knowledgeLocalGeneration=true 时生效，默认 qwen3.5:4b；复用 knowledgeEmbeddings.baseUrl）。 */
  knowledgeLocalModel: string
  approvalTimeoutMs: number
  idleTimeoutMs: number
  promptTimeoutMs: number
  requestTimeoutMs: number
  maxWsPayloadBytes: number
  /** Upper bound on events kept in memory per session; older ones stay on disk. */
  maxEventsInMemory: number
  /** 外部价格表 JSON（默认 <程序根>/pricing.json，可用 config.json 的 pricingPath 覆盖）。 */
  pricingPath: string
  /** 解析后的价格与峰谷规则；按调用时间选择 effectiveFrom 生效条目。 */
  pricing: PricingTable
  /** Legacy dev .env (repo parent) used only as a fallback when no user credential exists. */
  dotenvPath: string
  /** Per-user credential file (dataDir/credentials.env), preferred over the legacy dev .env. */
  credentialsPath: string
  /** Extra environment variables merged into upstream processes (tests use this). */
  upstreamEnv?: Record<string, string>
  /** 透传给 ACP session/new|resume 的通用 MCP Server 声明（默认 []；校验/归一化见 src/mcp.ts）。 */
  mcpServers: McpServerDeclaration[]
  /** 本地语音识别模型目录（config.json 的 speechModelDir；相对路径相对配置目录，默认 <configDir>/models/asr/<SenseVoice 模型名>）。 */
  speechModelDir: string
  /** 对话朗读音色（D63，Edge 神经语音；默认云健 zh-CN-YunjianNeural）。 */
  ttsVoice: string
  /** 收到回复后自动朗读（默认 false；由设置页或 tts.configure 修改）。 */
  ttsAutoRead: boolean
}

interface RawConfigFile {
  host?: string
  port?: number
  token?: string
  allowedOrigins?: string[]
  dsh?: DshPin
  dshHome?: string
  permissionMode?: string
  rawLog?: string
  identity?: boolean
  userPromptFile?: string
  orgPolicyFile?: string
  updates?: { enabled?: boolean; url?: string; releasePage?: string }
  dataDir?: string
  /** 用户在设置里选择的 Markdown 导出目录；相对路径相对 config.json 目录解析。 */
  exportDir?: string
  /** 只读笔记文件夹；相对路径相对 config.json 目录解析，默认 vault。 */
  knowledgeVaultDir?: string
  knowledgeEmbeddings?: { enabled?: boolean; baseUrl?: string; model?: string }
  knowledgeAutoDistill?: boolean
  knowledgeAskIncludeDistilled?: boolean
  knowledgeLocalGeneration?: boolean
  knowledgeLocalModel?: string
  credentialsPath?: string
  dotenvPath?: string
  pricingPath?: string
  approvalTimeoutMs?: number
  idleTimeoutMs?: number
  promptTimeoutMs?: number
  requestTimeoutMs?: number
  maxWsPayloadBytes?: number
  maxEventsInMemory?: number
  mcpServers?: unknown
  speechModelDir?: string
  ttsVoice?: string
  ttsAutoRead?: boolean
}

const CONFIG_KEYS = new Set([
  'host', 'port', 'token', 'allowedOrigins', 'dsh', 'dshHome', 'permissionMode', 'rawLog', 'exportDir',
  'identity', 'userPromptFile', 'orgPolicyFile', 'updates', 'dataDir', 'credentialsPath', 'dotenvPath', 'pricingPath', 'approvalTimeoutMs', 'idleTimeoutMs',
  'promptTimeoutMs', 'requestTimeoutMs', 'maxWsPayloadBytes', 'maxEventsInMemory',
  'knowledgeVaultDir', 'knowledgeEmbeddings', 'knowledgeAutoDistill', 'knowledgeAskIncludeDistilled',
  'knowledgeLocalGeneration', 'knowledgeLocalModel',
  'mcpServers', 'speechModelDir', 'ttsVoice', 'ttsAutoRead',
])

function failConfig(key: string, expected: string, value: unknown): never {
  throw new Error(`invalid config ${key}: expected ${expected}, got ${JSON.stringify(value)}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** Validate config.json fields before use so a bad edit fails loudly instead of silently misbehaving. */
function validateRawConfig(file: RawConfigFile, path: string, features: readonly LingFeature[]): void {
  const claimed = claimedConfigKeys(features)
  for (const key of Object.keys(file)) {
    if (!CONFIG_KEYS.has(key) && !claimed.has(key)) {
      console.error(`[zhixu-ling] ignoring unknown config key in ${path}: ${key}`)
    }
  }
  const f = file as Record<string, unknown>
  if (f.host !== undefined && (typeof f.host !== 'string' || !f.host.trim())) failConfig('host', 'non-empty string', f.host)
  if (f.port !== undefined && (typeof f.port !== 'number' || !Number.isInteger(f.port) || f.port < 0 || f.port > 65535)) {
    failConfig('port', 'integer 0-65535', f.port)
  }
  if (f.token !== undefined && (typeof f.token !== 'string' || !f.token.trim())) failConfig('token', 'non-empty string', f.token)
  if (f.allowedOrigins !== undefined) {
    if (!Array.isArray(f.allowedOrigins) || f.allowedOrigins.some(origin => typeof origin !== 'string' || !origin.trim())) {
      failConfig('allowedOrigins', 'array of non-empty strings', f.allowedOrigins)
    }
  }
  if (f.dsh !== undefined) {
    if (!isRecord(f.dsh) || typeof f.dsh.bin !== 'string' || !f.dsh.bin.trim()) {
      failConfig('dsh.bin', 'non-empty string', isRecord(f.dsh) ? f.dsh.bin : f.dsh)
    }
    if (f.dsh.version !== undefined && (typeof f.dsh.version !== 'string' || !f.dsh.version.trim())) {
      failConfig('dsh.version', 'non-empty string', f.dsh.version)
    }
  }
  if (f.updates !== undefined) {
    if (!isRecord(f.updates)) failConfig('updates', 'object', f.updates)
    if (f.updates.enabled !== undefined && typeof f.updates.enabled !== 'boolean') {
      failConfig('updates.enabled', 'boolean', f.updates.enabled)
    }
    for (const key of ['url', 'releasePage'] as const) {
      const value = f.updates[key]
      if (value !== undefined && (typeof value !== 'string' || (value.trim() && !/^https:\/\//i.test(value.trim())))) {
        failConfig(`updates.${key}`, 'empty string or https URL', value)
      }
    }
  }
  for (const key of ['dshHome', 'dataDir', 'credentialsPath', 'dotenvPath', 'pricingPath', 'userPromptFile', 'orgPolicyFile', 'knowledgeVaultDir', 'speechModelDir'] as const) {
    if (f[key] !== undefined && (typeof f[key] !== 'string' || !f[key].trim())) failConfig(key, 'non-empty string', f[key])
  }
  if (f.ttsVoice !== undefined) {
    if (typeof f.ttsVoice !== 'string' || !isSupportedTtsVoice(f.ttsVoice.trim())) {
      failConfig('ttsVoice', 'supported voice id (zh-CN-YunjianNeural / zh-CN-YunxiNeural)', f.ttsVoice)
    }
  }
  if (f.ttsAutoRead !== undefined && typeof f.ttsAutoRead !== 'boolean') {
    failConfig('ttsAutoRead', 'boolean', f.ttsAutoRead)
  }
  if (f.knowledgeEmbeddings !== undefined) {
    if (!isRecord(f.knowledgeEmbeddings)) failConfig('knowledgeEmbeddings', 'object', f.knowledgeEmbeddings)
    const emb = f.knowledgeEmbeddings as Record<string, unknown>
    if (emb.enabled !== undefined && typeof emb.enabled !== 'boolean') {
      failConfig('knowledgeEmbeddings.enabled', 'boolean', emb.enabled)
    }
    for (const key of ['baseUrl', 'model'] as const) {
      if (emb[key] !== undefined && (typeof emb[key] !== 'string' || !emb[key].trim())) {
        failConfig(`knowledgeEmbeddings.${key}`, 'non-empty string', emb[key])
      }
    }
  }
  for (const key of ['knowledgeAutoDistill', 'knowledgeAskIncludeDistilled', 'knowledgeLocalGeneration'] as const) {
    if (f[key] !== undefined && typeof f[key] !== 'boolean') failConfig(key, 'boolean', f[key])
  }
  // Ollama-style tags: qwen3.5:4b, qwen2.5:7b-instruct-q4_K_M, hf.co/org/model:tag.
  if (
    f.knowledgeLocalModel !== undefined
    && (typeof f.knowledgeLocalModel !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/.test(f.knowledgeLocalModel.trim()))
  ) {
    failConfig('knowledgeLocalModel', 'model tag like qwen3.5:4b', f.knowledgeLocalModel)
  }
  validateFeatureConfig(features, f, path)
  for (const key of ['approvalTimeoutMs', 'promptTimeoutMs', 'requestTimeoutMs', 'maxWsPayloadBytes'] as const) {
    if (f[key] !== undefined && !isPositiveNumber(f[key])) failConfig(key, 'positive number', f[key])
  }
  if (f.idleTimeoutMs !== undefined && (typeof f.idleTimeoutMs !== 'number' || !Number.isFinite(f.idleTimeoutMs))) {
    failConfig('idleTimeoutMs', 'finite number', f.idleTimeoutMs)
  }
  if (f.maxEventsInMemory !== undefined && (typeof f.maxEventsInMemory !== 'number' || !Number.isInteger(f.maxEventsInMemory) || f.maxEventsInMemory < 1)) {
    failConfig('maxEventsInMemory', 'positive integer', f.maxEventsInMemory)
  }
}

function readRawJsonObject(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {}
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(`无法读取配置文件 ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!text.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`配置文件不是合法 JSON（${path}）: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isRecord(parsed)) throw new Error(`配置文件根必须为 JSON 对象（${path}）`)
  return parsed
}

function readJsonFile(path: string, features: readonly LingFeature[]): RawConfigFile {
  const file = readRawJsonObject(path) as RawConfigFile
  validateRawConfig(file, path, features)
  return file
}

function ensureToken(dataDir: string): string {
  const tokenPath = join(dataDir, 'token')
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, 'utf8').trim()
    if (existing) return existing
  }
  mkdirSync(dataDir, { recursive: true })
  const token = randomBytes(32).toString('hex')
  writeFileSync(tokenPath, token + '\n', { mode: 0o600 })
  return token
}

/** Replace the gateway token on disk; callers must drop live sessions so the old token stops working. */
export function rotateToken(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true })
  const token = randomBytes(32).toString('hex')
  writeFileSync(join(dataDir, 'token'), token + '\n', { mode: 0o600 })
  return token
}

/** 智序 acp profile 的判据：package.json 的 bundle 清单含 `@zhixu/harness-acp`。 */
export function isZhixuProfile(profileDir: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as {
      dsh?: { profile?: { bundles?: unknown } }
    }
    const bundles = manifest?.dsh?.profile?.bundles
    return Array.isArray(bundles) && bundles.includes('@zhixu/harness-acp')
  } catch {
    return false
  }
}

/**
 * Prepare an isolated DSH_HOME so upstream sessions never touch the user's global ~/.dsh.
 * 智灵只接智序：`acp` profile 必须由智序自己的 `--dump-config` 生成（bundle 清单含
 * `@zhixu/harness-acp`），绝不复制 `~/.dsh` 的模板——那可能是 DSH 的 profile，智序装配不了。
 * home 级 `cordis.patch.yml`（若有）照常复制；旧版写进 AGENTS.md 的受管身份块会被清理。
 */
export function prepareDshHome(dshHome: string, dshBin?: string): void {
  mkdirSync(dshHome, { recursive: true })
  const targetProfile = join(dshHome, 'profiles', 'acp')
  const manifest = join(targetProfile, 'cordis.yml')
  if (existsSync(manifest) && !isZhixuProfile(targetProfile)) {
    rmSync(targetProfile, { recursive: true, force: true })
  }
  if (!existsSync(manifest)) {
    if (dshBin && existsSync(dshBin)) {
      // --dump-config initializes the shipped profile template under DSH_HOME before printing.
      const init = spawnSync(process.execPath, [dshBin, '--profile', 'acp', '--dump-config'], {
        env: { ...process.env, DSH_HOME: dshHome },
        encoding: 'utf8',
        windowsHide: true,
        timeout: 120_000,
      })
      if (!existsSync(manifest) || !isZhixuProfile(targetProfile)) {
        const detail = `${init.stderr ?? ''}${init.stdout ?? ''}`.trim().slice(-400)
        throw new Error(
          `isolated DSH_HOME profile setup failed: ${dshBin} did not create a 智序 acp profile at ${manifest}` +
            `${detail ? ` (${detail})` : ''}`,
        )
      }
    } else {
      throw new Error(
        `isolated DSH_HOME missing 智序 profile: set config.json dsh.bin to the 智序 entry (node scripts/setup.mjs --check verifies it)`,
      )
    }
  }
  const sourcePatch = join(homedir(), '.dsh', 'cordis.patch.yml')
  const targetPatch = join(dshHome, 'cordis.patch.yml')
  if (existsSync(sourcePatch) && !existsSync(targetPatch)) {
    cpSync(sourcePatch, targetPatch)
  }
  // 升级清理：旧版曾把内置身份写进用户全局 AGENTS.md；现在内置身份改走系统提示 overlay，用户文件归还用户。
  removeLegacyIdentityBlock(dshHome)
}

/**
 * `features` 是必传参数：漏传在类型上必须报错，而不是悄悄退化成“零特性”
 * （2026-12-23 冒烟脚本漏传曾把智序 profile 装成 DSH 模板）。入口统一先 `await loadFeatures()`，
 * 再把同一份 features 同时交给 `loadConfig` 与 `createGateway`。
 */
export function loadConfig(
  overrides: Partial<GatewayConfig> & Record<string, unknown>,
  configPath: string,
  features: readonly LingFeature[],
): GatewayConfig {
  const file = readJsonFile(configPath, features)
  const configDir = dirname(resolve(configPath))
  const mcpServers = normalizeMcpServers(file.mcpServers, configDir)
  const dataDir = resolve(
    configDir,
    overrides.dataDir ?? file.dataDir ?? process.env.ZHIXU_LING_DATA_DIR ?? 'data',
  )
  mkdirSync(dataDir, { recursive: true })

  const token =
    overrides.token ??
    file.token ??
    process.env.ZHIXU_LING_TOKEN ??
    ensureToken(dataDir)

  // Explicit env wins over config.json so another machine or install can be pointed at without
  // editing the file; the version pin is kept unless DSH_VERSION overrides it, so a mismatched
  // install still fails loudly in verifyDshPin instead of silently drifting.
  // 智灵只接智序：不再有“默认指向某个 DSH 安装”的兜底，dsh.bin 未配置时启动会话会明确报错。
  const envBin = process.env.DSH_BIN?.trim()
  const rawDsh: DshPin = overrides.dsh ??
    (envBin
      ? { version: process.env.DSH_VERSION ?? file.dsh?.version, bin: envBin }
      : file.dsh ?? { version: process.env.DSH_VERSION, bin: '' })
  // Relative bin paths in templates are relative to the app root, not the session workspace.
  const dsh: DshPin = {
    ...rawDsh,
    bin: isAbsolute(rawDsh.bin) ? rawDsh.bin : resolve(ROOT, rawDsh.bin),
  }

  const rawDshHome = overrides.dshHome ?? file.dshHome ?? process.env.DSH_HOME
  const dshHome = rawDshHome
    ? isAbsolute(rawDshHome)
      ? rawDshHome
      : resolve(configDir, rawDshHome)
    : undefined
  if (dshHome) prepareDshHome(dshHome, dsh.bin)

  const rawPermissionMode =
    overrides.permissionMode ?? process.env.DSH_PERMISSION_MODE ?? file.permissionMode ?? 'workspace-write'
  if (!PERMISSION_MODES.includes(rawPermissionMode as PermissionMode)) {
    throw new Error(`invalid permissionMode: ${rawPermissionMode} (expected ${PERMISSION_MODES.join(' | ')})`)
  }
  const permissionMode = rawPermissionMode as PermissionMode

  const rawRawLog = overrides.rawLog ?? process.env.ZHIXU_LING_RAW_LOG ?? file.rawLog ?? 'off'
  if (!RAW_LOG_MODES.includes(rawRawLog as RawLogMode)) {
    throw new Error(`invalid rawLog: ${rawRawLog} (expected ${RAW_LOG_MODES.join(' | ')})`)
  }
  const rawLog = rawRawLog as RawLogMode

  const identity = overrides.identity ?? file.identity ?? true
  if (typeof identity !== 'boolean') {
    throw new Error(`invalid identity: ${String(identity)} (expected true | false)`)
  }

  const featureValues: Record<string, unknown> = {}
  for (const feature of features) {
    const resolved = feature.config?.resolve?.({
      file: file as unknown as Record<string, unknown>,
      overrides: overrides as Record<string, unknown>,
    })
    if (resolved) Object.assign(featureValues, resolved)
  }

  const resolvePromptFile = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    return trimmed ? resolve(configDir, trimmed) : undefined
  }
  const userPromptFile = resolvePromptFile(overrides.userPromptFile ?? file.userPromptFile)
  const orgPolicyFile = resolvePromptFile(overrides.orgPolicyFile ?? file.orgPolicyFile)

  const updateFile = file.updates ?? {}
  const updates = overrides.updates ?? {
    enabled: updateFile.enabled ?? true,
    url: updateFile.url?.trim() ?? '',
    releasePage: updateFile.releasePage?.trim() ?? '',
  }

  const rawExportDir = overrides.exportDir ?? file.exportDir
  const exportDir = typeof rawExportDir === 'string' && rawExportDir.trim()
    ? (isAbsolute(rawExportDir.trim()) ? rawExportDir.trim() : resolve(configDir, rawExportDir.trim()))
    : undefined

  // 只读笔记 vault：默认 <configDir>/vault（真机 config.json 在用户根，vault 与 data/ 平级）。
  const rawVaultDir = overrides.knowledgeVaultDir ?? file.knowledgeVaultDir ?? 'vault'
  const knowledgeVaultDir = isAbsolute(rawVaultDir.trim()) ? rawVaultDir.trim() : resolve(configDir, rawVaultDir.trim())

  const embeddingFile = file.knowledgeEmbeddings ?? {}
  const embeddingOverrides = (overrides as Record<string, unknown>).knowledgeEmbeddings as
    | Partial<GatewayConfig['knowledgeEmbeddings']>
    | undefined
  const knowledgeEmbeddings: GatewayConfig['knowledgeEmbeddings'] = {
    enabled: embeddingOverrides?.enabled ?? embeddingFile.enabled ?? true,
    baseUrl: embeddingOverrides?.baseUrl?.trim() || embeddingFile.baseUrl?.trim() || DEFAULT_OLLAMA_BASE_URL,
    model: embeddingOverrides?.model?.trim() || embeddingFile.model?.trim() || DEFAULT_EMBEDDING_MODEL,
  }

  const pricingPath =
    overrides.pricingPath ?? (file.pricingPath ? resolve(configDir, file.pricingPath) : join(ROOT, 'pricing.json'))
  const pricing = overrides.pricing ?? loadPricingConfig(pricingPath)

  return {
    host: overrides.host ?? file.host ?? process.env.ZHIXU_LING_HOST ?? '127.0.0.1',
    port: overrides.port ?? file.port ?? Number(process.env.ZHIXU_LING_PORT ?? 8787),
    token,
    allowedOrigins: overrides.allowedOrigins ?? file.allowedOrigins,
    dsh,
    dshHome,
    permissionMode,
    rawLog,
    identity,
    ...(userPromptFile === undefined ? {} : { userPromptFile }),
    ...(orgPolicyFile === undefined ? {} : { orgPolicyFile }),
    featureValues,
    updates,
    configPath,
    dataDir,
    ...(exportDir ? { exportDir } : {}),
    knowledgeVaultDir,
    knowledgeEmbeddings,
    knowledgeAutoDistill: overrides.knowledgeAutoDistill ?? file.knowledgeAutoDistill ?? false,
    knowledgeAskIncludeDistilled:
      overrides.knowledgeAskIncludeDistilled ?? file.knowledgeAskIncludeDistilled ?? false,
    knowledgeLocalGeneration:
      overrides.knowledgeLocalGeneration ?? file.knowledgeLocalGeneration ?? false,
    knowledgeLocalModel:
      overrides.knowledgeLocalModel?.trim()
      || file.knowledgeLocalModel?.trim()
      || DEFAULT_KNOWLEDGE_LOCAL_MODEL,
    approvalTimeoutMs: overrides.approvalTimeoutMs ?? file.approvalTimeoutMs ?? 60_000,
    idleTimeoutMs: overrides.idleTimeoutMs ?? file.idleTimeoutMs ?? 10 * 60_000,
    promptTimeoutMs: overrides.promptTimeoutMs ?? file.promptTimeoutMs ?? 15 * 60_000,
    requestTimeoutMs: overrides.requestTimeoutMs ?? file.requestTimeoutMs ?? 60_000,
    maxWsPayloadBytes: overrides.maxWsPayloadBytes ?? file.maxWsPayloadBytes ?? 16 * 1024 * 1024,
    maxEventsInMemory: overrides.maxEventsInMemory ?? file.maxEventsInMemory ?? 1000,
    pricingPath,
    pricing,
    dotenvPath: overrides.dotenvPath ?? (file.dotenvPath ? resolve(configDir, file.dotenvPath) : join(ROOT, '..', '.env')),
    credentialsPath: resolve(
      configDir,
      overrides.credentialsPath ?? file.credentialsPath ?? process.env.ZHIXU_LING_CREDENTIALS_FILE ?? join(dataDir, 'credentials.env'),
    ),
    upstreamEnv: overrides.upstreamEnv,
    mcpServers,
    speechModelDir: resolveSpeechModelDir(configDir, overrides.speechModelDir ?? file.speechModelDir),
    ttsVoice: (overrides.ttsVoice ?? file.ttsVoice ?? TTS_DEFAULT_VOICE).trim() || TTS_DEFAULT_VOICE,
    ttsAutoRead: overrides.ttsAutoRead ?? file.ttsAutoRead ?? false,
  }
}

/** 往 config.json 写入若干键并保留其他字段（供核心与特性扩展保存运行期设置）。 */
export function patchConfigFile(configPath: string, patch: Record<string, unknown>): void {
  const file = readRawJsonObject(configPath)
  Object.assign(file, patch)
  writeFileSync(configPath, JSON.stringify(file, null, 2) + '\n', 'utf8')
}

/** Persist a permission preset into config.json, preserving its other fields. */
export function savePermissionMode(configPath: string, mode: PermissionMode): void {
  if (!PERMISSION_MODES.includes(mode)) {
    throw new Error(`invalid permissionMode: ${String(mode)}`)
  }
  patchConfigFile(configPath, { permissionMode: mode })
}

/** Parse KEY=VALUE lines; values stay in memory and are never logged. */
export function loadDotEnv(path: string): Record<string, string> {
  const values: Record<string, string> = {}
  if (!existsSync(path)) return values
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    let value = trimmed.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    values[key] = value
  }
  return values
}

/** Merge env files by precedence: legacy dev .env < user credentials file. Process env wins later. */
export function loadCredentialLayers(config: Pick<GatewayConfig, 'dotenvPath' | 'credentialsPath'>): {
  legacy: Record<string, string>
  credentials: Record<string, string>
} {
  return {
    legacy: loadDotEnv(config.dotenvPath),
    credentials: loadDotEnv(config.credentialsPath),
  }
}

/** 上游进程可读的代理环境（智序上游只认这些环境变量，不读 Windows 系统代理设置）。 */
export interface SystemProxyEnv {
  http_proxy: string
  https_proxy: string
  no_proxy?: string
}

const PROXY_ENV_NAMES = ['http_proxy', 'https_proxy', 'all_proxy'] as const

function hasProxyEnv(env: Record<string, string>): boolean {
  const names = new Set(Object.keys(env).map(key => key.toLowerCase()))
  return PROXY_ENV_NAMES.some(name => names.has(name))
}

/**
 * 把 `reg query ...\Internet Settings` 的输出解析为上游代理环境。
 * 未启用、缺少 ProxyServer、或只有 SOCKS 等无法用 http(s) 代理表达时返回 undefined。
 * 只接受 http(s):// 代理地址（与上游 dsh-http-proxy 的能力一致）。
 */
export function parseWindowsSystemProxy(regQueryOutput: string): SystemProxyEnv | undefined {
  const values = new Map<string, string>()
  for (const line of regQueryOutput.split(/\r?\n/)) {
    const match = /^\s+(.+?)\s{2,}(REG_\w+)(?:\s{2,}(.*))?\s*$/.exec(line)
    if (!match) continue
    values.set(match[1].trim(), (match[3] ?? '').trim())
  }
  if (!/^(0x)?1$/i.test(values.get('ProxyEnable') ?? '')) return undefined
  const raw = values.get('ProxyServer') ?? ''
  if (!raw) return undefined
  const byScheme = new Map<string, string>()
  if (raw.includes('=')) {
    for (const part of raw.split(';')) {
      const eq = part.indexOf('=')
      if (eq > 0) byScheme.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim())
    }
  } else {
    byScheme.set('http', raw)
  }
  const normalize = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim()
    if (!trimmed) return undefined
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
    try {
      const url = new URL(withScheme)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
      return url.href.replace(/\/$/, '')
    } catch {
      return undefined
    }
  }
  const httpProxy = normalize(byScheme.get('http'))
  const httpsProxy = normalize(byScheme.get('https')) ?? httpProxy
  if (!httpProxy && !httpsProxy) return undefined
  const env: SystemProxyEnv = {
    http_proxy: httpProxy ?? httpsProxy ?? '',
    https_proxy: httpsProxy ?? httpProxy ?? '',
  }
  // Windows 绕过列表用分号分隔：`<local>` 与 IP 段通配（如 `192.168.*`）上游匹配器不支持，丢弃；
  // `*.domain` 前缀通配上游支持，原样保留；loopback 由上游自动绕过。
  const bypass = (values.get('ProxyOverride') ?? '')
    .split(/[;,]/)
    .map(entry => entry.trim())
    .filter(entry => entry && entry !== '<local>' && (entry.startsWith('*.') || !entry.includes('*')))
  if (bypass.length > 0) env.no_proxy = bypass.join(',')
  return env
}

/** 读取 Windows 当前用户系统代理（WinINET，浏览器跟随的那份）；非 Windows 或未启用返回 undefined。 */
export function readWindowsSystemProxy(
  run: typeof spawnSync = spawnSync,
): SystemProxyEnv | undefined {
  if (process.platform !== 'win32') return undefined
  const result = run(
    'reg.exe',
    ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
    { encoding: 'utf8', windowsHide: true, timeout: 3000 },
  )
  if (result.status !== 0 || typeof result.stdout !== 'string') return undefined
  return parseWindowsSystemProxy(result.stdout)
}

export interface UpstreamEnvOptions {
  /** 系统代理探测；测试可注入固定结果，null 关闭探测。默认读 Windows 系统代理。 */
  systemProxy?: (() => SystemProxyEnv | undefined) | null
}

/** Merge env files under the inherited environment for the child process only (app-saved credentials win). */
export function buildUpstreamEnv(config: GatewayConfig, options: UpstreamEnvOptions = {}): Record<string, string> {
  const env: Record<string, string> = {}
  const { legacy, credentials } = loadCredentialLayers(config)
  for (const [key, value] of Object.entries(legacy)) env[key] = value
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }
  // 应用内保存的凭据优先于系统环境变量，保证界面里更换 Key 能立即生效。
  for (const [key, value] of Object.entries(credentials)) env[key] = value
  env.DSH_PERMISSION_MODE = config.permissionMode
  if (config.upstreamEnv) Object.assign(env, config.upstreamEnv)
  // 上游（智序/dsh-http-proxy）只读代理环境变量，不读 Windows 系统代理；浏览器能用代理但 web_fetch 直连超时的缺口在此补齐。
  if (!hasProxyEnv(env)) {
    const detect = options.systemProxy === undefined ? readWindowsSystemProxy : options.systemProxy
    const systemProxy = detect ? detect() : undefined
    if (systemProxy) {
      env.http_proxy = systemProxy.http_proxy
      env.https_proxy = systemProxy.https_proxy
      const hasNoProxy = Object.keys(env).some(key => key.toLowerCase() === 'no_proxy')
      if (systemProxy.no_proxy && !hasNoProxy) env.no_proxy = systemProxy.no_proxy
    }
  }
  if (config.dshHome) env.DSH_HOME = config.dshHome
  // The desktop shell runs at low integrity: point upstream temp areas at a writable data-dir path
  // instead of the user's TEMP (%TEMP%), otherwise pwsh sandbox locks and mkdtemp fail with EPERM/ACL 5.
  const tmpDir = join(config.dataDir, 'upstream-tmp')
  try {
    mkdirSync(tmpDir, { recursive: true })
    env.TEMP = tmpDir
    env.TMP = tmpDir
    env.TMPDIR = tmpDir
  } catch (error) {
    console.error('[zhixu-ling] failed to prepare upstream temp dir:', String(error))
  }
  return env
}
