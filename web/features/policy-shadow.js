(() => {
  'use strict';
  const ui = window.ZhixuLingUI;
  if (!ui) return;
  const { el } = ui;

  const POLICY_SCOPE_TEXT = {
    workspace: '工作区内',
    outside: '工作区外',
    mixed: '部分在工作区外',
    unknown: '无法判定',
  };

  function renderPolicyHint(hint) {
    if (!hint || typeof hint !== 'object') return null;
    const box = el('div', 'approval-hint');
    box.append(el('div', 'approval-hint-title', '静态风险提示（仅供参考，不改变本次审批）'));
    const verdict = hint.verdict === 'allow' || hint.verdict === 'prompt' || hint.verdict === 'deny' ? hint.verdict : 'prompt';
    const verdictLabel = verdict === 'deny' ? 'deny（高风险）' : verdict === 'prompt' ? 'prompt（需留意）' : 'allow（低风险）';
    box.append(el('div', 'approval-hint-verdict approval-hint-verdict-' + verdict, '规则判定：' + verdictLabel));
    if (Array.isArray(hint.reasons)) {
      for (const reason of hint.reasons.slice(0, 8)) box.append(el('div', 'approval-hint-reason', '· ' + String(reason)));
    }
    if (hint.command) box.append(el('div', 'approval-hint-meta', '提取到的命令：' + String(hint.command)));
    if (hint.cwd) box.append(el('div', 'approval-hint-meta', '工作目录：' + String(hint.cwd)));
    if (Array.isArray(hint.paths) && hint.paths.length > 0) {
      box.append(el('div', 'approval-hint-meta', '路径：' + hint.paths.map(String).join('、')));
    }
    if (hint.pathScope) {
      box.append(el('div', 'approval-hint-meta', '路径范围：' + (POLICY_SCOPE_TEXT[hint.pathScope] || String(hint.pathScope))));
    }
    if (hint.sandboxRequest) box.append(el('div', 'approval-hint-meta', '请求提权档位：' + String(hint.sandboxRequest)));
    if (Array.isArray(hint.ruleIds) && hint.ruleIds.length > 0) {
      box.append(el('div', 'approval-hint-meta', '命中规则：' + hint.ruleIds.map(String).join(', ')));
    }
    box.append(el('div', 'approval-hint-note', String(hint.advisory || '仅基于模型入参的静态判断，不做实际展开，不改变审批行为。')));
    return box;
  }

  ui.registerApprovalHint(req => renderPolicyHint(req && req.policyHint));
})();
