import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REQUIRED_CHECKS, verifyEvidence } from '../scripts/check-m1-evidence.mjs'

test('verifyEvidence validates complete manifests and rejects tampered traces or wrong package SHA', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshdive-ev-'))
  const pkgSha = 'a'.repeat(64)
  try {
    const checks = {}
    for (const [id, keys] of Object.entries(REQUIRED_CHECKS)) {
      const trace = `${id}.json`
      const body = JSON.stringify({ id, runId:'win-m1-test1234', packageSha256:pkgSha, facts:Object.fromEntries(keys.map(k=>[k,true])) })
      writeFileSync(join(dir, trace), body)
      checks[id] = {
        facts: Object.fromEntries(keys.map(k => [k, true])),
        trace,
        sha256: createHash('sha256').update(body).digest('hex'),
      }
    }
    const manifestPath = join(dir, 'm1-evidence.json')
    const manifest = {
      schema: 2,
      runId: 'win-m1-test1234',
      source: 'windows-native-lab',
      executedAt: new Date().toISOString(),
      packageSha256: pkgSha,
      host: { desktop:'Default',variant:'unmodified-candidate',os: 'Windows 11', arch: 'x64', build: 26300, dshVersion: '0.3.0-rc.2', nodeVersion: 'v24.21.0' },
      checks,
    }
    writeFileSync(manifestPath, JSON.stringify(manifest))

    const ok = await verifyEvidence(manifestPath, pkgSha)
    assert.equal(ok.checks, 8)

    manifest.checks.authorizedCapture.facts.oneFrame=false
    writeFileSync(manifestPath,JSON.stringify(manifest))
    await assert.rejects(()=>verifyEvidence(manifestPath,pkgSha,{allowSandboxDesktopWgc:true}),/authorizedCapture/)
    manifest.checks.authorizedCapture.facts.oneFrame=true
    writeFileSync(manifestPath,JSON.stringify(manifest))
    // Wrong package SHA must fail.
    await assert.rejects(() => verifyEvidence(manifestPath, 'b'.repeat(64)), /mismatched package/)

    // Tampered trace file must fail.
    writeFileSync(join(dir, 'fixtureRoundTrip.json'), '{"tampered":true}')
    await assert.rejects(() => verifyEvidence(manifestPath, pkgSha), /SHA-256 mismatch/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
