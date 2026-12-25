import { resolve } from 'node:path'
import { checkInstallIntegrity, INSTALL_MANIFEST_FILE, writeInstallManifest } from '../src/install-integrity.ts'

const [command = 'check', rootArg = '.'] = process.argv.slice(2)
const root = resolve(rootArg)

if (command === 'build') {
  const manifest = writeInstallManifest(root)
  console.log(
    `[manifest] wrote ${Object.keys(manifest.files).length} file hashes to ${INSTALL_MANIFEST_FILE} (version ${manifest.version}) @ ${root}`,
  )
} else if (command === 'check') {
  const result = checkInstallIntegrity(root)
  console.log(JSON.stringify(result, null, 2))
  process.exit(result.status === 'ok' || result.status === 'unverified' ? 0 : 1)
} else {
  console.error('usage: install-manifest.mjs <build|check> [app-root]')
  process.exit(2)
}
