/**
 * 本机 Chromium 系浏览器探测（Windows 优先，兼顾 macOS/Linux 常见路径）。
 * 只做路径与配置文件读取，不启动进程、不访问网络。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'

export type BrowserFamily = 'tabbit' | 'chrome' | 'edge' | 'chromium'
/** 页问发行通道：ai=国际版 tabbit.ai；com=国内版 tabbit.com；无法辨别为 null。 */
export type TabbitEdition = 'ai' | 'com' | null

export interface BrowserCandidate {
  family: BrowserFamily
  executable: string
  edition: TabbitEdition
  /** 探测来源（env/known-path），用于诊断输出。 */
  source: string
}

export interface DetectOptions {
  env?: Record<string, string | undefined>
  home?: string
  platform?: NodeJS.Platform
  exists?: (path: string) => boolean
  readFile?: (path: string, encoding: 'utf8') => string
}

/**
 * 返回按优先级排列的候选浏览器（不去重存在性）：
 * 环境变量 ZHIXU_BROWSER_BIN → 页问/Tabbit → Chrome → Edge → 平台其它路径。
 */
export function candidatePaths(options: DetectOptions = {}): BrowserCandidate[] {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const currentPlatform = options.platform ?? platform()
  const candidates: BrowserCandidate[] = []
  const push = (
    family: BrowserFamily,
    executable: string,
    source: string,
    edition: TabbitEdition = null,
  ): void => {
    candidates.push({ family, executable, edition, source })
  }

  if (env.ZHIXU_BROWSER_BIN && env.ZHIXU_BROWSER_BIN.trim() !== '') {
    push('chromium', env.ZHIXU_BROWSER_BIN.trim(), 'env:ZHIXU_BROWSER_BIN')
  }

  if (currentPlatform === 'win32') {
    const localAppData = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
    const programFiles = env.ProgramFiles ?? 'C:\\Program Files'
    const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    // 本机国际版实测装在 D:\Tabbit；默认安装器路径在 %LOCALAPPDATA%\Tabbit。
    const tabbitPaths = [
      'D:\\Tabbit\\Application\\Tabbit Browser.exe',
      join(localAppData, 'Tabbit', 'Application', 'Tabbit Browser.exe'),
      join(programFiles, 'Tabbit', 'Application', 'Tabbit Browser.exe'),
      join(programFilesX86, 'Tabbit', 'Application', 'Tabbit Browser.exe'),
    ]
    for (const path of tabbitPaths) push('tabbit', path, 'known-path')

    const chromePaths = [
      join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ]
    for (const path of chromePaths) push('chrome', path, 'known-path')

    push('edge', join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), 'known-path')
    push('edge', join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), 'known-path')
    return candidates
  }

  if (currentPlatform === 'darwin') {
    push('tabbit', '/Applications/Tabbit Browser.app/Contents/MacOS/Tabbit Browser', 'known-path')
    push('chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'known-path')
    push('edge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', 'known-path')
    push('chromium', '/Applications/Chromium.app/Contents/MacOS/Chromium', 'known-path')
    return candidates
  }

  // Linux 常见可执行名（PATH 查找交给启动失败后的错误提示，这里给绝对路径候选）。
  push('chrome', '/usr/bin/google-chrome', 'known-path')
  push('chrome', '/usr/bin/google-chrome-stable', 'known-path')
  push('chromium', '/usr/bin/chromium', 'known-path')
  push('chromium', '/usr/bin/chromium-browser', 'known-path')
  push('edge', '/usr/bin/microsoft-edge', 'known-path')
  return candidates
}

/**
 * 读取页问用户配置中的服务端点，辨别国际版/国内版。
 * 配置不存在或读不到时返回 null（不猜测）。
 */
export function detectTabbitEdition(options: DetectOptions = {}): TabbitEdition {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const readFile = options.readFile ?? ((path: string) => readFileSync(path, 'utf8'))
  const localAppData = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
  const preferencesCandidates = [
    join(localAppData, 'Tabbit', 'User Data', 'Default', 'Preferences'),
    join(home, '.config', 'Tabbit', 'User Data', 'Default', 'Preferences'),
    join(home, 'Library', 'Application Support', 'Tabbit', 'User Data', 'Default', 'Preferences'),
  ]
  for (const file of preferencesCandidates) {
    let raw: string
    try {
      raw = readFile(file, 'utf8')
    } catch {
      continue
    }
    const hasAi = /https?:\/\/[a-z0-9.-]*tabbit\.ai\b/i.test(raw)
    const hasCom = /https?:\/\/[a-z0-9.-]*tabbit\.com\b/i.test(raw)
    if (hasAi && !hasCom) return 'ai'
    if (hasCom && !hasAi) return 'com'
    if (hasAi) return 'ai'
    if (hasCom) return 'com'
  }
  return null
}

/** 探测第一个真实存在的候选浏览器；页问候选会附带发行通道辨别结果。 */
export function detectBrowser(options: DetectOptions = {}): BrowserCandidate | null {
  const exists = options.exists ?? existsSync
  for (const candidate of candidatePaths(options)) {
    let isFile = false
    try {
      isFile = exists(candidate.executable)
    } catch {
      isFile = false
    }
    if (!isFile) continue
    if (candidate.family === 'tabbit' && candidate.edition === null) {
      candidate.edition = detectTabbitEdition(options)
    }
    return candidate
  }
  return null
}
