import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { GatewayConfig } from './config.ts'
import type { LingFeature, PromptBlock } from './features.ts'

/**
 * 内置身份卡：经宿主槽位合同 `data/host-prompt.json`（`src/host-prompt.ts`）交给智序装配进系统提示，
 * 不写入、不合并、不改写任何 AGENTS.md —— 用户全局/工作区 AGENTS 完全归用户空间。
 * 智灵只接智序一个运行底座，不再生成 DSH `--patch` 形式的内置身份 overlay。
 */

/** 旧版（v0.9.1–v0.9.2）写入 dsh-home/AGENTS.md 的受管块标记，仅用于升级时清理。 */
export const LEGACY_IDENTITY_START = '<!-- zhixu-ling:identity:start -->'
export const LEGACY_IDENTITY_END = '<!-- zhixu-ling:identity:end -->'

/** 用户自定义覆盖层：官方不创建/不修改，仅当存在且为文件时作为 `--patch` 传给智序。 */
export const USER_PATCH_FILE = 'user.patch.yml'

/** 唯一运行底座；身份卡据此区分产品名（智序之灵）与底座。 */
export const RUNTIME_NAME = '智序'

/** 旧版（DSH 回退时期）生成的应用自有 overlay，已停用，启动时清理。 */
export const LEGACY_OVERLAY_FILES = ['identity.patch.yml', 'pi-ai-routes.patch.yml'] as const

function identityCardLines(version: string): string[] {
  return [
    '# 身份',
    `- 你是「智序之灵」（智灵 ${version}）；模型是当前会话配置的模型，以界面显示名为准（配置 id 仅接口标识）；如实区分产品名、运行底座（${RUNTIME_NAME}）与底层模型。`,
    '- 可查看工作区/配置/运行时回答自身问题；不确定直说，不夸大能力，不声称独立意识或持久记忆（跨会话记忆以磁盘文件为准）。',
  ]
}

function identityCardBlock(version: string): PromptBlock {
  return {
    key: 'host.persona.identity',
    trust: 'product-instruction',
    cacheClass: 'stable',
    provenance: 'zhixu-ling/identity',
    order: 0,
    value: identityCardLines(version).join('\n'),
  }
}

/** 外置知识库（专属 Obsidian vault）位置、受控写卡与固定的信任/不盲从规则。 */
function knowledgeBaseBlock(config: GatewayConfig): PromptBlock {
  return {
    key: 'host.context.knowledge',
    trust: 'application-state',
    cacheClass: 'stable',
    provenance: 'zhixu-ling/knowledge',
    order: 5,
    value: [
      '[外置知识库]',
      `- 专属 Obsidian 库：${config.knowledgeVaultDir}；可新增/更新 项目/、偏好与约定/、坑与教训/ 卡片（写前核对源码/文档，重大改写先问用户），不改不删 对话沉淀/ 与旧沉淀。`,
      '- 对话沉淀/ 是旧快照（可能过时），收件箱/ 为用户投料；侧栏「知识库」索引本库与会话。',
      '- 信任但不盲从：知识库索引.md 与卡片可先据此行动；易变事实与源码/文档/实测/用户指令冲突时以证据为准并指出；对话沉淀/ 仅作旧快照、不作行动依据。',
    ].join('\n'),
  }
}

/** 收集内置身份卡、外置知识库与各特性贡献的提示块（按 order 升序）。 */
export function collectIdentityBlocks(config: GatewayConfig, features: readonly LingFeature[], version: string): PromptBlock[] {
  const blocks: PromptBlock[] = [identityCardBlock(version), knowledgeBaseBlock(config)]
  for (const feature of features) {
    const extra = feature.promptBlocks?.({ config, version }) ?? []
    blocks.push(...extra)
  }
  return blocks.sort((a, b) => a.order - b.order)
}

export function renderIdentitySuffix(version: string, blocks: readonly PromptBlock[] = [identityCardBlock(version)]): string {
  return blocks.map(block => block.value).join('\n\n')
}

/** 用户自定义 overlay 的固定位置（data/user.patch.yml）；程序不自动创建。 */
export function userPatchPath(dataDir: string): string {
  return join(dataDir, USER_PATCH_FILE)
}

/** 返回存在的用户 patch 路径（必须是普通文件）；不存在或不可读返回 null。 */
export function existingUserPatch(dataDir: string): string | null {
  const userPatch = userPatchPath(dataDir)
  try {
    return existsSync(userPatch) && statSync(userPatch).isFile() ? userPatch : null
  } catch {
    return null
  }
}

/** 清理 DSH 回退时期遗留的应用自有 overlay（程序生成、可重建的文件）；返回删掉的文件名。 */
export function removeLegacyOverlays(dataDir: string): string[] {
  const removed: string[] = []
  for (const name of LEGACY_OVERLAY_FILES) {
    const file = join(dataDir, name)
    try {
      if (existsSync(file) && statSync(file).isFile()) {
        rmSync(file, { force: true })
        removed.push(name)
      }
    } catch {
      // 清理失败不影响启动；文件留着也不会再被传给上游。
    }
  }
  return removed
}

/**
 * 清理旧版自动写入 dsh-home/AGENTS.md 的受管身份块。
 * 只移除我们标记的块，块外用户自己写的内容原样保留；文件只剩受管块时删除该空文件。
 */
export function removeLegacyIdentityBlock(dshHome: string): boolean {
  const file = join(dshHome, 'AGENTS.md')
  if (!existsSync(file)) return false
  let current: string
  try {
    current = readFileSync(file, 'utf8')
  } catch {
    return false
  }
  const start = current.indexOf(LEGACY_IDENTITY_START)
  const end = current.indexOf(LEGACY_IDENTITY_END)
  if (start === -1 || end === -1 || end < start) return false
  const before = current.slice(0, start)
  const after = current.slice(end + LEGACY_IDENTITY_END.length)
  const remaining = (before + after).replace(/^(?:\r?\n)+/, '').replace(/\s+$/, '')
  if (!remaining.trim()) {
    rmSync(file, { force: true })
    return true
  }
  writeFileSync(file, remaining + '\n', 'utf8')
  return true
}
