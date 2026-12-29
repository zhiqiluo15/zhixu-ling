import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  createWorkspaceEntry,
  deleteWorkspaceEntry,
  listWorkspaceDirectory,
  MAX_PREVIEW_BYTES,
  readWorkspaceFile,
  renameWorkspaceEntry,
  writeWorkspaceFile,
  WorkspaceFilesError,
} from '../src/workspace-files.ts'

test('workspace listing sorts directories first, hides .git and rejects paths outside the workspace', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-workspace-list-'))
  try {
    mkdirSync(join(dir, 'src', 'nested'), { recursive: true })
    mkdirSync(join(dir, '.git'), { recursive: true })
    writeFileSync(join(dir, 'README.md'), '# hi\n')
    writeFileSync(join(dir, 'b.txt'), 'b\n')
    writeFileSync(join(dir, 'src', 'main.ts'), 'export {}\n')

    const root = listWorkspaceDirectory(dir)
    assert.equal(root.path, '')
    assert.deepEqual(root.entries, [
      { name: 'src', kind: 'dir' },
      { name: 'b.txt', kind: 'file' },
      { name: 'README.md', kind: 'file' },
    ])
    const sub = listWorkspaceDirectory(dir, 'src')
    assert.equal(sub.path, 'src')
    assert.deepEqual(sub.entries.map(entry => entry.name), ['nested', 'main.ts'])

    for (const bad of ['../outside', 'src/../../outside', '/etc', 'C:\\Windows', 'a\0b']) {
      assert.throws(
        () => listWorkspaceDirectory(dir, bad),
        (error: unknown) => error instanceof WorkspaceFilesError,
        `expected rejection for ${bad}`,
      )
    }
    assert.throws(
      () => listWorkspaceDirectory(dir, 'README.md'),
      (error: unknown) => error instanceof WorkspaceFilesError && error.code === 'not_directory',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

test('workspace preview inlines verified raster images and rejects disguised files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-workspace-image-'))
  try {
    const png = Buffer.from(ONE_PIXEL_PNG_BASE64, 'base64')
    writeFileSync(join(dir, 'shot.png'), png)
    const preview = readWorkspaceFile(dir, 'shot.png')
    assert.equal(preview.binary, true)
    assert.equal(preview.truncated, false)
    assert.equal(preview.image?.mediaType, 'image/png')
    assert.ok(preview.image)
    assert.equal(Buffer.from(preview.image.dataBase64, 'base64').equals(png), true)

    // Raster extension but non-image bytes must never reach the <img> data path.
    writeFileSync(join(dir, 'disguised.png'), 'this is plain text, not a png')
    const fake = readWorkspaceFile(dir, 'disguised.png')
    assert.equal(fake.image, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('workspace preview reads text, flags binary files and truncates large files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-workspace-read-'))
  try {
    writeFileSync(join(dir, 'hello.txt'), '你好，zhixu\n')
    writeFileSync(join(dir, 'image.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
    writeFileSync(join(dir, 'big.txt'), 'x'.repeat(MAX_PREVIEW_BYTES + 500))

    const text = readWorkspaceFile(dir, 'hello.txt')
    assert.equal(text.path, 'hello.txt')
    assert.equal(text.binary, false)
    assert.equal(text.truncated, false)
    assert.equal(text.text, '你好，zhixu\n')

    const binary = readWorkspaceFile(dir, 'image.bin')
    assert.equal(binary.binary, true)
    assert.equal(binary.text, undefined)

    const big = readWorkspaceFile(dir, 'big.txt')
    assert.equal(big.binary, false)
    assert.equal(big.truncated, true)
    assert.equal(big.size, MAX_PREVIEW_BYTES + 500)
    assert.equal(big.text?.length, MAX_PREVIEW_BYTES)

    assert.throws(
      () => readWorkspaceFile(dir, '../escape.txt'),
      (error: unknown) => error instanceof WorkspaceFilesError && error.code === 'path_outside_workspace',
    )
    assert.throws(
      () => readWorkspaceFile(dir, ''),
      (error: unknown) => error instanceof WorkspaceFilesError && error.code === 'invalid_path',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('workspace editor saves text atomically and rejects stale mtime conflicts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-workspace-write-'))
  try {
    const file = join(dir, 'note.txt')
    writeFileSync(file, 'old\n')
    const before = readWorkspaceFile(dir, 'note.txt', { full: true })
    assert.equal(before.text, 'old\n')
    assert.equal(typeof before.mtimeMs, 'number')

    const saved = writeWorkspaceFile(dir, 'note.txt', 'new\n', { expectedMtimeMs: before.mtimeMs })
    assert.equal(saved.path, 'note.txt')
    assert.equal(readFileSync(file, 'utf8'), 'new\n')
    assert.equal(statSync(file).mtimeMs, saved.mtimeMs)

    utimesSync(file, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000))
    assert.throws(
      () => writeWorkspaceFile(dir, 'note.txt', 'stale\n', { expectedMtimeMs: before.mtimeMs }),
      (error: unknown) => error instanceof WorkspaceFilesError && error.code === 'conflict',
    )
    assert.equal(readFileSync(file, 'utf8'), 'new\n')

    assert.throws(
      () => writeWorkspaceFile(dir, 'missing.txt', 'x'),
      (error: unknown) => error instanceof WorkspaceFilesError && error.code === 'not_found',
    )
    assert.throws(
      () => writeWorkspaceFile(dir, 'note.txt', 123),
      (error: unknown) => error instanceof WorkspaceFilesError && error.code === 'bad_request',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('workspace entries can be created, renamed and deleted with boundary checks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-workspace-mutate-'))
  try {
    createWorkspaceEntry(dir, 'docs', 'directory')
    createWorkspaceEntry(dir, 'docs/a.txt', 'file')
    assert.equal(existsSync(join(dir, 'docs', 'a.txt')), true)
    assert.throws(
      () => createWorkspaceEntry(dir, 'docs', 'directory'),
      (error: unknown) => error instanceof WorkspaceFilesError && error.code === 'already_exists',
    )

    renameWorkspaceEntry(dir, 'docs/a.txt', 'docs/b.txt')
    assert.equal(existsSync(join(dir, 'docs', 'a.txt')), false)
    assert.equal(existsSync(join(dir, 'docs', 'b.txt')), true)
    assert.throws(
      () => renameWorkspaceEntry(dir, 'docs/b.txt', 'docs'),
      (error: unknown) => error instanceof WorkspaceFilesError && error.code === 'already_exists',
    )
    assert.throws(
      () => renameWorkspaceEntry(dir, 'docs', 'docs/child'),
      (error: unknown) => error instanceof WorkspaceFilesError && error.code === 'invalid_rename',
    )

    assert.throws(
      () => deleteWorkspaceEntry(dir, 'docs'),
      (error: unknown) => error instanceof WorkspaceFilesError && error.code === 'directory_not_empty',
    )
    deleteWorkspaceEntry(dir, 'docs/b.txt')
    deleteWorkspaceEntry(dir, 'docs')
    assert.equal(existsSync(join(dir, 'docs')), false)

    createWorkspaceEntry(dir, 'tree', 'directory')
    createWorkspaceEntry(dir, 'tree/child.txt', 'file')
    deleteWorkspaceEntry(dir, 'tree', { recursive: true })
    assert.equal(existsSync(join(dir, 'tree')), false)

    for (const bad of ['../escape', 'CON', 'a//b', 'bad:name.txt', 'trailing.']) {
      assert.throws(
        () => createWorkspaceEntry(dir, bad, 'file'),
        (error: unknown) => error instanceof WorkspaceFilesError,
        `expected ${bad} to be rejected`,
      )
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('workspace file operations refuse paths traversing symlink components', t => {
  const dir = mkdtempSync(join(tmpdir(), 'zhixu-workspace-symlink-'))
  const outside = mkdtempSync(join(tmpdir(), 'zhixu-workspace-outside-'))
  try {
    writeFileSync(join(outside, 'secret.txt'), 'outside\n')
    try {
      symlinkSync(outside, join(dir, 'link'), 'junction')
    } catch {
      t.skip('当前 Windows 环境不允许创建符号链接/联接')
      return
    }
    assert.throws(
      () => readWorkspaceFile(dir, 'link/secret.txt'),
      (error: unknown) => error instanceof WorkspaceFilesError && error.code === 'symlink_not_allowed',
    )
    assert.throws(
      () => writeWorkspaceFile(dir, 'link/secret.txt', 'hack'),
      (error: unknown) => error instanceof WorkspaceFilesError && error.code === 'symlink_not_allowed',
    )
    assert.throws(
      () => deleteWorkspaceEntry(dir, 'link'),
      (error: unknown) => error instanceof WorkspaceFilesError && error.code === 'symlink_not_allowed',
    )
    assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf8'), 'outside\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
