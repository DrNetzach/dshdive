// Load an isolated DSH 0.3.0-rc.2 profile. Never touches personal profiles, credentials, or active sessions.
import { spawn, execFileSync } from 'node:child_process'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, writeFileSync, readFileSync, cpSync, mkdtempSync, rmSync } from 'node:fs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dsh = process.env.DIVE_DSH_DIR || join(process.env.APPDATA, 'npm/node_modules/@deepseek-ai/dsh')
const version = JSON.parse(readFileSync(join(dsh, 'package.json'), 'utf8')).version
if (version !== '0.3.0-rc.2') throw new Error('Harness version mismatch: ' + version)

const args = process.argv.slice(2)
const native = process.env.DIVE_NATIVE === '1' || args.includes('--native')
const tgzArg = args.find(a => !a.startsWith('-'))

const base = join(root, '.lab')
mkdirSync(base, { recursive: true })
const home = mkdtempSync(join(base, 'qa-'))
const profile = join(home, 'profiles/dive-qa')
const plugin = join(profile, 'node_modules/dshdive')
mkdirSync(plugin, { recursive: true })

if (tgzArg) {
  execFileSync('tar', ['-xzf', resolve(tgzArg), '-C', plugin, '--strip-components=1'], { windowsHide: true })
} else {
  for (const item of ['package.json', 'cordis.patch.yml', 'src', 'client.js', 'node_modules/zod']) {
    cpSync(join(root, item), join(plugin, item), { recursive: true })
  }
}

const profileJson = {
  name: 'dive-qa',
  private: true,
  dependencies: { dshdive: 'file:' + plugin.replaceAll('\\', '/') },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dshdive'], patchReload: 'live' } },
}
writeFileSync(join(profile, 'package.json'), JSON.stringify(profileJson))
writeFileSync(join(profile, 'cordis.yml'), '[]\n')

const probe = join(profile, 'node_modules/dive-qa-probe')
mkdirSync(probe)
cpSync(join(root, 'scripts/probe.mjs'), join(probe, 'index.mjs'))
writeFileSync(join(probe, 'package.json'), JSON.stringify({ name: 'dive-qa-probe', type: 'module', version: '1.0.0', main: 'index.mjs' }))

writeFileSync(
  join(profile, 'cordis.patch.yml'),
  (native
    ? '- id: ui-cua\n  config: { enabled: true, blockSystemInput: true, blockPreview: true, blockAnimations: true }\n- id: cua-windows\n  config: { agentPreset: false, blockSystemInput: true }\n'
    : '')
  + '- insert:\n    - id: dive-qa-probe\n      name: dive-qa-probe\n',
)

const allowed = [
  'PATH', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'SYSTEMDRIVE',
  'USERNAME', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
]
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.includes(key.toUpperCase())))
env.DSH_HOME = home
env.DSH_TELEMETRY_DISABLED = '1'
env.DIVE_LEASE_DIR = join(home, 'leases')
env.NO_COLOR = '1'
if (native) env.DIVE_NATIVE = '1'

const p = spawn(
  process.execPath,
  [join(dsh, 'lib/bin.js'), '--profile', 'dive-qa', '--no-open', '--host', '127.0.0.1', '--port', '0'],
  { cwd: home, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
)

let log = ''
let done = false
const redact = s => s.replace(/https?:\/\/[^\s]+/g, '[local URL]').replace(/(token|authorization|key)[=:]\S+/ig, '[redacted]')

function finish(ok, reason) {
  if (done) return
  done = true
  clearTimeout(timer)
  console.log(reason)
  if (!ok) {
    console.error(redact(log.slice(-3400)))
    process.exitCode = 1
  }
  p.stdin.end()
  if (p.exitCode === null) p.kill()
  setTimeout(() => {
    try { rmSync(home, { recursive: true, force: true }) } catch {}
  }, 500)
}

const timer = setTimeout(() => finish(false, 'Timeout during isolated Host boot'), 70000)
p.on('exit', code => finish(false, 'Unexpected Host exit ' + code))

function inspect(chunk) {
  log += chunk.toString()
  if (log.includes('DIVE_QA_ERROR')) finish(false, 'Plugin probe failed')
  if (log.includes('DIVE_QA_OK')) {
    finish(true, 'PASS · DSH ' + version + ' isolated Host, Client graph, Agent, commands, guard, locked read-only mode and projection' + (native ? ' + Windows CUA capabilities' : ''))
  }
}

p.stdout.on('data', inspect)
p.stderr.on('data', inspect)
process.on('SIGINT', () => finish(false, 'Interrupted'))
