import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { GlobalStopWatcher } from '../src/global-stop.js'
import { isPidAlive } from '../src/lease.js'

test('GlobalStopWatcher registers real Windows RegisterHotKey, handles WM_HOTKEY, and exits cleanly', { skip: process.platform !== 'win32' }, async () => {
  const events = []
  const watcher = new GlobalStopWatcher({
    enabled: true,
    onTrigger(info) { events.push(info) },
  })
  let pid = null
  try {
    const st = await watcher.start(8000)
    assert.equal(st.available, true, `GlobalStop failed to start: ${st.reason}`)
    assert.ok(st.hotkey === 'Ctrl+Alt+Esc' || st.hotkey === 'Ctrl+Shift+Pause', `Unexpected hotkey: ${st.hotkey}`)
    assert.ok(Number.isSafeInteger(st.pid) && st.pid > 0)
    assert.ok(Number.isSafeInteger(st.threadId) && st.threadId > 0)
    pid = st.pid

    // Post real Win32 WM_HOTKEY (0x0312, id=7419) directly to the watcher's message loop thread
    // to verify end-to-end OS message dispatch without disturbing user keyboard state.
    const t0 = performance.now()
    const ps = [
      'Add-Type -TypeDefinition @"',
      'using System;',
      'using System.Runtime.InteropServices;',
      'public static class PostMsg {',
      '  [DllImport("user32.dll", SetLastError=true)]',
      '  public static extern bool PostThreadMessage(uint idThread, uint Msg, UIntPtr wParam, IntPtr lParam);',
      '}',
      '"@',
      `$ok = [PostMsg]::PostThreadMessage([uint32]${st.threadId}, [uint32]0x0312, [UIntPtr]::new([uint32]7419), [IntPtr]::Zero)`,
      '$err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()',
      'if (-not $ok) { Write-Error "PostThreadMessage failed err=$err"; exit 1 }',
    ].join('\n')
    const encoded = Buffer.from(ps, 'utf16le').toString('base64')
    const sent = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], { windowsHide: true, encoding: 'utf8' })
    assert.equal(sent.status, 0, `PostThreadMessage failed: ${sent.stderr}`)

    // Wait briefly for stdout JSON delivery.
    for (let i = 0; i < 40 && events.length === 0; i++) {
      await new Promise(r => setTimeout(r, 25))
    }
    const elapsedMs = performance.now() - t0
    assert.equal(events.length, 1, 'Expected exactly one global stop trigger')
    assert.equal(events[0].source, 'global-hotkey')
    assert.equal(events[0].hotkey, st.hotkey)
    assert.ok(elapsedMs < 5000, `Unexpectedly slow delivery: ${elapsedMs}ms`)
  } finally {
    watcher.dispose()
  }

  // Verify zero process leak after dispose().
  for (let i = 0; i < 30 && pid && isPidAlive(pid); i++) {
    await new Promise(r => setTimeout(r, 50))
  }
  assert.equal(isPidAlive(pid), false, `GlobalStopWatcher child PID ${pid} leaked after dispose`)
})
