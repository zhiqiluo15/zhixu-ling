// 智觉 zhixu-vision — 无副作用小工具
import { mkdir, readFile, writeFile } from 'node:fs/promises';

export const ensureDir = (p) => mkdir(p, { recursive: true });

export const readJson = async (p) => JSON.parse(await readFile(p, 'utf8'));

export const writeJson = (p, value) => writeFile(p, `${JSON.stringify(value, null, 2)}\n`, 'utf8');

// Edge TTS 的 Offset/Duration 单位是 100 纳秒 tick
export const ticksToSec = (ticks) => ticks / 1e7;

// 从 `ffmpeg -i file` 的 stderr 解析 Duration（无需 ffprobe）
export function parseFfmpegDuration(stderr) {
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

// 秒 -> SRT 时间码 HH:MM:SS,mmm（先转整数毫秒，避免 .9999 进位出 1000）
export function srtTime(sec) {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const pad = (n, l = 2) => String(n).padStart(l, '0');
  const h = Math.floor(totalMs / 3_600_000);
  const m = Math.floor((totalMs % 3_600_000) / 60_000);
  const s = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}

export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
