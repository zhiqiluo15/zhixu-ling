// 注入页面执行的自包含函数（MV3 chrome.scripting.executeScript 的 func 会被序列化，
// 因此这些函数不能引用模块/闭包作用域变量）。与 zhixu/browser/src/page-scripts.ts 保持同义。

export function collectSnapshot(maxNodes, textLimit) {
  document.querySelectorAll('[data-zx-ref]').forEach((el) => el.removeAttribute('data-zx-ref'))
  const selector = [
    'a[href]', 'button', 'input:not([type=hidden])', 'textarea', 'select', 'summary',
    '[role=button]', '[role=link]', '[role=tab]', '[role=checkbox]', '[role=menuitem]', '[role=switch]',
    '[contenteditable="true"]', '[contenteditable=""]',
  ].join(',')
  const rows = []
  const nodes = Array.from(document.querySelectorAll(selector))
  for (const el of nodes) {
    if (rows.length >= maxNodes) break
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) continue
    const style = window.getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue
    if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') continue

    const ref = `e${rows.length + 1}`
    el.setAttribute('data-zx-ref', ref)

    let label = (el.getAttribute('aria-label') || '').trim()
    const tag = el.tagName.toLowerCase()
    if (label === '' && tag === 'input') {
      label = (el.placeholder || el.value || el.name || el.type || '').trim()
    }
    if (label === '' && tag === 'select') {
      label = (el.selectedOptions[0] && el.selectedOptions[0].text || el.name || '').trim()
    }
    if (label === '') label = (el.textContent || '').replace(/\s+/g, ' ').trim()
    if (label === '') label = (el.getAttribute('title') || '').trim()

    const role = el.getAttribute('role')
    rows.push({ ref, kind: role ? `${tag}[role=${role}]` : tag, label: label.slice(0, 100) })
  }
  const rawText = (document.body && document.body.innerText || '').replace(/\n{3,}/g, '\n\n')
  return {
    url: location.href,
    title: document.title,
    refCount: rows.length,
    rows,
    text: rawText.slice(0, textLimit),
  }
}

export function clickRef(ref) {
  const el = document.querySelector(`[data-zx-ref="${ref}"]`)
  if (!el) return { ok: false, reason: 'stale-ref' }
  el.scrollIntoView({ block: 'center', inline: 'center' })
  if (el.focus) el.focus()
  el.click()
  return { ok: true, tag: el.tagName.toLowerCase(), label: (el.textContent || '').trim().slice(0, 80) }
}

export function typeRef(ref, text, clear, submit) {
  const el = document.querySelector(`[data-zx-ref="${ref}"]`)
  if (!el) return { ok: false, reason: 'stale-ref' }
  el.scrollIntoView({ block: 'center' })
  el.focus()
  const tag = el.tagName.toLowerCase()

  if (tag === 'input' || tag === 'textarea') {
    const proto = tag === 'input' ? window.HTMLInputElement.prototype : window.HTMLTextAreaElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set
    if (setter) {
      if (clear) setter.call(el, '')
      setter.call(el, clear || el.value === '' ? text : el.value + text)
    } else {
      el.value = clear ? text : el.value + text
    }
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    if (submit) {
      const form = el.form
      if (form && typeof form.requestSubmit === 'function') form.requestSubmit()
      else el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }))
    }
    return { ok: true, tag }
  }

  if (el.isContentEditable) {
    if (clear) el.textContent = ''
    el.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: text, bubbles: true }))
    el.textContent = (el.textContent || '') + text
    el.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: text, bubbles: true }))
    return { ok: true, tag: 'contenteditable' }
  }

  return { ok: false, reason: 'not-text-input', tag }
}

// 给 <input type=file> 装入一个由宿主读取并 base64 传入的文件（无需 chrome.debugger）。
export function uploadFile(ref, fileName, base64, mimeType) {
  const el = document.querySelector(`[data-zx-ref="${ref}"]`)
  if (!el) return { ok: false, reason: 'stale-ref' }
  if (el.tagName.toLowerCase() !== 'input' || el.type !== 'file') {
    return { ok: false, reason: 'not-file-input', tag: el.tagName.toLowerCase(), type: el.type || '' }
  }
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  const file = new File([bytes], fileName, { type: mimeType || 'application/octet-stream' })
  const dataTransfer = new DataTransfer()
  dataTransfer.items.add(file)
  el.files = dataTransfer.files
  // 清掉 React 等框架的值跟踪，强制 change 被识别为新文件。
  if (el._valueTracker && typeof el._valueTracker.setValue === 'function') el._valueTracker.setValue('')
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  return { ok: true, name: file.name, size: file.size }
}

// 在页面 MAIN world 安装对话框钩子（alert/confirm/prompt）。mode: accept|dismiss|native。
export function armDialog(mode, responseText) {
  const arm = window.__zxDialogArm || { last: null }
  arm.mode = mode
  arm.text = responseText || ''
  if (!window.__zxDialogArm) {
    window.__zxDialogArm = arm
    const wrap = (original, kind) => function zxDialogWrapper(message = '') {
      arm.last = { kind, message: String(message), at: Date.now() }
      if (arm.mode === 'accept') return kind === 'prompt' ? (arm.text || '') : true
      if (arm.mode === 'dismiss') return kind === 'confirm' ? false : null
      return original ? original.call(window, message) : undefined
    }
    window.alert = wrap(window.alert, 'alert')
    window.confirm = wrap(window.confirm, 'confirm')
    window.prompt = wrap(window.prompt, 'prompt')
  }
  return { armed: true, mode: arm.mode }
}

export function readDialog() {
  return (window.__zxDialogArm && window.__zxDialogArm.last) || null
}

export function waitReady(timeoutMs) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs
    const check = () => {
      if (document.readyState === 'complete' || Date.now() > deadline) {
        resolve({ readyState: document.readyState, url: location.href, title: document.title })
      } else {
        setTimeout(check, 200)
      }
    }
    check()
  })
}

export function extractContent(mode, selector, maxChars) {
  if (mode === 'links') {
    const links = Array.from(document.querySelectorAll('a[href]'))
      .map((a) => ({ text: (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120), href: a.href }))
      .slice(0, 200)
    return { links, truncated: links.length >= 200 }
  }
  const root = selector ? document.querySelector(selector) : document.body
  const text = (root && root.textContent || '').replace(/\s+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  return { text: text.slice(0, maxChars), truncated: text.length > maxChars }
}
