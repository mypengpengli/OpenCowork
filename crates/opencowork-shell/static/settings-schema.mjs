import { createUi } from '/ui-controls.mjs'

const memoryDefaults = { enabled: true, idleMinutes: 20, daily: true, dailyTime: '03:00', template: 'coding' }
const fields = [
  ['permission', 'permission', 'value', '默认权限模式', 'Default permission', 'cards', 'danger-full-access', [['read-only', '只读', 'Read only', '查看资料和项目文件。', 'Read project files and materials.'], ['workspace-write', '工作区写入', 'Workspace writes', '允许在工作区内修改文件。', 'Allow edits inside this workspace.'], ['danger-full-access', '自动执行', 'Full access', '允许可用工具执行更广泛的操作。', 'Allow available tools to perform broader actions.']]],
  ['permission', 'features', 'computerEnabled', '允许电脑控制', 'Computer control', 'checkbox', true],
  ['permission', 'execution', 'browser.enabled', '允许浏览器', 'Browser access', 'checkbox', true],
  ['permission', 'subagents', 'maxConcurrent', '并发子智能体数量', 'Concurrent subagents', 'number', 6, [1, 64], 'execution'],
  ['permission', 'subagents', 'maxDepth', '最大委派深度', 'Maximum delegation depth', 'number', 1, [1, 16], 'execution'],
  ['permission', 'execution', 'execution.maxIterations', '模型迭代上限（0 为不限）', 'Iteration limit (0 for unlimited)', 'number', 0, [0, 1000], 'execution'],
  ['permission', 'execution', 'execution.maxTokens', '单段 Token 预算', 'Token budget per segment', 'number', 250000, [100, 10000000], 'execution'],
  ['permission', 'execution', 'execution.maxSeconds', '单段时间预算（秒）', 'Time budget per segment (seconds)', 'number', 900, [1, 86400], 'execution'],
  ['permission', 'execution', 'execution.repeatedResults', '无进展时停止的次数', 'Stop after repeated results', 'number', 3, [2, 20], 'execution'],
  ['permission', 'execution', 'execution.maxOutputTokens', '单次最大输出 Token', 'Maximum output tokens', 'number', 8192, [128, 131072], 'execution'],
  ['provider', 'execution', 'execution.reasoningEffort', '默认推理强度', 'Default reasoning effort', 'select', '', [['', '由提供方决定', 'Provider default'], ['none', '无', 'None'], ['minimal', '最少', 'Minimal'], ['low', '低', 'Low'], ['medium', '中', 'Medium'], ['high', '高', 'High']]],
  ['provider', 'execution', 'execution.backgroundModel', '后台任务模型', 'Background model', 'text', '', null, 'model'],
  ['memory', 'features', 'backgroundMemoryEnabled', '回合后自动提炼记忆', 'Extract memories after replies', 'checkbox', false],
  ['memory', 'memory', 'policy', '写入策略', 'Memory write policy', 'select', 'autonomous', [['autonomous', '自主', 'Autonomous'], ['balanced', '平衡', 'Balanced'], ['conservative', '保守', 'Conservative']]],
  ['memory', 'memory', 'dreaming.enabled', '自动整理', 'Automatic organization', 'checkbox', true],
  ['memory', 'memory', 'dreaming.daily', '每天定时整理', 'Run daily', 'checkbox', true, null, 'dreaming'],
  ['memory', 'memory', 'dreaming.dailyTime', '每天几点整理', 'Daily run time', 'time', '03:00', null, 'dreaming'],
  ['memory', 'memory', 'dreaming.idleMinutes', '空闲多久可以整理（分钟）', 'Minimum idle time (minutes)', 'number', 20, [1, 1440], 'dreaming'],
  ['memory', 'memory', 'dreaming.template', '初始整理规则', 'Initial organization rules', 'select', 'coding', [['coding', '编程项目', 'Coding project'], ['personal', '个人助理', 'Personal assistant']], 'dreaming'],
  ['memory', 'memory', 'guidedPrompt', '提醒模型先查记忆', 'Remind the model to check memory', 'select', null, [[null, '自动', 'Automatic'], [true, '开启', 'On'], [false, '关闭', 'Off']], 'recall'],
  ['memory', 'retention', 'enabled', '保留终端命令日志', 'Retain terminal command logs', 'checkbox', false, null, 'logs'],
  ['memory', 'memory', 'logRetentionDays', '日志保留天数（0 为长期保留）', 'Log retention days (0 keeps logs)', 'number', 0, [0, 3650], 'logs'],
  ['memory', 'team', 'enabled', '启用团队同步', 'Enable team sync', 'checkbox', false, null, 'team'],
  ['memory', 'team', 'endpoint', '同步地址', 'Sync endpoint', 'text', '', null, 'team'],
  ['memory', 'team', 'repo', '仓库标识', 'Repository', 'text', '', null, 'team'],
  ['memory', 'team', 'tokenEnv', '令牌环境变量', 'Token environment variable', 'text', '', null, 'team'],
  ['memory', 'team', 'tokenFile', '令牌文件路径', 'Token file path', 'text', '', null, 'team'],
  ['extensions', 'execution', 'learning.enabled', '生成技能候选', 'Generate skill candidates', 'checkbox', false, null, 'learning'],
  ['extensions', 'execution', 'learning.autoAdopt', '自动采用技能', 'Automatically adopt skills', 'checkbox', false, null, 'learning']
].map(([group, source, key, zh, en, type, fallback, options, level]) => ({ group, source, key, zh, en, type, fallback, options, level }))

const urls = {
  permission: '/api/permission', features: '/api/features', execution: '/api/execution-settings',
  subagents: '/api/subagents', memory: '/api/memory/preferences', team: '/api/team-memory-settings',
  retention: '/api/materials/retention',
}
const readKey = (value, key) => key.split('.').reduce((current, part) => current?.[part], value)
function withKey(target, key, value) {
  const parts = key.split('.')
  const last = parts.pop()
  for (const part of parts) target = target[part] ??= {}
  target[last] = value
}

export function initSettings({ state, request, setTab, onPermission, onExecution, openDefaultProject }) {
  const { tr, el, button } = createUi(state, () => {})
  const hosts = {
    permission: document.querySelector('#permission-preferences'),
    memory: document.querySelector('#memory-preferences'),
    provider: document.querySelector('#default-model-preferences'),
    extensions: document.querySelector('#skill-preferences'),
  }
  const feedback = document.querySelector('#settings-save-feedback')
  const sections = new Map()
  const rows = new Map()
  const current = new Map()
  const pending = new Map()
  let queue = Promise.resolve()
  let timer, notice, generation = 0
  const post = (path, value) => request(path, { method: 'POST', body: JSON.stringify(value) })

  function announce(message, failed = false) {
    clearTimeout(notice)
    feedback.hidden = false
    feedback.textContent = message
    feedback.classList.toggle('save-error', failed)
    notice = setTimeout(() => { feedback.hidden = true }, failed ? 5500 : 2300)
  }

  const heading = {
    execution: ['高级执行', 'Advanced execution'], model: ['后台模型', 'Background model'],
    dreaming: ['整理安排与规则', 'Organization schedule and rules'],
    recall: ['对话记忆高级选项', 'Advanced conversation memory'],
    logs: ['终端日志', 'Terminal logs'], team: ['团队记忆同步', 'Team memory sync'],
    learning: ['自动学习', 'Automatic learning'],
  }
  const descriptions = {
    computerEnabled: ['允许模型操作当前桌面。', 'Allow the model to interact with your desktop.'],
    'browser.enabled': ['允许模型使用浏览器工具。', 'Allow the model to use browser tools.'],
    'execution.reasoningEffort': ['也可以在对话框里为当前会话临时选择。', 'You can override this for the current conversation.'],
    'execution.backgroundModel': ['留空时跟随对话默认模型。', 'Leave blank to follow the default chat model.'],
    backgroundMemoryEnabled: ['在回复完成后提取可复用的项目事实。', 'Extract reusable project facts after a reply.'],
    'dreaming.enabled': ['按计划归整笔记和链接。', 'Organize notes and links on a schedule.'],
    'dreaming.dailyTime': ['按这台电脑的当地时间运行。', 'Uses this computer’s local time.'],
    'dreaming.idleMinutes': ['空闲达到这个时间，并且积累了足够的新内容，才会触发。', 'Runs after this idle period when enough new material has accumulated.'],
    'dreaming.template': ['首次整理时生成规则，默认适合编程项目。', 'Used on the first run. The default is for coding projects.'],
    guidedPrompt: ['在对话中提醒 AI 先查项目记忆、按证据写入。自动会按模型决定。', 'Reminds the model to check project memory and use evidence. Automatic depends on the model.'],
  }
  for (const host of Object.values(hosts)) host.classList.add('preference-list')
  for (const field of fields) {
    const host = hosts[field.group]
    let parent = host
    if (field.level) {
      if (!sections.has(field.level)) {
        const detail = el('details', '', 'settings-card preference-details')
        const title = el('summary', tr(...heading[field.level]))
        const body = el('div')
        detail.append(title, body)
        host.append(detail)
        sections.set(field.level, { detail, title, body })
      }
      parent = sections.get(field.level).body
    }
    const row = el('div', '', 'preference-row')
    const label = el('label', tr(field.zh, field.en))
    const copy = el('div', '', 'preference-label')
    const hint = descriptions[field.key] ? el('small', tr(...descriptions[field.key])) : null
    copy.append(label)
    if (hint) copy.append(hint)
    const reset = button('↺', () => stage(field, field.fallback))
    reset.className = 'ghost-button setting-reset'
    reset.hidden = true
    let control
    if (field.type === 'cards') {
      control = el('div', '', 'permission-choices')
      control.setAttribute('role', 'radiogroup')
      label.id = 'settings-permission-label'
      control.setAttribute('aria-labelledby', label.id)
      const options = field.options.map(([id, zh, en, helpZh, helpEn]) => {
        const card = el('label', '', 'permission-choice')
        const radio = document.createElement('input')
        radio.type = 'radio'
        radio.name = 'default-permission'
        radio.value = id
        radio.disabled = true
        const title = el('strong', tr(zh, en))
        const help = el('small', tr(helpZh, helpEn))
        card.append(radio, title, help)
        control.append(card)
        radio.addEventListener('change', () => { if (radio.checked) stage(field, id) })
        return { radio, title, help, labels: [zh, en, helpZh, helpEn] }
      })
      row.classList.add('preference-row-cards')
      field.optionsView = options
    } else {
      control = document.createElement(field.type === 'select' ? 'select' : 'input')
      label.htmlFor = control.id = field.key === 'maxConcurrent' ? 'subagent-concurrency' : field.key === 'computerEnabled' ? 'computer-enabled' : field.key === 'backgroundMemoryEnabled' ? 'background-memory-enabled' : 'setting-' + field.key.replaceAll('.', '-')
      if (control.tagName === 'INPUT') control.type = field.type
      if (field.type === 'checkbox') control.setAttribute('role', 'switch')
      if (hint) {
        hint.id = control.id + '-description'
        control.setAttribute('aria-describedby', hint.id)
      }
      if (field.type === 'select') for (const [value, zh, en] of field.options) control.add(new Option(tr(zh, en), JSON.stringify(value)))
      if (field.type === 'number') {
        [control.min, control.max] = field.options
        control.required = true
      }
      control.disabled = true
      control.addEventListener('change', () => {
        if (!control.reportValidity()) {
          write(field, control, current.get(field)?.value ?? field.fallback)
          return
        }
        const value = field.type === 'checkbox' ? control.checked : field.type === 'select' ? JSON.parse(control.value) : field.type === 'number' ? control.valueAsNumber : control.value.trim()
        stage(field, value)
      })
    }
    if (field.type === 'cards') row.append(copy, reset, control)
    else {
      const actions = el('div', '', 'preference-actions')
      actions.append(control, reset)
      row.append(copy, actions)
    }
    parent.append(row)
    rows.set(field, { row, label, hint, control, reset })
  }
  const summary = el('p', '', 'settings-card-copy')
  const organization = sections.get('dreaming')
  organization.detail.id = 'memory-organization-options'
  hosts.memory.insertBefore(summary, organization.detail)
  const editGoals = document.querySelector('#open-memory-goals')
  organization.body.append(editGoals)
  editGoals.hidden = false
  const memoryRow = key => rows.get(fields.find(field => field.source === 'memory' && field.key === key))
  const autoOrganize = memoryRow('dreaming.enabled').control
  const dailySchedule = memoryRow('dreaming.daily').control
  let goalsInitialized = false

  function renderOrganization() {
    const enabled = !autoOrganize.disabled && autoOrganize.checked
    const daily = enabled && dailySchedule.checked
    organization.detail.hidden = !enabled
    summary.hidden = !enabled
    memoryRow('dreaming.dailyTime').row.hidden = !daily
    memoryRow('dreaming.template').row.hidden = goalsInitialized
    if (!enabled) return
    const time = memoryRow('dreaming.dailyTime').control.value
    const idle = memoryRow('dreaming.idleMinutes').control.value
    const fixed = daily ? tr('每天 ' + time + '（电脑时间）', 'Daily at ' + time + ' (computer time)') + ' · ' : ''
    summary.textContent = fixed + tr('空闲至少 ' + idle + ' 分钟时可整理', 'Can run after ' + idle + ' minutes idle')
  }

  function write(field, control, value) {
    if (field.type === 'cards') {
      for (const { radio } of field.optionsView) radio.checked = radio.value === value
    } else if (field.type === 'checkbox') control.checked = value
    else if (field.type === 'select') control.value = JSON.stringify(value)
    else {
      control.value = value
    }
  }

  function renderLocale() {
    for (const [name, section] of sections) section.title.textContent = tr(...heading[name])
    for (const [field, { label, hint, control, reset }] of rows) {
      label.textContent = tr(field.zh, field.en)
      if (hint) hint.textContent = tr(...descriptions[field.key])
      reset.title = tr('恢复默认', 'Reset to default')
      reset.setAttribute('aria-label', reset.title + ' ' + label.textContent)
      if (field.type === 'select') field.options.forEach(([, zh, en], index) => { control.options[index].textContent = tr(zh, en) })
      if (field.type === 'cards') for (const { title, help, labels } of field.optionsView) {
        title.textContent = tr(labels[0], labels[1]); help.textContent = tr(labels[2], labels[3])
      }
    }
    renderOrganization()
  }

  function setFields(source, data, revision = generation) {
    if (source === 'memory') goalsInitialized = data.goalsInitialized === true
    for (const [field, item] of rows) {
      if (field.source !== source) continue
      const value = readKey(data, field.key) ?? field.fallback
      current.set(field, { value })
      item.reset.hidden = value === field.fallback
      item.row.classList.toggle('is-custom', value !== field.fallback)
      item.control.disabled = field.key === 'computerEnabled' && data.computerSupported === false
      for (const { radio } of field.optionsView || []) radio.disabled = false
      if (!pending.has(field) && (item.revision ?? 0) <= revision) write(field, item.control, value)
    }
    renderLocale()
    if (source === 'memory') renderSearch()
  }

  async function load(source) {
    let data = await request(urls[source])
    if (source === 'subagents') data = data.settings
    setFields(source, data)
    if (source === 'execution') onExecution?.(data.execution)
    return data
  }

  function stage(field, value) {
    const item = rows.get(field)
    item.revision = ++generation
    write(field, item.control, value)
    pending.set(field, { value, revision: generation })
    if (field.level === 'dreaming' || field.key === 'dreaming.enabled') {
      renderOrganization()
      renderSearch()
    }
    clearTimeout(timer)
    announce(tr('正在保存…', 'Saving…'))
    timer = setTimeout(flush, 400)
  }

  function flush() {
    const changes = new Map(pending)
    pending.clear()
    const sources = new Set(Array.from(changes.keys(), field => field.source))
    queue = queue.catch(() => {}).then(async () => {
      for (const source of sources) {
        const entries = Array.from(changes).filter(([field]) => field.source === source)
        try {
          const body = {}
          for (const [field, change] of entries) withKey(body, field.key, change.value)
          if (source === 'permission') await post(urls[source], { permissionMode: body.value })
          else if (source === 'memory') await post(urls[source], {
            policy: body.policy ?? valueFor(source, 'policy'),
            guidedPrompt: Object.hasOwn(body, 'guidedPrompt') ? body.guidedPrompt : valueFor(source, 'guidedPrompt'),
            dreaming: { ...memoryDefaults, ...Object.fromEntries(fields.filter(f => f.source === source && f.key.startsWith('dreaming.')).map(f => [f.key.split('.')[1], current.get(f)?.value ?? f.fallback])), ...body.dreaming },
            logRetentionDays: body.logRetentionDays ?? valueFor(source, 'logRetentionDays'),
          })
          else if (source === 'team' || source === 'subagents') await post(urls[source], { ...Object.fromEntries(fields.filter(f => f.source === source).map(f => [f.key, current.get(f)?.value ?? f.fallback])), ...body })
          else await post(urls[source], body)
          let effective = await request(urls[source])
          if (source === 'subagents') effective = effective.settings
          setFields(source, effective, Math.max(...entries.map(([, change]) => change.revision)))
          if (source === 'features') window.dispatchEvent(new CustomEvent('opencowork:features-changed', { detail: effective }))
          if (source === 'permission') onPermission?.(effective.value)
          if (source === 'execution') onExecution?.(effective.execution)
          announce(source === 'team' ? tr('已保存，重启后应用同步设置', 'Saved. Restart to apply sync settings') : tr('已保存', 'Settings saved'))
        } catch (error) {
          for (const [field, change] of entries) {
            const item = rows.get(field)
            if (item.revision === change.revision) write(field, item.control, current.get(field)?.value ?? field.fallback)
          }
          if (source === 'memory') {
            renderOrganization()
            renderSearch()
          }
          announce(error.message, true)
        }
      }
    })
  }
  function valueFor(source, key) {
    const field = fields.find(field => field.source === source && field.key === key)
    return current.get(field)?.value ?? field.fallback
  }

  const search = document.querySelector('#settings-search')
  const results = document.querySelector('#settings-search-results')
  const categoryName = group => document.querySelector('[data-settings-tab="' + group + '"]').textContent.trim()
  const entryPoints = [
    ['provider', '供应商', 'Providers', '#new-provider-profile-button', 'API Key 连接 OpenAI'],
    ['provider', '对话默认模型', 'Default chat model', '#default-provider-select'],
    ['environment', '界面语言', 'Language', '#settings-language', '中文 English'],
    ['environment', '默认项目目录', 'Default project folder', '#choose-default-project'],
    ['environment', '软件更新', 'App updates', '#app-updates-card', '版本 version'],
    ['memory', '记忆库', 'Memory library', '#open-memory-library', '资料 Wiki'],
    ['extensions', 'Skills', 'Skills', '#new-skill-button', '模板 template'],
    ['extensions', 'MCP 服务', 'MCP servers', '#new-mcp-button'],
    ['advanced', '项目配置文件', 'Project settings file', '#paths-card', 'settings.json 导入 导出 import export'],
  ]
  function clearSearch() {
    search.value = ''
    results.hidden = true
    results.replaceChildren()
  }
  function addResult({ group, zh, en, row, control }) {
    if (!row) return
    const item = el('button', '', 'settings-search-result')
    item.type = 'button'
    item.append(el('span', tr(zh, en)), el('small', categoryName(group)))
    item.addEventListener('click', () => {
      clearSearch()
      setTab(group)
      for (let node = row.parentElement; node; node = node.parentElement) if (node.tagName === 'DETAILS') node.open = true
      row.classList.add('setting-highlight')
      setTimeout(() => row.classList.remove('setting-highlight'), 2000)
      row.scrollIntoView({ block: 'center' })
      if (!control.matches('button, input, select, textarea, [tabindex]')) control.tabIndex = -1
      control.focus({ preventScroll: true })
    })
    results.append(item)
  }
  function renderSearch() {
    const query = search.value.trim().toLowerCase()
    results.replaceChildren()
    results.hidden = !query
    if (!query) return
    const matches = text => query.split(/\s+/).every(word => text.toLowerCase().includes(word))
    for (const field of fields) {
      if (!matches([field.zh, field.en, field.key, categoryName(field.group), ...(heading[field.level] || [])].join(' '))) continue
      const { row, control } = rows.get(field)
      if (row.closest('[hidden]')) continue
      addResult({ ...field, row, control: field.optionsView?.[0].radio ?? control })
    }
    for (const [group, zh, en, selector, keywords = ''] of entryPoints) {
      if (!matches([zh, en, keywords].join(' '))) continue
      const control = document.querySelector(selector)
      addResult({ group, zh, en, control, row: control?.closest('.preference-row, .settings-card, .settings-panel') })
    }
    if (!results.children.length) results.append(el('p', tr('没有找到匹配的设置', 'No matching settings'), 'settings-search-empty'))
  }
  search.addEventListener('input', renderSearch)
  document.querySelectorAll('[data-settings-tab]').forEach(tab => tab.addEventListener('click', clearSearch))
  search.parentElement.addEventListener('keydown', event => {
    if (results.hidden) return
    if (event.key === 'Escape') {
      event.preventDefault()
      clearSearch()
      search.focus()
    } else if ((event.key === 'ArrowDown' || event.key === 'Enter') && event.target === search) {
      event.preventDefault()
      const firstResult = results.querySelector('button')
      if (event.key === 'Enter') firstResult?.click()
      else firstResult?.focus()
    }
  })
  window.addEventListener('opencowork:locale-changed', renderSearch)
  document.querySelector('#choose-default-project').addEventListener('click', openDefaultProject)
  document.querySelector('#default-project-path').textContent = localStorage.getItem('opencowork-default-workspace-path') || state.bootstrap?.cwd || ''
  renderLocale()
  return { announce, renderLocale, refresh: () => Promise.allSettled(Object.keys(urls).map(source => load(source).catch(error => { announce(error.message, true) }))) }
}
