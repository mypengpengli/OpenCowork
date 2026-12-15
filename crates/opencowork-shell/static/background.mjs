// One inexpensive list across workspaces. Request a transcript only for a
// reattached conversation, and only when a checkpoint has changed.
export function initBackground({state,request,workspaceName,workspaceKey,open,renderSidebarSessions,renderRemote,finished}) {
  const $ = id => document.getElementById(id)
  const tr = (zh,en) => state.locale === 'zh' ? zh : en
  const dialog = $('background-dialog'), button = $('background-button'), list = $('background-list')
  const active = item => !item.finishedAt
  const local = new Set()
  let rows = [], timer, inflight, lastKey
  function draw() {
    const running = rows.filter(active)
    const label = tr('后台任务','Background tasks')
    button.title = $('background-title').textContent = button.querySelector('.background-label').textContent = label
    button.setAttribute('aria-label', label + ' ' + running.length)
    button.hidden = !running.length
    $('background-count').textContent = running.length
    $('background-close').setAttribute('aria-label',tr('关闭','Close'))
    $('background-hint').textContent = tr('切换项目或刷新页面后，任务会继续。点击任务可回到原会话。','Tasks continue across project switches and reloads. Select a task to return to its conversation.')
    if (!dialog.open) return
    const labels = {
      waiting:tr('等待模型','Waiting'), reasoning:tr('思考中','Reasoning'), streaming:tr('正在回复','Responding'),
      preparing:tr('准备工具','Preparing'), tool:tr('执行工具','Using tools'), stopping:tr('正在停止','Stopping'),
      completed:tr('已完成','Done'), failed:tr('已中断','Interrupted'), cancelled:tr('已停止','Stopped'),
    }
    const key = JSON.stringify([state.locale,rows.map(i => [i.id,i.phase,i.calls,i.status])])
    if (key !== lastKey) {
      lastKey = key
      const focus = document.activeElement?.dataset.action
      list.replaceChildren()
      for (const [title,items] of [[tr('运行中','Active'),running],[tr('最近结束','Recent'),rows.filter(i => !active(i))]]) {
        if (!items.length && items !== running) continue
        const heading = document.createElement('h3')
        heading.textContent = title + '  ' + items.length
        list.append(heading)
        if (!items.length) {
          const empty = document.createElement('p')
          empty.textContent = tr('当前没有正在执行的对话任务。','No active conversations.')
          list.append(empty)
        }
        for (const item of items) {
          const row = document.createElement('div')
          row.className = 'bg-row'
          row.dataset.status = item.status
          const link = document.createElement('button')
          link.className = 'bg-open'
          link.type = 'button'
          link.dataset.action = item.id
          const name = document.createElement('strong'), details = document.createElement('small')
          name.textContent = item.title
          const time = document.createElement('span')
          time.dataset.start = item.startedAt
          if (item.finishedAt) time.dataset.end = item.finishedAt
          details.append(workspaceName(item.workspace) + ' · ' + (labels[item.status] || labels[item.phase]) +
            ' · ' + item.calls + tr(' 次调用 · ',' calls · '), time)
          link.title = item.workspace
          link.append(name,details)
          link.onclick = async () => {
            try { await open(item); dialog.close() }
            catch(e) { $('background-error').textContent = e.message }
          }
          row.append(link)
          if (active(item)) {
            const stop = document.createElement('button')
            stop.type = 'button'
            stop.className = 'bg-stop'
            stop.textContent = tr('停止','Stop')
            stop.dataset.action = 'stop-' + item.id
            stop.disabled = item.status === 'stopping'
            stop.onclick = async () => {
              stop.disabled = true
              try { await request('/api/chat/' + encodeURIComponent(item.id) + '/cancel',{method:'POST'}); changed() }
              catch(e) { $('background-error').textContent = e.message; stop.disabled = false }
            }
            row.append(stop)
          }
          list.append(row)
        }
      }
      if (focus) [...list.querySelectorAll('button')].find(b => b.dataset.action === focus)?.focus({preventScroll:true})
    }
    for (const el of list.querySelectorAll('[data-start]')) {
      const sec = Math.floor(Math.max(0,(Number(el.dataset.end) || Date.now()) - el.dataset.start) / 1000)
      el.textContent = Math.floor(sec/60) + ':' + String(sec%60).padStart(2,'0')
    }
  }
  async function snapshot(turn) {
    if (turn.snapshot) return turn.snapshot
    const revision = turn.item.revision
    turn.snapshot = request('/api/background/' + encodeURIComponent(turn.id)).then(session => {
      turn.session = session
      turn.pending.userAlreadySaved = true
      turn.pending.messages = []
      turn.pending.currentTask = session.messages?.findLast(m => m.role === 'user')?.task_id
      turn.revision = revision
      const delivered = session.delivered_user_messages || []
      if (turn.noticeId && delivered.includes(turn.noticeId)) {
        turn.delivered.add(turn.noticeId)
        turn.delivery = tr('已交给智能体','Delivered')
      }
    }).finally(() => { turn.snapshot = null })
    return turn.snapshot
  }
  async function refresh() {
    if (!state.bootstrap) return
    const items = await request('/api/background')
    rows = items
    draw()
    const live = new Set(items.filter(active).map(i => i.id))
    let changed = false
    for (const turn of state.turns.values()) {
      if (!turn.remote || live.has(turn.id)) continue
      state.turns.delete(turn.sessionId)
      changed = true
      await finished(turn,items.find(i => i.id === turn.id))
    }
    for (const item of items.filter(active)) {
      const id = item.sessionId
      if (local.has(item.id) || state.liveTurn?.id === item.id && !state.liveTurn.remote) continue
      let turn = state.turns.get(id)
      if (!turn) {
        turn = {remote:true, started:true, id:item.id, sessionId:id, startedAt:performance.now() - (Date.now()-item.startedAt),
          events:[], delivered:new Set(),queued:new Set(), pending:{id:item.id,userAlreadySaved:true,userInput:item.title,messages:[]}}
        state.turns.set(id,turn)
        if (!state.bootstrap.sessions.some(s => s.id === id)) state.bootstrap.sessions.unshift({
          id, title:item.title, updatedAtUnixMs:item.startedAt,workspace:item.workspace,messageCount:1,
        })
        changed = true
      }
      if (!turn.remote) continue
      turn.item = item
      turn.pending.phase = item.phase
      turn.stopping = item.status === 'stopping'
      if (turn === state.liveTurn && turn.revision !== item.revision && !document.hidden &&
          state.currentView === 'chat' && workspaceKey(item.workspace) === workspaceKey(state.bootstrap.cwd)) {
        await snapshot(turn)
        renderRemote(turn)
      }
    }
    if (changed) {
      renderSidebarSessions()
      window.dispatchEvent(new Event('opencowork:composer-state'))
    }
    $('background-error').textContent = ''
  }
  function poll() {
    if (inflight) return inflight
    clearTimeout(timer)
    inflight = refresh().catch(e => { $('background-error').textContent = e.message }).finally(() => {
      inflight = null
      timer = setTimeout(poll,dialog.open || state.turns.size ? 1200 : 12000)
    })
    return inflight
  }
  async function recoverStream(turn) {
    const item = (await request('/api/background')).find(i => i.id === turn.id)
    if (!item) return null
    if (active(item)) {
      local.delete(item.id)
      turn.item = item
      turn.remote = true
      turn.pending.phase = item.phase
      turn.revision = -1
      changed()
      return {remote:true}
    }
    return {session:await request('/api/sessions/' + encodeURIComponent(item.sessionId)),status:item.status}
  }
  function changed(id) {
    if (id) {
      local.add(id)
      if (local.size > 100) local.delete(local.values().next().value)
    }
    clearTimeout(timer)
    timer = setTimeout(poll,80)
  }
  button.onclick = () => { dialog.showModal(); draw(); void poll() }
  $('background-close').onclick = () => dialog.close()
  window.addEventListener('opencowork:locale-changed',draw)
  window.addEventListener('pageshow',e => { if (e.persisted) void poll() })
  document.addEventListener('visibilitychange',() => { if (!document.hidden) void poll() })
  return { start:poll, snapshot, changed, recoverStream }
}
