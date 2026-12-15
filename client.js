// DSHdive 0.3.0 — Native DSH Client Module.
// Registers in `conversation.session.panel.section` using DSH's own React,
// sessionProjections (`useProjection('dshdive')`), remote commands (`/dive ...`),
// and session-scoped image authorization (`uiConversation.imageUrl`).
window.__ModuleLoader__.load({
  id: 'dshdive',
  factory(require) {
    const React = require('react')
    const { createElement: h, useState, useEffect, useRef } = React

    const ACTION_NAMES = {
      getCapabilities: '检查桌面能力',
      listApps: '列出应用',
      findApps: '查找应用',
      getApp: '选择应用',
      listWindows: '列出窗口',
      getState: '读取控件树',
      screenshot: '截取窗口',
      getActionSchema: '查询动作格式',
      listActions: '读取控件动作',
      performAction: '执行控件动作',
      invoke: '调用控件',
      selectText: '选取文本',
      setValue: '设置控件值',
      launchApp: '启动应用',
      activate: '切换应用',
      show: '显示窗口',
      mouseMove: '移动指针',
      click: '点击',
      scroll: '滚动',
      drag: '拖动',
      toggleMouse: '鼠标按放',
      typeText: '输入文本',
      paste: '粘贴',
      pressKey: '按键',
      sendKeyEvent: '键盘事件',
      cua_run_code: '桌面脚本',
      other: '桌面操作',
    }

    const ROW_STATES = { ok: '成功', failed: '失败', pending: '进行中', unknown: '未知' }
    const ROW_COLORS = { ok: '#47dcb2', failed: '#ff8387', pending: '#7cbaff', unknown: '#eabb74' }

    const DIVE_STATE_META = {
      IDLE: { label: '就绪', color: '#47dcb2', bg: 'rgba(71, 220, 178, 0.14)' },
      OBSERVING: { label: '观察中', color: '#7cbaff', bg: 'rgba(124, 186, 255, 0.16)' },
      EXECUTING: { label: '执行中', color: '#7cbaff', bg: 'rgba(124, 186, 255, 0.2)' },
      VERIFYING: { label: '待验证', color: '#eabb74', bg: 'rgba(234, 187, 116, 0.16)' },
      INTERRUPTING: { label: '打断中', color: '#eabb74', bg: 'rgba(234, 187, 116, 0.2)' },
      PAUSED: { label: '已暂停', color: '#eabb74', bg: 'rgba(234, 187, 116, 0.18)' },
      MANUAL_CONTROL: { label: '人工接管', color: '#ffb86c', bg: 'rgba(255, 184, 108, 0.2)' },
      STOPPING: { label: '停止中', color: '#ff8387', bg: 'rgba(255, 131, 135, 0.18)' },
      FAILED: { label: '结果未知', color: '#ff8387', bg: 'rgba(255, 131, 135, 0.22)' },
    }

    const LEASE_LABELS = {
      free: '租约空闲',
      owned: '本会话持锁',
      'other-session': '他会话持锁',
      'other-host': '他进程持锁',
    }

    const VERIFIED_META = {
      idle: null,
      pending: { text: '动作待重新观察验证', color: '#eabb74' },
      observed: { text: '已重新观察，待确认', color: '#ffcc77' },
  verified: { text: '结果已确认', color: '#47dcb2' },
      unknown: { text: '验证状态未知', color: '#ff8387' },
    }

    const ink = 'var(--dsw-alias-label-primary, #e9f2ff)'
    const muted = 'var(--dsw-alias-label-secondary, #a2b4cb)'
    const surface = 'var(--dsw-alias-bg-layer-1, #121f31)'
    const cardBg = 'var(--dsw-alias-bg-layer-2, #182940)'
    const line = '1px solid var(--dsw-alias-border-l2, #2a3e58)'
    const flex = { display: 'flex', alignItems: 'center', gap: 6 }
    const small = { fontSize: 11, color: muted, lineHeight: '16px' }

    const formatTime = t => new Date(t).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
    const formatDuration = t => (t < 1000 ? `${t} ms` : `${(t / 1000).toFixed(1)} s`)

    const ICON_PATHS = {
      logo: 'M3 6l9 4.5L21 6M3 12l9 4.5L21 12M7 17.5L12 20l5-2.5',
      image: 'M4 4h16v16H4z M4 16l5-5 5 5 3-3 3 3 M15 8h1',
      pause: 'M8 5v14M16 5v14',
      hand: 'M8 13V5a1 1 0 0 1 2 0v6M10 11V4a1 1 0 0 1 2 0v7M12 11V5a1 1 0 0 1 2 0v6M14 11V7a1 1 0 0 1 2 0v7a6 6 0 0 1-6 6h-1a5 5 0 0 1-4.5-2.8L6 13',
      stop: 'M5 5h14v14H5z',
      play: 'M7 4v16l13-8z',
      send: 'M4 12h16M14 6l6 6-6 6',
      check: 'M4 13l5 5L20 6',
      refresh: 'M20 10a8 8 0 1 0-2 7 M20 4v6h-6',
      shield: 'M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3z',
      clear: 'M5 7h14M9 4h6M7 7l1 13h8l1-13M10 10v7M14 10v7',
    }

    const icon = (key, size = 14) => h(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.85,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { flexShrink: 0 },
      },
      h('path', { d: ICON_PATHS[key] || ICON_PATHS.logo }),
    )

    function Frame({ ctx, sessionId, frame }) {
      const [url, setUrl] = useState('')
      const [failed, setFailed] = useState(false)
      const [visible, setVisible] = useState(false)

      useEffect(() => {
        let current = true
        setUrl('')
        setFailed(false)
        if (visible && frame) {
          Promise.resolve()
            .then(() => ctx.uiConversation.imageUrl(sessionId, frame.ref))
            .then(src => {
              if (!current) return
              if (typeof src !== 'string' || !/^(blob:|data:image\/(png|jpeg|webp|gif);base64,)/i.test(src)) {
                throw new Error('unsupported image source')
              }
              setUrl(src)
            })
            .catch(() => {
              if (current) setFailed(true)
            })
        }
        return () => { current = false }
      }, [visible, sessionId, frame?.ref?.attachmentId])

      if (!frame) return null
      const dims = frame.ref?.width && frame.ref?.height ? ` · ${frame.ref.width}×${frame.ref.height}` : ''
      return h(
        'div',
        { style: { margin: '10px 0', border: line, borderRadius: 9, overflow: 'hidden', background: cardBg } },
        h(
          'button',
          {
            type: 'button',
            onClick: () => setVisible(!visible),
            'aria-expanded': visible,
            style: { ...flex, background: 'transparent', color: ink, padding: '8px 9px', width: '100%', border: 0, cursor: 'pointer', fontSize: 12, textAlign: 'left' },
          },
          icon('image'),
          h('span', null, visible ? '收起关键帧' : '查看最近截图'),
          h('span', { style: { ...small, marginLeft: 'auto' } }, `${formatTime(frame.at)}${dims}`),
        ),
        visible && (failed
          ? h('div', { role: 'status', style: { padding: '8px 10px', ...small, color: '#ff8387' } }, '截图不可用，请在原会话核对附件。')
          : url
            ? h('img', {
                src: url,
                alt: '此会话已授权的窗口截图',
                onError: () => setFailed(true),
                style: { display: 'block', width: '100%', maxHeight: 240, objectFit: 'contain', background: '#09111c' },
              })
            : h('div', { style: { padding: '8px 10px', ...small } }, '正在读取授权附件…')),
      )
    }

    function Panel({ ctx, sessionId, view, reconnected }) {
      const [filter, setFilter] = useState(false)
      const [notice, setNotice] = useState(reconnected ? '连接已重置，未自动恢复控制；请刷新状态确认。' : '')
      const [waiting, setWaiting] = useState('')
      const [more, setMore] = useState(false)
      const [confirm, setConfirm] = useState('')
      const [draft, setDraft] = useState('')
      const revision = useRef(0)

      useEffect(() => () => { revision.current++ }, [])

      const [frameFloor, setFrameFloor] = useState(reconnected ? view?.frame?.seq ?? 0 : 0)
      const [live, setLive] = useState(null)
      const panel = useRef(null)
      if (!panel.current) panel.current = crypto.randomUUID()
      const control = async verb => {
        const res = await fetch('/dshdive/control', {
          method: 'POST', credentials:'same-origin', cache:'no-store', keepalive: verb === 'close',
          signal: AbortSignal.timeout(3000),
          headers:{'X-Dive-Session':sessionId,'X-Dive-Panel':panel.current,'X-Dive-Verb':verb},
        })
        if (!res.ok) throw Error('Local controller unavailable')
        return res.json()
      }
      useEffect(() => {
        let disposed = false, timer
        async function pulse(first) {
          try {
            if (first) await control('open')
            if (disposed) return
            const status = await control('pulse')
            if (disposed) return
            setLive(status)
            timer = setTimeout(() => pulse(false), 2000)
          } catch {
            if (!disposed) setLive(false)
          }
        }
        void pulse(true)
        return () => {
          disposed = true
          clearTimeout(timer)
          void control('close').catch(() => {})
        }
      }, [sessionId])
      const diveState = live?.state || view?.diveState || 'IDLE'
      const stateMeta = DIVE_STATE_META[diveState] || DIVE_STATE_META.IDLE
      const rows = view?.rows ?? []
      const liveCount = rows.filter(r => r.result === 'pending').length
      const isBusy = liveCount > 0 || diveState === 'OBSERVING' || diveState === 'EXECUTING'
      const isStopped = ['PAUSED','MANUAL_CONTROL','FAILED','STOPPING'].includes(diveState)
      useEffect(() => {
        if (isStopped || live === false) setFrameFloor(Math.max(frameFloor,view?.frame?.seq ?? 0))
      },[isStopped,live===false,view?.frame?.seq])
      const shown = filter ? rows.filter(r => r.result === 'failed' || r.result === 'unknown') : rows

      const run = async (verb, arg = '') => {
        if ((verb === 'resume' || verb === 'clear') && confirm !== verb) {
          setConfirm(verb)
          return
        }
        setConfirm('')
        const id = ++revision.current
        setWaiting(verb)
        setNotice('')
        let timer
        try {
          if (['task','steer','resume','release','takeover','confirm','bind'].includes(verb)) {
            const {ticket} = await control(verb)
            if (id !== revision.current || !ticket) return
            arg = ('@' + ticket + ' ' + arg).trim()
          }
          const cmdLine = arg ? `/dive ${verb} ${arg}` : `/dive ${verb}`
          const answer = await Promise.race([
            ctx.remote.commands.execute(sessionId, cmdLine, []),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 7500) }),
          ])
          if (id !== revision.current) return
          const result = answer?.ok && answer.value?.result
          if (!result?.text?.startsWith('DSHdive · ')) throw new Error('No acknowledgement')
          const clean = result.text.replace(/\s*\[(?:STATE|LEASE|MODE|STOP|APP|VER)=[^\[\]]+\]/g, '').slice(10).trim()
          setNotice(clean)
          if (result.kind === 'success' && (verb === 'task' || verb === 'steer')) setDraft('')
        } catch {
          if (id === revision.current) {
            setNotice('请求未确认，请检查本机连接和 DSH 原生停止状态。')
          }
        } finally {
          clearTimeout(timer)
          if (id === revision.current) setWaiting('')
        }
      }

      const submitInstruction = e => {
        if (e) e.preventDefault()
        const text = draft.trim()
        if (!text || waiting) return
        void run(isBusy ? 'steer' : 'task', text)
      }

      const btn = (verb, title, glyph, { danger = false, accent = false, arg = '', tip = '' } = {}) => h(
        'button',
        {
          key: verb + title,
          type: 'button',
          disabled: (!!waiting && verb !== 'stop') || waiting === 'stop',
          onClick: () => run(verb, arg),
          title: tip || title,
          style: {
            ...flex,
            justifyContent: 'center',
            flex: '1 1 auto',
            cursor: 'pointer',
            color: danger ? '#ffc5c7' : accent ? '#b8f5e2' : ink,
            border: danger ? '1px solid #8a3d4f' : accent ? '1px solid #2d7a64' : line,
            borderRadius: 7,
            padding: '6px 7px',
            fontSize: 12,
            background: danger ? '#462131' : accent ? '#163d35' : cardBg,
            fontWeight: 550,
            minHeight: 30,
          },
        },
        icon(glyph, 13),
        waiting === verb ? '请求中…' : title,
      )

      const metric = (label, n, color) => h(
        'div',
        { key: label, style: { flex: 1 } },
        h('div', { style: small }, label),
        h('div', { style: { fontSize: 19, lineHeight: '26px', fontWeight: 620, color, fontVariantNumeric: 'tabular-nums' } }, n ?? '–'),
      )

      const verifiedInfo = VERIFIED_META[live?.verification || view?.verified || 'idle']
      const stopBadge = live?.mode === 'readonly' ? '只读预览 · 禁止桌面写入' : view?.globalStop && view.globalStop !== 'UNAVAILABLE'
        ? `急停 ${view.globalStop}`
        : view?.mode === 'controlled'
          ? '受控模式'
          : '只读预览'

      return h(
        'section',
        {
          'aria-label': 'DSHdive 实时桌面控制面板',
          style: {
            boxSizing: 'border-box',
            width: '100%',
            minWidth: 0,
            border: line,
            borderRadius: 'var(--dsw-radius-lg, 12px)',
            background: surface,
            color: ink,
            padding: 11,
            fontSize: 12,
            lineHeight: 1.5,
            fontFamily: 'inherit',
            textAlign: 'left',
            overflowWrap: 'anywhere',
          },
        },
        // Header: logo + live DiveState pill
        h(
          'div',
          { style: { ...flex, justifyContent: 'space-between', marginBottom: 8 } },
          h('strong', { style: { ...flex, color: '#8ccaff', letterSpacing: 0.4, fontSize: 13 } }, icon('logo', 17), 'DSHdive'),
          h(
            'span',
            {
              'data-dive-state': diveState,
              style: {
                ...flex,
                gap: 5,
                fontSize: 11,
                fontWeight: 600,
                color: stateMeta.color,
                background: stateMeta.bg,
                borderRadius: 999,
                padding: '2px 8px',
              },
            },
            h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: stateMeta.color } }),
            !view ? '等待会话' : liveCount ? `${stateMeta.label} (${liveCount})` : stateMeta.label,
          ),
        ),

        // Capability, lease, target app, and verification strip
        h(
          'div',
          { style: { ...flex, flexWrap: 'wrap', gap: 5, marginBottom: 9 } },
          h('span', { style: { ...small, background: cardBg, border: line, borderRadius: 6, padding: '1px 6px' } }, stopBadge),
          h('span', { style: { ...small, background: cardBg, border: line, borderRadius: 6, padding: '1px 6px' } }, LEASE_LABELS[view?.lease || 'free'] || '租约空闲'),
          view?.targetApp && h('span', { style: { ...small, color: ink, background: cardBg, border: line, borderRadius: 6, padding: '1px 6px', maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: view.targetApp }, `目标: ${view.targetApp}`),
          verifiedInfo && h('span', { style: { ...small, color: verifiedInfo.color, background: cardBg, border: line, borderRadius: 6, padding: '1px 6px' } }, verifiedInfo.text),
        ),

        h('div', {style:{...small,marginBottom:8}}, live ? '本机面板已连接' : live === false ? '控制端已断开，请重新打开面板' : '正在连接本机控制端…'),
        live?.choices?.length > 0 && !isStopped && h('div',{style:{...flex,marginBottom:7}},
          h('select', {
            'aria-label':'选择已观察窗口',
            style:{width:'100%',background:cardBg,color:ink,border:line,borderRadius:6,padding:5},
            value:live.choices.find(c=>c.selected)?.id || 'clear',
            disabled:!!waiting,
            onChange:e=>run('bind',e.target.value),
          },h('option',{value:'clear'},'不限定已授权窗口'),live.choices.map(c=>h('option',{key:c.id,value:c.id},c.label)))),
        live?.action && !isStopped && btn('confirm', '我已核对操作结果', 'check', {arg: live.action, accent:true}),
        // Task / live steering composer
        h(
          'form',
          { onSubmit: submitInstruction, style: { ...flex, marginBottom: 9 } },
          h('input', {
            type: 'text',
            value: draft,
            disabled: !!waiting || isStopped || !live,
            onChange: e => setDraft(e.target.value),
            placeholder: isStopped ? '请先恢复 AI 控制' : isBusy ? '执行中追加修正指令…' : '输入桌面任务指令…',
            'aria-label': isBusy ? '追加修正指令' : '输入桌面任务指令',
            style: {
              flex: '1 1 0',
              minWidth: 0,
              boxSizing: 'border-box',
              background: cardBg,
              color: ink,
              border: line,
              borderRadius: 7,
              padding: '6px 8px',
              fontSize: 12,
              outline: 'none',
            },
          }),
          h(
            'button',
            {
              type: 'submit',
              disabled: !!waiting || isStopped || !live || !draft.trim(),
              title: isBusy ? '打断当前操作并追加修正指令' : '提交任务到当前 DSH 会话',
              style: {
                ...flex,
                cursor: 'pointer',
                background: '#1e3a5f',
                color: ink,
                border: line,
                borderRadius: 7,
                padding: '6px 9px',
                fontSize: 12,
                fontWeight: 550,
                minHeight: 30,
              },
            },
            icon('send', 13),
            isBusy ? '修正' : '下发',
          ),
        ),

        // Primary safety controls
        h(
          'div',
          { style: { ...flex, flexWrap: 'wrap', marginBottom: 6 } },
          btn('pause', '暂停', 'pause', { tip: '暂停本会话后续 CUA 调用并释放租约' }),
          btn('takeover', '人工接管', 'hand', { tip: '进入人工接管（MANUAL_CONTROL），AI 不会自动抢回鼠标键盘' }),
          btn('stop', '急停', 'stop', { danger: true, tip: '请求停止当前会话并等待输入清理' }),
        ),

        isStopped && h(
          'div',
          { style: { marginBottom: 6 } },
          btn('resume', diveState === 'FAILED' ? '核对后强制恢复' : '恢复 AI', 'play', {
            accent: true,
            tip: '恢复 AI 控制并要求先重新观察当前窗口',
          }),
        ),

        // Confirmation card for resume / clear
        confirm && h(
          'div',
          { role: 'group', style: { margin: '6px 0', padding: 9, background: cardBg, border: line, borderRadius: 8 } },
          h(
            'div',
            { style: { fontSize: 11, color: ink, marginBottom: 6 } },
            confirm === 'clear'
              ? '确认清空面板记录？DSH 会话历史与附件均保留。'
              : diveState === 'FAILED'
                ? '上次停止结果未知。请确认桌面已安全、无卡键后再恢复。'
                : '确认恢复 AI 控制？恢复后将强制重新观察窗口，不会自动续做旧坐标。',
          ),
          h(
            'div',
            { style: flex },
            btn(confirm, '确认', 'check', {
              accent: confirm === 'resume',
              arg: confirm === 'resume' && diveState === 'FAILED' ? '--force' : '',
            }),
            h(
              'button',
              {
                type: 'button',
                onClick: () => setConfirm(''),
                style: { background: 'transparent', border: line, borderRadius: 7, padding: '5px 10px', color: muted, cursor: 'pointer', fontSize: 12 },
              },
              '取消',
            ),
          ),
        ),

        // Status receipt line
        h(
          'div',
          { role: 'status', 'aria-live': 'polite', style: { fontSize: 11, color: '#9cd2ff', marginTop: 4, minHeight: 16 } },
          waiting
            ? '等待 DSH 确认…'
            : notice || (view?.lastCommand ? view.lastCommand.replace(/^DSHdive · /, '') : '停止会阻止新写入并释放受控输入；已送达输入无法撤销。'),
        ),

        // Metrics row
        h(
          'div',
          { style: { ...flex, padding: '8px 0', borderTop: line, borderBottom: line, margin: '8px 0' } },
          metric('成功', view?.ok, ink),
          metric('失败', view?.failed, view?.failed ? ROW_COLORS.failed : ink),
          metric('未知', view?.unknown, view?.unknown ? ROW_COLORS.unknown : ink),
        ),

        // On-demand keyframe preview
        h(Frame, { ctx, sessionId, frame: live && !isStopped && view?.frame?.seq > frameFloor ? view?.frame : null, key: view?.frame?.seq ?? 'empty' }),

        // Action timeline
        h(
          'div',
          { style: { ...flex, justifyContent: 'space-between', margin: '8px 0 4px' } },
          h('strong', { style: { fontSize: 12 } }, '最近操作'),
          h(
            'button',
            {
              type: 'button',
              'aria-pressed': filter,
              onClick: () => { setFilter(!filter); setMore(false) },
              style: { fontSize: 11, cursor: 'pointer', border: 0, background: 'transparent', color: '#9bcaff', padding: 0 },
            },
            filter ? '显示全部' : '仅看异常',
          ),
        ),
        !shown.length
          ? h(
              'div',
              { style: { ...small, padding: '8px 0 10px' } },
              filter
                ? '最近记录中没有失败或未知项。'
                : !view
                  ? '等待 DSH 会话数据，可点击下方「刷新状态」或在聊天输入 /dive status。'
                  : '尚无桌面操作记录。使用 DSH 原生 Computer Use 或上方任务框后，这里会实时展示进度与授权截图。',
            )
          : h(
              'ol',
              { style: { margin: 0, padding: 0, listStyle: 'none' } },
              shown.slice(0, more ? 24 : 5).map(r =>
                h(
                  'li',
                  { key: r.seq, style: { ...flex, borderTop: line, padding: '6px 0', fontVariantNumeric: 'tabular-nums' } },
                  h('span', { style: small }, formatTime(r.at)),
                  h('span', { style: { flex: 1, fontSize: 12 } }, ACTION_NAMES[r.method] || ACTION_NAMES.other),
                  h('span', { style: small }, r.result === 'pending' || r.result === 'unknown' ? '' : formatDuration(r.ms)),
                  h('span', { style: { color: ROW_COLORS[r.result] || muted, fontSize: 11 } }, ROW_STATES[r.result] || r.result),
                ),
              ),
            ),
        shown.length > 5 && h(
          'button',
          {
            type: 'button',
            onClick: () => setMore(!more),
            style: { background: 'transparent', border: 0, padding: '4px 0', color: '#9bcaff', cursor: 'pointer', fontSize: 11 },
          },
          more ? '收起记录' : `展开最近 ${shown.length} 项`,
        ),

        // Utility row
        h(
          'div',
          { style: { ...flex, marginTop: 8 } },
          btn('status', '刷新状态', 'refresh'),
          btn('inspect-apps', '权限', 'shield', { tip: '查看当前 CUA 已授权应用列表' }),
          btn('clear', '清空', 'clear'),
        ),

        h(
          'div',
          { style: { ...small, marginTop: 8 } },
          '遵循 DSH 原生 CUA 授权。只读模式禁止受管桌面写入，任务仍可使用其他 DSH 工具。',
        ),
      )
    }

    return {
      name: 'dshdive',
      inject: ['slots', 'remote', 'remote.commands', 'uiConversation'],
      apply(ctx) {
        let connGeneration = 0
        const listeners = new Set()
        const notifyConn = () => {
          connGeneration += 1
          for (const fn of listeners) fn(connGeneration)
        }
        ctx.on?.('connection/reset', notifyConn)

        ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
          name: 'conversation.session.panel.section',
          id: 'dshdive',
          order: 10,
          label: () => 'DSHdive',
        }, function DivePanel({ sessionId, useProjection }) {
          const view = useProjection('dshdive')
          const [gen, setGen] = useState(connGeneration)
          useEffect(() => {
            listeners.add(setGen)
            return () => { listeners.delete(setGen) }
          }, [])
          return h(Panel, { key: `${sessionId}:${gen}`, ctx, sessionId, view, reconnected: gen > 0 })
        }))
      },
    }
  },
})
