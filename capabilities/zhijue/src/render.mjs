// 智觉 zhixu-vision — 渲染适配层：当前后端 html2mp4（虚拟时钟逐帧 + ffmpeg）
// 接口刻意收窄；MCP stdio server 调用时所有子进程 stdout/stderr 必须 pipe/ignore，
// 绝不能 inherit 到 server 的 stdout（那是 JSON-RPC 通道）。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync } from 'node:fs';
import { promisify } from 'node:util';

const require = createRequire(import.meta.url);
export const ffmpegPath = require('ffmpeg-static');
const execFileP = promisify(execFile);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML2MP4_BIN = path.join(ROOT, 'node_modules', 'html2mp4', 'bin', 'html2mp4.js');

export function rendererAvailable() {
  return existsSync(HTML2MP4_BIN) && existsSync(ffmpegPath);
}

function buildEnv() {
  return {
    ...process.env,
    PATH: `${path.dirname(ffmpegPath)}${path.delimiter}${process.env.PATH ?? ''}`,
  };
}

// 端到端渲染成片（CLI 前台用 inherit 看帧进度；编程调用可传 stdio:'ignore'/'pipe'）
export function renderHtmlToMp4({ html, out, stdio = 'inherit' }) {
  return new Promise((resolve, reject) => {
    if (!existsSync(HTML2MP4_BIN)) {
      reject(new Error(`找不到 html2mp4 入口：${HTML2MP4_BIN}（先在项目根 npm install）`));
      return;
    }
    const child = spawn(process.execPath, [HTML2MP4_BIN, 'render', html, '-o', out], {
      cwd: ROOT,
      env: buildEnv(),
      stdio,
    });
    let stderr = '';
    if (Array.isArray(child.stdio) && child.stderr) {
      child.stderr.on('data', (d) => { stderr += d.toString(); });
    }
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ out });
      else reject(new Error(`html2mp4 渲染失败，退出码 ${code}${stderr ? `：${stderr.slice(-800)}` : ''}`));
    });
  });
}

// 对成片跑 html2mp4 check（格式/首帧/冻结 QC + 抽帧接触印样）
export function runQcCheck({ video, sheet, maxFreeze, stdio = 'inherit' }) {
  return new Promise((resolve, reject) => {
    const args = [HTML2MP4_BIN, 'check', video];
    if (sheet) args.push('--sheet', sheet);
    if (maxFreeze != null) args.push('--max-freeze', String(maxFreeze));
    const child = spawn(process.execPath, args, { cwd: ROOT, env: buildEnv(), stdio });
    let stderr = '';
    if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`QC check 未通过（${code}）${stderr ? `：${stderr.slice(-800)}` : ''}`))));
  });
}

// 抽单帧/多帧 PNG 到 outDir（html2mp4 snap）。固定 pipe，避免污染 MCP stdout。
// at: 秒数数组。返回 outDir。
export function snapFrames({ html, at, outDir }) {
  return new Promise((resolve, reject) => {
    if (!Array.isArray(at) || at.length === 0) {
      reject(new Error('snapFrames 需要非空 at 秒数数组'));
      return;
    }
    mkdirSync(outDir, { recursive: true });
    const args = [HTML2MP4_BIN, 'snap', html, '--at', at.map((n) => Number(n).toFixed(2)).join(','), '-o', outDir];
    const child = spawn(process.execPath, args, { cwd: ROOT, env: buildEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ outDir, stdout, stderr });
      else reject(new Error(`html2mp4 snap 失败（${code}）：${stderr.slice(-800) || stdout.slice(-800)}`));
    });
  });
}

// PNG 帧 → 缩放 JPEG base64（控制 MCP image block 体积，长边 1280）
// 必须 encoding:'buffer'：ffmpeg 输出的是二进制 JPEG，按默认 utf8 解码会产生 U+FFFD 损坏数据。
export async function frameToJpegBase64(pngPath, { width = 1280, quality = 5 } = {}) {
  const { stdout } = await execFileP(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-i', pngPath,
    '-vf', `scale=${width}:-2`, '-q:v', String(quality), '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
  ], { maxBuffer: 8 * 1024 * 1024, encoding: 'buffer' });
  return Buffer.from(stdout).toString('base64');
}
