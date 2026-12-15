// Real Windows 11 x64 DSH 0.3.0-rc.2 M0 + M0.5 + M1 End-to-End Acceptance Runner.
// Uses strictly isolated DSH_HOME under .lab/ and a disposable WinForms counter fixture;
// never touches personal DSH profiles, personal windows, or credentials.
import { createHash, randomUUID } from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

function currentDesktopName() {
  const ps = [
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'public static class DeskNameProbe {',
    '  [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint tid);',
    '  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
    '  [DllImport("user32.dll", CharSet=CharSet.Unicode)]',
    '  public static extern bool GetUserObjectInformation(IntPtr h, int idx, StringBuilder sb, int len, out int need);',
    '  public static string Name() {',
    '    var sb = new StringBuilder(256); int n;',
    '    return GetUserObjectInformation(GetThreadDesktop(GetCurrentThreadId()), 2, sb, sb.Capacity * 2, out n) ? sb.ToString() : "unknown";',
    '  }',
    '}',
    '"@',
    '[Console]::Out.WriteLine([DeskNameProbe]::Name())',
  ].join('\n')
  try {
    return execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    ).trim().split(/\r?\n/).filter(l => l && !l.startsWith('#<') && !l.startsWith('<Objs')).at(-1) || 'unknown'
  } catch {
    return 'unknown'
  }
}

const desktopName = currentDesktopName()

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const dshDir = process.env.DIVE_DSH_DIR || join(process.env.APPDATA, 'npm/node_modules/@deepseek-ai/dsh')
const dshBin = join(dshDir, 'lib/bin.js')
const dshVersion = JSON.parse(readFileSync(join(dshDir, 'package.json'), 'utf8')).version
assert.equal(dshVersion, '0.3.0-rc.2', `Expected DSH 0.3.0-rc.2, got ${dshVersion}`)

const tgzPath = join(root, 'dist', `${pkg.name}-${pkg.version}.tgz`)
if (!existsSync(tgzPath)) {
  execFileSync(process.execPath, [join(root, 'scripts/pack-bundle.mjs')], { cwd: root, stdio: 'inherit', windowsHide: true })
}
const packageSha256 = createHash('sha256').update(readFileSync(tgzPath)).digest('hex')

const labBase = join(root, '.lab')
mkdirSync(labBase, { recursive: true })
const work = mkdtempSync(join(labBase, 'm1-e2e-'))
const installOnly = process.argv.includes('--install-only')
const evidenceDir = join(root, 'acceptance', (installOnly ? 'preview-' : 'fixture-') + pkg.version)
mkdirSync(evidenceDir, { recursive: true })

const allowedEnvKeys = [
  'PATH', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'SYSTEMDRIVE',
  'USERNAME', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
]
function cleanEnv(extra = {}) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => allowedEnvKeys.includes(k.toUpperCase())))
  return { ...base, NO_COLOR: '1', ...extra }
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function writeTrace(name, obj) {
  const p = join(evidenceDir, name)
  writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8')
  return { trace: name, sha256: sha256File(p) }
}

// ---------------------------------------------------------------------------
// Step 1: Real DSH CLI Plugin Install -> Dump Config -> Uninstall Lifecycle
// ---------------------------------------------------------------------------
console.log('[M1 E2E 1/4] Verifying real DSH CLI install/enable/remove lifecycle in isolated DSH_HOME...')
const cliHome = join(work, 'cli-home')
mkdirSync(cliHome, { recursive: true })
const cliEnv = cleanEnv({ DSH_HOME: cliHome, DSH_TELEMETRY_DISABLED:'1',
  PNPM_CONFIG_STORE_DIR:join(work,'store'), PNPM_CONFIG_NODE_LINKER:'hoisted',
  PNPM_CONFIG_OFFLINE:'true' })

const runDsh = (args) => execFileSync(process.execPath, [dshBin, ...args], {
  cwd: cliHome,
  env: cliEnv,
  encoding: 'utf8',
  windowsHide: true,
})

runDsh(['--profile', 'dive-life', '--from-default-profile', 'web', '--dump-config'])
// Prime an isolated store from the local package. No global store writes or project symlinks.
execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
  'pnpm.cmd store add $env:DIVE_LOCAL_ARCHIVE; exit $LASTEXITCODE'],
  {cwd:join(cliHome,'profiles','dive-life'), env:{...cliEnv,DIVE_LOCAL_ARCHIVE:tgzPath},windowsHide:true})
cliEnv.PNPM_CONFIG_FROZEN_STORE='true'
const addOut = runDsh(['plugin', '--profile', 'dive-life', 'add', tgzPath])
const dumpAfterAdd = runDsh(['--profile', 'dive-life', '--dump-config'])
assert.ok(dumpAfterAdd.includes('dshdive'), 'dshdive missing from --dump-config after add')
const patchFile = join(cliHome,'profiles','dive-life','cordis.patch.yml')
const priorPatch = existsSync(patchFile) ? readFileSync(patchFile,'utf8') : null
assert(!priorPatch || !priorPatch.trim() || priorPatch.replace(/^#.*$/gm,'').trim()==='[]','Unexpected pre-existing fixture patch')
writeFileSync(patchFile,'- id: dshdive\n  disabled: true\n')
const dumpDisabled = runDsh(['--profile','dive-life','--dump-config'])
const disabled = dumpDisabled !== dumpAfterAdd && /dshdive[\s\S]{0,160}disabled["']?:\s*true/.test(dumpDisabled)
assert(disabled,'DSH did not apply the disable patch')
if (priorPatch === null) rmSync(patchFile)
else writeFileSync(patchFile,priorPatch)
const restored=runDsh(['--profile','dive-life','--dump-config'])
assert.equal(restored,dumpAfterAdd,'Config not restored after removing disable patch')
const removeOut = runDsh(['plugin', '--profile', 'dive-life', 'remove', 'dshdive'])
const dumpAfterRemove = runDsh(['--profile', 'dive-life', '--dump-config'])
assert.ok(!dumpAfterRemove.includes('"dshdive"') && !dumpAfterRemove.includes('name: dshdive'), 'dshdive still present after remove')

writeTrace('installLifecycle.json', {
  dshVersion,
  tarball: `${pkg.name}-${pkg.version}.tgz`,
  packageSha256,
  install: typeof addOut === 'string',
  enable: dumpAfterAdd.includes('dshdive'),
  uninstall: typeof removeOut === 'string',
  absentAfterRemove: !dumpAfterRemove.includes('"dshdive"'),
  disableConfigured: disabled,
  enableRestored: restored===dumpAfterAdd,
})
console.log('  PASS · DSH CLI add, dump-config, disable/re-enable patch, remove')

// ---------------------------------------------------------------------------
if (installOnly) {
  rmSync(work, {recursive:true,force:true})
  process.exit(0)
}
if (!process.argv.includes('--fixture') || desktopName !== 'Default') {
  rmSync(work, {recursive:true,force:true})
  throw Error('Fixture needs --fixture and the active Windows Default desktop. Detected '+desktopName)
}
// Step 2: Build & Launch Standalone Disposable WinForms GUI Fixture Executable
// ---------------------------------------------------------------------------
console.log('[M1 E2E 2/4] Building & launching standalone WinForms GUI fixture...')
const fixtureLogDir = join(work, 'fixture-logs')
mkdirSync(fixtureLogDir, { recursive: true })
const fixtureExe = join(work, 'dshdive-m1-fixture.exe')
const readyFile = join(work, 'fixture-ready.json')
const cscPath = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
assert.ok(existsSync(cscPath), `Built-in .NET csc.exe not found at ${cscPath}`)
execFileSync(
  cscPath,
  ['/nologo', '/target:winexe', '/optimize+', '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', `/out:${fixtureExe}`, join(root, 'acceptance/Fixture.cs')],
  { windowsHide: true, stdio: 'pipe' },
)

const fixtureProc = spawn(
  fixtureExe,
  ['A', fixtureLogDir, '55000', readyFile],
  { stdio: 'ignore', windowsHide: false },
)

const fixtureReady = await new Promise((resolveReady, rejectReady) => {
  const deadline = Date.now() + 15000
  const poll = setInterval(() => {
    if (existsSync(readyFile)) {
      clearInterval(poll)
      try {
        resolveReady(JSON.parse(readFileSync(readyFile, 'utf8').replace(/^\uFEFF/, '')))
      } catch (err) {
        rejectReady(err)
      }
      return
    }
    if (fixtureProc.exitCode !== null) {
      clearInterval(poll)
      rejectReady(new Error(`Fixture exited prematurely (${fixtureProc.exitCode})`))
      return
    }
    if (Date.now() > deadline) {
      clearInterval(poll)
      rejectReady(new Error('Fixture window did not report ready within 15s'))
    }
  }, 80)
})
console.log(`  READY · Fixture window "${fixtureReady.title}" (PID=${fixtureReady.pid}, exe=dshdive-m1-fixture.exe)`)

// ---------------------------------------------------------------------------
// Step 3: Run REAL DSH 0.3.0-rc.2 Host + Real Windows CUA + DSHdive Bundle
// ---------------------------------------------------------------------------
console.log('[M1 E2E 3/4] Running isolated DSH 0.3.0-rc.2 + Windows CUA + DSHdive M1 probe...')
const e2eHome = join(work, 'e2e-home')
const profile = join(e2eHome, 'profiles/dive-m1')
const pluginDir = join(profile, 'node_modules/dshdive')
mkdirSync(pluginDir, { recursive: true })
execFileSync('tar', ['-xzf', tgzPath, '-C', pluginDir, '--strip-components=1'], { windowsHide: true })

// This harness replaces the entry in the TEMPORARY profile only. Never sign this as release evidence.
cpSync(join(root,'scripts/fixture-host.mjs'),join(pluginDir,'src/host.js'))
const probeDir = join(profile, 'node_modules/dive-m1-probe')
mkdirSync(probeDir, { recursive: true })
cpSync(join(root, 'scripts/m1-probe.mjs'), join(probeDir, 'index.mjs'))
writeFileSync(join(probeDir, 'package.json'), JSON.stringify({ name: 'dive-m1-probe', type: 'module', version: '1.0.0', main: 'index.mjs' }))

writeFileSync(join(profile, 'package.json'), JSON.stringify({
  name: 'dive-m1',
  private: true,
  dependencies: { dshdive: 'file:' + pluginDir.replaceAll('\\', '/') },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dshdive'], patchReload: 'live' } },
}))
writeFileSync(join(profile, 'cordis.yml'), '[]\n')
writeFileSync(
  join(profile, 'cordis.patch.yml'),
  [
    '- id: ui-cua',
    '  config: { enabled: true, blockSystemInput: true, blockPreview: true, blockAnimations: true }',
    '- id: cua-windows',
    '  config: { agentPreset: false, blockSystemInput: true, screenshotTarget: { longEdge: 1280, maxBytes: 2097152 } }',
    '- insert:',
    '    - id: dive-m1-probe',
    '      name: dive-m1-probe',
    '',
  ].join('\n'),
)

const probeReportPath = join(work, 'probe-report.json')
const leaseDir = join(work, 'leases')
mkdirSync(leaseDir, { recursive: true })

let probeReport
try {
  await new Promise((resolveHost, rejectHost) => {
    const host = spawn(
      process.execPath,
      [dshBin, '--profile', 'dive-m1', '--no-open', '--host', '127.0.0.1', '--port', '0'],
      {
        cwd: e2eHome,
        env: cleanEnv({
          DSH_HOME: e2eHome,
          DIVE_LEASE_DIR: leaseDir,
          DIVE_FIXTURE_PID: String(fixtureReady.pid),
          DIVE_FIXTURE_EXE: fixtureExe,
          DIVE_FIXTURE_TITLE: fixtureReady.title,
          DIVE_M1_REPORT: probeReportPath,
          DIVE_DESKTOP_NAME: desktopName,
        }),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )
    let log = ''
    let settled = false
    const finish = (ok, msg) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      host.stdin.end()
      if (host.exitCode === null) host.kill()
      if (ok) resolveHost()
      else rejectHost(new Error(msg + '\n' + log.slice(-2600).replace(/https?:\/\/\S+/g,'[local URL]')))
    }
    const timer = setTimeout(() => finish(false, 'M1 E2E Host timeout (70s)'), 70000)
    const onData = chunk => {
      log += chunk.toString()
      if (log.includes('DIVE_M1_E2E_ERROR')) finish(false, 'M1 E2E probe error')
      if (log.includes('DIVE_M1_E2E_OK')) finish(true)
    }
    host.stdout.on('data', onData)
    host.stderr.on('data', onData)
    host.on('exit', code => finish(false, `M1 E2E Host exited early (${code})`))
  })

  probeReport = JSON.parse(readFileSync(probeReportPath, 'utf8'))
  assert.equal(probeReport.ok, true)
} finally {
  // Close fixture window cleanly so it writes its closing NDJSON event.
  try {
    if (fixtureProc.exitCode === null) {
      execFileSync('taskkill', ['/PID', String(fixtureReady.pid), '/T'], { stdio: 'ignore', windowsHide: true })
    }
  } catch {}
  await new Promise(r => setTimeout(r, 350))
  try {
    if (fixtureProc.exitCode === null) fixtureProc.kill()
  } catch {}
}

// Verify independent Fixture A NDJSON log recorded EXACTLY ONE increment (count === 1)!
const fixtureEvents = readFileSync(fixtureReady.logFile, 'utf8')
  .split(/\r?\n/)
  .filter(Boolean)
  .map(line => JSON.parse(line))
const increments = fixtureEvents.filter(e => e.event === 'increment')
assert.equal(increments.length, 1, `Expected exactly 1 fixture increment in independent NDJSON log, got ${increments.length}`)
assert.equal(increments[0].count, 1)
const report = {
  source: 'instrumented-fixture-only', packageSha256, dshVersion, desktopName,
  checks: probeReport.checks, metrics:probeReport.metrics,
  increments: increments.length, finalCount:increments[0].count,
  releaseEligible:false,
}
writeTrace('fixture.json', report)
rmSync(work,{recursive:true,force:true})
console.log('Fixture increment verified. Instrumented fixture results do not certify M1.')
