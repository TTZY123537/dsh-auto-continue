/* dsh-auto-continue — browser client, no build step required. */
window.__ModuleLoader__.load({
  id: 'dsh-auto-continue',
  factory(require) {
    'use strict'

    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    let MenuItemButton = null
    try {
      MenuItemButton = require('@deepseek-ai/dsh-client-ui-primitives').MenuItemButton
    } catch {
      MenuItemButton = null
    }

    const PANEL_ID = 'auto-continue'
    const STYLE_ID = 'dsh-auto-continue-style'
    const CSS = `
.dac-badge{
  display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;
  min-height:24px;padding:3px 9px;border-radius:999px;white-space:nowrap;
  color:var(--dsw-alias-state-success-primary,#16865c);
  background:var(--dsw-alias-state-success-secondary,rgba(22,134,92,.12));
  border:1px solid var(--dsw-alias-border-l2,rgba(22,134,92,.2));
  font-family:inherit;font-size:12px;font-weight:500;line-height:1.4;
}
.dac-status-dot,.dac-row-indicator{
  display:inline-block;flex:none;border-radius:50%;
  background:var(--dsw-alias-state-success-primary,#16a271);
}
.dac-status-dot{width:7px;height:7px;animation:dac-pulse 1.8s ease-in-out infinite;}
.dac-badge-label{color:inherit;}
.dac-row-indicator{width:7px;height:7px;pointer-events:none;}
.dac-sidebar-icon{display:block;color:currentColor;}
.dac-panel{
  --dac-text:var(--dsw-alias-label-primary,#18202b);
  --dac-muted:var(--dsw-alias-label-secondary,#5c6675);
  --dac-surface:var(--dsw-alias-bg-layer-1,#fff);
  --dac-background:var(--dsw-alias-bg-base,#f5f6f8);
  --dac-border:var(--dsw-alias-border-l2,rgba(80,95,115,.2));
  --dac-success:var(--dsw-alias-state-success-primary,#16865c);
  --dac-error:var(--dsw-alias-state-error-primary,#c43d43);
  position:relative;box-sizing:border-box;width:100%;height:100%;min-height:0;
  overflow:auto;padding:28px clamp(18px,4vw,42px) 48px;
  color:var(--dac-text);background:var(--dac-background);font-family:inherit;
}
.dac-panel *,.dac-panel *::before,.dac-panel *::after{box-sizing:border-box;}
.dac-shell{width:100%;max-width:960px;margin:0 auto;}
.dac-title{margin:0;font-size:24px;line-height:1.3;font-weight:650;}
.dac-subtitle{margin:8px 0 22px;color:var(--dac-muted);font-size:13px;line-height:1.6;}
.dac-error{
  margin:0 0 14px;padding:10px 12px;border-radius:8px;
  color:var(--dac-error);background:var(--dsw-alias-state-error-secondary,rgba(196,61,67,.09));
  border:1px solid var(--dac-border);font-size:12px;line-height:1.5;
}
.dac-list{display:grid;gap:12px;margin:0;padding:0;list-style:none;}
.dac-row{
  padding:16px 18px;border:1px solid var(--dac-border);border-radius:12px;
  background:var(--dac-surface);box-shadow:0 3px 14px rgba(20,30,45,.04);
}
.dac-row-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;}
.dac-session{min-width:0;display:flex;flex-direction:column;gap:4px;color:var(--dac-text);}
.dac-session-name{color:var(--dac-text);font-size:14px;font-weight:600;line-height:1.45;overflow-wrap:anywhere;}
.dac-session-id{color:var(--dac-muted);font:11px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;overflow-wrap:anywhere;word-break:break-all;}
.dac-meta{display:flex;flex-wrap:wrap;gap:8px 18px;margin:12px 0 0;color:var(--dac-muted);font-size:12px;line-height:1.5;}
.dac-meta strong{color:var(--dac-text);font-weight:550;}
.dac-failure{margin:10px 0 0;color:var(--dac-error);font-size:12px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;}
.dac-stop{
  flex:none;min-height:32px;padding:5px 12px;border-radius:8px;cursor:pointer;
  border:1px solid var(--dac-border);color:var(--dac-text);background:transparent;
  font-family:inherit;font-size:12px;font-weight:500;line-height:1.4;
  transition:background-color .15s ease,opacity .15s ease;
}
.dac-stop:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,rgba(100,115,135,.1));}
.dac-stop:disabled{cursor:default;opacity:.5;}
.dac-stop:focus-visible{outline:2px solid var(--dac-success);outline-offset:2px;}
.dac-empty{
  padding:42px 20px;text-align:center;color:var(--dac-muted);
  border:1px dashed var(--dac-border);border-radius:12px;background:var(--dac-surface);
  font-size:13px;line-height:1.7;
}
@keyframes dac-pulse{0%,100%{opacity:.55;transform:scale(.88)}50%{opacity:1;transform:scale(1.12)}}
@media (prefers-color-scheme:dark){
  .dac-badge{
    color:var(--dsw-alias-state-success-primary,#6edaa8);
    background:var(--dsw-alias-state-success-secondary,rgba(70,200,140,.16));
    border-color:var(--dsw-alias-border-l2,rgba(110,218,168,.35));
  }
  .dac-status-dot,.dac-row-indicator{background:var(--dsw-alias-state-success-primary,#4ac48e);}
  .dac-panel{
    --dac-text:var(--dsw-alias-label-primary,#edf2f7);
    --dac-muted:var(--dsw-alias-label-secondary,#aab4c3);
    --dac-surface:var(--dsw-alias-bg-layer-1,#1d232d);
    --dac-background:var(--dsw-alias-bg-base,#15181e);
    --dac-border:var(--dsw-alias-border-l2,rgba(255,255,255,.16));
    --dac-success:var(--dsw-alias-state-success-primary,#4ac48e);
    --dac-error:var(--dsw-alias-state-error-primary,#ff8389);
  }
}
@media (max-width:560px){.dac-row-head{flex-direction:column;}.dac-stop{align-self:flex-end;}}
@media (prefers-reduced-motion:reduce){.dac-status-dot{animation:none;}}
`

    function ensureStyle() {
      if (document.getElementById(STYLE_ID) !== null) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
    }

    function candidates(name) {
      const list = []
      try { list.push(new URL(name, document.baseURI).href) } catch { /* baseURI unusable */ }
      list.push('/' + name)
      try { list.push(new URL('/' + name, window.location.origin).href) } catch { /* no origin */ }
      return list.filter((item, index) => list.indexOf(item) === index)
    }

    function messageOf(error, fallback) {
      if (error && typeof error.message === 'string' && error.message !== '') return error.message
      if (typeof error === 'string' && error !== '') return error
      return fallback
    }

    function payloadError(payload, status) {
      const detail = payload && payload.error
      if (typeof detail === 'string' && detail !== '') return detail
      if (detail && typeof detail.message === 'string' && detail.message !== '') return detail.message
      return '请求失败（HTTP ' + status + '）'
    }

    async function request(name, options) {
      let lastError = null
      for (const url of candidates(name)) {
        let response
        try {
          response = await fetch(url, Object.assign({
            credentials: 'same-origin',
            cache: 'no-store',
          }, options || {}))
        } catch (error) {
          lastError = error
          continue
        }
        if (response.status === 404 || response.status === 405) {
          lastError = new Error('宿主桥接未就绪（HTTP ' + response.status + '）')
          continue
        }

        let payload = null
        try {
          const text = await response.text()
          payload = JSON.parse(text)
        } catch {
          throw new Error(response.ok ? '宿主返回了无法解析的内容' : '请求失败（HTTP ' + response.status + '）')
        }
        if (!response.ok || !payload || payload.ok !== true) {
          throw new Error(payloadError(payload, response.status))
        }
        return payload
      }
      throw lastError || new Error('宿主桥接未就绪，请重启 DSH 后重试')
    }

    const store = {
      sessions: new Map(),
      titles: {},
      loaded: false,
      error: null,
      fetchedAt: null,
    }
    const subscribers = new Set()
    let statusPromise = null

    function snapshot() {
      return { sessions: store.sessions, titles: store.titles, loaded: store.loaded, error: store.error }
    }

    function cleanTitle(value) {
      return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
    }

    function titlesFromListSnapshot(snap) {
      const byId = snap && typeof snap === 'object' ? snap.byId : null
      if (!byId || typeof byId !== 'object') return null
      const next = {}
      for (const key of Object.keys(byId)) {
        const entry = byId[key]
        if (!entry || typeof entry !== 'object') continue
        next[key] = cleanTitle(entry.displayTitle) || cleanTitle(entry.title)
      }
      return next
    }

    function resolveSessionTitle(titles, status) {
      const sessionId = status && typeof status.sessionId === 'string' ? status.sessionId : ''
      const fromCatalog = titles && typeof titles[sessionId] === 'string' ? titles[sessionId].trim() : ''
      if (fromCatalog !== '' && fromCatalog !== sessionId) return fromCatalog
      const fromStatus = cleanTitle(status && status.title)
      if (fromStatus !== '' && fromStatus !== sessionId) return fromStatus
      return fromCatalog || fromStatus || '未命名会话'
    }

    function resolveSessionsService(ctx) {
      try {
        if (ctx && ctx.sessions) return ctx.sessions
      } catch { /* fall back to ctx.get */ }
      try {
        if (ctx && typeof ctx.get === 'function') return ctx.get('sessions') || undefined
      } catch { /* optional service */ }
      return undefined
    }

    function notify() {
      for (const listener of subscribers) {
        try { listener() } catch { /* one view must not break the store */ }
      }
    }

    function refreshStatus() {
      if (statusPromise !== null) return statusPromise
      statusPromise = request('dsh-auto-continue/status', { method: 'GET' })
        .then((payload) => {
          if (!Array.isArray(payload.sessions)) throw new Error('宿主状态格式无效')
          const sessions = new Map()
          for (const session of payload.sessions) {
            if (session && typeof session.sessionId === 'string' && session.sessionId !== '') {
              sessions.set(session.sessionId, session)
            }
          }
          store.sessions = sessions
          store.loaded = true
          store.error = null
          store.fetchedAt = Date.now()
          notify()
          return { ok: true }
        })
        .catch((error) => {
          store.error = messageOf(error, '监控状态刷新失败')
          notify()
          return { ok: false, error: store.error }
        })
        .then((result) => {
          statusPromise = null
          return result
        })
      return statusPromise
    }

    async function toggleSession(sessionId, enabled) {
      if (typeof sessionId !== 'string' || sessionId.trim() === '') {
        return { ok: false, error: '会话 ID 无效' }
      }
      const body = { sessionId }
      if (typeof enabled === 'boolean') body.enabled = enabled
      try {
        await request('dsh-auto-continue/toggle', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        /* A poll that started before the POST can still hold the old state.
           Let it settle, then always perform a post-toggle read of our own. */
        if (statusPromise !== null) await statusPromise
        const refreshed = await refreshStatus()
        return refreshed.ok
          ? { ok: true }
          : { ok: false, error: refreshed.error || '监控状态刷新失败' }
      } catch (error) {
        return { ok: false, error: messageOf(error, '切换监控失败') }
      }
    }

    function subscribe(listener) {
      subscribers.add(listener)
      return () => { subscribers.delete(listener) }
    }

    function useAutoContinueAll() {
      const [state, setState] = useState(snapshot)
      useEffect(() => {
        const update = () => { setState(snapshot()) }
        const unsubscribe = subscribe(update)
        update()
        return unsubscribe
      }, [])
      return state
    }

    function useAutoContinueSession(sessionId) {
      const state = useAutoContinueAll()
      return typeof sessionId === 'string' ? state.sessions.get(sessionId) : undefined
    }

    function diagnosticTitle(status) {
      const failure = status.lastFailure && typeof status.lastFailure.message === 'string'
        ? status.lastFailure.message
        : '无'
      return '自动续跑监控\n阶段：' + String(status.phase || 'idle')
        + '\n重试：' + String(status.attempts ?? 0) + '/' + String(status.maxRetries ?? 0)
        + '\n最近失败：' + failure
    }

    function MonitoringBadge(props) {
      const status = useAutoContinueSession(props.sessionId)
      if (!status || status.enabled !== true) return null
      return h('span', {
        className: 'dac-badge',
        'data-dsh-auto-continue': 'monitoring',
        title: diagnosticTitle(status),
        'aria-live': 'polite',
      },
        h('span', { className: 'dac-status-dot', 'aria-hidden': 'true' }),
        h('span', { className: 'dac-badge-label' }, '正在监控中'),
      )
    }

    function RowIndicator(props) {
      const status = useAutoContinueSession(props.sessionId)
      if (!status || status.enabled !== true) return null
      return h('span', {
        className: 'dac-row-indicator',
        title: '自动续跑监控中',
        role: 'img',
        'aria-label': '自动续跑监控中',
      })
    }

    function ToggleMenuItem(props) {
      const status = useAutoContinueSession(props.sessionId)
      const current = status && status.enabled === true
      const label = current ? '自动续跑监控：已开启' : '自动续跑监控：未开启'

      function onSelect() {
        try {
          const setMenuOpen = props.useMenuOpenState && props.useMenuOpenState()[1]
          if (typeof setMenuOpen === 'function') setMenuOpen(false)
        } catch { /* menu cleanup is best-effort */ }
        Promise.resolve()
          .then(() => toggleSession(props.sessionId, !current))
          .catch(() => {})
      }

      if (MenuItemButton) {
        return h(MenuItemButton, { type: 'button', separatorBefore: true, onSelect }, label)
      }
      return h('button', {
        type: 'button',
        role: 'menuitem',
        onClick: onSelect,
        style: { display: 'block', width: '100%', textAlign: 'left' },
      }, label)
    }

    function SidebarIcon(props) {
      const size = props.size || 18
      return h('svg', {
        className: 'dac-sidebar-icon',
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      },
        h('path', { d: 'M20 7v5h-5' }),
        h('path', { d: 'M4 17v-5h5' }),
        h('path', { d: 'M6.1 8.2A7 7 0 0 1 18.6 7L20 12M4 12l1.4 5a7 7 0 0 0 12.5-1.2' }),
        h('path', { d: 'M8 12h2l1.2-2.5L13 14l1.2-2H16' }),
      )
    }

    function SessionRow({ status, name, busy, onStop }) {
      const failure = status.lastFailure && status.lastFailure.message
      const displayName = cleanTitle(name) || cleanTitle(status.title) || '未命名会话'
      return h('li', { className: 'dac-row', 'data-session-id': status.sessionId },
        h('div', { className: 'dac-row-head' },
          h('div', { className: 'dac-session' },
            h('div', { className: 'dac-session-name', title: status.sessionId }, displayName),
            h('div', { className: 'dac-session-id' }, status.sessionId),
          ),
          h('button', {
            className: 'dac-stop',
            type: 'button',
            disabled: busy,
            onClick: onStop,
          }, busy ? '正在停止…' : '停止监控'),
        ),
        h('div', { className: 'dac-meta' },
          h('span', null, '阶段：', h('strong', null, String(status.phase || 'idle'))),
          h('span', null, '重试：', h('strong', null, String(status.attempts ?? 0) + '/' + String(status.maxRetries ?? 0))),
        ),
        failure ? h('p', { className: 'dac-failure' }, '最近失败：' + String(failure)) : null,
      )
    }

    function AutoContinuePanel() {
      const state = useAutoContinueAll()
      const [busyId, setBusyId] = useState(null)
      const [actionError, setActionError] = useState(null)
      const busyRef = useRef(null)
      const sessions = Array.from(state.sessions.values()).filter((status) => status && status.enabled === true)

      async function stop(sessionId) {
        /* State only disables later renders; the ref also closes the same-frame gap. */
        if (busyRef.current !== null) return
        busyRef.current = sessionId
        setBusyId(sessionId)
        setActionError(null)
        try {
          const result = await toggleSession(sessionId, false)
          if (!result.ok) setActionError(result.error || '停止监控失败')
        } catch {
          setActionError('停止监控失败')
        } finally {
          busyRef.current = null
          setBusyId(null)
        }
      }

      return h('section', { className: 'dac-panel', 'aria-label': '自动续跑监控' },
        h('div', { className: 'dac-shell' },
          h('h1', { className: 'dac-title' }, '自动续跑监控'),
          h('p', { className: 'dac-subtitle' }, state.loaded
            ? '已开启监控的会话会在可恢复失败后自动续跑。'
            : '正在读取监控状态…'),
          state.error ? h('p', { className: 'dac-error', role: 'status' }, state.error) : null,
          actionError ? h('p', { className: 'dac-error', role: 'alert' }, actionError) : null,
          sessions.length === 0
            ? h('div', { className: 'dac-empty' }, '在左侧会话菜单中开启自动续跑监控')
            : h('ul', { className: 'dac-list' }, sessions.map((status) => h(SessionRow, {
                key: status.sessionId,
                status,
                name: resolveSessionTitle(state.titles, status),
                busy: busyId === status.sessionId,
                onStop: () => { void stop(status.sessionId) },
              }))),
        ),
      )
    }

    function apply(ctx) {
      ensureStyle()

      function register(name, options, Component) {
        ctx.slots.inject(name, () => ctx.slots.register(Object.assign({ name }, options), Component))
      }

      register('sidebar.workspaces.session.menu.item', {
        id: 'dsh-auto-continue.toggle',
        order: 520,
      }, ToggleMenuItem)
      register('conversation.session.header.utilities', {
        id: 'dsh-auto-continue.monitoring-badge',
        order: -20,
      }, MonitoringBadge)
      register('sidebar.session.row.trailing', {
        id: 'dsh-auto-continue.row-indicator',
        order: 60,
      }, RowIndicator)
      register('sidebar.panellist', {
        id: PANEL_ID,
        order: 16,
        label: '自动续跑',
      }, SidebarIcon)
      register('main', { key: PANEL_ID }, AutoContinuePanel)

      const pollingOwner = {}
      ctx.effect(() => {
        pollingOwners.add(pollingOwner)
        if (pollingTimer === null) {
          void refreshStatus()
          pollingTimer = setInterval(() => {
            if (document.visibilityState === 'visible') void refreshStatus()
          }, 1000)
          document.addEventListener('visibilitychange', onVisibilityChange)
        }
        return () => {
          pollingOwners.delete(pollingOwner)
          if (pollingOwners.size !== 0 || pollingTimer === null) return
          clearInterval(pollingTimer)
          pollingTimer = null
          document.removeEventListener('visibilitychange', onVisibilityChange)
        }
      }, 'dsh-auto-continue: status polling')

      ctx.effect(() => {
        let unsubscribe = null
        try {
          const sessionsService = resolveSessionsService(ctx)
          const listStore = sessionsService && sessionsService.list
          if (!listStore || typeof listStore.getSnapshot !== 'function') return undefined
          const syncTitles = () => {
            try {
              const next = titlesFromListSnapshot(listStore.getSnapshot())
              if (!next) return
              store.titles = next
              notify()
            } catch { /* session catalog read is best-effort */ }
          }
          syncTitles()
          if (typeof listStore.subscribe === 'function') {
            const sub = listStore.subscribe(syncTitles)
            if (typeof sub === 'function') unsubscribe = sub
          }
        } catch { /* optional sessions service must never break slot registration */ }
        return () => {
          if (unsubscribe !== null) {
            try { unsubscribe() } catch { /* disposer cleanup is best-effort */ }
            unsubscribe = null
          }
        }
      }, 'dsh-auto-continue: session titles')
    }

    const pollingOwners = new Set()
    let pollingTimer = null
    function onVisibilityChange() {
      if (document.visibilityState === 'visible') void refreshStatus()
    }

    return { inject: ['slots'], apply }
  },
})
