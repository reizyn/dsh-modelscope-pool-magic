/**
 * dsh-pool-ui · 界面半（注入到首页的一段独立脚本，无框架）
 *
 * 收起态：右侧一个 36px 圆标「池」，可上下拖动，位置记在 localStorage。
 * 展开态：圆标下方一张小卡片（魔粒 / Key / 模型 / Key# / 冷却 + 管理）。
 * 6 秒无操作自动收回（面板开着时不收）。
 * 「管理」弹出原生 Key 管理面板，直接读写池的 /api/state 与 /api/action。
 */
;(function () {
  if (window.__dshPoolOverlay) return
  window.__dshPoolOverlay = true

  const POLL_MS = 5000
  const IDLE_MS = 6000
  // 魔改版优先，装原版也能用（两边路由不同，靠探测选）
  const BASES = ['/modelscope-pool-magic', '/modelscope-pool']
  let BASE = null
  async function resolveBase() {
    if (BASE) return BASE
    for (const b of BASES) {
      try {
        const res = await fetch(b + '/api/state', { credentials: 'same-origin', headers: { accept: 'application/json' } })
        if (res.ok) {
          BASE = b
          return b
        }
      } catch {}
    }
    BASE = BASES[0]
    return BASE
  }
  const TOP_KEY = 'dshPoolOverlayTop'

  const host = document.createElement('div')
  host.id = 'dsh-pool-overlay'
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000'
  document.documentElement.appendChild(host)

  const shadow = host.attachShadow({ mode: 'open' })
  shadow.innerHTML = `
<style>
  .wrap { position: absolute; right: 10px; top: 50%; display: flex; flex-direction: column; align-items: flex-end;
          pointer-events: none; font: 12px/1.5 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; color: #e6e6e9; }
  .badge { position: relative; width: 36px; height: 36px; border-radius: 50%; pointer-events: auto; cursor: grab;
           display: flex; align-items: center; justify-content: center; user-select: none; touch-action: none;
           background: radial-gradient(120% 120% at 30% 20%, #232b3d, #171a21 70%);
           border: 1px solid rgba(120,160,255,.38); box-shadow: 0 6px 18px rgba(0,0,0,.45); }
  .badge:active { cursor: grabbing; }
  .badge .bi { font-size: 14px; font-weight: 700; color: #cfe3ff; letter-spacing: 0; }
  .badge .bdot { position: absolute; top: 0; right: 0; width: 9px; height: 9px; border-radius: 50%;
                 background: #3ddc84; border: 2px solid #16161a; box-shadow: 0 0 6px #3ddc84; }
  .badge .bdot.off { background: #8a8a92; box-shadow: none; }
  .badge .bdot.cool { background: #ffcf70; box-shadow: 0 0 6px #ffcf70; }

  .cap { display: none; width: 96px; margin-top: 6px; pointer-events: auto; background: rgba(24,24,28,.95);
         border: 1px solid rgba(255,255,255,.12); border-radius: 12px; box-shadow: 0 10px 28px rgba(0,0,0,.45);
         padding: 8px 8px 7px; backdrop-filter: blur(8px); }
  .cap.on { display: block; }
  .ttl { display: flex; align-items: center; justify-content: space-between; font-weight: 600; font-size: 11px;
         color: #fff; margin-bottom: 5px; }
  .ttl .x { cursor: pointer; color: #8d8d96; font-size: 12px; padding: 0 2px; }
  .ttl .x:hover { color: #fff; }
  .row { display: flex; align-items: baseline; justify-content: space-between; gap: 5px; }
  .k { color: #9a9aa4; font-size: 10px; flex: none; }
  .v { color: #e6e6e9; font-size: 10.5px; text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .v.mono { font-family: ui-monospace, Consolas, monospace; font-size: 10px; }
  .bar { height: 3px; border-radius: 2px; background: rgba(255,255,255,.12); margin: 5px 0 6px; overflow: hidden; }
  .bar > i { display: block; height: 100%; width: 0; background: linear-gradient(90deg,#3ddc84,#7ee787); transition: width .3s; }
  .mg { width: 100%; margin-top: 6px; padding: 4px 0; cursor: pointer; border-radius: 8px; font-size: 11px;
        color: #cfe3ff; background: rgba(90,140,255,.16); border: 1px solid rgba(120,160,255,.34); }
  .mg:hover { background: rgba(90,140,255,.26); }

  .panel { position: fixed; right: 56px; top: 50%; transform: translateY(-50%); width: min(560px, calc(100vw - 90px));
           max-height: 78vh; display: none; flex-direction: column; pointer-events: auto; background: #16161a; color: #e6e6e9;
           border: 1px solid rgba(255,255,255,.12); border-radius: 12px; box-shadow: 0 18px 50px rgba(0,0,0,.55); overflow: hidden; }
  .panel.on { display: flex; }
  .ph { display: flex; align-items: center; gap: 8px; padding: 9px 11px; border-bottom: 1px solid rgba(255,255,255,.09); background: #1b1b20; }
  .ph h3 { margin: 0; font-size: 12.5px; font-weight: 600; flex: 1; }
  .btn { cursor: pointer; border-radius: 6px; padding: 4px 8px; font-size: 11.5px; color: #d5d5da;
         background: rgba(255,255,255,.06); border: 1px solid rgba(255,255,255,.12); white-space: nowrap; }
  .btn:hover { background: rgba(255,255,255,.13); color: #fff; }
  .btn.pri { color: #cfe3ff; background: rgba(90,140,255,.16); border-color: rgba(120,160,255,.35); }
  .btn.danger { color: #ffb4b4; background: rgba(255,90,90,.12); border-color: rgba(255,120,120,.3); }
  .pb { overflow: auto; padding: 10px 11px 12px; }
  .cards { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 10px; }
  .card { background: rgba(255,255,255,.045); border: 1px solid rgba(255,255,255,.08); border-radius: 8px; padding: 7px 8px; }
  .card b { display: block; font-size: 13px; font-weight: 600; color: #fff; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .card span { font-size: 10.5px; color: #93939c; }
  .keys { display: flex; flex-direction: column; gap: 6px; }
  .krow { display: grid; grid-template-columns: 26px 1fr auto; gap: 8px; align-items: center;
          background: rgba(255,255,255,.04); border: 1px solid rgba(255,255,255,.07); border-radius: 8px; padding: 6px 8px; }
  .krow.off { opacity: .55; }
  .krow .id { font-size: 11px; color: #9a9aa4; font-family: ui-monospace, monospace; }
  .krow .main { min-width: 0; }
  .krow .m1 { font-size: 11.5px; color: #e6e6e9; display: flex; gap: 6px; align-items: baseline; flex-wrap: wrap; }
  .krow .m1 .msk { font-family: ui-monospace, monospace; color: #c9c9d1; }
  .krow .m1 .tag { font-size: 10px; padding: 0 5px; border-radius: 999px; border: 1px solid rgba(255,255,255,.16); color: #b9b9c2; }
  .krow .m1 .tag.ok { color: #7ee787; border-color: rgba(126,231,135,.35); }
  .krow .m1 .tag.cool { color: #ffcf70; border-color: rgba(255,207,112,.35); }
  .krow .m2 { font-size: 10.5px; color: #8d8d96; margin-top: 1px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .krow .ops { display: flex; gap: 4px; }
  .foot { display: flex; gap: 6px; margin-top: 10px; }
  .foot input, .foot select { flex: 1; min-width: 0; background: #101014; color: #e6e6e9; border: 1px solid rgba(255,255,255,.14);
                              border-radius: 7px; padding: 5px 8px; font-size: 11.5px; }
  .toast { margin-top: 8px; font-size: 11px; color: #9ad0ff; min-height: 15px; }
  .toast.err { color: #ff9b9b; }
  .dbg { margin-top: 4px; font-size: 10.5px; color: #7c7c86; word-break: break-all; }
  .urlbox { margin-top: 6px; font-size: 11px; color: #cfe3ff; background: #101014; border: 1px solid rgba(120,160,255,.3);
            border-radius: 6px; padding: 5px 7px; user-select: all; }
</style>
<div class="wrap" id="wrap">
  <div class="badge" id="badge" title="魔搭池"><span class="bi">池</span><i class="bdot" id="bdot"></i></div>
  <div class="cap" id="cap">
    <div class="ttl"><span>魔搭池</span><span class="x" id="shrink">收起</span></div>
    <div class="row"><span class="k">魔粒</span><span class="v" id="m">-</span></div>
    <div class="bar"><i id="mb"></i></div>
    <div class="row"><span class="k">Key</span><span class="v" id="kc">-</span></div>
    <div class="row"><span class="k">模型</span><span class="v" id="mo">-</span></div>
    <div class="row"><span class="k">Key#</span><span class="v mono" id="lk">-</span></div>
    <div class="row"><span class="k">冷却</span><span class="v" id="cd">-</span></div>
    <button class="mg" id="manage">管理</button>
  </div>
  <div class="panel" id="panel">
    <div class="ph">
      <h3>魔搭池 · Key 管理</h3>
      <button class="btn" id="refresh">刷新额度</button>
      <button class="btn" id="restoreAll">全部恢复</button>
      <button class="btn" id="export">导出 key</button>
      <button class="btn" id="import">导入 key</button>
      <input type="file" id="importfile" accept=".json,.txt,application/json,text/plain" hidden>
      <button class="btn" id="raw">原页地址</button>
      <button class="btn" id="close">收起</button>
    </div>
    <div class="pb">
      <div class="cards">
        <div class="card"><b id="c1">-</b><span>魔粒剩余</span></div>
        <div class="card"><b id="c2">-</b><span>可用 Key</span></div>
        <div class="card"><b id="c3">-</b><span>当前模型</span></div>
        <div class="card"><b id="c4">-</b><span>最近 Key</span></div>
      </div>
      <div class="keys" id="keys"></div>
      <div class="foot">
        <input id="newkey" placeholder="粘贴 ms- 开头的 Key，回车添加" autocomplete="off" spellcheck="false">
        <button class="btn pri" id="addbtn">添加</button>
      </div>
      <div class="foot">
        <select id="modelsel"></select>
        <button class="btn" id="setsel">设为当前模型</button>
      </div>
      <div class="toast" id="toast"></div>
      <div class="dbg" id="dbg"></div>
      <div class="urlbox" id="urlbox" hidden></div>
    </div>
  </div>
</div>`

  const $ = (id) => shadow.getElementById(id)
  const el = {
    wrap: $('wrap'), badge: $('badge'), bdot: $('bdot'), cap: $('cap'),
    m: $('m'), mb: $('mb'), kc: $('kc'), mo: $('mo'), lk: $('lk'), cd: $('cd'),
    panel: $('panel'), keys: $('keys'), toast: $('toast'), modelsel: $('modelsel'), newkey: $('newkey'),
    c1: $('c1'), c2: $('c2'), c3: $('c3'), c4: $('c4'), dbg: $('dbg'), urlbox: $('urlbox'),
    importfile: $('importfile'),
  }

  let state = null
  let toastTimer = 0
  let idleTimer = 0

  // ---- 垂直位置（拖动 + 记忆） ----
  function clampTop(top) {
    const max = Math.max(8, window.innerHeight - 44)
    return Math.min(Math.max(8, top), max)
  }
  function applyTop(top) {
    el.wrap.style.top = `${clampTop(top)}px`
    el.wrap.style.transform = 'none'
  }
  const savedTop = Number(localStorage.getItem(TOP_KEY))
  applyTop(Number.isFinite(savedTop) && savedTop > 0 ? savedTop : Math.round(window.innerHeight / 2 - 18))
  window.addEventListener('resize', () => applyTop(parseFloat(el.wrap.style.top) || 0))

  let drag = null
  el.badge.addEventListener('pointerdown', (e) => {
    drag = { y: e.clientY, top: parseFloat(el.wrap.style.top) || 0, moved: false }
    el.badge.setPointerCapture(e.pointerId)
  })
  el.badge.addEventListener('pointermove', (e) => {
    if (!drag) return
    const dy = e.clientY - drag.y
    if (Math.abs(dy) > 4) drag.moved = true
    if (drag.moved) applyTop(drag.top + dy)
  })
  el.badge.addEventListener('pointerup', (e) => {
    if (!drag) return
    const moved = drag.moved
    drag = null
    try { el.badge.releasePointerCapture(e.pointerId) } catch {}
    if (moved) {
      localStorage.setItem(TOP_KEY, String(Math.round(parseFloat(el.wrap.style.top) || 0)))
      return
    }
    el.cap.classList.contains('on') ? collapse() : expand()
  })

  function expand() {
    el.cap.classList.add('on')
    scheduleIdle()
  }
  function collapse() {
    el.cap.classList.remove('on')
    el.panel.classList.remove('on')
    clearTimeout(idleTimer)
  }
  function scheduleIdle() {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      if (el.panel.classList.contains('on')) return
      if (el.badge.matches(':hover') || el.cap.matches(':hover')) return
      collapse()
    }, IDLE_MS)
  }

  $('shrink').onclick = () => collapse()
  el.cap.addEventListener('mouseenter', () => clearTimeout(idleTimer))
  el.cap.addEventListener('mouseleave', () => scheduleIdle())

  function toast(msg, bad) {
    el.toast.textContent = msg || ''
    el.toast.className = 'toast' + (bad ? ' err' : '')
    clearTimeout(toastTimer)
    if (msg) toastTimer = setTimeout(() => { el.toast.textContent = '' }, 4500)
  }

  function text(v) {
    if (v === undefined || v === null || v === '') return '—'
    return String(v)
  }

  function shortModel(id) {
    const s = String(id || '')
    return s.length > 22 ? s.slice(0, 20) + '…' : s
  }

  function paint() {
    const s = state
    if (!s) {
      el.bdot.className = 'bdot off'
      el.badge.title = '魔搭池 · 接口不可用'
      el.m.textContent = '不可用'
      el.kc.textContent = '—'
      el.cd.textContent = '—'
      return
    }
    const magic = s.magic || {}
    const left = Number(magic.left ?? 0)
    const total = Number(magic.total ?? 0)
    const cooling = Number(s.cooling ?? 0)
    el.bdot.className = 'bdot' + (Number(s.available) > 0 ? (cooling > 0 ? ' cool' : '') : ' off')
    el.badge.title = `魔搭池 · 魔粒 ${left}/${total} · Key ${s.available ?? 0}/${s.total ?? 0}`
      + ` · 模型 ${s.lastModel || s.model || '跟随请求'} · Key# ${s.lastKey || '—'}`
    el.m.textContent = `${left}/${total}`
    el.mb.style.width = total > 0 ? `${Math.min(100, (left / total) * 100)}%` : '0%'
    el.kc.textContent = `${s.available ?? 0}/${s.total ?? 0}`
    el.mo.textContent = shortModel(s.lastModel || s.model) || '跟随请求'
    el.lk.textContent = text(s.lastKey)
    el.cd.textContent = cooling > 0 ? `${cooling} 把` : '无'

    el.c1.textContent = `${left}/${total}`
    el.c2.textContent = `${s.available ?? 0}/${s.total ?? 0}`
    el.c3.textContent = shortModel(s.lastModel || s.model) || '跟随请求'
    el.c4.textContent = text(s.lastKey)

    const list = Array.isArray(s.keys) ? s.keys : []
    el.keys.textContent = ''
    for (const k of list) {
      const isCool = k.state === 'cooling'
      const row = document.createElement('div')
      row.className = 'krow' + (isCool ? ' off' : '')
      const q = k.quota || {}
      const quotaText = q.ok ? `剩余 ${q.available ?? '?'}/${q.total ?? '?'} 魔粒` : '额度未知'
      const until = isCool && k.untilAt ? new Date(k.untilAt).toLocaleString('zh-CN', { hour12: false }) : ''
      row.innerHTML = '<div class="id">' + (k.id || '') + '</div>'
        + '<div class="main"><div class="m1"><span class="msk">' + (k.masked || '') + '</span>'
        + '<span class="tag ' + (isCool ? 'cool' : 'ok') + '">' + (isCool ? '冷却中' : '可用') + '</span>'
        + '<span class="tag">' + (k.region || 'cn') + '</span>'
        + (k.manual ? '<span class="tag">手动</span>' : '') + '</div>'
        + '<div class="m2">' + quotaText + ' · 已用 ' + (k.used ?? 0) + ' 次'
        + (until ? ' · 到期 ' + until : '') + (k.reason ? ' · ' + k.reason : '') + '</div></div>'
        + '<div class="ops"></div>'
      const ops = row.querySelector('.ops')
      const mk = (label, action, cls) => {
        const b = document.createElement('button')
        b.className = 'btn' + (cls ? ' ' + cls : '')
        b.textContent = label
        b.onclick = () => act(action, { id: k.id }, label)
        return b
      }
      ops.appendChild(mk('恢复', 'restore'))
      ops.appendChild(mk('停用', 'stop'))
      ops.appendChild(mk('禁用', 'disable'))
      const del = mk('删除', 'remove', 'danger')
      del.onclick = () => {
        if (confirm('删除 Key ' + k.id + '（' + (k.masked || '') + '）？会写回 keys.json。')) act('remove', { id: k.id }, '删除')
      }
      ops.appendChild(del)
      el.keys.appendChild(row)
    }
    if (list.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'krow off'
      empty.innerHTML = '<div class="id">—</div><div class="main"><div class="m1">状态里没有 Key 条目</div>'
        + '<div class="m2">看最下方灰字：若写 state 读取失败，说明界面拿不到池的 API</div></div><div class="ops"></div>'
      el.keys.appendChild(empty)
    }

    const models = Array.isArray(s.models) ? s.models : []
    const sig = models.map((x) => x.id).join('|')
    if (el.modelsel.dataset.sig !== sig) {
      el.modelsel.dataset.sig = sig
      el.modelsel.textContent = ''
      const auto = document.createElement('option')
      auto.value = ''
      auto.textContent = '跟随请求（不指定）'
      el.modelsel.appendChild(auto)
      for (const m of models) {
        const o = document.createElement('option')
        o.value = m.id
        o.textContent = m.name || m.id
        el.modelsel.appendChild(o)
      }
    }
    el.modelsel.value = s.model || ''
  }

  async function load() {
    try {
      const base = await resolveBase()
      const res = await fetch(base + '/api/state', { credentials: 'same-origin', headers: { accept: 'application/json' } })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      state = await res.json()
      paint()
      const n = Array.isArray(state.keys) ? state.keys.length : -1
      el.dbg.textContent = 'state ok · ' + base + ' · keys=' + n + ' · total=' + state.total + ' · available=' + state.available
    } catch (error) {
      state = null
      paint()
      el.dbg.textContent = 'state 读取失败 · ' + (error && error.message ? error.message : error) + ' · ' + ((await resolveBase()) + '/api/state')
    }
  }

  async function act(action, extra, label) {
    try {
      const res = await fetch((await resolveBase()) + '/api/action', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(Object.assign({ action }, extra || {})),
      })
      const data = await res.json().catch(() => ({}))
      if (data && data.ok === false) toast((label || action) + ' 失败：' + (data.message || '未知错误'), true)
      else toast(data && data.message ? data.message : (label || action) + ' 完成')
      await load()
    } catch (error) {
      toast((label || action) + ' 失败：' + (error && error.message ? error.message : error), true)
    }
  }

  $('manage').onclick = () => {
    el.panel.classList.toggle('on')
    if (el.panel.classList.contains('on')) { load(); toast(''); clearTimeout(idleTimer) } else scheduleIdle()
  }
  $('close').onclick = () => { el.panel.classList.remove('on'); collapse() }
  $('refresh').onclick = () => act('refresh', {}, '刷新额度')
  $('restoreAll').onclick = () => act('restoreAll', {}, '全部恢复')
  $('raw').onclick = async () => {
    const url = new URL(await resolveBase(), location.href).href
    el.urlbox.textContent = url
    el.urlbox.hidden = !el.urlbox.hidden
    if (!el.urlbox.hidden) toast('地址已显示在下方，选中复制到已登录 DSH 网页的浏览器里打开')
  }
  $('export').onclick = async () => {
    try {
      const base = await resolveBase()
      const res = await fetch(base + '/api/export', { credentials: 'same-origin', headers: { accept: 'application/json' } })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      const data = await res.json()
      if (!data || data.ok !== true) throw new Error((data && data.error) || '导出失败')
      const n = Array.isArray(data.keys) ? data.keys.length : 0
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = 'magic-pool-backup-' + stamp + '.json'
      document.body.appendChild(a)
      a.click()
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove() }, 1000)
      toast('已导出 ' + n + ' 个 Key（含明文，注意保管）')
    } catch (error) {
      toast('导出失败：' + (error && error.message ? error.message : error), true)
    }
  }
  $('setsel').onclick = () => act('setModel', { value: el.modelsel.value }, '设置模型')

  // 导入：读本地备份（magic-pool-backup-*.json）或纯文本 Key 列表
  $('import').onclick = () => el.importfile.click()
  el.importfile.addEventListener('change', async () => {
    const file = el.importfile.files && el.importfile.files[0]
    if (!file) return
    try {
      const raw = await file.text()
      let data
      try {
        data = JSON.parse(raw)
      } catch {
        data = raw
      }
      const base = await resolveBase()
      const res = await fetch(base + '/api/import', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ keys: data }),
      })
      const out = await res.json().catch(() => null)
      if (!res.ok || !out || out.ok !== true) {
        throw new Error((out && (out.message || out.error)) || 'HTTP ' + res.status)
      }
      toast(out.message || ('已导入 ' + (out.count ?? 0) + ' 个 Key'))
      load()
    } catch (error) {
      toast('导入失败：' + (error && error.message ? error.message : error), true)
    } finally {
      el.importfile.value = ''
    }
  })

  const add = () => {
    const v = el.newkey.value.trim()
    if (!v) { toast('先粘贴一个 Key', true); return }
    act('add', { value: v }, '添加').then(() => { el.newkey.value = '' })
  }
  $('addbtn').onclick = add
  el.newkey.addEventListener('keydown', (e) => { if (e.key === 'Enter') add() })

  load()
  setInterval(() => { if (!document.hidden) load() }, POLL_MS)
  console.log('[dsh-pool-ui] overlay mounted')
})()
