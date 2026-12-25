/**
 * 智序自有启动激活审计：补齐上游 app-boot 仅把少数核心入口列入 required 的缺口。
 * 显式 `disabled: true` 不拦截（保留 core 对照臂等显式关闭场景）；但必需入口未出现在合成树、
 * 或存在而 import/初始化失败、未完成激活时，必须终止启动，避免护栏静默缺失后进程裸跑。
 */
import type { FiberState } from '@deepseek-ai/cordis'

export const ZHIXU_REQUIRED_ENTRY_IDS = [
  'acp',
  'agent-loop',
  'system-prompt',
  'zhixu-capabilities',
  'zhixu-guard',
  'zhixu-prompt-contract',
] as const

export interface AuditFiberLike {
  readonly state: FiberState | number
  readonly inject?: Record<string, unknown>
  await(): Promise<unknown>
}

export interface AuditEntryLike {
  readonly options?: { readonly id?: string; readonly name?: string }
  readonly disabled?: boolean
  readonly fiber?: AuditFiberLike
}

export interface InactiveRequiredEntry {
  readonly id: string
  readonly reason: string
}

const FIBER_PENDING = 0
const FIBER_ACTIVE = 2
const FIBER_FAILED = 3

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function findInactiveRequiredEntries(
  entries: Iterable<AuditEntryLike>,
  requiredIds: readonly string[] = ZHIXU_REQUIRED_ENTRY_IDS,
): Promise<InactiveRequiredEntry[]> {
  const byId = new Map<string, AuditEntryLike>()
  for (const entry of entries) {
    const id = entry.options?.id
    if (typeof id === 'string') byId.set(id, entry)
  }

  const failures: InactiveRequiredEntry[] = []
  for (const id of requiredIds) {
    const entry = byId.get(id)
    if (entry === undefined) {
      failures.push({ id, reason: '必需入口未出现在合成配置树中（被移除或未挂载）' })
      continue
    }
    try {
      if (entry.disabled === true) continue
    } catch (error) {
      failures.push({ id, reason: `disabled 表达式求值失败: ${errorText(error)}` })
      continue
    }

    const fiber = entry.fiber
    if (fiber === undefined) {
      failures.push({ id, reason: '插件未激活：缺少运行 fiber（import 失败或未成功挂载）' })
      continue
    }
    const state = Number(fiber.state)
    if (state === FIBER_ACTIVE) continue
    if (state === FIBER_FAILED) {
      try {
        await fiber.await()
        failures.push({ id, reason: '插件 fiber 处于 FAILED 状态但未返回拒绝原因' })
      } catch (error) {
        failures.push({ id, reason: `插件激活失败: ${errorText(error)}` })
      }
      continue
    }
    if (state === FIBER_PENDING) {
      const missing = Object.keys(fiber.inject ?? {})
      failures.push({ id, reason: `pending: 等待依赖服务完成注入 (${missing.join(', ') || 'unknown'})` })
      continue
    }
    failures.push({ id, reason: `插件未完成激活 (fiber state=${state})` })
  }
  return failures
}

export async function assertRequiredEntriesActive(
  entries: Iterable<AuditEntryLike>,
  requiredIds: readonly string[] = ZHIXU_REQUIRED_ENTRY_IDS,
): Promise<void> {
  const failures = await findInactiveRequiredEntries(entries, requiredIds)
  if (failures.length === 0) return
  const lines = failures.map(f => `  - ${f.id}: ${f.reason}`).join('\n')
  throw new Error(
    `zhixu: ${String(failures.length)} 个已启用的关键插件未激活，拒绝降级裸跑（若需关闭请显式 disabled: true）：\n${lines}`,
  )
}
