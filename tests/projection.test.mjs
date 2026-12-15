import test from 'node:test'
import assert from 'node:assert/strict'
import { CLEAR, fold, formatStatusReceipt, init, projection } from '../src/projection.js'

const VALID_ATTACHMENT = {
  attachmentId: 'sha256:' + 'a'.repeat(64),
  mediaType: 'image/png',
  bytes: 4096,
  width: 640,
  height: 480,
}

test('projection folds CUA calls, screenshots, verification, and never leaks secrets', () => {
  let state = init()
  const secret = 'SuperSecretPassword!999'

  // Sensitive typeText call must never leak payload text into projection state.
  state = fold(state, {
    seq: 1,
    time: 1000,
    type: 'tool/call',
    data: {
      name: 'cua',
      callId: 'c1',
      arguments: JSON.stringify({ method: 'typeText', params: { appHandle: 'app1', windowId: 'w1', text: secret } }),
    },
  })
  assert.equal(state.view.diveState, 'EXECUTING')
  assert.equal(state.view.rows[0].method, 'typeText')
  assert.equal(state.view.rows[0].result, 'pending')
  assert.equal(JSON.stringify(state).includes(secret), false)

  // Result marks mutation succeeded and verification pending.
  state = fold(state, {
    seq: 2,
    time: 1125,
    type: 'tool/result',
    data: {
      message: {
        toolCallId: 'c1',
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ pasted: secret, path: 'C:\\secret\\file.txt' }) }],
      },
    },
  })
  assert.equal(state.view.ok, 1)
  assert.equal(state.view.rows[0].result, 'ok')
  assert.equal(state.view.rows[0].ms, 125)
  assert.equal(state.view.verified, 'pending')
  assert.equal(state.view.diveState, 'VERIFYING')
  assert.equal(JSON.stringify(state).includes(secret), false)
  assert.equal(JSON.stringify(state).includes('C:\\secret'), false)

  // Post-action screenshot cannot prove success and stores validated attachment ref.
  state = fold(state, {
    seq: 3,
    time: 1200,
    type: 'tool/ptc-dispatch-start',
    data: { name: 'cua', subCallId: 'sub1', arguments: { method: 'screenshot', params: { appHandle: 'app1', windowId: 'w1' } } },
  })
  state = fold(state, {
    seq: 4,
    time: 1340,
    type: 'tool/ptc-dispatch',
    data: {
      name: 'cua',
      subCallId: 'sub1',
      isError: false,
      content: [{ type: 'image', attachment: VALID_ATTACHMENT }],
    },
  })
  assert.equal(state.view.ok, 2)
  assert.equal(state.view.verified, 'pending')
  assert.equal(state.view.diveState, 'VERIFYING')
  assert.deepEqual(state.view.frame?.ref, VALID_ATTACHMENT)
  assert.equal(state.view.frame?.seq, 3)

  // Schema validates cleanly.
  assert.doesNotThrow(() => projection.stateSchema.parse(state))
  assert.doesNotThrow(() => projection.wire.viewSchema.parse(projection.wire.view(state)))
})

test('projection rejects invalid screenshot refs, untrusted command errors, and handles turn/end', () => {
  let state = init()

  // Untrusted host stack trace in command/done is never copied into view.
  state = fold(state, { seq: 1, time: 100, type: 'command/run', data: { name: 'dive', commandId: 'cmd1' } })
  state = fold(state, { seq: 2, time: 110, type: 'command/done', data: { commandId: 'cmd1', kind: 'error', text: 'Error: EACCES C:\\Users\\me\\secret' } })
  assert.equal(state.view.lastCommand, 'DSHdive · 指令未确认，请查询状态')
  assert.equal(JSON.stringify(state).includes('EACCES'), false)

  // Whitelisted receipt updates structured fields and strips machine tags.
  const receipt = formatStatusReceipt({
    view: state.view,
    diveState: 'MANUAL_CONTROL',
    hasCua: true,
    agentStatus: 'idle',
    globalStop: { available: true, hotkey: 'Ctrl+Alt+Esc' },
    lease: { state: 'owned' },
    targetApp: 'DSHdive Fixture',
    verified: 'verified',
    mode: 'controlled',
  })
  state = fold(state, { seq: 3, time: 120, type: 'command/run', data: { name: 'dive', commandId: 'cmd2' } })
  state = fold(state, { seq: 4, time: 130, type: 'command/done', data: { commandId: 'cmd2', kind: 'success', text: receipt } })
  assert.equal(state.view.diveState, 'MANUAL_CONTROL')
  assert.equal(state.view.lease, 'owned')
  assert.equal(state.view.mode, 'controlled')
  assert.equal(state.view.globalStop, 'Ctrl+Alt+Esc')
  assert.equal(state.view.targetApp, '')
  assert.equal(state.view.lastCommand.includes('[STATE='), false)

  // Orphaned pending call becomes unknown on turn/end; invalid attachment is ignored.
  state = fold(state, { seq: 5, time: 200, type: 'tool/call', data: { name: 'cua', callId: 'c2', arguments: { method: 'screenshot' } } })
  state = fold(state, {
    seq: 6,
    time: 210,
    type: 'tool/result',
    data: { message: { toolCallId: 'c2', isError: false, content: [{ type: 'image', attachment: { attachmentId: '../bad', mediaType: 'image/png', bytes: 10, width: 10, height: 10 } }] } },
  })
  assert.equal(state.view.frame, null)

  state = fold(state, { seq: 7, time: 300, type: 'tool/call', data: { name: 'cua', callId: 'c3', arguments: { method: 'click' } } })
  state = fold(state, { seq: 8, time: 400, type: 'turn/end', data: {} })
  assert.equal(state.view.unknown, 1)
  assert.equal(state.view.rows[0].result, 'unknown')

  // Clear resets timeline while keeping mode/stop badges.
  state = fold(state, { seq: 9, time: 500, type: 'command/run', data: { name: 'dive', commandId: 'cmd3' } })
  state = fold(state, { seq: 10, time: 510, type: 'command/done', data: { commandId: 'cmd3', kind: 'success', text: CLEAR } })
  assert.equal(state.view.rows.length, 0)
  assert.equal(state.view.ok, 0)
  assert.equal(state.view.globalStop, 'Ctrl+Alt+Esc')
})
