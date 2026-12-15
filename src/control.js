import { randomUUID } from 'node:crypto'

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
const loopback = new Set(['::1', '127.0.0.1', '::ffff:127.0.0.1'])
export const protectedVerbs = new Set(['task','steer','resume','release','confirm','bind','takeover'])

// Use the Host's authenticated WebServer. No listening socket or separate daemon.
// The slash command handler receives no Peer in rc.2, so require a one-use ticket.
export class ControlLinks {
  #links = new Map()
  #timer
  constructor(onLoss, now = Date.now, ttl = 6500) {
    this.onLoss = onLoss
    this.now = now
    this.ttl = ttl
    this.#timer = setInterval(() => {
      for (const id of this.#links.keys()) this.live(id)
    }, 500)
    this.#timer.unref()
  }

  close(id,notify=true) {
    const link = this.#links.get(id)
    if (!link) return
    this.#links.delete(id)
    if (notify) this.onLoss(id)
  }

  live(id) {
    const link = this.#links.get(id)
    if (!link) return false
    if (link.until > this.now()) return true
    this.close(id)
    return false
  }

  invalidate(id) {
    const link = this.#links.get(id)
    if (link) link.ticket = null
  }

  consume(id, verb, token) {
    if (!this.live(id)) return false
    const link = this.#links.get(id)
    if (!link.ticket || link.ticket.verb !== verb || link.ticket.token !== token || link.ticket.until <= this.now()) return false
    link.ticket = null
    return true
  }

  request(req, peer) {
    const h = req.headers
    if (req.method !== 'POST' || peer?.principal?.kind !== 'owner' || peer.signal?.aborted ||
        !loopback.has(req.socket?.remoteAddress) || h['sec-fetch-site'] !== 'same-origin' ||
        !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(h.origin) ||
        h.origin.split('://')[1] !== h.host) return null
    const id = h['x-dive-session']
    const panel = h['x-dive-panel']
    const verb = h['x-dive-verb']
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(id) ||
      typeof panel !== 'string' || !uuid.test(panel)) return null
    const active = this.live(id)
    const link = this.#links.get(id)
    if (active && link.panel !== panel) return null
    if (verb === 'close') {
      if (active) this.close(id)
      return {}
    }
    if (verb === 'open' && !active && this.#links.size < 32) {
      this.#links.set(id, {panel, until: this.now() + this.ttl})
      return {}
    }
    if (!active) return null
    if (verb === 'pulse' || verb === 'open') {
      link.until = this.now() + this.ttl
      return {}
    }
    if (!protectedVerbs.has(verb)) return null
    link.ticket = {verb, token:randomUUID(), until:this.now()+3000}
    return {ticket:link.ticket.token}
  }

  dispose() {
    clearInterval(this.#timer)
    this.#links.clear()
  }
}
