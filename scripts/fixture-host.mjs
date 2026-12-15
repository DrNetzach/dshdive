// Only copied into a disposable QA profile. It simulates the panel; never bundled.
import {randomUUID} from 'node:crypto'
import {setup} from './runtime.js'
import {parseCuaArguments} from './snapshot-guard.js'
export const name='dshdive'
export const inject=['sessionProjections','commands','tools','agents']

export async function apply(ctx) {
  const panels=new Map()
  let links, snapshots, selector, target
  function panel(id, verb) {
    const req={method:'POST', socket:{remoteAddress:'127.0.0.1'},headers:{
      host:'localhost',origin:'http://localhost','sec-fetch-site':'same-origin',
      'x-dive-session':id,'x-dive-panel':panels.get(id),'x-dive-verb':verb}}
    return links.request(req,{principal:{kind:'owner'}})
  }
  await setup(ctx,{
    attach(l,s) {links=l; snapshots=s},
    check(exec) {
      if(exec.name==='cua_run_code') return 'Fixture forbids programs'
      if(exec.name!=='cua') return
      const {method,params}=parseCuaArguments(exec.arguments)
      if(!panels.has(exec.agent?.session?.id)) return 'Unknown fixture session'
      if(['listApps','getCapabilities'].includes(method)) return
      if(method==='getApp' && selector && params.selector===selector) return
      if(method==='listWindows' && target?.appHandle && params.appHandle===target.appHandle) return
      if(['getState','screenshot','click'].includes(method) && target?.windowId &&
        params.windowId===target.windowId && params.appHandle===target.appHandle &&
        (method!=='click' || (target.elementId && params.elementId===target.elementId))) return
      return 'Outside disposable fixture'
    },
  })
  const remove=ctx.reflect.provide('dshdiveFixture',{
    open(id){panels.set(id,randomUUID());panel(id,'open')},
    select(app){selector=app},
    target(params){target=params},
    ticket(id,verb){return panel(id,verb)?.ticket},
    verification(id){return snapshots.sessionState(id).verification},
  })
  const timer=setInterval(()=>{for(const id of panels.keys()) panel(id,'pulse')},1500)
  ctx.effect(()=>()=>{clearInterval(timer);remove?.()},'fixture.cleanup')
}
