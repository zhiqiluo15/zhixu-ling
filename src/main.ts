import { join } from 'node:path'
import { loadConfig, migrateLegacyUserData, resolveUserConfigPath, type GatewayConfig } from './config.ts'
import { loadFeatures } from './features.ts'
import { GATEWAY_RESTART_EXIT_CODE } from './protocol.ts'
import { createGateway } from './server.ts'

const args = process.argv.slice(2)
let explicitConfig: string | undefined
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--config' && args[i + 1]) {
    explicitConfig = args[i + 1]
    i++
  }
}

let configPath = explicitConfig
if (!configPath) {
  const resolved = resolveUserConfigPath()
  const migration = migrateLegacyUserData(resolved.userRoot)
  if (migration.migrated) {
    console.log(
      `zhixu-ling migrated legacy ${migration.items.join(', ')} from ${migration.from} to ${migration.to}`,
    )
  }
  configPath = resolved.configPath
  console.log(`zhixu-ling user root: ${resolved.userRoot}`)
}

const features = await loadFeatures()
let stopping = false
let config: GatewayConfig
try {
  config = loadConfig({}, configPath, features)
} catch (error) {
  console.error(`zhixu-ling 配置加载失败（${configPath}）：${error instanceof Error ? error.message : String(error)}`)
  console.error('请修正 config.json 后重新启动（可参考 config.example.json；配置文件不会被自动改写）。')
  process.exit(1)
}
async function stopGateway(exitCode: number): Promise<void> {
  if (stopping) return
  stopping = true
  await gateway.close()
  process.exit(exitCode)
}

const gateway = await createGateway(config, undefined, {
  features,
  requestGatewayRestart: ({ exitCode }) => void stopGateway(exitCode),
})

console.log(`zhixu-ling gateway listening on ${gateway.url}`)
console.log(`config: ${config.configPath}`)
console.log(`智序上游: ${config.dsh.version ?? '(unpinned)'} @ ${config.dsh.bin}`)
console.log(`UI token is injected into the served page; raw token file: ${join(config.dataDir, 'token')}`)

async function stop(): Promise<void> {
  await stopGateway(0)
}
process.on('SIGINT', () => void stop())
process.on('SIGTERM', () => void stop())

// Desktop shell contract: a `shutdown` line on stdin asks for a graceful stop (kills upstream children too).
if (process.env.ZHIXU_LING_DESKTOP_CONTROL === '1') {
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => {
    if (String(chunk).includes('shutdown')) void stop()
  })
  process.stdin.on('end', () => void stop())
  process.stdin.on('close', () => void stop())
}
