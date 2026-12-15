import test from 'node:test'
import assert from 'node:assert/strict'
import { GlobalStopWatcher } from '../src/global-stop.js'

test('GlobalStopWatcher cleanly reports disabled state when disabled by config', async () => {
  const watcher = new GlobalStopWatcher({ enabled: false })
  const st = await watcher.start()
  assert.equal(st.available, false)
  assert.equal(st.reason, 'disabled-by-config')
  watcher.dispose()
})

