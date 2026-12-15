// DSHdive 0.3.0 — Native DSH Host Plugin (M0 / M0.5 / M1).
// Single-bundle Cordis plugin: zero DSH core edits, zero competing CUA providers,
// native sessionProjections + commands + tools.guard + tools/execute + cross-process
// desktop lease + snapshot consistency guard + Windows unfocused Ctrl+Alt+Esc stop.
import { ControlLinks, protectedVerbs } from './control.js'
import { CLEAR, projection } from './projection.js'
import { SessionBrakes } from './safety.js'
import { DesktopLeaseManager } from './lease.js'
import { SnapshotGuard } from './snapshot-guard.js'
import { GlobalStopWatcher } from './global-stop.js'

export async function setup(ctx, fixture = null) {
  const leases = new DesktopLeaseManager()
  const snapshots = new SnapshotGuard()
  let brakes
  const links = new ControlLinks(id => {
    void brakes.onClientDisconnect(id)
  })

  const globalStop = new GlobalStopWatcher({
    onTrigger(info) {
      ctx.logger?.warn?.(`DSHdive global emergency stop triggered (${info.hotkey})`)
      if (!brakes) return
      void brakes.emergencyStopAll('global-hotkey')
      // Record a durable /dive stop receipt in active sessions so Client panels update live.
      const list = brakes.managedAgents()
      for (const agent of list) {
        void ctx.commands?.execute?.(agent, '/dive stop --source=global-hotkey', [], new AbortController().signal).catch(() => {})
      }
    },
  })

  // Locked distribution. An instrumented fixture run cannot certify this tarball for desktop writing.
  const readOnly = !fixture
  brakes = new SessionBrakes(ctx, { leases, snapshots, globalStop, readOnly, hasControl: id => links.live(id) })
  fixture?.attach(links, snapshots)
  ctx.inject(['webServer'], scope => {
    const unregister = scope.webServer.register({
      kind: 'exact', path: '/dshdive/control', auth: 'required',
      handler(req, res, peer) {
        const data = links.request(req, peer)
        res.writeHead(data ? 200 : 403, {'Content-Type':'application/json','Cache-Control':'no-store'})
        if (data && req.headers['x-dive-verb'] === 'pulse') {
          const id = req.headers['x-dive-session']
          const agent = brakes.managedAgents().find(a => a.session?.id === id)
          data.mode = brakes.mode()
          data.choices = snapshots.choices(id)
          if (agent) {
            data.state = brakes.diveState(agent)
            const v = snapshots.sessionState(id).verification
            data.verification = v.status
            if (v.status === 'observed') data.action = v.actionId
          }
        }
        res.end(JSON.stringify(data ?? {}))
      },
    })
    scope.effect(() => unregister,'dshdive.local-control')
  })

  // Start the OS-level unfocused hotkey watcher cleanly (non-blocking if slow,
  // with bounded startup check so capability status reflects reality immediately).
  const stopStatus = readOnly ? globalStop.status() : await globalStop.start(6000)

  ctx.effect(() => () => {
    globalStop.dispose()
    links.dispose()
    return brakes.dispose()
  }, 'dshdive.cleanup')

  // Guard runs synchronously AFTER tools/pre-execute & user approval.
  ctx.tools.guard(exec => brakes.check(exec) || fixture?.check(exec))

  // Around-dispatch covers direct cua, outer cua_run_code, AND nested PTC cua sub-calls.
  ctx.on('tools/execute', (exec, next) => brakes.dispatch(exec, next), { global: true })

  // Observe desensitized CUA target metadata only (never subscribe to cua/operation-prepare text).
  ctx.on('cua/operation-submit', event => {
    if (event?.sessionId && event?.target) {
      brakes.recordTarget(event.sessionId, {
        appName: event.target.appName,
        appId: event.target.appId,
        windowId: event.target.windowId,
      })
    }
  }, { global: true })

  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') brakes.onAgentIdle(agent)
  }, { global: true })

  ctx.on('agent/disposed', ({ agent }) => {
    links.close(agent.session?.id, false)
    return brakes.drop(agent)
  }, { global: true })

  const view = await ctx.sessionProjections.register(projection)

  ctx.commands.register({
    name: 'dive',
    description: 'DSHdive · 实时桌面观察、任务修正、人工接管与急停控制',
    input: { hint: 'status | pause | stop | inspect-apps | clear，其他控制请用本机面板' },
    recordInput: false,
    async handler({ agent, rawInput }) {
      const trimmed = rawInput.trim()
      const spaceIdx = trimmed.search(/\s/)
      const verb = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase() || 'status'
      let arg = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim()
      try {
        const id = agent.session?.id
        if (protectedVerbs.has(verb)) {
          const ticket = /^@([a-f0-9-]{36})(?:\s+|$)/i.exec(arg)
          if (!ticket || !links.consume(id, verb, ticket[1])) {
            return {kind:'error', text:'DSHdive · 当前指令需要本机已连接的会话面板。'}
          }
          arg = arg.slice(ticket[0].length)
        }
        if (['pause','hold','stop','takeover'].includes(verb)) links.invalidate(id)
        if (verb === 'clear') {
          return { kind: 'success', text: CLEAR }
        }
        return await brakes.command(agent, verb, arg, view.stateOf(agent.session))
      } catch {
        return { kind: 'error', text: 'DSHdive · 未能确认操作，请检查当前会话及 DSH 原生停止状态。' }
      }
    },
  })

  // Expose read-only in-process inspection handle for diagnostics & acceptance probes (no remote endpoint).
  const service = Object.freeze({
    version: '0.3.0',
    mode: () => brakes.mode(),
    globalStop: () => globalStop.status(),
    lease: sessionId => leases.inspect(sessionId),
    metrics: () => snapshots.metrics,
    diveState: agent => brakes.diveState(agent),
    emergencyStopAll: source => brakes.emergencyStopAll(source),
    onClientDisconnect: sessionId => brakes.onClientDisconnect(sessionId),
  })
  const removeService = ctx.reflect?.provide?.('dshdive', service)
  if (typeof removeService === 'function') {
    ctx.effect(() => () => { void removeService() }, 'dshdive.service')
  }

  ctx.logger?.info?.(
    `DSHdive 0.3.0 ready (mode=${brakes.mode()}, globalStop=${stopStatus.available ? stopStatus.hotkey : stopStatus.reason})`,
  )
}
