import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { GatewayConfig } from './config.ts'
import type { LingFeature } from './features.ts'
import { collectIdentityBlocks } from './identity.ts'
import { resolveAppVersion } from './version.ts'

/** 智序用户白名单覆盖 / 组织策略文件（data/ 下，官方不自动创建；存在且为文件时透传给智序）。 */
export const USER_PROMPT_FILE = 'user-prompt.json'
export const ORG_POLICY_FILE = 'org-policy.json'

/** 返回 data/ 下已存在的普通提示词文件路径；不存在/目录/不可访问返回 null。 */
export function existingPromptFile(dataDir: string, fileName: string): string | null {
  const file = join(dataDir, fileName)
  try {
    return existsSync(file) && statSync(file).isFile() ? file : null
  } catch {
    return null
  }
}

/** 智序宿主槽位合同文件（schemaVersion 1）；智灵只写 host.* 键，固定前缀/易变尾部分流。 */
export const HOST_PROMPT_FILE = 'host-prompt.json'
export const HOST_PROMPT_SCHEMA_VERSION = 1

export interface HostPromptSlot {
  key: string
  trust: 'product-instruction' | 'application-state'
  cacheClass: 'stable' | 'volatile'
  provenance: string
  value: string
}

export interface HostPromptDocument {
  schemaVersion: number
  owner: 'zhixu-ling'
  slots: HostPromptSlot[]
}

/**
 * 生成智序宿主槽位文档（合同见 zhixu/prompt-contract）：
 * 稳定提示块（身份卡 / 自判）走固定前缀末尾；易变应用状态（位置上下文）走动态尾部。
 */
export function renderHostPromptDocument(
  version: string,
  config: GatewayConfig,
  features: readonly LingFeature[],
): HostPromptDocument {
  const blocks = collectIdentityBlocks(config, features, version)
  const ordered = [...blocks].sort((a, b) => {
    if (a.cacheClass !== b.cacheClass) return a.cacheClass === 'stable' ? -1 : 1
    return a.order - b.order
  })
  return {
    schemaVersion: HOST_PROMPT_SCHEMA_VERSION,
    owner: 'zhixu-ling',
    slots: ordered.map(block => ({
      key: block.key,
      trust: block.trust,
      cacheClass: block.cacheClass,
      provenance: block.provenance,
      value: block.value,
    })),
  }
}

/** 写入宿主槽位合同文件（data/host-prompt.json），只在内容变化时重写。 */
export function ensureHostPrompt(
  config: GatewayConfig,
  features: readonly LingFeature[],
  version: string = resolveAppVersion(),
): string {
  const content = JSON.stringify(renderHostPromptDocument(version, config, features), null, 2) + '\n'
  const file = join(config.dataDir, HOST_PROMPT_FILE)
  let existing: string | null = null
  if (existsSync(file)) {
    try {
      existing = readFileSync(file, 'utf8')
    } catch {
      existing = null
    }
  }
  if (existing !== content) writeFileSync(file, content, 'utf8')
  return file
}
