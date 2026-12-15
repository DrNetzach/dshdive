// Minimal event/DOM model for deterministic command tests when a browser is unavailable.
import {runInNewContext} from 'node:vm'

class Element {
  constructor(tag, text='') {
    this.tag=tag
    this.text=text
    this.style={}
    this.children=[]
    this.handlers={}
    this.dataset={}
  }
  appendChild(el) { this.children.push(el); el.parent=this }
  set innerHTML(s) { this.children=[]; this.text=s }
  get innerText() { return this.text + this.children.map(e=>e.innerText).join('') }
  setAttribute(key,val) { this[key]=val }
  query(tag) { return [...(this.tag===tag?[this]:[]), ...this.children.flatMap(e=>e.query(tag))] }
  addEventListener(type,fn) { this.handlers[type]=fn }
  dispatchEvent(event) { this.handlers[event.type]?.({target:this,preventDefault(){}}) }
  click() {
    if (this.disabled) return
    this.dispatchEvent({type:'click'})
    if (this.type==='submit') this.parent.dispatchEvent({type:'submit'})
  }
  toDataURL() {return 'data:image/png;base64,eA=='}
}

export async function simulate(source) {
  const body=new Element('body')
  const root=new Element('div')
  body.appendChild(root)
  const document={body,getElementById:()=>root,createElement:t=>new Element(t),
    createElementNS:(_,t)=>new Element(t),createTextNode:s=>new Element('text',s),
    querySelectorAll:q=>body.query(q),querySelector:q=>body.query(q.split('[')[0])[0]}
  const timers=new Set()
  try {
    return await new Promise((resolve,reject)=>{
      const later=(fn,ms)=>{ const id=setTimeout(fn,ms);timers.add(id);return id }
      body.insertAdjacentText=()=>body.dataset.failed?reject(Error(body.dataset.failed)):resolve(Number(body.dataset.passed))
      later(()=>reject(Error('Panel test timeout')),5000)
      const env={document,offline:true,console,Event,crypto,AbortSignal,setTimeout:later,clearTimeout}
      env.window=env
      runInNewContext(source,env,{timeout:1500})
    })
  } finally { for (const timer of timers) clearTimeout(timer) }
}
