import { spawn } from 'node:child_process'

export interface SystemLocation {
  lat: number
  lng: number
  accuracy: number | null
}

export class SystemLocationError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'SystemLocationError'
    this.code = code
  }
}

/**
 * Windows 系统定位（WinRT Geolocation，经 Windows 位置服务；有 GNSS 硬件时用 GNSS，否则 Wi-Fi/网络融合）。
 * 桌面无北斗模块时这不是卫星直测，精度以返回的 accuracy 为准。
 */
const POWERSHELL_SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
  })[0]
  function Await($op, $type) {
    $task = $asTaskGeneric.MakeGenericMethod($type).Invoke($null, @($op))
    if (-not $task.Wait(15000)) { throw 'system location timed out' }
    if ($task.Status -ne 'RanToCompletion') { throw $task.Exception }
    return $task.Result
  }
  [Windows.Devices.Geolocation.Geolocator, Windows.Devices, ContentType = WindowsRuntime] | Out-Null
  $access = Await ([Windows.Devices.Geolocation.Geolocator]::RequestAccessAsync()) ([Windows.Devices.Geolocation.GeolocationAccessStatus])
  if ($access -ne [Windows.Devices.Geolocation.GeolocationAccessStatus]::Allowed) { throw "location access not allowed: $access" }
  $locator = [Windows.Devices.Geolocation.Geolocator]::new()
  $locator.DesiredAccuracyInMeters = 100
  $pos = Await ($locator.GetGeopositionAsync([TimeSpan]::FromMinutes(10), [TimeSpan]::FromSeconds(10))) ([Windows.Devices.Geolocation.Geoposition])
  $p = $pos.Coordinate.Point.Position
  @{ lat = $p.Latitude; lng = $p.Longitude; accuracy = $pos.Coordinate.Accuracy } | ConvertTo-Json -Compress
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`

export async function detectSystemLocation(): Promise<SystemLocation> {
  if (process.platform !== 'win32') {
    throw new SystemLocationError('unsupported', '系统定位目前仅支持 Windows')
  }
  const encoded = Buffer.from(POWERSHELL_SCRIPT, 'utf16le').toString('base64')
  return await new Promise<SystemLocation>((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new SystemLocationError('location_timeout', '系统定位超时（请确认 Windows 位置服务已开启）'))
    }, 20_000)
    child.stdout?.on('data', chunk => { stdout = (stdout + String(chunk)).slice(-4000) })
    child.stderr?.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-2000) })
    child.once('error', error => {
      clearTimeout(timer)
      reject(new SystemLocationError('location_failed', `无法调用系统定位：${error.message}`))
    })
    child.once('exit', code => {
      clearTimeout(timer)
      if (code !== 0) {
        const detail = (stderr || stdout).trim().split(/\r?\n/).filter(Boolean).pop() || ''
        reject(new SystemLocationError('location_unavailable', `系统定位不可用${detail ? '：' + detail : ''}`))
        return
      }
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop() || ''
      try {
        const parsed = JSON.parse(line) as { lat?: unknown; lng?: unknown; accuracy?: unknown }
        const lat = Number(parsed.lat)
        const lng = Number(parsed.lng)
        const accuracy = typeof parsed.accuracy === 'number' && Number.isFinite(parsed.accuracy) ? parsed.accuracy : null
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
          throw new Error('coordinates out of range')
        }
        resolve({ lat, lng, accuracy })
      } catch {
        reject(new SystemLocationError('location_bad_response', '系统定位返回格式异常'))
      }
    })
  })
}
