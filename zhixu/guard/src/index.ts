/**
 * 智序失控保护（zhixu-guard）。
 *
 * 针对模型策略漂移给单轮（turn）封顶：
 * - 步数上限 / 墙钟上限 / 工具调用预算：超限后拒绝后续工具调用并标记 exhausted，
 *   留 2 步宽限让模型基于已有信息把话说完，宽限用尽才在 `agent/pre-step` 返回 reject；
 * - 连续重复调用：同一工具 + 相同参数连续达到阈值即拒绝该次调用，促使模型换策略；
 * - 计数在每次新 turn 的第一个 pre-step 重置；各上限设为 0 表示关闭对应项。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'

export const name = 'zhixu-guard'

export interface GuardConfig {
  /** 每轮最多模型步数（默认 40；0 关闭）。 */
  maxStepsPerTurn?: number
  /** 每轮最多工具调用次数（默认 60；0 关闭）。 */
  maxToolCallsPerTurn?: number
  /** 同一工具 + 相同参数连续调用允许的最多次数，超过即拒绝（默认 5；0 关闭）。 */
  maxRepeatedToolCalls?: number
  /** 每轮最长墙钟毫秒数（默认 600000；0 关闭）。 */
  maxTurnDurationMs?: number
}

export type ResolvedGuardConfig = Required<GuardConfig>

export const DEFAULT_GUARD_CONFIG: ResolvedGuardConfig = {
  maxStepsPerTurn: 40,
  maxToolCallsPerTurn: 60,
  maxRepeatedToolCalls: 5,
  maxTurnDurationMs: 600_000,
}

/** 进入收尾模式的原因，决定拒绝工具时给模型的提示措辞。 */
export type GuardExhaustedReason = 'budget' | 'steps' | 'duration'

export interface GuardState {
  turn: number | undefined
  step: number
  startedAt: number
  toolCalls: number
  lastKey: string | null
  lastCount: number
  exhausted: boolean
  exhaustedAtStep: number
  exhaustedReason: GuardExhaustedReason | null
}

export function createGuardState(): GuardState {
  return {
    turn: undefined,
    step: 0,
    startedAt: 0,
    toolCalls: 0,
    lastKey: null,
    lastCount: 0,
    exhausted: false,
    exhaustedAtStep: 0,
    exhaustedReason: null,
  }
}

/** 校验并合并配置；未知键或非法值直接抛错（fail loud）。 */
export function resolveGuardConfig(config: GuardConfig = {}): ResolvedGuardConfig {
  for (const key of Object.keys(config)) {
    if (!Object.hasOwn(DEFAULT_GUARD_CONFIG, key)) {
      throw new Error(`zhixu-guard: unknown config key ${JSON.stringify(key)}`)
    }
  }
  const resolved: ResolvedGuardConfig = { ...DEFAULT_GUARD_CONFIG }
  for (const key of Object.keys(DEFAULT_GUARD_CONFIG) as (keyof GuardConfig)[]) {
    const value = config[key]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new Error(`zhixu-guard: ${key} must be a non-negative integer (got ${String(value)})`)
    }
    resolved[key] = value
  }
  return resolved
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) sorted[key] = sortJsonValue(record[key])
    return sorted
  }
  return value
}

/** 规范化工具入参：对象键排序后序列化，避免属性顺序差异漏检重复调用。 */
export function canonicalToolArguments(value: unknown): string {
  try {
    return JSON.stringify(sortJsonValue(value ?? null))
  } catch {
    return String(value)
  }
}

export interface ToolGuardOutcome {
  decision: PreToolDecision | null
  reason: string | null
}

/**
 * 进入收尾模式：自 atStep 起留 2 步宽限，宽限内工具一律拒绝，模型只能输出文字。
 */
export function enterWrapUp(state: GuardState, reason: GuardExhaustedReason, atStep: number): void {
  state.exhausted = true
  state.exhaustedAtStep = atStep
  state.exhaustedReason = reason
}

/** 收尾模式下拒绝工具时给模型的提示；按进入收尾的原因措辞，未知原因按工具预算。 */
export function exhaustedToolReason(reason: GuardExhaustedReason | null, toolName: string): string {
  const cause = reason === 'steps'
    ? '本轮已达步数上限'
    : reason === 'duration'
      ? '本轮已超过时长上限'
      : '本轮工具预算已用尽'
  return `[zhixu-guard] ${cause}，不再执行工具（${toolName}）。请基于已有信息直接给出最终回复，说明已完成内容与未完成部分。`
}

/**
 * 评估一次模型直接工具调用。返回 null decision 表示放行（走下游 pre-execute）。
 * 纯函数，便于无密钥单测；会原地更新 state。
 */
export function evaluateToolCall(
  state: GuardState,
  call: { name: string; arguments?: unknown },
  config: ResolvedGuardConfig,
  now = Date.now(),
): ToolGuardOutcome {
  if (state.exhausted) {
    return {
      decision: { kind: 'deny', reason: exhaustedToolReason(state.exhaustedReason, call.name) },
      reason: 'exhausted',
    }
  }
  if (config.maxTurnDurationMs > 0 && state.startedAt > 0 && now - state.startedAt > config.maxTurnDurationMs) {
    enterWrapUp(state, 'duration', state.step)
    return {
      decision: { kind: 'deny', reason: `[zhixu-guard] 本轮已超过时长上限 ${config.maxTurnDurationMs}ms，不再执行工具（${call.name}）。请基于已有信息直接给出最终回复。` },
      reason: 'duration',
    }
  }
  const key = `${call.name}\n${canonicalToolArguments(call.arguments)}`
  if (state.lastKey === key) state.lastCount += 1
  else {
    state.lastKey = key
    state.lastCount = 1
  }
  if (config.maxRepeatedToolCalls > 0 && state.lastCount > config.maxRepeatedToolCalls) {
    return {
      decision: {
        kind: 'deny',
        reason: `[zhixu-guard] 检测到连续重复调用 ${call.name}（相同参数第 ${state.lastCount} 次）。请不要再用相同参数调用该工具，改用不同做法或基于已有结果收尾。`,
      },
      reason: 'repeat',
    }
  }
  state.toolCalls += 1
  if (config.maxToolCallsPerTurn > 0 && state.toolCalls > config.maxToolCallsPerTurn) {
    enterWrapUp(state, 'budget', state.step)
    return {
      decision: {
        kind: 'deny',
        reason: `[zhixu-guard] 本轮工具调用已达预算上限 ${config.maxToolCallsPerTurn} 次，不再执行后续工具（${call.name}）。请基于已有信息直接给出最终回复，说明已完成内容与未完成部分。`,
      },
      reason: 'budget',
    }
  }
  return { decision: null, reason: null }
}

/**
 * 安装失控保护。
 * @param ctx - Cordis 上下文。
 * @param config - 各上限；缺省用 DEFAULT_GUARD_CONFIG，传 0 可关闭对应项。
 */
export function apply(ctx: Context, config: GuardConfig = {}): void {
  const resolved = resolveGuardConfig(config)
  const states = new WeakMap<Agent, GuardState>()

  const stateOf = (agent: Agent): GuardState => {
    let state = states.get(agent)
    if (state === undefined) {
      state = createGuardState()
      states.set(agent, state)
    }
    return state
  }

  const resetForTurn = (state: GuardState, turn: number, now: number): void => {
    state.turn = turn
    state.step = 0
    state.startedAt = now
    state.toolCalls = 0
    state.lastKey = null
    state.lastCount = 0
    state.exhausted = false
    state.exhaustedAtStep = 0
    state.exhaustedReason = null
  }

  const log = (message: string): void => {
    try { ctx.logger?.warn?.(`zhixu-guard: ${message}`) } catch {}
  }

  ctx.on('agent/pre-step', async (
    { agent, turn, step, signal },
    next,
  ): Promise<PreStepDecision> => {
    if (signal.aborted) return next()
    const state = stateOf(agent)
    const now = Date.now()
    if (state.turn !== turn) resetForTurn(state, turn, now)
    state.step = step
    // 收尾宽限用尽才结束本轮；宽限内模型仍可输出文字，只是不能再执行工具。
    if (state.exhausted && step > state.exhaustedAtStep + 2) {
      log(`turn ${turn} 进入收尾后模型未在 2 步内给出最终回复（step ${step}），结束本轮`)
      return { kind: 'reject' }
    }
    if (!state.exhausted) {
      if (resolved.maxStepsPerTurn > 0 && step > resolved.maxStepsPerTurn) {
        enterWrapUp(state, 'steps', step - 1)
        log(`turn ${turn} step ${step} 超过每轮步数上限 ${resolved.maxStepsPerTurn}，进入收尾（拒绝后续工具，留 2 步宽限）`)
      } else if (resolved.maxTurnDurationMs > 0 && now - state.startedAt > resolved.maxTurnDurationMs) {
        enterWrapUp(state, 'duration', step - 1)
        log(`turn ${turn} 超过每轮时长上限 ${resolved.maxTurnDurationMs}ms（step ${step}），进入收尾（拒绝后续工具，留 2 步宽限）`)
      }
    }
    return next()
  })

  ctx.on('tools/pre-execute', async (
    exec: ToolExecution,
    next,
  ): Promise<PreToolDecision> => {
    if (exec.agent === undefined || exec.parent !== undefined) return next()
    const state = stateOf(exec.agent)
    const now = Date.now()
    if (state.turn === undefined) {
      // 极端情况：没有先经过 pre-step（例如直接调用工具）；按当前时间开一轮预算。
      state.startedAt = now
    }
    const outcome = evaluateToolCall(state, { name: exec.name, arguments: exec.arguments }, resolved, now)
    if (outcome.decision !== null) {
      if (outcome.reason === 'budget' || outcome.reason === 'duration') {
        log(`turn ${state.turn ?? '?'} step ${state.step} 拦截工具 ${exec.name}：${outcome.reason}`)
      }
      return outcome.decision
    }
    return next()
  })

  ctx.on('agent/disposed', ({ agent }) => { states.delete(agent) })
}
