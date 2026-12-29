// 智觉 zhixu-vision — 端到端流水线：Project v1 → TTS/时间轴/字幕 → 代码画面 → 逐帧渲染 → 配音合成 → QC
// CLI 与未来 MCP Server 共用本文件；长任务状态经 JobStore 落 job.json 供轮询。
import path from 'node:path'
import { writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { ensureDir, readJson, writeJson } from './util.mjs'
import { validateProject } from './project.mjs'
import { synthesizeScene, DEFAULT_VOICE, DEFAULT_RATE } from './tts.mjs'
import { buildTimeline, toSRT } from './timeline.mjs'
import { renderHtml } from './template.mjs'
import { renderHtmlToMp4, runQcCheck, ffmpegPath } from './render.mjs'
import { buildVoiceTrack, muxVoice, probeFinal, normalizeLoudness } from './media.mjs'
import { applyPronunciation } from './pronounce.mjs'
import { JobStore } from './jobs.mjs'

const require = createRequire(import.meta.url)
const PKG_VERSION = require('../package.json').version

// 工作目录默认锚定 project.json 旁边的 out/，让工作室项目自包含；调用方可用 opts.workDir 覆盖。
function resolveWorkDir(scriptPath, slug, opts) {
  if (opts.workDir) return opts.workDir
  return path.join(path.dirname(path.resolve(scriptPath)), 'out')
}

async function loadValidProject(scriptPath) {
  const raw = await readJson(scriptPath)
  const { ok, errors, warnings, project } = validateProject(raw)
  for (const w of warnings) console.warn('  [契约警告]', w)
  if (!ok) throw new Error(`Project 契约校验失败：\n - ${errors.join('\n - ')}`)
  project.slug = project.slug ?? path.basename(path.dirname(scriptPath))
  return project
}

export async function runPipeline(scriptPath, opts = {}) {
  const root = opts.root ?? process.cwd()
  const script = await loadValidProject(scriptPath)
  const slug = opts.slug ?? script.slug
  const work = resolveWorkDir(scriptPath, slug, opts)
  await ensureDir(work)
  const job = new JobStore(work, slug)
  job.update({ phase: 'tts', percent: 4, project: scriptPath })

  const voice = script.voice?.voice ?? DEFAULT_VOICE
  const rate = script.voice?.rate ?? DEFAULT_RATE

  try {
    console.log(`\n[1/7] TTS：${script.scenes.length} 段旁白 · ${voice} · ${rate}（内容寻址缓存）`)
    const audioList = []
    for (const scene of script.scenes) {
      process.stdout.write(`  - ${scene.id} 合成中 ... `)
      const spoken = applyPronunciation(scene.narration, script.pronunciation)
      if (spoken !== scene.narration) process.stdout.write('(发音词典纠正) ')
      const audio = await synthesizeScene({
        text: spoken, workDir: work, ffmpegPath, voice, rate,
      })
      audioList.push(audio)
      console.log(`${audio.duration.toFixed(2)}s · ${audio.words.length} 词边界 · cache ${audio.key}`)
      job.update({ percent: Math.min(34, 6 + audioList.length * 7) })
    }

    console.log('[2/7] 构建时长驱动时间轴并对齐字幕')
    const timeline = buildTimeline(script, audioList, { gap: script.gap, tail: script.tail })
    await writeJson(path.join(work, 'timeline.json'), timeline)
    const srtPath = path.join(work, `${slug}.srt`)
    await writeFile(srtPath, toSRT(timeline.cues), 'utf8')
    job.update({ phase: 'timeline', percent: 40 })

    console.log(`[3/7] 生成动画 HTML：${timeline.width}×${timeline.height} · ${timeline.fps}fps · 总时长 ${timeline.total.toFixed(2)}s`)
    const htmlPath = path.join(work, `${slug}.html`)
    await writeFile(htmlPath, renderHtml(script, timeline), 'utf8')
    job.update({ phase: 'html', percent: 45 })

    console.log('[4/7] 确定性逐帧渲染画面（html2mp4 / Chrome / ffmpeg）')
    const silentPath = path.join(work, `${slug}.silent.mp4`)
    job.update({ phase: 'render', percent: 50 })
    await renderHtmlToMp4({ html: htmlPath, out: silentPath })
    job.update({ percent: 80 })

    console.log('[5/7] 拼接配音与段间停顿，并双-pass 归一化到 -14 LUFS')
    const rawVoicePath = await buildVoiceTrack({ timeline, audioList, workDir: work })
    const voicePath = path.join(work, `${slug}.voice.norm.m4a`)
    await normalizeLoudness(rawVoicePath, voicePath)
    job.update({ phase: 'audio', percent: 88 })

    console.log('[6/7] 封装音视频（视频/音频流直接 copy）')
    const finalPath = path.join(work, `${slug}.mp4`)
    await muxVoice({ video: silentPath, voice: voicePath, out: finalPath })
    job.update({ phase: 'mux', percent: 92 })

    console.log('[7/7] 成片探测 + QC 门禁 + 抽帧接触印样')
    const probe = await probeFinal(finalPath)
    const sheetPath = path.join(work, `${slug}-sheet.png`)
    let qcOk = true
    let qcError = null
    const maxFreeze = script.qc?.maxFreeze ?? 4
    job.update({ phase: 'qc', percent: 95 })
    try {
      await runQcCheck({ video: finalPath, sheet: sheetPath, maxFreeze })
    } catch (err) {
      qcOk = false
      qcError = err?.message ?? String(err)
      console.warn('  QC 存在未通过项：', qcError)
    }

    const manifest = {
      schema: script.schema,
      slug,
      title: script.title ?? null,
      createdAt: new Date().toISOString(),
      engine: `zhixu-vision@${PKG_VERSION}`,
      voice,
      rate,
      width: timeline.width,
      height: timeline.height,
      fps: timeline.fps,
      duration: Number(timeline.total.toFixed(3)),
      scenes: timeline.scenes.length,
      cues: timeline.cues.length,
      files: {
        final: finalPath,
        srt: srtPath,
        html: htmlPath,
        sheet: sheetPath,
        voice: voicePath,
        silent: silentPath,
        timeline: path.join(work, 'timeline.json'),
        job: job.path,
      },
      probe,
      qc: { ok: qcOk, error: qcError, maxFreeze },
    }
    await writeJson(path.join(work, `${slug}.manifest.json`), manifest)
    job.complete(manifest)

    console.log('\n================ 智觉出片完成 ================')
    console.log('成片  :', finalPath)
    console.log('字幕  :', srtPath)
    console.log('抽帧  :', sheetPath)
    console.log(`探测  : ${probe.duration?.toFixed(2) ?? '?'}s · video=${probe.hasVideo} · audio=${probe.hasAudio} · maxVol=${Number.isFinite(probe.maxVolume) ? `${probe.maxVolume}dB` : 'N/A'}`)
    console.log(`QC    : ${qcOk ? 'PASS' : 'FAIL（见上）'}`)
    return manifest
  } catch (err) {
    job.fail(err)
    throw err
  }
}

// 只做 校验 → TTS（缓存）→ 时间轴/字幕 → HTML，供快速抽帧预览调模板，不启动耗时渲染
export async function prepareHtml(scriptPath, opts = {}) {
  const root = opts.root ?? process.cwd()
  const script = await loadValidProject(scriptPath)
  const slug = opts.slug ?? script.slug
  const work = resolveWorkDir(scriptPath, slug, opts)
  await ensureDir(work)

  const voice = script.voice?.voice ?? DEFAULT_VOICE
  const rate = script.voice?.rate ?? DEFAULT_RATE
  const audioList = []
  for (const scene of script.scenes) {
    const audio = await synthesizeScene({
      text: applyPronunciation(scene.narration, script.pronunciation),
      workDir: work, ffmpegPath, voice, rate,
    })
    audioList.push(audio)
  }
  const timeline = buildTimeline(script, audioList, { gap: script.gap, tail: script.tail })
  await writeJson(path.join(work, 'timeline.json'), timeline)
  const srtPath = path.join(work, `${slug}.srt`)
  await writeFile(srtPath, toSRT(timeline.cues), 'utf8')
  const htmlPath = path.join(work, `${slug}.html`)
  await writeFile(htmlPath, renderHtml(script, timeline), 'utf8')
  return { work, slug, timeline, srtPath, htmlPath }
}
