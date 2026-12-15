// Instrument angles are decorative. The counters and history always use real calls.
const sectors = [
  ['读取', 'Read', '#60e7c0', ['read', 'read_file', 'materials', 'lspcontext', 'open_memory_page']],
  ['搜索', 'Find', '#5fcefc', ['glob_search', 'grep_search', 'glob', 'grep', 'toolsearch', 'search_materials']],
  ['编辑', 'Edit', '#ffbe69', ['edit', 'edit_file', 'write', 'write_file', 'apply_patch']],
  ['终端', 'Shell', '#b29bff', ['bash', 'shell', 'run_command', 'process']],
  ['控制', 'Control', '#61d8df', ['computer', 'browser']],
  ['其他', 'Other', '#b3c6d4', []],
]

const sectorOf = name => {
  const i = sectors.findIndex(s => s[3].includes(name.toLowerCase()))
  return i < 0 ? sectors.length - 1 : i
}

// Walk backward so providers that reuse call IDs across iterations pair correctly.
export function turnCalls(messages, archive = []) {
  const results = new Map(), calls = []
  // Find the earliest user input with the last task ID. Do not consume tools
  // between a previous task's prompt and this task's first user message.
  let taskId, start = 0
  const total = archive.length + messages.length
  const at = i => i < archive.length ? archive[i] : messages[i - archive.length]
  for (let i = total - 1; i >= 0; --i) {
    const message = at(i)
    if (message.role !== 'user') continue
    if (taskId && message.task_id !== taskId) break
    start = i
    taskId = message.task_id
    if (!taskId) break
  }
  for (let i = total - 1; i >= start; --i) {
    const message = at(i)
    const blocks = message.blocks || []
    for (let j = blocks.length - 1; j >= 0; --j) {
      const b = blocks[j]
      if (b.type === 'tool_result') results.set(b.tool_use_id ?? b.toolUseId, b)
      if (b.type !== 'tool_use') continue
      const result = results.get(b.id)
      results.delete(b.id)
      calls.push({ call: b, result, sector: sectorOf(b.name) })
    }
  }
  return calls
}

const node = (tag, cls, text = '') => {
  const el = document.createElement(tag)
  el.className = cls
  el.textContent = text
  return el
}
function button(label, action, cls = 'dial-link') {
  const el = node('button', cls, label)
  el.type = 'button'
  el.addEventListener('click', action)
  return el
}

// Request records are snapshots. A streamed update replaces the same ID in
// the saved session, including after context compaction.
export function modelReadout(saved, live, taskId) {
  if (!taskId) return
  const records = new Map()
  for (const r of saved || []) if (r.taskId === taskId) records.set(r.id, r)
  for (const r of live?.values() || []) if (r.taskId === taskId) records.set(r.id, r)
  if (!records.size) return
  const all = [...records.values()]
  const usage = r => Object.values(r.usage || {}).reduce((sum,v) => sum + Number(v || 0),0)
  const total = all.reduce((n,r) => n + usage(r),0)
  const latest = all.at(-1)
  const used = usage(latest) || latest.estimatedInput
  const window = latest.contextWindow
  const measured = all.findLast(r => r.elapsedMs > 0 && r.usage?.output_tokens > 0)
  return { total, window, used, remaining: window && used ? Math.max(0, window-used) : null,
    first:all.findLast(r => r.firstTextMs != null)?.firstTextMs, event:latest.firstEventMs,
    rate:measured ? measured.usage.output_tokens*1000/measured.elapsedMs : null }
}

export function taskTree(tasks) {
  const children = new Map(), seen = new Set(), result = []
  for (const t of tasks) {
    if (!children.has(t.parent)) children.set(t.parent,[])
    children.get(t.parent).push(t)
  }
  function visit(t, level) {
    if (seen.has(t.id)) return
    seen.add(t.id)
    result.push({...t, level})
    for (const child of children.get(t.id) || []) visit(child,level+1)
  }
  const ids = new Set(tasks.map(t => t.id))
  for (const t of tasks) if (!ids.has(t.parent)) visit(t,0)
  for (const t of tasks) visit(t,0)
  return result
}

// Stable positions on the drum, independent of how many tools have run.
// The six filters below the dial still cover tools currently out of sight.
const stations = [
  ['读取文件','Read','read_file','read'],
  ['搜索内容','Grep','grep_search','grep'],
  ['查找文件','Glob','glob_search','glob'],
  ['运行命令','Shell','bash','shell','run_command'],
  ['管理进程','Process','process'],
  ['项目资料','Materials','materials'],
  ['查找工具','Tools','toolsearch'],
  ['技能','Skill','skill'],
  ['代码分析','LSP','lspcontext'],
  ['网页浏览','Browser','browser'],
  ['操作电脑','Computer','computer'],
  ['子智能体','Agents','subagents'],
  ['项目记忆','Memory','memory'],
  ['检索资料','Search docs','search_materials'],
  ['记忆页面','Open note','open_memory_page'],
  ['其他工具','Other'],
  ['任务计划','Plan','updateplan'],
  ['应用补丁','Patch','apply_patch'],
  ['编辑文件','Edit','edit_file','edit'],
  ['写入文件','Write','write_file','write'],
]
const pitch = 360 / stations.length
const stationIndex = new Map(stations.flatMap((row,i) => row.slice(2).map(name => [name,i])))
export const stationOf = name => stationIndex.get(name.toLowerCase()) ?? stations.findIndex(row => row.length === 2)

export function dialTravel(start, slot) {
  const distance = ((-slot * pitch - start) % 360 + 540) % 360 - 180
  const end = start + distance
  const repeat = Math.abs(distance) < .5
  return {
    end, contact:end + (repeat ? -.86 : Math.sign(distance)*1.1),
    duration:repeat ? 230 : 412 + Math.min(240,Math.abs(distance)*2.3),
  }
}

// The axle is outside the viewport. Only the engraved edge of the drum
// passes through the reader. The collector and the glassware do not rotate.
function buildWheel(panel, filterBy) {
  const rotor = panel.querySelector('.dial-rotor')
  const add = (tag, attrs, parent = rotor) => {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag)
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value)
    parent.append(el)
    return el
  }
  const x = -500, y = 220, radius = 720
  const rotate = a => 'rotate(' + a + ' ' + x + ' ' + y + ')'
  const at = (r,a) => {
    const rad = a*Math.PI/180
    return (x+Math.cos(rad)*r).toFixed(2) + ' ' + (y+Math.sin(rad)*r).toFixed(2)
  }
  const circle = (r, stroke, width, fill='none', other={}) => add('circle', {
    cx:x, cy:y, r, fill, stroke, 'stroke-width':width, ...other,
  })
  circle(radius+5,'#51412510',9)
  circle(radius+1,'#483d3329',3)
  circle(radius,'#817e74',1,'#fffdf9')
  circle(717,'#d0cabf',1)
  circle(707,'#cdc8be',.65)
  circle(687,'#e6e2db',4)
  circle(684,'#afaaa1',.75)
  circle(524,'#b6b1a7',1,'#f3f1eb')
  circle(521,'white',1)
  circle(513,'#b2ae9f',.8)
  circle(509,'#a49e93',3.6,'none',{'stroke-dasharray':'.1 8','stroke-linecap':'round'})
  circle(509,'#fff',2.7,'none',{'stroke-dasharray':'.1 8','stroke-linecap':'round'})
  circle(504,'#c5c0b5',1)
  // Combine engraved ticks into a few paths so they rotate as one layer.
  const ticks = ['','','']
  for (let i=0; i<1440; i++) {
    const grade = i%20 === 0 ? 2 : i%4 === 0 ? 1 : 0
    ticks[grade] += 'M'+at(719,i/4)+'L'+at([715,711,705][grade],i/4)
  }
  ticks.forEach((d,i) => add('path',{d,stroke:['#a9a49b','#746e62','#4e493e'][i],'stroke-width':[.52,.66,1.1][i]}))
  for (let a=0;a<360;a+=5) {
    add('text',{x:196,y:224,'text-anchor':'middle',class:'dial-degree',transform:rotate(a)}).textContent = String(a).padStart(3,'0')
  }
  const filters = sectors.map((s,i) => {
    const key = button('',() => filterBy(i),'dial-sector')
    key.setAttribute('aria-controls','dial-history')
    key.style.setProperty('--category',s[2])
    const label = node('span',''), count = node('b','')
    key.append(label,count)
    panel.querySelector('.dial-categories').append(key)
    return (zh,n,selected,target) => {
      label.textContent = s[zh ? 0 : 1]
      count.textContent = n
      key.title = [label.textContent,target].filter(Boolean).join('\n')
      key.setAttribute('aria-pressed',String(selected))
      key.disabled = !n
    }
  })
  const edge = pitch/2
  const plate = 'M'+at(525,-edge)+'L'+at(683,-edge)+'A683 683 0 0 1 '+at(683,edge)+
    'L'+at(525,edge)+'A525 525 0 0 0 '+at(525,-edge)+'Z'
  const slots = stations.map((station,i) => {
    const mount = add('g',{class:'dial-slot',transform:rotate(i*pitch)})
    add('path',{class:'dial-plate',d:plate},mount)
    const seam = add('g',{transform:rotate(-edge)},mount)
    add('path',{d:'M24 220H186',stroke:'#c7c3ba','stroke-width':5},seam)
    add('path',{d:'M24 219H186',stroke:'#fcfbf8','stroke-width':3},seam)
    for (const cx of [30,179]) add('use',{href:'#dial-bolt',x:cx,y:219},seam)
    const face = add('g',{class:'dial-slot-face'},mount)
    const printed = (xp,yp,cls) => add('text',{x:xp,y:yp,class:cls},face)
    const code = printed(33,158,'dial-serial')
    code.textContent = 'S' + String(i+1).padStart(2,'0') + '/' + stations.length
    const age = printed(166,158,'dial-serial dial-age')
    const title = printed(33,180,'dial-tool')
    const count = printed(166,180,'dial-total')
    add('path',{d:'M33 200H167',stroke:'#a69f8f','stroke-width':.65},face)
    const trend = add('path',{stroke:'#766d5e','stroke-width':3},face)
    const errors = add('path',{stroke:'#b03920','stroke-width':3},face)
    const rows = add('g',{},face)
    const hint = add('title',{},mount)
    let key = ''
    mount.addEventListener('click',() => {
      if (mount.dataset.used === 'yes') filterBy(Number(mount.dataset.category))
    })
    return (zh,active,entries,recent,target,received) => {
      if (received) age.dataset.received = received
      else {
        delete age.dataset.received
        age.textContent = ''
      }
      const latest = entries[0]
      const label = station[zh ? 0 : 1]
      const detail = entries.slice(0,5).reverse().map(c => [c.ordinal,target(c.call) || c.call.name, c.phase])
      const stamp = JSON.stringify([label,active,entries.length,detail,latest && recent])
      if (stamp === key) return
      key = stamp
      mount.dataset.used = latest ? 'yes' : 'no'
      mount.dataset.category = latest?.sector ?? -1
      mount.dataset.active = active ? 'yes' : 'no'
      mount.dataset.phase = latest?.phase || ''
      title.textContent = label
      count.textContent = '×' + entries.length
      hint.textContent = latest ? label + '\n' + detail.at(-1)[1] : label
      let ok = '', failed = ''
      recent.forEach(([slot,phase],j) => {
        if (slot !== i) return
        const d = 'M'+(165-j*5.5)+' 200v-'+(phase === 'running' ? 14 : 10)
        if (phase === 'error') failed += d
        else ok += d
      })
      trend.setAttribute('d',ok)
      errors.setAttribute('d',failed)
      rows.replaceChildren()
      detail.forEach(([number,text,phase],j) => {
        const line = add('text',{x:33,y:221+j*18,class:'dial-log','data-phase':phase},rows)
        const index = add('tspan',{class:'dial-serial'},line)
        index.textContent = String(number).padStart(2,'0')
        const value = add('tspan',{x:number >= 100 ? 63 : 55},line)
        // Preserve the end of paths, where the file name usually lives.
        const chars = Array.from(text)
        let width = 0, k = chars.length
        while (k && (width += chars[k-1].charCodeAt(0) > 255 ? 2 : 1) <= 15) k--
        value.textContent = k ? '…'+chars.slice(k+1).join('') : text
      })
    }
  })
  // Short strokes travel across the reader gap, then disperse at the pickup.
  const pickup = panel.querySelector('.dial-impact')
  // Only the narrow gap between the two curved scales carries this stream.
  // It indicates a live turn, independently of the number of tool calls.
  for (let i=0; i<18; i++) {
    const y = 25 + i * 23
    const x = 221 - (y-220)**2 / 1460
    const trail = add('path',{d:'M'+x+' '+y+'l'+(29+i%4*3)+' '+(i%7-3)*2,
      class:'dial-carrier','pathLength':1,stroke:i%3 ? '#a58237' : '#686053'},pickup)
    trail.style.animationDelay = -(i*89%121)/100 + 's'
    trail.style.animationDuration = (1.25 + (i*67%114)/100) + 's'
  }
  const sparks = Array.from({length:30},(_,i) => {
    const length = 8 + (i*7 % 19)
    return add('path',{d:'M0 0h'+length,stroke:i%4 ? 'url(#dial-fire)' : '#5b4933',
      'stroke-width':i%3 === 0 ? 1.45 : .9,opacity:0},pickup)
  })
  const flash = add('circle',{cx:256,cy:220,r:7,stroke:'#e4a025','stroke-width':2,opacity:0},pickup)
  const pulse = panel.querySelectorAll('.dial-pulse')
  const gauges = panel.querySelector('.dial-gauge-labels')
  const coil = panel.querySelector('.dial-coil')
  let charge
  const text = add('title',{},gauges)
  // Ages start only for calls observed live, never for historical snapshots.
  let lastScope, lastCount = 0
  const received = new Map()
  function ages(zh) {
    const now = performance.now()
    for (const age of panel.querySelectorAll('.dial-age[data-received]')) {
      const seconds = Math.floor((now - Number(age.dataset.received)) / 1000)
      age.textContent = seconds < 60 ? seconds + (zh ? '秒前' : 's ago')
        : Math.floor(seconds / 60) + (zh ? '分前' : 'm ago')
    }
  }
  function paint(calls,counts,selected,current,zh,target,scope,live) {
    const continuing = scope === lastScope && live && panel.dataset.motion === 'on'
    if (!continuing) charge?.cancel()
    if (lastScope !== scope || !live) received.clear()
    else if (calls.length > lastCount) {
      const now = performance.now()
      for (const c of calls.slice(0,calls.length-lastCount)) received.set(stationOf(c.call.name),now)
    }
    lastCount = calls.length
    lastScope = scope
    const bySlot = stations.map(() => [])
    let reads = 0, writes = 0
    calls.forEach((item,i) => {
      item.ordinal = calls.length - i
      bySlot[stationOf(item.call.name)].push(item)
      if (item.phase === 'done') {
        if (item.sector <= 1) reads++
        if (item.sector === 2) writes++
      }
    })
    const recent = calls.slice(0,24).map(c => [stationOf(c.call.name),c.phase])
    const slot = current ? stationOf(current.call.name) : -1
    slots.forEach((draw,i) => draw(zh,i === slot,bySlot[i],recent,target,received.get(i)))
    ages(zh)
    filters.forEach((draw,i) => {
      const last = calls.find(item => item.sector === i)
      draw(zh,counts[i],i === selected,last && target(last.call))
    })
    // A full vessel represents ten successful operations. Keep the actual
    // count visible even when the level rolls into the next cycle.
    for (const [id,n,height] of [['out',writes,38],['in',reads,56]]) {
      const level = n ? (n-1)%10+1 : 0
      panel.querySelector('#dial-'+id+'-level').style.transform = 'translateY('+((10-level)*height/10)+'px)'
      const meter = panel.querySelector('#dial-'+id+'-count')
      if (continuing && Math.floor(n/10) > Math.floor(Number(meter.textContent)/10)) {
        charge?.cancel()
        charge = coil.animate([
          {strokeWidth:2.5}, {strokeWidth:10,stroke:'#fff',filter:'drop-shadow(0 0 5px #ffad22)'}, {strokeWidth:2.5},
        ], {delay:550,duration:540})
      }
      meter.textContent = String(n)
    }
    text.textContent = zh ? '琥珀色为成功编辑，蓝色为读取与搜索成功次数。每 10 次蓄满。'
      : 'Amber counts successful edits. Blue counts successful reads and searches. Each vessel fills every 10 calls.'
    return slot
  }
  function resetAges() {
    charge?.cancel()
    received.clear()
    lastScope = undefined
  }
  return {rotor,paint,pulse,sparks,flash,ages,resetAges}
}

// Never replay old calls on session switches, tab restores or animation toggles.
// If tools overlap, retarget from the angle actually visible on screen.
function driveWheel({rotor,pulse,sparks,flash}) {
  let animations = [], previous
  function stop() {
    for (const a of animations) a.cancel()
    animations = []
    previous = null
  }
  function align(slot, count, scope, live, animate, sector, failed) {
    const old = previous
    if (old && old.scope === scope && old.animate === animate && old.count === count && old.slot === slot) {
      old.live = live
      return
    }
    const matrix = new DOMMatrix(getComputedStyle(rotor).transform)
    const start = Math.atan2(matrix.b,matrix.a) * 180/Math.PI
    stop()
    previous = {scope,count,slot,live,animate}
    const run = (el,keys,options) => animations.push(el.animate(keys,options))
    const rotation = a => 'rotate(' + a + 'deg)'
    const standby = slot < 0
    const {end,contact,duration} = dialTravel(start, Math.max(slot,0))
    rotor.style.transform = rotation(standby ? 0 : end)
    if (!animate) return
    if (standby) {
      run(rotor,[{transform:rotation(start)},{transform:rotation(start+360)}],{duration:180000,iterations:Infinity})
      return
    }
    if (!old || old.scope !== scope || !old.animate || !(live || old.live)) return
    const fresh = count > old.count
    if (!fresh && slot === old.slot) return
    run(rotor,[
      {transform:rotation(start),easing:'cubic-bezier(.39,.03,.16,1)'},
      {transform:rotation(contact),offset:.72},
      {transform:rotation(contact),offset:.8,easing:'ease-out'},
      {transform:rotation(end)},
    ], {duration})
    if (!fresh) return
    const delay = duration*.70
    run(rotor,[{translate:'0px'},{translate:'2px',offset:.25},{translate:'-1px',offset:.58},{translate:'0px'}],
      {delay,duration:155,easing:'ease-out'})
    run(flash,[{opacity:1,transform:'scale(.2)'},{opacity:0,transform:'scale(3)'}],
      {delay,duration:380,easing:'ease-out'})
    // Stagger a batch without queuing another turn of the wheel. Streaks
    // approach the curved rail, strike it, then scatter back into the gap.
    const cycles = Math.min(3, count-old.count)
    sparks.forEach((spark,i) => {
      const y = i < 18 ? 220+(i*17%29-14)*.6 : 40+(i*73%360)
      const x = 255 - (y-220)**2 / 1800
      const angle = (i*47%95-47)
      const spread = 12+i*23%30
      const at = 'translate('+x+'px,'+y+'px) '
      const direction = 'rotate('+angle+'deg) '
      run(spark,[
        {opacity:0,transform:at+'translateX(-56px)'},
        {opacity:1,transform:at+'translateX(-21px)',offset:.25},
        {opacity:.96,transform:at+direction+'scaleX(-.85)',offset:.39},
        {opacity:0,transform:at+direction+'translateX(-'+spread+'px) scaleX(-.25)'},
      ], {duration:400+(i%5)*65,delay:Math.max(0,delay-108)+(i*37%290),iterations:cycles})
    })
    if (failed || sector < 0 || sector > 2) return
    const read = sector < 2
    const offsets = read ? [1.16,0] : [0,1.16]
    run(pulse[read ? 1 : 0], offsets.map(strokeDashoffset => ({strokeDashoffset,opacity:1})),
      {duration:570,delay:read ? 0 : delay,easing:'ease-in-out',iterations:cycles})
  }
  return {align,stop}
}

export function initInstrument({ state, t, buildVisibleMessages, openBlockViewer,
  openFileReference, openChildren, revealStep, isRecoverableTurnFailure, structuredBlockValue, inlineSummaryText }) {
  const $ = id => document.getElementById(id)
  const panel = $('tool-dial'), toggle = $('tool-dial-toggle'), motion = $('dial-motion-toggle')
  let category = -1
  const wheel = buildWheel(panel, index => {
    category = category === index ? -1 : index
    expanded = false
    refresh()
  })
  const drive = driveWheel(wheel)
  const trace = panel.querySelector('.dial-trace'), history = panel.querySelector('.dial-history')
  const tr = (zh, en) => state.locale === 'zh' ? zh : en
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const moving = () => (localStorage.getItem('opencowork-dial-motion') ?? (reduced.matches ? 'off' : 'on')) === 'on'
  panel.hidden = localStorage.getItem('opencowork-tool-dial') !== 'open'
  let scope, lastKey, expanded = false, planKey, childKey
  const elapsed = $('dial-elapsed')
  let clock, timedTurn
  function pause() {
    drive.stop()
    wheel.resetAges()
    panel.dataset.motion = 'off'
    clearInterval(clock)
    timedTurn = null
    elapsed.hidden = true
    panel.dataset.live = 'no'
    lastKey = null
  }
  function timeTurn(turn) {
    if (timedTurn === turn) return
    clearInterval(clock)
    timedTurn = turn
    elapsed.hidden = !turn
    if (!turn) return
    const tick = () => {
      const seconds = Math.floor((performance.now() - turn.startedAt) / 1000)
      const parts = [Math.floor(seconds / 60), seconds % 60]
      elapsed.textContent = parts.map(n => String(n).padStart(2, '0')).join(':')
      wheel.ages(state.locale === 'zh')
    }
    tick()
    clock = setInterval(tick, 1000)
  }
  const toolTarget = call => {
    const data = structuredBlockValue(call.input)
    if (data?.pattern && typeof data.pattern === 'string') {
      return inlineSummaryText(data.pattern + (data.path && data.path !== '.' ? ' · ' + data.path : ''), 180)
    }
    const field = ['path', 'file', 'query', 'command', 'url', 'name', 'action', 'goal']
      .map(k => data?.[k]).find(value => typeof value === 'string' && value.trim())
    return field ? inlineSummaryText(field, 180) : ''
  }
  let telemetryKey
  function telemetry() {
    if (panel.hidden || document.hidden || state.currentView !== 'chat') return
    const box = $('dial-telemetry')
    const taskId = state.pendingTurn?.currentTask || state.currentSession?.messages?.findLast(m => m.role === 'user')?.task_id
    const v = modelReadout(state.currentSession?.request_metrics, state.liveTurn?.metrics, taskId)
    const key = JSON.stringify([state.locale,v])
    if (telemetryKey === key) return
    telemetryKey = key
    box.hidden = !v
    if (!v) return
    const number = n => Number(n).toLocaleString('en-US')
    const ms = n => n == null ? '—' : n < 1000 ? n + ' ms' : (n/1000).toFixed(2) + ' s'
    $('dial-usage').textContent = tr('本轮 ','Turn ') + (v.total ? number(v.total) : '—') + ' tokens'
    $('dial-balance').textContent = tr('上下文剩余约 ','Context left ~') + (v.remaining == null ? '—' : number(v.remaining))
    const bar = box.querySelector('.dial-capacity')
    bar.hidden = v.remaining == null
    bar.querySelector('i').style.width = (v.window ? Math.min(100,v.used/v.window*100) : 0) + '%'
    bar.dataset.low = v.remaining != null && v.remaining < v.window * .15 ? 'yes' : 'no'
    $('dial-first').textContent = tr('首字 ','First text ') + ms(v.first)
    $('dial-rate').textContent = tr('均速 ','Avg ') + (v.rate == null ? '—' : v.rate.toFixed(1)) + ' tok/s'
    box.title = tr('本轮累计模型用量，含缓存。上下文按最近一次请求和配置窗口估算。首字和均速取最近可用的数据，均速含等待时间。首事件 ','Usage includes cache. Remaining capacity uses the latest request and configured window. Average includes latency. First event ') + ms(v.event)
    if (v.window) box.title += tr('，窗口 ', ', window ') + number(v.window)
  }
  function locateStep(step) {
    const messages = buildVisibleMessages()
    const matches = message => message.blocks?.some(b => b.type === 'tool_result' && !b.is_error &&
      (b.tool_name || b.toolName) === 'UpdatePlan' && structuredBlockValue(b.output)?.steps?.some(s =>
        s.title === step.title && (s.status === step.status || step.status === 'interrupted' && s.status === 'in_progress')))
    const found = messages.findLast(matches) || state.currentSession?.context_collapse_archive?.findLast(matches)
    if (found) revealStep(found)
    else openBlockViewer({title:step.title,content:[step.check,step.evidence,tr('未找到对应的计划更新记录。','No matching plan update found.')].filter(Boolean).join('\n')})
  }
  function paintPlan() {
    const section = $('dial-plan')
    const steps = state.taskPlan?.id === state.currentSessionId ? state.taskPlan.plan?.steps || [] : []
    const key = JSON.stringify([state.locale, state.currentSessionId, steps])
    if (planKey === key) return
    planKey = key
    const wasOpen = section.querySelector('details')?.open && section.dataset.session === state.currentSessionId
    section.dataset.session = state.currentSessionId || ''
    section.hidden = !steps.length
    section.replaceChildren()
    if (!steps.length) return
    const title = node('div', 'dial-line')
    title.append(node('h4', '', tr('任务步骤', 'Steps')), node('b', '', steps.filter(s => s.status === 'completed').length + ' / ' + steps.length))
    const list = node('details', 'dial-list')
    list.open = Boolean(wasOpen)
    const current = steps.find(s => s.status === 'in_progress') || steps.find(s => s.status !== 'completed')
    list.append(node('summary', '', current?.title || tr('全部步骤已完成', 'All steps complete')))
    for (const s of steps) {
      const row = button(({ completed: '✓ ', interrupted: 'Ⅱ ', in_progress: '◉ ' }[s.status] || '○ ') + s.title,
        () => locateStep(s), 'dial-step step-' + s.status)
      row.title = tr('跳到对应的计划更新记录', 'Jump to the plan update')
      if (s.check || s.evidence) row.append(node('small', '', s.evidence || s.check))
      list.append(row)
    }
    section.append(title, list)
  }
  window.addEventListener('opencowork:plan', e => {
    state.taskPlan = e.detail
    if (!panel.hidden) paintPlan()
  })
  function paintChildren(tasks) {
    const root = $('dial-children')
    const key = JSON.stringify([state.currentSessionId, state.locale, tasks])
    if (key === childKey) return
    childKey = key
    root.hidden = !tasks.length
    root.replaceChildren()
    if (!tasks.length) return
    const title = node('div','dial-line')
    title.append(node('h4', '', tr('子智能体','Subagents')), button(tr('管理','Manage'), openChildren))
    root.append(title)
    for (const task of taskTree(tasks)) {
      const label = {queued:'排队',ready:'待运行',running:'运行中',waiting:'等待子任务',completed:'完成',cancelled:'已取消',interrupted:'中断',failed:'失败'}[task.status]
      const row = button('', openChildren, 'dial-event')
      row.style.paddingLeft = (3 + Math.min(6,task.level) * 12) + 'px'
      const name = node('span','',(task.level ? '↳ ' : '') + task.name)
      if (task.step) name.append(node('small','',task.step))
      const progress = task.total ? task.done + '/' + task.total + ' · ' : ''
      const status = node('small', 'step-' + task.status, progress + tr(label || task.status, task.status))
      if (!task.step && task.tokens > 0) name.append(node('small','',task.tokens.toLocaleString('en-US') + ' tokens'))
      row.title = [task.name,task.step,task.tokens != null ? task.tokens + ' tokens' : ''].filter(Boolean).join(' · ')
      row.append(name,status)
      root.append(row)
    }
  }
  function render(messages) {
    toggle.title = panel.hidden ? tr('展开工具仪表', 'Show tool instrument') : tr('收起工具仪表', 'Hide tool instrument')
    toggle.setAttribute('aria-label', t('dial.title'))
    toggle.setAttribute('aria-expanded', String(!panel.hidden))
    toggle.classList.toggle('is-busy', state.sending)
    if (panel.hidden || document.hidden || state.currentView !== 'chat') return pause()
    elapsed.title = tr('本轮运行时间', 'Elapsed time')
    timeTurn(state.liveTurn)
    telemetry()
    const animate = moving()
    panel.dataset.motion = animate ? 'on' : 'off'
    motion.title = t(animate ? 'dial.motion.pause' : 'dial.motion.play')
    motion.setAttribute('aria-label', motion.title)
    motion.setAttribute('aria-pressed', String(animate))
    motion.textContent = animate ? 'Ⅱ' : '▶'
    paintPlan()
    const calls = turnCalls(messages, state.currentSession?.context_collapse_archive)
    const tasks = new Map()
    const counts = sectors.map(() => 0)
    const files = new Map()
    const totals = {done:0, running:0, error:0, unknown:0}
    for (const item of calls) {
      const {call, result} = item
      const data = result && ['bash','Process','Subagents'].includes(call.name) ? structuredBlockValue(result.output) : null
      if (call.name === 'Subagents' && data) {
        for (const task of Array.isArray(data) ? data : [data]) {
          if (task?.id && task.name && !tasks.has(task.id)) tasks.set(task.id, task)
        }
      }
      const interrupted = result?.is_error && /unknown outcome|outcome is unknown|Host interrupted|Client disconnected|Turn stopped/i.test(result.output)
      item.phase = !result ? (state.pendingTurn ? 'running' : 'unknown') : interrupted ? 'unknown'
        : (result.is_error ?? result.isError) || data?.timedOut || (typeof data?.exitCode === 'number' && data.exitCode !== 0) ? 'error' : 'done'
      counts[item.sector]++
      totals[item.phase]++
      if (item.phase === 'done' && ['edit_file','write_file'].includes(call.name)) {
        const path = structuredBlockValue(call.input)?.path
        if (typeof path === 'string') {
          const entry = files.get(path) || {added:0,removed:0,known:true}
          const delta = structuredBlockValue(result?.output)?.lineChanges
          if (Number.isInteger(delta?.added) && Number.isInteger(delta?.removed)) {
            entry.added += delta.added
            entry.removed += delta.removed
          } else entry.known = false
          files.set(path,entry)
        }
      }
    }
    const agentRows = [...tasks.values()].map(({id,name,status,parent,depth}) => ({id,name,status,parent,depth}))
    const group = tasks.values().next().value?.group
    const live = state.childStatus
    if (group && live?.turnId === group) {
      for (const task of live.tasks) {
        const entry = agentRows.find(t => t.id === task.id)
        if (entry) Object.assign(entry,task)
        else agentRows.push(task)
      }
    }
    // A child can outlive its parent. Continue checking only the displayed group.
    state.childWatch = group && (live?.turnId !== group || agentRows.some(t =>
      ['running','queued','waiting','ready'].includes(t.status))) ? group : null
    paintChildren(agentRows)
    const current = calls.find(c => c.phase === 'running') || calls[0]
    const stopped = !state.pendingTurn && messages.length && isRecoverableTurnFailure(messages.at(-1))
    const phase = stopped ? 'interrupted' : state.pendingTurn && !totals.running ? 'waiting' : current?.phase || 'idle'
    const task = messages.findLast(m => m.role === 'user')
    const nextScope = state.currentSessionId + '/' + (task?.task_id || '')
    const reset = scope !== nextScope
    if (reset) { scope = nextScope; category = -1; expanded = false; panel.scrollTop = 0 }
    const key = JSON.stringify([scope, state.locale, phase, expanded, Boolean(state.pendingTurn), state.pendingTurn?.phase, calls.length,
      current?.call.id, current?.call.name, totals, calls.slice(0,24).map(c => [c.call.id,c.phase])])
    if (!reset && key === lastKey) return
    lastKey = key
    panel.dataset.phase = phase
    panel.dataset.live = state.pendingTurn ? 'yes' : 'no'
    const sector = current?.sector ?? -1
    const ink = ['error','interrupted'].includes(phase) ? '#ff9079' : sectors[sector]?.[2] || '#64edd0'
    panel.style.setProperty('--ink', ink)
    if (!counts[category]) category = -1
    const slot = wheel.paint(calls, counts, category, current, state.locale === 'zh', toolTarget, scope, Boolean(state.pendingTurn))
    drive.align(slot, calls.length, scope, Boolean(state.pendingTurn), animate, sector, current?.phase === 'error')
    const labels = {idle:tr('等待任务','Ready'), waiting:tr('等待模型','Waiting'), running:tr('待返回','Pending'),
      done:tr('已完成','Done'), error:tr('执行失败','Failed'), unknown:tr('结果未知','Unknown'), interrupted:tr('已中断','Interrupted')}
    $('dial-count').textContent = String(calls.length).padStart(2, '0')
    $('dial-count').style.fontSize = calls.length > 999 ? '6cqw' : calls.length > 99 ? '8cqw' : ''
    $('dial-done-count').textContent = totals.done
    $('dial-pending-count').textContent = totals.running
    $('dial-error-count').textContent = totals.error
    const names = {read_file:'读取文件', glob_search:'查找文件', grep_search:'搜索内容', write_file:'写入文件',
      edit_file:'编辑文件', UpdatePlan:'更新任务计划', Subagents:'子智能体', bash:'运行命令', Computer:'操作电脑', Browser:'操作浏览器'}
    const tool = current?.call.name
    $('dial-tool-name').title = tool || ''
    $('dial-tool-name').textContent = (state.locale === 'zh' && names[tool]) || tool || (stopped ? tr('本轮任务','Task') : state.pendingTurn ? tr('处理中','Working') : tr('待命','Standby'))
    const phaseNames = {reasoning:tr('思考中','Reasoning'), streaming:tr('正在回复','Responding'), preparing:tr('准备工具','Preparing')}
    $('dial-status').textContent = phase === 'waiting' ? phaseNames[state.pendingTurn?.phase] || labels.waiting : labels[phase]
    const targetLine = $('dial-target')
    targetLine.textContent = current ? toolTarget(current.call) : ''
    targetLine.title = targetLine.textContent
    targetLine.hidden = !targetLine.textContent
    trace.replaceChildren(...Array.from({length:24}, (_,i) => {
      const item = calls[Math.min(calls.length,24) - 1 - i]
      const bar = node('i','')
      if (item) {
        bar.style.color = item.phase === 'error' ? '#ff9179' : sectors[item.sector][2]
        bar.dataset.phase = item.phase
      }
      return bar
    }))
    const inspect = ({call,result,phase}) => {
      const target = toolTarget(call)
      openBlockViewer({ title: call.name + ' · ' + labels[phase],
        content: [target, result?.output || labels[phase]].filter(Boolean).join('\n\n') })
    }
    const issues = $('dial-issues')
    const failed = calls.filter(c => ['error','unknown'].includes(c.phase))
    issues.hidden = !stopped && !failed.length
    issues.replaceChildren()
    if (stopped) issues.append(node('p', '', tr('本轮中断，继续前请核对已执行的操作。','Interrupted. Check completed actions before resuming.')))
    if (failed.length) {
      const first = failed[0]
      const alert = button('', () => inspect(first), 'dial-alert')
      alert.append(node('b', '', labels[first.phase] + ' · ' + (toolTarget(first.call) || first.call.name)),
        node('span', '', inlineSummaryText(String(first.result?.output || labels[first.phase]), 105)))
      alert.title = tr('查看完整结果', 'View result')
      issues.append(alert)
      if (failed.length > 1) issues.append(button(tr('查看全部异常','All issues') + ' (' + failed.length + ')',
        () => openBlockViewer({ title: tr('本轮异常', 'Issues'), content: failed.map(c =>
          c.call.name + '  ' + toolTarget(c.call) + '\n' + (c.result?.output || labels[c.phase])).join('\n\n') })))
    }
    const changed = $('dial-files')
    const filesOpen = reset || (changed.querySelector('details')?.open ?? true)
    changed.hidden = !files.size
    changed.replaceChildren()
    if (files.size) {
      const list = node('details', 'dial-list')
      list.append(node('summary', '', tr('文件工具已写入', 'Files written') + ' · ' + files.size))
      list.open = filesOpen
      for (const [path,delta] of files) {
        const action = button('', () => openFileReference(path).catch(error =>
          openBlockViewer({title:path,content:error.message})), 'dial-event')
        action.title = path + tr(' · 本轮逐次写入累计行数',' · Lines across writes in this turn')
        const stats = node('small','dial-diff')
        if (delta.known) stats.append(node('b','', '+' + delta.added),node('b','', '−' + delta.removed))
        else stats.textContent = tr('未统计','Unavailable')
        action.append(node('span','',path),stats)
        list.append(action)
      }
      changed.append(list)
    }
    history.hidden = calls.length === 0
    const filtered = category >= 0
    const visible = filtered ? calls.filter(c => c.sector === category) : calls
    const filter = $('dial-filter')
    filter.hidden = !filtered
    if (filtered && history.nextElementSibling !== $('dial-plan')) panel.insertBefore(history, $('dial-plan'))
    if (!filtered && history.nextElementSibling) panel.append(history)
    if (filtered) {
      const label = sectors[category][state.locale === 'zh' ? 0 : 1]
      filter.textContent = label + ' (' + visible.length + ') ×'
      filter.title = tr('清除筛选', 'Clear filter')
      filter.setAttribute('aria-label', filter.title + ' · ' + label)
      filter.style.setProperty('--category', sectors[category][2])
    }
    $('dial-all').hidden = visible.length <= 5
    $('dial-all').textContent = expanded ? tr('收起','Less') : tr('全部','All') + ' ' + visible.length
    history.querySelector('ul').replaceChildren(...visible.slice(0,expanded ? visible.length : 5).map(item => {
      const row = node('li','')
      const action = button('', () => inspect(item), 'dial-event')
      const target = toolTarget(item.call)
      action.style.setProperty('--dot', item.phase === 'error' ? '#ff9179' : sectors[item.sector][2])
      action.title = [item.call.name,target].join(' · ')
      action.append(node('span','', target || item.call.name), node('small','phase-' + item.phase, labels[item.phase]))
      row.append(action)
      return row
    }))
  }
  const refresh = () => { lastKey = ''; render(buildVisibleMessages()) }
  $('dial-filter').onclick = () => {
    panel.querySelector('.dial-sector[aria-pressed=true]')?.focus({preventScroll:true})
    category = -1
    expanded = false
    refresh()
  }
  $('dial-all').onclick = () => { expanded = !expanded; refresh() }
  toggle.onclick = () => {
    panel.hidden = !panel.hidden
    localStorage.setItem('opencowork-tool-dial', panel.hidden ? 'closed' : 'open')
    refresh()
  }
  motion.onclick = () => {
    localStorage.setItem('opencowork-dial-motion', moving() ? 'off' : 'on')
    refresh()
  }
  reduced.addEventListener('change', refresh)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) pause()
    else refresh()
  })
  window.addEventListener('opencowork:child-status', refresh)
  return {render, pause, telemetry}
}
