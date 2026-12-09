export function initMemoryLibrary({ root, request, state, documents, refreshMemory, openDocument, editGoals, openSession, openExcerpt, openOriginal, askMaterial }) {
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
  function section(title) {
    const detail = el('details', '', 'settings-card')
    const summary = el('summary', title)
    const body = el('div', '', 'settings-list')
    detail.append(summary, body)
    root.append(detail)
    return { detail, summary, body }
  }

  const inbox = section(tr('待审核记忆', 'Memory inbox'))
  const dreams = section(tr('整理记录', 'Memory organization'))
  const materials = section(tr('资料与日志', 'Materials and logs'))
  const wiki = section(tr('项目 Wiki', 'Project Wiki'))
  const feedback = el('p', '', 'drawer-note')
  feedback.setAttribute('role', 'status')
  root.prepend(feedback)

  async function refreshInbox() {
    const [candidates, queue, organization] = await Promise.all([
      request('/api/memory/inbox'),
      request('/api/background-memory'),
      request('/api/memory/dream'),
    ])
    const body = inbox.body
    body.replaceChildren(row(
      button(tr('刷新', 'Refresh'), refreshInbox),
      button(queue.enabled ? tr('关闭后台提炼', 'Disable extraction') : tr('开启后台提炼', 'Enable extraction'), async () => {
        const features = await request('/api/features')
        await post('/api/features', { computerEnabled: features.computerEnabled, backgroundMemoryEnabled: !queue.enabled })
        await refreshInbox()
      }),
    ))
    body.append(el('p', `${tr('后台状态', 'Background status')} · ${queue.enabled ? queue.state : tr('已关闭', 'Off')} · ${tr('待处理', 'Pending')} ${queue.pending || 0}`))
    for (const job of queue.failed || []) {
      body.append(row(el('span', job.error), button(tr('重试', 'Retry'), async () => {
        await post('/api/background-memory/retry', { id: job.id })
        await refreshInbox()
      })))
    }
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
    const [data, preferences] = await Promise.all([
      request('/api/memory/dream'), request('/api/memory/preferences'),
    ])
    const latest = data.runs[0]
    const count = latest?.changed || 0
    dreams.summary.textContent = count ? `${tr('整理记录', 'Memory organization')} · ${count}` : tr('整理记录', 'Memory organization')
    if (!dreams.detail.open) return
    const body = dreams.body
    const policy = el('select', '', 'memory-library-input')
    policy.setAttribute('aria-label', tr('记忆写入档位', 'Memory write policy'))
    for (const [name, label] of [
      ['autonomous', tr('自主', 'Autonomous')], ['balanced', tr('平衡', 'Balanced')], ['conservative', tr('保守', 'Conservative')],
    ]) policy.add(new Option(label, name))
    policy.value = data.policy
    const guided = el('select', '', 'memory-library-input')
    const guidedLabel = tr('提醒模型先查记忆', 'Remind the model to check memory')
    guided.setAttribute('aria-label', guidedLabel)
    for (const [value, label] of [['auto', tr('自动', 'Automatic')], ['true', tr('开启', 'On')], ['false', tr('关闭', 'Off')]]) guided.add(new Option(label, value))
    guided.value = data.guidedPrompt == null ? 'auto' : String(data.guidedPrompt)
    function field(label, type, value) {
      const wrapper = el('label', label)
      const input = el('input', '', 'memory-library-input')
      input.type = type
      if (type === 'checkbox') input.checked = value
      else input.value = value
      wrapper.append(input)
      return [wrapper, input]
    }
    const [enabled, enabledInput] = field(tr('自动整理', 'Automatic organization'), 'checkbox', data.settings.enabled)
    const [idle, idleInput] = field(tr('空闲分钟', 'Minutes idle'), 'number', data.settings.idleMinutes)
    idleInput.min = 1
    idleInput.max = 1440
    const [daily, dailyInput] = field(tr('每天整理', 'Daily run'), 'checkbox', data.settings.daily)
    const [time, timeInput] = field(tr('每天几点整理（电脑时间）', 'Daily run time (computer time)'), 'time', data.settings.dailyTime)
    const template = el('select', '', 'memory-library-input')
    const templateLabel = tr('初始整理规则', 'Initial organization rules')
    template.setAttribute('aria-label', templateLabel)
    const initialRules = el('label', templateLabel)
    initialRules.append(template)
    initialRules.hidden = preferences.goalsInitialized
    template.add(new Option(tr('编程项目', 'Coding project'), 'coding'))
    template.add(new Option(tr('个人助理', 'Personal assistant'), 'personal'))
    template.value = data.settings.template
    const save = button(tr('保存整理设置', 'Save organization settings'), async () => {
      await post('/api/memory/preferences', {
        policy: policy.value,
        guidedPrompt: guided.value === 'auto' ? null : guided.value === 'true',
        dreaming: { enabled: enabledInput.checked, idleMinutes: Number(idleInput.value), daily: dailyInput.checked, dailyTime: timeInput.value, template: template.value },
      })
      feedback.textContent = tr('整理设置已保存', 'Organization settings saved')
      await refreshDreams()
    })
    const run = button(data.running ? tr('正在整理…', 'Organizing…') : tr('立即整理', 'Organize now'), async () => {
      await post('/api/memory/dream', {})
      await refreshDreams()
    })
    run.disabled = data.running
    const goals = el('details')
    goals.append(el('summary', 'DREAM.md'), el('pre', data.goals), button(tr('编辑目标', 'Edit goals'), () => editGoals(data.goals)))
    const reminder = el('label', guidedLabel)
    reminder.append(guided)
    const schedule = el('div', '', 'settings-list')
    schedule.append(row(daily, time, idle, initialRules), goals)
    const updateSchedule = () => {
      schedule.hidden = !enabledInput.checked
      time.hidden = !dailyInput.checked
    }
    enabledInput.addEventListener('change', updateSchedule)
    dailyInput.addEventListener('change', updateSchedule)
    updateSchedule()
    body.replaceChildren(row(run, button(tr('刷新', 'Refresh'), refreshDreams)), row(policy, reminder), row(enabled, save), schedule)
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
    if (data.running) dreamPoll = setTimeout(() => refreshDreams().catch(error => { feedback.textContent = error.message }), 2000)
  }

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
  const retention = el('input')
  retention.type = 'checkbox'
  const retentionLabel = el('label')
  const materialList = el('div', '', 'settings-list')
  const hits = el('div', '', 'settings-list')
  const retained = el('small', tr('每次命令最多保留 16 MiB，有截断会标出。', 'Up to 16 MiB per command, with truncation marked.'))
  retentionLabel.append(retention, document.createTextNode(tr(' 保留终端命令日志', ' Retain shell command logs')))
  retention.onchange = async () => {
    retention.disabled = true
    const enabled = retention.checked
    try {
      const response = await post('/api/materials/retention', { enabled })
      retention.checked = response.enabled
    } catch (error) {
      retention.checked = !enabled
      feedback.textContent = error.message
    } finally { retention.disabled = false }
  }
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
  const searchForm = el('form', '', 'drawer-toolbar')
  const submit = el('button', tr('搜索', 'Search'), 'primary-button')
  submit.type = 'submit'
  const dates = row()
  for (const input of [from, through]) {
    const label = el('label', input.getAttribute('aria-label'))
    label.append(input)
    dates.append(label)
  }
  searchForm.append(query, filter, typeFilter, dates, submit)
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
    row(retentionLabel, retained), searchForm, hits, materialList,
  )

  async function refreshMaterials() {
    const [items, prefs] = await Promise.all([request('/api/materials'), request('/api/materials/retention')])
    retention.checked = prefs.enabled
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
    [inbox, refreshInbox, '待审核记忆', 'Memory inbox'],
    [dreams, refreshDreams, '整理记录', 'Memory organization'],
    [materials, refreshMaterials, '资料与日志', 'Materials and logs'],
    [wiki, refreshWiki, '项目 Wiki', 'Project Wiki'],
  ]
  for (const [panel, refresh] of view) {
    panel.detail.ontoggle = () => {
      if (panel === dreams && !panel.detail.open) clearTimeout(dreamPoll)
      if (panel.detail.open) Promise.resolve(refresh()).catch(error => { feedback.textContent = error.message })
    }
  }
  return {
    refreshWiki() { if (wiki.detail.open) refreshWiki() },
    refresh() {
      for (const [panel, refresh, zh, en] of view) {
        panel.summary.textContent = tr(zh, en)
        if (panel.detail.open || panel === dreams) Promise.resolve(refresh()).catch(error => { feedback.textContent = error.message })
      }
    },
  }
}
