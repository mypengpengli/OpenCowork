export function initMemoryLibrary({ root, request, state, documents, refreshMemory, openDocument, openSession, openExcerpt, openOriginal, askMaterial }) {
  const tr = (zh, en) => state.locale === 'zh' ? zh : en
  function el(tag, text = '', className = '') {
    const item = document.createElement(tag)
    item.textContent = text
    if (className) item.className = className
    return item
  }
  function button(label, action) {
    const node = el('button', label, 'ghost-button')
    node.type = 'button'
    node.onclick = async () => {
      node.disabled = true
      try { await action() } catch (error) { feedback.textContent = error.message }
      finally { node.disabled = false }
    }
    return node
  }
  function row(...children) {
    const node = el('div', '', 'page-actions')
    node.append(...children)
    return node
  }
  function post(path, body) {
    return request(path, { method: 'POST', body: JSON.stringify(body) })
  }
  const navigation = el('div', '', 'memory-tabs')
  navigation.setAttribute('role', 'tablist')
  navigation.setAttribute('aria-label', tr('记忆库', 'Memory library'))
  root.append(navigation)
  const notes = document.querySelector('#memory-notes-panel')
  const notesButton = el('button', tr('笔记', 'Notes'))
  notesButton.type = 'button'
  notesButton.setAttribute('role', 'tab')
  notesButton.setAttribute('aria-controls', notes.id)
  navigation.append(notesButton)
  let selected = 'notes'
  function section(key, title) {
    const detail = el('section', '', 'settings-card')
    detail.id = 'memory-tab-' + key
    detail.setAttribute('role', 'tabpanel')
    detail.hidden = true
    const summary = el('button', title)
    summary.type = 'button'
    summary.setAttribute('role', 'tab')
    summary.setAttribute('aria-controls', detail.id)
    navigation.append(summary)
    const body = el('div', '', 'settings-list')
    detail.append(body)
    root.append(detail)
    return { key, detail, summary, body }
  }

  const inbox = section('inbox', tr('待审核', 'Review'))
  const dreams = section('dreams', tr('整理记录', 'Memory organization'))
  const materials = section('materials', tr('资料', 'Materials'))
  const wiki = section('wiki', 'Wiki')
  const feedback = el('p', '', 'drawer-note')
  feedback.setAttribute('role', 'status')
  navigation.after(feedback)

  async function refreshInbox() {
    const [candidates, queue, organization] = await Promise.all([
      request('/api/memory/inbox'),
      request('/api/background-memory'),
      request('/api/memory/dream'),
    ])
    const body = inbox.body
    body.replaceChildren(row(button(tr('刷新', 'Refresh'), refreshInbox)))
    body.append(el('p', `${tr('后台状态', 'Background status')} · ${queue.enabled ? queue.state : tr('已关闭', 'Off')} · ${tr('待处理', 'Pending')} ${queue.pending || 0}`))
    for (const job of queue.failed || []) {
      body.append(row(el('span', job.error), button(tr('重试', 'Retry'), async () => {
        await post('/api/background-memory/retry', { id: job.id })
        await refreshInbox()
      })))
    }
    setPendingCount(candidates.length + organization.pending.length)
    if (!candidates.length && !organization.pending.length) body.append(el('p', tr('没有待审核记忆。', 'No memories awaiting review.')))
    for (const candidate of candidates) {
      const card = el('article', '', 'settings-list-card')
      const editor = el('textarea', '', 'memory-library-input')
      editor.rows = 2
      editor.value = candidate.fact
      editor.setAttribute('aria-label', tr('拟保存内容', 'Proposed memory'))
      const evidence = el('blockquote', candidate.evidence)
      const review = async action => {
        await post('/api/memory/inbox', {
          id: candidate.id, action, content: editor.value,
          originalRevision: candidate.conflict?.revision || null,
        })
        await refreshMemory()
        await refreshInbox()
      }
      card.append(el('h4', candidate.title), el('small', candidate.workspace), evidence)
      if (candidate.conflict) {
        card.append(el('p', `${tr('旧记忆', 'Current memory')} · ${candidate.conflict.text}`))
      }
      card.append(editor, row(
        button(tr('打开来源会话', 'Open source conversation'), () => openSession(candidate.session)),
        button(candidate.conflict ? tr('采用并替换旧记忆', 'Approve replacement') : tr('采用', 'Approve'), () => review('adopt')),
        button(tr('忽略', 'Dismiss'), () => review('dismiss')),
      ))
      body.append(card)
    }
    for (const { change, before, after } of organization.pending) {
      const card = el('article', '', 'settings-list-card')
      const comparison = el('details')
      comparison.append(el('summary', tr('对照旧版和拟写入内容', 'Compare current and proposed versions')))
      comparison.append(el('pre', before ?? tr('新文件', 'New file')), el('pre', after ?? tr('拟删除', 'Proposed deletion')))
      const review = async action => {
        await post('/api/memory/changes', { id: change.id, action })
        await refreshMemory()
        await refreshInbox()
      }
      card.append(el('h4', change.path), comparison, row(
        button(tr('采用', 'Approve'), () => review('approve')),
        button(tr('忽略', 'Dismiss'), () => review('dismiss')),
      ))
      body.append(card)
    }
  }

  let dreamPoll = null
  async function refreshDreams() {
    const data = await request('/api/memory/dream')
    const latest = data.runs[0]
    const count = latest?.changed || 0
    dreams.summary.textContent = count ? `${tr('整理记录', 'Memory organization')} · ${count}` : tr('整理记录', 'Memory organization')
    if (selected !== "dreams") return
    const body = dreams.body
    const run = button(data.running ? tr('正在整理…', 'Organizing…') : tr('立即整理', 'Organize now'), async () => {
      await post('/api/memory/dream', {})
      await refreshDreams()
    })
    run.disabled = data.running
    body.replaceChildren(row(run, button(tr('刷新', 'Refresh'), refreshDreams)))
    const undone = new Set(data.changes.filter(change => change.action === 'undo').map(change => change.related))
    const applied = data.changes.filter(change => change.status === 'applied' && ['edit', 'approve'].includes(change.action) && change.origin !== 'system' && !undone.has(change.id))
    const undo = async (id, action) => {
      const result = await post('/api/memory/changes', { id, action })
      const skipped = result.skipped?.length ? ` · ${tr('保留较新的编辑', 'Kept newer edits')} ${result.skipped.join(', ')}` : ''
      feedback.textContent = `${tr('已撤销', 'Reverted')} ${result.undone?.length || 0}${skipped}`
      await refreshMemory()
      await refreshDreams()
    }
    const status = value => ({running: tr('进行中', 'Running'), completed: tr('已完成', 'Completed'), failed: tr('失败', 'Failed'), interrupted: tr('已中断', 'Interrupted')})[value] || value
    const stepLabels = { verify: tr('核对', 'Verify'), merge: tr('合并', 'Merge'), wiki: 'Wiki', links: tr('修复链接', 'Repair links'), index: tr('整理首页', 'Update index'), patterns: tr('归纳经验', 'Find patterns'), goals: tr('复盘目标', 'Review goals') }
    for (const record of data.runs) {
      const detail = el('details', '', 'settings-list-card')
      const date = new Date(record.startedAt * 1000).toLocaleString()
      detail.append(el('summary', `${date} · ${status(record.status)} · ${tr('改动', 'Changes')} ${record.changed || 0} · ${record.tokens || 0} tokens`))
      if (record.error) detail.append(el('p', record.error))
      if (record.changed && record.status !== 'running') detail.append(button(tr('回滚本次整理', 'Roll back run'), () => undo(record.id, 'rollback')))
      for (const step of record.steps) {
        for (const warning of step.warnings || []) detail.append(el('p', warning, 'settings-card-copy'))
        detail.append(el('p', `${stepLabels[step.step] || step.step} · ${step.changes.length} · ${step.elapsedMs} ms`))
        for (const change of step.changes) {
          const actions = [el('span', change.path)]
          if (applied.some(entry => entry.id === change.id)) actions.push(button(tr('撤销', 'Undo'), () => undo(change.id, 'undo')))
          detail.append(row(...actions))
          const diff = step.diffs?.find(entry => entry.id === change.id)
          if (diff && !diff.omitted && (diff.removed.length || diff.added.length)) {
            const comparison = el('details')
            comparison.append(el('summary', tr('查看改动', 'Show changes')), el('pre', [...diff.removed.map(line => `- ${line}`), ...diff.added.map(line => `+ ${line}`)].join('\n')))
            detail.append(comparison)
          }
        }
      }
      body.append(detail)
    }
    const listed = new Set(data.runs.flatMap(record => record.steps.flatMap(step => step.changes.map(change => change.id))))
    const online = applied.filter(change => !listed.has(change.id))
    if (online.length) {
      const detail = el('details', '', 'settings-list-card')
      detail.append(el('summary', tr('会话和后台改动', 'Conversation and extraction changes')))
      for (const change of online) detail.append(row(el('span', change.path), button(tr('撤销', 'Undo'), () => undo(change.id, 'undo'))))
      body.append(detail)
    }
    clearTimeout(dreamPoll)
    if (data.running && selected === "dreams") dreamPoll = setTimeout(() => refreshDreams().catch(error => { feedback.textContent = error.message }), 2000)
  }

  const materialList = el('div', '', 'settings-list')
  const hits = el('div', '', 'settings-list')
  const file = el('input')
  file.type = 'file'
  file.accept = '.pdf,.docx,.txt,.log,.md,.jsonl'
  file.setAttribute('aria-label', tr('选择资料文件', 'Choose a material file'))
  const query = el('input', '', 'memory-library-input')
  query.placeholder = tr('搜索资料正文，例如 尾款 或 error 5', 'Search excerpts, e.g. payment or error 5')
  query.setAttribute('aria-label', query.placeholder)
  const filter = el('select', '', 'memory-library-input')
  filter.setAttribute('aria-label', tr('资料版本', 'Material version'))
  const typeFilter = el('select', '', 'memory-library-input')
  typeFilter.setAttribute('aria-label', tr('资料类型', 'Material type'))
  typeFilter.add(new Option(tr('全部资料', 'All materials'), ''))
  typeFilter.add(new Option(tr('全部日志', 'All logs'), 'log'))
  typeFilter.add(new Option('PDF', 'pdf'))
  typeFilter.add(new Option('Word', 'docx'))
  const from = el('input')
  from.type = 'date'
  from.setAttribute('aria-label', tr('起始日期', 'From date'))
  const through = el('input')
  through.type = 'date'
  through.setAttribute('aria-label', tr('结束日期', 'Through date'))
  const retained = el('small', tr('每次命令最多保留 16 MiB，有截断会标出。', 'Up to 16 MiB per command, with truncation marked.'))
  const upload = button(tr('导入原件', 'Import original'), async () => {
    if (!file.files[0]) { file.focus(); return }
    const input = file.files[0]
    feedback.textContent = tr('正在保存原件并提取正文…', 'Saving original and extracting text…')
    const record = await request(`/api/materials?name=${encodeURIComponent(input.name)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: input,
    })
    file.value = ''
    feedback.textContent = record.detail || `${tr('可搜索片段', 'Searchable excerpts')} · ${record.snippets}`
    await refreshMaterials()
  })
  const search = async () => {
    const params = new URLSearchParams({ q: query.value })
    if (filter.value) params.set('versionId', filter.value)
    if (typeFilter.value) params.set('kind', typeFilter.value)
    if (from.value) params.set('fromMs', String(new Date(`${from.value}T00:00:00`).getTime()))
    if (through.value) {
      const next = new Date(`${through.value}T00:00:00`)
      next.setDate(next.getDate() + 1)
      params.set('untilMs', String(next.getTime()))
    }
    const result = await request(`/api/materials/search?${params}`)
    hits.replaceChildren()
    if (!result.length) hits.append(el('p', tr('没有匹配片段。', 'No matching excerpts.')))
    for (const hit of result) {
      const card = el('article', '', 'settings-list-card')
      card.append(el('h4', hit.name), el('small', hit.location), el('p', hit.text),
        button(tr('查看出处', 'View citation'), () => openExcerpt(hit)))
      hits.append(card)
    }
  }
  const searchForm = el('form', '', 'memory-material-search')
  const submit = el('button', tr('搜索', 'Search'), 'primary-button')
  submit.type = 'submit'
  const dates = row()
  for (const input of [from, through]) {
    const label = el('label', input.getAttribute('aria-label'))
    label.append(input)
    dates.append(label)
  }
  const searchFilters = el('details', '', 'memory-material-filters')
  searchFilters.append(el('summary', tr('筛选资料', 'Filter materials')), row(filter, typeFilter), dates)
  searchForm.append(row(query, submit), searchFilters)
  searchForm.onsubmit = async event => {
    event.preventDefault()
    submit.disabled = true
    try { await search() } catch (error) { feedback.textContent = error.message }
    finally { submit.disabled = false }
  }
  materials.body.append(
    row(file, upload, button(tr('重建索引', 'Rebuild index'), async () => {
      feedback.textContent = tr('正在从原件重建索引…', 'Rebuilding from originals…')
      await post('/api/materials/rebuild', {})
      await refreshMaterials()
      feedback.textContent = tr('索引重建完成。', 'Index rebuilt.')
    })),
    retained, searchForm, hits, materialList,
  )

  async function refreshMaterials() {
    const items = await request('/api/materials')
    const selected = filter.value
    filter.replaceChildren(new Option(tr('当前版本', 'Current versions'), ''))
    materialList.replaceChildren()
    const status = { ready: tr('已索引', 'Indexed'), needs_ocr: tr('需要 OCR', 'Needs OCR'),
      pending: tr('待索引', 'Pending'), failed: tr('提取失败', 'Failed'), empty: tr('没有正文', 'Empty') }
    for (const item of items) {
      if (item.status === 'ready') filter.add(new Option(`${item.name} · ${item.hash.slice(0, 7)}`, item.id))
      const card = el('article', '', 'settings-list-card')
      card.append(el('h4', item.name), el('small', `${status[item.status] || item.status} · ${new Date(item.importedAt).toLocaleString()} · ${item.hash.slice(0, 7)}`))
      if (item.detail) card.append(el('p', item.detail))
      card.append(row(
        button(tr('打开原件', 'Open original'), () => openOriginal(item.id, item.name)),
        button(tr('问这份资料', 'Ask about this file'), () => askMaterial(item)),
        button(tr('删除版本', 'Delete version'), async () => {
          const affected = await request(`/api/materials/${item.id}/dependents`)
          const impact = affected.length ? `\n${tr('这些笔记会失去原文链接', 'Notes that will lose their source')}\n${affected.join('\n')}` : ''
          if (!window.confirm(`${tr('删除资料版本', 'Delete version')} ${item.name}?${impact}`)) return
          await request(`/api/materials/${item.id}`, { method: 'DELETE' })
          hits.replaceChildren()
          await refreshMaterials()
        }),
      ))
      materialList.append(card)
    }
    if ([...filter.options].some(option => option.value === selected)) filter.value = selected
    if (!items.length) materialList.append(el('p', tr('尚未导入资料。', 'No materials imported.')))
  }

  function refreshWiki() {
    wiki.body.replaceChildren()
    const title = el('input', '', 'memory-library-input')
    title.placeholder = tr('主题名称，例如 Windows 发布', 'Topic title, e.g. Windows releases')
    const summary = el('input', '', 'memory-library-input')
    summary.placeholder = tr('一句主题说明', 'Short description')
    const sources = el('select', '', 'memory-library-input')
    sources.multiple = true
    sources.setAttribute('aria-label', tr('关联项目笔记', 'Link project notes'))
    const entries = documents().filter(doc => doc.scope === 'project' && doc.kind === 'note' && doc.exists)
    for (const entry of entries.filter(doc => !doc.relativePath.startsWith('wiki/'))) {
      sources.add(new Option(entry.title, entry.relativePath))
    }
    wiki.body.append(row(title, summary, button(tr('创建主题', 'Create topic'), async () => {
      const result = await post('/api/memory/wiki', {
        title: title.value, summary: summary.value,
        sources: [...sources.selectedOptions].map(option => option.value),
      })
      await refreshMemory()
      await openDocument(result.relativePath, true)
      refreshWiki()
    })))
    if (sources.options.length) wiki.body.append(sources)
    const pages = entries.filter(doc => doc.relativePath.startsWith('wiki/'))
    if (pages.length) wiki.body.append(row(...pages.map(page => button(page.title, () => openDocument(page.relativePath, true)))))
  }

  const view = [
    [inbox, refreshInbox, '待审核', 'Review'],
    [wiki, refreshWiki, 'Wiki', 'Wiki'],
    [materials, refreshMaterials, '资料', 'Materials'],
    [dreams, refreshDreams, '整理记录', 'Organization'],
  ]
  function setPendingCount(count) {
    const badge = document.querySelector('#memory-nav-count')
    badge.hidden = !count
    badge.textContent = String(count)
    inbox.summary.textContent = tr('待审核', 'Review') + (count ? ' · ' + count : '')
  }
  async function refreshBadge() {
    const [candidates, organization] = await Promise.all([request('/api/memory/inbox'), request('/api/memory/dream?summary=true')])
    setPendingCount(candidates.length + (organization.pendingCount ?? organization.pending?.length ?? 0))
  }
  function select(key) {
    if (key !== selected) feedback.textContent = ''
    selected = key
    notes.hidden = key !== 'notes'
    notesButton.setAttribute('aria-selected', String(!notes.hidden))
    notesButton.tabIndex = notes.hidden ? -1 : 0
    clearTimeout(dreamPoll)
    for (const [panel, refresh] of view) {
      panel.detail.hidden = panel.key !== key
      panel.summary.setAttribute('aria-selected', String(!panel.detail.hidden))
      panel.summary.tabIndex = panel.detail.hidden ? -1 : 0
      if (!panel.detail.hidden) Promise.resolve(refresh()).catch(error => { feedback.textContent = error.message })
    }
  }
  notes.setAttribute('role', 'tabpanel')
  notesButton.id = 'memory-notes-tab'
  notes.setAttribute('aria-labelledby', notesButton.id)
  for (const [panel] of view) {
    panel.summary.id = panel.detail.id + '-button'
    panel.detail.setAttribute('aria-labelledby', panel.summary.id)
    navigation.append(panel.summary)
  }
  notesButton.addEventListener('click', () => select('notes'))
  for (const [panel] of view) panel.summary.addEventListener('click', () => select(panel.key))
  navigation.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    const buttons = Array.from(navigation.querySelectorAll('button'))
    if (!buttons.includes(event.target)) return
    event.preventDefault()
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (buttons.indexOf(event.target) + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length
    buttons[next].click()
    buttons[next].focus()
  })
  select('notes')
  const badgeTimer = setInterval(() => { if (!document.hidden) refreshBadge().catch(() => {}) }, 20000)
  window.addEventListener('pagehide', () => clearInterval(badgeTimer), { once: true })
  refreshBadge().catch(() => {})
  return {
    select,
    refreshBadge,
    refreshWiki() { if (selected === 'wiki') refreshWiki() },
    refresh() {
      notesButton.textContent = tr('笔记', 'Notes')
      for (const [panel, , zh, en] of view) panel.summary.textContent = tr(zh, en)
      select(selected)
      refreshBadge().catch(() => {})
    },
  }
}
