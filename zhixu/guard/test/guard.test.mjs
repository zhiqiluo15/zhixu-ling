// 智序失控保护无密钥单测：预算耗尽、新轮重置、连续重复拦截、步数/时长硬上限与配置校验。
// 运行：node --test zhixu/guard/test/guard.test.mjs
import { register } from 'tsx/esm/api'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

register({ tsconfig: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)) })
const { apply, resolveGuardConfig, evaluateToolCall, createGuardState, DEFAULT_GUARD_CONFIG } = await import('../src/index.ts')

function setup(config) {
  const handlers = {}
  const logs = []
  const ctx = {
    on(event, fn) { (handlers[event] ??= []).push(fn) },
    logger: { warn(message) { logs.push(message) } },
  }
  apply(ctx, config)
  return {
    logs,
    preStep: (payload) => handlers['agent/pre-step'][0](payload, async () => ({ kind: 'enter', messages: [] })),
    preTool: (exec) => handlers['tools/pre-execute'][0](exec, async () => ({ kind: 'allow' })),
    dispose: (agent) => handlers['agent/disposed']?.[0]?.({ agent }),
  }
}

const allow = { kind: 'allow' }

describe('zhixu-guard 纯决策', () => {
  it('默认配置合法且工具预算超限后保持 exhausted', () => {
    const config = resolveGuardConfig({ maxToolCallsPerTurn: 2 })
    const state = createGuardState()
    state.startedAt = 1000
    assert.equal(evaluateToolCall(state, { name: 'read', arguments: { p: 'a' } }, config, 1001).decision, null)
    assert.equal(evaluateToolCall(state, { name: 'read', arguments: { p: 'b' } }, config, 1002).decision, null)
    const third = evaluateToolCall(state, { name: 'pwsh', arguments: { command: 'x' } }, config, 1003)
    assert.equal(third.reason, 'budget')
    assert.equal(third.decision.kind, 'deny')
    assert.match(third.decision.reason, /\[zhixu-guard\]/)
    const fourth = evaluateToolCall(state, { name: 'read', arguments: { p: 'c' } }, config, 1004)
    assert.equal(fourth.reason, 'exhausted')
    assert.equal(fourth.decision.kind, 'deny')
  })

  it('相同工具与参数（键顺序无关）连续达到阈值被拒，换参数或换工具重新计数', () => {
    const config = resolveGuardConfig({ maxRepeatedToolCalls: 2 })
    const state = createGuardState()
    state.startedAt = 1000
    assert.equal(evaluateToolCall(state, { name: 'pwsh', arguments: { command: 'ls', cwd: '.' } }, config, 1001).decision, null)
    assert.equal(evaluateToolCall(state, { name: 'pwsh', arguments: { cwd: '.', command: 'ls' } }, config, 1002).decision, null)
    const repeat = evaluateToolCall(state, { name: 'pwsh', arguments: { command: 'ls', cwd: '.' } }, config, 1003)
    assert.equal(repeat.reason, 'repeat')
    assert.match(repeat.decision.reason, /连续重复调用/)
    assert.equal(evaluateToolCall(state, { name: 'pwsh', arguments: { command: 'pwd' } }, config, 1004).decision, null)
    assert.equal(evaluateToolCall(state, { name: 'read', arguments: { command: 'ls', cwd: '.' } }, config, 1005).decision, null)
  })

  it('拒绝非法配置与未知键', () => {
    assert.throws(() => resolveGuardConfig({ maxToolCallsPerTurn: -1 }), /non-negative integer/)
    assert.throws(() => resolveGuardConfig({ maxToolCallsPerTurn: 1.5 }), /non-negative integer/)
    assert.throws(() => resolveGuardConfig({ nope: 1 }), /unknown config key/)
    assert.deepEqual(resolveGuardConfig(), DEFAULT_GUARD_CONFIG)
  })
})

describe('zhixu-guard 插件行为', () => {
  it('新 turn 重置预算，步数上限与预算耗尽后的收尾宽限生效', async () => {
    const guard = setup({ maxStepsPerTurn: 3, maxToolCallsPerTurn: 1, maxRepeatedToolCalls: 0, maxTurnDurationMs: 0 })
    const agent = { id: 'a1' }
    assert.deepEqual(await guard.preStep({ agent, turn: 1, step: 1, signal: new AbortController().signal }), { kind: 'enter', messages: [] })
    assert.deepEqual(await guard.preTool({ agent, name: 'read', arguments: { p: 'a' } }), allow)
    const denied = await guard.preTool({ agent, name: 'read', arguments: { p: 'b' } })
    assert.equal(denied.kind, 'deny')
    assert.match(denied.reason, /预算上限 1 次/)
    // exhausted 后第 1 步（step=2）仍可让模型收尾，超过宽限（step=4 > exhaustedAtStep(1)+2）才 reject。
    assert.deepEqual(await guard.preStep({ agent, turn: 1, step: 2, signal: new AbortController().signal }), { kind: 'enter', messages: [] })
    assert.equal((await guard.preTool({ agent, name: 'write', arguments: {} })).kind, 'deny')
    assert.deepEqual(await guard.preStep({ agent, turn: 1, step: 4, signal: new AbortController().signal }), { kind: 'reject' })
    // 新 turn 重置计数。
    assert.deepEqual(await guard.preStep({ agent, turn: 2, step: 1, signal: new AbortController().signal }), { kind: 'enter', messages: [] })
    assert.deepEqual(await guard.preTool({ agent, name: 'read', arguments: { p: 'z' } }), allow)
    // 子代理/嵌套调用不计数。
    assert.deepEqual(await guard.preTool({ agent, parent: {}, name: 'read', arguments: { p: 'n' } }), allow)
    guard.dispose(agent)
  })

  it('步数上限与墙钟上限进入收尾：拒绝后续工具并留 2 步宽限，宽限用尽才拒绝', async () => {
    const guard = setup({ maxStepsPerTurn: 2, maxToolCallsPerTurn: 0, maxRepeatedToolCalls: 0, maxTurnDurationMs: 0 })
    const agent = { id: 'a2' }
    const signal = new AbortController().signal
    assert.equal((await guard.preStep({ agent, turn: 1, step: 1, signal })).kind, 'enter')
    assert.equal((await guard.preStep({ agent, turn: 1, step: 2, signal })).kind, 'enter')
    // step 3 超过上限：不再直接 reject，模型仍有机会把话说完。
    assert.equal((await guard.preStep({ agent, turn: 1, step: 3, signal })).kind, 'enter')
    const stepsDenied = await guard.preTool({ agent, name: 'pwsh', arguments: { command: 'x' } })
    assert.equal(stepsDenied.kind, 'deny')
    assert.match(stepsDenied.reason, /步数上限/)
    assert.match(stepsDenied.reason, /最终回复/)
    // 宽限 2 步（step 3、4），step 5 才结束本轮。
    assert.equal((await guard.preStep({ agent, turn: 1, step: 4, signal })).kind, 'enter')
    assert.equal((await guard.preStep({ agent, turn: 1, step: 5, signal })).kind, 'reject')

    const timed = setup({ maxStepsPerTurn: 0, maxToolCallsPerTurn: 0, maxRepeatedToolCalls: 0, maxTurnDurationMs: 50 })
    const agent2 = { id: 'a3' }
    assert.equal((await timed.preStep({ agent: agent2, turn: 1, step: 1, signal })).kind, 'enter')
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal((await timed.preStep({ agent: agent2, turn: 1, step: 2, signal })).kind, 'enter')
    const durationDenied = await timed.preTool({ agent: agent2, name: 'pwsh', arguments: { command: 'y' } })
    assert.equal(durationDenied.kind, 'deny')
    assert.match(durationDenied.reason, /时长上限/)
    assert.equal((await timed.preStep({ agent: agent2, turn: 1, step: 3, signal })).kind, 'enter')
    assert.equal((await timed.preStep({ agent: agent2, turn: 1, step: 4, signal })).kind, 'reject')
  })

  it('插件内连续重复调用触发 deny，其他调用不受影响', async () => {
    const guard = setup({ maxStepsPerTurn: 0, maxToolCallsPerTurn: 0, maxRepeatedToolCalls: 2, maxTurnDurationMs: 0 })
    const agent = { id: 'a4' }
    await guard.preStep({ agent, turn: 1, step: 1, signal: new AbortController().signal })
    assert.deepEqual(await guard.preTool({ agent, name: 'pwsh', arguments: { command: 'dir' } }), allow)
    assert.deepEqual(await guard.preTool({ agent, name: 'pwsh', arguments: { command: 'dir' } }), allow)
    const repeat = await guard.preTool({ agent, name: 'pwsh', arguments: { command: 'dir' } })
    assert.equal(repeat.kind, 'deny')
    assert.match(repeat.reason, /连续重复调用/)
    assert.deepEqual(await guard.preTool({ agent, name: 'read', arguments: { path: 'x' } }), allow)
  })
})
