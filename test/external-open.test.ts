import assert from 'node:assert/strict'
import test from 'node:test'
import { revealPathInExplorer } from '../src/external-open.ts'

test('revealPathInExplorer launches a visible Explorer window with the file selected', () => {
  if (process.platform !== 'win32') return
  const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = []
  const fakeSpawn = ((command: string, args: readonly string[], options: Record<string, unknown>) => {
    calls.push({ command, args, options })
    return { once() { return this }, unref() { /* noop */ } }
  }) as unknown as Parameters<typeof revealPathInExplorer>[1]
  const previous = process.env.ZHIXU_LING_NO_SHELL
  delete process.env.ZHIXU_LING_NO_SHELL
  try {
    const target = 'T:\\DSs\\output\\带 空格 的产物.png'
    assert.equal(revealPathInExplorer(target, fakeSpawn), true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].command, 'explorer.exe')
    assert.deepEqual(calls[0].args, [`/select,"${target}"`])
    assert.equal(calls[0].options.detached, true)
    assert.equal(calls[0].options.windowsVerbatimArguments, true)
    // windowsHide 会给 Explorer 传 SW_HIDE，导致只建出不可见的窗口（真机 2027-01-01 复现）。
    assert.notEqual(calls[0].options.windowsHide, true)
  } finally {
    if (previous === undefined) delete process.env.ZHIXU_LING_NO_SHELL
    else process.env.ZHIXU_LING_NO_SHELL = previous
  }
})

test('revealPathInExplorer is suppressed in test/no-shell environments', () => {
  const previous = process.env.ZHIXU_LING_NO_SHELL
  process.env.ZHIXU_LING_NO_SHELL = '1'
  let called = false
  const fakeSpawn = (() => {
    called = true
    return { once() { return this }, unref() { /* noop */ } }
  }) as unknown as Parameters<typeof revealPathInExplorer>[1]
  try {
    assert.equal(revealPathInExplorer('T:\\DSs\\a.txt', fakeSpawn), false)
    assert.equal(called, false)
  } finally {
    if (previous === undefined) delete process.env.ZHIXU_LING_NO_SHELL
    else process.env.ZHIXU_LING_NO_SHELL = previous
  }
})
