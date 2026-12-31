// 智序 CLI 无密钥契约测试：版本、profile 组装、--patch 覆盖、ACP initialize 握手与干净退出。
// 运行：node --test zhixu/cli/test/cli.test.mjs
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'

const ZHIXU = fileURLToPath(new URL('../bin/zhixu.mjs', import.meta.url))
const pkg = JSON.parse(await import('node:fs').then(fs => fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')))

let tmp
before(() => { tmp = mkdtempSync(join(tmpdir(), 'zhixu-cli-test-')) })
after(() => {
  try { rmSync(tmp, { recursive: true, force: true }) } catch {}
})

function cleanEnv(home) {
  const { DEEPSEEK_API_KEY: _removed, ...rest } = process.env
  return { ...rest, DSH_HOME: home }
}

function runCli(args, home) {
  return spawnSync(process.execPath, [ZHIXU, ...args], {
    env: cleanEnv(home),
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
  })
}

describe('zhixu CLI (M1)', () => {
  it('reports its own package version', () => {
    const result = runCli(['--version'], join(tmp, 'home-version'))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), pkg.version)
  })

  it('composes the acp profile from the zhixu minimal bundle', () => {
    const result = runCli(['--profile', 'acp', '--dump-config'], join(tmp, 'home-dump'))
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /# == @zhixu\/harness-acp/)
    assert.match(result.stdout, /- id: acp-app-startup/)
    assert.match(result.stdout, /- id: acp\n\s+name: '@deepseek-ai\/dsh-acp'/)
    assert.match(result.stdout, /- id: system-prompt/)
    assert.match(result.stdout, /- id: approval/)
    assert.match(result.stdout, /- id: zhixu-capabilities\n\s+name: '@zhixu\/capabilities'/)
    assert.match(result.stdout, /- id: zhixu-guard\n\s+name: '@zhixu\/guard'/)
    assert.match(result.stdout, /- id: zhixu-prompt-contract\n\s+name: '@zhixu\/prompt-contract'/)
    assert.match(result.stdout, /- id: system-prompt[\s\S]*?includeHarnessIdentity: false/)
    assert.match(result.stdout, /- id: llm-pi-ai\n\s+name: '@deepseek-ai\/dsh-llm-pi-ai'/)
    assert.match(result.stdout, /minimax-cn:[\s\S]*?apiKeyEnv: MINIMAX_API_KEY/)
    assert.match(result.stdout, /zai-coding-cn:[\s\S]*?apiKeyEnv: GLM_API_KEY/)
    assert.match(result.stdout, /moonshotai-cn:[\s\S]*?apiKeyEnv: KIMI_API_KEY/)
    assert.match(result.stdout, /tencent-tokenhub:[\s\S]*?apiKeyEnv: TENCENT_API_KEY/)
    assert.match(result.stdout, /tencent-tokenhub:[\s\S]*?baseURL: https:\/\/tokenhub\.tencentmaas\.com\/v1/)
    assert.match(result.stdout, /id: kimi-k3\.2-flash[\s\S]*?supportsMidConvoSystemMessages: true[\s\S]*?supportsMidConvoToolAdditions: true/)
    assert.match(result.stdout, /id: spill-policy[\s\S]*?maxInlineTokens: 6000/)
  })

  it('applies a --patch overlay over the zhixu profile (智灵兼容契约)', () => {
    const home = join(tmp, 'home-patch')
    const patchFile = join(tmp, 'user.patch.yml')
    writeFileSync(patchFile, [
      '- id: system-prompt',
      '  config:',
      '    personaPrefix: |-',
      '      You are a coding agent powered by the {{model}} model.',
      '    personaSuffix: |-',
      '      TEST-IDENTITY-MARKER',
      '- id: tool-todo',
      '  disabled: true',
      '- id: zhixu-capabilities',
      '  config:',
      '    mode: core',
      '',
    ].join('\n'), 'utf8')
    const result = runCli(['--profile', 'acp', '--patch', patchFile, '--dump-config'], home)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /TEST-IDENTITY-MARKER/)
    assert.match(result.stdout, /- id: tool-todo\n\s+name: '@deepseek-ai\/dsh-tool-todo'[\s\S]*?\n\s+disabled: true/)
    assert.match(result.stdout, /- id: zhixu-capabilities[\s\S]*?mode: core/)
  })

  it('serves an ACP initialize handshake on stdio and exits cleanly on EOF', async () => {
    const home = join(tmp, 'home-acp')
    const child = spawn(process.execPath, [ZHIXU, '--profile', 'acp'], {
      env: cleanEnv(home),
      cwd: tmp,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })))
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientInfo: { name: 'zhixu-test', version: '0.1.0' }, clientCapabilities: {} },
    }) + '\n')
    const deadline = Date.now() + 60000
    let response
    while (Date.now() < deadline) {
      const line = stdout.split('\n').find(entry => entry.trim().startsWith('{'))
      if (line) {
        response = JSON.parse(line)
        break
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    child.stdin.end()
    const exit = await exited
    assert.ok(response, `no initialize response; stderr=${stderr}`)
    assert.equal(response.id, 1)
    assert.equal(response.result.protocolVersion, 1)
    assert.equal(typeof response.result.agentInfo?.name, 'string')
    assert.equal(response.result._meta?.zhixu?.protocol, 1)
    assert.ok(Array.isArray(response.result._meta.zhixu.features))
    assert.equal(exit.code, 0, `ACP process exit: ${JSON.stringify(exit)} stderr=${stderr}`)
    assert.doesNotMatch(stderr, /did not activate|startup failed/)
  })
})
