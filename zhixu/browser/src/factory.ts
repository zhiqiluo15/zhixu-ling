/**
 * 浏览器会话工厂：auto（默认）先探测智序扩展桥管道（路线 B，真实登录态标签），
 * 不可用则回退 CDP 独立 profile（路线 A，隔离自动化）。
 */
import { BridgeBrowser, BridgeClient } from './bridge-transport.ts'
import { BrowserManager, type BrowserManagerConfig } from './manager.ts'

export type BrowserLike = BrowserManager | BridgeBrowser

export async function createBrowser(config: BrowserManagerConfig = {}): Promise<BrowserLike> {
  const mode = config.transport ?? process.env.ZHIXU_BROWSER_TRANSPORT ?? 'auto'
  if (mode === 'bridge') return new BridgeBrowser(config)
  if (mode === 'cdp') return new BrowserManager(config)

  const pipePath = config.pipePath ?? process.env.ZHIXU_BROWSER_BRIDGE_PIPE
  const bridgeAvailable = await BridgeClient.probe(500, pipePath)
  if (bridgeAvailable) return new BridgeBrowser(config)
  return new BrowserManager(config)
}
