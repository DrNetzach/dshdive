// Render the packaged DSHdive client.js module in real headless Chrome/Edge with zero external npm deps.
// Verifies all M1 UI controls, 320px narrow-panel layout, session boundary isolation,
// on-demand screenshot authorization, confirmation dialogs, and connection/reset handling.
import {createServer} from 'node:http'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const browser = process.env.DIVE_BROWSER || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(existsSync)

const offline = process.argv.includes('--offline')
if (!browser && !offline && !process.argv.includes('--serve')) throw new Error('Set DIVE_BROWSER to the path of Chrome or Edge')

const temp = resolve('.lab')
mkdirSync(temp, { recursive: true })
const work = mkdtempSync(join(temp, 'render-'))
const clientSource = readFileSync(resolve('client.js'), 'utf8')

// Lightweight React-compatible synchronous hooks + DOM reconciler for zero-dependency browser testing.
// Supports createElement, useState, useEffect, useRef, key-based remounting, styles, SVG, and DOM events.
const harnessScript = `
(() => {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const UNITLESS = new Set(['flex','flexGrow','flexShrink','fontWeight','lineHeight','opacity','zIndex','order']);
  let renderHost = null;

  function createReactRuntime(container) {
    let rootVNode = null;
    const instances = new Map();
    let activeEffects = [];
    let currentPath = '';
    let currentInst = null;
    let hookIdx = 0;

    function createElement(type, props, ...children) {
      const flat = [];
      const push = c => {
        if (c == null || c === false || c === true) return;
        if (Array.isArray(c)) { for (const x of c) push(x); }
        else flat.push(c);
      };
      push(children);
      return { type, props: props || {}, children: flat, key: props && props.key !== undefined ? String(props.key) : null };
    }

    function useState(init) {
      const inst = currentInst;
      const idx = hookIdx++;
      if (!(idx in inst.hooks)) {
        inst.hooks[idx] = typeof init === 'function' ? init() : init;
      }
      const setState = next => {
        const val = typeof next === 'function' ? next(inst.hooks[idx]) : next;
        if (!Object.is(val, inst.hooks[idx])) {
          inst.hooks[idx] = val;
          rerender();
        }
      };
      return [inst.hooks[idx], setState];
    }

    function useRef(init) {
      const inst = currentInst;
      const idx = hookIdx++;
      if (!(idx in inst.hooks)) inst.hooks[idx] = { current: init };
      return inst.hooks[idx];
    }

    function useEffect(fn, deps) {
      const inst = currentInst;
      const idx = hookIdx++;
      const prev = inst.hooks[idx];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        inst.hooks[idx] = { deps, cleanup: prev ? prev.cleanup : null, pending: fn };
        activeEffects.push(inst.hooks[idx]);
      }
    }

    function applyStyle(el, style) {
      if (!style) return;
      for (const [k, v] of Object.entries(style)) {
        if (v == null || v === false) continue;
        if (k.startsWith('--')) el.style.setProperty(k, String(v));
        else el.style[k] = typeof v === 'number' && !UNITLESS.has(k) ? v + 'px' : String(v);
      }
    }

    function mountVNode(vnode, path, usedPaths, inSvg) {
      if (vnode == null || vnode === false || vnode === true) return document.createTextNode('');
      if (typeof vnode === 'string' || typeof vnode === 'number') return document.createTextNode(String(vnode));
      if (typeof vnode.type === 'function') {
        const keyPart = vnode.key !== null ? ('k:' + vnode.key) : '0';
        const fullPath = path + '/' + (vnode.type.name || 'fn') + '#' + keyPart;
        usedPaths.add(fullPath);
        let inst = instances.get(fullPath);
        if (!inst || inst.fn !== vnode.type) {
          if (inst) cleanupInst(inst);
          inst = { fn: vnode.type, hooks: [] };
          instances.set(fullPath, inst);
        }
        const prevInst = currentInst;
        const prevIdx = hookIdx;
        currentInst = inst;
        hookIdx = 0;
        const rendered = vnode.type({ ...vnode.props, children: vnode.children });
        currentInst = prevInst;
        hookIdx = prevIdx;
        return mountVNode(rendered, fullPath, usedPaths, inSvg);
      }
      const isSvg = inSvg || vnode.type === 'svg';
      const el = isSvg ? document.createElementNS(SVG_NS, vnode.type) : document.createElement(vnode.type);
      for (const [k, v] of Object.entries(vnode.props || {})) {
        if (k === 'key' || k === 'children' || v == null || v === false) continue;
        if (k === 'style') applyStyle(el, v);
        else if (k === 'onClick') el.addEventListener('click', v);
        else if (k === 'onChange') el.addEventListener('input', v);
        else if (k === 'onSubmit') el.addEventListener('submit', v);
        else if (k === 'onError') el.addEventListener('error', v);
        else if (k === 'disabled') { if (v) el.disabled = true; }
        else if (k === 'value') { el.value = String(v); el.setAttribute('value', String(v)); }
        else el.setAttribute(k, v === true ? '' : String(v));
      }
      vnode.children.forEach((child, idx) => {
        const childPath = path + '/' + vnode.type + '[' + (child && child.key != null ? child.key : idx) + ']';
        el.appendChild(mountVNode(child, childPath, usedPaths, isSvg));
      });
      return el;
    }

    function cleanupInst(inst) {
      for (const h of inst.hooks) {
        if (h && typeof h.cleanup === 'function') {
          try { h.cleanup(); } catch {}
          h.cleanup = null;
        }
      }
    }

    function rerender() {
      if (!rootVNode) return;
      activeEffects = [];
      const usedPaths = new Set();
      const dom = mountVNode(rootVNode, 'root', usedPaths, false);
      for (const [path, inst] of [...instances.entries()]) {
        if (!usedPaths.has(path)) {
          cleanupInst(inst);
          instances.delete(path);
        }
      }
      container.innerHTML = '';
      container.appendChild(dom);
      const effects = activeEffects.slice();
      activeEffects = [];
      for (const eff of effects) {
        if (typeof eff.cleanup === 'function') {
          try { eff.cleanup(); } catch {}
          eff.cleanup = null;
        }
        if (typeof eff.pending === 'function') {
          const fn = eff.pending;
          eff.pending = null;
          const cleanup = fn();
          if (typeof cleanup === 'function') eff.cleanup = cleanup;
        }
      }
    }

    return {
      React: { createElement, useState, useEffect, useRef },
      render(vnode) { rootVNode = vnode; rerender(); },
    };
  }

  const rootEl = document.getElementById('root');
  renderHost = createReactRuntime(rootEl);
  const React = renderHost.React;

  let Panel = null;
  let opened = 0;
  let counter = 0;
  const requests = [];
  const connListeners = new Set();

  const baseFixture = {
    diveState: 'IDLE',
    verified: 'verified',
    targetApp: 'DSHdive Fixture A',
    lease: 'owned',
    globalStop: 'Ctrl+Alt+Esc',
    mode: 'controlled',
    ok: 5,
    failed: 1,
    unknown: 0,
    lastCommand: 'DSHdive · 状态 IDLE · 全局急停 Ctrl+Alt+Esc',
    rows: ['getState', 'click', 'screenshot', 'listWindows', 'getApp', 'invoke'].map((method, i) => ({
      method,
      seq: 20 - i,
      result: i === 1 ? 'failed' : 'ok',
      ms: 65 + i * 19,
      at: Date.UTC(2026, 11, 15, 6, 30, 20 - i),
    })),
    frame: {
      seq: 18,
      at: Date.UTC(2026, 11, 15, 6, 30, 18),
      ref: { attachmentId: 'sha256:' + 'b'.repeat(64), mediaType: 'image/png', bytes: 2048, width: 440, height: 200 },
    },
  };

  const fakeTicket = '80c119cb-7c17-496a-a64b-39ea08c43041';
  window.fetch = async (url,opts) => {
    if(url !== '/dshdive/control' || !opts.headers['X-Dive-Session']) throw Error('invalid panel endpoint');
    return {ok:true, json:async()=>({ticket:fakeTicket,mode:'controlled'})};
  };
  const ctx = {
    on(event, fn) { if (event === 'connection/reset') connListeners.add(fn); },
    slots: {
      inject: (_name, fn) => fn(),
      register: (meta, comp) => { if (meta.name === 'conversation.session.panel.section') Panel = comp; },
    },
    remote: {
      commands: {
        execute: async (sessionId, line) => {
          if (/^\\/dive (task|steer|takeover|resume) /.test(line) && !line.includes('@'+fakeTicket)) throw Error('ticket required')
          requests.push([sessionId, line.replace(' @'+fakeTicket,'')]);
          return { ok: true, value: { result: { kind: 'success', text: 'DSHdive · 已确认 ' + line } } };
        },
      },
    },
    uiConversation: {
      imageUrl: async () => {
        opened += 1;
        const c = document.createElement('canvas');
        c.width = 16; c.height = 16;
        return c.toDataURL('image/png');
      },
    },
  };

  window.__ModuleLoader__ = {
    load({ id, factory }) {
      if (id !== 'dshdive') throw new Error('bad module id: ' + id);
      const plugin = factory(mod => {
        if (mod !== 'react') throw new Error('unexpected require: ' + mod);
        return React;
      });
      plugin.apply(ctx);
    },
  };

  // Load actual packaged client.js
  ${clientSource}

  const draw = (sessionId, view) => renderHost.render(React.createElement(Panel, { sessionId, useProjection: () => view }));
  const check = (cond, msg) => { if (!cond) throw new Error('FAIL: ' + msg); counter += 1; };
  const has = text => document.body.innerText.includes(text);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const clickBtn = async label => {
    const btn = [...document.querySelectorAll('button')].find(b => b.innerText.trim().includes(label));
    check(btn && !btn.disabled, 'button clickable: ' + label);
    btn.click();
    await wait(30);
  };

  async function exercise() {
    check(typeof Panel === 'function', 'Panel registered in conversation.session.panel.section');

    // 1. Initial idle render with full M1 badges
    draw('session-A', baseFixture);
    check(has('DSHdive') && has('急停 Ctrl+Alt+Esc') && has('本会话持锁'), 'header & capability pills');
    check(has('目标: DSHdive Fixture A') && has('结果已确认'), 'target app & verification pills');
    check(has('读取控件树') && has('点击'), 'desensitized action timeline');
    check(!opened, 'no automatic screenshot fetch before click');
    if (!window.offline) check(document.documentElement.scrollWidth <= window.innerWidth, 'no horizontal overflow at 320px');

    // 2. Filter abnormal & expand rows
    await clickBtn('仅看异常');
    check(!has('读取控件树') && has('点击'), 'abnormal filter');
    await clickBtn('显示全部');
    await clickBtn('展开最近 6 项');
    check(has('调用控件'), 'expand timeline');

    // 3. On-demand screenshot preview
    await clickBtn('查看最近截图');
    check(opened === 1 && !!document.querySelector('img'), 'on-demand imageUrl preview');

    // 4. Task submission when idle
    const input = document.querySelector('input[type="text"]');
    check(!!input && !input.disabled, 'task input enabled');
    input.value = '点击测试计数按钮';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(20);
    await clickBtn('下发');
    check(requests.some(([sid, cmd]) => sid === 'session-A' && cmd === '/dive task 点击测试计数按钮'), 'task command');

    // 5. Live steering when executing
    draw('session-A', { ...baseFixture, diveState: 'EXECUTING' });
    const steerInput = document.querySelector('input[type="text"]');
    steerInput.value = '暂停并改为只读检查';
    steerInput.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(20);
    await clickBtn('修正');
    check(requests.some(([sid, cmd]) => sid === 'session-A' && cmd === '/dive steer 暂停并改为只读检查'), 'steer command');

    // 6. Pause, Takeover, Stop
    await clickBtn('暂停');
    await clickBtn('人工接管');
    await clickBtn('急停');
    check(requests.some(([, cmd]) => cmd === '/dive pause'), 'pause command');
    check(requests.some(([, cmd]) => cmd === '/dive takeover'), 'takeover command');
    check(requests.some(([, cmd]) => cmd === '/dive stop'), 'stop command');

    // 7. MANUAL_CONTROL -> Resume requires confirmation
    draw('session-A', { ...baseFixture, diveState: 'MANUAL_CONTROL' });
    const beforeResume = requests.length;
    await clickBtn('恢复 AI');
    check(requests.length === beforeResume, 'resume waits for confirmation');
    await clickBtn('确认');
    check(requests.at(-1)[1] === '/dive resume', 'resume confirmed');

    // 8. FAILED (uncertain) -> Force resume sends --force
    draw('session-A', { ...baseFixture, diveState: 'FAILED' });
    await clickBtn('核对后强制恢复');
    await clickBtn('确认');
    check(requests.at(-1)[1] === '/dive resume --force', 'force resume on FAILED');

    // 9. Clear confirmation cancel
    const beforeClear = requests.length;
    await clickBtn('清空');
    await clickBtn('取消');
    check(requests.length === beforeClear, 'cancel clear');

    // 10. Session switch isolation (A -> B clears preview, notices, and routes commands to B)
    draw('session-B', null);
    check(!document.querySelector('img') && !has('已确认'), 'session boundary cleared');
    await clickBtn('刷新状态');
    check(requests.at(-1)[0] === 'session-B' && requests.at(-1)[1] === '/dive status', 'commands scoped to session-B');

    // 11. Connection reset remounts panel and displays reconnect notice without auto-resume
    for (const fn of connListeners) fn();
    await wait(30);
    check(has('连接已重置，未自动恢复控制'), 'connection reset notice');

    document.body.dataset.passed = String(counter);
    document.title = 'PASS ' + counter;
    document.body.insertAdjacentText('beforeend', document.title);
  }

  exercise().catch(err => {
    document.body.dataset.failed = String(err && err.stack ? err.stack : err);
    document.title = 'FAIL'
    document.body.insertAdjacentText('beforeend', document.body.dataset.failed);
  });
})();
`

writeFileSync(join(work, 'fixture.js'), harnessScript)
writeFileSync(
  join(work, 'index.html'),
  '<!doctype html><html><head><meta charset="utf-8"><style>body{background:#09111d;margin:0;padding:10px;font-family:"Segoe UI","Microsoft YaHei",sans-serif}</style></head><body><div id="root" style="width:320px"></div><script src="./fixture.js"></script></body></html>',
)

if (offline) {
  try {
    const {simulate} = await import('./panel-dom.mjs')
    const n = await simulate(harnessScript)
    assert(n >= 24)
    console.log('PASS · simulated DOM client assertions:', n, '(layout and native browser not tested)')
  } finally {
    rmSync(work, {recursive:true,force:true})
  }
} else if (process.argv.includes('--serve')) {
  const server = createServer((req, res) => {
    if (!['/', '/fixture.js'].includes(req.url)) {res.writeHead(404); res.end(); return}
    res.setHeader('Content-Type',req.url === '/' ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8')
    res.end(readFileSync(join(work,req.url === '/' ? 'index.html' : 'fixture.js')))
  })
  server.listen(0,'127.0.0.1',()=>console.log('UI fixture: http://127.0.0.1:'+server.address().port+'/'))
  setTimeout(()=>server.close(()=>rmSync(work,{recursive:true,force:true})),180000)
} else {
const result = spawnSync(
  browser,
  [
    '--headless=new',
    '--disable-extensions',
    '--disable-background-networking',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--user-data-dir=' + join(work, 'browser'),
    '--window-size=356,760',
    '--virtual-time-budget=4000',
    '--dump-dom',
    pathToFileURL(join(work, 'index.html')).href,
  ],
  { encoding: 'utf8', timeout: 25000, windowsHide: true, maxBuffer: 6e6 },
)

const failed = result.stdout?.match(/data-failed="([^"]+)"/)?.[1]
const count = result.stdout?.match(/data-passed="(\d+)"/)?.[1]

try { rmSync(work, { recursive: true, force: true }) } catch {}

if (failed || !count) {
  console.error('UI smoke failed:', result.status, result.error?.message,  failed || result.stderr?.slice(-600) || result.stdout?.slice(0, 600))
  process.exitCode = 1
} else {
  assert(Number(count) >= 24, `Expected >= 24 assertions, got ${count}`)
  console.log(`PASS · Headless Chrome client.js M1 UI assertions: ${count}`)
}
}
