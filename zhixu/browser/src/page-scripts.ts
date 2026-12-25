/**
 * 注入页面执行的自包含函数。
 * 约束：这些函数会通过 Function.prototype.toString 序列化后交给 Runtime.evaluate，
 * 不能引用模块作用域的任何变量/辅助函数；类型标注仅在 Node 侧检查，序列化后被擦除。
 */

export interface SnapshotRow {
  ref: string
  kind: string
  label: string
}

export interface PageSnapshot {
  url: string
  title: string
  refCount: number
  rows: SnapshotRow[]
  text: string
}

/** 采集可见交互元素并打上 data-zx-ref 标记，同时返回页面正文摘录。 */
export function pageCollectSnapshot(maxNodes: number, textLimit: number): PageSnapshot {
  document.querySelectorAll('[data-zx-ref]').forEach((el) => el.removeAttribute('data-zx-ref'))
  const selector = [
    'a[href]', 'button', 'input:not([type=hidden])', 'textarea', 'select', 'summary',
    '[role=button]', '[role=link]', '[role=tab]', '[role=checkbox]', '[role=menuitem]', '[role=switch]',
    '[contenteditable="true"]', '[contenteditable=""]',
  ].join(',')
  const rows: SnapshotRow[] = []
  const nodes = Array.from(document.querySelectorAll(selector)) as HTMLElement[]
  for (const el of nodes) {
    if (rows.length >= maxNodes) break
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) continue
    const style = window.getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue
    if ((el as HTMLButtonElement).disabled === true || el.getAttribute('aria-disabled') === 'true') continue

    const ref = `e${rows.length + 1}`
    el.setAttribute('data-zx-ref', ref)

    let label = (el.getAttribute('aria-label') ?? '').trim()
    const tag = el.tagName.toLowerCase()
    if (label === '' && tag === 'input') {
      const input = el as HTMLInputElement
      label = (input.placeholder || input.value || input.name || input.type || '').trim()
    }
    if (label === '' && tag === 'select') {
      const select = el as HTMLSelectElement
      label = (select.selectedOptions[0]?.text ?? select.name ?? '').trim()
    }
    if (label === '') label = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
    if (label === '') label = (el.getAttribute('title') ?? '').trim()

    const role = el.getAttribute('role')
    rows.push({ ref, kind: role ? `${tag}[role=${role}]` : tag, label: label.slice(0, 100) })
  }
  const rawText = (document.body?.innerText ?? '').replace(/\n{3,}/g, '\n\n')
  return {
    url: location.href,
    title: document.title,
    refCount: rows.length,
    rows,
    text: rawText.slice(0, textLimit),
  }
}

/** 点击 data-zx-ref 对应的元素；返回是否命中及元素标签，供 Node 侧判断 stale ref。 */
export function pageClickRef(ref: string): { ok: boolean; reason?: string; tag?: string; label?: string } {
  const el = document.querySelector(`[data-zx-ref="${ref}"]`) as HTMLElement | null
  if (el === null) return { ok: false, reason: 'stale-ref' }
  el.scrollIntoView({ block: 'center', inline: 'center' })
  el.focus?.()
  el.click()
  return { ok: true, tag: el.tagName.toLowerCase(), label: (el.textContent ?? '').trim().slice(0, 80) }
}

/** 向输入框/文本域/contenteditable 写入文本；submit=true 时提交表单或派发回车。 */
export function pageTypeRef(
  ref: string,
  text: string,
  clear: boolean,
  submit: boolean,
): { ok: boolean; reason?: string; tag?: string } {
  const el = document.querySelector(`[data-zx-ref="${ref}"]`) as HTMLElement | null
  if (el === null) return { ok: false, reason: 'stale-ref' }
  el.scrollIntoView({ block: 'center' })
  el.focus()
  const tag = el.tagName.toLowerCase()

  if (tag === 'input' || tag === 'textarea') {
    const field = el as HTMLInputElement | HTMLTextAreaElement
    const proto = tag === 'input' ? window.HTMLInputElement.prototype : window.HTMLTextAreaElement.prototype
    const valueSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
    if (valueSetter !== undefined) {
      if (clear) valueSetter.call(field, '')
      valueSetter.call(field, clear || field.value === '' ? text : field.value + text)
    } else {
      field.value = clear ? text : field.value + text
    }
    field.dispatchEvent(new Event('input', { bubbles: true }))
    field.dispatchEvent(new Event('change', { bubbles: true }))
    if (submit) {
      const form = field.form
      if (form !== null && typeof form.requestSubmit === 'function') form.requestSubmit()
      else field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }))
    }
    return { ok: true, tag }
  }

  if (el.isContentEditable) {
    if (clear) el.textContent = ''
    el.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: text, bubbles: true }))
    el.textContent = (el.textContent ?? '') + text
    el.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: text, bubbles: true }))
    return { ok: true, tag: 'contenteditable' }
  }

  return { ok: false, reason: 'not-text-input', tag }
}

/** 抽取页面内容：正文文本、链接列表或指定选择器的文本。 */
export function pageExtract(
  mode: 'text' | 'links',
  selector: string,
  maxChars: number,
): { text?: string; links?: Array<{ text: string; href: string }>; truncated: boolean } {
  if (mode === 'links') {
    const links = Array.from(document.querySelectorAll('a[href]'))
      .map((a) => ({ text: (a.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120), href: (a as HTMLAnchorElement).href }))
      .slice(0, 200)
    return { links, truncated: links.length >= 200 }
  }
  const root = selector !== '' ? document.querySelector(selector) : document.body
  const text = (root?.textContent ?? '').replace(/\s+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  return { text: text.slice(0, maxChars), truncated: text.length > maxChars }
}

/** 把采集结果渲染成模型可读的紧凑文本（Node 侧执行，便于单测）。 */
export function formatSnapshot(snapshot: PageSnapshot, maxChars: number): string {
  const header = [
    `# ${snapshot.title || '(无标题)'}`,
    `URL: ${snapshot.url}`,
    `可交互元素 ${snapshot.refCount} 个（用 browser_click/browser_type 按 [eN] 引用操作）：`,
  ]
  const rows = snapshot.rows.map((row) => `- [${row.ref}] ${row.kind}${row.label !== '' ? ` ${JSON.stringify(row.label)}` : ''}`)
  let output = `${header.join('\n')}\n${rows.join('\n')}\n\n--- 页面正文摘录 ---\n${snapshot.text}`
  if (output.length > maxChars) {
    const total = output.length
    output = `${output.slice(0, maxChars)}\n…[输出已截断：${total} 字符，可用 browser_extract 分段读取]`
  }
  return output
}
