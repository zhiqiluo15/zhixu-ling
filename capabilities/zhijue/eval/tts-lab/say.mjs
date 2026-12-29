// 单词/单句试听探针：用当前默认（或指定）Edge 音色把一句话合成成单个 mp3，供人耳快速验收读音。
// 用法: node eval/tts-lab/say.mjs <outMp3绝对路径> <文本> [voice] [rate]
// 例:   node eval/tts-lab/say.mjs E:\tmp\qu.mp3 "分两三次小圈注到" zh-CN-YunjianNeural +0%
import path from 'node:path'
import fs from 'node:fs'
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts'

const [out, text, voice = 'zh-CN-YunjianNeural', rate = '+0%'] = process.argv.slice(2)
if (!out || !text) {
  console.error('usage: say.mjs <outMp3> <text> [voice] [rate]')
  process.exit(1)
}
const dir = path.dirname(out)
fs.mkdirSync(dir, { recursive: true })
const tmp = path.join(dir, `.say-tmp-${Date.now()}`)
fs.mkdirSync(tmp, { recursive: true })
try {
  const tts = new MsEdgeTTS({ connectionTimeoutMs: 15_000, synthesisTimeoutMs: 60_000 })
  await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3, { wordBoundaryEnabled: false })
  await tts.toFile(tmp, text, { rate })
  tts.close()
  fs.copyFileSync(path.join(tmp, 'audio.mp3'), out)
  console.log(out)
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
