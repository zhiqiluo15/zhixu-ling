import type { GatewayConfig } from '../../config.ts'
import { ShellError } from '../../errors.ts'
import type { FeatureGatewayWsContext, LingFeature } from '../../features.ts'
import { buildCapabilityBrief } from '../../capabilities.ts'
import { sanitizeFinalPrompt } from './sage-guard.ts'
import {
  listOllamaModels,
  ollamaRootFromBase,
  requestSageChat,
  requestSageCompile,
  SAGE_COMPILE_SYSTEM_PROMPT,
  SAGE_SYSTEM_PROMPT,
  stripLegacyFinalPromptBlocks,
} from './sage-model.ts'
import {
  createSageConversation,
  deriveSageTitle,
  listSageConversations,
  loadSageConversation,
  saveSageConversation,
  type SageConversation,
  type SageMessage,
} from './sage-store.ts'

/**
 * 智者（实验特性）：侧栏第四个标签，用本机小模型陪用户把模糊的想法聊清楚；
 * 用户点「整理成最终提示词」时（`sage.compile`）才把对话整理成最终提示词，确认后发送给智心（新建主会话）。
 * 智者只做纯文本聊天：不调工具、不执行、聊天过程不产出/不覆盖最终提示词。纯自愿：默认关闭，开关一次一用。
 */

/** 组装给模型的历史：旧存档 assistant 内容里的 `<final_prompt>` 标签块剥掉，空消息跳过。 */
function sageModelHistory(messages: readonly SageMessage[]): Array<{ role: 'user' | 'assistant'; content: string }> {
  const history: Array<{ role: 'user' | 'assistant'; content: string }> = []
  for (const message of messages) {
    const content = message.role === 'assistant' ? stripLegacyFinalPromptBlocks(message.content) : message.content.trim()
    if (!content) continue
    history.push({ role: message.role, content })
  }
  return history
}

const SAGE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/
const MAX_SAGE_MESSAGE_CHARS = 6000
const MAX_FINAL_PROMPT_CHARS = 20000

/** 同一智者会话同一时间只允许一个请求（聊天回复/整理/投递）。 */
const inFlight = new Set<string>()

function sageModelName(config: GatewayConfig): string {
  const featureModel = config.featureValues.sageModel
  if (typeof featureModel === 'string' && featureModel.trim()) return featureModel.trim()
  return config.knowledgeLocalModel
}

function sageFetchFrom(ctx: FeatureGatewayWsContext): typeof fetch | undefined {
  return ctx.deps.sageFetch as typeof fetch | undefined
}

function sageStatusPayload(config: GatewayConfig, models: string[]): Record<string, unknown> {
  const model = sageModelName(config)
  return {
    model,
    models,
    available: models.includes(model),
    history: listSageConversations(config.dataDir),
  }
}

const sageFeature: LingFeature = {
  id: 'sage',
  config: {
    keys: ['sageModel'],
    validate(file) {
      const value = file.sageModel
      if (value !== undefined && (typeof value !== 'string' || !SAGE_MODEL_RE.test(value.trim()))) {
        throw new Error(`invalid sageModel: ${String(value)} (expected model tag like qwen3.5:4b)`)
      }
    },
    resolve({ file, overrides }) {
      const value = overrides.sageModel ?? file.sageModel
      if (value === undefined) return { sageModel: '' }
      if (typeof value !== 'string' || !SAGE_MODEL_RE.test(value.trim())) {
        throw new Error(`invalid sageModel: ${String(value)} (expected model tag like qwen3.5:4b)`)
      }
      return { sageModel: value.trim() }
    },
  },
  gateway: {
    hello() {
      return { sageEnabled: true }
    },
    webAssets: ['sage.css', 'sage.js'],
    wsHandlers: {
      'sage.status': async (_msg, ctx) => {
        const injected = ctx.deps.listLocalModels as (() => Promise<string[]>) | undefined
        let models: string[] = []
        try {
          models = injected
            ? await injected()
            : await listOllamaModels(ctx.config.knowledgeEmbeddings.baseUrl, sageFetchFrom(ctx))
        } catch {
          models = []
        }
        return sageStatusPayload(ctx.config, Array.isArray(models) ? models.filter(name => typeof name === 'string') : [])
      },

      'sage.start': (_msg, ctx) => {
        const conversation = createSageConversation(ctx.config.dataDir)
        return { conversation }
      },

      'sage.get': (msg, ctx) => {
        const id = typeof msg.id === 'string' ? msg.id : ''
        const conversation = loadSageConversation(ctx.config.dataDir, id)
        if (!conversation) throw new ShellError('sage_not_found', '智者会话不存在或已失效')
        return { conversation }
      },

      'sage.send': async (msg, ctx) => {
        const id = typeof msg.id === 'string' ? msg.id : ''
        const text = typeof msg.message === 'string' ? msg.message.trim() : ''
        if (!text) throw new ShellError('bad_request', '请输入想对智者说的话')
        if (text.length > MAX_SAGE_MESSAGE_CHARS) {
          throw new ShellError('bad_request', `单条消息过长（上限 ${MAX_SAGE_MESSAGE_CHARS} 字）`)
        }
        const conversation = loadSageConversation(ctx.config.dataDir, id)
        if (!conversation) throw new ShellError('sage_not_found', '智者会话不存在或已失效，请重新打开开关')
        if (conversation.delivered) throw new ShellError('sage_delivered', '该会话已发送给智心，请重新打开开关开始新的对话')
        if (inFlight.has(id)) throw new ShellError('sage_busy', '智者正在回复，请稍候')

        const model = sageModelName(ctx.config)
        const history = [...conversation.messages, { role: 'user' as const, content: text, ts: Date.now() }]

        inFlight.add(id)
        try {
          const replyText = await requestSageChat({
            model,
            baseUrl: ollamaRootFromBase(ctx.config.knowledgeEmbeddings.baseUrl),
            messages: [
              { role: 'system', content: SAGE_SYSTEM_PROMPT },
              { role: 'system', content: buildCapabilityBrief(ctx.config.mcpServers.map(server => server.name)) },
              ...sageModelHistory(history),
            ],
            fetchImpl: sageFetchFrom(ctx),
          })
          const reply = replyText.trim()
          const assistantMessage = {
            role: 'assistant' as const,
            content: reply,
            ts: Date.now(),
          }
          conversation.messages = [...history, assistantMessage]
          conversation.updatedAt = assistantMessage.ts
          if (conversation.title === '未命名澄清') conversation.title = deriveSageTitle(conversation.messages)
          saveSageConversation(ctx.config.dataDir, conversation)
          return { id, reply, message: assistantMessage }
        } catch (error) {
          if (error instanceof ShellError) throw error
          const detail = error instanceof Error ? error.message : String(error)
          throw new ShellError(
            'sage_failed',
            `本机模型 ${model} 暂时不可用（${detail.slice(0, 160)}）；请确认本机模型服务已启动并已拉取该模型后重试。`,
          )
        } finally {
          inFlight.delete(id)
        }
      },

      'sage.compile': async (msg, ctx) => {
        const id = typeof msg.id === 'string' ? msg.id : ''
        const conversation = loadSageConversation(ctx.config.dataDir, id)
        if (!conversation) throw new ShellError('sage_not_found', '智者会话不存在或已失效，请重新打开开关')
        if (conversation.delivered) throw new ShellError('sage_delivered', '该会话已发送给智心，请重新打开开关开始新的对话')
        if (inFlight.has(id)) throw new ShellError('sage_busy', '智者正在回复，请稍候')

        const userMessages = conversation.messages.filter(message => message.role === 'user' && message.content.trim())
        if (!userMessages.length) {
          throw new ShellError('bad_request', '还没有可以整理的内容，请先告诉智者你想做什么')
        }

        inFlight.add(id)
        try {
          let finalPrompt: string
          if (userMessages.length === 1) {
            // 只聊了一轮：用户原话即最终提示词，不调模型（问日期/星期等也原样交给智心）。
            finalPrompt = userMessages[0].content.trim()
          } else {
            const model = sageModelName(ctx.config)
            let compiled: string
            try {
              compiled = await requestSageCompile({
                model,
                baseUrl: ollamaRootFromBase(ctx.config.knowledgeEmbeddings.baseUrl),
                messages: [
                  { role: 'system', content: SAGE_COMPILE_SYSTEM_PROMPT },
                  { role: 'system', content: buildCapabilityBrief(ctx.config.mcpServers.map(server => server.name)) },
                  ...sageModelHistory(conversation.messages),
                ],
                fetchImpl: sageFetchFrom(ctx),
              })
            } catch (error) {
              if (error instanceof ShellError) throw error
              const detail = error instanceof Error ? error.message : String(error)
              throw new ShellError(
                'sage_compile_failed',
                `整理最终提示词失败（${detail.slice(0, 160)}）；请确认本机模型 ${model} 可用后重试。`,
              )
            }
            const sanitized = sanitizeFinalPrompt(compiled)
            if (!sanitized) {
              throw new ShellError('sage_compile_failed', '整理出的最终提示词无效（疑似占位或反问），请继续和智者聊清需求后再试')
            }
            finalPrompt = sanitized
          }
          if (finalPrompt.length > MAX_FINAL_PROMPT_CHARS) {
            throw new ShellError('sage_compile_failed', `整理出的最终提示词过长（上限 ${MAX_FINAL_PROMPT_CHARS} 字）`)
          }
          conversation.finalPrompt = finalPrompt
          conversation.updatedAt = Date.now()
          if (conversation.title === '未命名澄清') conversation.title = deriveSageTitle(conversation.messages)
          saveSageConversation(ctx.config.dataDir, conversation)
          return { id, finalPrompt }
        } finally {
          inFlight.delete(id)
        }
      },

      'sage.sendToZhixin': async (msg, ctx) => {
        const id = typeof msg.id === 'string' ? msg.id : ''
        const workspace = typeof msg.workspace === 'string' ? msg.workspace.trim() : ''
        if (!workspace) throw new ShellError('bad_workspace', '请先在「会话」页选择工作区，再发送给智心')
        const conversation: SageConversation | null = loadSageConversation(ctx.config.dataDir, id)
        if (!conversation) throw new ShellError('sage_not_found', '智者会话不存在或已失效，请重新打开开关')
        if (conversation.delivered) throw new ShellError('sage_delivered', '该会话已发送给智心，请重新打开开关开始新的对话')
        const rawPrompt = typeof msg.prompt === 'string' ? msg.prompt.trim() : ''
        const prompt = rawPrompt || (conversation.finalPrompt ?? '').trim()
        if (!prompt) throw new ShellError('bad_request', '最终提示词不能为空')
        if (prompt.length > MAX_FINAL_PROMPT_CHARS) {
          throw new ShellError('bad_request', `最终提示词过长（上限 ${MAX_FINAL_PROMPT_CHARS} 字）`)
        }
        if (inFlight.has(id)) throw new ShellError('sage_busy', '智者正在处理，请稍候再发送')

        inFlight.add(id)
        try {
          const created = await ctx.sessions.createSession(workspace)
          const sessionId = created.session.id
          const now = Date.now()
          conversation.finalPrompt = prompt
          conversation.delivered = true
          conversation.deliveredSessionId = sessionId
          conversation.deliveredAt = now
          conversation.sentPrompt = prompt
          conversation.updatedAt = now
          saveSageConversation(ctx.config.dataDir, conversation)
          // 不等待整轮完成：立即启动智心侧会话执行，结果经会话事件推到前端。
          void ctx.sessions.prompt(sessionId, prompt).catch(() => {})
          return { sessionId, id: conversation.id }
        } finally {
          inFlight.delete(id)
        }
      },
    },
  },
}

export default sageFeature
