// 发音纠正层：项目级发音词典（短语 → 朗读替换文本），只作用于送给 TTS 的文本。
// 字幕与时间轴的权威始终是原始 narration；替换通常是「加语境字/同义改写」，
// timeline.alignCueTimes 的近邻容错匹配可吸收插入字，不改变字幕内容。

/**
 * 把 pronunciation 归一为按词长降序的 [{word,say}]（最长匹配优先）。
 * 支持两种 project 写法：
 *   1) 对象：{ "小圈": "小圆圈" }
 *   2) 数组：[{ "word": "小圈", "say": "小圆圈" }]
 */
export function normalizeLexicon(pronunciation) {
  let entries = []
  if (pronunciation && typeof pronunciation === 'object' && !Array.isArray(pronunciation)) {
    entries = Object.entries(pronunciation).map(([word, say]) => ({ word, say }))
  } else if (Array.isArray(pronunciation)) {
    entries = pronunciation.map((e) => (e && typeof e === 'object' ? { word: e.word, say: e.say } : null))
  }
  return entries
    .filter((e) => e
      && typeof e.word === 'string' && e.word.trim().length > 0
      && typeof e.say === 'string' && e.say.trim().length > 0)
    .map((e) => ({ word: e.word.trim(), say: e.say }))
    .sort((a, b) => b.word.length - a.word.length)
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 单次扫描替换：按最长词优先建一个 alternation 正则，命中后查表替换。
 * 不会对替换产物二次扫描（避免短词条目二次改写长词条目的 say）。
 * 无词典或无文本时原样返回。
 */
export function applyPronunciation(text, pronunciation) {
  const input = String(text ?? '')
  const entries = normalizeLexicon(pronunciation)
  if (!input || entries.length === 0) return input
  const byWord = new Map(entries.map((e) => [e.word, e.say]))
  const re = new RegExp(entries.map((e) => escapeRegExp(e.word)).join('|'), 'g')
  return input.replace(re, (m) => byWord.get(m) ?? m)
}
