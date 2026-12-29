// 智觉 zhixu-vision — 配音轨拼接、音视频合成、成片探测（全部走项目内 ffmpeg）
import path from 'node:path';
import { writeFile, mkdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { ffmpegPath } from './render.mjs';
import { parseFfmpegDuration } from './util.mjs';

function runFf(args) {
  return new Promise((resolve) => {
    execFile(ffmpegPath, args, { maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err?.code ?? 0, stdout: stdout ?? '', stderr: stderr ?? '' });
    });
  });
}

const toConcatPath = (p) => p.replaceAll('\\', '/');

async function makeSilence(seconds, out) {
  const r = await runFf(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'anullsrc=r=24000:cl=mono', '-t', String(seconds),
    '-c:a', 'libmp3lame', '-q:a', '4', out]);
  if (r.code !== 0) throw new Error(`生成静音失败: ${r.stderr.slice(-500)}`);
}

// 按时间轴把每段旁白与段间停顿拼成整条配音轨（停顿来自 timeline 的 scene.gap）
export async function buildVoiceTrack({ timeline, audioList, workDir }) {
  const gapDir = path.join(workDir, 'gaps')
  await mkdir(gapDir, { recursive: true }) // ffmpeg 不会自动创建输出目录
  const entries = [];
  for (let i = 0; i < timeline.scenes.length; i += 1) {
    const scene = timeline.scenes[i];
    const audio = audioList[i];
    if (!audio?.audio) throw new Error(`场景 ${scene.id} 缺少配音文件`);
    entries.push(`file '${toConcatPath(audio.audio)}'`);
    const silence = path.join(gapDir, `gap-${i}.mp3`);
    await makeSilence(scene.gap, silence);
    entries.push(`file '${toConcatPath(silence)}'`);
  }
  const listPath = path.join(workDir, 'concat.txt');
  await writeFile(listPath, `${entries.join('\n')}\n`, 'utf8');

  const voice = path.join(workDir, `${timeline.slug}.voice.mp3`);
  const r = await runFf(['-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'concat', '-safe', '0', '-i', listPath,
    '-c:a', 'libmp3lame', '-q:a', '4', voice]);
  if (r.code !== 0) throw new Error(`配音拼接失败: ${r.stderr.slice(-800)}`);
  return voice;
}

// 画面（html2mp4 已编码 H.264）与归一化 AAC 音轨直接 copy 封装，不二次编码
export async function muxVoice({ video, voice, out }) {
  const r = await runFf(['-y', '-hide_banner', '-loglevel', 'error',
    '-i', video, '-i', voice,
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'copy', '-c:a', 'copy',
    '-shortest', '-movflags', '+faststart', out]);
  if (r.code !== 0) throw new Error(`音视频合成失败: ${r.stderr.slice(-800)}`);
  return out;
}

// 双-pass EBU R128 响度归一化到 -14 LUFS（QC/平台口径），输出 AAC m4a 供无损封装
export async function normalizeLoudness(input, out) {
  const target = 'I=-14:TP=-1.5:LRA=11';
  const pass1 = await runFf(['-hide_banner', '-i', input,
    '-af', `loudnorm=${target}:print_format=json`, '-f', 'null', '-']);
  const jsonBlock = /\{\s*"input_i"[\s\S]*?\}/.exec(pass1.stderr);
  let af = `loudnorm=${target}`;
  if (jsonBlock) {
    try {
      const m = JSON.parse(jsonBlock[0]);
      af = `loudnorm=${target}:measured_I=${m.input_i}:measured_TP=${m.input_tp}`
        + `:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}`
        + `:offset=${m.target_offset}:linear=true`;
    } catch { /* JSON 解析失败则回退动态单 pass */ }
  }
  const r = await runFf(['-y', '-hide_banner', '-loglevel', 'error', '-i', input,
    '-af', af, '-ar', '48000', '-c:a', 'aac', '-b:a', '192k', out]);
  if (r.code !== 0) throw new Error(`响度归一化失败: ${r.stderr.slice(-800)}`);
  return out;
}

// 成片技术探测：时长/流编码/音量（验证配音真实存在且非静音）
export async function probeFinal(file) {
  const info = await runFf(['-hide_banner', '-i', file]);
  const stderr = info.stderr;
  const duration = parseFfmpegDuration(stderr);
  const hasVideo = /Video:\s*h264/.test(stderr);
  const hasAudio = /Audio:\s*aac/.test(stderr);

  const vol = await runFf(['-hide_banner', '-i', file, '-map', '0:a:0', '-af', 'volumedetect', '-f', 'null', '-']);
  const vErr = vol.stderr;
  const meanVolume = Number(/mean_volume:\s*(-?[\d.]+)\s*dB/.exec(vErr)?.[1] ?? Number.NaN);
  const maxVolume = Number(/max_volume:\s*(-?[\d.]+)\s*dB/.exec(vErr)?.[1] ?? Number.NaN);

  return { duration, hasVideo, hasAudio, meanVolume, maxVolume };
}
