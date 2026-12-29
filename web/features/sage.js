(() => {
  'use strict';
  const ui = window.ZhixuLingUI;
  if (!ui) return;
  const { el, request, toast, $ } = ui;

  const FINAL_BLOCK = /<final_prompt>\s*([\s\S]*?)\s*<\/final_prompt>/;

  function stripFinalBlock(text) {
    return String(text || '').replace(FINAL_BLOCK, '').trim();
  }

  function formatTime(ts) {
    if (!ts) return '';
    try {
      return new Date(ts).toLocaleString('zh-CN', {
        hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      });
    } catch (error) {
      return '';
    }
  }

  function copyText(text) {
    const fallback = () => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.append(ta);
        ta.select();
        const ok = document.execCommand && document.execCommand('copy');
        ta.remove();
        return !!ok;
      } catch (error) {
        return false;
      }
    };
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text).then(() => true, fallback);
    }
    return Promise.resolve(fallback());
  }

  let model = '';
  let available = false;
  let statusLoaded = false;
  let historyItems = [];
  let activeId = null;
  let messages = [];
  let sending = false;
  let starting = false;
  let compiling = false;
  let finalPrompt = null;
  let finalCardDismissed = false;
  let view = 'idle'; // 'idle' | 'chat' | 'history' | 'history-detail'
  // 能力中心「在智者中讨论」带入的元上下文草稿；模型未就绪时暂存，startChat 成功后填入输入框（不自动发送）。
  let pendingDraft = null;

  // ---------- DOM ----------

  const wrap = el('div', 'kb-wrap sg-wrap');

  const toggleRow = el('div', 'sg-toggle-row');
  const toggleLabel = el('label', 'kb-option');
  toggleLabel.title = '纯自愿使用：打开后智者会主动追问你的真实需求；关闭即结束，不在后台运行';
  const toggle = document.createElement('input');
  toggle.type = 'checkbox';
  toggle.id = 'sage-toggle';
  toggle.className = 'kb-option-input';
  const toggleSwitch = el('span', 'kb-switch');
  toggleSwitch.setAttribute('aria-hidden', 'true');
  const toggleText = el('span', 'kb-option-text', '开启智者（主动追问）');
  toggleLabel.append(toggle, toggleSwitch, toggleText);
  const historyBtn = el('button', 'kb-reindex-btn sg-history-btn', '历史');
  historyBtn.id = 'sage-history-btn';
  historyBtn.type = 'button';
  historyBtn.title = '查看智者历史澄清记录';
  toggleRow.append(toggleLabel, historyBtn);

  const hint = el('div', 'sg-hint');
  hint.id = 'sage-hint';

  const messagesBox = el('div', 'sg-messages');
  messagesBox.id = 'sage-messages';
  messagesBox.hidden = true;

  const finalCard = el('div', 'sg-final');
  finalCard.id = 'sage-final';
  finalCard.hidden = true;
  finalCard.append(el('div', 'sg-final-title', '最终提示词（可编辑，确认后发送给智心）'));
  const finalText = document.createElement('textarea');
  finalText.id = 'sage-final-text';
  finalText.rows = 8;
  finalText.spellcheck = false;
  finalCard.append(finalText);
  const finalActions = el('div', 'sg-final-actions');
  const sendZhixinBtn = el('button', 'sg-primary', '发送给智心');
  sendZhixinBtn.id = 'sage-send-zhixin';
  sendZhixinBtn.type = 'button';
  const copyPromptBtn = el('button', 'kb-reindex-btn', '复制');
  copyPromptBtn.id = 'sage-copy-btn';
  copyPromptBtn.type = 'button';
  copyPromptBtn.title = '复制最终提示词文本，可粘贴给其他人或其他工具';
  const continueBtn = el('button', 'kb-reindex-btn', '继续聊');
  continueBtn.id = 'sage-continue-btn';
  continueBtn.type = 'button';
  finalActions.append(sendZhixinBtn, copyPromptBtn, continueBtn);
  finalCard.append(finalActions);

  const composer = el('div', 'kb-ask-card sg-composer');
  composer.id = 'sage-composer';
  composer.hidden = true;
  const input = document.createElement('textarea');
  input.id = 'sage-input';
  input.rows = 3;
  input.spellcheck = false;
  input.placeholder = '回答智者的问题，或直接说你想让智心做什么…';
  const composerRow = el('div', 'sg-composer-row');
  const sendBtn = el('button', 'sg-primary', '发送');
  sendBtn.id = 'sage-send';
  sendBtn.type = 'button';
  const compileBtn = el('button', 'kb-reindex-btn sg-compose-btn', '整理成最终提示词');
  compileBtn.id = 'sage-compile-btn';
  compileBtn.type = 'button';
  compileBtn.title = '把当前对话整理成一条给智心的最终提示词；只发过一条消息时直接用你的原话';
  composerRow.append(sendBtn, compileBtn);
  const composerHint = el('span', 'kb-hint', 'Enter 发送 · Shift+Enter 换行 · 聊清楚后点「整理成最终提示词」');
  composer.append(input, composerRow, composerHint);

  const historyBox = el('div', 'sg-history-list');
  historyBox.id = 'sage-history';
  historyBox.hidden = true;

  const historyDetail = el('div', 'sg-history-detail');
  historyDetail.id = 'sage-history-view';
  historyDetail.hidden = true;
  const detailTop = el('div', 'sg-row');
  const backBtn = el('button', 'kb-reindex-btn', '返回历史');
  backBtn.type = 'button';
  const closeDetailBtn = el('button', 'kb-reindex-btn', '关闭');
  closeDetailBtn.type = 'button';
  detailTop.append(backBtn, closeDetailBtn);
  const detailTitle = el('div', 'sg-hint');
  const detailBody = el('div', 'sg-messages');
  const detailPrompt = el('pre', 'sg-readonly-prompt');
  detailPrompt.hidden = true;
  const copyBtn = el('button', 'sg-primary', '复制最终提示词');
  copyBtn.type = 'button';
  historyDetail.append(detailTop, detailTitle, detailBody, detailPrompt, copyBtn);

  wrap.append(toggleRow, hint, messagesBox, finalCard, composer, historyBox, historyDetail);

  ui.registerSidebarTab({
    id: 'sage',
    label: '智者',
    title: '先与本机小模型聊清需求，再把最终提示词发给智心',
    pane: wrap,
    onShow() { void refreshStatus(true); },
  });

  // 能力中心 → 智者的元层交接：只把「能力本体 + 工具契约」草稿放进智者输入框，
  // 不预设任务、不替用户发送；若智者会话尚未建立，先本地建会话（sage.start 不调用模型）。
  ui.registerSageHandoff?.(async draft => {
    const text = String(draft || '').trim();
    if (!text) return { ok: false, reason: 'empty_draft' };
    document.getElementById('tab-sage')?.click();
    if (!statusLoaded) {
      try { await refreshStatus(true); } catch { /* 状态读取失败走 available=false 降级 */ }
    }
    if (!available) {
      pendingDraft = text;
      toast('智者本机模型未就绪：能力上下文已暂存，启动模型并打开智者开关后填入');
      return { ok: true, drafted: false, available: false };
    }
    if (!activeId) {
      resetToIdle();
      pendingDraft = text; // startChat 成功分支负责填入输入框（不发送）
      toggle.checked = true;
      await startChat();
      return { ok: true, drafted: !!activeId, started: !!activeId, sent: false };
    }
    // 已有澄清会话：追加为可编辑草稿并聚焦，保留用户已输入的内容，发送权在用户。
    input.value = input.value.trim() ? `${input.value.replace(/\s+$/, '')}\n\n${text}` : text;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    return { ok: true, drafted: true, started: true, sent: false };
  });

  // ---------- 渲染 ----------

  function hintText() {
    if (!statusLoaded) return '正在读取本机模型状态…';
    if (!available) {
      return `本机模型 ${model || '（未设置）'} 未就绪：请确认本机模型服务已启动，并已拉取该模型。`;
    }
    const head = `当前模型：${model}。`;
    if (view === 'chat') return head + '智者只陪你聊天、问清细节，不执行任务；聊清楚后点「整理成最终提示词」，再发给智心。';
    if (view === 'history' || view === 'history-detail') return head + '正在查看历史澄清记录。';
    return head + '打开开关后，智者会先问清你的想法；聊清楚后点「整理成最终提示词」发给智心（纯自愿，关闭即结束）。';
  }

  function hasUserMessage() {
    return messages.some(m => m.role === 'user' && !m.pending);
  }

  function syncControls() {
    const busy = sending || starting || compiling;
    toggle.disabled = !available || busy;
    sendBtn.disabled = !activeId || busy || !available;
    compileBtn.disabled = !activeId || busy || !available || !hasUserMessage();
    input.disabled = !activeId || busy || !available;
    sendZhixinBtn.disabled = busy;
    copyPromptBtn.disabled = busy;
    continueBtn.disabled = busy;
    compileBtn.textContent = compiling ? '整理中…' : '整理成最终提示词';
  }

  function renderMessages(container, list) {
    container.replaceChildren();
    for (const msg of list) {
      if (msg.pending) continue;
      const isAssistant = msg.role === 'assistant';
      const bubble = el('div', 'sg-msg ' + (isAssistant ? 'sg-msg-assistant' : 'sg-msg-user'));
      bubble.append(el('span', 'sg-msg-label', isAssistant ? '智者' : '你'));
      const body = el('div', 'sg-msg-body');
      const text = isAssistant ? stripFinalBlock(msg.content) : String(msg.content || '').trim();
      if (isAssistant && text && typeof ui.markdownToFragment === 'function') {
        // 复用主界面安全 Markdown 渲染器（全程 DOM 构建、代码块 textContent、链接仅 http(s)）。
        body.classList.add('sg-md');
        body.append(ui.markdownToFragment(text));
      } else {
        body.textContent = text || (isAssistant ? '已整理成最终提示词。' : '');
      }
      bubble.append(body);
      container.append(bubble);
    }
  }

  function renderChat() {
    if (view !== 'chat') {
      messagesBox.hidden = true;
      composer.hidden = true;
      finalCard.hidden = true;
      return;
    }
    messagesBox.hidden = false;
    composer.hidden = false;
    renderMessages(messagesBox, messages);
    if (sending || compiling) {
      const bubble = el('div', 'sg-msg sg-msg-assistant');
      bubble.append(el('span', 'sg-msg-label', '智者'));
      bubble.append(el('span', 'sg-msg-body sg-msg-pending', compiling ? '整理最终提示词中…' : '思考中…'));
      messagesBox.append(bubble);
    }
    finalCard.hidden = !finalPrompt || finalCardDismissed;
    messagesBox.scrollTop = messagesBox.scrollHeight;
  }

  function renderHistoryVisibility() {
    historyBox.hidden = view !== 'history';
    historyDetail.hidden = view !== 'history-detail';
  }

  function render() {
    renderChat();
    renderHistoryVisibility();
    syncControls();
    hint.classList.toggle('sg-warn', statusLoaded && !available);
    hint.textContent = hintText();
  }

  // ---------- 状态 ----------

  async function refreshStatus(silent) {
    try {
      const data = await request('sage.status');
      model = typeof data.model === 'string' ? data.model : '';
      available = data.available === true;
      historyItems = Array.isArray(data.history) ? data.history : [];
      statusLoaded = true;
      if (!available && toggle.checked) toggle.checked = false;
      if (view === 'history') fillHistoryList();
      render();
    } catch (error) {
      statusLoaded = true;
      available = false;
      render();
      if (!silent) toast((error && error.message) || '读取智者状态失败');
    }
  }

  function resetToIdle() {
    activeId = null;
    messages = [];
    finalPrompt = null;
    finalCardDismissed = false;
    sending = false;
    starting = false;
    compiling = false;
    view = 'idle';
    toggle.checked = false;
    input.value = '';
    if (typeof finalText !== 'undefined') finalText.value = '';
    render();
  }

  // ---------- 对话 ----------

  async function startChat() {
    if (!available) {
      toggle.checked = false;
      render();
      toast(`本机模型 ${model || ''} 未就绪：请确认本机模型服务已启动，并已拉取该模型`);
      return;
    }
    starting = true;
    render();
    try {
      const data = await request('sage.start');
      const conv = data.conversation || {};
      activeId = conv.id;
      messages = (conv.messages || []).map(m => ({ role: m.role, content: m.content || '' }));
      finalPrompt = null;
      finalCardDismissed = false;
      starting = false;
      toggle.checked = true;
      view = 'chat';
      input.value = '';
      render();
      input.focus();
      if (pendingDraft) {
        // 能力中心交接：只填草稿，由用户补充意图后自行发送（D53 去引导化）。
        const draft = pendingDraft;
        pendingDraft = null;
        input.value = draft;
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    } catch (error) {
      starting = false;
      toggle.checked = false;
      render();
      toast((error && error.message) || '智者启动失败');
    }
  }

  async function sendMessage() {
    if (!activeId || sending || starting || compiling || !available) return;
    const text = input.value.trim();
    if (!text) return;
    sending = true;
    input.value = '';
    // 发了新消息，旧卡片可能已过期：先隐藏，重新点「整理成最终提示词」后再生效。
    const previousDismissed = finalCardDismissed;
    finalCardDismissed = true;
    messages.push({ role: 'user', content: text });
    messages.push({ role: 'assistant', content: '', pending: true });
    render();
    try {
      const data = await request('sage.send', { id: activeId, message: text });
      const assistant = messages[messages.length - 1];
      delete assistant.pending;
      assistant.content = (data.message && data.message.content) || data.reply || '';
      sending = false;
      render();
      void refreshStatus(true);
    } catch (error) {
      messages.pop();
      messages.pop();
      sending = false;
      finalCardDismissed = previousDismissed;
      input.value = text;
      render();
      toast((error && error.message) || '智者回复失败');
    }
  }

  async function compilePrompt() {
    if (!activeId || sending || starting || compiling || !available) return;
    if (!hasUserMessage()) {
      toast('先和智者说点什么，再整理成最终提示词');
      return;
    }
    const id = activeId;
    compiling = true;
    render();
    try {
      const data = await request('sage.compile', { id });
      finalPrompt = data.finalPrompt || '';
      finalCardDismissed = false;
      finalText.value = finalPrompt;
      compiling = false;
      render();
      if (finalPrompt) toast('已整理成最终提示词，可编辑后发送给智心');
    } catch (error) {
      compiling = false;
      render();
      toast((error && error.message) || '整理最终提示词失败');
    }
  }

  async function sendToZhixin() {
    if (!activeId || sending || starting || compiling) return;
    const prompt = finalText.value.trim();
    if (!prompt) {
      toast('最终提示词不能为空');
      return;
    }
    const current = (typeof ui.getCurrentWorkspace === 'function' ? ui.getCurrentWorkspace() : '') || '';
    const workspaceInput = $('workspace-input');
    let stored = '';
    try { stored = localStorage.getItem('zhixu-ling.workspace') || ''; } catch (error) { stored = ''; }
    const workspace = current.trim() || ((workspaceInput && workspaceInput.value) || '').trim() || stored.trim();
    if (!workspace) {
      toast('请先在「会话」页选择工作区路径，再发送给智心');
      return;
    }
    const id = activeId;
    sending = true;
    render();
    try {
      const data = await request('sage.sendToZhixin', { id, prompt, workspace });
      toast('已发送给智心，正在新会话中开始');
      resetToIdle();
      await ui.openSession(data.sessionId);
      void refreshStatus(true);
    } catch (error) {
      sending = false;
      render();
      toast((error && error.message) || '发送给智心失败');
    }
  }

  // ---------- 历史 ----------

  function fillHistoryList() {
    historyBox.replaceChildren();
    if (!historyItems.length) {
      historyBox.append(el('div', 'sg-hint', '还没有历史澄清记录。'));
      return;
    }
    for (const item of historyItems) {
      const btn = el('button', 'sg-history-item');
      btn.type = 'button';
      btn.append(el('span', '', item.title || '未命名澄清'));
      const meta = [formatTime(item.updatedAt), `${item.messageCount || 0} 条消息`];
      if (item.hasFinalPrompt) meta.push('有最终提示词');
      if (item.delivered) meta.push('已发送给智心');
      btn.append(el('span', 'sg-history-meta', meta.filter(Boolean).join(' · ')));
      btn.addEventListener('click', () => { void openHistoryDetail(item.id); });
      historyBox.append(btn);
    }
  }

  function showHistoryList() {
    view = 'history';
    fillHistoryList();
    render();
  }

  function fillHistoryDetail(conv) {
    detailTitle.textContent = [conv.title || '未命名澄清', formatTime(conv.updatedAt)].filter(Boolean).join(' · ');
    renderMessages(detailBody, (conv.messages || []).map(m => ({ role: m.role, content: m.content || '' })));
    const fp = (conv.finalPrompt || '').trim();
    detailPrompt.hidden = !fp;
    detailPrompt.textContent = fp;
    copyBtn.hidden = !fp;
    copyBtn.onclick = () => {
      if (!fp) return;
      Promise.resolve(copyText(fp)).then(ok => toast(ok ? '已复制最终提示词' : '复制失败，请手动选择文本复制'));
    };
  }

  async function openHistoryDetail(id) {
    try {
      const data = await request('sage.get', { id });
      const conv = data.conversation || {};
      view = 'history-detail';
      fillHistoryDetail(conv);
      render();
    } catch (error) {
      toast((error && error.message) || '加载历史记录失败');
    }
  }

  function closeHistory() {
    if (view !== 'history' && view !== 'history-detail') return;
    view = 'idle';
    render();
  }

  // ---------- 事件 ----------

  toggle.addEventListener('change', () => {
    if (toggle.checked) void startChat();
    else resetToIdle();
  });

  sendBtn.addEventListener('click', () => { void sendMessage(); });
  input.addEventListener('keydown', ev => {
    if (ev.key !== 'Enter' || ev.shiftKey || ev.isComposing || ev.keyCode === 229) return;
    ev.preventDefault();
    void sendMessage();
  });

  compileBtn.addEventListener('click', () => { void compilePrompt(); });
  sendZhixinBtn.addEventListener('click', () => { void sendToZhixin(); });
  copyPromptBtn.addEventListener('click', () => {
    const prompt = finalText.value.trim();
    if (!prompt) {
      toast('最终提示词不能为空');
      return;
    }
    Promise.resolve(copyText(prompt)).then(ok => {
      if (!ok) {
        toast('复制失败，请手动选择文本复制');
        return;
      }
      toast('已复制最终提示词');
      copyPromptBtn.textContent = '已复制';
      setTimeout(() => { copyPromptBtn.textContent = '复制'; }, 1500);
    });
  });
  continueBtn.addEventListener('click', () => {
    finalCardDismissed = true;
    render();
    input.focus();
  });

  historyBtn.addEventListener('click', () => {
    if (toggle.checked || sending || compiling) {
      toast('先关闭智者开关，再查看历史');
      return;
    }
    if (view === 'history' || view === 'history-detail') closeHistory();
    else showHistoryList();
  });
  backBtn.addEventListener('click', () => {
    if (view === 'history-detail') showHistoryList();
    else closeHistory();
  });
  closeDetailBtn.addEventListener('click', closeHistory);

  ui.onHello(msg => {
    if (msg.sageEnabled !== true) return;
    ui.setTabVisible('sage', true);
    void refreshStatus(true);
  });

  render();
})();
