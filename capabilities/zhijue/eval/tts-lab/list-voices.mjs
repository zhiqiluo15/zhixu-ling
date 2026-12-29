// 一次性探针：列出 Edge 朗读服务当前实际可用的 zh-CN 音色（不凭记忆写音色名）
import { MsEdgeTTS } from 'msedge-tts'

const tts = new MsEdgeTTS({ connectionTimeoutMs: 15_000 })
try {
  const voices = await tts.getVoices()
  const zh = voices
    .filter((v) => v.Locale?.toLowerCase().startsWith('zh-cn'))
    .map((v) => `${v.ShortName} | ${v.Gender} | ${v.FriendlyName}`)
  console.log(`zh-CN voices (${zh.length}):`)
  console.log(zh.join('\n'))
} catch (err) {
  console.error('GET VOICES FAILED:', err?.message ?? err)
  process.exitCode = 1
} finally {
  tts.close()
}
