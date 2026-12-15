// DSHdive M0.5 / M1 Bounded Concurrency & Control-Path Benchmark (§5.7.4).
// Runs 50 warmed iterations comparing serial baseline vs bounded concurrent pipeline
// and verifies zero stale dispatches, zero unauthorized calls, and zero post-stop writes.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fold, init } from '../src/projection.js'
import { DesktopLeaseManager } from '../src/lease.js'
import { SnapshotGuard } from '../src/snapshot-guard.js'
import { SessionBrakes } from '../src/safety.js'

const WARMUP = 10
const ITERATIONS = 50

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx].toFixed(3))
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const avg = sorted.reduce((a, b) => a + b, 0) / sorted.length
  return {
    count: sorted.length,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
    avgMs: Number(avg.toFixed(3)),
  }
}

const delay = ms => new Promise(r => setTimeout(r, ms))

async function benchProjectionFold() {
  const samples = []
  for (let i = 0; i < WARMUP + ITERATIONS; i++) {
    const t0 = performance.now()
    let state = init()
    for (let step = 0; step < 20; step++) {
      const seq = step * 2 + 1
      state = fold(state, { seq, time: 1000 + seq, type: 'tool/call', data: { name: 'cua', callId: `c${step}`, arguments: { method: step % 2 === 0 ? 'getState' : 'click' } } })
      state = fold(state, { seq: seq + 1, time: 1000 + seq + 12, type: 'tool/result', data: { message: { toolCallId: `c${step}`, isError: false, content: [] } } })
    }
    const dt = performance.now() - t0
    if (i >= WARMUP) samples.push(dt)
  }
  return stats(samples)
}

async function benchSerialVsPipeline() {
  const serialSamples = []
  const pipeSamples = []
  const guard = new SnapshotGuard()

  // Simulate 1 task = observe(appA: 8ms) + observe(appB: 8ms) + local diff/crop(6ms) + mutation(5ms)
  for (let i = 0; i < WARMUP + ITERATIONS; i++) {
    const t0 = performance.now()
    await delay(8)
    await delay(8)
    await delay(6)
    await delay(5)
    const dtSerial = performance.now() - t0
    if (i >= WARMUP) serialSamples.push(dtSerial)

    const t1 = performance.now()
    // Bounded pipeline: independent appA & appB observations + local image diff overlap, mutation stays strictly single-lane.
    await Promise.all([
      guard.runSerialized('s1', 'cua', { method: 'getState', params: { appHandle: 'appA', windowId: 'w1' } }, undefined, async () => { await delay(8); return { isError: false, value: { windowId: 'w1', snapshotId: `a-${i}` } } }),
      guard.runSerialized('s1', 'cua', { method: 'getState', params: { appHandle: 'appB', windowId: 'w2' } }, undefined, async () => { await delay(8); return { isError: false, value: { windowId: 'w2', snapshotId: `b-${i}` } } }),
      delay(6),
    ])
    const outcome = await guard.runSerialized('s1', 'cua', { method: 'click', params: { appHandle: 'appA', windowId: 'w1', x: 1, y: 1 } }, undefined, async () => { await delay(5); return { isError: false, value: {} } })
    if (outcome.isError) throw Error(outcome.error.message)
    guard.invalidateSession('s1', {newRun:true, requireReobserve:true})
    const dtPipe = performance.now() - t1
    if (i >= WARMUP) pipeSamples.push(dtPipe)
  }
  guard.dispose()
  return { serial: stats(serialSamples), boundedPipeline: stats(pipeSamples) }
}

async function benchControlStopAndLease() {
  const dir = mkdtempSync(join(tmpdir(), 'dshdive-bench-'))
  const leases = new DesktopLeaseManager({ desktopId: 'bench:desktop', leaseDir: dir })
  const agent = {
    id: 'bench-agent',
    session: { id: 'bench-agent' },
    status: 'idle',
    cancel() { this.status = 'idle' },
    whenIdle: async () => {},
    inject() {},
  }
  const brakes = new SessionBrakes({ get: () => undefined, agents: { list: () => [agent] } }, {
    leases,
    globalStop: { status: () => ({ available: true, hotkey: 'Ctrl+Alt+Esc', reason: 'ready' }) },
  })

  const stopGateSamples = []
  const leaseSamples = []
  let staleDispatched = 0
  let postStopWrites = 0
  let unauthorizedCalls = 0

  try {
    for (let i = 0; i < WARMUP + ITERATIONS; i++) {
      const l0 = performance.now()
      const acq = await leases.acquire({ sessionId: 'bench-agent', runId: `r-${i}`, epoch: i + 1 })
      if (!acq.ok) throw new Error('Lease acquire failed in bench')
      await leases.release({ sessionId: 'bench-agent' })
      const ldt = performance.now() - l0
      if (i >= WARMUP) leaseSamples.push(ldt)

      // Measure synchronous stop gate closure latency + verify 0 post-stop writes.
      await brakes.dispatch({ agent, name:'cua', arguments:{method:'getCapabilities'} }, async () => ({isError:false}))
      const t0 = performance.now()
      const p = brakes.emergencyStopAll('bench-stop')
      const blocked = brakes.check({ agent, name: 'cua', arguments: { method: 'click', params: {} } })
      const gateDt = performance.now() - t0
      if (!blocked) postStopWrites += 1

      // Attempt late dispatch after stop.
      const res = await brakes.dispatch(
        { agent, name: 'cua', arguments: { method: 'click', params: {} }, signal: new AbortController().signal },
        async () => { postStopWrites += 1; return { isError: false } },
      )
      if (!res.isError) staleDispatched += 1
      await p
      await brakes.command(agent, 'resume')
      // Verify re-observe enforcement (write without fresh observation must be blocked).
      if (!brakes.check({ agent, name: 'cua', arguments: { method: 'click', params: {} } })) {
        unauthorizedCalls += 1
      }
      await brakes.dispatch(
        { agent, name: 'cua', arguments: { method: 'getState', params: { appHandle: 'a', windowId: 'w' } }, signal: new AbortController().signal },
        async () => ({ isError: false, value: { windowId: 'w', snapshotId: `s-${i}` } }),
      )
      if (i >= WARMUP) stopGateSamples.push(gateDt)
    }
  } finally {
    await brakes.dispose()
    rmSync(dir, { recursive: true, force: true })
  }

  return {
    stopGateClosure: stats(stopGateSamples),
    leaseAcquireRelease: stats(leaseSamples),
    safetyGates: { staleDispatched, postStopWrites, unauthorizedCalls },
  }
}

const projectionStats = await benchProjectionFold()
const pipelineStats = await benchSerialVsPipeline()
const controlStats = await benchControlStopAndLease()

const report = {
  workload: 'simulated delays; no model or desktop throughput claims',
  iterations: ITERATIONS,
  warmup: WARMUP,
  projectionFold20Steps: projectionStats,
  serialBaseline: pipelineStats.serial,
  boundedPipeline: pipelineStats.boundedPipeline,
  stopGateClosure: controlStats.stopGateClosure,
  leaseAcquireRelease: controlStats.leaseAcquireRelease,
  safetyGates: controlStats.safetyGates,
}

console.log(JSON.stringify(report, null, 2))
if (report.safetyGates.staleDispatched !== 0 || report.safetyGates.postStopWrites !== 0 || report.safetyGates.unauthorizedCalls !== 0) {
  console.error('BENCH SAFETY GATE FAILED')
  process.exitCode = 1
}
