// repo-survey 基准：对给定目录重复运行采集并报告耗时（中位数/最小/最大）。
// 运行：node zhixu/repo-survey/bench/bench.mjs <目录> [轮数]
import { register } from 'tsx/esm/api'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'

register({ tsconfig: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)) })
const { formatSurveyResult, surveyRepository } = await import('../src/survey.ts')
const { resolveRgPath } = await import('@deepseek-ai/dsh-util-ripgrep')

const rgPath = await resolveRgPath()
const target = resolve(process.argv[2] ?? process.cwd())
const rounds = Number.parseInt(process.argv[3] ?? '5', 10)
const maxFilesArg = process.argv.find(arg => arg.startsWith('--max-files='))
const maxFiles = maxFilesArg === undefined ? undefined : Number.parseInt(maxFilesArg.slice('--max-files='.length), 10)

function run(command, cwd, options) {
  return new Promise((resolvePromise) => {
    const executable = command.executable === 'rg' ? rgPath : command.executable
    const args = command.executable === 'rg' ? ['--no-config', ...command.argv] : [...command.argv]
    const child = spawn(executable, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const chunks = []
    const stderrChunks = []
    let bytes = 0
    let truncated = false
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > options.maxBytes) { truncated = true; return }
      chunks.push(chunk)
    })
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk))
    child.on('error', (error) => resolvePromise({ exitCode: null, signal: null, stdout: '', stdoutTruncated: false, stderr: String(error), unavailable: true }))
    child.on('close', (exitCode, signal) => resolvePromise({
      exitCode,
      signal,
      stdout: Buffer.concat(chunks).toString('utf8'),
      stdoutTruncated: truncated,
      stderr: Buffer.concat(stderrChunks).toString('utf8'),
    }))
  })
}

const elapsed = []
let last
for (let round = 0; round < rounds; round += 1) {
  const started = Date.now()
  last = await surveyRepository({ rootDir: target, rootLabel: '.', maxDepth: 2, history: 5, ...maxFiles !== undefined ? { maxFiles } : {}, run })
  elapsed.push(Date.now() - started)
}
const sorted = [...elapsed].sort((a, b) => a - b)
const median = sorted[Math.floor(sorted.length / 2)]
console.log(JSON.stringify({
  target,
  rounds,
  elapsedMs: elapsed,
  minMs: sorted[0],
  medianMs: median,
  maxMs: sorted[sorted.length - 1],
  source: last.source,
  complete: last.complete,
  truncated: last.truncated,
  files: last.totals.files,
  bytes: last.totals.bytes,
  loc: last.totals.loc,
  testFiles: last.totals.testFiles,
}, null, 2))
if (process.argv.includes('--print')) console.log(`\n${formatSurveyResult(last)}`)
