import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface SavedLocation {
  name: string
  address: string
  lng: number
  lat: number
  updatedAt: number
  source: 'system' | 'manual'
  accuracy: number | null
}

export interface LocationInput {
  name?: string
  address?: string
  lng: number
  lat: number
  source?: 'system' | 'manual'
  accuracy?: number | null
}

function clampText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : ''
}

export function isValidCoordinate(lng: number, lat: number): boolean {
  return (
    typeof lng === 'number' &&
    typeof lat === 'number' &&
    Number.isFinite(lng) &&
    Number.isFinite(lat) &&
    lng >= -180 &&
    lng <= 180 &&
    lat >= -90 &&
    lat <= 90
  )
}

export function locationFilePath(dataDir: string): string {
  return join(dataDir, 'location.json')
}

export function loadSavedLocation(dataDir: string): SavedLocation | null {
  const file = locationFilePath(dataDir)
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<SavedLocation>
    if (!isValidCoordinate(Number(parsed.lng), Number(parsed.lat))) return null
    const name = clampText(parsed.name, 120)
    const address = clampText(parsed.address, 200)
    return {
      name: name || address || `${Number(parsed.lat).toFixed(4)},${Number(parsed.lng).toFixed(4)}`,
      address,
      lng: Number(parsed.lng),
      lat: Number(parsed.lat),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
      source: parsed.source === 'system' ? 'system' : 'manual',
      accuracy: typeof parsed.accuracy === 'number' && Number.isFinite(parsed.accuracy) ? parsed.accuracy : null,
    }
  } catch {
    return null
  }
}

export function saveSavedLocation(dataDir: string, input: LocationInput): SavedLocation {
  if (!isValidCoordinate(input.lng, input.lat)) {
    throw new Error('invalid coordinates: expected lng -180..180 and lat -90..90')
  }
  const name = clampText(input.name, 120)
  const address = clampText(input.address, 200)
  const saved: SavedLocation = {
    name: name || address || `${input.lat.toFixed(4)},${input.lng.toFixed(4)}`,
    address,
    lng: input.lng,
    lat: input.lat,
    updatedAt: Date.now(),
    source: input.source === 'system' ? 'system' : 'manual',
    accuracy: typeof input.accuracy === 'number' && Number.isFinite(input.accuracy) ? input.accuracy : null,
  }
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(locationFilePath(dataDir), JSON.stringify(saved, null, 2) + '\n', 'utf8')
  return saved
}
