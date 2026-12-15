import test from 'node:test'
import assert from 'node:assert/strict'
import { SnapshotGuard } from '../src/snapshot-guard.js'

const delay = ms => new Promise(r => setTimeout(r, ms))

test('SnapshotGuard serializes same-app dual-window getState reads and rejects stale window/snapshot actions', async () => {
  const guard = new SnapshotGuard()
  let concurrentTrees = 0
  let maxConcurrentTrees = 0
  const order = []

  const readWindow = (winId, waitMs, snapId) => guard.runSerialized(
    's1',
    'cua',
    { method: 'getState', params: { appHandle: 'appA', windowId: winId } },
    undefined,
    async () => {
      concurrentTrees += 1
      maxConcurrentTrees = Math.max(maxConcurrentTrees, concurrentTrees)
      order.push(`start:${winId}`)
      await delay(waitMs)
      order.push(`end:${winId}`)
      concurrentTrees -= 1
      return { isError: false, value: { windowId: winId, snapshotId: snapId } }
    },
  )

  await Promise.all([readWindow('win1', 35, 'snap-1'), readWindow('win2', 10, 'snap-2')])
  assert.equal(maxConcurrentTrees, 1)
  assert.deepEqual(order, ['start:win1', 'end:win1', 'start:win2', 'end:win2'])

  // Latest observation is win2 / snap-2. Element action targeting win1 or snap-1 MUST be rejected!
  const staleWin = guard.checkCall('s1', 'cua', { method: 'invoke', params: { appHandle: 'appA', windowId: 'win1', elementId: 'e1' } })
  assert.match(staleWin, /不一致/)

  const staleSnap = guard.checkCall('s1', 'cua', { method: 'invoke', params: { appHandle: 'appA', windowId: 'win2', snapshotId: 'snap-1' } })
  assert.match(staleSnap, /snapshotId/)

  // Matching current window & snapshotId is allowed.
  const valid = guard.checkCall('s1', 'cua', { method: 'invoke', params: { appHandle: 'appA', windowId: 'win2', snapshotId: 'snap-2' } })
  assert.equal(valid, undefined)
})

test('SnapshotGuard enforces single in-flight mutation, re-observe after invalidation, and verification', async () => {
  const guard = new SnapshotGuard()
  let activeMut = 0
  let maxMut = 0

  const doClick = (id) => guard.runSerialized(
    's1',
    'cua',
    { method: 'click', params: { appHandle: 'appA', windowId: 'win1', x: 10, y: 10 } },
    undefined,
    async () => {
      activeMut += 1
      maxMut = Math.max(maxMut, activeMut)
      await delay(20)
      activeMut -= 1
      return { isError: false, value: { id } }
    },
  )

  await guard.runSerialized('s1','cua',{method:'getState',params:{appHandle:'appA',windowId:'win1'}},undefined,
    async () => ({isError:false,value:{snapshotId:'s0',windowId:'win1'}}))
  const results = await Promise.all([doClick(1), doClick(2), doClick(3)])
  assert.equal(results.filter(r => !r.isError).length, 1)
  assert.equal(maxMut, 1)
  assert.equal(guard.metrics.maxConcurrentMutations, 1)
  assert.equal(guard.sessionState('s1').verification.status, 'pending')

  // Only an explicit confirmation for this action can certify the effect.
  await guard.runSerialized(
    's1',
    'cua',
    { method: 'getState', params: { appHandle: 'appA', windowId: 'win1' } },
    undefined,
    async () => ({ isError: false, value: { windowId: 'win1', snapshotId: 'snap-after' } }),
  )
  const v = guard.sessionState('s1').verification
  assert.equal(v.status, 'observed')
  assert.equal(guard.confirm('s1', 'old-action'), false)
  assert.equal(guard.confirm('s1', v.actionId), true)
  assert.equal(guard.sessionState('s1').verification.status, 'verified')

  // After invalidation with requireReobserve, writes are blocked until fresh getState/screenshot.
  guard.invalidateSession('s1', { requireReobserve: true })
  const blocked = guard.checkCall('s1', 'cua', { method: 'click', params: { appHandle: 'appA', windowId: 'win1', x: 5, y: 5 } })
  assert.match(blocked, /重新观察/)

  // Read-only screenshot is allowed and clears requireReobserve.
  await guard.runSerialized(
    's1',
    'cua',
    { method: 'screenshot', params: { appHandle: 'appA', windowId: 'win1' } },
    undefined,
    async () => ({ isError: false, value: { windowId: 'win1', bounds: { x: 0, y: 0, width: 400, height: 300 } } }),
  )
  assert.equal(guard.checkCall('s1', 'cua', { method: 'click', params: { appHandle: 'appA', windowId: 'win1', x: 5, y: 5 } }), undefined)

  // Stale result arriving after epoch advance is discarded.
  const slowRead = guard.runSerialized(
    's1',
    'cua',
    { method: 'getState', params: { appHandle: 'appA', windowId: 'win1' } },
    undefined,
    async () => {
      await delay(30)
      return { isError: false, value: { windowId: 'win1', snapshotId: 'late-snap' } }
    },
  )
  await delay(5)
  guard.invalidateSession('s1', { requireReobserve: true })
  await slowRead
  assert.equal(guard.sessionState('s1').lastObservation, null)
  assert.ok(guard.metrics.outOfOrderDiscarded >= 1)
})
