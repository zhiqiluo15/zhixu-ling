// everything 无密钥单测：参数构造、JSON 解析、截断语义、格式化与插件注册/参数校验。
// 运行：node --test zhixu/everything/test/everything.test.mjs
import { register } from 'tsx/esm/api'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

register({ tsconfig: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)) })
const {
  buildEverythingArgs,
  formatEverythingResult,
  normalizeExtensionFilter,
  parseEverythingJson,
} = await import('../src/everything.ts')
const { apply } = await import('../src/index.ts')

const base = { query: 'report', maxResults: 25, sort: 'date_modified', type: 'files' }

describe('everything 纯逻辑', () => {
  it('构造 es.exe 参数：多取一条判截断、JSON+ISO 日期、排序与类型过滤', () => {
    assert.deepEqual(buildEverythingArgs(base), [
      '-n', '26', '-timeout', '5000', '-json', '-size', '-dm', '-date-format', '1',
      '-sort', 'date-modified-descending', '/a-d', 'report',
    ])
    assert.deepEqual(buildEverythingArgs({
      query: ' report ', path: 'T:\\work', ext: 'pdf;docx', maxResults: 5, sort: 'size', type: 'all',
    }), [
      '-n', '6', '-timeout', '5000', '-json', '-size', '-dm', '-date-format', '1',
      '-sort', 'size-descending', '-path', 'T:\\work', 'report ext:pdf;docx',
    ])
    const folders = buildEverythingArgs({ ...base, type: 'folders' })
    assert.ok(folders.includes('/ad'))
    assert.equal(folders.includes('/a-d'), false)
  })

  it('扩展名过滤规范化与非法输入拒绝', () => {
    assert.equal(normalizeExtensionFilter(' .PDF, docx;pdf  png '), 'pdf;docx;png')
    assert.throws(() => normalizeExtensionFilter('  '), /at least one extension/)
    assert.throws(() => normalizeExtensionFilter('pdf,bad/ext'), /invalid extension/)
    assert.throws(() => normalizeExtensionFilter('*.pdf'), /invalid extension/)
  })

  it('解析 es.exe JSON 输出（含中文路径、多行数组、空输出）', () => {
    assert.deepEqual(parseEverythingJson(''), [])
    const output = '[{"filename":"T:\\\\zhixu-tmp\\\\智序探针.txt","size":7,"date_modified":"2026-12-23T00:18:12"},\n'
      + '{"filename":"T:\\\\a\\\\b.json","size":13,"date_modified":"2026-12-23T00:18:22"}]\n'
    assert.deepEqual(parseEverythingJson(output), [
      { filename: 'T:\\zhixu-tmp\\智序探针.txt', size: 7, date_modified: '2026-12-23T00:18:12' },
      { filename: 'T:\\a\\b.json', size: 13, date_modified: '2026-12-23T00:18:22' },
    ])
    assert.throws(() => parseEverythingJson('not json'), /malformed Everything JSON/)
    assert.throws(() => parseEverythingJson('{}'), /expected an array/)
  })

  it('格式化结果：显式 returned/truncated/耗时/口径与空结果提示', () => {
    const entries = [
      { filename: 'T:\\a\\b.txt', size: 1234, date_modified: '2026-12-23T00:18:22' },
      { filename: 'C:\\x\\y.md', date_modified: '2026-12-22T10:00:00' },
    ]
    const truncated = formatEverythingResult({ ...base, ext: 'pdf' }, entries, true, 63)
    assert.match(truncated, /Everything 全盘文件定位（来源：本机 Everything NTFS 索引/)
    assert.match(truncated, /查询：report（扩展名=pdf；类型=文件；排序=修改时间倒序；上限=25）/)
    assert.match(truncated, /返回 2 条 \| truncated=true \| 耗时 63 ms/)
    assert.match(truncated, /- T:\\a\\b\.txt \| 1,234 B \| 2026-12-23T00:18:22/)
    assert.match(truncated, /- C:\\x\\y\.md \| 大小未知 \| 2026-12-22T10:00:00/)
    assert.match(truncated, /结果已截断：只显示前 25 条/)
    const empty = formatEverythingResult(base, [], false, 12)
    assert.match(empty, /未找到匹配项/)
    assert.doesNotMatch(empty, /truncated=/)
  })

  it('工具执行：成功截断、es.exe 启动失败与 IPC 失败都给出可读结果', async () => {
    const registerTool = (spawn) => {
      let tool
      apply({ tools: { register(value) { tool = value } }, subprocess: { spawn }, workingDirectory: {} }, {})
      return tool
    }
    const signal = new AbortController().signal

    const okTool = registerTool(async () => ({
      done: Promise.resolve({ exitCode: 0, signal: null }),
      collected: {
        stdout: { readFrom: () => ({ text: JSON.stringify([
          { filename: 'T:\\a\\one.txt', size: 10, date_modified: '2026-12-23T00:00:00' },
          { filename: 'T:\\a\\two.txt', size: 20, date_modified: '2026-12-23T00:00:00' },
          { filename: 'T:\\a\\three.txt', size: 30, date_modified: '2026-12-23T00:00:00' },
        ]) }) },
        stderr: { readFrom: () => ({ text: '' }) },
      },
    }))
    const ok = await okTool.execute({ query: 'one', maxResults: 2 }, { signal })
    assert.equal(ok.ok, true)
    assert.match(ok.message, /返回 2 条 \| truncated=true \| 耗时 \d+ ms/)
    assert.match(ok.message, /T:\\a\\one\.txt/)
    assert.doesNotMatch(ok.message, /three\.txt/)

    const missingTool = registerTool(async () => { throw new Error('spawn ENOENT') })
    const missing = await missingTool.execute({ query: 'one' }, { signal })
    assert.equal(missing.ok, false)
    assert.match(missing.message, /Everything 搜索不可用：无法启动 es\.exe/)
    assert.match(missing.message, /glob\/grep/)

    const ipcTool = registerTool(async () => ({
      done: Promise.resolve({ exitCode: 8, signal: null }),
      collected: {
        stdout: { readFrom: () => ({ text: '' }) },
        stderr: { readFrom: () => ({ text: 'Error 8: Everything IPC not found.' }) },
      },
    }))
    const ipc = await ipcTool.execute({ query: 'one' }, { signal })
    assert.equal(ipc.ok, false)
    assert.match(ipc.message, /Everything 搜索失败（es\.exe exit 8）/)
    assert.match(ipc.message, /正常模式未运行或 IPC 不通/)
  })

  it('插件注册 everything_search 并校验参数', async () => {
    let tool
    apply({ tools: { register(value) { tool = value } }, subprocess: {}, workingDirectory: {} }, {})
    assert.ok(tool)
    assert.equal(tool.name, 'everything_search')
    assert.match(tool.description, /Everything index/)
    assert.deepEqual(Object.keys(tool.parameters.properties), ['query', 'path', 'ext', 'maxResults', 'sort', 'type'])
    const signal = new AbortController().signal
    await assert.rejects(() => tool.execute({ query: '  ' }, { signal }), /query must be a non-empty string/)
    await assert.rejects(() => tool.execute({ query: '-foo' }, { signal }), /must not start with "-"/)
    await assert.rejects(() => tool.execute({ query: 'x', path: ' ' }, { signal }), /path must be a non-empty string/)
    await assert.rejects(() => tool.execute({ query: 'x', ext: 'bad/ext' }, { signal }), /invalid extension/)
    await assert.rejects(() => tool.execute({ query: 'x', maxResults: 0 }, { signal }), /between 1 and 100/)
    await assert.rejects(() => tool.execute({ query: 'x', maxResults: 101 }, { signal }), /between 1 and 100/)
    await assert.rejects(() => tool.execute({ query: 'x', sort: 'hot' }, { signal }), /sort.*must be one of/)
    await assert.rejects(() => tool.execute({ query: 'x', type: 'dirs' }, { signal }), /type.*must be one of/)
  })
})
