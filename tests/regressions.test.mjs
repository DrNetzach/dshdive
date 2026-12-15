import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ControlLinks } from '../src/control.js'
import { SnapshotGuard } from '../src/snapshot-guard.js'
import { DesktopLeaseManager } from '../src/lease.js'
import { SessionBrakes } from '../src/safety.js'

const target={appHandle:'A',windowId:'win'}
const call=(method,params=target)=>({method,params})
const observation=(snapshotId='s1')=>({isError:false,value:{snapshotId,windowId:'win'}})
const run=(g,method,params=target,fn=async()=>observation())=>g.runSerialized('A','cua',call(method,params),undefined,fn)
const check=(g,method,params=target)=>g.checkCall('A','cua',call(method,params))
const temp=t=>{
  const leaseDir=mkdtempSync(join(tmpdir(),'dive-030-'))
  t.after(()=>rmSync(leaseDir,{force:true,recursive:true}))
  return {leaseDir,desktopId:'test'}
}
const stop={status:()=>({available:true})}
const agent=id=>({id,session:{id},status:'idle',cancelled:0,queued:0,cancel(){this.cancelled++},followup(){this.queued++}})

test('late screenshot, wrong app and wrong window cannot validate a click',async()=>{
  const g=new SnapshotGuard()
  await run(g,'getState')
  const delayed=Promise.withResolvers()
  const old=run(g,'screenshot',target,()=>delayed.promise)
  await run(g,'click')
  delayed.resolve({isError:false,value:{windowId:'win',bounds:{x:1}}})
  assert.equal((await old).isError,true)
  await run(g,'getState',{...target,appHandle:'B'})
  await run(g,'getState',{...target,windowId:'wrong'})
  assert.equal(g.sessionState('A').verification.status,'pending')
  assert.match(check(g,'click'),/验证/)
  await run(g,'getState')
  const v=g.sessionState('A').verification
  assert.equal(v.status,'observed')
  assert.match(check(g,'click'),/验证/)
  assert.equal(g.confirm('A',v.actionId),true)
  assert.equal(g.confirm('A',v.actionId),false)
})

test('target-specific resume, changed layout and stale pointers',async()=>{
  const g=new SnapshotGuard()
  g.invalidateSession('A',{requireReobserve:true})
  await run(g,'getState',{...target,appHandle:'B'})
  assert.match(check(g,'click'),/重新观察/)
  await run(g,'getState',target,async()=>({isError:false,value:{...observation().value,bounds:{width:5}}}))
  for(const method of ['click','mouseMove','invoke']) {
    assert.match(check(g,method,{...target,elementId:'e',snapshotId:'old'}),/snapshotId/)
  }
  await run(g,'screenshot',target,async()=>({isError:false,value:{windowId:'win',bounds:{width:10}}}))
  assert.match(check(g,'click',{...target,elementId:'e',snapshotId:'s1'}),/snapshotId/)
  assert.ok(check(g,'unrecognizedMethod'))
})

test('unknown writes freeze until explicit recovery',async()=>{
  const g=new SnapshotGuard()
  await run(g,'getState')
  await assert.rejects(run(g,'click',target,async()=>{throw Error('lost response')}))
  await run(g,'getState')
  assert.match(check(g,'click'),/未知/)
})

test('released and expired epochs stay fenced including after a successor',async t=>{
  const conf=temp(t)
  const m=new DesktopLeaseManager(conf)
  const n=new DesktopLeaseManager(conf)
  const a={sessionId:'s',runId:'r',epoch:7}
  assert.ok((await m.acquire(a)).ok)
  await m.release(a)
  const b={sessionId:'b',runId:'b',epoch:1}
  assert.ok((await n.acquire(b)).ok)
  await n.release(b)
  for(const epoch of [6,7]) assert.equal((await m.acquire({...a,epoch})).reason,'STALE_LEASE_EPOCH')
  assert.ok((await m.acquire({...a,epoch:8})).ok)
  await m.dispose()
  await n.dispose()
})

test('manual control and uncertain cleanup freeze other Hosts',async t=>{
  const leaseOptions=temp(t)
  const a=agent('a')
  const gate=Promise.withResolvers()
  const b=new SessionBrakes({get:()=>({releaseInputs:()=>gate.promise})},{leaseOptions,globalStop:stop})
  const other=new DesktopLeaseManager(leaseOptions)
  const task=b.command(a,'takeover')
  assert.equal((await b.command(a,'steer','late')).kind,'error')
  gate.resolve()
  assert.equal((await task).kind,'success')
  const owner={sessionId:'other',runId:'x',epoch:1}
  assert.equal((await other.acquire(owner)).reason,'DESKTOP_FROZEN')
  assert.equal((await b.command(a,'resume')).kind,'success')
  assert.ok((await other.acquire(owner)).ok)
  await other.dispose()
  await b.dispose()
})

test('stop, pause and disconnect deny task/steer and do not cancel unrelated agents',async t=>{
  const a=agent('a'), idle=agent('unrelated')
  const b=new SessionBrakes({agents:{list:()=>[a,idle]}},{leaseOptions:temp(t),globalStop:stop})
  await b.command(idle,'status')
  for(const verb of ['stop','pause','disconnect']) {
    if(verb==='disconnect') await b.onClientDisconnect('a')
    else await b.command(a,verb)
    for(const op of ['steer','task']) assert.equal((await b.command(a,op,'no')).kind,'error')
    assert.equal(a.queued,0)
    assert.equal((await b.command(a,'resume')).kind,'success')
  }
  await b.emergencyStopAll()
  assert.equal(idle.cancelled,0)
  await b.dispose()
})

test('local owner only, ticket binding, expiry, pulse loss and reconnect',()=>{
  let time=0
  const lost=[]
  const links=new ControlLinks(id=>lost.push(id),()=>time,5000)
  const peer={principal:{kind:'owner'}}
  const panel=randomUUID()
  const req=(verb,address='127.0.0.1')=>({method:'POST',socket:{remoteAddress:address},headers:{
    origin:'http://localhost:9090',host:'localhost:9090','sec-fetch-site':'same-origin','x-dive-panel':panel,'x-dive-session':'s','x-dive-verb':verb,
  }})
  try {
    assert.equal(links.request(req('open','192.0.2.1'),peer),null)
    assert.equal(links.request(req('open'),{principal:{kind:'guest'}}),null)
    assert.ok(links.request(req('open'),peer))
    const {ticket}=links.request(req('resume'),peer)
    assert.equal(links.consume('other','resume',ticket),false)
    assert.equal(links.consume('s','steer',ticket),false)
    assert.equal(links.consume('s','resume',ticket),true)
    assert.equal(links.consume('s','resume',ticket),false)
    const stale=links.request(req('task'),peer).ticket
    time+=3001
    assert.equal(links.consume('s','task',stale),false)
    time+=2000
    assert.equal(links.request(req('pulse'),peer),null)
    assert.deepEqual(lost,['s'])
    assert.ok(links.request(req('open'),peer))
    links.request(req('close'),peer)
    assert.equal(links.live('s'),false)
  } finally {links.dispose()}
})

test('readonly build and damaged control file fail closed',async t=>{
  const b=new SessionBrakes({},{globalStop:stop,readOnly:true,leaseOptions:temp(t)})
  assert.equal(b.mode(),'readonly')
  assert.ok(b.check({agent:agent('a'),name:'cua_run_code'}))
  writeFileSync(b.leases.leaseFile+'.control','{')
  assert.ok(b.leases.frozen())
  await assert.rejects(b.leases.acquire({sessionId:'abc',runId:'run',epoch:1}))
  await b.dispose()
})

test('binding uses only fresh observations from this session and blocks a different window', async()=>{
  const g=new SnapshotGuard()
  await run(g,'getState')
  const [{id}]=g.choices('A')
  assert.equal(g.bind('B',id),false)
  assert.equal(g.bind('A',id),true)
  assert.ok(check(g,'getState',{appHandle:'other',windowId:'win'}))
  assert.ok(check(g,'screenshot',{appHandle:'A',windowId:'other'}))
  assert.equal(check(g,'getState'),undefined)
  assert.equal(g.bind('A','clear'),true)
  assert.equal(check(g,'getState',{appHandle:'other',windowId:'win'}),undefined)
  g.invalidateSession('A')
  assert.equal(g.bind('A',id),false)
})

test('release entry: local control route, session guard, ticket reuse, disconnection and unload',async t=>{
  const {apply}=await import('../src/host.js')
  const original=process.env.DIVE_LEASE_DIR
  process.env.DIVE_LEASE_DIR=temp(t).leaseDir
  const disposers=[]
  let route,handler,guard,svc
  const ctx={
    inject(_,fn){fn(this)},
    effect(cb){disposers.unshift(cb())},
    on(){},
    webServer:{register(r){route=r;return ()=>{route=null}}},
    tools:{guard(g){guard=g}},
    sessionProjections:{register(){return {stateOf(){return null}}}},
    commands:{register(d){handler=d.handler}},
    reflect:{provide(_,value){svc=value}},
  }
  const a=agent('s')
  try {
    await apply(ctx,{readOnly:false})
    assert.equal(svc.mode(),'readonly')
    assert.equal(route.auth,'required')
    const id=randomUUID()
    const hit=(verb,kind='owner')=>{
      let status,body
      route.handler({method:'POST',socket:{remoteAddress:'127.0.0.1'},headers:{host:'localhost',origin:'http://localhost',
        'sec-fetch-site':'same-origin','x-dive-panel':id,'x-dive-verb':verb,'x-dive-session':'s'}},
        {writeHead(n){status=n},end(raw){body=JSON.parse(raw)}},{principal:{kind}})
      return {status,...body}
    }
    assert.equal(hit('open','remote').status,403)
    assert.equal(hit('open').status,200)
    assert.equal(hit('pulse').mode,'readonly')
    const cmd=rawInput=>handler({agent:a,rawInput})
    const arg='task @'+hit('task').ticket+' test'
    assert.equal((await cmd(arg)).kind,'success')
    assert.equal((await cmd(arg)).kind,'error')
    assert.equal(a.queued,1)
    const pending=hit('steer').ticket
    await cmd('stop')
    assert.equal((await cmd('steer @'+pending+' late')).kind,'error')
    assert.equal((await cmd('resume @'+hit('resume').ticket)).kind,'success')
    assert.equal(hit('close').status,200)
    assert.ok(guard({agent:a,name:'cua',arguments:call('getState')}))
    assert.equal(hit('open').status,200)
    assert.ok(guard({agent:a,name:'cua',arguments:call('getState')}))
    await svc.onClientDisconnect('s')
  } finally {
    for(const fn of disposers) await fn()
    if (original===undefined) delete process.env.DIVE_LEASE_DIR
    else process.env.DIVE_LEASE_DIR=original
  }
  assert.equal(route,null)
})

test('in-flight cleanup keeps the lease until input settlement, including concurrent steer and stop',async t=>{
  const opts=temp(t)
  const entered=Promise.withResolvers(), done=Promise.withResolvers()
  const b=new SessionBrakes({get:()=>({releaseInputs:()=>{entered.resolve();return done.promise}})},{leaseOptions:opts,globalStop:stop})
  const a=agent('A')
  const exec=method=>b.dispatch({agent:a,name:'cua',arguments:call(method)},async()=>observation())
  assert.equal((await exec('getState')).isError,false)
  assert.equal((await exec('click')).isError,false)
  const steer=b.command(a,'steer','never')
  await entered.promise
  assert.equal(b.leases.inspect('A').state,'owned')
  const paused=b.command(a,'stop')
  done.resolve()
  assert.equal((await steer).kind,'error')
  await paused
  assert.equal(a.queued,0)
  assert.equal(b.leases.inspect('A').state,'free')
  await b.dispose()
})
