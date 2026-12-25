/**
 * 智序浏览器能力包（M6/B3）：以 Cordis 插件形式注册 12 个 browser_* 工具。
 * 双传输：CDP 驱动隔离 profile（路线 A）或经扩展桥操作真实页问/Tabbit 标签（路线 B），
 * 由 factory 按管道探测自动选择。加载/卸载由 @zhixu/capabilities 的 use_capability 统一装配，
 * 审批复用其 high 风险策略。
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { BrowserManager, type BrowserManagerConfig } from './manager.ts'
import { createBrowser, type BrowserLike } from './factory.ts'

export const name = 'zhixu-browser'
export const inject = ['tools']

export type BrowserPluginConfig = BrowserManagerConfig

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

type ToolResult = {
  ok: boolean
  message: string
} & Record<string, JsonValue>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isJsonValue)
  if (isRecord(value)) return Object.values(value).every(isJsonValue)
  return false
}

/** 与持久化到 JSONL 时相同的 JSON 往返：去掉 undefined 可选字段，保证工具输出满足 output schema。 */
function toJson(value: unknown): JsonValue {
  const parsed: unknown = JSON.parse(JSON.stringify(value))
  return isJsonValue(parsed) ? parsed : null
}

function toJsonObject(value: unknown): Record<string, JsonValue> {
  const json = toJson(value)
  return isRecord(json) ? json as Record<string, JsonValue> : {}
}

function renderResult(_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> {
  const text = isRecord(value) && typeof value.message === 'string' ? value.message : JSON.stringify(value)
  return [{ type: 'text', text }]
}

function fail(error: unknown): ToolResult {
  return { ok: false, message: `浏览器操作失败：${error instanceof Error ? error.message : String(error)}` }
}

export function apply(ctx: Context, config: BrowserPluginConfig = {}): void {
  // 未 open 前只是占位（不会启动浏览器/连管道）；browser_open 时由工厂按
  // ZHIXU_BROWSER_TRANSPORT/管道探测结果选择 bridge（真实标签）或 CDP（独立 profile）。
  let manager: BrowserLike = new BrowserManager(config)

  ctx.effect(() => async () => {
    await manager.close().catch(() => undefined)
  }, 'zhixu-browser.close')

  // 入口类动作（tabs/download/upload/dialog）不要求先 browser_open：
  // 若桥扩展在线则惰性切到 BridgeBrowser 并建连（open() 只 ping，不新建标签）。
  async function ensureLazyBridge(): Promise<void> {
    if (manager.isOpen() || manager.mode !== 'cdp') return
    const candidate = await createBrowser(config)
    if (candidate.mode === 'bridge') {
      manager = candidate
      await manager.open()
    }
  }

  ctx.tools.register(defineTool({
    name: 'browser_open',
    description: '启动（或复用）一个由智序控制的本机浏览器（优先页问/Tabbit，其次 Chrome/Edge，CDP 驱动、独立临时 profile）并打开网址；后续用 browser_snapshot 查看页面元素。',
    parameters: {
      url: { type: 'string', description: '要打开的 http(s) 网址；省略则打开空白页。' },
      headed: { type: 'boolean', description: 'true=显示浏览器窗口；false=无头。缺省跟随 ZHIXU_BROWSER_HEADLESS，默认有界面。' },
    },
    output: { schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } } }, render: renderResult },
    async execute(args): Promise<ToolResult> {
      try {
        // 每次 open 都重新选择一次（桥可能在会话期间才随浏览器/扩展上线）。
        manager = await createBrowser(config)
        const status = await manager.open(args.url, args.headed)
        const viaBridge = status.mode === 'bridge'
        const s = toJsonObject(status)
        const url = typeof s.url === 'string' ? s.url : ''
        const title = typeof s.title === 'string' ? s.title : ''
        return {
          ...s,
          ok: true,
          message: viaBridge
            ? `已通过智序浏览器桥连接到你当前的页问/Tabbit/Chrome 真实标签（带登录态）：${url}（${title}）。操作的是用户可见标签，browser_close 只断开桥、不会关闭标签。下一步调用 browser_snapshot 获取可操作元素。`
            : `浏览器已就绪（独立自动化 profile/CDP）：${status.family ?? 'chromium'}${status.edition ? `/${status.edition}` : ''} ${status.version ?? ''}，页面 ${url}（${title}）。下一步调用 browser_snapshot 获取可操作元素。`,
        }
      } catch (error) {
        return fail(error)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_goto',
    description: '在受控浏览器当前标签导航到指定网址并等待加载完成。',
    parameters: {
      url: { type: 'string', description: '完整 http(s) 网址。' },
    },
    output: { schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } } }, render: renderResult },
    async execute(args): Promise<ToolResult> {
      try {
        if (!args.url) return { ok: false, message: 'browser_goto 需要 url' }
        const info = await manager.navigate(args.url)
        return { ...toJsonObject(info), ok: true, message: `已导航到 ${info.url}（${info.title}）。调用 browser_snapshot 查看元素。` }
      } catch (error) {
        return fail(error)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_tabs',
    description: '管理浏览器标签：action=list 列出全部标签（id/标题/URL/是否当前）；action=new 新建标签（可带 url）；action=activate 切换到 tabId 指定标签；action=close 关闭 tabId 标签（省略 tabId 关当前标签）。bridge 模式操作的是用户真实浏览器窗口，close 会真实关闭标签，调用前确认任务需要。',
    parameters: {
      action: { type: 'string', description: '"list" | "new" | "activate" | "close"。' },
      tabId: { type: 'string', description: 'activate/close 时由 list 返回的标签 id（bridge 为数字字符串，CDP 为 targetId）。' },
      url: { type: 'string', description: 'action=new 时可选的起始网址。' },
    },
    output: { schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } } }, render: renderResult },
    async execute(args): Promise<ToolResult> {
      try {
        const action = args.action
        // 标签管理是天然的只读入口：桥在线时先惰性连接，可直接列出/切换用户真实标签。
        await ensureLazyBridge()
        if (action === 'list') {
          const tabs = await manager.listTabs()
          const lines = tabs.map((tab) => `- [${tab.id}]${tab.active ? '（当前）' : ''} ${tab.title ? JSON.stringify(tab.title) : ''} ${tab.url ?? ''}`)
          return { ok: true, message: `当前共 ${tabs.length} 个标签：\n${lines.join('\n')}`, tabs: toJson(tabs) }
        }
        if (action === 'new') {
          const tab = await manager.newTab(args.url)
          return { ok: true, message: `已新建并切换到标签 [${tab.id}] ${tab.url ?? args.url ?? 'about:blank'}。`, tab: toJson(tab) }
        }
        if (action === 'activate') {
          if (args.tabId === undefined || args.tabId === '') return { ok: false, message: 'activate 需要 tabId（先 browser_tabs list 获取）' }
          await manager.activateTab(args.tabId)
          return { ok: true, message: `已切换到标签 ${args.tabId}，后续 browser_snapshot/click/type 作用于该标签。` }
        }
        if (action === 'close') {
          await manager.closeTab(args.tabId)
          return { ok: true, message: args.tabId ? `已关闭标签 ${args.tabId}。` : '已关闭当前标签（若还有其他标签会自动切到一个可用标签）。' }
        }
        return { ok: false, message: `未知 action：${String(action)}（支持 list/new/activate/close）` }
      } catch (error) {
        return fail(error)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_snapshot',
    description: '读取当前页面：返回带 [eN] 引用的可交互元素清单（链接/按钮/输入框等）与正文摘录；点击或输入前必须先调用本工具取得 ref。页面变化后旧 ref 失效，需重新快照。',
    parameters: {
      maxNodes: { type: 'number', description: '最多收集的交互元素数（1-200，默认 80）。' },
      maxChars: { type: 'number', description: '返回文本总字符上限（500-20000，默认 6000）。' },
    },
    output: { schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } } }, render: renderResult },
    async execute(args): Promise<ToolResult> {
      try {
        const { text } = await manager.snapshot(args.maxNodes, args.maxChars)
        return { ok: true, message: text }
      } catch (error) {
        return fail(error)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_click',
    description: '点击 browser_snapshot 中 [eN] 引用对应的元素（自动滚动到可见位置）；点击导致页面跳转后重新 browser_snapshot。',
    parameters: {
      ref: { type: 'string', description: '元素引用，如 "e3"。' },
    },
    output: { schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } } }, render: renderResult },
    async execute(args): Promise<ToolResult> {
      try {
        if (!args.ref) return { ok: false, message: 'browser_click 需要 ref（先 browser_snapshot 获取 [eN] 引用）' }
        const result = await manager.click(args.ref)
        if (!result.ok) return { ok: false, message: `点击失败：引用 ${args.ref} 已失效或不可点（${result.reason ?? 'unknown'}），请重新 browser_snapshot。` }
        return { ...toJsonObject(result), ok: true, message: `已点击 ${args.ref}（${result.tag ?? 'element'} ${result.label ?? ''}）。若页面变化请重新 browser_snapshot。` }
      } catch (error) {
        return fail(error)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_type',
    description: '向 browser_snapshot 中 [eN] 引用的输入框/文本域/contenteditable 写入文本（默认先清空并触发 input/change 事件），可选择提交表单。',
    parameters: {
      ref: { type: 'string', description: '输入元素引用，如 "e5"。' },
      text: { type: 'string', description: '要输入的完整文本。' },
      clear: { type: 'boolean', description: '是否先清空原值，默认 true。' },
      submit: { type: 'boolean', description: '输入后是否回车/提交表单，默认 false。' },
    },
    output: { schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } } }, render: renderResult },
    async execute(args): Promise<ToolResult> {
      try {
        if (!args.ref || typeof args.text !== 'string') return { ok: false, message: 'browser_type 需要 ref 与 text' }
        const result = await manager.type(args.ref, args.text, args.clear ?? true, args.submit ?? false)
        if (!result.ok) return { ok: false, message: `输入失败：${args.ref} 不是可输入元素或引用已失效（${result.reason ?? 'unknown'}），请重新 browser_snapshot。` }
        return { ...toJsonObject(result), ok: true, message: `已向 ${args.ref} 输入 ${args.text.length} 字符${args.submit ? '并提交' : ''}。` }
      } catch (error) {
        return fail(error)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_extract',
    description: '抽取当前页面内容：mode=text 返回正文文本（可用 CSS selector 限定区域），mode=links 返回最多 200 条链接（文本+绝对 URL）。',
    parameters: {
      mode: { type: 'string', description: '"text"（默认）或 "links"。' },
      selector: { type: 'string', description: 'mode=text 时可选 CSS 选择器，如 "article"、"main"；省略取整页。' },
      maxChars: { type: 'number', description: '文本字符上限（200-30000，默认 8000）。' },
    },
    output: { schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } } }, render: renderResult },
    async execute(args): Promise<ToolResult> {
      try {
        const mode = args.mode === 'links' ? 'links' : 'text'
        const data = await manager.extract(mode, args.selector ?? '', args.maxChars ?? 8000)
        return { ok: true, message: typeof data === 'string' ? data : JSON.stringify(data, null, 2).slice(0, 12000), data: toJson(data) }
      } catch (error) {
        return fail(error)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_screenshot',
    description: '对受控浏览器当前页面截图并保存为 PNG（默认存到浏览器 profile 根的 screenshots 目录），返回文件路径，便于核验视觉结果。',
    parameters: {
      path: { type: 'string', description: '可选的 PNG 绝对保存路径；省略自动命名。' },
      fullPage: { type: 'boolean', description: '是否截取完整可滚动页面（默认 false，仅视口）。' },
    },
    output: { schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } } }, render: renderResult },
    async execute(args): Promise<ToolResult> {
      try {
        const shot = await manager.screenshot(args.path, args.fullPage ?? false)
        return { ...toJsonObject(shot), ok: true, message: `截图已保存：${shot.path}（${shot.bytes} 字节）` }
      } catch (error) {
        return fail(error)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_download',
    description: '下载文件到本机 path：bridge 模式在扩展上下文 fetch（带用户登录 Cookie、无原生另存对话框、≤100MB）由桥宿主写盘；CDP 模式在页面上下文 fetch（≤100MB）。返回最终保存路径与字节数。需要登录态的下载优先用 bridge。',
    parameters: {
      url: { type: 'string', description: '要下载的完整 http(s) URL。' },
      path: { type: 'string', description: '可选的本机绝对保存路径（含文件名，建议 T 盘工作区目录）；省略则自动命名。' },
      filename: { type: 'string', description: 'bridge 模式可选的浏览器下载文件名（相对下载目录），一般用 path 即可。' },
    },
    output: { schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } } }, render: renderResult },
    async execute(args): Promise<ToolResult> {
      try {
        if (!args.url) return { ok: false, message: 'browser_download 需要 url' }
        await ensureLazyBridge()
        const result = await manager.download({
          url: args.url,
          ...(args.path === undefined ? {} : { path: args.path }),
          ...(args.filename === undefined ? {} : { filename: args.filename }),
        })
        const saved = toJsonObject(result)
        const target = typeof saved.path === 'string' ? saved.path : typeof saved.filename === 'string' ? saved.filename : args.url
        return { ...saved, ok: true, message: `下载完成：${target}（${String(saved.bytes ?? '?')} 字节）` }
      } catch (error) {
        return fail(error)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_upload',
    description: '把本机文件装入页面的 <input type="file"> 上传框（先 browser_snapshot 取该输入框的 [eN] ref；bridge 模式经宿主读文件 base64 注入，≤50MB；CDP 模式直接设置本机路径）。这只会把文件填入表单，不会自动提交，提交需再 browser_click 对应按钮。',
    parameters: {
      ref: { type: 'string', description: '文件输入框的元素引用，如 "e4"。' },
      filePath: { type: 'string', description: '本机文件绝对路径。' },
      mimeType: { type: 'string', description: '可选 MIME 类型，如 application/pdf 或 image/png。' },
    },
    output: { schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } } }, render: renderResult },
    async execute(args): Promise<ToolResult> {
      try {
        if (!args.ref || !args.filePath) return { ok: false, message: 'browser_upload 需要 ref 与 filePath' }
        await ensureLazyBridge()
        const result = await manager.upload({
          ref: args.ref,
          filePath: args.filePath,
          ...(args.mimeType === undefined ? {} : { mimeType: args.mimeType }),
        })
        if (result.ok === false) return { ok: false, message: `上传填充失败：${result.reason ?? 'unknown'}，请重新 browser_snapshot 确认 ref 是文件输入框。` }
        const uploaded = toJsonObject(result)
        return { ...uploaded, ok: true, message: `已把 ${args.filePath} 填入文件输入框 ${args.ref}（${String(uploaded.size ?? '?')} 字节）；确认无误后点击提交按钮。` }
      } catch (error) {
        return fail(error)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_dialog',
    description: '处理页面原生 JavaScript 对话框（alert/confirm/prompt）。正确顺序：先 armAccept（confirm 确定/prompt 返回 text）或 armDismiss（取消），再调用会触发弹窗的 browser_click；弹窗会被自动处置。action=last 读取最近一次对话框的类型与消息；armNative 恢复浏览器原生弹窗。系统级文件选择/另存为对话框不在此列，需用户手动处理。',
    parameters: {
      action: { type: 'string', description: '"armAccept" | "armDismiss" | "armNative" | "last"。' },
      text: { type: 'string', description: 'armAccept 且对话框是 prompt 时填入的文本。' },
    },
    output: { schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } } }, render: renderResult },
    async execute(args): Promise<ToolResult> {
      try {
        const action = args.action
        if (action !== 'armAccept' && action !== 'armDismiss' && action !== 'armNative' && action !== 'last') {
          return { ok: false, message: `未知 dialog action：${String(action)}（支持 armAccept/armDismiss/armNative/last）` }
        }
        await ensureLazyBridge()
        const result = await manager.dialog(action, args.text)
        if (action === 'last') {
          return result === null || result === undefined
            ? { ok: true, message: '自 arm 以来没有捕获到 JavaScript 对话框。' }
            : { ok: true, message: `最近对话框：${JSON.stringify(result)}`, dialog: toJson(result) }
        }
        return { ok: true, message: `对话框策略已设置：${JSON.stringify(result)}。现在可以触发弹窗操作。`, result: toJson(result) }
      } catch (error) {
        return fail(error)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'browser_close',
    description: '结束浏览器会话：CDP 隔离模式下关闭受控浏览器并清理进程树；bridge 接管真实浏览器模式下只断开桥连接，不关闭用户标签。任务完成时调用。',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } } }, render: renderResult },
    async execute(): Promise<ToolResult> {
      try {
        const mode = manager.mode
        await manager.close()
        // 关闭后允许下一次 browser_open 重新探测桥/以新配置重建管理器。
        manager = new BrowserManager(config)
        return mode === 'bridge'
          ? { ok: true, message: '已断开智序浏览器桥连接；你的真实标签页和页问/Tabbit/Chrome 窗口保持打开（路线 B 不关闭用户页面）。' }
          : { ok: true, message: '受控浏览器已关闭，进程树与 CDP 连接已清理。' }
      } catch (error) {
        return fail(error)
      }
    },
  }))
}

export default { name, inject, apply }
