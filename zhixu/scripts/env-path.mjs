/**
 * Windows 环境变量键大小写不敏感，但普通 JS 对象同时含 `Path` 与 `PATH` 时，
 * CreateProcess 环境块会出现重复键、子进程命中不确定值（实测导致 git ENOENT）。
 * 此助手先大小写不敏感地删除所有旧 path 键，再写入唯一 `Path` 键并把指定目录放在最前。
 */
export function prependDirToEnvPath(env, dir, delimiter = process.platform === 'win32' ? ';' : ':') {
  let currentValue = ''
  for (const key of Object.keys(env)) {
    if (/^path$/i.test(key)) {
      if (!currentValue && typeof env[key] === 'string') currentValue = env[key]
      delete env[key]
    }
  }
  env.Path = currentValue ? `${dir}${delimiter}${currentValue}` : String(dir)
  return env
}
