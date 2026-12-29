import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  stripSpeak,
  splitCues,
  reattachLeadingFunction,
  alignCueTimes,
  buildTimeline,
  toSRT,
} from '../src/timeline.mjs';

test('stripSpeak 去掉空白与中英文标点', () => {
  assert.equal(stripSpeak('智觉，是 智序视觉！'), '智觉是智序视觉');
});

test('splitCues 按句读切分且可读字符总量守恒', () => {
  const text = '你只需要写脚本。智觉把画面、配音和字幕自动生成，再逐帧出片！';
  const cues = splitCues(text);
  assert.ok(cues.length >= 2);
  assert.equal(cues.map((c) => stripSpeak(c.text)).join(''), stripSpeak(text));
});

test('splitCues 合并过短片段，不产生零碎字幕条', () => {
  const cues = splitCues('智觉先独立运行。轻量，是起步快；完整，是每一环都闭合。');
  assert.ok(cues.length <= 3);
  for (const c of cues) assert.ok(stripSpeak(c.text).length >= 6, `碎片: ${c.text}`);
  assert.equal(cues.map((c) => stripSpeak(c.text)).join(''), stripSpeak('智觉先独立运行。轻量，是起步快；完整，是每一环都闭合。'));
});

test('splitCues 对超长无标点句按长度硬切', () => {
  const text = '一二三四五六七八九十一二三四五六七八九十一二三四五六'; // 26 个可读字符
  const cues = splitCues(text, 10);
  assert.equal(cues.length, 3);
  assert.equal(cues.map((c) => stripSpeak(c.text)).join(''), text);
});

test('EF-02 reattachLeadingFunction 把硬切次条开头的附着虚词移回上一条', () => {
  const chunks = ['先看虚构示例项目AtlasBoard', '的二零二六上半年数据，'];
  const out = reattachLeadingFunction(chunks);
  assert.deepEqual(out, ['先看虚构示例项目AtlasBoard的', '二零二六上半年数据，']);
  assert.equal(out.join(''), chunks.join('')); // 字符总量守恒（字幕不变量）
});

test('EF-02 reattachLeadingFunction 非虚词开头不动，首条即使是虚词也不处理', () => {
  assert.deepEqual(
    reattachLeadingFunction(['一二三四五六七八九十', '二三四五六']),
    ['一二三四五六七八九十', '二三四五六'],
  );
  assert.deepEqual(reattachLeadingFunction(['的开端在首条不处理']), ['的开端在首条不处理']);
  assert.deepEqual(
    reattachLeadingFunction(['完成型号枚举', '和 Kimi 新模型']),
    ['完成型号枚举和', ' Kimi 新模型'],
  );
});

test('EF-02 splitCues 长英文专名后接「的」硬切，不产生虚词起条且守恒（h1 回归）', () => {
  const text = '先看虚构示例项目AtlasBoard的二零二六上半年数据，这是后半句补充内容用来凑长度。';
  const cues = splitCues(text);
  const BAD_LEAD = ['的', '和', '与', '及', '或', '了', '着', '过'];
  for (const c of cues) {
    const first = [...c.text.trim()][0];
    assert.ok(!BAD_LEAD.includes(first), `字幕条以附着虚词开头: ${c.text}`);
  }
  assert.equal(cues.map((c) => stripSpeak(c.text)).join(''), stripSpeak(text));
});

test('splitCues 句末强标点强制成条，避免一条字幕停留过久', () => {
  const cues = splitCues('第一句内容已经足够长了。第二句也同样足够长。');
  assert.equal(cues.length, 2);
  assert.match(cues[0].text, /。$/);
  assert.match(cues[1].text, /。$/);
});

test('alignCueTimes 把短句对齐到词边界并加场景偏移', () => {
  const words = [
    { text: '你好', start: 0.1, end: 0.9 },
    { text: '世界', start: 0.9, end: 1.7 },
  ];
  const cues = splitCues('你好，世界。');
  assert.equal(cues.length, 1); // 4 字短片段合并为一条字幕
  const aligned = alignCueTimes(cues, words, 10, 2);
  assert.equal(aligned.length, 1);
  assert.ok(Math.abs(aligned[0].start - 10.1) < 1e-6);
  assert.ok(Math.abs(aligned[0].end - 11.7) < 1e-6);
});

test('alignCueTimes 无词边界时按比例兜底且不重叠', () => {
  const cues = splitCues('第一句有点长用来测试兜底逻辑哦。第二句紧随其后也不能太短呀。第三句收尾。');
  assert.ok(cues.length >= 2, `应分成多条，实际 ${cues.length}`);
  const aligned = alignCueTimes(cues, [], 0, 4);
  assert.equal(aligned.length, cues.length);
  for (const c of aligned) {
    assert.ok(Number.isFinite(c.start) && Number.isFinite(c.end));
    assert.ok(c.end > c.start);
  }
  for (let i = 0; i < aligned.length - 1; i += 1) {
    assert.ok(aligned[i].end <= aligned[i + 1].start + 1e-6);
  }
  assert.ok(aligned.at(-1).end <= 4.1);
});

test('buildTimeline 累加真实时长与段间停顿', () => {
  const script = {
    slug: 't',
    scenes: [
      { id: 'a', kind: 'title', narration: '第一段旁白。' },
      { id: 'b', kind: 'outro', narration: '第二段旁白。' },
    ],
  };
  const audio = [
    { id: 'a', duration: 2.0, words: [] },
    { id: 'b', duration: 3.0, words: [] },
  ];
  const tl = buildTimeline(script, audio, { gap: 0.42, tail: 1.1 });
  assert.equal(tl.scenes[0].start, 0);
  assert.equal(tl.scenes[0].duration, 2.42);
  assert.ok(Math.abs(tl.scenes[1].start - 2.42) < 1e-9);
  assert.equal(tl.scenes[1].duration, 4.1);
  assert.ok(Math.abs(tl.total - 6.52) < 1e-9);
  assert.equal(tl.cues.length >= 2, true);
});

test('toSRT 输出合法序号与时间码', () => {
  const srt = toSRT([
    { text: '你好', start: 0, end: 1.25 },
    { text: '世界', start: 3661.5, end: 3663.0 },
  ]);
  assert.match(srt, /1\n00:00:00,000 --> 00:00:01,250\n你好/);
  assert.match(srt, /2\n01:01:01,500 --> 01:01:03,000\n世界/);
});

test('buildTimeline 优先读 format 嵌套分辨率（M1 契约），兼容旧顶层字段', () => {
  const audio = [{ duration: 1, words: [] }];
  const tl1 = buildTimeline({ format: { width: 1080, height: 1920, fps: 24 }, scenes: [{ id: 'a', kind: 'title', narration: 'x' }] }, audio);
  assert.equal(tl1.width, 1080);
  assert.equal(tl1.height, 1920);
  assert.equal(tl1.fps, 24);
  const tl2 = buildTimeline({ width: 720, height: 1280, fps: 30, scenes: [{ id: 'a', kind: 'title', narration: 'x' }] }, audio);
  assert.equal(tl2.width, 720);
  assert.equal(tl2.height, 1280);
  const tl3 = buildTimeline({ scenes: [{ id: 'a', kind: 'title', narration: 'x' }] }, audio);
  assert.deepEqual([tl3.width, tl3.height, tl3.fps], [1920, 1080, 30]);
});
