// 智觉 zhixu-vision — 数据驱动的讲解视频 HTML 模板
// 所有动画延迟使用全局绝对秒（由 timeline 计算），html2mp4 虚拟时钟逐帧 seek，渲染确定可复现。
// 场景类型：title / bullets / chart / metrics / outro；字幕由 timeline.cues 注入（同时另存 SRT）。

const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const f2 = (n) => Number(n).toFixed(2);

// Catmull-Rom 转三次贝塞尔：曲线精确穿过每个数据点
function smoothPath(points) {
  if (points.length < 2) return '';
  let d = `M${f2(points[0][0])},${f2(points[0][1])}`;
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[i - 1] ?? points[i];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[i + 2] ?? p2;
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += ` C${f2(c1x)},${f2(c1y)} ${f2(c2x)},${f2(c2y)} ${f2(p2[0])},${f2(p2[1])}`;
  }
  return d;
}

// EF-05 整齐 Y 轴刻度：把 max 映射到 1/2/2.5/5×10^k 的「好看步长」，生成从 0 起、
// 步长整齐的刻度（修旧实现 grid 用 Math.round(top*k/4) 在 top=50 时产生 0/13/25/38/50 怪刻度）。
// 同时检测跨量级数据（如 0.02 与 50 同图，小值柱不可见），返回 crossMagnitude 供 UI 提示。
export function chartScale(values, targetIntervals = 4) {
  const nums = (values ?? []).map(Number).filter(Number.isFinite)
  const maxV = Math.max(...nums, 1)
  const positives = nums.filter((v) => v > 0)
  const minPositive = positives.length ? Math.min(...positives) : Infinity
  const rawStep = maxV / targetIntervals
  const pow = 10 ** Math.floor(Math.log10(rawStep))
  const m = rawStep / pow
  // 1.5 以内保留更细的 1 倍步长（max=50/目标4 → raw=12.5 取 10，刻度 0/10/…/50 且柱顶到顶）；
  // 其后落到 2 / 2.5 / 5 / 10 这组整齐倍数
  const niceM = m <= 1 ? 1 : m <= 1.5 ? 1 : m <= 3 ? 2 : m <= 4 ? 2.5 : m <= 7 ? 5 : 10
  const step = niceM * pow
  const top = Math.ceil(maxV / step - 1e-9) * step
  const count = Math.round(top / step)
  const ticks = Array.from({ length: count + 1 }, (_, i) => Number((i * step).toFixed(8)))
  const crossMagnitude = Number.isFinite(minPositive) && maxV / minPositive >= 20
  return { top: Number(top.toFixed(8)), step: Number(step.toFixed(8)), ticks, crossMagnitude }
}

const formatTick = (v) => String(Number(v.toFixed(6)))

function iconSvg(name) {
  const common = 'width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"';
  const paths = {
    code: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
    mic: '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/><line x1="12" y1="19" x2="12" y2="22"/>',
    captions: '<rect x="2.5" y="5" width="19" height="14" rx="3"/><path d="M7 12h4M7 15.5h7M14.5 12H17"/>',
    shield: '<path d="M12 3l8 3v6c0 5-3.4 8.1-8 9-4.6-.9-8-4-8-9V6z"/><path d="M9 12l2 2 4-4"/>',
    chart: '<line x1="4" y1="20" x2="4" y2="10"/><line x1="10" y1="20" x2="10" y2="4"/><line x1="16" y1="20" x2="16" y2="13"/><line x1="21" y1="20" x2="3" y2="20"/>',
    bolt: '<polygon points="13 2 4 14 11 14 10 22 20 9 13 9"/>',
    eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>',
    film: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/>',
    wand: '<path d="M12 3l1.7 4.6L18.3 9.3 13.7 11 12 15.6 10.3 11 5.7 9.3l4.6-1.7z"/><path d="M19 15l.7 1.8L21.5 17.5 19.7 18.2 19 20l-.7-1.8L16.5 17.5l1.8-.7z"/>',
  };
  return `<svg ${common}>${paths[name] ?? paths.wand}</svg>`;
}

function eyeLogo(size = 34) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 200 200">
    <defs><linearGradient id="eyeG" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#67e8f9"/><stop offset="1" stop-color="#a78bfa"/>
    </linearGradient></defs>
    <path d="M22 100 C58 48, 142 48, 178 100 C142 152, 58 152, 22 100 Z" fill="rgba(103,232,249,.08)" stroke="url(#eyeG)" stroke-width="7" stroke-linejoin="round"/>
    <circle cx="100" cy="100" r="30" fill="url(#eyeG)"/>
    <circle cx="90" cy="90" r="8" fill="#06101f" opacity=".55"/>
  </svg>`;
}

const delay = (s, extra = 0) => `animation-delay:${f2(s + extra)}s;`;

function renderTitle(s) {
  const lines = String(s.title ?? '').split('\n');
  return `
    ${s.kicker ? `<div class="kicker rv" style="${delay(s.start, 0.2)}">${esc(s.kicker)}</div>` : ''}
    <h1 class="t-title ${lines.length > 1 ? 'two' : 'one'}">
      ${lines.map((line, i) => `<span class="mask"><span class="rise ${i > 0 ? 'grad' : ''}" style="${delay(s.start, 0.35 + i * 0.18)}animation-duration:1s;">${esc(line)}</span></span>`).join('')}
    </h1>
    ${s.subtitle ? `<div class="t-sub rv" style="${delay(s.start, 0.95)}">${esc(s.subtitle)}</div>` : ''}
  `;
}

function renderBullets(s) {
  const items = s.items ?? [];
  // 1 卡：单列横卡；2/4 卡：两列网格；3 卡：三列竖卡（避免 2×2 右下留空）
  const layout = items.length === 3 ? 'cols-3' : items.length >= 2 ? 'cols-2' : 'cols-1';
  const vertical = items.length === 3 ? ' v' : '';
  return `
    <h2 class="h-title rv" style="${delay(s.start, 0.15)}">${esc(s.title)}</h2>
    <div class="bullets ${layout}">
      ${items.map((it, i) => `
        <div class="b-item${vertical} accent-${(i % 4) + 1} card-in" style="${delay(s.start, 0.32 + i * 0.13)}">
          <div class="b-icon">${iconSvg(it.icon)}</div>
          <div class="b-body">
            <div class="b-head">${esc(it.head)}</div>
            ${it.desc ? `<div class="b-desc">${esc(it.desc)}</div>` : ''}
          </div>
          <div class="b-idx">0${i + 1}</div>
        </div>`).join('')}
    </div>`;
}

const CN_ORDINALS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十']

/**
 * EF-03 计算每个 step 圆点脉冲光环在全片虚拟时钟上的触发秒数。
 * 优先用字幕 cue 开头的序号锚点（「一，」「第二步：」「3.」）对齐口播；
 * 序号后必须紧跟「步」+标点或直接标点，避免「一次/一起」这类词误命中。
 * 找不到锚点的 step 回退到按场景时长均匀分布（含 s.start 全片偏移）。
 * @returns {number[]} 长度 = steps.length
 */
export function stepFocusTimes(s) {
  const n = Array.isArray(s.steps) ? s.steps.length : 0
  const base = Number.isInteger(s.startIndex) && s.startIndex >= 1 ? s.startIndex : 1
  const focusGap = Math.min(7, Math.max(0.6, (Number(s.speechDuration) || n * 3) - 1.8) / Math.max(1, n))
  const cues = Array.isArray(s.cues) ? s.cues : []
  return Array.from({ length: n }, (_, i) => {
    const ordinal = base + i // EF-06：拆场景续编号时，锚点序号也要从 startIndex 起
    const patterns = []
    const cn = CN_ORDINALS[ordinal - 1]
    if (cn) patterns.push(new RegExp(`^第?${cn}(?:步)?[\\s，,、.．:：]`))
    patterns.push(new RegExp(`^第?${ordinal}(?:步)?[\\s，,、.．:：]`))
    const hit = cues.find((c) => {
      const t = String(c?.text ?? '').trimStart()
      return patterns.some((re) => re.test(t))
    })
    if (hit && Number.isFinite(Number(hit.start))) return Number((Number(hit.start) + 0.12).toFixed(2))
    return Number(((Number(s.start) || 0) + 1.6 + i * focusGap).toFixed(2))
  })
}

function renderSteps(s) {
  const steps = s.steps ?? [];
  // EF-06：一个长流程拆成多个 steps 场景时，可用场景级 startIndex（≥1 整数）续编号
  const base = Number.isInteger(s.startIndex) && s.startIndex >= 1 ? s.startIndex : 1;
  // EF-03：脉冲光环时间优先对齐口播中的步骤序号（cue 锚点），否则均匀回退
  const focusTimes = stepFocusTimes(s);
  return `
    <h2 class="h-title rv" style="${delay(s.start, 0.15)}">${esc(s.title)}</h2>
    <div class="steps">
      <div class="steps-rail"><i class="steps-fill" style="${delay(s.start, 0.5)}animation-duration:${Math.max(1.2, steps.length * 0.55).toFixed(2)}s;"></i></div>
      ${steps.map((st, i) => `
        <div class="step">
          <div class="step-dot pop accent-${(i % 4) + 1}" style="${delay(s.start, 0.42 + i * 0.22)}--fd:${focusTimes[i].toFixed(2)}s">${String(base + i).padStart(2, '0')}</div>
          <div class="step-card card-in accent-${(i % 4) + 1}" style="${delay(s.start, 0.55 + i * 0.22)}">
            <div class="step-head">${esc(st.head)}</div>
            ${st.desc ? `<div class="step-desc">${esc(st.desc)}</div>` : ''}
          </div>
        </div>`).join('')}
    </div>`;
}

function renderMetrics(s) {
  const metrics = s.metrics ?? [];
  return `
    <h2 class="h-title rv" style="${delay(s.start, 0.15)}">${esc(s.title)}</h2>
    <div class="metrics n-${Math.min(metrics.length, 4)}">
      ${metrics.map((m, i) => `
        <div class="m-card card-in accent-${(i % 4) + 1}" style="${delay(s.start, 0.3 + i * 0.12)}">
          <div class="m-value">${esc(m.value)}</div>
          <div class="m-label">${esc(m.label)}</div>
        </div>`).join('')}
    </div>
    ${s.note ? `<div class="m-note fade" style="${delay(s.start, 1.0)}">${esc(s.note)}</div>` : ''}`;
}

function renderChart(s) {
  const c = s.chart ?? {};
  const labels = c.labels ?? [];
  const values = (c.values ?? []).map(Number);
  const n = values.length;
  const W = 1280; const H = 440;
  const padL = 66; const padR = 34; const padT = 36; const padB = 54;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const scale = chartScale(values);
  const top = scale.top;
  const slot = plotW / n;
  const cx = (i) => padL + slot * (i + 0.5);
  const y = (v) => padT + plotH - (v / top) * plotH;
  const barW = Math.min(76, slot * 0.42);
  const pts = values.map((v, i) => [cx(i), y(v)]);
  const lineD = smoothPath(pts);
  const areaD = `${lineD} L${f2(cx(n - 1))},${padT + plotH} L${f2(cx(0))},${padT + plotH} Z`;
  const grid = scale.ticks.map((tick) => {
    const gy = padT + plotH - (tick / top) * plotH;
    return `<line class="grid-line" x1="${padL}" y1="${f2(gy)}" x2="${W - padR}" y2="${f2(gy)}"/>
            <text class="y-label" x="${padL - 14}" y="${f2(gy + 6)}" text-anchor="end">${formatTick(tick)}</text>`;
  }).join('');
  return `
    <h2 class="h-title rv" style="${delay(s.start, 0.15)}">${esc(s.title)}</h2>
    <div class="chart-card card-in" style="${delay(s.start, 0.28)}">
      ${scale.crossMagnitude ? '<div class="chart-scale-warn">数值跨量级 · 小值柱可能不可见，建议拆图或改用指标卡</div>' : ''}
      ${c.caption ? `<div class="chart-caption">${esc(c.caption)}</div>` : ''}
      <svg class="chart-svg" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="barG" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stop-color="#38e0f8" stop-opacity=".9"/>
            <stop offset="1" stop-color="#2b6cff" stop-opacity=".22"/>
          </linearGradient>
          <linearGradient id="areaG" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stop-color="#22d3ee" stop-opacity=".28"/>
            <stop offset="1" stop-color="#22d3ee" stop-opacity="0"/>
          </linearGradient>
        </defs>
        ${grid}
        ${values.map((v, i) => `<rect class="bar" x="${f2(cx(i) - barW / 2)}" y="${f2(y(v))}" width="${barW}" height="${f2(padT + plotH - y(v))}" rx="9" style="${delay(s.start, 0.42 + i * 0.08)}"/>`).join('')}
        <path class="area" fill="url(#areaG)" d="${areaD}" style="${delay(s.start, 1.02)}animation-duration:1.4s;"/>
        <path class="line" pathLength="1" d="${lineD}" style="${delay(s.start, 0.82)}animation-duration:1.5s;"/>
        ${pts.map((p, i) => `<circle class="pt pop" cx="${f2(p[0])}" cy="${f2(p[1])}" r="8" style="${delay(s.start, 1.32 + i * 0.07)}"/>`).join('')}
        ${values.map((v, i) => `<text class="val fade" x="${f2(cx(i))}" y="${f2(y(v) - 18)}" text-anchor="middle" style="${delay(s.start, 1.42 + i * 0.07)}">${v}${c.unit ? esc(c.unit) : ''}</text>`).join('')}
        ${labels.map((l, i) => `<text class="x-label fade" x="${f2(cx(i))}" y="${H - 18}" text-anchor="middle" style="${delay(s.start, 0.3 + i * 0.05)}">${esc(l)}</text>`).join('')}
      </svg>
    </div>`;
}

function renderOutro(s) {
  return `
    <div class="out-mark pop" style="${delay(s.start, 0.22)}">
      <svg width="200" height="200" viewBox="0 0 200 200">
        <defs><linearGradient id="ringG" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#67e8f9"/><stop offset="1" stop-color="#a78bfa"/>
        </linearGradient></defs>
        <circle class="out-ring" cx="100" cy="100" r="88" transform="rotate(-90 100 100)" pathLength="1"
          style="${delay(s.start, 0.1)}animation-duration:1.1s;"/>
        <path d="M62 100 C80 74, 120 74, 138 100 C120 126, 80 126, 62 100 Z" fill="rgba(103,232,249,.10)" stroke="#a5f3fc" stroke-width="4" stroke-linejoin="round" class="fade" style="${delay(s.start, 0.75)}"/>
        <circle cx="100" cy="100" r="17" fill="url(#ringG)" class="pop" style="${delay(s.start, 0.9)}"/>
      </svg>
    </div>
    <div class="out-title mask"><span class="rise grad" style="${delay(s.start, 0.55)}animation-duration:.9s;">${esc(s.title)}</span></div>
    ${s.subtitle ? `<div class="out-sub rv" style="${delay(s.start, 0.95)}">${esc(s.subtitle)}</div>` : ''}`;
}

function renderScene(s) {
  const inner = {
    title: renderTitle, bullets: renderBullets, chart: renderChart,
    metrics: renderMetrics, steps: renderSteps, outro: renderOutro,
  }[s.kind]?.(s) ?? '';
  const hold = s.hold || s.kind === 'outro';
  const fadeIn = Math.min(12, (0.55 / s.duration) * 100);
  const fadeOutStart = Math.max(0, 100 - (0.5 / s.duration) * 100);
  const keyframes = hold
    ? `@keyframes life-${s.id}{0%{opacity:0}${f2(fadeIn)}%{opacity:1}100%{opacity:1}}`
    : `@keyframes life-${s.id}{0%{opacity:0}${f2(fadeIn)}%{opacity:1}${f2(fadeOutStart)}%{opacity:1}100%{opacity:0}}`;
  return `<style>${keyframes}</style>
  <section class="scene scene-${s.kind}" id="${esc(s.id)}"
    style="animation:life-${esc(s.id)} ${f2(s.duration)}s linear ${f2(s.start)}s both;">${inner}</section>`;
}

const CSS = `
  *{margin:0;padding:0;box-sizing:border-box}
  html,body{width:100%;height:100%;overflow:hidden;background:#05070d}
  body{font-family:"Microsoft YaHei UI","Microsoft YaHei","PingFang SC","Segoe UI",sans-serif;color:#e8eefc;-webkit-font-smoothing:antialiased}
  .stage{position:relative;width:100vw;height:100vh;overflow:hidden}
  .bg{position:absolute;inset:0;background:
    radial-gradient(1200px 800px at 78% -10%,rgba(56,120,255,.20),transparent 60%),
    radial-gradient(1000px 760px at 12% 108%,rgba(20,200,190,.16),transparent 60%),
    linear-gradient(160deg,#070b16 0%,#0a1020 46%,#070a14 100%)}
  .blob{position:absolute;border-radius:50%;filter:blur(90px);opacity:.5}
  .blob.b1{width:560px;height:560px;left:-140px;top:-120px;background:radial-gradient(circle,rgba(34,211,238,.34),transparent 65%);will-change:transform;animation:drift1 var(--total) ease-in-out both}
  .blob.b2{width:640px;height:640px;right:-180px;bottom:-200px;background:radial-gradient(circle,rgba(139,92,246,.32),transparent 65%);will-change:transform;animation:drift2 var(--total) ease-in-out both}
  @keyframes drift1{0%,100%{transform:translate(0,0) scale(1)}50%{transform:translate(120px,80px) scale(1.12)}}
  @keyframes drift2{0%,100%{transform:translate(0,0) scale(1.05)}50%{transform:translate(-110px,-70px) scale(.96)}}
  .aurora{position:absolute;left:50%;top:46%;width:1100px;height:1100px;margin:-550px 0 0 -550px;border-radius:50%;z-index:0;will-change:transform;
    background:conic-gradient(from 0deg,rgba(34,211,238,.20),rgba(99,102,241,.13) 35%,rgba(167,139,250,.24) 70%,rgba(34,211,238,.20));
    filter:blur(64px);opacity:.9;animation:auroraSpin var(--total) linear both}
  @keyframes auroraSpin{from{transform:rotate(0deg)}to{transform:rotate(1080deg)}}
  .grid{position:absolute;inset:0;background-image:linear-gradient(rgba(148,178,255,.055) 1px,transparent 1px),linear-gradient(90deg,rgba(148,178,255,.055) 1px,transparent 1px);background-size:80px 80px;animation:gridPan var(--total) linear both;-webkit-mask-image:radial-gradient(1300px 900px at 50% 44%,#000 28%,transparent 78%);mask-image:radial-gradient(1300px 900px at 50% 44%,#000 28%,transparent 78%)}
  @keyframes gridPan{from{background-position:0 0}to{background-position:240px 240px}}
  .noise{position:absolute;inset:0;opacity:.05;mix-blend-mode:overlay;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='240' height='240'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='2'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E")}
  .frame{position:absolute;inset:38px;border:1px solid rgba(150,180,255,.10);border-radius:26px;pointer-events:none;z-index:15}
  .frame::before,.frame::after{content:"";position:absolute;width:26px;height:26px;border:2px solid rgba(103,232,249,.55)}
  .frame::before{left:-2px;top:-2px;border-right:0;border-bottom:0;border-top-left-radius:26px}
  .frame::after{right:-2px;bottom:-2px;border-left:0;border-top:0;border-bottom-right-radius:26px}
  .topbar{position:absolute;top:50px;left:74px;right:74px;z-index:20;display:flex;justify-content:space-between;align-items:center}
  .tb-left{display:flex;align-items:center;gap:14px;font-size:20px;font-weight:700;letter-spacing:3px;color:rgba(206,225,255,.9)}
  .tb-right{display:flex;align-items:center;gap:10px;font-family:"Bahnschrift","Segoe UI",sans-serif;font-size:16px;letter-spacing:2.2px;color:rgba(125,211,252,.88)}
  .rec{width:9px;height:9px;border-radius:50%;background:#fb7185;box-shadow:0 0 12px rgba(251,113,133,.9)}
  .topline{position:absolute;top:98px;left:74px;right:74px;height:1px;z-index:20;background:linear-gradient(90deg,rgba(103,232,249,.4),rgba(150,180,255,.10) 42%,transparent)}
  .progress{position:absolute;top:0;left:0;right:0;height:4px;z-index:30;background:rgba(255,255,255,.05)}
  .progress i{display:block;height:100%;transform-origin:left;transform:scaleX(0);background:linear-gradient(90deg,#22d3ee,#818cf8,#c084fc);box-shadow:0 0 14px rgba(56,189,248,.7);animation:progress var(--total) linear both}
  @keyframes progress{to{transform:scaleX(1)}}
  .scene{position:absolute;inset:0;z-index:10;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:108px 80px 168px;opacity:0}
  .kicker{font-size:24px;letter-spacing:9px;text-indent:9px;font-weight:500;color:#7dd3fc;text-transform:uppercase;opacity:0;animation:rv .8s cubic-bezier(.22,.8,.3,1) both}
  .t-title{margin-top:30px;text-align:center}
  .t-title.one{font-size:124px;font-weight:800;letter-spacing:8px;line-height:1.16}
  .t-title.two{font-size:104px;font-weight:800;letter-spacing:5px;line-height:1.2}
  .mask{display:block;overflow:hidden;padding:0 26px}
  .rise{display:block;transform:translateY(115%);animation:rise 1s cubic-bezier(.19,1,.22,1) both;background:linear-gradient(100deg,#f4f8ff 8%,#bfe3ff 45%,#7dd3fc 75%,#a78bfa 100%);-webkit-background-clip:text;background-clip:text;color:transparent}
  .rise.grad{background:linear-gradient(100deg,#67e8f9 0%,#60a5fa 55%,#a78bfa 100%);-webkit-background-clip:text;background-clip:text}
  @keyframes rise{to{transform:translateY(0)}}
  .t-sub{margin-top:38px;font-size:33px;letter-spacing:3px;color:rgba(214,228,255,.8);opacity:0;animation:rv .9s ease both}
  .h-title{font-size:50px;font-weight:700;letter-spacing:5px;margin-bottom:40px;opacity:0;animation:rv .8s ease both}
  @keyframes rv{from{opacity:0;transform:translateY(26px)}to{opacity:1;transform:translateY(0)}}
  .bullets{width:1500px;display:grid;grid-template-columns:repeat(2,1fr);gap:28px}
  .bullets.cols-1{width:1240px;grid-template-columns:1fr}
  .bullets.cols-3{grid-template-columns:repeat(3,1fr);gap:26px}
  .b-item.v{flex-direction:column;align-items:flex-start;justify-content:center;gap:22px;min-height:330px;height:auto;padding:40px 34px}
  .b-item.v .b-icon{width:80px;height:80px;border-radius:20px}
  .b-item.v .b-icon svg{width:42px;height:42px}
  .b-item.v .b-head{font-size:32px;margin-bottom:12px}
  .b-item.v .b-desc{font-size:21px;line-height:1.6}
  .b-item.v .b-idx{right:24px;top:10px;font-size:52px}
  .b-item{position:relative;display:flex;align-items:center;gap:30px;width:100%;height:188px;padding:34px 42px;border-radius:24px;
    background:linear-gradient(165deg,rgba(28,40,74,.85),rgba(12,19,38,.92));border:1px solid rgba(150,185,255,.18);
    box-shadow:0 30px 70px -30px rgba(0,0,0,.75),inset 0 1px 0 rgba(255,255,255,.08));overflow:hidden;opacity:0;animation:cardIn .85s cubic-bezier(.18,1.2,.3,1) both}
  @keyframes cardIn{from{opacity:0;transform:translateY(54px) scale(.96)}to{opacity:1;transform:translateY(0) scale(1)}}
  .b-icon{flex:0 0 auto;width:88px;height:88px;border-radius:22px;display:flex;align-items:center;justify-content:center;border:1px solid rgba(120,200,255,.25)}
  .accent-1 .b-icon{color:#67e8f9;background:linear-gradient(150deg,rgba(34,211,238,.2),rgba(34,211,238,.04));box-shadow:0 0 34px -6px rgba(34,211,238,.45)}
  .accent-2 .b-icon{color:#93c5fd;background:linear-gradient(150deg,rgba(96,165,250,.22),rgba(96,165,250,.04));box-shadow:0 0 34px -6px rgba(96,165,250,.5)}
  .accent-3 .b-icon{color:#c4b5fd;background:linear-gradient(150deg,rgba(167,139,250,.24),rgba(167,139,250,.04));box-shadow:0 0 34px -6px rgba(167,139,250,.5)}
  .accent-4 .b-icon{color:#6ee7b7;background:linear-gradient(150deg,rgba(52,211,153,.22),rgba(52,211,153,.04));box-shadow:0 0 34px -6px rgba(52,211,153,.5)}
  .b-head{font-size:34px;font-weight:700;letter-spacing:2px;margin-bottom:10px}
  .b-desc{font-size:22px;line-height:1.55;color:rgba(210,225,255,.7);letter-spacing:.5px}
  .b-idx{position:absolute;right:30px;top:16px;font-family:"Bahnschrift",sans-serif;font-size:58px;font-weight:800;color:rgba(150,180,255,.1)}
  .b-item::after{content:"";position:absolute;left:0;bottom:0;height:4px;width:100%;transform-origin:left;transform:scaleX(0);animation:glowLine 1s cubic-bezier(.22,.8,.3,1) both}
  .accent-1::after{background:linear-gradient(90deg,#22d3ee,transparent)}
  .accent-2::after{background:linear-gradient(90deg,#60a5fa,transparent)}
  .accent-3::after{background:linear-gradient(90deg,#a78bfa,transparent)}
  .accent-4::after{background:linear-gradient(90deg,#34d399,transparent)}
  .b-item.card-in::after{animation-delay:inherit}
  @keyframes glowLine{to{transform:scaleX(1)}}
  /* steps 横向流程时间线（2–5 步） */
  .steps{position:relative;width:1560px;display:flex;justify-content:space-between;align-items:flex-start;gap:0;margin-top:8px}
  /* 轨道端点对齐首/尾圆点中心：每步宽 20%(312px)，圆点中心距 .steps 边缘 156px */
  .steps-rail{position:absolute;left:156px;right:156px;top:47px;height:4px;border-radius:4px;background:rgba(150,185,255,.16);overflow:hidden}
  .steps-fill{display:block;height:100%;width:100%;transform-origin:left;transform:scaleX(0);border-radius:4px;
    background:linear-gradient(90deg,#22d3ee,#818cf8,#c084fc);box-shadow:0 0 14px rgba(99,102,241,.65);animation:stepDraw 1.6s cubic-bezier(.5,0,.2,1) both}
  @keyframes stepDraw{to{transform:scaleX(1)}}
  .step{position:relative;z-index:2;display:flex;flex-direction:column;align-items:center;width:20%;padding:0 18px}
  .step-dot{position:relative;width:94px;height:94px;border-radius:50%;display:flex;align-items:center;justify-content:center;
    font-family:"Bahnschrift","Segoe UI",sans-serif;font-size:38px;font-weight:800;letter-spacing:1px;margin-bottom:30px;
    background:radial-gradient(circle at 32% 28%,rgba(30,44,84,.96),rgba(10,16,32,.98));border:2px solid rgba(140,200,255,.4);
    box-shadow:0 0 0 8px rgba(8,13,28,.92),0 16px 40px -12px rgba(0,0,0,.8);opacity:0;
    animation:pop .55s cubic-bezier(.2,1.6,.4,1) both}
  /* EF-03 分步聚焦光环：不占用 dot 自身的 pop transform，伪元素独立脉冲一次 */
  .step-dot::after{content:"";position:absolute;inset:-3px;border-radius:50%;border:2px solid currentColor;
    opacity:0;transform:scale(.85);pointer-events:none;
    animation:stepPulse 1.15s cubic-bezier(.2,.7,.3,1) var(--fd,2.2s) both}
  @keyframes stepPulse{0%{opacity:0;transform:scale(.85)}22%{opacity:.9}100%{opacity:0;transform:scale(1.9)}}
  .step-dot.accent-1{color:#67e8f9;border-color:rgba(103,232,249,.6);box-shadow:0 0 0 8px rgba(8,13,28,.92),0 0 34px -6px rgba(34,211,238,.55)}
  .step-dot.accent-2{color:#93c5fd;border-color:rgba(147,197,253,.6);box-shadow:0 0 0 8px rgba(8,13,28,.92),0 0 34px -6px rgba(96,165,250,.55)}
  .step-dot.accent-3{color:#c4b5fd;border-color:rgba(196,181,253,.6);box-shadow:0 0 0 8px rgba(8,13,28,.92),0 0 34px -6px rgba(167,139,250,.55)}
  .step-dot.accent-4{color:#6ee7b7;border-color:rgba(110,231,183,.6);box-shadow:0 0 0 8px rgba(8,13,28,.92),0 0 34px -6px rgba(52,211,153,.55)}
  .step-card{width:100%;min-height:196px;border-radius:22px;padding:28px 26px;text-align:center;
    display:flex;flex-direction:column;justify-content:center;
    background:linear-gradient(165deg,rgba(28,40,74,.85),rgba(12,19,38,.92));border:1px solid rgba(150,185,255,.18);
    box-shadow:0 30px 70px -32px rgba(0,0,0,.8),inset 0 1px 0 rgba(255,255,255,.08);opacity:0;animation:cardIn .8s cubic-bezier(.18,1.2,.3,1) both}
  .step-head{font-size:29px;font-weight:700;letter-spacing:2px;margin-bottom:14px;line-height:1.3}
  .step-desc{font-size:20px;line-height:1.6;color:rgba(210,225,255,.68);letter-spacing:.4px}
  .metrics{display:grid;gap:30px;width:1500px}
  .metrics.n-3{grid-template-columns:repeat(3,1fr)}
  .metrics.n-4{grid-template-columns:repeat(4,1fr)}
  .m-card{height:300px;border-radius:24px;padding:40px 30px;display:flex;flex-direction:column;justify-content:center;gap:18px;
    background:linear-gradient(165deg,rgba(28,40,74,.85),rgba(12,19,38,.92));border:1px solid rgba(150,185,255,.18);
    box-shadow:0 30px 70px -30px rgba(0,0,0,.75),inset 0 1px 0 rgba(255,255,255,.08);opacity:0;animation:cardIn .85s cubic-bezier(.18,1.2,.3,1) both}
  .m-value{font-family:"Bahnschrift","Segoe UI",sans-serif;font-size:64px;font-weight:800;line-height:1.05;
    background:linear-gradient(100deg,#a5f3fc,#60a5fa 55%,#c4b5fd);-webkit-background-clip:text;background-clip:text;color:transparent}
  .m-label{font-size:22px;line-height:1.5;color:rgba(205,222,255,.72);letter-spacing:1px}
  .m-note{margin-top:30px;font-size:22px;font-weight:500;letter-spacing:1.5px;line-height:1.5;
    color:rgba(208,226,255,.95);text-shadow:0 1px 10px rgba(4,8,20,.9)}
  .chart-scale-warn{margin:0 0 8px;padding:8px 16px;border-radius:12px;font-size:19px;letter-spacing:1px;
    color:#fcd34d;background:rgba(120,82,10,.22);border:1px solid rgba(252,211,77,.4)}
  .chart-card{position:relative;width:1400px;height:580px;border-radius:24px;padding:26px 36px 14px;
    background:linear-gradient(180deg,rgba(20,30,58,.72),rgba(10,16,32,.66));border:1px solid rgba(140,175,255,.16);
    box-shadow:0 40px 90px -30px rgba(0,0,0,.7),inset 0 1px 0 rgba(255,255,255,.06);opacity:0;animation:cardIn .9s cubic-bezier(.22,.8,.3,1) both}
  .chart-caption{font-size:23px;font-weight:600;letter-spacing:2px;color:#cfe0ff;margin:2px 0 4px}
  .chart-svg{width:1328px;height:470px;overflow:visible}
  .grid-line{stroke:rgba(150,180,255,.12);stroke-width:1;stroke-dasharray:4 7}
  .y-label{fill:rgba(160,185,235,.55);font-size:17px;font-family:"Bahnschrift","Segoe UI",sans-serif}
  .x-label{fill:rgba(190,208,245,.8);font-size:21px;font-weight:500}
  .bar{fill:url(#barG);opacity:0;transform-box:fill-box;transform-origin:center bottom;transform:scaleY(0);animation:barUp .85s cubic-bezier(.2,1.25,.32,1) forwards}
  @keyframes barUp{to{opacity:1;transform:scaleY(1)}}
  .area{opacity:0;animation:areaIn 1.5s ease forwards}
  @keyframes areaIn{to{opacity:1}}
  .line{fill:none;stroke:#67e8f9;stroke-width:4.5;stroke-linecap:round;stroke-linejoin:round;filter:drop-shadow(0 0 10px rgba(103,232,249,.65));stroke-dasharray:1;stroke-dashoffset:1;animation:draw 1.5s cubic-bezier(.5,0,.2,1) forwards}
  @keyframes draw{to{stroke-dashoffset:0}}
  .pt{fill:#0a1224;stroke:#a5f3fc;stroke-width:3.5;opacity:0;transform-box:fill-box;transform-origin:center;animation:pop .5s cubic-bezier(.2,1.6,.4,1) forwards}
  @keyframes pop{from{opacity:0;transform:scale(0)}to{opacity:1;transform:scale(1)}}
  .val{fill:#d9f6ff;font-size:21px;font-weight:700;font-family:"Bahnschrift","Segoe UI",sans-serif}
  .fade{opacity:0;animation:fade .5s ease forwards}
  @keyframes fade{to{opacity:1}}
  .out-mark{margin-bottom:34px;opacity:0;animation:pop .8s cubic-bezier(.2,1.5,.4,1) both}
  .out-ring{fill:none;stroke:url(#ringG);stroke-width:5;stroke-linecap:round;stroke-dasharray:1;stroke-dashoffset:1;animation:draw 1.15s cubic-bezier(.6,0,.2,1) forwards;filter:drop-shadow(0 0 14px rgba(56,189,248,.6))}
  .out-title{font-size:84px;font-weight:800;letter-spacing:13px;text-indent:13px}
  .out-title .rise{padding:0 18px}
  .out-sub{margin-top:24px;font-size:25px;letter-spacing:5px;color:rgba(190,208,245,.7);opacity:0;animation:rv .8s ease both}
  .cue{position:absolute;left:50%;bottom:56px;transform:translateX(-50%);z-index:25;
    width:max-content;max-width:min(1280px,92vw);text-align:center;
    font-size:42px;font-weight:600;line-height:1.5;letter-spacing:1px;color:#f2f7ff;padding:15px 36px;border-radius:18px;
    background:rgba(4,9,20,.62);border:1px solid rgba(150,190,255,.20);box-shadow:0 14px 40px -12px rgba(0,0,0,.7);
    opacity:0;animation-name:cueLife;animation-timing-function:linear;animation-fill-mode:both}
  @keyframes cueLife{0%{opacity:0;transform:translate(-50%,12px)}9%{opacity:1;transform:translate(-50%,0)}90%{opacity:1;transform:translate(-50%,0)}100%{opacity:0;transform:translate(-50%,-6px)}}
`;

export function renderHtml(script, tl) {
  const scenes = tl.scenes.map(renderScene).join('\n');
  const cues = tl.cues.map((c) =>
    `<div class="cue" style="animation-duration:${f2(c.end - c.start)}s;animation-delay:${f2(c.start)}s">${esc(c.text)}</div>`).join('\n');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="html2mp4" content="size=${tl.width}x${tl.height}; duration=${f2(tl.total)}; fps=${tl.fps}">
<title>${esc(script.title ?? tl.title ?? '智觉')}</title>
<style>:root{--total:${f2(tl.total)}s}${CSS}</style>
</head>
<body>
<div class="stage">
  <div class="bg"></div>
  <div class="aurora"></div>
  <div class="blob b1"></div><div class="blob b2"></div>
  <div class="grid"></div><div class="noise"></div>
  <div class="progress"><i></i></div>
  <div class="topbar">
    <div class="tb-left">${eyeLogo(34)}<span>智觉 · 智序视觉</span></div>
    <div class="tb-right"><span class="rec"></span>ZHIXU VISION&nbsp;&nbsp;${tl.width}×${tl.height} · ${tl.fps}FPS</div>
  </div>
  <div class="topline"></div>
  <div class="frame"></div>
  ${scenes}
  ${cues}
</div>
</body>
</html>`;
}
