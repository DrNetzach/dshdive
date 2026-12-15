import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { DesktopLeaseManager } from '../src/lease.js'

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'dshdive-lease-test-'))
}

test('DesktopLeaseManager enforces single-session exclusion, fencing epochs, and TTL expiry', async () => {
  const dir = makeTempDir()
  let clock = 10_000
  const mgr = new DesktopLeaseManager({
    desktopId: 'win32:test-desktop',
    hostId: 'host-1',
    leaseDir: dir,
    ttlMs: 2000,
    now: () => clock,
  })
  try {
    const a1 = await mgr.acquire({ sessionId: 'sess-A', runId: 'run-1', epoch: 2 })
    assert.equal(a1.ok, true)
    assert.equal(mgr.inspect('sess-A').state, 'owned')
    assert.equal(mgr.inspect('sess-B').state, 'other-session')

    // Another session on the same host is denied while A's lease is live.
    const b1 = await mgr.acquire({ sessionId: 'sess-B', runId: 'run-2', epoch: 1 })
    assert.equal(b1.ok, false)
    assert.equal(b1.reason, 'DESKTOP_LEASE_HELD')

    // Stale fencing epoch from the same session is rejected.
    const stale = await mgr.acquire({ sessionId: 'sess-A', runId: 'run-1', epoch: 1 })
    assert.equal(stale.ok, false)
    assert.equal(stale.reason, 'STALE_LEASE_EPOCH')

    // Verify succeeds for active owner and rejects wrong epoch/run.
    assert.equal((await mgr.verify({ sessionId: 'sess-A', runId: 'run-1', epoch: 2 })).ok, true)
    assert.equal((await mgr.verify({ sessionId: 'sess-A', runId: 'run-1', epoch: 1 })).ok, false)

    // After TTL expiry, Session B legitimately takes over and old holder A fails verification.
    clock += 2500
    const b2 = await mgr.acquire({ sessionId: 'sess-B', runId: 'run-2', epoch: 1 })
    assert.equal(b2.ok, true)
    assert.equal((await mgr.verify({ sessionId: 'sess-A', runId: 'run-1', epoch: 2 })).ok, false)

    await mgr.release({ sessionId: 'sess-B' })
    assert.equal(mgr.inspect('sess-B').state, 'free')
  } finally {
    mgr.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DesktopLeaseManager enforces cross-process mutual exclusion and dead-PID takeover', async () => {
  const dir = makeTempDir()
  const leaseModuleUrl = new URL('../src/lease.js', import.meta.url).href

  const runWorker = (code) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, DIVE_LEASE_DIR: dir },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let out = ''
    let err = ''
    p.stdout.on('data', d => { out += d.toString() })
    p.stderr.on('data', d => { err += d.toString() })
    p.on('error', reject)
    p.on('exit', status => resolve({ status, out: out.trim(), err: err.trim(), pid: p.pid }))
  })

  try {
    // Spawn holder process 1 that acquires lease and stays alive until stdin closes.
    const holder = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import { DesktopLeaseManager } from ${JSON.stringify(leaseModuleUrl)};
        const m = new DesktopLeaseManager({ desktopId: 'win32:xproc', hostId: 'host-P1', leaseDir: process.env.DIVE_LEASE_DIR, ttlMs: 10000 });
        const r = await m.acquire({ sessionId: 'S1', runId: 'R1', epoch: 1 });
        console.log(JSON.stringify({ ok: r.ok, pid: process.pid }));
        process.stdin.resume();
        process.stdin.on('end', () => { /* exit WITHOUT releasing to test dead-PID takeover */ process.exit(0); });
        `,
      ],
      { env: { ...process.env, DIVE_LEASE_DIR: dir }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    )

    await new Promise((resolve, reject) => {
      let buf = ''
      holder.stdout.on('data', d => {
        buf += d.toString()
        if (buf.includes('\n')) {
          const parsed = JSON.parse(buf.trim())
          assert.equal(parsed.ok, true)
          resolve()
        }
      })
      holder.on('error', reject)
    })

    // Contender process 2 must be denied while holder process 1 is alive.
    const contender1 = await runWorker(`
      import { DesktopLeaseManager } from ${JSON.stringify(leaseModuleUrl)};
      const m = new DesktopLeaseManager({ desktopId: 'win32:xproc', hostId: 'host-P2', leaseDir: process.env.DIVE_LEASE_DIR, ttlMs: 10000 });
      const r = await m.acquire({ sessionId: 'S2', runId: 'R2', epoch: 1 });
      const info = m.inspect('S2');
      console.log(JSON.stringify({ ok: r.ok, reason: r.reason, state: info.state }));
      m.dispose();
    `)
    assert.equal(contender1.status, 0, contender1.err)
    const c1 = JSON.parse(contender1.out)
    assert.equal(c1.ok, false)
    assert.equal(c1.reason, 'DESKTOP_LEASE_HELD')
    assert.equal(c1.state, 'other-host')

    // Terminate holder process 1 WITHOUT calling release() (simulating crash).
    const exited = new Promise(resolve => holder.once('exit', resolve))
    holder.stdin.end()
    await exited

    // Contender process 3 must immediately reclaim the dead holder's lease!
    const contender2 = await runWorker(`
      import { DesktopLeaseManager } from ${JSON.stringify(leaseModuleUrl)};
      const m = new DesktopLeaseManager({ desktopId: 'win32:xproc', hostId: 'host-P3', leaseDir: process.env.DIVE_LEASE_DIR, ttlMs: 10000 });
      const r = await m.acquire({ sessionId: 'S3', runId: 'R3', epoch: 1 });
      console.log(JSON.stringify({ ok: r.ok, reason: r.reason }));
      m.dispose();
    `)
    assert.equal(contender2.status, 0, contender2.err)
    const c2 = JSON.parse(contender2.out)
    assert.equal(c2.ok, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
