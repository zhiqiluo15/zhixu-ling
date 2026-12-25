/**
 * 智序（zhixu-harness）CLI 入口（M1）。
 *
 * 保持与 DSH `dsh --profile acp --patch <file>` 的启动契约兼容，但 profile 模板、安装锚点与
 * 版本号都归智序自有；通过 app-boot 的 profile 机制装配自有能力包（默认 `acp` -> `@zhixu/harness-acp`）。
 * 源码由 bin/zhixu.mjs 通过 tsx 注册后运行。
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'
import { Command, CommanderError, InvalidArgumentError } from 'commander'
import type { Context, FiberState } from '@deepseek-ai/cordis'
import {
  boot,
  createRuntimeResolution,
  initProfile,
  installFailLoud,
  loadOptionalPatches,
  loadOverlayPatches,
  loadProfileDirectory,
  PluginPackages,
  PROFILE_PATCH_FILENAME,
  readProfileManifest,
  readProfilePatches,
  removeLinkProjections,
  renderConfigDump,
  reportBundlePluginWarnings,
  reportSkippedBundles,
  resolveProfileDir,
  StartupError,
  type ConfigDumpLayer,
  type Profile,
  type ProfileContext,
} from '@deepseek-ai/dsh-app-boot'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { installProxyFromEnvironment } from '@deepseek-ai/dsh-http-proxy'
import { DSH_LAUNCH_ENVIRONMENT_KEY, type LaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { provideCmdline, type AppReady } from '@deepseek-ai/dsh-cmdline'
import { assertRequiredEntriesActive } from './startup-audit.ts'

const NAME = 'zhixu'

/**
 * `FiberState.ACTIVE` 的运行时取值。上游把它声明为 `const enum`（vendor/cordis/src/fiber.ts：
 * PENDING=0, LOADING=1, ACTIVE=2），tsc 编译后的 lib 不导出运行时对象，而开发通道（tsx）
 * 运行本文件时无法跨包内联 const enum，因此改为字面量并保留类型约束。
 */
const FIBER_STATE_ACTIVE: FiberState = 2

/** 智序程序包根（zhixu/cli/package.json）：作为 profile/bundle/插件运行时解析锚点。 */
export const INSTALL_ANCHOR = fileURLToPath(new URL('../package.json', import.meta.url))

/** 智序自有脚本退出/说明用的版本号。 */
const VERSION = (JSON.parse(readFileSync(INSTALL_ANCHOR, 'utf8')) as { version?: string }).version ?? '0.0.0'

/** 智序内置 profile 模板：`acp` 指向自有最小 ACP 能力包。 */
export const ZHIXU_PROFILE_TEMPLATES: Record<string, { bundles: string[] }> = {
  acp: { bundles: ['@zhixu/harness-acp'] },
}

const PROFILE_ROOT_CONFIG = `# zhixu profile root — an empty entry list. The tree is composed as patches:
# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any
# --patch overlays. Edit cordis.patch.yml, not this file.
[]
`

const PROFILE_ROOT_FILENAME = 'cordis.yml'

const PROFILE_SHUTDOWN_TIMEOUT_MS = 5_000

interface ProfileInvocation {
  mode: 'profile'
  profile: string
  fromDefaultProfile?: string
  patches: string[]
  args: string[]
}

interface DumpConfigInvocation {
  mode: 'dump-config'
  profile: string
  fromDefaultProfile?: string
  defaultOnly: boolean
  patches: string[]
}

interface ExitInvocation {
  mode: 'exit'
  exitCode: number
}

type ZhixuInvocation = ProfileInvocation | DumpConfigInvocation | ExitInvocation

const collect = (value: string, previous: string[] = []): string[] => [...previous, value]

function selectProfile(value: string, previous?: string): string {
  if (previous !== undefined) throw new InvalidArgumentError('select a profile only once')
  return value
}

function parseArgs(argv: readonly string[]): ZhixuInvocation {
  const first = argv[0]
  let resolved: ZhixuInvocation | undefined
  const program: Command = new Command()
  program
    .name('zhixu')
    .version(VERSION, '-V, --version', 'output the version number')
    .usage('[--profile] <name> [options] [app-args...]')
    .description('zhixu: 智序（zhixu-harness）— 基于能力包装配的自有 agent harness。')
    .exitOverride()
    .helpOption(false)
    .helpCommand(false)
    .allowUnknownOption()
    .passThroughOptions()
    .enablePositionalOptions()
    .argument('[args...]', "arguments for the booted profile's app")
    .option('--profile <name>', 'the profile under $DSH_HOME/profiles to boot', selectProfile)
    .option('--from-default-profile <name>', 'replace a custom profile with a fresh copy of a shipped profile template')
    .option('--patch <path>', 'extra patch-list overlay applied after the profile layer (repeatable)', collect)
    .option('--dump-config', 'print the composed profile tree and exit')
    .option('--dump-default-config', 'print the profile tree without its user layer or --patch overlays and exit')
    .action((args: string[], options: {
      profile?: string
      fromDefaultProfile?: string
      patch?: string[]
      dumpConfig?: boolean
      dumpDefaultConfig?: boolean
    }) => {
      if (options.profile === undefined) {
        if (args.some(argument => argument === '-h' || argument === '--help')) program.help()
        program.error('error: --profile <name> is required')
      }
      const profile = options.profile
      if (profile === '') program.error('error: --profile needs a name')
      const patches = options.patch ?? []
      if (patches.includes('')) program.error('error: --patch needs a path')
      const dumps = [options.dumpConfig, options.dumpDefaultConfig].filter(Boolean)
      if (dumps.length > 1) program.error('error: --dump-config and --dump-default-config are mutually exclusive')
      if (dumps.length === 0) {
        resolved = {
          mode: 'profile',
          profile,
          ...(options.fromDefaultProfile === undefined ? {} : { fromDefaultProfile: options.fromDefaultProfile }),
          patches,
          args,
        }
        return
      }
      if (args.length > 0) program.error('error: config dumps take no app arguments')
      const defaultOnly = options.dumpDefaultConfig === true
      if (defaultOnly && patches.length > 0) program.error('error: --dump-default-config prints the bundle layers and takes no --patch')
      resolved = {
        mode: 'dump-config',
        profile,
        ...(options.fromDefaultProfile === undefined ? {} : { fromDefaultProfile: options.fromDefaultProfile }),
        defaultOnly,
        patches,
      }
    })

  if (first === 'plugin') {
    program.error('error: zhixu M1 does not manage plugins yet (use zhixu --profile acp)')
  }

  try {
    const expanded = first !== undefined && !first.startsWith('-')
      ? ['--profile', ...argv]
      : argv
    program.parse(expanded, { from: 'user' })
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error
    return { mode: 'exit', exitCode: error.exitCode }
  }
  if (resolved === undefined) throw new Error('zhixu: no invocation resolved')
  return resolved
}

/** Home-level user patch layer (`$DSH_HOME/cordis.patch.yml`). */
function homePatchPath(): string {
  return join(resolveDshHome(), PROFILE_PATCH_FILENAME)
}

function initializeProfileFromDefault(name: string, fromDefaultProfile: string): void {
  const dir = resolveProfileDir(name)
  const template = Object.hasOwn(ZHIXU_PROFILE_TEMPLATES, fromDefaultProfile)
    ? ZHIXU_PROFILE_TEMPLATES[fromDefaultProfile]
    : undefined
  if (template === undefined) {
    const expected = Object.keys(ZHIXU_PROFILE_TEMPLATES).sort().map(value => JSON.stringify(value)).join(', ')
    throw new Error(`${NAME}: unknown default profile ${JSON.stringify(fromDefaultProfile)}; expected one of ${expected}`)
  }
  const shipped = Object.keys(ZHIXU_PROFILE_TEMPLATES).find(shippedName => shippedName.toLowerCase() === name.toLowerCase())
  if (shipped !== undefined) {
    throw new Error(`${NAME}: profile ${JSON.stringify(name)} names shipped profile ${JSON.stringify(shipped)} and cannot be a custom profile target`)
  }
  mkdirSync(dirname(dir), { recursive: true })
  const staging = mkdtempSync(join(dirname(dir), `.${name}.staging-`))
  const previous = join(staging, 'previous')
  try {
    const fresh = join(staging, 'new', name)
    initProfile(fresh, template.bundles)
    let moved = false
    try {
      renameSync(dir, previous)
      moved = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    try {
      renameSync(fresh, dir)
    } catch (error) {
      if (existsSync(dir)) {
        rmSync(previous, { recursive: true, force: true })
        throw new Error(`${NAME}: profile ${JSON.stringify(name)} was recreated concurrently at ${dir}`, { cause: error })
      }
      if (moved) {
        try {
          renameSync(previous, dir)
        } catch (restoreError) {
          throw new AggregateError([error, restoreError], `${NAME}: profile replacement failed and ${dir} could not be restored`)
        }
      }
      throw error
    }
  } catch (error) {
    if (!existsSync(previous)) rmSync(staging, { recursive: true, force: true })
    throw error
  }
  rmSync(staging, { recursive: true, force: true })
}

function prepareProfile(name: string, userLayer = true, fromDefaultProfile?: string): Profile {
  if (fromDefaultProfile !== undefined) initializeProfileFromDefault(name, fromDefaultProfile)
  const dir = resolveProfileDir(name)
  if (!existsSync(join(dir, 'package.json'))) {
    const template = ZHIXU_PROFILE_TEMPLATES[name]
    if (template === undefined) {
      throw new Error(`${NAME}: profile ${JSON.stringify(name)} does not exist; known 智序 profiles: ${Object.keys(ZHIXU_PROFILE_TEMPLATES).join(', ')}`)
    }
    initProfile(dir, template.bundles)
  }
  removeLinkProjections(dir)
  readProfileManifest(NAME, dir)
  const profile = loadProfileDirectory(NAME, dir, INSTALL_ANCHOR, { userLayer })
  reportSkippedBundles(NAME, profile)
  writeFileSync(join(profile.dir, PROFILE_ROOT_FILENAME), PROFILE_ROOT_CONFIG)
  return profile
}

function runDumpConfig(
  profile: string,
  defaultOnly: boolean,
  patches: readonly string[],
  fromDefaultProfile?: string,
): void {
  const loaded = prepareProfile(profile, !defaultOnly, fromDefaultProfile)
  const layers: ConfigDumpLayer[] = loaded.layers.map(layer => ({
    label: layer.packageName,
    patches: layer.patches,
  }))
  if (!defaultOnly) {
    if (existsSync(loaded.patchPath)) layers.push({ label: loaded.patchPath, patches: loaded.patches })
    const homePatchFile = homePatchPath()
    const homePatches = loadOptionalPatches(NAME, homePatchFile)
    if (homePatches !== undefined) layers.push({ label: homePatchFile, patches: homePatches })
    for (const file of patches) {
      const absolute = resolve(file)
      layers.push({ label: absolute, patches: loadOverlayPatches(NAME, absolute) })
    }
  }
  process.stdout.write(renderConfigDump(NAME, join(loaded.dir, PROFILE_ROOT_FILENAME), layers))
}

function createAppReady(): { service: AppReady; commit(): void } {
  let ready = false
  const listeners = new Set<() => void>()
  return {
    service: {
      onReady(listener) {
        if (ready) {
          listener()
          return () => {}
        }
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    commit() {
      if (ready) return
      ready = true
      for (const listener of [...listeners]) listener()
      listeners.clear()
    },
  }
}

interface ProcessShutdown {
  shutdown(code: number): Promise<void>
  interrupt(code: number): void
}

function createProcessShutdown(
  dispose: () => Promise<void>,
  forceExit: (code: number) => void = code => { process.exit(code) },
  complete: (code: number) => void = code => { process.exitCode = code },
  timeoutMs = PROFILE_SHUTDOWN_TIMEOUT_MS,
): ProcessShutdown {
  let pending: Promise<void> | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  let completed = false
  let forceExited = false
  const clearExitTimeout = (): void => { if (timeout !== undefined) clearTimeout(timeout) }
  const forceExitOnce = (code: number): void => {
    if (forceExited) return
    forceExited = true
    clearExitTimeout()
    forceExit(code)
  }
  const completeOnce = (code: number): void => {
    if (completed || forceExited) return
    completed = true
    clearExitTimeout()
    complete(code)
  }
  const start = (code: number, forceAfterDispose: boolean): Promise<void> => {
    if (pending !== undefined) return pending
    timeout = setTimeout(() => { forceExitOnce(code) }, timeoutMs)
    pending = Promise.resolve().then(dispose).then(
      () => {
        if (forceAfterDispose) forceExitOnce(code)
        else completeOnce(code)
      },
      () => { forceExitOnce(code) },
    )
    return pending
  }
  return {
    shutdown(code) { return start(code, false) },
    interrupt(code: number) {
      if (pending !== undefined) {
        forceExitOnce(code)
        return
      }
      void start(code, true)
    },
  }
}

async function runProfile(options: {
  environment: LaunchEnvironmentSnapshot
  profile: string
  fromDefaultProfile?: string
  patchFiles: readonly string[]
  args: readonly string[]
}): Promise<{ ctx: Context; shutdown: ProcessShutdown }> {
  process.env.DSH_USER_AGENT_SUFFIX = `zhixu-profile/${encodeURIComponent(options.profile).replace(/[()]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`
  const disposeProxy = await installProxyFromEnvironment(
    options.environment,
    (message) => { process.stderr.write(`${NAME}: ${message}\n`) },
  )
  const app: { current?: Context } = {}
  let disposal: Promise<void> | undefined
  const dispose = (): Promise<void> => disposal ??= (async () => {
    const failures: unknown[] = []
    for (const release of [() => app.current?.fiber.dispose(), disposeProxy]) {
      try { await release() } catch (error) { failures.push(error) }
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'zhixu: profile cleanup failed')
  })()
  try {
    const profile = prepareProfile(options.profile, true, options.fromDefaultProfile)
    const resolution = await createRuntimeResolution({ installAnchor: INSTALL_ANCHOR, profile })
    reportBundlePluginWarnings(NAME, resolution)
    const overlayPaths = options.patchFiles.map(file => resolve(file))
    const appReady = createAppReady()
    const shutdown = createProcessShutdown(dispose)
    const signalShutdown = new AbortController()
    const interrupt = (code: number): void => {
      signalShutdown.abort()
      shutdown.interrupt(code)
    }
    process.on('SIGTERM', () => { interrupt(0) })
    process.on('SIGINT', () => { interrupt(130) })
    installFailLoud(NAME, process, async () => {
      await app.current?.fiber.dispose()
    })
    const rootConfig = join(profile.dir, PROFILE_ROOT_FILENAME)
    const profileContext: ProfileContext = {
      name: options.profile,
      dir: profile.dir,
      patchPath: profile.patchPath,
      installAnchor: INSTALL_ANCHOR,
      startedBundles: profile.layers.map(layer => layer.packageName),
      cwd: process.cwd(),
      home: resolveDshHome(),
      overlayPaths,
      telemetryDisabledEnv: process.env.DSH_TELEMETRY_DISABLED,
    }
    const ctx = await boot(NAME, rootConfig, readProfilePatches(NAME, profileContext, profile), async (hostCtx) => {
      app.current = hostCtx
      hostCtx.provide('profileContext', profileContext)
      hostCtx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, options.environment)
      await hostCtx.plugin(PluginPackages, { resolution })
      provideCmdline(hostCtx, {
        args: options.args,
        exit: code => void shutdown.shutdown(code),
        ready: appReady.service,
      })
    })
    app.current = ctx
    await assertRequiredEntriesActive(ctx.loader.entries())
    if (!signalShutdown.signal.aborted
      && ctx.fiber.state === FIBER_STATE_ACTIVE
      && ctx.get('loader') !== undefined) {
      appReady.commit()
    }
    return { ctx, shutdown }
  } catch (error) {
    try { await dispose() } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'zhixu: profile startup and cleanup failed')
    }
    throw error
  }
}

async function reportStartupFailure(error: StartupError, context: { home: string; profile: string }): Promise<void> {
  const now = new Date().toISOString()
  const report = 'WARNING: Raw diagnostics may contain configuration or credential values from plugin errors. Review before sharing.\n\n' + inspect({
    timestamp: now,
    zhixuVersion: VERSION,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    profile: context.profile,
    error,
  }, { depth: null, maxArrayLength: null, maxStringLength: null, showHidden: true, customInspect: false, getters: false, colors: false })
  process.stderr.write(`${error.message}\n`)
  const logDir = join(context.home, 'logs')
  const logPath = join(logDir, `startup-${now.replaceAll(':', '-')}-${randomUUID()}.log`)
  try {
    await mkdir(logDir, { recursive: true, mode: 0o700 })
    await writeFile(logPath, report + '\n', { flag: 'wx', mode: 0o600 })
    process.stderr.write(`\nFull diagnostics: ${logPath}\n`)
  } catch (writeError) {
    process.stderr.write(`\nzhixu: warning: could not write startup diagnostics: ${String(writeError)}\nFull diagnostics:\n${report}\n`)
  }
}

export async function runCli(): Promise<void> {
  const invocation = parseArgs(process.argv.slice(2))
  switch (invocation.mode) {
    case 'exit':
      process.exitCode = invocation.exitCode
      return
    case 'dump-config':
      runDumpConfig(invocation.profile, invocation.defaultOnly, invocation.patches, invocation.fromDefaultProfile)
      return
    case 'profile': {
      const { loadLayeredEnv } = await import('@deepseek-ai/dsh-app-boot')
      try {
        await runProfile({
          environment: loadLayeredEnv('dsh'),
          profile: invocation.profile,
          ...(invocation.fromDefaultProfile === undefined ? {} : { fromDefaultProfile: invocation.fromDefaultProfile }),
          patchFiles: invocation.patches,
          args: invocation.args,
        })
      } catch (error) {
        if (!(error instanceof StartupError)) throw error
        await reportStartupFailure(error, { home: resolveDshHome(), profile: invocation.profile })
        process.exit(1)
      }
      return
    }
  }
}
