import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

let pickerOpen = false

function resolvePowerShell(): string | null {
  if (process.platform !== 'win32') return null
  const pwsh7 = join(process.env.ProgramFiles ?? '', 'PowerShell', '7', 'pwsh.exe')
  if (pwsh7 && existsSync(pwsh7)) return pwsh7
  return 'powershell.exe'
}

/**
 * Open the native Windows folder picker via a hidden PowerShell helper.
 * Resolves to the chosen absolute directory, or null when the user cancels.
 */
export async function pickDirectoryNative(initialPath?: string): Promise<string | null> {
  if (pickerOpen) {
    const error = new Error('目录选择框已经打开，请先完成当前选择')
    ;(error as Error & { code?: string }).code = 'dialog_busy'
    throw error
  }
  const powershell = resolvePowerShell()
  if (!powershell) throw new Error('当前平台不支持原生目录选择框')

  let initial = ''
  if (typeof initialPath === 'string' && initialPath && existsSync(initialPath)) {
    try {
      if (statSync(initialPath).isDirectory()) initial = initialPath
    } catch {
      // fall back to no initial directory
    }
  }
  const quoted = initial.replace(/'/g, "''")
  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
    "$dialog.Description = '选择 智序之灵 工作区目录'",
    '$dialog.ShowNewFolderButton = $true',
    "if ($dialog.PSObject.Properties['UseDescriptionForTitle']) { $dialog.UseDescriptionForTitle = $true }",
    "if ($dialog.PSObject.Properties['AutoUpgradeEnabled']) { $dialog.AutoUpgradeEnabled = $true }",
    `$dialog.SelectedPath = '${quoted}'`,
    'if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.SelectedPath) }',
  ].join('\n')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')

  pickerOpen = true
  try {
    return await new Promise<string | null>((resolvePromise, reject) => {
      const child = spawn(
        powershell,
        ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      )
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk
      })
      child.on('error', error => reject(new Error(`无法启动目录选择框：${error.message}`)))
      child.on('close', code => {
        if (code !== 0) {
          const detail = stderr.trim().slice(0, 300)
          reject(new Error(`目录选择框异常退出（code=${code}）${detail ? `：${detail}` : ''}`))
          return
        }
        const picked = stdout.trim()
        resolvePromise(picked ? picked : null)
      })
    })
  } finally {
    pickerOpen = false
  }
}
