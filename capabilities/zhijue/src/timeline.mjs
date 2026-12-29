// 智觉 zhixu-vision — 脚本/配音时间轴与字幕对齐（纯函数，单测覆盖）
import { srtTime } from './util.mjs';

// 字幕/对齐时不发音的字符：空白与中英文标点
const NON_SPOKEN = /[\s，。！？；：、,.!?;:"“”‘’'（）()《》<>【】\[\]{}—…·\-~～]/g;

export function stripSpeak(text) {
  return String(text ?? '').replace(NON_SPOKEN, '');
}

// 按句读标点切成原子片段，再贪心合并成 8~maxChars 字的字幕条（避免“轻量，”这种碎条）；
// 单个片段仍超长时按可读字符硬切。不变量：所有 cue 的可读字符拼接 === stripSpeak(narration)。
export function splitCues(narration, maxChars = 18, minChars = 8) {
  const parts = String(narration)
    .split(/(?<=[，。！？；：、,.!?;])/u)
    .map((s) => s.trim())
    .filter((s) => stripSpeak(s).length > 0);

  const groups = [];
  const strongEnd = /[。！？…]$/; // 句末强停顿：立即成条，让字幕跟随语音短句节奏（避免一条字幕钉住 4s+）
  let buf = '';
  const flush = () => { if (buf) groups.push(buf); buf = ''; };
  for (const part of parts) {
    if (buf && strongEnd.test(buf.trim())) flush();
    if (!buf) {
      buf = part;
      continue;
    }
    const bl = stripSpeak(buf).length;
    const pl = stripSpeak(part).length;
    const mergedTooLong = bl + pl > maxChars + 8;
    if (bl < minChars && !mergedTooLong) {
      buf += part; // 当前条太短，继续吞并下一片
    } else if (bl + pl <= maxChars) {
      buf += part;
    } else {
      flush();
      buf = part;
    }
  }
  flush();

  const cues = [];
  for (const group of groups) {
    if (stripSpeak(group).length <= maxChars) {
      cues.push({ text: group });
      continue;
    }
    let seg = '';
    let count = 0;
    const chunks = [];
    const cut = () => {
      const t = seg.trim();
      if (stripSpeak(t).length) chunks.push(t);
      seg = '';
      count = 0;
    };
    for (const ch of group) {
      seg += ch;
      if (stripSpeak(ch).length > 0) count += 1;
      if (count >= maxChars) cut();
    }
    cut();
    // 收尾若为孤字/过短碎片，并入上一块（允许略超 max，避免最后只剩一两个字）
    if (chunks.length >= 2 && stripSpeak(chunks.at(-1)).length < 6) {
      const tail = chunks.pop();
      chunks[chunks.length - 1] += tail;
    }
    for (const t of reattachLeadingFunction(chunks)) cues.push({ text: t });
  }
  return cues;
}

// 硬切后可能把附着在前面词上的结构助词/承接连词切到次条开头（评测实测：
// 「AtlasBoard 的 2026…」按 18 可读字符硬切后，次条以「的」起条；枚举句次条以「和」起条）。
// 仅在同一长句的硬切块之间，把次条首字若属于该集合移回上一条末尾；字符总拼接不变（字幕守恒）。
const LEADING_ATTACHED = new Set(['的', '和', '与', '及', '或', '了', '着', '过']);

export function reattachLeadingFunction(chunks) {
  const out = [...chunks];
  for (let i = 1; i < out.length; i += 1) {
    const chars = [...out[i]];
    const first = chars[0];
    if (first && LEADING_ATTACHED.has(first)) {
      out[i - 1] += first;
      out[i] = chars.slice(1).join('');
    }
  }
  return out;
}

// 把 WordBoundary 词序列展开成逐字符时间轴（词内字符均匀分配；中文按字、英文/数字按字符）
function charsFromWords(words) {
  const chars = [];
  for (const w of words ?? []) {
    const text = String(w.text ?? '');
    const n = [...text].length;
    if (!n) continue;
    const span = Math.max(0, w.end - w.start);
    [...text].forEach((ch, i) => {
      chars.push({ ch, t0: w.start + (span * i) / n, t1: w.start + (span * (i + 1)) / n });
    });
  }
  return chars;
}

// 将字幕短句顺序对齐到该段 TTS 的词边界；失败时按字符比例兜底。
// 返回带绝对时间（已加 sceneStart）的 cue：{text,start,end}
export function alignCueTimes(cues, words, sceneStart, audioDuration) {
  const chars = charsFromWords(words);
  const spokenTotal = stripSpeak(cues.map((c) => c.text).join('')).length;
  const aligned = [];
  let p = 0;

  for (const cue of cues) {
    const target = [...stripSpeak(cue.text)];
    let first = -1;
    let last = -1;

    if (chars.length) {
      let k = p;
      for (let i = 0; i < target.length; i += 1) {
        const want = target[i];
        if (k < chars.length && chars[k].ch === want) {
          if (first < 0) first = k;
          last = k;
          k += 1;
        } else {
          // 容错：在近邻窗口找同字符（规范化差异/词边界漏字）
          let found = -1;
          for (let j = k; j < Math.min(chars.length, k + 4); j += 1) {
            if (chars[j].ch === want) { found = j; break; }
          }
          if (found >= 0) {
            if (first < 0) first = found;
            last = found;
            k = found + 1;
          } else {
            break;
          }
        }
      }
      if (last >= 0) p = last + 1;
    }

    let start;
    let end;
    if (first >= 0 && last >= 0) {
      start = sceneStart + chars[first].t0;
      end = sceneStart + chars[last].t1;
    } else {
      // 兜底：按可读字符比例铺满整段音频
      const before = aligned.reduce((n, c) => n + stripSpeak(c.text).length, 0);
      const s0 = spokenTotal ? before / spokenTotal : 0;
      const s1 = spokenTotal ? (before + target.length) / spokenTotal : 1;
      start = sceneStart + s0 * audioDuration;
      end = sceneStart + Math.max(s0 * audioDuration + 0.9, s1 * audioDuration);
    }
    aligned.push({ text: cue.text, start, end });
  }

  // 极短 cue 至少停留 0.8s，但不得侵入下一条（相邻字幕允许首尾相接），也不得超出本段音频
  const MIN_CUE = 0.8;
  const hardEnd = sceneStart + audioDuration;
  for (let i = 0; i < aligned.length; i += 1) {
    const c = aligned[i];
    const nextStart = i + 1 < aligned.length ? aligned[i + 1].start : Infinity;
    if (c.end < c.start + MIN_CUE) c.end = Math.min(c.start + MIN_CUE, nextStart);
    if (c.end > nextStart) c.end = nextStart;
    c.end = Math.min(c.end, hardEnd);
  }
  return aligned;
}

// 由脚本与逐段 TTS 结果构建全局时间轴。
// audioList: 与 script.scenes 同序，每项 { id, duration(秒,真实mp3时长), words:[{text,start,end}] }
export function buildTimeline(script, audioList, opts = {}) {
  const gap = opts.gap ?? 0.42; // 段间停顿
  const tail = opts.tail ?? 1.1; // 片尾留白
  const width = script.format?.width ?? script.width ?? 1920;
  const height = script.format?.height ?? script.height ?? 1080;
  const fps = script.format?.fps ?? script.fps ?? 30;

  let cursor = 0;
  const scenes = [];
  const cues = [];

  script.scenes.forEach((sc, i) => {
    const audio = audioList[i] ?? { duration: 1, words: [] };
    const start = cursor;
    const duration = Math.max(0.5, Number(audio.duration) || 1);
    const cueList = alignCueTimes(splitCues(sc.narration), audio.words, start, duration);
    const pause = i === script.scenes.length - 1 ? tail : gap;
    const scene = {
      ...sc,
      start,
      speechDuration: duration,
      gap: pause,
      duration: duration + pause,
      cues: cueList,
    };
    scenes.push(scene);
    cues.push(...cueList.map((c) => ({ ...c, sceneId: sc.id })));
    cursor += scene.duration;
  });

  cues.sort((a, b) => a.start - b.start);
  return {
    slug: script.slug ?? 'zhijue-video',
    title: script.title ?? '智觉',
    width,
    height,
    fps,
    voice: script.voice ?? null,
    rate: script.rate ?? null,
    total: Number(cursor.toFixed(3)),
    gap,
    tail,
    scenes,
    cues,
  };
}

export function toSRT(cueList) {
  return cueList
    .map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n`)
    .join('\n');
}
