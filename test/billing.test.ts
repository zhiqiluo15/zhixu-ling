import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { collectDeepSeekKeys, fetchBalances } from '../src/billing.ts'
import { buildUpstreamEnv, loadConfig } from '../src/config.ts'
import { clearApiKey, clearProviderKey, getCredentialStatus, saveApiKey, saveProviderKey } from '../src/credentials.ts'

function stubFetch(seen: Array<{ url: string; auth: string }>): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    const auth = headers.Authorization ?? ''
    seen.push({ url: String(url), auth })
    if (auth.includes('sk-one-123456')) {
      return new Response(
        JSON.stringify({
          is_available: true,
          balance_infos: [
            { currency: 'CNY', total_balance: '12.34', granted_balance: '2.00', topped_up_balance: '10.34' },
          ],
        }),
        { status: 200 },
      )
    }
    return new Response('unauthorized', { status: 401 })
  }) as typeof fetch
}

test('billing queries every DeepSeek key with masked output and per-key errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-billing-'))
  const envPath = join(dir, '.env')
  writeFileSync(
    envPath,
    [
      'DEEPSEEK_API_KEY=sk-one-1234567890-abcd',
      'DEEPSEEK_API_KEY_2=sk-two-0987654321-wxyz',
      'MINIMAX_API_KEY=not-deepseek',
    ].join('\n'),
  )
  const saved = {
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
    DEEPSEEK_API_KEY_2: process.env.DEEPSEEK_API_KEY_2,
  }
  delete process.env.DEEPSEEK_API_KEY
  delete process.env.DEEPSEEK_API_KEY_2
  try {
    const keys = collectDeepSeekKeys(envPath)
    assert.deepEqual(keys.map(item => item.name), ['DEEPSEEK_API_KEY', 'DEEPSEEK_API_KEY_2'])

    const seen: Array<{ url: string; auth: string }> = []
    const result = await fetchBalances(envPath, stubFetch(seen))
    assert.equal(seen.filter(item => item.url.includes('api.deepseek.com')).length, 2)
    assert.ok(seen.some(item => item.url === 'https://api.minimaxi.com/account/query_balance'))
    assert.equal(result.balances.length, 3)

    const first = result.balances[0]
    assert.equal(first.name, 'DEEPSEEK_API_KEY')
    assert.equal(first.providerName, 'DeepSeek')
    assert.equal(first.ok, true)
    assert.equal(first.totalBalance, '12.34')
    assert.equal(first.grantedBalance, '2.00')
    assert.equal(first.toppedUpBalance, '10.34')
    assert.equal(first.currency, 'CNY')
    assert.ok(!first.maskedKey.includes('sk-one-1234567890-abcd'))
    assert.ok(first.maskedKey.includes('****'))

    const second = result.balances[1]
    assert.equal(second.name, 'DEEPSEEK_API_KEY_2')
    assert.equal(second.ok, false)
    assert.ok(second.error?.includes('HTTP 401'))
    assert.ok(!second.maskedKey.includes('sk-two-0987654321-wxyz'))

    const third = result.balances[2]
    assert.equal(third.provider, 'minimax')
    assert.equal(third.ok, false)
    assert.ok(third.error?.includes('HTTP 401'))
  } finally {
    if (saved.DEEPSEEK_API_KEY === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = saved.DEEPSEEK_API_KEY
    if (saved.DEEPSEEK_API_KEY_2 === undefined) delete process.env.DEEPSEEK_API_KEY_2
    else process.env.DEEPSEEK_API_KEY_2 = saved.DEEPSEEK_API_KEY_2
    rmSync(dir, { recursive: true, force: true })
  }
})

test('billing queries MiniMax, GLM and Kimi balances', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-billing-multi-'))
  const envPath = join(dir, '.env')
  writeFileSync(
    envPath,
    [
      'MINIMAX_API_KEY=mm-balance-1234567890',
      'GLM_API_KEY=glm-balance-1234567890',
      'KIMI_API_KEY=sk-kimi-balance-1234567890',
    ].join('\n'),
  )
  const saved = Object.fromEntries(
    ['MINIMAX_API_KEY', 'GLM_API_KEY', 'KIMI_API_KEY', 'DEEPSEEK_API_KEY'].map(key => [key, process.env[key]]),
  ) as Record<string, string | undefined>
  for (const key of Object.keys(saved)) delete process.env[key]
  try {
    const seen: string[] = []
    const stub = (async (url: string | URL | Request) => {
      const target = String(url)
      seen.push(target)
      if (target === 'https://api.minimaxi.com/account/query_balance') {
        return new Response(JSON.stringify({
          available_amount: '44.75',
          cash_balance: '30.00',
          voucher_balance: '14.75',
          base_resp: { status_code: 0, status_msg: 'success' },
        }), { status: 200 })
      }
      if (target === 'https://open.bigmodel.cn/api/biz/account/query-customer-account-report') {
        return new Response(JSON.stringify({
          code: 200,
          success: true,
          data: {
            availableBalance: 19.78995352,
            balance: 19.78995352,
            rechargeAmount: 20,
            giveAmount: 0,
          },
        }), { status: 200 })
      }
      if (target === 'https://api.moonshot.cn/v1/users/me/balance') {
        return new Response(JSON.stringify({
          code: 0,
          status: true,
          data: { available_balance: 49.31, voucher_balance: 0, cash_balance: 49.31 },
        }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch
    const result = await fetchBalances(envPath, stub)
    assert.deepEqual(result.balances.map(entry => entry.provider), ['minimax', 'glm', 'kimi'])
    assert.deepEqual(seen.sort(), [
      'https://api.minimaxi.com/account/query_balance',
      'https://api.moonshot.cn/v1/users/me/balance',
      'https://open.bigmodel.cn/api/biz/account/query-customer-account-report',
    ])

    const minimax = result.balances[0]
    assert.equal(minimax.providerName, 'MiniMax')
    assert.equal(minimax.ok, true)
    assert.equal(minimax.currency, 'CNY')
    assert.equal(minimax.totalBalance, '44.75')
    assert.equal(minimax.grantedBalance, '14.75')
    assert.equal(minimax.toppedUpBalance, '30.00')
    assert.ok(!minimax.maskedKey.includes('mm-balance-1234567890'))

    const glm = result.balances[1]
    assert.equal(glm.providerName, 'GLM')
    assert.equal(glm.ok, true)
    assert.equal(glm.currency, 'CNY')
    assert.equal(glm.totalBalance, '19.78995352')
    assert.equal(glm.grantedBalance, '0')
    assert.equal(glm.toppedUpBalance, '20')
    assert.ok(!glm.maskedKey.includes('glm-balance-1234567890'))

    const kimi = result.balances[2]
    assert.equal(kimi.providerName, 'Kimi')
    assert.equal(kimi.ok, true)
    assert.equal(kimi.currency, 'CNY')
    assert.equal(kimi.totalBalance, '49.31')
    assert.equal(kimi.toppedUpBalance, '49.31')
    assert.ok(!kimi.maskedKey.includes('sk-kimi-balance-1234567890'))
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('billing reports Tencent as unsupported without issuing a network request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-billing-tencent-'))
  const envPath = join(dir, '.env')
  writeFileSync(
    envPath,
    'TENCENT_API_KEY=sk-tencent-balance-1234567890\nMINIMAX_API_KEY=mm-balance-1234567890\n',
  )
  const saved = Object.fromEntries(
    ['TENCENT_API_KEY', 'MINIMAX_API_KEY', 'GLM_API_KEY', 'KIMI_API_KEY', 'DEEPSEEK_API_KEY'].map(key => [key, process.env[key]]),
  ) as Record<string, string | undefined>
  for (const key of Object.keys(saved)) delete process.env[key]
  try {
    const seen: string[] = []
    const stub = (async (url: string | URL | Request) => {
      const target = String(url)
      seen.push(target)
      if (target === 'https://api.minimaxi.com/account/query_balance') {
        return new Response(JSON.stringify({ available_amount: '1.00', base_resp: { status_code: 0 } }), { status: 200 })
      }
      throw new Error(`unexpected URL ${target}`)
    }) as typeof fetch
    const result = await fetchBalances(envPath, stub)
    assert.deepEqual(result.balances.map(entry => entry.provider), ['minimax', 'tencent'])
    assert.equal(seen.some(url => url.includes('tencentmaas')), false, 'Tencent must not send a balance request')
    const tencent = result.balances[1]
    assert.equal(tencent.providerName, '腾讯')
    assert.equal(tencent.ok, false)
    assert.match(tencent.error || '', /暂不支持通过 API Key 查询余额/)
    assert.ok(!tencent.maskedKey?.includes('sk-tencent-balance-1234567890'))
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('billing reports MiniMax/Kimi API errors without failing other providers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-billing-errors-'))
  const envPath = join(dir, '.env')
  writeFileSync(envPath, 'MINIMAX_API_KEY=mm-err-1234567890\nKIMI_API_KEY=kimi-err-1234567890\n')
  const saved = Object.fromEntries(
    ['MINIMAX_API_KEY', 'KIMI_API_KEY', 'GLM_API_KEY', 'DEEPSEEK_API_KEY'].map(key => [key, process.env[key]]),
  ) as Record<string, string | undefined>
  for (const key of Object.keys(saved)) delete process.env[key]
  try {
    const stub = (async (url: string | URL | Request) => {
      if (String(url).includes('minimaxi.com')) {
        return new Response(JSON.stringify({ base_resp: { status_code: 1004, status_msg: 'bad key' } }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 401, status: false, error: { message: 'unauthorized' } }), { status: 200 })
    }) as typeof fetch
    const result = await fetchBalances(envPath, stub)
    assert.deepEqual(result.balances.map(entry => entry.provider), ['minimax', 'kimi'])
    assert.equal(result.balances[0].ok, false)
    assert.match(result.balances[0].error || '', /1004.*bad key/)
    assert.equal(result.balances[1].ok, false)
    assert.match(result.balances[1].error || '', /unauthorized/)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('credentials precedence: app-saved file > env > legacy .env, clear falls back to env', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-cred-'))
  const legacyPath = join(dir, 'legacy.env')
  const credentialsPath = join(dir, 'data', 'credentials.env')
  writeFileSync(legacyPath, 'DEEPSEEK_API_KEY=sk-legacy-123456\nDEEPSEEK_BASE_URL=https://legacy.example\n')
  const config = loadConfig(
    { dataDir: join(dir, 'data'), dotenvPath: legacyPath, credentialsPath, dsh: { bin: 'fake' } },
    join(dir, 'absent-config.json'),
  [],
  )
  const saved = process.env.DEEPSEEK_API_KEY
  const savedBase = process.env.DEEPSEEK_BASE_URL
  delete process.env.DEEPSEEK_API_KEY
  delete process.env.DEEPSEEK_BASE_URL
  try {
    const legacy = getCredentialStatus(config)
    assert.equal(legacy.configured, true)
    assert.equal(legacy.source, 'legacy')
    assert.equal(legacy.baseUrl, 'https://legacy.example')
    assert.ok(!legacy.maskedKey?.includes('legacy-123456'))

    saveApiKey(config, 'sk-user-abcdef123456', 'https://user.example/v1/')
    const fromFile = getCredentialStatus(config)
    assert.equal(fromFile.source, 'credentials')
    assert.equal(fromFile.baseUrl, 'https://user.example/v1')
    assert.ok(!fromFile.maskedKey?.includes('user-abcdef123456'))
    assert.equal(buildUpstreamEnv(config).DEEPSEEK_API_KEY, 'sk-user-abcdef123456')
    assert.equal(buildUpstreamEnv(config).DEEPSEEK_BASE_URL, 'https://user.example/v1')

    process.env.DEEPSEEK_API_KEY = 'sk-env-999999'
    process.env.DEEPSEEK_BASE_URL = 'https://env.example'
    const stillFile = getCredentialStatus(config)
    assert.equal(stillFile.source, 'credentials', 'app-saved key overrides process env')
    assert.equal(stillFile.maskedKey, fromFile.maskedKey)
    assert.equal(stillFile.baseUrl, 'https://user.example/v1')
    assert.equal(stillFile.envKeyDetected, true)
    assert.equal(buildUpstreamEnv(config).DEEPSEEK_API_KEY, 'sk-user-abcdef123456')
    assert.equal(buildUpstreamEnv(config).DEEPSEEK_BASE_URL, 'https://user.example/v1')

    clearApiKey(config)
    const fromEnv = getCredentialStatus(config)
    assert.equal(fromEnv.source, 'env')
    assert.equal(fromEnv.baseUrl, 'https://env.example')
    assert.equal(buildUpstreamEnv(config).DEEPSEEK_API_KEY, 'sk-env-999999')
  } finally {
    if (saved === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = saved
    if (savedBase === undefined) delete process.env.DEEPSEEK_BASE_URL
    else process.env.DEEPSEEK_BASE_URL = savedBase
    rmSync(dir, { recursive: true, force: true })
  }
})

test('saveApiKey preserves other entries and rejects invalid input', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-cred-save-'))
  const legacyPath = join(dir, 'legacy.env')
  const credentialsPath = join(dir, 'credentials.env')
  writeFileSync(credentialsPath, '# my keys\nDEEPSEEK_API_KEY_2=sk-second-123456\nOTHER=x\n')
  const config = loadConfig(
    { dataDir: join(dir, 'data'), dotenvPath: legacyPath, credentialsPath, dsh: { bin: 'fake' } },
    join(dir, 'absent-config.json'),
  [],
  )
  const saved = process.env.DEEPSEEK_API_KEY
  delete process.env.DEEPSEEK_API_KEY
  try {
    saveApiKey(config, 'sk-new-1234567890', '')
    const content = readFileSync(credentialsPath, 'utf8')
    assert.ok(content.includes('DEEPSEEK_API_KEY=sk-new-1234567890'))
    assert.ok(content.includes('DEEPSEEK_API_KEY_2=sk-second-123456'))
    assert.ok(content.includes('OTHER=x'))
    assert.ok(!content.includes('DEEPSEEK_BASE_URL='))
    assert.throws(() => saveApiKey(config, 'bad key'), /不能包含空白字符/)
    assert.throws(() => saveApiKey(config, 'sk-ok-1234567890', 'ftp://example.com'), /http/)

    // 官方根地址会被规范化为 DSH 使用的 Anthropic Messages 端点。
    const official = saveApiKey(config, 'sk-official-1234567890', 'https://api.deepseek.com')
    assert.equal(official.baseUrl, 'https://api.deepseek.com/anthropic')

    // 清除只删除本机保存的主 Key / Base URL，保留其它条目。
    const cleared = clearApiKey(config)
    assert.equal(cleared.configured, false)
    const afterClear = readFileSync(credentialsPath, 'utf8')
    assert.ok(!afterClear.includes('DEEPSEEK_API_KEY='))
    assert.ok(afterClear.includes('DEEPSEEK_API_KEY_2=sk-second-123456'))
    assert.ok(afterClear.includes('OTHER=x'))
  } finally {
    if (saved === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test('saveProviderKey stores MiniMax/GLM/Kimi/Tencent keys separately and clearProviderKey removes only the target', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-provider-cred-'))
  const legacyPath = join(dir, 'legacy.env')
  const credentialsPath = join(dir, 'credentials.env')
  writeFileSync(legacyPath, 'MINIMAX_API_KEY=mm-legacy-123456\n')
  const config = loadConfig(
    { dataDir: join(dir, 'data'), dotenvPath: legacyPath, credentialsPath, dsh: { bin: 'fake' } },
    join(dir, 'absent-config.json'),
  [],
  )
  try {
    saveApiKey(config, 'sk-deepseek-1234567890', '')
    saveProviderKey(config, 'minimax', 'mm-local-1234567890')
    saveProviderKey(config, 'glm', 'glm-local-1234567890')
    saveProviderKey(config, 'kimi', 'kimi-local-1234567890')
    saveProviderKey(config, 'tencent', 'tc-local-1234567890')
    const content = readFileSync(credentialsPath, 'utf8')
    assert.ok(content.includes('MINIMAX_API_KEY=mm-local-1234567890'))
    assert.ok(content.includes('GLM_API_KEY=glm-local-1234567890'))
    assert.ok(content.includes('KIMI_API_KEY=kimi-local-1234567890'))
    assert.ok(content.includes('TENCENT_API_KEY=tc-local-1234567890'))
    const status = getCredentialStatus(config)
    const byId = Object.fromEntries(status.providers.map(item => [item.id, item]))
    assert.equal(byId.minimax.source, 'credentials')
    assert.equal(byId.minimax.keyEnv, 'MINIMAX_API_KEY')
    assert.ok(byId.minimax.maskedKey?.startsWith('mm'))
    assert.equal(byId.glm.source, 'credentials')
    assert.equal(byId.kimi.source, 'credentials')
    assert.equal(byId.tencent.source, 'credentials')
    assert.equal(byId.tencent.name, '腾讯')
    assert.equal(byId.tencent.keyEnv, 'TENCENT_API_KEY')
    assert.ok(byId.tencent.maskedKey?.startsWith('tc-'))
    assert.equal(buildUpstreamEnv(config).MINIMAX_API_KEY, 'mm-local-1234567890')
    assert.equal(buildUpstreamEnv(config).GLM_API_KEY, 'glm-local-1234567890')
    assert.equal(buildUpstreamEnv(config).KIMI_API_KEY, 'kimi-local-1234567890')
    assert.equal(buildUpstreamEnv(config).TENCENT_API_KEY, 'tc-local-1234567890')

    clearProviderKey(config, 'minimax')
    const after = getCredentialStatus(config)
    const afterById = Object.fromEntries(after.providers.map(item => [item.id, item]))
    assert.equal(afterById.minimax.source, 'legacy', 'clearing local MiniMax key falls back to legacy .env')
    assert.equal(afterById.glm.source, 'credentials')
    assert.equal(afterById.kimi.source, 'credentials')
    assert.equal(afterById.tencent.source, 'credentials')
    clearProviderKey(config, 'tencent')
    const cleared = getCredentialStatus(config)
    const clearedById = Object.fromEntries(cleared.providers.map(item => [item.id, item]))
    assert.equal(clearedById.tencent.source, null, 'clearing Tencent key removes the credential entry')
    assert.equal(after.source, 'credentials', 'DeepSeek key untouched')
    assert.throws(() => saveProviderKey(config, 'unknown', 'k'), /未知的模型厂商/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
