// Disposable QA probe for REAL Windows 11 x64 DSH 0.3.0-rc.2 M0/M0.5/M1 end-to-end acceptance.
// Installed ONLY inside the temporary isolated acceptance profile; never shipped in the plugin bundle.
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'

export const name = 'dive-m1-probe'
export const inject = ['agents', 'agentPresets', 'clientModules', 'tools', 'commands', 'sessionProjections']

function extractText(result) {
  return (result?.content || []).filter(b => b?.type === 'text').map(b => b.text).join('\n')
}

function findElementByText(treeText, needle) {
  // Windows CUA getState renders indented lines like: `[e12] Button "Increment fixture counter" ...`
  // or JSON/structured node lines. Support common DSH UIA text formats cleanly.
  const lines = String(treeText || '').split(/\r?\n/)
  for (const line of lines) {
    if (!line.toLowerCase().includes(needle.toLowerCase())) continue
    const bracket = /\[([a-zA-Z0-9_:/-]+)\]/.exec(line)
    if (bracket) return bracket[1]
    const idAttr = /\b(?:elementId|id)[=:]"?([a-zA-Z0-9_:/-]+)"?/i.exec(line)
    if (idAttr) return idAttr[1]
  }
  return null
}

export function apply(ctx) {
  const fixturePid = Number(process.env.DIVE_FIXTURE_PID || '0')
  const fixtureTitle = process.env.DIVE_FIXTURE_TITLE || 'DSHdive M1 Fixture - A'
  const reportFile = process.env.DIVE_M1_REPORT

  // Approval answerer scoped ONLY to this isolated acceptance run:
  // Explicitly DENY any app other than the test fixture process; allow ONLY the test fixture for this session.
  let deniedApps = []
  let approvedApps = []
  let approvalMode = 'normal'
  let holdApprovalGate = null

  ctx.on('user-questions/request', async (request, next) => {
    const q = request.questions?.[0]
    if (!q || q.id !== 'cua-app-access') return next()
    const subjectName = q.intent?.subject?.name || q.question || ''
    console.log('M1_APPROVAL', approvalMode, subjectName)
    if (approvalMode === 'deny-all') {
      deniedApps.push(subjectName)
      return { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] }
    }
    if (approvalMode === 'allow-fixture' && /dshdive-m1-fixture/i.test(subjectName)) {
      if (holdApprovalGate) {
        await holdApprovalGate()
      }
      approvedApps.push(subjectName)
      return { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] }
    }
    return next()
  }, { global: true, prepend: true })

  // Track post-approval revocation test hook.
  let askPauseHook = null
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (askPauseHook && exec.name === 'cua') {
      const fn = askPauseHook
      askPauseHook = null
      await fn(exec)
    }
    return next()
  }, { global: true, prepend: true })

  const timer = setInterval(async () => {
    if (!ctx.clientModules.graph().entries.some(x => x.id === 'dshdive')) return
    clearInterval(timer)

    const trace = {
      startedAt: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      checks: {},
    }

    let handleA = null
    let handleB = null
    try {
      // Wait for real Windows CUA provider to become active.
      for (let i = 0; i < 80 && !ctx.get('cuaAccess'); i++) {
        await new Promise(r => setTimeout(r, 250))
      }
      assert(ctx.get('cuaAccess'), 'Real Windows cuaAccess provider did not activate')
      const sysStatus = await ctx.get('cuaAccess').systemStatus()
      console.log('M1_SYS_STATUS', JSON.stringify(sysStatus))
      assert.equal(sysStatus.platform, 'windows')
      assert.equal(sysStatus.captureAvailable, true, 'Windows captureAvailable is false')

      const diveSvc = ctx.get('dshdive')
      assert(diveSvc, 'dshdive host service missing')
      const globalStopInfo = diveSvc.globalStop()
      assert.equal(globalStopInfo.available, true, `Global stop unavailable: ${globalStopInfo.reason}`)
      assert.equal(diveSvc.mode(), 'controlled')

      const { id: agentPreset } = await ctx.agentPresets.resolve('standard')
      const mkAgent = async () => ctx.agents.create({
        sessionId: randomUUID(),
        meta: { cwd: process.cwd(), agentPreset },
        setup: async owner => { await ctx.agentPresets.mount(owner, agentPreset) },
      })

      handleA = await mkAgent()
      handleB = await mkAgent()
      const agentA = handleA.agent
      const agentB = handleB.agent

      const panel = ctx.get('dshdiveFixture')
      panel.open(agentA.session.id)
      panel.open(agentB.session.id)
      const runCmd = async (agent, cmd) => {
        const verb=cmd.split(' ')[0]
        if (['takeover','resume','confirm'].includes(verb)) {
          const ticket=panel.ticket(agent.session.id,verb)
          assert(ticket)
          cmd=verb+' @'+ticket+cmd.slice(verb.length)
        }
        const res = await ctx.commands.execute(agent, '/dive ' + cmd, [], new AbortController().signal)
        return res.result
      }

      const callCua = async (agent, method, params = {}) => {
        const response = await agent.runMaintenance(signal => ctx.agents.withInitiator(agent, () => ctx.tools.execute({
          signal,
          log: { turn: 1, step: 1 },
          agent,
          calls: [{ type: 'tool-call', name: 'cua', id: randomUUID(), arguments: JSON.stringify({ method, params }) }],
        })))
        return response.results[0].result
      }

      // 1. Capabilities check
      console.log('M1_STEP 1: getCapabilities & /dive status')
      const capsRes = await callCua(agentA, 'getCapabilities', {})
      assert.equal(capsRes.isError, false, extractText(capsRes))
      const statusA = await runCmd(agentA, 'status')
      assert.equal(statusA.kind, 'success')
      assert.match(statusA.text, /Ctrl\+Alt\+Esc|Ctrl\+Shift\+Pause/)

      // 2. Unauthorized app MUST be denied by DSH CUA consent!
      console.log('M1_STEP 2: listApps & deny unauthorized app')
      const listAppsRes = await callCua(agentA, 'listApps', {})
      assert.equal(listAppsRes.isError, false, extractText(listAppsRes))
      const apps = listAppsRes.value
      assert(Array.isArray(apps) && apps.length > 0, 'listApps returned empty list')

      // Find our standalone disposable WinForms GUI fixture exe in listApps.
      const fixtureApp = apps.find(a=>a.pid === fixturePid && a.isRunning && /dshdive-m1-fixture/i.test(a.displayName))
      assert(fixtureApp, 'No exact matching disposable fixture PID')
      const selector=fixtureApp.id
      panel.select(selector)

      // First: explicitly DENY the fixture for Session B (simulating unauthorized app) -> must fail with APP_ACCESS_DENIED!
      approvalMode = 'deny-all'
      const deniedRes = await callCua(agentB, 'getApp', { selector })
      assert.equal(deniedRes.isError, true, 'Unauthorized app unexpectedly succeeded')
      assert.match(extractText(deniedRes) + ' ' + (deniedRes.error?.message || ''), /denied|APP_ACCESS_DENIED/i)

      // 3. Authorize ONLY Fixture A for Session A (session-only, never persistent)
      console.log('M1_STEP 3: approve Fixture A & listWindows', selector)
      approvalMode = 'allow-fixture'
      const appRes = await callCua(agentA, 'getApp', { selector })
      assert.equal(appRes.isError, false, `getApp failed: ${extractText(appRes)}`)
      const appHandle = appRes.value?.appHandle
      assert(appHandle, 'Missing appHandle from getApp')

      panel.target({appHandle})
      const winsRes = await callCua(agentA, 'listWindows', { appHandle })
      assert.equal(winsRes.isError, false, `listWindows failed: ${extractText(winsRes)}`)
      const windows = winsRes.value || []
      const targetWin = windows.find(w => String(w.title || '').includes(fixtureTitle))
      assert(targetWin && targetWin.windowId, `Fixture window "${fixtureTitle}" not found in ${JSON.stringify(windows)}`)
      const windowId = String(targetWin.windowId)
      panel.target({appHandle,windowId})

      // 4. Real M0 Read-Only Observation: getState (AX tree) + real screenshot!
      console.log('M1_STEP 4: getState & screenshot on window', windowId, JSON.stringify(targetWin))
      const state0 = await callCua(agentA, 'getState', { appHandle, windowId })
      assert.equal(state0.isError, false, `getState failed: ${extractText(state0)}`)
      const snapshotId0 = state0.value?.snapshotId
      const treeText0 = typeof state0.value?.tree === 'string' ? state0.value.tree : JSON.stringify(state0.value)
      assert(snapshotId0, 'Missing snapshotId from getState')
      assert.match(treeText0, /Count:\s*0/, `Expected initial "Count: 0" in AX tree, got: ${treeText0.slice(0, 400)}`)
      const btnId = findElementByText(treeText0, 'Increment fixture counter')

      assert(btnId,'No accessible counter button; refusing coordinate fallback')
      panel.target({appHandle,windowId,elementId:btnId})
      const desktopName = process.env.DIVE_DESKTOP_NAME || 'unknown'
      const shot0 = await callCua(agentA, 'screenshot', { appHandle, windowId })
      let shotAttachment = null
      let screenshotDegradedReason = null
      if (shot0.isError) {
        const errText = extractText(shot0) + ' ' + (shot0.error?.message || '')
        if (/no usable capture size/i.test(errText) && desktopName !== 'Default') {
          // Honest reporting: Windows Graphics Capture returns 0-size on non-active secondary desktops (e.g. sandbox desktop).
          screenshotDegradedReason = `WGC requires active WinSta0\\Default (current desktop: ${desktopName})`
          console.log('M1_NOTE screenshot skipped on non-active desktop:', screenshotDegradedReason)
        } else {
          assert.equal(shot0.isError, false, `screenshot failed: ${errText}`)
        }
      } else {
        shotAttachment = shot0.content?.find(b => b.type === 'image')?.attachment
        assert(shotAttachment && /^sha256:[a-f0-9]{64}$/.test(shotAttachment.attachmentId), 'Valid screenshot attachment missing')
      }

      // Verify projection captured screenshot metadata (when available) and NEVER leaked raw tree text!
      const projA0 = ctx.sessionProjections.stateOf(agentA.session, 'dshdive')
      if (shotAttachment) {
        assert.equal(projA0.view.frame?.ref?.attachmentId, shotAttachment.attachmentId)
      }
      assert.equal(JSON.stringify(projA0).includes('Increment fixture counter'), false, 'Raw AX tree leaked into projection!')

      // Verify Session B isolation: Session B sees zero rows and null frame!
      const projB0 = ctx.sessionProjections.stateOf(agentB.session, 'dshdive')
      assert.equal(projB0.view.rows.length, 0)
      assert.equal(projB0.view.frame, null)

      trace.checks.authorizedCapture = {
        correctWindow: state0.value.windowId === windowId,
        treeRead: Boolean(snapshotId0),
        oneFrame: !!shotAttachment,
        noImplicitActivation: null,
        desktopName,
        ...(shotAttachment
          ? { screenshotBytes: shotAttachment.bytes, screenshotDims: `${shotAttachment.width}x${shotAttachment.height}` }
          : { screenshotDegradedReason }),
      }

      // 5. Real M1 Controlled Single Mutation on Fixture A + Post-Action Re-Observe Verification!
      console.log('M1_STEP 5: single controlled mutation btnId=', btnId)
      const usedMethod = 'click'
      const mutRes = await callCua(agentA, 'click', { appHandle, windowId, snapshotId: snapshotId0, elementId: btnId })
      console.log('M1_STEP 5 click result:', JSON.stringify(mutRes.value || mutRes.error))
      assert.equal(mutRes.isError, false, `Controlled fixture mutation failed: ${extractText(mutRes)}`)

      // Allow WinForms UI thread to settle its click handler and update accessible name.
      await new Promise(r => setTimeout(r, 180))

      // Re-observe with fresh getState (+ screenshot on active desktop) to verify count became 1!
      const state1 = await callCua(agentA, 'getState', { appHandle, windowId })
      assert.equal(state1.isError, false, `Post-action getState failed: ${extractText(state1)}`)
      const treeText1 = typeof state1.value?.tree === 'string' ? state1.value.tree : JSON.stringify(state1.value)
      assert.match(treeText1, /Count:\s*1/, `Expected post-action "Count: 1", got: ${treeText1.slice(0, 400)}`)

      if (shotAttachment) {
        const shot1 = await callCua(agentA, 'screenshot', { appHandle, windowId })
        assert.equal(shot1.isError, false)
      }
      const v=panel.verification(agentA.session.id)
      assert.equal(v.status,'observed')
      const ok=await runCmd(agentA,'confirm '+v.actionId)
      assert.equal(ok.kind,'success')
      assert.ok(diveSvc.metrics().verifiedCount >= 1, 'SnapshotGuard did not confirm post-action verification')
      await runCmd(agentA, 'status')
      const projA1 = ctx.sessionProjections.stateOf(agentA.session, 'dshdive')
      assert.equal(projA1.view.verified, 'verified')

      trace.checks.fixtureRoundTrip = {
        explicitApproval: approvedApps.length > 0,
        verifiedNewObservation: /Count:\s*1/.test(treeText1) && projA1.view.verified === 'verified',
        simulatedPanel: true,
        actionMethod: usedMethod,
      }

      // 6. Confirming an observed result releases the lease.
      console.log('M1_STEP 6: lease contention, post-approval revocation, takeover, global stop')
      assert.equal(diveSvc.lease(agentA.session.id).state,'free')
      // 7. Post-approval revocation: pause/takeover concurrently while call is in pre-execute approval -> 0 native dispatch!
      let takeoverPromise = null
      askPauseHook = async () => {
        takeoverPromise = runCmd(agentA, 'takeover')
        await Promise.resolve()
      }
      const revokedRes = await callCua(agentA, 'click', { appHandle, windowId, elementId:btnId, snapshotId:state1.value.snapshotId })
      const takeoverRes = await takeoverPromise
      assert.equal(takeoverRes.kind, 'success', `takeover command failed: ${takeoverRes.text}`)
      assert.equal(revokedRes.isError, true, 'Post-approval takeover failed to block click')
      assert.match(extractText(revokedRes) + ' ' + (revokedRes.error?.message || ''), /MANUAL_CONTROL|暂停|受限/)
      assert.equal(diveSvc.diveState(agentA), 'MANUAL_CONTROL')
      assert.equal(diveSvc.lease(agentA.session.id).state, 'free')

      // Under MANUAL_CONTROL, AI cannot re-acquire control until explicit /dive resume.
      const stillBlocked = await callCua(agentA, 'click', { appHandle, windowId, x: 10, y: 10 })
      assert.equal(stillBlocked.isError, true)

      // Explicit /dive resume re-enables, requires re-observe before mutating!
      const resCmd = await runCmd(agentA, 'resume')
      assert.equal(resCmd.kind, 'success')
      const noReobsBlock = await callCua(agentA, 'click', { appHandle, windowId, x: 10, y: 10 })
      assert.equal(noReobsBlock.isError, true)
      assert.match(extractText(noReobsBlock) + ' ' + (noReobsBlock.error?.message || ''), /重新观察/)

      // 8. Synthetic message only, not a physical hotkey test (Win32 WM_HOTKEY to RegisterHotKey watcher thread)!
      const psPost = [
        'Add-Type -TypeDefinition @"',
        'using System;',
        'using System.Runtime.InteropServices;',
        'public static class PostMsgE2E {',
        '  [DllImport("user32.dll", SetLastError=true)]',
        '  public static extern bool PostThreadMessage(uint idThread, uint Msg, UIntPtr wParam, IntPtr lParam);',
        '}',
        '"@',
        `$ok = [PostMsgE2E]::PostThreadMessage([uint32]${globalStopInfo.threadId}, [uint32]0x0312, [UIntPtr]::new([uint32]7419), [IntPtr]::Zero)`,
        'if (-not $ok) { exit 1 }',
      ].join('\n')
      const posted = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(psPost, 'utf16le').toString('base64')],
        { windowsHide: true },
      )
      assert.equal(posted.status, 0, 'Failed to post WM_HOTKEY to global stop watcher')

      for (let i = 0; i < 40 && diveSvc.diveState(agentA) !== 'PAUSED'; i++) {
        await new Promise(r => setTimeout(r, 50))
      }
      assert.equal(diveSvc.diveState(agentA), 'PAUSED', `Global stop did not pause agentA (state=${diveSvc.diveState(agentA)})`)
      const postStopBlocked = await callCua(agentA, 'getState', { appHandle, windowId })
      assert.equal(postStopBlocked.isError, true, 'CUA call succeeded after global emergency stop!')

      trace.checks.unfocusedStop = {
        hostUnfocused: null,
        syntheticMessage: posted.status===0,
        stopReceived: diveSvc.diveState(agentA)==='PAUSED',
        noNewDispatch:postStopBlocked.isError,
        hotkey: globalStopInfo.hotkey,
      }
      trace.checks.sessionIsolation = {
        correctSessionVisible: !!shotAttachment && projA0.view.frame?.ref?.attachmentId===shotAttachment.attachmentId,
        crossSessionDenied: projB0.view.rows.length===0 && !projB0.view.frame,
        remoteDenied: null,
      }
      trace.checks.revokeScope = {
        revoked: null,
        oldFrameCleared: !!shotAttachment && !ctx.sessionProjections.stateOf(agentA.session,'dshdive').view.frame,
        windowMismatchDenied: null,
        unauthorizedAppDenied: deniedApps.length > 0 && deniedRes.isError,
      }
      trace.checks.inputSettlement = {
        postApprovalRevocationDenied:revokedRes.isError && takeoverRes.kind==='success',
        heldInputCleared:null,
        unknownFrozen:null,
        coveredPaths:null,
      }

      // 9. Final privacy scan across projection state
      const finalProj = JSON.stringify(ctx.sessionProjections.stateOf(agentA.session, 'dshdive'))
      assert.equal(finalProj.includes('Increment fixture counter'), false)
      assert.equal(finalProj.includes('C:\\'), false)

      trace.completedAt = new Date().toISOString()
      trace.metrics = diveSvc.metrics()
      trace.ok = true

      if (reportFile) writeFileSync(reportFile, JSON.stringify(trace, null, 2))
      await handleA.dispose()
      await handleB.dispose()
      console.log('DIVE_M1_E2E_OK')
    } catch (e) {
      trace.ok = false
      trace.error = e?.message || String(e)
      if (reportFile) {
        try { writeFileSync(reportFile, JSON.stringify(trace, null, 2)) } catch {}
      }
      console.error('DIVE_M1_E2E_ERROR', e?.stack || e?.message || String(e))
      if (handleA) await handleA.dispose().catch(() => {})
      if (handleB) await handleB.dispose().catch(() => {})
    }
  }, 300)

  ctx.effect(() => () => clearInterval(timer))
}
