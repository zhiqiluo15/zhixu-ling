/**
 * Session title policy (2026-12-24, A2-a):
 * titles start as the first prompt compacted to one line; bare greetings such as
 * 「你好」used to pin useless sidebar titles forever. These pure helpers let the
 * gateway seed a placeholder, upgrade it to the first substantive prompt, and keep
 * user-renamed titles sacred. They are also reused by the one-off history backfill.
 */

export const TITLE_MAX_CHARS = 18

/** Collapse all whitespace runs and cap to TITLE_MAX_CHARS with an ellipsis. */
export function compactTitle(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= TITLE_MAX_CHARS) return collapsed
  return collapsed.slice(0, TITLE_MAX_CHARS) + '…'
}

/** Bare greetings / acknowledgements / connectivity checks that carry no topic. */
const PLACEHOLDER_WORDS = new Set([
  '你好', '您好', '嗨', '哈喽', '哈啰', 'hi', 'hello', 'hey',
  '在吗', '在么', '在不在', '早上好', '上午好', '中午好', '下午好', '晚上好', '晚安',
  'ok', 'okay', '好', '好的', '好呀', '嗯', '嗯嗯', '哦', '哦哦', '收到',
  '谢谢', '感谢', '多谢', 'thanks', 'thankyou', 'thx',
  'test', 'testing', '测试', 'ping', 'pong',
])

/** True when a title/prompt is just a greeting or acknowledgement (no task). */
export function isPlaceholderTitle(text: string): boolean {
  const normalized = text
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '')
    .replace(/[呀啊哦哇呐啦~～]+$/u, '')
  if (!normalized) return true
  if (PLACEHOLDER_WORDS.has(normalized)) return true
  // Short reduplicated greetings such as 「你好呀」after particle stripping are covered above;
  // accept at most a two-character greeting core with a trailing particle already removed.
  return false
}

/**
 * First line carrying real task content; greeting-only leading lines are skipped.
 * Returns null when the whole prompt is a bare greeting / empty.
 */
export function firstSubstantivePrompt(text: string): string | null {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  for (const line of lines) {
    if (!isPlaceholderTitle(line)) return line
  }
  return null
}

export type TitleSource = 'auto' | 'user'

/**
 * Decide whether an incoming prompt should change the auto title.
 * - user-owned titles never change;
 * - substantive prompts fill an empty title or replace a greeting placeholder;
 * - substantive titles already derived from a real task are stable (no per-turn churn);
 * - greeting-only prompts only seed a title when there is none.
 * Returns the new compact title, or null to leave the current one untouched.
 */
export function decideAutoTitle(
  currentTitle: string,
  source: TitleSource | undefined,
  promptText: string,
): string | null {
  if (source === 'user') return null
  const substantive = firstSubstantivePrompt(promptText)
  if (substantive) {
    if (!currentTitle.trim() || isPlaceholderTitle(currentTitle)) return compactTitle(substantive)
    return null
  }
  if (!currentTitle.trim()) {
    const seed = promptText.replace(/\s+/g, ' ').trim()
    return seed ? compactTitle(seed) : null
  }
  return null
}

/**
 * Backfill decision for existing meta.json + historical user messages.
 * Upgrades placeholder/empty titles from the first substantive past prompt.
 * Returns a new compact title or null when the meta should stay as-is.
 */
export function retitleHistory(
  meta: { title: string; titleSource?: TitleSource | string },
  userTexts: readonly string[],
): string | null {
  if (meta.titleSource === 'user') return null
  if (meta.title.trim() && !isPlaceholderTitle(meta.title)) return null
  const substantive = userTexts.map(firstSubstantivePrompt).find((line): line is string => Boolean(line))
  if (substantive) return compactTitle(substantive)
  if (!meta.title.trim() && userTexts.length > 0) {
    const first = userTexts[0].replace(/\s+/g, ' ').trim()
    return first ? compactTitle(first) : null
  }
  return null
}
