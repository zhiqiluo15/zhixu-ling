import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ZHIXU_REQUIRED_ENTRY_IDS, findInactiveRequiredEntries, assertRequiredEntriesActive } from '../src/startup-audit.ts'

const ACTIVE = 2
const FAILED = 3

function entry(id, state, extra = {}) {
  return {
    options: { id, name: `@test/${id}` },
    disabled: false,
    fiber: {
      state,
      inject: { tools: {} },
      async await() { throw new Error(`${id} activation boom`) },
    },
    ...extra,
  }
}

test('关键入口审计：全部 ACTIVE 时通过', async () => {
  const entries = ZHIXU_REQUIRED_ENTRY_IDS.map(id => entry(id, ACTIVE))
  assert.deepEqual(await findInactiveRequiredEntries(entries), [])
  await assert.doesNotReject(assertRequiredEntriesActive(entries))
})

test('关键入口审计：缺失但未禁用的必需项报错；显式 disabled 或未列入清单的不拦截', async () => {
  const partial = [entry('agent-loop', ACTIVE), entry('zhixu-guard', ACTIVE, { disabled: true })]
  const inactive = await findInactiveRequiredEntries(partial, ['agent-loop', 'zhixu-guard', 'zhixu-prompt-contract'])
  assert.deepEqual(inactive.map(item => item.id), ['zhixu-prompt-contract'])
  await assert.rejects(assertRequiredEntriesActive(partial, ['zhixu-prompt-contract']), /zhixu-prompt-contract/)
})

test('关键入口审计：FAILED 提取原始异常消息，无 fiber 报未加载，PENDING 报未完成激活', async () => {
  const entries = [
    entry('zhixu-guard', FAILED),
    { options: { id: 'zhixu-prompt-contract' }, disabled: false, fiber: undefined },
    entry('acp', 0),
  ]
  const inactive = await findInactiveRequiredEntries(entries, ['zhixu-guard', 'zhixu-prompt-contract', 'acp', 'zhixu-capabilities'])
  assert.equal(inactive.length, 4)
  assert.match(inactive.find(i => i.id === 'zhixu-guard').reason, /activation boom/)
  assert.match(inactive.find(i => i.id === 'zhixu-prompt-contract').reason, /import|加载|激活/)
  assert.match(inactive.find(i => i.id === 'acp').reason, /pending|等待/)
  assert.match(inactive.find(i => i.id === 'zhixu-capabilities').reason, /未出现/)
})
