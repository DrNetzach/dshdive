// DSHdive M1 Session Brakes, Live Session State Machine, Lease Enforcement,
// Snapshot Guard Integration, Safe Interruption/Steering, and Global Stop Handler.
import { randomUUID } from 'node:crypto'
import { DesktopLeaseManager } from './lease.js'
import { SnapshotGuard, isMutatingToolCall, parseCuaArguments, READ_ONLY_CUA_METHODS } from './snapshot-guard.js'
import { formatStatusReceipt } from './projection.js'

const managed = e => e?.name === 'cua' || e?.name === 'cua_run_code'

function makeUserMessage(text, source = { kind: 'user' }) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ ...source }),
  })
}

async function deadline(work, ms) {
  let timer
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function tagSuffix({ diveState, leaseState, mode, globalStop, verified, targetApp }) {
  const stopTag = globalStop?.available ? (globalStop.hotkey || 'Ctrl+Alt+Esc') : 'UNAVAILABLE'
  return ` [STATE=${diveState}][LEASE=${leaseState || 'free'}][MODE=${mode}][STOP=${stopTag}][VER=${verified || 'idle'}]`
    + (targetApp ? `[APP=${targetApp}]` : '')
}

function makeErrorResult(message) {
  return {
    isError: true,
    error: { message },
    content: [{ type: 'text', text: message }],
  }
}

export class SessionBrakes {
  #states = new Map()
  #ctx
  #timeout
  #leases
  #snapshots
  #globalStop
  #readOnly
  #hasControl
  #disposed = false
  #auditLog = []

  constructor(ctx, options = {}) {
    this.#ctx = ctx
    this.#timeout = options.timeout ?? 4000
    this.#leases = options.leases ?? new DesktopLeaseManager(options.leaseOptions)
    this.#snapshots = options.snapshots ?? new SnapshotGuard()
    this.#globalStop = options.globalStop ?? null
    this.#readOnly = options.readOnly === true
    this.#hasControl = options.hasControl ?? (() => true)
  }

  get leases() { return this.#leases }
  get snapshots() { return this.#snapshots }
  get auditLog() { return [...this.#auditLog] }

  #audit(event, detail = {}) {
    // Strictly desensitized audit entries: never record text/paste/keystroke/tree content.
    this.#auditLog.push({ at: Date.now(), event, ...detail })
    if (this.#auditLog.length > 256) this.#auditLog.shift()
  }

  #sessionIdOf(agent) {
    return agent?.session?.id || agent?.id || 'unknown-session'
  }

  #get(agent) {
    let s = this.#states.get(agent)
    if (!s) {
      s = {
        agent,
        sessionId: this.#sessionIdOf(agent),
        diveState: 'IDLE',
        held: false,
        manualControl: false,
        uncertain: false,
        epoch: 1,
        active: new Set(),
        managed: false,
        fence: null,
        settling: false,
        cleanup: null,
        lastStopSource: null,
        disconnected: false,
      }
      this.#states.set(agent, s)
    }
    return s
  }

  globalStopStatus() {
    return this.#globalStop ? this.#globalStop.status() : { available: false, hotkey: null, reason: 'not-attached' }
  }

  canWrite() {
    return !this.#disposed && !this.#readOnly && this.globalStopStatus().available === true
  }

  mode() {
    return this.canWrite() ? 'controlled' : 'readonly'
  }

  diveState(agent) {
    const s = this.#states.get(agent)
    if (!s) return 'IDLE'
    if (s.uncertain) return 'FAILED'
    if (s.cleanup && s.diveState === 'STOPPING') return 'STOPPING'
    if (s.manualControl) return 'MANUAL_CONTROL'
    if (s.held) return 'PAUSED'
    return s.diveState
  }

  state(agent) {
    const ds = this.diveState(agent)
    switch (ds) {
      case 'FAILED': return '停止结果未知'
      case 'STOPPING': return '正在收尾'
      case 'MANUAL_CONTROL': return '人工接管'
      case 'PAUSED': return '已暂停 CUA'
      case 'INTERRUPTING': return '正在打断'
      case 'EXECUTING': return '执行中'
      case 'OBSERVING': return '观察中'
      case 'VERIFYING': return '待验证'
      default: return this.canWrite() ? '受控就绪' : '只读预览'
    }
  }

  recordTarget(sessionId, info) {
    this.#snapshots.recordTarget(sessionId, info)
  }

  #meta(agent) {
    const sessionId = this.#sessionIdOf(agent)
    const snap = this.#snapshots.sessionState(sessionId)
    const lease = this.#leases.inspect(sessionId)
    return {
      diveState: this.diveState(agent),
      leaseState: lease.state,
      lease,
      mode: this.mode(),
      globalStop: this.globalStopStatus(),
      verified: snap.verification.status,
      targetApp: snap.lastTarget?.appName || '',
    }
  }

  #reply(agent, text, error = false) {
    const suffix = tagSuffix(this.#meta(agent))
    return { kind: error ? 'error' : 'success', text: `DSHdive · ${text}${suffix}` }
  }

  #denialFor(agent, exec) {
    const s = this.#states.get(agent)
    if (this.#disposed) return 'DSHdive · 插件已停用。'
    if (s?.uncertain) {
      return 'DSHdive · 上次停止或输入清理结果未知，已冻结本会话所有 CUA 调用；请人工核对桌面后显式恢复。'
    }
    if (s?.manualControl) {
      return 'DSHdive · 当前处于人工接管模式（MANUAL_CONTROL），AI 不能自动抢回控制权；请由用户点击“恢复 AI”。'
    }
    if (s?.held || s?.cleanup || s?.disconnected || s?.settling) {
      return 'DSHdive · 本会话 CUA 已暂停或受限，请等待用户决定。'
    }
    const isMutation = isMutatingToolCall(exec.name, exec.arguments)
    const isOuterProgram = exec.name === 'cua_run_code'
    if (isMutation && !this.canWrite()) {
      return 'DSHdive · 当前包或急停状态仅允许只读观察，已阻止桌面写入。'
    }
    const sessionId = this.#sessionIdOf(agent)
    if (isMutation && (!this.#hasControl(sessionId) || this.#leases.frozen())) {
      return 'DSHdive · 控制端未连接、人工接管或输入收尾中，已冻结桌面写入。'
    }
    const info = isMutation && this.#leases.inspect(sessionId)
    if (info?.held && !info.ownedBySession) {
      return 'DSHdive · 其他会话持有桌面租约。'
    }
    // Snapshot & re-observe checks (allow outer cua_run_code to start if writes enabled so it can call getState first;
    // nested cua calls inside it are individually checked!).
    if (!isOuterProgram) {
      const snapDenial = this.#snapshots.checkCall(sessionId, exec.name, exec.arguments)
      if (snapDenial) return snapDenial
    }
    return undefined
  }

  /**
   * Synchronous guard hook (`ctx.tools.guard`). Runs AFTER `tools/pre-execute` and user approval!
   */
  check(exec) {
    if (!managed(exec)) return
    if (!exec.agent) return 'DSHdive · 缺少会话身份。'
    this.#get(exec.agent).managed = true
    return this.#denialFor(exec.agent, exec)
  }

  /**
   * Around-dispatch wrapper (`ctx.on('tools/execute', ..., { global: true })`).
   * Covers direct `cua`, outer `cua_run_code`, AND nested `cua` sub-calls inside PTC.
   */
  async dispatch(exec, next) {
    if (!managed(exec)) return next()
    if (!exec.agent) return makeErrorResult('DSHdive · 缺少会话身份。')
    const agent = exec.agent
    const s = this.#get(agent)
    const sessionId = s.sessionId

    s.managed = true
    const preDenial = this.#denialFor(agent, exec)
    if (preDenial) {
      this.#audit('dispatch_blocked', { sessionId, tool: exec.name, reason: preDenial.slice(0, 80) })
      return makeErrorResult(preDenial)
    }

    const startEpoch = s.epoch
    const isOuterProgram = exec.name === 'cua_run_code'
    const parsed = exec.name === 'cua' ? parseCuaArguments(exec.arguments) : { method: 'cua_run_code', params: {} }
    const isMutation = isMutatingToolCall(exec.name, exec.arguments)
    const previousSignal = exec.signal
    const aborter = new AbortController()
    let markDone
    const activeEntry = { aborter, done: new Promise(resolve => { markDone = resolve }) }
    s.active.add(activeEntry)

    const fusedSignal = previousSignal ? AbortSignal.any([previousSignal, aborter.signal]) : aborter.signal
    exec.signal = fusedSignal

    let leaseAcquiredHere = false
    let hadLeaseBefore = false
    let callFailed = true
    const snapSession = this.#snapshots.sessionState(sessionId)

    try {
      // Acquire/verify cross-process Desktop Lease for any mutating CUA operation or program.
      if (isMutation) {
        hadLeaseBefore = this.#leases.inspect(sessionId).ownedBySession
        const res = await this.#leases.acquire({
          sessionId,
          agentId: agent.id || sessionId,
          runId: snapSession.runId,
          epoch: s.epoch,
          signal: fusedSignal,
        })
        if (!res.ok) {
          const msg = res.reason === 'STALE_LEASE_EPOCH'
            ? 'DSHdive · 租约代次已过期，已拒绝旧控制者写入。'
            : 'DSHdive · 桌面控制租约正由其他会话或进程持有，已阻止冲突写入。'
          this.#audit('lease_denied', { sessionId, tool: exec.name, reason: res.reason })
          return makeErrorResult(msg)
        }
        s.fence = res.lease.fence
        leaseAcquiredHere = true
      }

      // Close prepare→dispatch race window: re-check brakes and epoch after awaiting lease!
      if (s.epoch !== startEpoch || s.held || s.manualControl || s.uncertain || fusedSignal.aborted) {
        return makeErrorResult('DSHdive · 操作派发前控制状态已变更，已取消执行。')
      }

      const executeBody = async () => {
        if (s.epoch !== startEpoch || s.held || s.manualControl || s.uncertain || fusedSignal.aborted) {
          return makeErrorResult('DSHdive · 操作开始前控制状态已变更，已取消执行。')
        }
        if (isMutation) {
          const verified = await this.#leases.verify({
            sessionId,
            agentId: agent.id || sessionId,
            runId: snapSession.runId,
            epoch: s.epoch,
          })
          if (!verified.ok) {
            return makeErrorResult('DSHdive · 桌面控制租约已失效，已阻止写入。')
          }
        }
        const finalDenial = this.#denialFor(agent, exec)
        if (finalDenial || s.epoch !== startEpoch || fusedSignal.aborted) {
          return makeErrorResult(finalDenial || 'DSHdive · 控制状态已变更。')
        }
        const prevDive = s.diveState
        if (!s.held && !s.manualControl && !s.uncertain) {
          s.diveState = READ_ONLY_CUA_METHODS.has(parsed.method) ? 'OBSERVING' : 'EXECUTING'
        }
        try {
          const result = await next()
          if (aborter.signal.aborted || s.epoch !== startEpoch) {
            if (isMutation && !isOuterProgram) {
              this.#audit('mutation_aborted_in_flight', { sessionId, method: parsed.method })
            }
            return makeErrorResult('DSHdive · 操作已被用户停止或接管中断。')
          }
          if (!s.held && !s.manualControl && !s.uncertain) {
            const postSnap = this.#snapshots.sessionState(sessionId)
            s.diveState = postSnap.verification.status === 'pending' ? 'VERIFYING' : 'IDLE'
          }
          return result
        } catch (err) {
          if (!s.held && !s.manualControl && !s.uncertain) s.diveState = prevDive === 'EXECUTING' ? 'IDLE' : prevDive
          throw err
        }
      }

      // Outer cua_run_code does NOT hold the per-call mutex so nested cua sub-calls inside it
      // can individually acquire app-tree locks and mutation slots without deadlocking.
      const finalResult = isOuterProgram
        ? await executeBody()
        : await this.#snapshots.runSerialized(sessionId, exec.name, exec.arguments, fusedSignal, executeBody)
      callFailed = finalResult?.isError === true
      if (!s.held && !s.uncertain && !s.manualControl) {
        const v = this.#snapshots.sessionState(sessionId).verification.status
        s.diveState = ['pending', 'observed'].includes(v) ? 'VERIFYING' : 'IDLE'
      }
      return finalResult
    } catch (err) {
      if (aborter.signal.aborted) {
        return makeErrorResult('DSHdive · 操作已被用户停止或接管中断。')
      }
      throw err
    } finally {
      exec.signal = previousSignal
      s.active.delete(activeEntry)
      markDone()
      if (leaseAcquiredHere && !s.held && !s.cleanup && !hadLeaseBefore && callFailed && !s.active.size) {
        await this.#release(s, 'initial-call-failed')
      }
    }
  }

  /**
   * Immediately freeze & stop ALL tracked agents (called by OS-level GlobalStopWatcher Ctrl+Alt+Esc).
   */
  managedAgents() {
    return [...this.#states].filter(([, s]) => s.managed).map(([agent]) => agent)
  }

  emergencyStopAll(source = 'global-hotkey') {
    const agents = this.managedAgents()
    this.#audit('emergency_stop_all', { source, agentCount: agents.length })
    return Promise.allSettled(agents.map(agent => this.#settleStop(agent, this.#get(agent), { source })))
  }

  onClientDisconnect(sessionId) {
    const tasks = []
    for (const [agent, s] of this.#states) {
      if (!s.managed || (sessionId && s.sessionId !== sessionId)) continue
      s.disconnected = true
      tasks.push(this.#settleStop(agent, s, { source: 'disconnect' }))
      this.#audit('client_disconnect_pause', { sessionId: s.sessionId })
    }
    return Promise.allSettled(tasks)
  }

  async #release(s, reason) {
    const fence = s.fence
    if (fence == null) return
    s.fence = null
    ++s.epoch
    try {
      await this.#leases.release({ sessionId: s.sessionId, agentId: s.agent.id || s.sessionId, fence, reason })
    } catch (error) {
      s.uncertain = true
      s.held = true
      throw error
    }
  }

  async #settleStop(agent, s, { manualControl = false, source = 'command' } = {}) {
    if (manualControl) s.manualControl = true
    if (s.cleanup) {
      if (source !== 'user-steer') s.lastStopSource = source
      return s.cleanup
    }
    if (s.settling) return this.#reply(agent, '当前仍在收尾。', true)
    s.lastStopSource = source
    s.held = true
    s.settling = true
    s.diveState = s.manualControl ? 'MANUAL_CONTROL' : 'STOPPING'
    ++s.epoch
    this.#snapshots.invalidateSession(s.sessionId, { requireReobserve: true })
    for (const a of s.active) a.aborter.abort(source)
    const work = async () => {
      agent.cancel?.({ kind: 'user' })
      await this.#leases.freeze(s.sessionId)
      if (typeof agent.whenIdle === 'function') await agent.whenIdle()
      if (s.active.size > 0) {
        await Promise.allSettled([...s.active].map(entry => entry.done))
      }
      if (s.active.size > 0 || (agent.status && agent.status !== 'idle')) {
        throw new Error('unsettled')
      }
      const program = this.#ctx.get?.('cuaPrograms')
      if (program?.releaseInputs) {
        await program.releaseInputs(agent)
      }
      if (s.active.size > 0 || (agent.status && agent.status !== 'idle')) throw new Error('stale')
      await this.#release(s, source)
      if (!s.manualControl && !s.uncertain) {
        await this.#leases.thaw(s.sessionId)
        if (s.manualControl) await this.#leases.freeze(s.sessionId)
      }
    }

    s.cleanup = deadline(work().finally(() => { s.settling = false }), this.#timeout).then(
      () => {
        s.uncertain = false
        manualControl = s.manualControl
        s.diveState = manualControl ? 'MANUAL_CONTROL' : 'PAUSED'
        this.#audit('stop_settled', { sessionId: s.sessionId, manualControl, source })
        if (manualControl) {
          return this.#reply(agent, '已进入人工接管模式，已释放受控输入与租约；AI 不会自动抢回焦点，需您点击“恢复 AI”。')
        }
        const prefix = source === 'global-hotkey' ? '全局急停已触发，' : ''
        return this.#reply(agent, `${prefix}已请求停止并释放租约，会话已空闲。请核对桌面，已送达输入无法撤销。`)
      },
      () => {
        s.uncertain = true
        s.diveState = 'FAILED'
        this.#audit('stop_uncertain', { sessionId: s.sessionId, source })
        return this.#reply(agent, '停止结果未知或输入清理未确认，已冻结所有 CUA 写入；请使用 DSH 原生停止并人工检查桌面。', true)
      },
    ).finally(() => {
      s.cleanup = null
    })
    return s.cleanup
  }

  async command(agent, verb, rawArg = '', viewState = null) {
    const s = this.#get(agent)
    const arg = typeof rawArg === 'string' ? rawArg.trim() : ''

    if (verb === 'status') {
      const hasCua = !!this.#ctx.get?.('cuaAccess')
      const meta = this.#meta(agent)
      const view = viewState?.view ?? { ok: 0, failed: 0, unknown: 0 }
      return {
        kind: 'success',
        text: formatStatusReceipt({
          view,
          diveState: meta.diveState,
          hasCua,
          agentStatus: agent.status,
          globalStop: meta.globalStop,
          lease: meta.lease,
          targetApp: meta.targetApp,
          verified: meta.verified,
          mode: meta.mode,
        }),
      }
    }

    if (['pause','hold','stop','task','steer','resume','release','bind','takeover','confirm'].includes(verb)) s.managed = true
    if (['steer', 'task', 'confirm','bind'].includes(verb) && (s.held || s.cleanup || s.disconnected || s.uncertain || s.manualControl || s.settling)) {
      return this.#reply(agent, '当前会话已暂停、断开或正在收尾，请核对桌面后显式恢复。', true)
    }
    if (verb === 'bind') {
      if (s.active.size || !this.#hasControl(s.sessionId) || !this.#snapshots.bind(s.sessionId,arg)) {
        return this.#reply(agent,'当前窗口已变化或仍有在途操作，请重新观察。',true)
      }
      return this.#reply(agent,arg === 'clear' ? '已解除目标绑定。':'已绑定目标窗口。')
    }
    if (verb === 'confirm') {
      if (!this.#hasControl(s.sessionId) || !this.#snapshots.confirm(s.sessionId, arg)) {
        return this.#reply(agent, '当前没有匹配的操作，需先重新观察同一窗口。', true)
      }
      s.diveState = 'IDLE'
      await this.#release(s, 'effect-confirmed')
      return this.#reply(agent, '已确认操作结果。')
    }
    if (verb === 'pause' || verb === 'hold') {
      return this.#settleStop(agent, s, { source: 'pause' })
    }

    if (verb === 'takeover') {
      return this.#settleStop(agent, s, { manualControl: true, source: 'user-takeover' })
    }

    if (verb === 'stop') {
      const source = arg === '--source=global-hotkey' ? 'global-hotkey' : 'user-stop'
      return this.#settleStop(agent, s, { manualControl: false, source })
    }

    if (verb === 'resume' || verb === 'release') {
      const force = arg === '--force' || arg === 'force'
      if (s.cleanup || s.settling || s.active.size > 0 || (agent.status && agent.status !== 'idle')) {
        return this.#reply(agent, '当前会话尚未空闲或仍在收尾，不能恢复；请先等待空闲并核对桌面。', true)
      }
      if (s.uncertain && !force) {
        return this.#reply(agent, '上次停止结果未知，请核对桌面后在本机面板强制恢复。', true)
      }
      if (!s.held && !s.manualControl && !s.uncertain) {
        return this.#reply(agent, '当前未处于暂停或人工接管状态。')
      }
      await this.#release(s, 'explicit-resume')
      const rev = s.epoch
      await this.#leases.thaw(s.sessionId, force)
      if (s.cleanup || s.epoch !== rev || s.settling || !this.#hasControl(s.sessionId)) {
        if (s.manualControl || s.uncertain) await this.#leases.freeze(s.sessionId)
        return this.#reply(agent, '当前控制状态已变更，请重新核对。', true)
      }
      s.held = false
      s.manualControl = false
      s.uncertain = false
      s.disconnected = false
      s.diveState = 'IDLE'
      s.epoch += 1
      this.#snapshots.invalidateSession(s.sessionId, { requireReobserve: true, newRun: true })
      // Instruct agent to re-observe before mutating — never resume from stale coordinates (§2.4).
      try {
        agent.inject?.(makeUserMessage(
          '<system-reminder>DSHdive: User explicitly resumed AI control after pause/takeover. Re-observe the current window with getState or screenshot before performing any desktop action; do not reuse previous coordinates or element IDs.</system-reminder>',
          { kind: 'dshdive', form: 'notice', summary: 'DSHdive resumed control — re-observation required' },
        ))
      } catch {
        // Non-fatal when session doesn't support inject in unit mocks.
      }
      this.#audit('resumed', { sessionId: s.sessionId, forced: force })
      return this.#reply(agent, '已恢复本会话 AI 许可（已要求先重新观察再操作，不会自动重启旧任务）。')
    }

    if (verb === 'task') {
      if (!arg) return this.#reply(agent, '用法 /dive task <任务说明>', true)
      if (arg.length > 4000) return this.#reply(agent, '指令过长（上限 4000 字）。', true)
      if (s.uncertain || s.manualControl || s.held) {
        return this.#reply(agent, '当前处于暂停/接管/冻结状态，请先恢复后再下发任务。', true)
      }
      if (typeof agent.followup !== 'function') {
        return this.#reply(agent, '当前会话不支持提交任务。', true)
      }
      agent.followup(makeUserMessage(arg))
      this.#audit('task_submitted', { sessionId: s.sessionId, length: arg.length })
      return this.#reply(agent, '已提交任务到当前 DSH 会话（遵循原生 CUA 授权与观察流程）。')
    }

    if (verb === 'steer') {
      if (!arg) return this.#reply(agent, '用法 /dive steer <修正指令>', true)
      if (arg.length > 4000) return this.#reply(agent, '修正指令过长（上限 4000 字）。', true)
      if (s.uncertain) {
        return this.#reply(agent, '上次停止结果未知，已冻结操作；请先人工核对桌面并恢复后再修正。', true)
      }
      if (s.manualControl) {
        return this.#reply(agent, '当前处于人工接管模式，请先点击“恢复 AI”后再追加修正。', true)
      }
      // Save instruction FIRST, then interrupt, wait for idle + input release, re-observe, and submit (§5.7.3).
      const savedInstruction = arg
      const stop = await this.#settleStop(agent, s, { source: 'user-steer' })
      if (stop.kind !== 'success' || s.lastStopSource !== 'user-steer' || s.manualControl || s.disconnected ||
          s.uncertain || s.cleanup || !this.#hasControl(s.sessionId)) {
        return this.#reply(agent, '打断期间收到新的控制变更，已取消自动提交修正。', true)
      }

      s.held = false
      s.diveState = 'IDLE'
      try {
        agent.inject?.(makeUserMessage(
          '<system-reminder>DSHdive: The user interrupted the previous task with a new instruction. Re-observe the current window before executing any new action.</system-reminder>',
          { kind: 'dshdive', form: 'notice', summary: 'DSHdive interrupted — re-observation required' },
        ))
      } catch {}
      if (typeof agent.followup === 'function') {
        agent.followup(makeUserMessage(savedInstruction))
      } else if (typeof agent.steer === 'function') {
        agent.steer(makeUserMessage(savedInstruction))
      } else {
        return this.#reply(agent, '当前会话不支持提交修正指令。', true)
      }
      this.#audit('steer_submitted', { sessionId: s.sessionId, length: savedInstruction.length })
      return this.#reply(agent, '已打断当前任务并提交修正指令，Agent 将重新观察后再继续。')
    }

    if (verb === 'inspect-apps') {
      const cuaAccess = this.#ctx.get?.('cuaAccess')
      if (!cuaAccess?.applications) {
        return this.#reply(agent, '未检测到 CUA 权限服务（当前会话尚未启用原生 Computer Use）。')
      }
      const apps = await cuaAccess.applications()
      const allowedNames = (apps?.allowedApps || []).map(a => String(a?.name || '').replace(/[\r\n\t]/g, ' ').trim()).filter(Boolean).slice(0, 8)
      const blockedCount = (apps?.blockedApps || []).length
      const list = allowedNames.length ? allowedNames.join('、') : '无持久授权应用（按会话审批）'
      return this.#reply(agent, `已授权应用：${list}（已拒绝 ${blockedCount} 项）。`)
    }

    return this.#reply(agent, '用法 /dive status | pause | stop | inspect-apps | clear，任务、接管与恢复请在本机面板操作。', true)
  }

  onAgentIdle(agent) {
    const s = this.#states.get(agent)
    if (!s || s.active.size || s.held || s.cleanup || s.settling) return
    if (['pending', 'observed', 'unknown'].includes(this.#snapshots.sessionState(s.sessionId).verification.status)) return
    s.diveState = 'IDLE'
    void this.#release(s, 'turn-idle').catch(() => {})
  }

  async drop(agent) {
    const s = this.#states.get(agent)
    if (!s) return
    if (s.active.size || s.fence != null || s.cleanup || s.settling) await this.#settleStop(agent, s, { source: 'agent-disposed' })
    if (s.manualControl && !s.uncertain && !s.settling && this.#readOnly) await this.#leases.thaw(s.sessionId)
    this.#snapshots.dropSession(s.sessionId)
    this.#states.delete(agent)
  }

  async dispose() {
    this.#disposed = true
    await Promise.all([...this.#states.keys()].map(agent => this.drop(agent)))
    this.#snapshots.dispose()
    await this.#leases.dispose()
  }
}
