// Installed only in the disposable QA profile, never part of the plugin package.
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'

export const name = 'dive-qa'
export const inject = ['agents', 'agentPresets', 'clientModules', 'tools', 'commands', 'sessionProjections']

export function apply(ctx) {
  const timer = setInterval(async () => {
    if (!ctx.clientModules.graph().entries.some(x => x.id === 'dshdive')) return
    clearInterval(timer)
    try {
      const native = process.env.DIVE_NATIVE === '1'
      const { id: agentPreset } = await ctx.agentPresets.resolve(native ? 'standard' : undefined)
      const handle = await ctx.agents.create({
        sessionId: randomUUID(),
        meta: { cwd: process.cwd(), agentPreset },
        setup: async owner => { await ctx.agentPresets.mount(owner, agentPreset) },
      })
      const agent = handle.agent
      assert(ctx.commands.find(agent, 'dive'), 'Command /dive not registered')

      const diveSvc = ctx.get('dshdive')
      assert(diveSvc && diveSvc.version === '0.3.0', 'dshdive host service missing')
      const stopInfo = diveSvc.globalStop()
      assert.equal(diveSvc.mode(), 'readonly')
      assert.equal(stopInfo.available, false)
      for (const method of ['click','getApp','typeText','launchApp']) {
        assert(ctx.tools.checkGuards({agent,name:'cua',arguments:{method,params:{}}}))
      }
      assert(ctx.tools.checkGuards({agent,name:'cua_run_code',arguments:{}}))

      const command = async cmd => {
        const run = await ctx.commands.execute(agent, '/dive ' + cmd, [], new AbortController().signal)
        assert.equal(run.result.kind, 'success', run.result.text)
        return run.result.text
      }

      const status = await command('status')
      assert.match(status, /DSHdive/)

      if (native) {
        for (let i = 0; i < 60 && !ctx.get('cuaAccess'); i++) await new Promise(r => setTimeout(r, 200))
        assert(ctx.get('cuaAccess'), 'CUA provider unavailable')
        const system = await ctx.get('cuaAccess').systemStatus()
        assert.equal(system.platform, 'windows')
        console.log('DIVE_SYSTEM', JSON.stringify({ captureAvailable: system.captureAvailable, locked: system.sessionLocked }))
        const method = ctx.tools.get('cua', agent) ? 'cua' : 'cua_run_code'
        assert(ctx.tools.get(method, agent), 'No exposed CUA tool on preset ' + agentPreset)
        const args = method === 'cua'
          ? { method: 'getCapabilities', params: {} }
          : { description: 'Query Windows CUA capabilities', code: 'console.log((await cua.getCapabilities()).platform)' }
        const response = await agent.runMaintenance(signal => ctx.agents.withInitiator(agent, () => ctx.tools.execute({
          signal, agent, calls: [{ type: 'tool-call', name: method, id: randomUUID(), arguments: JSON.stringify(args) }],
        })))
        const received = response.results[0].result
        assert(!received.isError, received.error?.message?.slice(0, 300))
        assert.match(JSON.stringify(received.content), /windows/i)
      }

      const testCall = { agent, name: 'cua', arguments: { method: 'getState' } }
      assert.equal(ctx.tools.checkGuards(testCall), undefined)
      await command('pause')
      assert(ctx.tools.checkGuards(testCall))
      await command('stop')
      for (const cmd of ['resume','steer test','task test','takeover']) {
        const denied = await ctx.commands.execute(agent, '/dive '+cmd, [], new AbortController().signal)
        assert.equal(denied.result.kind, 'error')
      }
      assert(ctx.tools.checkGuards(testCall))
      await command('inspect-apps')
      await command('clear')
      const view = ctx.sessionProjections.stateOf(agent.session, 'dshdive')
      assert.equal(view.view.rows.length, 0)
      await handle.dispose()
      console.log('DIVE_QA_OK', status)
    } catch (e) {
      console.error('DIVE_QA_ERROR', e.message?.slice(0, 500), e.cause?.code, e.cause?.message?.slice(0, 330))
    }
  }, 300)
  ctx.effect(() => () => clearInterval(timer))
}
