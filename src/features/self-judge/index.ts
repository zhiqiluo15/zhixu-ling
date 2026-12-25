import type { GatewayConfig } from '../../config.ts'
import { patchConfigFile } from '../../config.ts'
import { ShellError } from '../../errors.ts'
import type { LingFeature } from '../../features.ts'
import { hasCustomSelfJudgePrompt, loadSelfJudgePrompt, SELF_JUDGE_PROMPT_FILE } from './prompt.ts'

const selfJudge: LingFeature = {
  id: 'self-judge',
  config: {
    keys: ['selfJudge'],
    validate(file) {
      const value = file.selfJudge
      if (value !== undefined && typeof value !== 'boolean') {
        throw new Error(`invalid selfJudge: ${String(value)} (expected true | false)`)
      }
    },
    resolve({ file, overrides }) {
      const value = overrides.selfJudge ?? file.selfJudge ?? false
      if (typeof value !== 'boolean') {
        throw new Error(`invalid selfJudge: ${String(value)} (expected true | false)`)
      }
      return { selfJudge: value }
    },
  },
  promptBlocks({ config }: { config: GatewayConfig }) {
    if (config.featureValues.selfJudge !== true) return []
    // 自判开关开启时才追加内部判定提示；关闭时这里什么都不加（默认不显性）。
    return [{
      key: 'host.persona.self-judge',
      trust: 'product-instruction',
      cacheClass: 'stable',
      provenance: 'zhixu-ling/self-judge',
      order: 20,
      value: loadSelfJudgePrompt(config.dataDir),
    }]
  },
  gateway: {
    wsHandlers: {
      'judge.get': (_msg, ctx) => ({
        enabled: ctx.config.featureValues.selfJudge === true,
        customPrompt: hasCustomSelfJudgePrompt(ctx.config.dataDir),
        promptFile: SELF_JUDGE_PROMPT_FILE,
      }),
      'judge.set': async (msg, ctx) => {
        if (typeof msg.enabled !== 'boolean') {
          throw new ShellError('bad_message', 'judge.set 需要布尔值 enabled')
        }
        if (ctx.sessions.hasRunningSession()) {
          throw new ShellError('session_busy', '会话正在运行，请等待本轮结束或取消后再切换自判开关')
        }
        patchConfigFile(ctx.config.configPath, { selfJudge: msg.enabled })
        ctx.config.featureValues.selfJudge = msg.enabled
        await ctx.sessions.recycleIdleUpstreams('会话正在运行，请等待本轮结束或取消后再切换自判开关')
        return { enabled: ctx.config.featureValues.selfJudge }
      },
    },
  },
}

export default selfJudge
