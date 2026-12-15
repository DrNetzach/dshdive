// Package the installable DSHdive single-bundle tarball into dist/ and verify its contents & SHA-256.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const distDir = join(root, 'dist')
mkdirSync(distDir, { recursive: true })

const tgzName = `${pkg.name}-${pkg.version}.tgz`
const tgzPath = join(distDir, tgzName)
if (existsSync(tgzPath)) rmSync(tgzPath, { force: true })

const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
const packOut = existsSync(npmCli)
  ? execFileSync(process.execPath, [npmCli, 'pack', '--pack-destination', distDir, '--json'], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    })
  : execFileSync('npm', ['pack', '--pack-destination', distDir, '--json'], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    })

const packMeta = JSON.parse(packOut)
assert.ok(Array.isArray(packMeta) && packMeta.length === 1, 'Unexpected npm pack JSON output')
assert.equal(packMeta[0].filename, tgzName)

const entries = execFileSync('tar', ['-tzf', tgzPath], { encoding: 'utf8', windowsHide: true })
  .split(/\r?\n/)
  .map(s => s.trim())
  .filter(Boolean)

const required = [
  'package/package.json',
  'package/cordis.patch.yml',
  'package/client.js',
  'package/src/host.js',
  'package/src/projection.js',
  'package/src/safety.js',
  'package/src/lease.js',
  'package/src/snapshot-guard.js',
  'package/src/global-stop.js',
  'package/docs/SAFETY.md',
  'package/docs/DSH_INTEGRATION_AUDIT.md',
  'package/docs/VERIFICATION.md',
  'package/src/control.js',
  'package/src/runtime.js',
]
for (const req of required) {
  assert.ok(entries.includes(req), `Missing required file in tarball: ${req}`)
}
assert.ok(entries.some(e => e.startsWith('package/node_modules/zod/')), 'Bundled zod dependency missing from tarball')
assert.ok(!entries.some(e => e.includes('.lab/') || e.includes('latest-run/') || e.includes('.env') || e.includes('.credentials')), 'Forbidden sensitive/lab/generated file found in tarball')

const sha256 = createHash('sha256').update(readFileSync(tgzPath)).digest('hex')
const summary = {
  package: `${pkg.name}@${pkg.version}`,
  tarball: tgzName,
  bytes: readFileSync(tgzPath).length,
  files: entries.length,
  sha256,
}
console.log(JSON.stringify(summary, null, 2))
