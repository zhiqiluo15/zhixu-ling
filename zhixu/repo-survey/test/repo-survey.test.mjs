// repo-survey 无密钥单测：git/非 git 文件清单、统计口径、上限与截断语义、格式化与插件注册。
// 运行：node --test zhixu/repo-survey/test/repo-survey.test.mjs
import { register } from 'tsx/esm/api'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

register({ tsconfig: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)) })
const {
  DEFAULT_MAX_DEPTH,
  SurveyError,
  formatSurveyResult,
  isTestFile,
  surveyRepository,
} = await import('../src/survey.ts')
const { resolveRgPath } = await import('@deepseek-ai/dsh-util-ripgrep')
const { apply } = await import('../src/index.ts')

const rgPath = await resolveRgPath()
const TMP_BASE = process.platform === 'win32' && existsSync('T:\\') ? 'T:\\zhixu-tmp' : tmpdir()

/** 测试用命令执行器：Node 子进程直接跑 git 或打包的 ripgrep。 */
function nodeRunner(command, cwd, options) {
  return new Promise((resolve) => {
    const executable = command.executable === 'rg' ? rgPath : command.executable
    const args = command.executable === 'rg' ? ['--no-config', ...command.argv] : [...command.argv]
    let child
    try {
      child = spawn(executable, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      resolve({ exitCode: null, signal: null, stdout: '', stdoutTruncated: false, stderr: String(error), unavailable: true })
      return
    }
    const chunks = []
    const stderrChunks = []
    let bytes = 0
    let truncated = false
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > options.maxBytes) { truncated = true; return }
      chunks.push(chunk)
    })
    child.stderr.on('data', (chunk) => { stderrChunks.push(chunk) })
    child.on('error', (error) => {
      resolve({ exitCode: null, signal: null, stdout: '', stdoutTruncated: false, stderr: String(error), unavailable: true })
    })
    child.on('close', (exitCode, signal) => {
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(chunks).toString('utf8'),
        stdoutTruncated: truncated,
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      })
    })
  })
}

const run = (command, cwd, options) => nodeRunner(command, cwd, options)

async function makeTempDir() {
  await mkdir(TMP_BASE, { recursive: true })
  return mkdtemp(join(TMP_BASE, 'zhixu-survey-'))
}

function git(cwd, args) {
  execFileSync('git', args, { cwd, stdio: 'ignore' })
}

async function writeFiles(root, files) {
  for (const [relativePath, content] of Object.entries(files)) {
    const absolute = join(root, ...relativePath.split('/'))
    await mkdir(join(absolute, '..'), { recursive: true })
    await writeFile(absolute, content)
  }
}

describe('repo-survey 纯逻辑', () => {
  it('统计 git 仓库：git ls-files 清单、忽略项排除、LOC/测试/扩展名/目录/清单/历史', async () => {
    const dir = await makeTempDir()
    try {
      await writeFiles(dir, {
        '.gitignore': 'node_modules/\n*.log\n',
        'package.json': '{"name":"survey-fixture","version":"1.2.3","description":"fixture repo"}\n',
        'README.md': '# Fixture\n',
        'src/a.ts': 'export const a = 1\nexport const a2 = 2\n',
        'src/b.ts': 'export const b = 3\n',
        'src/deep/c.ts': 'export const c = 4\n',
        'test/a.test.ts': 'import a from "../src/a"\n',
        'logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
        'node_modules/pkg/index.ts': 'export const dep = 1\n',
        'debug.log': 'ignored log\n',
      })
      git(dir, ['init', '-q'])
      git(dir, ['config', 'user.email', 'test@example.com'])
      git(dir, ['config', 'user.name', 'Test'])
      git(dir, ['add', '-A'])
      git(dir, ['commit', '-q', '-m', 'initial commit'])
      // 未跟踪且未被忽略的新文件应计入 git ls-files --others --exclude-standard。
      await writeFiles(dir, { 'src/untracked.ts': 'export const u = 5\nexport const u2 = 6\n' })

      const result = await surveyRepository({ rootDir: dir, rootLabel: '.', maxDepth: 2, history: 5, run })
      assert.equal(result.source, 'git')
      assert.equal(result.complete, true)
      assert.equal(result.truncated, false)
      // 9 = .gitignore, package.json, README.md, src/a.ts, src/b.ts, src/deep/c.ts, test/a.test.ts, logo.png, src/untracked.ts
      assert.equal(result.totals.files, 9)
      assert.equal(result.totals.testFiles, 1)
      assert.equal(result.totals.binaryFiles, 1)
      assert.ok(result.totals.loc > 0)
      // root files: .gitignore, package.json, README.md, logo.png = 4
      assert.equal(result.totals.rootFiles.files, 4)
      assert.equal(result.totals.symlinksSkipped, 0)
      assert.equal(result.totals.missingFiles, 0)
      assert.equal(result.rootPackage?.name, 'survey-fixture')
      assert.equal(result.rootPackage?.version, '1.2.3')
      assert.equal(result.rootPackage?.description, 'fixture repo')

      const ts = result.extensions.find(entry => entry.extension === '.ts')
      assert.ok(ts)
      assert.equal(ts.files, 5) // a.ts, b.ts, deep/c.ts, a.test.ts, untracked.ts
      assert.equal(ts.loc, 2 + 1 + 1 + 1 + 2)
      assert.equal(result.extensions.find(entry => entry.extension === '.png')?.files, 1)
      assert.equal(result.extensions.some(entry => entry.extension === '.log'), false)
      assert.equal(result.extensions.some(entry => entry.extension === '.ts' && entry.files > 5), false)

      const src = result.directories.find(entry => entry.path === 'src')
      assert.deepEqual(src, { path: 'src', depth: 1, files: 4, bytes: src.bytes, loc: 6, testFiles: 0 })
      const deep = result.directories.find(entry => entry.path === 'src/deep')
      assert.equal(deep?.depth, 2)
      assert.equal(deep?.files, 1)
      const testDir = result.directories.find(entry => entry.path === 'test')
      assert.equal(testDir?.testFiles, 1)

      assert.equal(result.manifestCount, 1)
      assert.equal(result.manifests[0]?.path, 'package.json')
      assert.equal(result.manifests[0]?.name, 'survey-fixture')
      assert.equal(result.history.length, 1)
      assert.equal(result.history[0]?.subject, 'initial commit')
      assert.equal(result.commitCount, 1)

      const text = formatSurveyResult(result)
      assert.match(text, /仓库概览：当前工作目录/)
      assert.match(text, /来源：git ls-files/)
      assert.match(text, /完整：是；展示截断：否/)
      assert.match(text, /总计：9 个文件/)
      assert.match(text, /测试文件 1 个/)
      assert.match(text, /根包：survey-fixture 1\.2\.3 — fixture repo/)
      assert.match(text, /package\.json: package\.json \(survey-fixture 1\.2\.3\)/)
      assert.match(text, /initial commit/)
      assert.match(text, /耗时：\d+ ms/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('path 作用域：统计子目录（git ls-files 在子目录内输出相对路径）且 depth/history 参数生效', async () => {
    const dir = await makeTempDir()
    try {
      await writeFiles(dir, {
        'package.json': '{"name":"root-pkg"}\n',
        'src/a.ts': 'const a = 1\n',
        'src/deep/c.ts': 'const c = 2\n',
        'docs/readme.md': '# docs\n',
      })
      git(dir, ['init', '-q'])
      git(dir, ['config', 'user.email', 'test@example.com'])
      git(dir, ['config', 'user.name', 'Test'])
      git(dir, ['add', '-A'])
      git(dir, ['commit', '-q', '-m', 'base'])

      const result = await surveyRepository({
        rootDir: join(dir, 'src'),
        rootLabel: 'src',
        maxDepth: 1,
        history: 0,
        run,
      })
      assert.equal(result.source, 'git')
      assert.equal(result.totals.files, 2)
      assert.deepEqual(result.directories.map(entry => entry.path), ['deep'])
      assert.equal(result.history.length, 0)
      assert.equal(result.commitCount, undefined)
      assert.equal(result.rootPackage, undefined)
      const text = formatSurveyResult(result)
      assert.match(text, /仓库概览：src/)
      assert.match(text, /最近提交：无/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('非 git 目录回退到内置 ripgrep：尊重 .gitignore、含隐藏文件、排除 VCS 与忽略目录', async () => {
    const dir = await makeTempDir()
    try {
      await writeFiles(dir, {
        '.gitignore': 'ignored/\nnode_modules/\n*.log\n',
        'main.ts': 'const main = 1\n',
        '.hidden.ts': 'const hidden = 1\n',
        'ignored/secret.ts': 'const secret = 1\n',
        'node_modules/pkg/index.ts': 'const dep = 1\n',
        'noise.log': 'log\n',
        '.git/config.ts': 'const vcs = 1\n',
      })
      const result = await surveyRepository({ rootDir: dir, rootLabel: '.', maxDepth: 2, history: 5, run })
      assert.equal(result.source, 'ripgrep')
      assert.equal(result.complete, true)
      // main.ts + .hidden.ts + .gitignore
      assert.equal(result.totals.files, 3)
      assert.equal(result.extensions.some(entry => entry.extension === '.log'), false)
      assert.ok(result.notes.some(note => note.includes('内置 ripgrep')))
      assert.equal(result.history.length, 0)
      const text = formatSurveyResult(result)
      assert.match(text, /最近提交：不可用/)
      assert.match(text, /内置 ripgrep 文件清单/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('maxFiles 超限时 complete=false 并说明；展示表超限时 truncated=true 且省略项计入总计', async () => {
    const dir = await makeTempDir()
    try {
      const files = {}
      for (let index = 1; index <= 13; index += 1) files[`f${String(index)}.e${String(index)}`] = `line ${index}\n`
      await writeFiles(dir, files)

      const capped = await surveyRepository({ rootDir: dir, rootLabel: '.', maxFiles: 5, run })
      assert.equal(capped.complete, false)
      assert.equal(capped.totals.files, 5)
      assert.ok(capped.notes.some(note => note.includes('maxFiles=5')))
      const cappedText = formatSurveyResult(capped)
      assert.match(cappedText, /完整：否/)
      assert.match(cappedText, /文件清单共 13 个，超过上限 maxFiles=5/)

      const display = await surveyRepository({ rootDir: dir, rootLabel: '.', run })
      assert.equal(display.complete, true)
      assert.equal(display.truncated, true)
      assert.equal(display.totals.files, 13)
      assert.equal(display.extensions.length, 12)
      assert.equal(display.otherExtensions?.count, 1)
      assert.equal(display.otherExtensions?.files, 1)
      assert.equal(display.extensions.reduce((sum, entry) => sum + entry.files, 0) + (display.otherExtensions?.files ?? 0), 13)
      const displayText = formatSurveyResult(display)
      assert.match(displayText, /展示截断：是/)
      assert.match(displayText, /其他 1 种扩展名/)
      assert.match(displayText, /扩展名表按字节只列前 12 种/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('目标不存在时抛出 SURVEY_TARGET_INVALID', async () => {
    await assert.rejects(
      () => surveyRepository({ rootDir: join(TMP_BASE, 'no-such-dir-zhixu-survey'), rootLabel: 'missing', run }),
      (error) => error instanceof SurveyError && error.code === 'SURVEY_TARGET_INVALID',
    )
  })

  it('测试文件口径与默认深度常量', () => {
    assert.equal(DEFAULT_MAX_DEPTH, 2)
    assert.equal(isTestFile('src/a.test.ts'), true)
    assert.equal(isTestFile('tests/fixture.js'), true)
    assert.equal(isTestFile('test_utils.py'), true)
    assert.equal(isTestFile('pkg/foo_test.go'), true)
    assert.equal(isTestFile('src/a.ts'), false)
  })

  it('插件注册 repo_survey 并校验参数', async () => {
    let tool
    apply({ tools: { register(value) { tool = value } }, subprocess: {}, workingDirectory: {} }, {})
    assert.ok(tool)
    assert.equal(tool.name, 'repo_survey')
    assert.match(tool.description, /git ls-files/)
    assert.deepEqual(Object.keys(tool.parameters.properties), ['path', 'maxDepth', 'history'])
    await assert.rejects(() => tool.execute({ maxDepth: 99 }, { signal: new AbortController().signal }), /maxDepth/)
    await assert.rejects(() => tool.execute({ history: -1 }, { signal: new AbortController().signal }), /history/)
    await assert.rejects(() => tool.execute({ path: '  ' }, { signal: new AbortController().signal }), /path must be a non-empty string/)
  })
})
