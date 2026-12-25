import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { PermissionAuditLog, permissionAuditPath } from '../src/audit.ts'

function readLines(file: string): Array<Record<string, unknown>> {
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
}

test('PermissionAuditLog appends JSONL entries with timestamps and sanitized fields', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-audit-'))
  try {
    const audit = new PermissionAuditLog(dir, { now: () => 1_700_000_000_000 })
    assert.equal(audit.file, permissionAuditPath(dir))
    audit.append({
      kind: 'approval_request',
      sessionId: 'session-1',
      workspace: 'T:\\ws\ninjected',
      requestId: 'req-1',
      toolName: 'pwsh',
    })
    audit.append({
      kind: 'approval_resolved',
      sessionId: 'session-1',
      requestId: 'req-1',
      toolName: 'pwsh',
      decision: 'allow',
    })
    const entries = readLines(audit.file)
    assert.equal(entries.length, 2)
    assert.equal(entries[0].kind, 'approval_request')
    assert.equal(entries[0].ts, new Date(1_700_000_000_000).toISOString())
    assert.equal(entries[0].workspace, 'T:\\ws injected')
    assert.equal(entries[1].decision, 'allow')
    assert.equal(entries[1].ts, new Date(1_700_000_000_000).toISOString())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PermissionAuditLog rotates to <file>.1 when the size limit is reached', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-audit-rotate-'))
  try {
    const audit = new PermissionAuditLog(dir, { maxBytes: 1 })
    audit.append({ kind: 'permission_mode', previousMode: 'workspace-write', mode: 'danger-full-access' })
    audit.append({ kind: 'guard_blocked', sessionId: 's1', turn: 3 })
    const rotated = `${audit.file}.1`
    assert.equal(existsSync(rotated), true)
    assert.equal(readLines(rotated)[0].kind, 'permission_mode')
    const current = readLines(audit.file)
    assert.equal(current.length, 1)
    assert.equal(current[0].kind, 'guard_blocked')
    assert.equal(current[0].turn, 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PermissionAuditLog never throws on write failure and reports it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-audit-error-'))
  try {
    // Make <dir>/audit a regular file so creating the audit directory fails.
    writeFileSync(join(dir, 'audit'), 'not a directory', 'utf8')
    const errors: string[] = []
    const audit = new PermissionAuditLog(dir, { onError: message => errors.push(message) })
    assert.doesNotThrow(() => audit.append({ kind: 'approval_request', sessionId: 's1' }))
    assert.equal(errors.length, 1)
    assert.match(errors[0], /permission audit write failed/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PermissionAuditLog tolerates an existing nested data directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-audit-nested-'))
  try {
    mkdirSync(join(dir, 'audit'), { recursive: true })
    const audit = new PermissionAuditLog(dir)
    audit.append({ kind: 'permission_state', preset: 'workspace-write', approval: 'ask', turn: 1.9 })
    const [entry] = readLines(audit.file)
    assert.equal(entry.preset, 'workspace-write')
    assert.equal(entry.approval, 'ask')
    assert.equal(entry.turn, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
