// 配音 A/B 诊断实验室（v0.3.1 配音优化第 1 轮）
// 同一份“真实高危稿”（摘自 r4/r5/h2/a1 成片旁白）× 4 个音色/语速变体，
// 逐句 Edge TTS 合成后用 ffmpeg 句间插 0.55s 静音拼接为完整对照样片，交付 E 盘供人耳选型。
// 运行：node eval/tts-lab/tts-ab.mjs
import path from 'node:path'
import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts'
import ffmpegPath from 'ffmpeg-static'

const execFileP = promisify(execFile)
const LAB = 'T:/mostidea/zhixu-vision/eval/tts-lab'
const OUT = path.join(LAB, 'out')
const DELIVER = 'E:/ai产物/智觉/配音优化-REV-A'
const FFMPEG = ffmpegPath

// 10 句全部摘自基线评测成片的真实旁白（仅第 2 句取同句后半段），顺序固定便于跨版本拖进度对比
const SCRIPT = [
  '同样输入命中缓存，Flash 单价仅未命中的五十分之一，Pro 为三十分之一。这就是最直接的省钱杠杆。',
  '其余时段含周末节假日全天空闲，半价。',
  '三类任务：隐含目标要达成字面外的结果；缺参数声明默认或标阻塞；多步收尾完成测试、同步与验证。',
  '粉十五克，中细研磨。水温九十二到九十四度。粉水比一比十五，总注水二百二十五克。',
  '投粉摇平，注三十克水，静置三十秒。闷蒸助排二氧化碳，均匀萃取。',
  '价格据官方价格页，知识库核验至二零二六年十二月二十七日，以官网为准。',
  'stdio MCP Server 提供五个工具：zhijue_guide、zhijue_validate、zhijue_preview、zhijue_render、zhijue_job，全部在本机运行。',
  '评分零到二分：两分闭环且验证声明，一分部分或未验证，零分字面、跑偏或只反问。',
  '可观测的主动性，是指在欠定义任务中，代理在字面指令之外，把隐含目标推进到可用闭环的行为倾向。',
  '能力仍在 alpha 早期，效果以本机实测为准。',
]

const VARIANTS = [
  { id: 'A-yunxi-plus8', label: 'A-当前版-云希Yunxi-语速+8%', voice: 'zh-CN-YunxiNeural', rate: '+8%' },
  { id: 'B-yunxi-normal', label: 'B-云希Yunxi-自然语速+0%', voice: 'zh-CN-YunxiNeural', rate: '+0%' },
  { id: 'C-yunyang-normal', label: 'C-云扬Yunyang-专业播报+0%', voice: 'zh-CN-YunyangNeural', rate: '+0%' },
  { id: 'D-yunjian-normal', label: 'D-云健Yunjian-浑厚解说+0%', voice: 'zh-CN-YunjianNeural', rate: '+0%' },
]

const ensure = (p) => fs.mkdirSync(p, { recursive: true })
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a)

async function synthOne(text, voice, rate, dir) {
  ensure(dir)
  const tts = new MsEdgeTTS({ connectionTimeoutMs: 15_000, synthesisTimeoutMs: 60_000 })
  try {
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3, {
      wordBoundaryEnabled: true,
      sentenceBoundaryEnabled: true,
    })
    await tts.toFile(dir, text, { rate })
  } finally {
    tts.close()
  }
  const audio = path.join(dir, 'audio.mp3')
  if (!fs.existsSync(audio)) throw new Error('audio.mp3 missing')
  return audio
}

async function synthWithRetry(text, voice, rate, dir, retries = 2) {
  let last
  for (let i = 0; i <= retries; i += 1) {
    try {
      return await synthOne(text, voice, rate, dir)
    } catch (err) {
      last = err
      log('  retry', i + 1, err?.message ?? err)
      await new Promise((r) => setTimeout(r, 1200 * (i + 1)))
    }
  }
  throw last
}

async function buildSilence(file) {
  if (fs.existsSync(file)) return
  await execFileP(FFMPEG, ['-y', '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono', '-t', '0.55', '-c:a', 'libmp3lame', '-b:a', '48k', file])
}

async function concat(files, outFile, listFile, silence) {
  const lines = []
  files.forEach((f, i) => {
    lines.push(`file '${f.replace(/\\/g, '/')}'`)
    if (i < files.length - 1) lines.push(`file '${silence.replace(/\\/g, '/')}'`)
  })
  fs.writeFileSync(listFile, lines.join('\n'), 'utf8')
  await execFileP(FFMPEG, ['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c:a', 'libmp3lame', '-b:a', '48k', outFile])
}

async function durationOf(file) {
  try {
    await execFileP(FFMPEG, ['-hide_banner', '-i', file])
    return null
  } catch (err) {
    const m = String(err?.stderr ?? '').match(/Duration:\s*(\d+):(\d+):([\d.]+)/)
    if (!m) return null
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
  }
}

ensure(OUT)
ensure(DELIVER)
const silence = path.join(OUT, 'silence-0.55.mp3')
await buildSilence(silence)

const summary = []
for (const v of VARIANTS) {
  log('=== variant', v.id, v.voice, v.rate, '===')
  const vDir = path.join(OUT, v.id)
  ensure(vDir)
  const audios = []
  for (let i = 0; i < SCRIPT.length; i += 1) {
    const dir = path.join(vDir, String(i + 1).padStart(2, '0'))
    const audio = path.join(dir, 'audio.mp3')
    if (fs.existsSync(audio)) {
      audios.push(audio)
      log(`  ${i + 1}/${SCRIPT.length} cached`)
      continue
    }
    const a = await synthWithRetry(SCRIPT[i], v.voice, v.rate, dir)
    audios.push(a)
    log(`  ${i + 1}/${SCRIPT.length} ok`)
  }
  const outFile = path.join(DELIVER, `${v.label}.mp3`)
  const listFile = path.join(vDir, 'concat.txt')
  await concat(audios, outFile, listFile, silence)
  const dur = await durationOf(outFile)
  const sizeMB = (fs.statSync(outFile).size / 1048576).toFixed(2)
  summary.push({ variant: v.label, file: outFile, durationSec: dur == null ? null : Number(dur.toFixed(1)), sizeMB })
  log('  ->', outFile, dur?.toFixed(1) + 's', sizeMB + 'MB')
}

fs.writeFileSync(path.join(OUT, 'ab-summary.json'), JSON.stringify({ generatedAt: new Date().toISOString(), script: SCRIPT, summary }, null, 2), 'utf8')
log('ALL DONE')
console.log(JSON.stringify(summary, null, 2))
