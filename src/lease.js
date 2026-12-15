// Cross-process and cross-session single-controller Desktop Lease Manager.
// Coordinates managed DSHdive Host instances on the same Windows interactive desktop
// using exclusive lockfiles, atomic rename commits, TTL expiry, dead-PID takeover,
// and monotonic fencing epochs.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile, lstat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'

const LeaseRecordSchema = z.object({
  version: z.literal(1),
  desktopId: z.string().min(1).max(128),
  hostId: z.string().min(1).max(128),
  pid: z.number().int().positive(),
  sessionId: z.string().min(1).max(256),
  agentId: z.string().min(1).max(256),
  runId: z.string().min(1).max(128),
  fence: z.number().int().positive().optional(),
  epoch: z.number().int().nonnegative(),
  acquiredAt: z.number().int().nonnegative(),
  renewedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
})

const TRANSIENT_WIN_ERRORS = new Set(['EACCES', 'EBUSY', 'EPERM'])

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM means the process exists under another user/elevation level.
    return err?.code !== 'ESRCH'
  }
}

async function sleep(ms) {
  await new Promise(resolve => setTimeout(resolve, ms))
}

async function renameWithRetry(src, dst) {
  let delay = 15
  for (let i = 0; ; i++) {
    try {
      await rename(src, dst)
      return
    } catch (err) {
      if (process.platform !== 'win32' || !TRANSIENT_WIN_ERRORS.has(err?.code) || i >= 8) throw err
      await sleep(delay)
      delay = Math.min(delay * 2, 160)
    }
  }
}

async function writeAtomic(filePath, content) {
  await mkdir(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(tmp, content, { mode: 0o600, flag: 'wx' })
    await renameWithRetry(tmp, filePath)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

async function tryReclaimDeadLock(lockPath) {
  let text
  try {
    text = await readFile(lockPath, 'utf8')
  } catch {
    return false
  }
  const match = /^(\d+)\n$/.exec(text)
  if (!match) return false
  const holderPid = Number(match[1])
  if (isPidAlive(holderPid)) return false
  const claim = `${lockPath}.claim-${createHash('sha256').update(text).digest('hex').slice(0, 12)}`
  try {
    await writeFile(claim, `${process.pid}\n`, { mode: 0o600, flag: 'wx' })
  } catch {
    return false
  }
  try {
    const reread = await readFile(lockPath, 'utf8').catch(() => '')
    if (reread !== text || isPidAlive(holderPid)) return false
    await rm(lockPath, { force: true }).catch(() => {})
    return true
  } finally {
    await rm(claim, { force: true }).catch(() => {})
  }
}

async function withLock(filePath, fn, { waitMs = 2000, signal } = {}) {
  await mkdir(dirname(filePath), { recursive: true })
  const lockPath = `${filePath}.lock`
  const deadline = Date.now() + waitMs
  let delay = 15
  let acquired = false
  while (!acquired) {
    signal?.throwIfAborted()
    try {
      await writeFile(lockPath, `${process.pid}\n`, { mode: 0o600, flag: 'wx' })
      acquired = true
    } catch (err) {
      const contended = err?.code === 'EEXIST' || (err?.code === 'EPERM' && await lstat(lockPath).then(() => true, () => false))
      if (!contended) throw err
      if (await tryReclaimDeadLock(lockPath)) continue
      if (Date.now() >= deadline) {
        const timeoutErr = new Error('Desktop lease lock contention timeout')
        timeoutErr.code = 'LEASE_LOCK_TIMEOUT'
        throw timeoutErr
      }
      await sleep(Math.min(delay, Math.max(5, deadline - Date.now())))
      delay = Math.min(delay * 2, 120)
    }
  }
  try {
    return await fn()
  } finally {
    await rm(lockPath, { force: true }).catch(() => {})
  }
}

export function defaultDesktopId() {
  const user = process.env.USERNAME || process.env.USER || 'local'
  const session = process.env.SESSIONNAME || 'console'
  const host = process.env.COMPUTERNAME || process.env.HOSTNAME || 'localhost'
  return `${process.platform}:${host}:${user}:${session}`
}

export class DesktopLeaseManager {
  #leaseFile
  #desktopId
  #hostId
  #defaultTtlMs
  #now
  #renewTimers = new Map()
  #owned = new Map()
  #history = []
  #disposed = false

  constructor(options = {}) {
    this.#desktopId = options.desktopId || defaultDesktopId()
    this.#hostId = options.hostId || `host-${process.pid}-${randomUUID().slice(0, 8)}`
    this.#defaultTtlMs = options.ttlMs ?? 15_000
    this.#now = options.now ?? (() => Date.now())
    const dir = options.leaseDir || process.env.DIVE_LEASE_DIR || join(tmpdir(), 'dshdive-leases')
    const digest = createHash('sha256').update(this.#desktopId).digest('hex').slice(0, 20)
    this.#leaseFile = join(dir, `desktop-lease-${digest}.json`)
  }

  get hostId() { return this.#hostId }
  get desktopId() { return this.#desktopId }
  get leaseFile() { return this.#leaseFile }
  get history() { return [...this.#history] }

  #record(event, detail) {
    this.#history.push({ at: this.#now(), event, ...detail })
    if (this.#history.length > 64) this.#history.shift()
  }

  #key(sessionId, agentId) {
    return createHash('sha256').update(JSON.stringify([this.#hostId, sessionId, agentId])).digest('hex')
  }

  // Only written under the desktop lock. A corrupt journal must never open the write gate.
  #journal() {
    try {
      const j = JSON.parse(readFileSync(this.#leaseFile + '.control', 'utf8'))
      if (!Number.isSafeInteger(j.fence) || !j.epochs || !Array.isArray(j.holds)) throw Error('Invalid desktop journal')
      return j
    } catch (e) {
      if (e.code === 'ENOENT') return { fence: 0, epochs: {}, holds: [] }
      throw e
    }
  }

  #commit(journal) {
    return writeAtomic(this.#leaseFile + '.control', JSON.stringify(journal))
  }

  frozen() {
    try { return this.#journal().holds.length > 0 } catch { return true }
  }

  async freeze(sessionId) {
    return withLock(this.#leaseFile, async () => {
      const j = this.#journal()
      const key = this.#key(sessionId, '')
      if (!j.holds.some(h => h.key === key)) {
        j.holds.push({ key, pid: process.pid })
        j.fence++
        await this.#commit(j)
      }
    })
  }

  async thaw(sessionId, force = false) {
    return withLock(this.#leaseFile, async () => {
      const j = this.#journal()
      const key = this.#key(sessionId, '')
      j.holds = j.holds.filter(h => h.key !== key && !(force && !isPidAlive(h.pid)))
      await this.#commit(j)
    })
  }

  async #readRecord() {
    try {
      const raw = await readFile(this.#leaseFile, 'utf8')
      const parsed = LeaseRecordSchema.safeParse(JSON.parse(raw))
      if (!parsed.success) throw Error('Invalid desktop lease')
      return parsed.data
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
      return null
    }
  }

  #readRecordSync() {
    try {
      const raw = readFileSync(this.#leaseFile, 'utf8')
      const parsed = LeaseRecordSchema.safeParse(JSON.parse(raw))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }

  #isLive(record) {
    if (!record) return false
    if (record.expiresAt <= this.#now()) return false
    return isPidAlive(record.pid)
  }

  #stopRenew(sessionId) {
    const timer = this.#renewTimers.get(sessionId)
    if (timer) {
      clearInterval(timer)
      this.#renewTimers.delete(sessionId)
    }
  }

  #startRenew(lease, ttlMs) {
    this.#stopRenew(lease.sessionId)
    const intervalMs = Math.max(1000, Math.floor(ttlMs / 3))
    const timer = setInterval(() => {
      if (this.#disposed) {
        this.#stopRenew(lease.sessionId)
        return
      }
      const owned = this.#owned.get(lease.sessionId)
      if (!owned || owned.epoch !== lease.epoch || owned.runId !== lease.runId) {
        this.#stopRenew(lease.sessionId)
        return
      }
      void this.renew({
        sessionId: lease.sessionId,
        agentId: lease.agentId,
        runId: lease.runId,
        epoch: lease.epoch,
        ttlMs,
      }).catch(() => {})
    }, intervalMs)
    timer.unref?.()
    this.#renewTimers.set(lease.sessionId, timer)
  }

  async acquire({ sessionId, agentId = sessionId, runId, epoch, ttlMs = this.#defaultTtlMs, signal }) {
    if (this.#disposed) {
      return { ok: false, reason: 'LEASE_MANAGER_DISPOSED', lease: null }
    }
    return withLock(this.#leaseFile, async () => {
      const now = this.#now()
      const current = await this.#readRecord()
      const live = this.#isLive(current)
      const j = this.#journal()
      if (j.holds.length) return { ok: false, reason: 'DESKTOP_FROZEN' }
      const key = this.#key(sessionId, agentId)
      const same = live && current.hostId === this.#hostId && current.sessionId === sessionId
        && current.agentId === agentId && current.runId === runId && current.epoch === epoch && current.fence === j.fence
      if (j.epochs[key] !== undefined && (epoch < j.epochs[key].epoch || (epoch === j.epochs[key].epoch && !same))) {
        return { ok: false, reason: 'STALE_LEASE_EPOCH' }
      }
      if (live) {
        const sameOwner = current.hostId === this.#hostId
          && current.sessionId === sessionId
          && current.agentId === agentId
        if (!sameOwner) {
          this.#record('acquire_denied', { sessionId, epoch, holderSessionId: current.sessionId, holderPid: current.pid })
          return {
            ok: false,
            reason: 'DESKTOP_LEASE_HELD',
            holder: {
              hostId: current.hostId,
              pid: current.pid,
              sessionId: current.sessionId,
              epoch: current.epoch,
              expiresAt: current.expiresAt,
              sameHost: current.hostId === this.#hostId,
            },
            lease: null,
          }
        }
        // Reject stale revived fencing tokens from the same owner.
        if (epoch < current.epoch) {
          this.#record('stale_epoch_rejected', { sessionId, epoch, currentEpoch: current.epoch })
          return { ok: false, reason: 'STALE_LEASE_EPOCH', lease: null }
        }
      }
      signal?.throwIfAborted()
      if (this.#disposed) return { ok: false, reason: 'LEASE_MANAGER_DISPOSED' }
      if (!same) {
        for (const [id, row] of Object.entries(j.epochs)) if (!isPidAlive(row.pid)) delete j.epochs[id]
        j.epochs[key] = { epoch, pid: process.pid }
        j.fence++
        await this.#commit(j)
      }
      const next = {
        version: 1, fence: j.fence,
        desktopId: this.#desktopId,
        hostId: this.#hostId,
        pid: process.pid,
        sessionId,
        agentId,
        runId,
        epoch,
        acquiredAt: live && current?.sessionId === sessionId && current?.hostId === this.#hostId ? current.acquiredAt : now,
        renewedAt: now,
        expiresAt: now + ttlMs,
      }
      await writeAtomic(this.#leaseFile, JSON.stringify(next))
      this.#owned.set(sessionId, next)
      this.#startRenew(next, ttlMs)
      this.#record('acquired', { sessionId, runId, epoch, replacedExpired: !!current && !live })
      return { ok: true, reason: null, lease: next }
    }, { signal })
  }

  async renew({ sessionId, agentId = sessionId, runId, epoch, ttlMs = this.#defaultTtlMs, signal }) {
    if (this.#disposed) return { ok: false, reason: 'LEASE_MANAGER_DISPOSED' }
    return withLock(this.#leaseFile, async () => {
      const current = await this.#readRecord()
      if (!current || !this.#isLive(current)) {
        this.#owned.delete(sessionId)
        this.#stopRenew(sessionId)
        return { ok: false, reason: 'LEASE_EXPIRED' }
      }
      if (current.hostId !== this.#hostId || current.sessionId !== sessionId
        || current.agentId !== agentId || current.runId !== runId || current.epoch !== epoch) {
        this.#owned.delete(sessionId)
        this.#stopRenew(sessionId)
        return { ok: false, reason: 'LEASE_LOST' }
      }
      if (current.fence !== this.#journal().fence) return { ok: false, reason: 'LEASE_LOST' }
      const now = this.#now()
      const updated = { ...current, renewedAt: now, expiresAt: now + ttlMs }
      await writeAtomic(this.#leaseFile, JSON.stringify(updated))
      this.#owned.set(sessionId, updated)
      return { ok: true, lease: updated }
    }, { signal })
  }

  async verify({ sessionId, agentId = sessionId, runId, epoch }) {
    if (this.#disposed) return { ok: false, reason: 'LEASE_MANAGER_DISPOSED' }
    const current = await this.#readRecord()
    if (!current || !this.#isLive(current)) {
      return { ok: false, reason: 'LEASE_EXPIRED' }
    }
    if (current.hostId !== this.#hostId || current.sessionId !== sessionId
      || current.agentId !== agentId || current.runId !== runId || current.epoch !== epoch) {
      return { ok: false, reason: 'LEASE_MISMATCH' }
    }
    const j = this.#journal()
    if (j.holds.length || current.fence !== j.fence) return { ok: false, reason: 'LEASE_REVOKED' }
    return { ok: true, lease: current }
  }

  async release({ sessionId, agentId = sessionId, fence, reason = 'release' } = {}) {
    const expected = fence ?? this.#owned.get(sessionId)?.fence
    return withLock(this.#leaseFile, async () => {
      const current = await this.#readRecord()
      if (!current) return { released: false }
      if (current.hostId !== this.#hostId || (sessionId && current.sessionId !== sessionId)
        || (agentId && current.agentId !== agentId)) {
        return { released: false }
      }
      if (expected !== undefined && current.fence !== expected) return { released: false }
      this.#stopRenew(current.sessionId)
      this.#owned.delete(current.sessionId)
      await rm(this.#leaseFile, { force: true })
      this.#record('released', { sessionId: current.sessionId, epoch: current.epoch, reason })
      return { released: true }
    })
  }

  inspect(forSessionId) {
    const current = this.#readRecordSync()
    if (!current || !this.#isLive(current)) {
      return { held: false, state: 'free', ownedBySession: false, ownedByHost: false, holderPid: null, epoch: null, expiresAt: null }
    }
    const ownedByHost = current.hostId === this.#hostId
    const ownedBySession = ownedByHost && !!forSessionId && current.sessionId === forSessionId
    return {
      held: true,
      state: ownedBySession ? 'owned' : ownedByHost ? 'other-session' : 'other-host',
      ownedBySession,
      ownedByHost,
      holderPid: current.pid,
      epoch: current.epoch,
      expiresAt: current.expiresAt,
    }
  }

  dispose() {
    this.#disposed = true
    for (const timer of this.#renewTimers.values()) clearInterval(timer)
    this.#renewTimers.clear()
    this.#owned.clear()
    // Never unlink without taking the lock (a successor may have replaced the file).
    if (this.#readRecordSync()?.hostId === this.#hostId) return this.release({ reason: 'dispose' })
  }
}

export { isPidAlive }
