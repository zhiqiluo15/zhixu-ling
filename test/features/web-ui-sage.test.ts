import assert from 'node:assert/strict'
import test from 'node:test'
import { startGateway, fakeMcpServerDeclaration } from '../helpers.ts'
import { byId, loadFeatureAssets, openPage, waitFor } from './web-helpers.ts'

/** Ollama 原生 /api/chat 非流式响应：聊天是纯文本 content；整理是 JSON 字符串 content。 */
function chatResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      message: { role: 'assistant', content },
      done: true,
      done_reason: 'stop',
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

test('web UI 智者 tab: pure chat -> compile button produces final prompt card -> edit/copy -> send to 智心 switches back', async () => {
  let chatCalls = 0
  let compileCalls = 0
  const sageFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    if (body.format !== undefined) {
      compileCalls++
      return chatResponse(JSON.stringify({ final_prompt: '目标：写一份周报\n受众：老板\n约束：三段' }))
    }
    chatCalls++
    return chatResponse(chatCalls === 1 ? '先确认两点：这份周报给谁看？' : '好的。')
  }) as typeof fetch

  const env = await startGateway(
    { sageModel: 'sage-test:1b' },
    {
      fetchBalances: async () => ({ balances: [], fetchedAt: 1 }),
      listLocalModels: async () => ['sage-test:1b', 'qwen3.5:4b'],
      sageFetch,
    },
  )
  let page: Awaited<ReturnType<typeof openPage>> | null = null
  try {
    page = await openPage(env)
    const { window, html } = page
    assert.ok(html.includes('src="/assets/features/sage.js"'), 'sage script is injected')
    assert.ok(html.includes('href="/assets/features/sage.css"'), 'sage stylesheet is injected')
    await loadFeatureAssets(window, env.gateway.port, html)
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')

    const tab = byId<HTMLButtonElement>(window, 'tab-sage')
    await waitFor(() => tab.hidden === false, 'sage tab becomes visible after hello')
    assert.equal(tab.textContent, '智者')
    assert.equal(byId(window, 'pane-sage').hidden, true)

    tab.click()
    await waitFor(() => byId(window, 'pane-sage').hidden === false, 'sage pane visible')
    await waitFor(() => (byId(window, 'sage-hint').textContent || '').includes('sage-test:1b'), 'status shows local model')
    const toggle = byId<HTMLInputElement>(window, 'sage-toggle')
    assert.equal(toggle.checked, false, 'switch starts off')
    assert.equal(toggle.disabled, false)

    // 打开工作区（发送给智心时新会话继承它）。
    byId<HTMLInputElement>(window, 'workspace-input').value = env.workspace

    // 打开开关：智者开场，提示聊清楚后点「整理成最终提示词」。
    toggle.click()
    await waitFor(() => (byId(window, 'sage-messages').textContent || '').includes('我是智者'), 'opening message rendered')
    assert.ok((byId(window, 'sage-messages').textContent || '').includes('整理成最终提示词'))
    assert.equal(byId(window, 'sage-messages').hidden, false)

    const compileBtn = byId<HTMLButtonElement>(window, 'sage-compile-btn')
    assert.equal(compileBtn.textContent, '整理成最终提示词')
    assert.equal(compileBtn.disabled, true, 'compile disabled before any user message')

    // 第一轮：纯聊天追问，不出卡片。
    byId<HTMLTextAreaElement>(window, 'sage-input').value = '帮我写周报'
    byId<HTMLButtonElement>(window, 'sage-send').click()
    await waitFor(() => (byId(window, 'sage-messages').textContent || '').includes('先确认两点'), 'first assistant reply rendered')
    await waitFor(() => byId<HTMLButtonElement>(window, 'sage-send').disabled === false, 'send enabled after reply')
    assert.equal(byId(window, 'sage-final').hidden, true, 'chat alone never shows the final card')
    assert.equal(compileBtn.disabled, false, 'compile enabled once there is a user message')
    assert.equal(chatCalls, 1)

    // 只有一条用户消息时点整理：直接原话，不调模型。
    compileBtn.click()
    await waitFor(() => byId(window, 'sage-final').hidden === false, 'final prompt card visible after compile')
    const finalText = byId<HTMLTextAreaElement>(window, 'sage-final-text')
    assert.equal(finalText.value, '帮我写周报')
    assert.equal(compileCalls, 0, 'single-message compile does not call the model')
    await waitFor(() => compileBtn.disabled === false, 'compile enabled again after single-message compile')

    // 第二轮聊天：旧卡片隐藏，聊天不更新卡片。
    byId<HTMLTextAreaElement>(window, 'sage-input').value = '给老板看'
    byId<HTMLButtonElement>(window, 'sage-send').click()
    await waitFor(() => (byId(window, 'sage-messages').textContent || '').includes('好的。'), 'second assistant reply rendered')
    await waitFor(() => byId<HTMLButtonElement>(window, 'sage-send').disabled === false, 'send enabled after second reply')
    assert.equal(byId(window, 'sage-final').hidden, true, 'stale final card hidden after a new user message')
    assert.equal(chatCalls, 2)

    // 多轮对话后点整理：调模型整理并重新出卡。
    compileBtn.click()
    await waitFor(() => byId(window, 'sage-final').hidden === false, 'final prompt card visible after multi-turn compile')
    await waitFor(() => finalText.value.includes('目标：写一份周报'), 'compiled prompt rendered in card')
    assert.ok(finalText.value.includes('受众：老板'))
    assert.equal(compileCalls, 1)
    assert.equal(chatCalls, 2)
    await waitFor(() => compileBtn.disabled === false, 'compile enabled again after multi-turn compile')
    assert.equal(compileBtn.textContent, '整理成最终提示词')

    // 用户改一手最终提示词，确认后发送给智心。
    finalText.value = finalText.value + '\n附加：语气简洁';

    // 最终卡片还能直接复制（粘贴给其他人/工具），不必非发给智心。
    let copied = ''
    Object.defineProperty(window.navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { copied = text } },
    })
    const copyBtn = byId<HTMLButtonElement>(window, 'sage-copy-btn')
    assert.equal(copyBtn.textContent, '复制')
    copyBtn.click()
    await waitFor(() => copied === finalText.value.trim(), 'copy button writes the edited final prompt to clipboard')
    await waitFor(() => (byId(window, 'toast').textContent || '').includes('已复制最终提示词'), 'copy final prompt toast shown')
    await waitFor(() => copyBtn.textContent === '复制', 'copy button label resets')

    byId<HTMLButtonElement>(window, 'sage-send-zhixin').click()

    await waitFor(() => byId(window, 'tab-sessions').classList.contains('active'), 'sidebar switches back to sessions tab', 12000)
    await waitFor(() => byId(window, 'pane-sessions').hidden === false, 'sessions pane visible', 12000)
    await waitFor(() => byId(window, 'session-title').textContent !== '未选择会话', 'new session selected', 12000)
    await waitFor(() => (byId(window, 'transcript').textContent || '').includes('附加：语气简洁'), 'edited final prompt sent to 智心', 15000)

    // 开关复位、智者侧回空闲；sage 会话已存档并标记已投递。
    assert.equal(toggle.checked, false, 'switch resets after delivery')
    assert.equal(compileCalls, 1)
    assert.equal(chatCalls, 2)

    // 历史：切换回智者 tab 打开历史，能看到已发送的澄清记录。
    tab.click()
    await waitFor(() => byId(window, 'pane-sage').hidden === false, 'sage pane visible again')
    byId<HTMLButtonElement>(window, 'sage-history-btn').click()
    await waitFor(() => byId(window, 'sage-history').hidden === false, 'history list visible')
    await waitFor(() => (byId(window, 'sage-history').textContent || '').includes('已发送给智心'), 'delivered history item listed', 8000)
  } finally {
    page?.close()
    await env.cleanup()
  }
})

test('D52/D53 能力卡「在智者中讨论」只填入元上下文草稿（不自动发送），用户手动发送后链路打通', async () => {
  const chatBodies: Array<{ messages?: Array<{ role: string; content: string }> }> = []
  const sageFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    chatBodies.push(JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> })
    return chatResponse('先确认目标产物、时长与受众？')
  }) as typeof fetch

  const env = await startGateway(
    { sageModel: 'sage-test:1b', mcpServers: [fakeMcpServerDeclaration()] },
    { listLocalModels: async () => ['sage-test:1b'], sageFetch },
  )
  const page = await openPage(env)
  try {
    const { window, html } = page
    await loadFeatureAssets(window, env.gateway.port, html)
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    await waitFor(() => byId<HTMLButtonElement>(window, 'tab-sage').hidden === false, 'sage tab visible after hello')

    byId<HTMLButtonElement>(window, 'tab-capabilities').click()
    await waitFor(() => window.document.querySelectorAll('#cap-list .cap-card').length >= 8, 'capability cards rendered')
    await waitFor(
      () => [...window.document.querySelectorAll<HTMLElement>('#cap-list .cap-status.ok')]
        .some(node => /连接正常 · 2 个工具/.test(node.textContent || '')),
      'fake zhijue probe ok',
    )

    const sageActions = window.document.querySelectorAll<HTMLButtonElement>('#cap-list .cap-sage-btn')
    assert.equal(sageActions.length, 8, 'one discussion action per card')
    sageActions[7].click() // 智觉 MCP 卡

    // 自动切到智者面板，会话被本地建立，但只填草稿、不自动发送。
    await waitFor(() => byId(window, 'pane-sage').hidden === false, 'switched to sage pane')
    const sageInput = byId<HTMLTextAreaElement>(window, 'sage-input')
    await waitFor(
      () => /【能力上下文】智觉 · 视频生产（mcp:zhijue）/.test(sageInput.value)
        && /zhijue_validate/.test(sageInput.value)
        && /我的目标：\s*$/.test(sageInput.value),
      'metadata draft placed in sage input with trailing goal slot',
    )
    assert.equal(chatBodies.length, 0, 'draft must not be auto-sent to the local model')
    assert.ok(!(byId(window, 'sage-messages').textContent || '').includes('【能力上下文】'), 'draft is not rendered as a sent bubble')

    // 用户补充意图并手动发送：草稿作为第一条消息进入既有 sage 链路，能力清单注入 system。
    sageInput.value = `${sageInput.value}做一条 30 秒讲解片`
    byId<HTMLButtonElement>(window, 'sage-send').click()
    await waitFor(() => chatBodies.length >= 1, 'manual send reaches injected ollama fetch')
    await waitFor(
      () => (byId(window, 'sage-messages').textContent || '').includes('先确认目标产物'),
      'sage clarification reply rendered',
    )
    const messages = chatBodies[0].messages ?? []
    assert.match(messages[0]?.content || '', /你是「智者」/)
    assert.match(messages[1]?.content || '', /zhijue_validate/, 'capability brief carries mcp tools')
    assert.match(messages[messages.length - 1]?.content || '', /【能力上下文】[\s\S]*做一条 30 秒讲解片/, 'edited draft sent as user message')
  } finally {
    page.close()
    await env.cleanup()
  }
})

test('智者回复中的 Markdown 渲染为富文本（加粗/行内代码/有序无序列表），不裸露 ** 与反引号', async () => {
  const markdownReply = [
    '收到，需要确认以下细节：',
    '',
    '1. **校验目标**：检查 `zhijue_validate` 的错误码与字段',
    '2. **输出形式**：详细报告',
    '',
    '- 选项 A：通用规则',
    '- 选项 B：自定义规范',
  ].join('\n')
  const sageFetch = (async () => chatResponse(markdownReply)) as typeof fetch

  const env = await startGateway(
    { sageModel: 'sage-test:1b' },
    { listLocalModels: async () => ['sage-test:1b'], sageFetch },
  )
  const page = await openPage(env)
  try {
    const { window, html } = page
    await loadFeatureAssets(window, env.gateway.port, html)
    await waitFor(() => byId(window, 'conn-dot').classList.contains('online'), 'gateway websocket connected')
    const tab = byId<HTMLButtonElement>(window, 'tab-sage')
    await waitFor(() => tab.hidden === false, 'sage tab visible')
    tab.click()
    await waitFor(() => byId(window, 'pane-sage').hidden === false, 'sage pane visible')
    await waitFor(() => (byId(window, 'sage-hint').textContent || '').includes('sage-test:1b'), 'status shows local model')

    byId<HTMLInputElement>(window, 'sage-toggle').click()
    await waitFor(() => (byId(window, 'sage-messages').textContent || '').includes('我是智者'), 'opening rendered')

    byId<HTMLTextAreaElement>(window, 'sage-input').value = '帮我校验脚本'
    byId<HTMLButtonElement>(window, 'sage-send').click()

    const body = await waitFor(() => {
      const bodies = [...window.document.querySelectorAll<HTMLElement>('#sage-messages .sg-msg-assistant .sg-msg-body')]
      return bodies.find(node => node.querySelector('strong') && node.querySelector('ol > li') && node.querySelector('code')) ?? null
    }, 'markdown reply rendered as rich nodes', 8000)
    assert.ok(body, 'rich markdown body found')
    assert.equal(body.querySelectorAll('ol > li').length, 2, 'two ordered items')
    assert.equal(body.querySelectorAll('ul > li').length, 2, 'two unordered items')
    assert.match(body.querySelector('strong')?.textContent || '', /校验目标/)
    assert.equal(body.querySelector('code')?.textContent, 'zhijue_validate')
    assert.ok(!body.textContent?.includes('**'), 'raw ** markers are not shown')
    assert.ok(!body.textContent?.includes('`'), 'raw backticks are not shown')
  } finally {
    page.close()
    await env.cleanup()
  }
})
