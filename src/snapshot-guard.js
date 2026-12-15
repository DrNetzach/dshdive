// Bounded concurrency, per-appHandle AX tree serialization, single in-flight desktop mutation,
// snapshot revision consistency, and post-action verification tracking.
import { randomUUID } from 'node:crypto'

export const READ_ONLY_CUA_METHODS = new Set([
  'getCapabilities',
  'listApps',
  'findApps',
  'listWindows',
  'getState',
  'screenshot',
  'getActionSchema',
  'listActions',
])

export const TREE_SERIALIZED_METHODS = new Set([
  'getState',
  'invoke',
  'performAction',
  'selectText',
  'setValue',
  'listActions',
  'getActionSchema',
])

export const ELEMENT_DEPENDENT_METHODS = new Set([
  'invoke',
  'performAction',
  'selectText',
  'setValue',
])

// Every CUA method that can mutate window/app/desktop state, launch/focus a window,
// or dispatch input. `getApp` is included because stock DSH `getApp` may launch an exited app.
export const MUTATING_CUA_METHODS = new Set([
  'getApp',
  'launchApp',
  'activate',
  'show',
  'performAction',
  'invoke',
  'selectText',
  'setValue',
  'mouseMove',
  'click',
  'scroll',
  'drag',
  'toggleMouse',
  'typeText',
  'paste',
  'pressKey',
  'sendKeyEvent',
])

export function parseCuaArguments(raw) {
  let obj = raw
  if (typeof obj === 'string') {
    if (obj.length > 131_072) return { method: 'other', params: {} }
    try {
      obj = JSON.parse(obj)
    } catch {
      return { method: 'other', params: {} }
    }
  }
  if (!obj || typeof obj !== 'object') return { method: 'other', params: {} }
  const method = typeof obj.method === 'string' ? obj.method : 'other'
  const params = obj.params && typeof obj.params === 'object' ? obj.params : {}
  return { method, params }
}

export function isMutatingToolCall(toolName, rawArgs) {
  if (toolName === 'cua_run_code') return true
  if (toolName !== 'cua') return false
  const { method } = parseCuaArguments(rawArgs)
  return !READ_ONLY_CUA_METHODS.has(method)
}

class AsyncMutex {
  #tail = Promise.resolve()
  #active = 0
  #maxObserved = 0

  get active() { return this.#active }
  get maxObserved() { return this.#maxObserved }

  async run(signal, fn) {
    signal?.throwIfAborted()
    let release
    const next = new Promise(resolve => { release = resolve })
    const prev = this.#tail
    this.#tail = prev.then(() => next, () => next)
    let entered = false
    try {
      await raceAbort(prev, signal)
      signal?.throwIfAborted()
      entered = true
      this.#active += 1
      if (this.#active > this.#maxObserved) this.#maxObserved = this.#active
      return await fn()
    } finally {
      if (entered) this.#active -= 1
      release()
    }
  }
}

function raceAbort(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      v => { signal.removeEventListener('abort', onAbort); resolve(v) },
      e => { signal.removeEventListener('abort', onAbort); reject(e) },
    )
  })
}

function abortError(signal) {
  const err = new Error(typeof signal.reason === 'string' ? signal.reason : signal.reason?.message || 'Aborted')
  err.name = 'AbortError'
  return err
}

function sameBounds(a, b) {
  if (!a || !b) return true
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

export class SnapshotGuard {
  #appLocks = new Map()
  #mutationMutex = new AsyncMutex()
  #observations = new Map()
  #sequence = 0
  #sessions = new Map()
  #metrics = {
    staleRejected: 0,
    outOfOrderDiscarded: 0,
    treeSerialized: 0,
    mutationsSerialized: 0,
    reobserveBlocked: 0,
    reobservedCount: 0,
    verifiedCount: 0,
  }

  get metrics() {
    return {
      ...this.#metrics,
      maxConcurrentMutations: this.#mutationMutex.maxObserved,
      activeMutations: this.#mutationMutex.active,
    }
  }

  #session(sessionId) {
    let s = this.#sessions.get(sessionId)
    if (!s) {
      s = {
        runId: randomUUID().slice(0, 12),
        epoch: 1,
        requireReobserve: false,
        lastWrite: 0,
        bound: null,
        lastObservation: null,
        verification: { status: 'idle', method: null, windowId: null, at: 0 },
        lastTarget: null,
      }
      this.#sessions.set(sessionId, s)
    }
    return s
  }

  sessionState(sessionId) {
    const s = this.#session(sessionId)
    return {
      runId: s.runId,
      epoch: s.epoch,
      requireReobserve: s.requireReobserve,
      lastObservation: s.lastObservation ? { ...s.lastObservation } : null,
      verification: { ...s.verification },
      lastTarget: s.lastTarget ? { ...s.lastTarget } : null,
    }
  }

  invalidateSession(sessionId, { requireReobserve = false, newRun = false } = {}) {
    const s = this.#session(sessionId)
    s.epoch += 1
    if (newRun) s.runId = randomUUID().slice(0, 12)
    if (requireReobserve) s.requireReobserve = true
    s.lastObservation = null
    s.bound = null
    s.lastTarget = null
    s.verification = { status: 'idle' }
    for (const key of [...this.#observations.keys()]) {
      if (key.startsWith(this.#obsKey(sessionId,''))) this.#observations.delete(key)
    }
    return s.epoch
  }

  recordTarget(sessionId, { appName, appId, windowId } = {}) {
    const s = this.#session(sessionId)
    const cleanName = typeof appName === 'string' ? appName.replace(/[\r\n\t]/g, ' ').trim().slice(0, 64) : ''
    const cleanWindow = typeof windowId === 'string' ? windowId.slice(0, 48) : ''
    if (!cleanName && !cleanWindow) return
    const prev = s.lastTarget
    // Target app switch invalidates stale tree observations.
    if (prev && appId && prev.appId && prev.appId !== appId) {
      s.lastObservation = null
    }
    s.lastTarget = {
      appName: cleanName || prev?.appName || '',
      appId: appId || prev?.appId || '',
      windowId: cleanWindow || prev?.windowId || '',
      at: Date.now(),
    }
  }

  choices(sessionId) {
    const s = this.#sessions.get(sessionId)
    if (!s) return []
    const list = []
    for (const [key, obs] of this.#observations) {
      if (!key.startsWith(this.#obsKey(sessionId,'')) || obs.epoch !== s.epoch || obs.startedAt <= s.lastWrite) continue
      const label = s.lastTarget?.windowId === obs.windowId ? s.lastTarget.appName : ''
      list.push({id:obs.observationId, label:(label || '已观察窗口')+' · '+obs.windowId.slice(-12),
        selected:s.bound?.appHandle === obs.appHandle && s.bound?.windowId === obs.windowId})
    }
    return list.slice(-12)
  }

  bind(sessionId, observationId) {
    const s = this.#session(sessionId)
    if (!['idle','verified'].includes(s.verification.status)) return false
    if (observationId === 'clear') { s.bound = null; return true }
    if (!this.choices(sessionId).some(c=>c.id===observationId)) return false
    for (const [key, obs] of this.#observations) {
      if (key.startsWith(this.#obsKey(sessionId,'')) && obs.observationId === observationId) {
        s.bound = {appHandle:obs.appHandle,windowId:obs.windowId}
        return true
      }
    }
    return false
  }

  #obsKey(sessionId, appHandle) {
    return `${sessionId.length}:${sessionId}:${appHandle}`
  }

  #appLock(sessionId, appHandle) {
    const key = this.#obsKey(sessionId, appHandle)
    let lock = this.#appLocks.get(key)
    if (!lock) {
      lock = new AsyncMutex()
      this.#appLocks.set(key, lock)
    }
    return lock
  }

  /**
   * Synchronous pre-dispatch check for snapshot consistency and re-observation rules.
   * Returns a denial reason string if blocked, or undefined if allowed.
   */
  checkCall(sessionId, toolName, rawArgs, expectedEpoch) {
    const s = this.#session(sessionId)
    if (expectedEpoch !== undefined && expectedEpoch !== s.epoch) {
      this.#metrics.staleRejected += 1
      return 'DSHdive · 控制代次已变更，已丢弃过期调用，请重新观察当前窗口。'
    }
    if (toolName === 'cua_run_code') {
      if (s.requireReobserve) {
        this.#metrics.reobserveBlocked += 1
        return 'DSHdive · 恢复或打断后请先使用只读观察（getState/screenshot）确认桌面现状，再执行程序。'
      }
      return undefined
    }
    if (toolName !== 'cua') return undefined
    const { method, params } = parseCuaArguments(rawArgs)
    if (s.bound && !['getCapabilities','findApps','listApps'].includes(method)) {
      if (s.bound.appHandle !== params.appHandle || (params.windowId && s.bound.windowId !== params.windowId)
        || (['screenshot','getState'].includes(method) && params.windowId !== s.bound.windowId)) {
        return 'DSHdive · 当前会话已绑定其他目标，须先解除绑定。'
      }
    }
    if (READ_ONLY_CUA_METHODS.has(method)) return
    if (!MUTATING_CUA_METHODS.has(method)) return 'DSHdive · 未知桌面操作，已阻止。'
    if (s.verification.status === 'unknown') return 'DSHdive · 上次结果未知，请停止并核对后恢复。'
    if (['pending', 'observed'].includes(s.verification.status)) {
      return 'DSHdive · 上一步尚待验证，请重新观察同一窗口并确认效果。'
    }
    if (method === 'getApp') return
    const obs = this.#observations.get(this.#obsKey(sessionId, params.appHandle))
    if (obs && params.windowId && obs.windowId !== params.windowId) {
      this.#metrics.staleRejected++
      return 'DSHdive · 窗口与最新快照不一致，请重新观察。'
    }
    if (!obs || !obs.windowId || !params.appHandle || obs.epoch !== s.epoch || obs.startedAt <= s.lastWrite) {
      this.#metrics.reobserveBlocked++
      return 'DSHdive · 必须先重新观察目标应用窗口（getState 或 screenshot）。'
    }
    if (params.snapshotId !== undefined && params.snapshotId !== obs.snapshotId) {
      this.#metrics.staleRejected++
      return 'DSHdive · snapshotId 已过期，请重新观察。'
    }
    if (params.treeRevision !== undefined && params.treeRevision !== obs.treeRevision) {
      this.#metrics.staleRejected++
      return 'DSHdive · treeRevision 已过期，请重新观察。'
    }
    if ((params.elementId !== undefined || ELEMENT_DEPENDENT_METHODS.has(method)) &&
        (!obs.snapshotId || params.snapshotId !== obs.snapshotId)) {
      return 'DSHdive · 缺少当前元素的 snapshotId，请重新读取控件树。'
    }
    if (!params.windowId && !params.snapshotId) return 'DSHdive · 请显式指定目标窗口。'
  }

  confirm(sessionId, actionId) {
    const s = this.#session(sessionId)
    const v = s.verification
    if (v.status !== 'observed' || v.actionId !== actionId || v.epoch !== s.epoch || v.runId !== s.runId) return false
    s.verification = { ...v, status: 'verified', verifiedAt: Date.now() }
    this.#metrics.verifiedCount++
    return true
  }

  /**
   * Execute a CUA call inside the appropriate bounded concurrency slot:
   * - `getState` and element actions serialize per `(sessionId, appHandle)` to prevent native snapshotId clobbering.
   * - Mutating actions serialize on the single desktop mutation slot (max 1 in-flight mutation).
   */
  async runSerialized(sessionId, toolName, rawArgs, signal, fn) {
    const s = this.#session(sessionId)
    const startEpoch = s.epoch
    const { method, params } = toolName === 'cua' ? parseCuaArguments(rawArgs) : { method: toolName, params: {} }
    const appHandle = typeof params.appHandle === 'string' ? params.appHandle : null
    const windowId = typeof params.windowId === 'string' ? params.windowId : null
    const needsTreeLock = toolName === 'cua' && appHandle && (TREE_SERIALIZED_METHODS.has(method) || MUTATING_CUA_METHODS.has(method))
    const needsMutationLock = toolName === 'cua_run_code' || (toolName === 'cua' && MUTATING_CUA_METHODS.has(method))

    const obsSeq = ++this.#sequence
    const runCore = async () => {
      // Re-verify epoch after waiting in queue!
      if (s.epoch !== startEpoch) {
        this.#metrics.staleRejected += 1
        return {
          isError: true,
          error: { message: 'DSHdive · 排队期间控制代次已失效，已取消本次过期操作。' },
          content: [{ type: 'text', text: 'DSHdive · 排队期间控制代次已失效，已取消本次过期操作。' }],
        }
      }
      const denial = this.checkCall(sessionId, toolName, rawArgs, startEpoch)
      if (denial) {
        return { isError: true, error: { message: denial }, content: [{ type: 'text', text: denial }] }
      }
      let result
      try { result = await fn() }
      catch (error) {
        if (needsMutationLock && s.epoch === startEpoch) s.verification = { status: 'unknown' }
        throw error
      }
      if (this.#sessions.get(sessionId) !== s || startEpoch !== s.epoch || obsSeq <= s.lastWrite ||
          this.#afterResult(sessionId, toolName, method, appHandle, windowId, startEpoch, obsSeq, result) === false) {
        this.#metrics.outOfOrderDiscarded++
        return { isError: true, error: { message: 'DSHdive · 已丢弃迟到或不匹配的结果。' }, content: [] }
      }
      return result
    }

    const withTree = () => {
      if (!needsTreeLock) return runCore()
      this.#metrics.treeSerialized += 1
      return this.#appLock(sessionId, appHandle).run(signal, runCore)
    }

    if (needsMutationLock) {
      this.#metrics.mutationsSerialized += 1
      return this.#mutationMutex.run(signal, withTree)
    }
    return withTree()
  }

  #afterResult(sessionId, toolName, method, appHandle, windowId, startEpoch, startedAt, result) {
    const s = this.#session(sessionId)
    // Discard out-of-order / stale results from superseded epochs.
    if (s.epoch !== startEpoch) {
      this.#metrics.outOfOrderDiscarded += 1
      return
    }
    const isError = result?.isError === true
    if (toolName === 'cua' && (method === 'getState' || method === 'screenshot') && !isError) {
      const value = result?.value && typeof result.value === 'object' ? result.value : null
      const resolvedWindow = (typeof value?.windowId === 'string' && value.windowId) || windowId || ''
      const snapshotId = typeof value?.snapshotId === 'string' ? value.snapshotId : undefined
      const bounds = value?.bounds ?? (Array.isArray(value?.windows) ? value.windows.find(w=>w.windowId===resolvedWindow)?.bounds : undefined)
      const key = appHandle ? this.#obsKey(sessionId, appHandle) : null
      const prev = key ? this.#observations.get(key) : null

      // Reject out-of-order completion older than an already committed observation for this appHandle.
      if (result?.isError !== false || (value?.appHandle && value.appHandle !== appHandle) || !key || !resolvedWindow || (windowId && windowId !== resolvedWindow)
        || (prev && startedAt < prev.startedAt) || (method === 'getState' && !snapshotId)
        || (method === 'screenshot' && !bounds && !result?.content?.some(b => b.type === 'image' && b.attachment))) return false

      const layoutChanged = prev && (prev.windowId !== resolvedWindow || !sameBounds(prev.bounds, bounds))
      const nextRev = (prev?.treeRevision ?? 0) + (method === 'getState' || layoutChanged ? 1 : 0)
      const obs = {
        observationId: `obs-${randomUUID().slice(0, 8)}`,
        appHandle: appHandle || '',
        windowId: resolvedWindow,
        treeRevision: nextRev,
        snapshotId: method === 'getState' ? snapshotId : (layoutChanged || prev?.startedAt <= s.lastWrite ? undefined : prev?.snapshotId),
        bounds: bounds ?? prev?.bounds,
        method,
        epoch: startEpoch,
        startedAt,
        at: Date.now(),
      }
      if (key) this.#observations.set(key, obs)
      s.lastObservation = obs
      s.requireReobserve = false

      const v = s.verification
      if (['pending', 'observed'].includes(v.status) && v.epoch === startEpoch && v.runId === s.runId
        && v.appHandle === appHandle && v.windowId === resolvedWindow && startedAt > v.completed) {
        s.verification = { ...v, status: 'observed', observationId: obs.observationId }
        this.#metrics.reobservedCount++
      }
      return
    }

    if (toolName === 'cua' && method === 'getApp' && !isError) {
      // May have launched the app. Invalidate any pre-launch coordinates.
      s.lastWrite = ++this.#sequence
      s.lastObservation = null
    }
    if (toolName === 'cua' && MUTATING_CUA_METHODS.has(method) && method !== 'getApp') {
      s.lastWrite = ++this.#sequence
      const target = this.#observations.get(this.#obsKey(sessionId, appHandle))
      s.verification = { status: isError || result?.isError !== false ? 'unknown' : 'pending',
        actionId: randomUUID(), method, appHandle, windowId: windowId || target?.windowId,
        epoch: startEpoch, runId: s.runId, completed: s.lastWrite, at: Date.now() }
    }
  }

  dropSession(sessionId) {
    this.#sessions.delete(sessionId)
    for (const key of [...this.#observations.keys()]) {
      if (key.startsWith(this.#obsKey(sessionId,''))) this.#observations.delete(key)
    }
    for (const key of [...this.#appLocks.keys()]) {
      if (key.startsWith(this.#obsKey(sessionId,''))) this.#appLocks.delete(key)
    }
  }

  dispose() {
    this.#sessions.clear()
    this.#observations.clear()
    this.#appLocks.clear()
  }
}
