// 智觉 CLI 参数纯函数解析（可单测；bin/zhijue.mjs 只做 IO 与退出码）。

function parseFreezeValue(raw) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`--max-freeze 必须是正数秒，得到 ${JSON.stringify(raw)}`)
  }
  return n
}

/**
 * 解析 `zhijue check <video.mp4> [sheet.png] [--max-freeze <秒>|--max-freeze=<秒>]`。
 * `--max-freeze` 的值会被消费，不会落入位置参数（旧实现里 `4` 会被当成第三个位置参数丢弃）。
 * @returns {{video:string, sheet?:string, maxFreeze?:number}}
 */
export function parseCheckArgs(args) {
  const list = Array.isArray(args) ? args.map(String) : []
  const positional = []
  let maxFreeze

  for (let i = 0; i < list.length; i += 1) {
    const a = list[i]
    if (a === '--max-freeze') {
      const v = list[i + 1]
      if (v === undefined || v.startsWith('--')) {
        throw new Error('--max-freeze 需要一个数值（秒），例如 --max-freeze 4')
      }
      maxFreeze = parseFreezeValue(v)
      i += 1
    } else if (a.startsWith('--max-freeze=')) {
      maxFreeze = parseFreezeValue(a.slice('--max-freeze='.length))
    } else if (a.startsWith('--')) {
      // check 子命令当前无其他带值选项；忽略未知布尔开关，保持前向兼容
      continue
    } else {
      positional.push(a)
    }
  }

  const [video, sheet] = positional
  if (!video) throw new Error('check 需要 <video.mp4> 参数')
  return { video, sheet, maxFreeze }
}
