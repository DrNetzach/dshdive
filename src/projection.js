// Strictly desensitized DSH session projection for DSHdive.
// Persists only finite vocabularies, numeric counters, validated screenshot refs,
// sanitized short app names, and whitelisted DSHdive command receipts.
// Never persists typeText/paste payloads, clipboard content, passwords, raw AX trees,
// file paths, or untrusted host error messages.
import { z } from 'zod'

export const CUA_METHODS = [
  'getCapabilities', 'listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'screenshot',
  'getActionSchema', 'listActions', 'performAction', 'invoke', 'selectText', 'setValue',
  'launchApp', 'activate', 'show', 'mouseMove', 'click', 'scroll', 'drag', 'toggleMouse',
  'typeText', 'paste', 'pressKey', 'sendKeyEvent', 'cua_run_code', 'other',
]

const READ_METHODS = new Set([
  'getCapabilities', 'listApps', 'findApps', 'listWindows', 'getState', 'screenshot',
  'getActionSchema', 'listActions',
])

export const DIVE_STATES = [
  'IDLE', 'OBSERVING', 'EXECUTING', 'VERIFYING', 'INTERRUPTING',
  'PAUSED', 'MANUAL_CONTROL', 'STOPPING', 'FAILED',
]

const number = z.number().int().nonnegative()

const imageSchema = z.object({
  attachmentId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  bytes: number.positive().max(16 * 1024 * 1024),
  width: number.positive().max(16384),
  height: number.positive().max(16384),
})

const rowSchema = z.object({
  seq: number,
  at: number,
  method: z.enum(CUA_METHODS),
  result: z.enum(['pending', 'ok', 'failed', 'unknown']),
  ms: number,
})

const viewSchema = z.object({
  diveState: z.enum(DIVE_STATES),
  verified: z.enum(['idle', 'pending', 'observed', 'verified', 'unknown']),
  targetApp: z.string().max(64),
  lease: z.enum(['free', 'owned', 'other-session', 'other-host']),
  globalStop: z.string().max(48),
  mode: z.enum(['controlled', 'readonly']),
  rows: z.array(rowSchema).max(24),
  ok: number,
  failed: number,
  unknown: number,
  frame: z.object({ ref: imageSchema, seq: number, at: number }).nullable(),
  lastCommand: z.string().max(240),
})

const stateSchema = z.object({
  view: viewSchema,
  pending: z.array(z.object({ id: z.string().max(256), seq: number })).max(24),
  command: z.string().max(256),
})

export const CLEAR = 'DSHdive · 已清除面板记录（DSH 会话历史保留）'

export function init() {
  return {
    view: {
      diveState: 'IDLE',
      verified: 'idle',
      targetApp: '',
      lease: 'free',
      globalStop: '',
      mode: 'readonly',
      rows: [],
      ok: 0,
      failed: 0,
      unknown: 0,
      frame: null,
      lastCommand: '',
    },
    pending: [],
    command: '',
  }
}

function idOf(s) {
  return typeof s === 'string' && s.length > 0 && s.length <= 256 ? s : ''
}

function methodOf(toolName, input) {
  if (toolName === 'cua_run_code') return 'cua_run_code'
  let obj = input
  if (typeof obj === 'string' && obj.length < 65536) {
    try { obj = JSON.parse(obj) } catch { return 'other' }
  }
  return CUA_METHODS.includes(obj?.method) ? obj.method : 'other'
}

function markUnknown(state) {
  const view = state.view
  const nextDiveState = (view.diveState === 'OBSERVING' || view.diveState === 'EXECUTING' || view.diveState === 'VERIFYING')
    ? 'IDLE'
    : view.diveState
  if (!state.pending.length && nextDiveState === view.diveState) return state
  return {
    ...state,
    pending: [],
    view: {
      ...view,
      diveState: nextDiveState,
      unknown: view.unknown + state.pending.length,
      rows: view.rows.map(r => (r.result === 'pending' ? { ...r, result: 'unknown' } : r)),
    },
  }
}

const KNOWN_RECEIPT_RE = /^DSHdive · (状态|会话|已暂停|已进入人工接管|已请求停止|已恢复|已解除|已绑定|已确认|已限制|已提交|已打断|已授权|全局急停|停止结果|当前|未能确认|用法)/

function parseReceiptPatch(text, prevView) {
  const patch = {}
  if (text.includes('[STATE=MANUAL_CONTROL]') || text.includes('已进入人工接管')) patch.diveState = 'MANUAL_CONTROL'
  else if (text.includes('[STATE=PAUSED]') || text.includes('已暂停') || text.includes('已限制本会话')) patch.diveState = 'PAUSED'
  else if (text.includes('[STATE=FAILED]') || text.includes('停止结果未知')) patch.diveState = 'FAILED'
  else if (text.includes('[STATE=IDLE]') || text.includes('已恢复') || text.includes('已解除') || text.includes('已提交')) patch.diveState = 'IDLE'
  else if (text.includes('[STATE=OBSERVING]')) patch.diveState = 'OBSERVING'
  else if (text.includes('[STATE=EXECUTING]')) patch.diveState = 'EXECUTING'
  else if (text.includes('[STATE=VERIFYING]')) patch.diveState = 'VERIFYING'
  else if (text.includes('[STATE=INTERRUPTING]') || text.includes('已打断')) patch.diveState = 'INTERRUPTING'
  else if (text.includes('[STATE=STOPPING]') || text.includes('已请求停止') || text.includes('全局急停')) patch.diveState = 'PAUSED'

  const leaseMatch = /\[LEASE=(free|owned|other-session|other-host)\]/.exec(text)
  if (leaseMatch) patch.lease = leaseMatch[1]

  const modeMatch = /\[MODE=(controlled|readonly)\]/.exec(text)
  if (modeMatch) patch.mode = modeMatch[1]

  const stopMatch = /\[STOP=([A-Za-z0-9+_-]{1,40})\]/.exec(text)
  if (stopMatch) patch.globalStop = stopMatch[1]

  const appMatch = /\[APP=([^\[\]\r\n]{1,64})\]/.exec(text)
  if (appMatch) patch.targetApp = appMatch[1].trim().slice(0, 64)

  const verMatch = /\[VER=(idle|pending|observed|verified|unknown)\]/.exec(text)
  if (verMatch) patch.verified = verMatch[1]

  // Strip machine tags from human-readable receipt displayed in UI.
  const display = text.replace(/\s*\[(?:STATE|LEASE|MODE|STOP|APP|VER)=[^\[\]]+\]/g, '').trim()
  patch.lastCommand = display.slice(0, 240)
  if (text.startsWith('DSHdive · 已绑定') || text.startsWith('DSHdive · 已解除目标')) patch.frame = null
  if (['PAUSED','FAILED','MANUAL_CONTROL','STOPPING'].includes(patch.diveState)) {
    patch.frame = null
    patch.targetApp = ''
  }
  return { ...prevView, ...patch }
}

export function fold(state, e) {
  const d = e.data
  const v = state.view
  const at = Number.isSafeInteger(e.time) && e.time >= 0 ? e.time : 0

  if (e.type === 'command/run' && d?.name === 'dive') {
    return { ...state, command: idOf(d.commandId) }
  }
  if (e.type === 'command/done' && state.command && state.command === d?.commandId) {
    if (d.kind === 'success' && d.text === CLEAR) {
      return {
        ...init(),
        view: {
          ...init().view,
          diveState: v.diveState,
          lease: v.lease,
          globalStop: v.globalStop,
          mode: v.mode,
          lastCommand: CLEAR,
        },
      }
    }
    const known = typeof d.text === 'string' && KNOWN_RECEIPT_RE.test(d.text)
    if (!known) {
      return { ...state, command: '', view: { ...v, lastCommand: 'DSHdive · 指令未确认，请查询状态' } }
    }
    const view = parseReceiptPatch(d.text, v)
    if (['PAUSED','FAILED','MANUAL_CONTROL','STOPPING'].includes(view.diveState)) {
      return markUnknown({ ...state, command: '', view })
    }
    return { ...state, command: '', view }
  }

  if (e.type === 'turn/end' || e.type === 'turn/start') {
    return markUnknown(state)
  }

  if (e.type === 'tool/call' || e.type === 'tool/ptc-dispatch-start') {
    if (d?.name !== 'cua' && d?.name !== 'cua_run_code') return state
    const id = idOf(e.type === 'tool/call' ? d.callId : d.subCallId)
    if (!id || state.pending.some(x => x.id === id)) return state
    const method = methodOf(d.name, d.arguments)
    const fresh = { seq: e.seq, at, method, result: 'pending', ms: 0 }
    const rows = [fresh, ...v.rows].slice(0, 24)
    const pending = [{ id, seq: e.seq }, ...state.pending].filter(p => rows.some(r => r.seq === p.seq))
    const dropped = state.pending.length + 1 - pending.length
    const isRead = READ_METHODS.has(method)
    const nextDiveState = (v.diveState === 'PAUSED' || v.diveState === 'MANUAL_CONTROL' || v.diveState === 'FAILED')
      ? v.diveState
      : (isRead ? 'OBSERVING' : 'EXECUTING')
    return {
      ...state,
      pending,
      view: {
        ...v,
        diveState: nextDiveState,
        rows,
        unknown: v.unknown + dropped,
      },
    }
  }

  if (e.type !== 'tool/result' && e.type !== 'tool/ptc-dispatch') return state
  const res = e.type === 'tool/result' ? d?.message : d
  if (!res) return state
  if (e.type === 'tool/ptc-dispatch' && d?.name !== 'cua' && d?.name !== 'cua_run_code') return state
  const id = idOf(e.type === 'tool/result' ? res.toolCallId : d.subCallId)
  const task = state.pending.find(x => x.id === id)
  if (!task) return state
  const old = v.rows.find(r => r.seq === task.seq)
  if (!old) return state

  const result = res.isError === false ? 'ok' : res.isError === true ? 'failed' : 'unknown'
  const rows = v.rows.map(r => (r === old ? { ...r, result, ms: Math.max(0, at - r.at) } : r))

  let frame = result !== 'ok' || !READ_METHODS.has(old.method) ? null : v.frame
  if (!['PAUSED','FAILED','MANUAL_CONTROL','STOPPING'].includes(v.diveState) && old.method === 'screenshot' && result === 'ok' && (!frame || old.seq > frame.seq)) {
    const imgBlock = Array.isArray(res.content) ? res.content.find(b => b?.type === 'image') : null
    const parsed = imageSchema.safeParse(imgBlock?.attachment)
    if (parsed.success) {
      frame = { ref: parsed.data, seq: old.seq, at }
    }
  }

  let verified = v.verified
  let diveState = v.diveState
  const isRead = READ_METHODS.has(old.method)
  if (!isRead && old.method !== 'getApp' && old.method !== 'cua_run_code') {
    if (result === 'ok') {
      verified = 'pending'
      if (diveState === 'EXECUTING') diveState = 'VERIFYING'
    } else if (result === 'unknown') {
      verified = 'unknown'
    }
  } else if ((old.method === 'getState' || old.method === 'screenshot') && result === 'ok') {
    // Only Host receipts may report observed/verified. A successful read alone proves neither.
    if (diveState === 'OBSERVING' || diveState === 'VERIFYING') diveState = verified === 'pending' ? 'VERIFYING' : 'IDLE'
  } else if (isRead && diveState === 'OBSERVING') {
    diveState = 'IDLE'
  }

  const nextPending = state.pending.filter(x => x !== task)
  return {
    ...state,
    pending: nextPending,
    view: {
      ...v,
      diveState,
      verified,
      [result]: v[result] + 1,
      rows,
      frame,
    },
  }
}

export const projection = {
  key: 'dshdive',
  stateVersion: 3,
  stateSchema,
  init,
  apply: fold,
  wire: {
    viewSchema,
    view: s => s.view,
    summary: false,
  },
}

export function formatStatusReceipt({
  view,
  diveState,
  hasCua,
  agentStatus,
  globalStop,
  lease,
  targetApp,
  verified,
  mode,
}) {
  const stopTag = globalStop?.available ? (globalStop.hotkey || 'Ctrl+Alt+Esc') : 'UNAVAILABLE'
  const stopLabel = mode === 'readonly' ? '只读预览（桌面写入关闭）' : globalStop?.available ? `全局急停 ${stopTag}` : '只读降级（全局急停未就绪）'
  const leaseLabel = lease?.state === 'owned'
    ? '本会话持锁'
    : lease?.state === 'other-session'
      ? '他会话持锁'
      : lease?.state === 'other-host'
        ? '他进程持锁'
        : '租约空闲'
  const appPart = targetApp ? ` · 目标 ${targetApp}` : ''
  const tags = `[STATE=${diveState}][LEASE=${lease?.state || 'free'}][MODE=${mode}][STOP=${stopTag}][VER=${verified || 'idle'}]`
    + (targetApp ? `[APP=${targetApp}]` : '')
  return (
    `DSHdive · 状态 ${diveState} · 会话${agentStatus === 'running' ? '运行中' : '空闲'} · `
    + `${hasCua ? 'CUA 已加载' : '未检测到 CUA'} · ${stopLabel} · ${leaseLabel}${appPart} · `
    + `成功 ${view.ok} / 失败 ${view.failed} / 未知 ${view.unknown} ${tags}`
  )
}
