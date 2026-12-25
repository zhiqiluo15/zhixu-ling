import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prependDirToEnvPath } from '../env-path.mjs'

test('prependDirToEnvPath：大小写混合 Path 只保留唯一条目并前置目录', () => {
  const env = { PATH: 'C:\\first', Path: 'C:\\existing-git' }
  prependDirToEnvPath(env, 'T:\\node', ';')
  const keys = Object.keys(env).filter(k => /^path$/i.test(k))
  assert.deepEqual(keys, ['Path'])
  assert.equal(env.Path, 'T:\\node;C:\\first')
})

test('prependDirToEnvPath：只有小写 path 或缺失 path 时均正常', () => {
  assert.equal(prependDirToEnvPath({ path: 'C:\\git' }, 'T:\\node', ';').Path, 'T:\\node;C:\\git')
  assert.equal(prependDirToEnvPath({}, 'T:\\node', ';').Path, 'T:\\node')
})
