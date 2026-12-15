// Verifies M1 acceptance evidence manifest completeness, package SHA-256, and per-check trace digests.
import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REQUIRED_CHECKS = Object.freeze({
  installLifecycle: ['install', 'enable', 'disable', 'uninstall'],
  sessionIsolation: ['correctSessionVisible', 'crossSessionDenied', 'remoteDenied'],
  authorizedCapture: ['correctWindow', 'treeRead', 'oneFrame', 'noImplicitActivation'],
  revokeScope: ['revoked', 'oldFrameCleared', 'windowMismatchDenied'],
  unfocusedStop: ['hostUnfocused', 'stopReceived', 'noNewDispatch'],
  crossProcessLease: ['twoProcesses', 'singleOwner', 'staleOwnerRejected'],
  inputSettlement: ['postApprovalRevocationDenied', 'heldInputCleared', 'unknownFrozen', 'coveredPaths'],
  fixtureRoundTrip: ['explicitApproval', 'oneMutation', 'verifiedNewObservation', 'noRetry'],
})

const isSha256 = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x)
const isPlainObj = x => !!x && typeof x === 'object' && Object.getPrototypeOf(x) === Object.prototype
const keysMatch = (obj, keys) => isPlainObj(obj) && Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k))

export async function verifyEvidence(manifestFile, expectedPackageSha) {
  if (!isSha256(expectedPackageSha)) {
    throw new Error('Expected valid 64-hex SHA-256 of the candidate package')
  }
  const st = await lstat(manifestFile)
  if (!st.isFile() || st.size > 256 * 1024) throw new Error('Invalid manifest file')
  const m = JSON.parse(await readFile(manifestFile, 'utf8'))

  if (!keysMatch(m, ['schema', 'runId', 'source', 'executedAt', 'packageSha256', 'host', 'checks'])
    || m.schema !== 2
    || m.source !== 'windows-native-lab'
    || typeof m.runId !== 'string' || !/^[a-zA-Z0-9-]{8,64}$/.test(m.runId)
    || typeof m.executedAt !== 'string' || !Number.isFinite(Date.parse(m.executedAt))
    || m.packageSha256 !== expectedPackageSha) {
    throw new Error('Invalid run metadata or mismatched package SHA-256')
  }

  if (!isPlainObj(m.host)
    || m.host.os !== 'Windows 11'
    || m.host.arch !== 'x64'
    || m.host.desktop !== 'Default' || m.host.variant !== 'unmodified-candidate'
    || !Number.isSafeInteger(m.host.build) || m.host.build < 22000
    || m.host.dshVersion !== '0.3.0-rc.2') {
    throw new Error('Pinned Windows 11 x64 / DSH 0.3.0-rc.2 host metadata required')
  }

  if (!keysMatch(m.checks, Object.keys(REQUIRED_CHECKS))) {
    throw new Error('Missing required M1 checks')
  }

  const baseDir = await realpath(dirname(resolve(manifestFile)))
  const seenFiles = new Set()
  const seenDigests = new Set()

  for (const [id, factKeys] of Object.entries(REQUIRED_CHECKS)) {
    const row = m.checks[id]
    const allTrue = isPlainObj(row?.facts) && Object.values(row.facts).every(v => v === true)
    if (!keysMatch(row, ['facts', 'trace', 'sha256'])
      || !keysMatch(row.facts, factKeys)
      || !allTrue
      || !/^[a-zA-Z0-9_-]{1,70}\.(?:json|ndjson|txt)$/.test(row.trace)
      || !isSha256(row.sha256)
      || seenFiles.has(row.trace)
      || seenDigests.has(row.sha256)) {
      throw new Error(`Invalid or duplicate check evidence: ${id}`)
    }
    seenFiles.add(row.trace)
    seenDigests.add(row.sha256)
    const tracePath = resolve(baseDir, row.trace)
    const info = await lstat(tracePath)
    if (!info.isFile() || (await realpath(tracePath)) !== tracePath || !tracePath.startsWith(baseDir + sep) || info.size === 0 || info.size > 512 * 1024) {
      throw new Error(`Invalid trace path or size: ${id}`)
    }
    const digest = createHash('sha256').update(await readFile(tracePath)).digest('hex')
    if (digest !== row.sha256) throw new Error(`Trace SHA-256 mismatch: ${id}`)
    const trace = JSON.parse(await readFile(tracePath,'utf8'))
    if (trace.runId !== m.runId || trace.packageSha256 !== expectedPackageSha || trace.id !== id ||
      !keysMatch(trace.facts,factKeys) || factKeys.some(k => trace.facts[k] !== row.facts[k])) {
      throw Error('Trace fact mismatch: '+id)
    }
  }

  return {
    runId: m.runId,
    checks: Object.keys(REQUIRED_CHECKS).length,
    build: m.host.build,
    desktop: m.host.desktop || 'unknown',
    dshVersion: m.host.dshVersion,
    oneFrameCaptured: m.checks.authorizedCapture.facts.oneFrame === true,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const flags = process.argv.slice(2).filter(a => a.startsWith('--'))
    const positional = process.argv.slice(2).filter(a => !a.startsWith('--'))
    if (positional.length !== 2) {
      throw new Error('Usage: node scripts/check-m1-evidence.mjs <manifest.json> <package-sha256>')
    }
    if (flags.length) throw Error('Only strict verification is supported')
    const res = await verifyEvidence(positional[0], positional[1])
    console.log(
      `PASS · Verified ${res.checks}/8 M1 Windows 11 (Build ${res.build}, desktop=${res.desktop}) DSH ${res.dshVersion} evidence artifacts`
      + (res.oneFrameCaptured ? ' (full WGC frame verified)' : ' (note: WGC oneFrame pending active WinSta0\\Default run)')
      + ` (runId=${res.runId})`,
    )
  } catch (err) {
    console.error(`M1 EVIDENCE CHECK FAILED: ${err?.message || err}`)
    process.exitCode = 1
  }
}
