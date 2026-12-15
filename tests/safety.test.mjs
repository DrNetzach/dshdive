import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionBrakes } from '../src/safety.js'
import { DesktopLeaseManager } from '../src/lease.js'

const delay = ms => new Promise(r => setTimeout(r, ms))

function fakeAgent(id = 'sess-1') {
  const injected = []
  const followups = []
  const agent = {
    id,
    session: { id },
    status: 'idle',
    cancelled: 0,
    cancel() {
      this.cancelled += 1
      this.status = 'idle'
    },
    whenIdle: async () => {},
    inject(msg) { injected.push(msg) },
    followup(msg) { followups.push(msg) },
    injected,
    followups,
  }
  return agent
}

function fakeCtx(overrides = {}) {
  const services = new Map(Object.entries(overrides))
  return { get: k => services.get(k) }
}

test('SessionBrakes degrades to read-only when globalStop is unavailable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshdive-safety-'))
  const leases = new DesktopLeaseManager({ desktopId: 'test:ro', leaseDir: dir })
  const brakes = new SessionBrakes(fakeCtx(), {
    leases,
    globalStop: { status: () => ({ available: false, hotkey: null, reason: 'disabled-by-config' }) },
  })
  const agent = fakeAgent('s-ro')
  try {
    assert.equal(brakes.mode(), 'readonly')
    // Read-only CUA method is allowed.
    assert.equal(brakes.check({ agent, name: 'cua', arguments: { method: 'getState', params: {} } }), undefined)
    // Mutating CUA method and cua_run_code are blocked.
    assert.match(brakes.check({ agent, name: 'cua', arguments: { method: 'click', params: {} } }), /只读/)
    assert.match(brakes.check({ agent, name: 'cua_run_code', arguments: {} }), /只读/)
  } finally {
    await brakes.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SessionBrakes blocks post-approval revocation, PTC nested calls, takeover, and requires re-observe on resume', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshdive-safety-'))
  const leases = new DesktopLeaseManager({ desktopId: 'test:ctrl', leaseDir: dir })
  let releasedInputs = 0
  const ctx = fakeCtx({
    cuaAccess: { applications: async () => ({ allowedApps: [{ name: 'Fixture A' }], blockedApps: [] }) },
    cuaPrograms: { releaseInputs: async () => { releasedInputs += 1 } },
  })
  const brakes = new SessionBrakes(ctx, {
    leases,
    globalStop: { status: () => ({ available: true, hotkey: 'Ctrl+Alt+Esc', reason: 'ready' }) },
  })
  const agent = fakeAgent('s-ctrl')
  try {
    assert.equal(brakes.mode(), 'controlled')

    // Nested PTC sub-call inside cua_run_code executes without deadlocking!
    await brakes.dispatch({ agent, name:'cua', arguments:{ method:'getState', params:{appHandle:'a1',windowId:'w1'} } },
      async () => ({isError:false, value:{windowId:'w1',snapshotId:'s1'}}))
    let nestedDispatched = 0
    const outerRes = await brakes.dispatch(
      { agent, name: 'cua_run_code', arguments: { code: 'await cua.click()' }, signal: new AbortController().signal },
      async () => {
        const inner = await brakes.dispatch(
          { agent, name: 'cua', parent: { callId: 'outer' }, arguments: { method: 'click', params: { appHandle: 'a1', windowId: 'w1', x: 5, y: 5 } }, signal: new AbortController().signal },
          async () => {
            nestedDispatched += 1
            return { isError: false, value: { ok: true } }
          },
        )
        assert.equal(inner.isError, false)
        return { isError: false, value: { done: true } }
      },
    )
    assert.equal(outerRes.isError, false)
    assert.equal(nestedDispatched, 1)

    // Takeover cancels agent, releases inputs & lease, blocks both direct and nested PTC calls.
    const take = await brakes.command(agent, 'takeover')
    assert.equal(take.kind, 'success')
    assert.equal(brakes.diveState(agent), 'MANUAL_CONTROL')
    assert.equal(releasedInputs, 1)
    assert.equal(leases.inspect('s-ctrl').state, 'free')

    // Post-approval revocation: even if approval resolved, check() and dispatch() both block with 0 native dispatches.
    let lateDispatched = 0
    assert.match(brakes.check({ agent, name: 'cua', parent: { callId: 'outer' }, arguments: { method: 'click', params: {} } }), /MANUAL_CONTROL/)
    const blocked = await brakes.dispatch(
      { agent, name: 'cua', parent: { callId: 'outer' }, arguments: { method: 'click', params: {} }, signal: new AbortController().signal },
      async () => { lateDispatched += 1; return { isError: false } },
    )
    assert.equal(blocked.isError, true)
    assert.equal(lateDispatched, 0)

    // Explicit resume injects re-observe notice and blocks immediate writes until fresh getState/screenshot.
    const resumed = await brakes.command(agent, 'resume')
    assert.equal(resumed.kind, 'success')
    assert.equal(brakes.diveState(agent), 'IDLE')
    assert.equal(agent.injected.length, 1)
    assert.match(brakes.check({ agent, name: 'cua', arguments: { method: 'click', params: { appHandle: 'a1', windowId: 'w1' } } }), /重新观察/)

    // Fresh getState clears re-observe gate.
    await brakes.dispatch(
      { agent, name: 'cua', arguments: { method: 'getState', params: { appHandle: 'a1', windowId: 'w1' } }, signal: new AbortController().signal },
      async () => ({ isError: false, value: { windowId: 'w1', snapshotId: 'snap-fresh' } }),
    )
    assert.equal(brakes.check({ agent, name: 'cua', arguments: { method: 'click', params: { appHandle: 'a1', windowId: 'w1' } } }), undefined)

    // Inspect apps returns desensitized app names.
    const apps = await brakes.command(agent, 'inspect-apps')
    assert.equal(apps.kind, 'success')
    assert.match(apps.text, /Fixture A/)
  } finally {
    await brakes.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SessionBrakes freezes on unknown stop settlement, supports safe steer, disconnect, and emergencyStopAll', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshdive-safety-'))
  const leases = new DesktopLeaseManager({ desktopId: 'test:edge', leaseDir: dir })
  let failCleanup = true
  const ctx = fakeCtx({
    cuaPrograms: {
      releaseInputs: async () => {
        if (failCleanup) throw new Error('INPUT_CLEANUP_UNCONFIRMED')
      },
    },
  })
  const brakes = new SessionBrakes(ctx, {
    leases,
    timeout: 500,
    globalStop: { status: () => ({ available: true, hotkey: 'Ctrl+Alt+Esc', reason: 'ready' }) },
  })
  const agent = fakeAgent('s-edge')
  try {
    // Failed held-input cleanup freezes all CUA writes as uncertain (FAILED).
    const badStop = await brakes.command(agent, 'stop')
    assert.equal(badStop.kind, 'error')
    assert.equal(brakes.diveState(agent), 'FAILED')
    assert.match(brakes.check({ agent, name: 'cua', arguments: { method: 'getState', params: {} } }), /冻结/)

    // Normal resume refused while uncertain; explicit --force resumes cleanly.
    const refuseResume = await brakes.command(agent, 'resume')
    assert.equal(refuseResume.kind, 'error')
    const forceResume = await brakes.command(agent, 'resume', '--force')
    assert.equal(forceResume.kind, 'success')
    assert.equal(brakes.diveState(agent), 'IDLE')

    // Safe steering: saves instruction, interrupts running agent, settles cleanup, submits saved instruction.
    failCleanup = false
    agent.status = 'running'
    const steered = await brakes.command(agent, 'steer', '不要点击确定，改为关闭弹窗')
    assert.equal(steered.kind, 'success')
    assert.equal(agent.followups.length, 1)
    assert.equal(agent.followups[0].content[0].text, '不要点击确定，改为关闭弹窗')

    // Client disconnect pauses and revokes lease; emergencyStopAll aborts active in-flight calls synchronously.
    let aborted = false
    const inFlight = brakes.dispatch(
      { agent, name: 'cua', arguments: { method: 'getState', params: { appHandle: 'a1', windowId: 'w1' } }, signal: new AbortController().signal },
      async () => {
        await delay(200)
        return { isError: false, value: {} }
      },
    )
    await delay(10)
    // Check emergencyStopAll synchronously flips gate BEFORE awaiting.
    const stopPromise = brakes.emergencyStopAll('global-hotkey')
    assert.equal(brakes.check({ agent, name: 'cua', arguments: { method: 'click', params: {} } }) !== undefined, true)
    const res = await inFlight
    if (res.isError) aborted = true
    await stopPromise
    assert.equal(aborted, true)
    assert.equal(leases.inspect('s-edge').state, 'free')

    // Re-enable and verify onClientDisconnect pauses without auto-resume.
    await brakes.command(agent, 'resume')
    await brakes.onClientDisconnect('s-edge')
    assert.equal(brakes.diveState(agent), 'PAUSED')
  } finally {
    await brakes.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
