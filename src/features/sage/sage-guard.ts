/**
 * 智者最终提示词的确定性校验（只在 `sage.compile` 输出时使用）：
 * 模型偶发把占位/反问/寒暄话当成最终提示词，这些不是可执行提示词，一律丢弃。
 */

// 模型偶发把「请你补充信息/我来帮你梳理」这类占位/反问话塞进 final_prompt，这些不是可执行提示词。
const PLACEHOLDER_RE = /帮你(梳理|生成|整理|扩写)|帮我梳理|生成最终提示词|最终提示词|请描述一个具体任务|请描述具体任务|请提供具体|请提供.{0,16}(标准|用途|信息|要求|范围)|请补充|请确认.{0,10}信息|需要更多信息|请告诉我.{0,8}(需求|任务|具体)|我将帮|我会帮|请提供更多|提供具体的统计/
const CLARIFY_ASK_RE = /请提供|请补充|请确认|请描述|能否提供|可否提供|请说明|告诉我.{0,12}(标准|用途|偏好|需求|具体要求)|需要更多(信息|细节)|还需(了解|确认)/

/** 校验模型给出的最终提示词：丢弃空值、寒暄、元话语、占位/反问式内容；有效才返回。 */
export function sanitizeFinalPrompt(prompt: string | null | undefined): string | null {
  if (typeof prompt !== 'string') return null
  const value = prompt.trim()
  if (!value) return null
  if (/不应存在|纯寒暄/.test(value)) return null
  if (/^(你好|您好|嗨|在吗|在不在|hi|hello)[。！!？?，,\s]*$/i.test(value)) return null
  if (PLACEHOLDER_RE.test(value)) return null
  if (/[？?]\s*$/.test(value) && CLARIFY_ASK_RE.test(value)) return null
  return value
}
