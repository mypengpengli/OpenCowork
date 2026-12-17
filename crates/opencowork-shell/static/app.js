import { initBackground } from '/background.mjs'
import { initAssistant } from '/assistant.mjs'
import { initSettings } from '/settings-schema.mjs'
import { renderMarkdown } from '/markdown.mjs'
import { initMemoryLibrary } from '/memory-library.mjs'
import { initHistorySearch } from '/history-search.mjs'
import { readChatStream, appendChatEvent } from '/chat-stream.mjs'
import { initFeaturePanels } from '/features.mjs'
import { initSchedules } from '/schedules.mjs'
import { appendDraft, processMessageIndexes, processMessageGroups, resolveSlashInvocation, coalesceAsync, completeSlashInput } from '/ui-controls.mjs'
let fullHistorySearch
let featurePanels
let schedulesPage
const selectedWorkspaceId = new URL(location.href).searchParams.get('workspace') ?? localStorage.getItem('opencowork-default-workspace-id') ?? ''
const systemLocale = () => navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
const workspaceHeaders = selectedWorkspaceId ? { 'X-OpenCowork-Workspace': selectedWorkspaceId } : {}

function loadPaneState() {
  try {
    const raw = JSON.parse(localStorage.getItem('opencowork-shell-pane-state') || '{}')
    return {
      overview: true,
      utility: true,
      workspace: raw.workspace !== undefined ? Boolean(raw.workspace) : true,
      activity: raw.activity !== undefined ? Boolean(raw.activity) : true,
    }
  } catch {
    return {
      overview: true,
      utility: true,
      workspace: true,
      activity: true,
    }
  }
}

function savedKeys(key) {
  try { return new Set(JSON.parse(localStorage.getItem('opencowork-' + key) || '[]')) }
  catch { return new Set() }
}
function saveKeys(key, keys) {
  localStorage.setItem('opencowork-' + key, JSON.stringify([...keys]))
}

const state = {
  bootstrap: null,
  workspaceEntries: [],
  sidebarGrouping: localStorage.getItem('opencowork-sidebar-grouping') || 'project',
  collapsedProjects: savedKeys('collapsed'),
  expandedProjects: savedKeys('expanded'),
  pinned: savedKeys('pinned'),
  workspaceSwitching: false,
  sessionLoadToken: 0,
  locale: ['zh', 'en'].includes(localStorage.getItem('opencowork-shell-locale'))
    ? localStorage.getItem('opencowork-shell-locale') : systemLocale(),
  currentView: 'chat',
  currentSessionId: null,
  openedMaterialId: null,
  currentSession: null,
  sending: false,
  liveTurn: null,
  turns: new Map(),
  unread: new Map(),
  slashExecuting: false,
  activeTurnId: null,
  stopping: false,
  slashCatalog: {
    loaded: false,
    loading: false,
    commands: [],
    tools: [],
  },
  slashMenu: {
    open: false,
    query: '',
    items: [],
    activeIndex: 0,
  },
  pendingTurn: null,
  pendingStreamToken: 0,
  sessionFilter: '',
  historyFilter: '',
  lastEvents: [],
  expandedBlocks: new Set(),
  sidebarCollapsed: false,
  settingsTab: 'provider',
  drawerMode: 'provider',
  providerApiKeyVisible: false,
  selectedProviderProfileId: null,
  selectedChannelType: 'discord',
  selectedSkillSlug: null,
  selectedSkillDetail: null,
  selectedMcpName: null,
  skillFilter: '',
  skillProjectOnly: false,
  mcpFilter: '',
  memory: {
    loaded: false,
    loading: false,
    guideOpen: false,
    filter: 'all',
    search: '',
    overview: null,
    selectedKey: null,
    selectedDocument: null,
    draftContent: '',
    originalContent: '',
    editing: false,
    revision: '',
    searchMatches: null,
    rememberSource: null,
  },
  paneState: loadPaneState(),
  forceMessageScroll: false,
  blockViewer: {
    title: '',
    content: '',
    meta: '',
  },
  turnStats: {
    iterations: null,
    estimatedPromptTokens: null,
    compacted: null,
  },
}

const els = {
  body: document.body,
  sidebar: document.querySelector('#sidebar'),
  sidebarToggleButton: document.querySelector('#sidebar-toggle-button'),
  newSessionButton: document.querySelector('#new-session-button'),
  reloadSessionsButton: document.querySelector('#reload-sessions-button'),
  localeToggleButton: document.querySelector('#locale-toggle-button'),
  localeToggleIcon: document.querySelector('#locale-toggle-icon'),
  localeToggleLabel: document.querySelector('#locale-toggle-label'),
  sessionSearch: document.querySelector('#session-search'),
  sessionList: document.querySelector('#session-list'),
  navButtons: Array.from(document.querySelectorAll('.sidebar-nav-button[data-view]')),
  chatView: document.querySelector('#chat-view'),
  historyView: document.querySelector('#history-view'),
  settingsView: document.querySelector('#settings-view'),
  runtimeModel: document.querySelector('#runtime-model'),
  runtimePermission: document.querySelector('#runtime-permission'),
  providerPersisted: document.querySelector('#provider-persisted'),
  teamMemoryState: document.querySelector('#team-memory-state'),
  sessionUpdatedChip: document.querySelector('#session-updated-chip'),
  sessionOverviewLaunchButton: document.querySelector('#session-overview-launch-button'),
  utilityLaunchButton: document.querySelector('#utility-launch-button'),
  sessionBanner: document.querySelector('#session-banner'),
  sessionOverviewDrawer: document.querySelector('#session-overview-drawer'),
  sessionOverviewContent: document.querySelector('#session-overview-content'),
  sessionOverviewToggle: document.querySelector('#session-overview-toggle'),
  sessionOverviewMeta: document.querySelector('#session-overview-meta'),
  metricsGrid: document.querySelector('#metrics-grid'),
  messageToolbar: document.querySelector('#message-toolbar'),
  chatEmptyState: document.querySelector('#chat-empty-state'),
  chatTitle: document.querySelector('#chat-title'),
  chatSubtitle: document.querySelector('#chat-subtitle'),
  currentSessionChip: document.querySelector('#current-session-chip'),
  sessionCopyIdButton: document.querySelector('#session-copy-id-button'),
  sessionNewButton: document.querySelector('#session-new-button'),
  summaryMessages: document.querySelector('#summary-messages'),
  summaryTools: document.querySelector('#summary-tools'),
  summaryTokens: document.querySelector('#summary-tokens'),
  summaryMemory: document.querySelector('#summary-memory'),
  messageCount: document.querySelector('#message-count'),
  expandAllButton: document.querySelector('#expand-all-button'),
  messageList: document.querySelector('#message-list'),
  turnWait: document.querySelector('#turn-wait'),
  messageScroll: document.querySelector('#message-list-shell'),
  workspaceCwd: document.querySelector('#workspace-cwd'),
  workspaceSettings: document.querySelector('#workspace-settings'),
  teamMemoryDetail: document.querySelector('#team-memory-detail'),
  sessionMeta: document.querySelector('#session-meta'),
  workspacePaneCard: document.querySelector('#workspace-pane-card'),
  workspacePaneContent: document.querySelector('#workspace-pane-content'),
  workspacePaneToggle: document.querySelector('#workspace-pane-toggle'),
  eventCount: document.querySelector('#event-count'),
  turnIterations: document.querySelector('#turn-iterations'),
  turnPromptTokens: document.querySelector('#turn-prompt-tokens'),
  turnCompacted: document.querySelector('#turn-compacted'),
  turnEventTotal: document.querySelector('#turn-event-total'),
  eventList: document.querySelector('#event-list'),
  utilityDrawer: document.querySelector('#utility-drawer'),
  utilityDrawerContent: document.querySelector('#utility-drawer-content'),
  utilityDrawerToggle: document.querySelector('#utility-drawer-toggle'),
  utilityDrawerMeta: document.querySelector('#utility-drawer-meta'),
  activityPaneCard: document.querySelector('#activity-pane-card'),
  activityPaneContent: document.querySelector('#activity-pane-content'),
  activityPaneToggle: document.querySelector('#activity-pane-toggle'),
  composerForm: document.querySelector('#composer-form'),
  slashMenu: document.querySelector('#slash-menu'),
  slashMenuList: document.querySelector('#slash-menu-list'),
  slashMenuMeta: document.querySelector('#slash-menu-meta'),
  composerInput: document.querySelector('#composer-input'),
  composerPermission: document.querySelector('#composer-permission'),
  composerModel: document.querySelector('#composer-model'),
  composerStatus: document.querySelector('#composer-status'),
  sendButton: document.querySelector('#send-button'),
  stopButton: document.querySelector('#stop-button'),
  historyRefreshButton: document.querySelector('#history-refresh-button'),
  historyNewSessionButton: document.querySelector('#history-new-session-button'),
  historySearch: document.querySelector('#history-search'),
  historyCountChip: document.querySelector('#history-count-chip'),
  historyList: document.querySelector('#history-list'),
  settingsWorkspaceChip: document.querySelector('#settings-workspace-chip'),
  settingsTabs: Array.from(document.querySelectorAll('.settings-tab')),
  settingsProviderPanel: document.querySelector('#settings-provider-panel'),
  settingsPermissionPanel: document.querySelector('#settings-permission-panel'),
  settingsEnvironmentPanel: document.querySelector('#settings-environment-panel'),
  settingsMemoryPanel: document.querySelector('#settings-memory-panel'),
  settingsAcpPanel: document.querySelector('#settings-acp-panel'),
  runtimeCard: document.querySelector('#runtime-card'),
  localeCard: document.querySelector('#locale-card'),
  pathsCard: document.querySelector('#paths-card'),
  providerProfileHeader: document.querySelector('#provider-profile-header'),
  providerProfileList: document.querySelector('#provider-profile-list'),
  newProviderProfileButton: document.querySelector('#new-provider-profile-button'),
  settingsSkillsPanel: document.querySelector('#settings-skills-panel'),
  settingsMcpPanel: document.querySelector('#settings-mcp-panel'),
  memorySearch: document.querySelector('#memory-search'),
  memoryScopeFilter: document.querySelector('#memory-scope-filter'),
  memoryGuideButton: document.querySelector('#memory-guide-button'),
  memoryRefreshButton: document.querySelector('#memory-refresh-button'),
  memoryGuidePanel: document.querySelector('#memory-guide-panel'),
  memoryGuideGrid: document.querySelector('#memory-guide-grid'),
  memoryGuideSteps: document.querySelector('#memory-guide-steps'),
  memoryCountChip: document.querySelector('#memory-count-chip'),
  memoryCreateScope: document.querySelector('#memory-create-scope'),
  memoryCreatePath: document.querySelector('#memory-create-path'),
  memoryRememberForm: document.querySelector('#memory-remember-form'),
  memoryRememberDestination: document.querySelector('#memory-remember-destination'),
  memoryRememberContent: document.querySelector('#memory-remember-content'),
  memoryRememberStatus: document.querySelector('#memory-remember-status'),
  memorySourceButton: document.querySelector('#memory-source-button'),
  memoryList: document.querySelector('#memory-list'),
  memoryEditorTitle: document.querySelector('#memory-editor-title'),
  memoryEditorCopy: document.querySelector('#memory-editor-copy'),
  memoryCopyPathButton: document.querySelector('#memory-copy-path-button'),
  memoryEditorScope: document.querySelector('#memory-editor-scope'),
  memoryEditorType: document.querySelector('#memory-editor-type'),
  memoryEditorUsage: document.querySelector('#memory-editor-usage'),
  memoryEditorRelativePath: document.querySelector('#memory-editor-relative-path'),
  memoryEditorPath: document.querySelector('#memory-editor-path'),
  memoryEditorUpdated: document.querySelector('#memory-editor-updated'),
  memoryContent: document.querySelector('#memory-content'),
  memoryEditorStatus: document.querySelector('#memory-editor-status'),
  memorySaveButton: document.querySelector('#memory-save-button'),
  memoryReloadButton: document.querySelector('#memory-reload-button'),
  memoryDeleteButton: document.querySelector('#memory-delete-button'),
  localeCurrentValue: document.querySelector('#locale-current-value'),
  providerSummaryPermission: document.querySelector('#provider-summary-permission'),
  providerSummaryPersisted: document.querySelector('#provider-summary-persisted'),
  providerSummarySessionCount: document.querySelector('#provider-summary-session-count'),
  providerSummarySkillCount: document.querySelector('#provider-summary-skill-count'),
  settingsFilePath: document.querySelector('#settings-file-path'),
  skillsDirPath: document.querySelector('#skills-dir-path'),
  copySettingsPathButton: document.querySelector('#copy-settings-path-button'),
  copySkillsDirButton: document.querySelector('#copy-skills-dir-button'),
  acpDefaultCwd: document.querySelector('#acp-default-cwd'),
  acpCodexArgs: document.querySelector('#acp-codex-args'),
  acpClaudeArgs: document.querySelector('#acp-claude-args'),
  saveAcpButton: document.querySelector('#save-acp-button'),
  refreshAcpButton: document.querySelector('#refresh-acp-button'),
  acpChannelCountChip: document.querySelector('#acp-channel-count-chip'),
  acpChannelList: document.querySelector('#acp-channel-list'),
  acpSelectedChannelChip: document.querySelector('#acp-selected-channel-chip'),
  acpChannelStatus: document.querySelector('#acp-channel-status'),
  acpChannelBot: document.querySelector('#acp-channel-bot'),
  acpChannelLastPoll: document.querySelector('#acp-channel-last-poll'),
  acpChannelError: document.querySelector('#acp-channel-error'),
  acpCommandPrefix: document.querySelector('#acp-command-prefix'),
  acpChannelMeta: document.querySelector('#acp-channel-meta'),
  acpCommandHelp: document.querySelector('#acp-command-help'),
  acpThreadRuntime: document.querySelector('#acp-thread-runtime'),
  acpThreadChannelId: document.querySelector('#acp-thread-channel-id'),
  acpThreadChannelName: document.querySelector('#acp-thread-channel-name'),
  acpThreadTitle: document.querySelector('#acp-thread-title'),
  acpThreadCwd: document.querySelector('#acp-thread-cwd'),
  createAcpThreadButton: document.querySelector('#create-acp-thread-button'),
  acpThreadCount: document.querySelector('#acp-thread-count'),
  acpThreadList: document.querySelector('#acp-thread-list'),
  skillSearch: document.querySelector('#skill-search'),
  skillProjectOnly: document.querySelector('#skill-project-only'),
  skillCountChip: document.querySelector('#skill-count-chip'),
  skillList: document.querySelector('#skill-list'),
  mcpSearch: document.querySelector('#mcp-search'),
  mcpCountChip: document.querySelector('#mcp-count-chip'),
  mcpList: document.querySelector('#mcp-list'),
  newSkillButton: document.querySelector('#new-skill-button'),
  newMcpButton: document.querySelector('#new-mcp-button'),
  drawerOverlay: document.querySelector('#drawer-overlay'),
  settingsDrawer: document.querySelector('#settings-drawer'),
  closeDrawerButton: document.querySelector('#close-drawer-button'),
  examplePills: Array.from(document.querySelectorAll('.example-pill')),
  drawerTitle: document.querySelector('#drawer-title'),
  drawerStatus: document.querySelector('#drawer-status'),
  drawerProviderPanel: document.querySelector('#drawer-provider-panel'),
  drawerChannelPanel: document.querySelector('#drawer-channel-panel'),
  drawerSkillPanel: document.querySelector('#drawer-skill-panel'),
  drawerMcpPanel: document.querySelector('#drawer-mcp-panel'),
  channelEditorState: document.querySelector('#channel-editor-state'),
  channelFormNote: document.querySelector('#channel-form-note'),
  channelForm: document.querySelector('#channel-form'),
  channelType: document.querySelector('#channel-type'),
  channelDiscordToken: document.querySelector('#channel-discord-token'),
  channelDiscordGuildId: document.querySelector('#channel-discord-guild-id'),
  channelDiscordPollMs: document.querySelector('#channel-discord-poll-ms'),
  saveChannelButton: document.querySelector('#save-channel-button'),
  resetChannelButton: document.querySelector('#reset-channel-button'),
  providerProfileState: document.querySelector('#provider-profile-state'),
  providerFormNote: document.querySelector('#provider-form-note'),
  providerForm: document.querySelector('#provider-form'),
  providerProfileLabel: document.querySelector('#provider-profile-label'),
  providerModel: document.querySelector('#provider-model'),
  providerName: document.querySelector('#provider-name'),
  providerApiFormat: document.querySelector('#provider-api-format'),
  providerDecisionAuth: document.querySelector('#provider-decision-auth'),
  providerDecisionAuthRow: document.querySelector('#provider-decision-auth-row'),
  providerApiKeyEnv: document.querySelector('#provider-api-key-env'),
  providerBaseUrlHint: document.querySelector('#provider-base-url-hint'),
  providerApiKey: document.querySelector('#provider-api-key'),
  providerApiKeyVisibilityButton: document.querySelector('#provider-api-key-visibility-button'),
  providerApiKeyStatus: document.querySelector('#provider-api-key-status'),
  providerClearApiKeyRow: document.querySelector('#provider-clear-api-key-row'),
  providerClearApiKey: document.querySelector('#provider-clear-api-key'),
  providerBaseUrl: document.querySelector('#provider-base-url'),
  providerBaseUrlEnv: document.querySelector('#provider-base-url-env'),
  providerTimeoutMs: document.querySelector('#provider-timeout-ms'),
  providerStreaming: document.querySelector('#provider-streaming'),
  providerContextWindow: document.querySelector('#provider-context-window'),
  providerRequestConcurrency: document.querySelector('#provider-request-concurrency'),
  providerOutputLimit: document.querySelector('#provider-output-limit'),
  providerImages: document.querySelector('#provider-images'),
  providerReasoningReplay: document.querySelector('#provider-reasoning-replay'),
  providerMaxRetries: document.querySelector('#provider-max-retries'),
  providerProfileActivate: document.querySelector('#provider-profile-activate'),
  resetProviderButton: document.querySelector('#reset-provider-button'),
  deleteProviderProfileButton: document.querySelector('#delete-provider-profile-button'),
  skillEditorState: document.querySelector('#skill-editor-state'),
  skillForm: document.querySelector('#skill-form'),
  skillFormNote: document.querySelector('#skill-form-note'),
  skillTemplate: document.querySelector('#skill-template'),
  applySkillTemplateButton: document.querySelector('#apply-skill-template-button'),
  skillName: document.querySelector('#skill-name'),
  skillDescription: document.querySelector('#skill-description'),
  skillWhen: document.querySelector('#skill-when'),
  skillArgumentHint: document.querySelector('#skill-argument-hint'),
  skillTools: document.querySelector('#skill-tools'),
  skillPaths: document.querySelector('#skill-paths'),
  skillContext: document.querySelector('#skill-context'),
  skillVersion: document.querySelector('#skill-version'),
  skillAgent: document.querySelector('#skill-agent'),
  skillModel: document.querySelector('#skill-model'),
  skillEffort: document.querySelector('#skill-effort'),
  skillContent: document.querySelector('#skill-content'),
  resetSkillButton: document.querySelector('#reset-skill-button'),
  deleteSkillButton: document.querySelector('#delete-skill-button'),
  mcpEditorState: document.querySelector('#mcp-editor-state'),
  mcpTransportHint: document.querySelector('#mcp-transport-hint'),
  mcpAuthHint: document.querySelector('#mcp-auth-hint'),
  mcpPreset: document.querySelector('#mcp-preset'),
  applyMcpPresetButton: document.querySelector('#apply-mcp-preset-button'),
  mcpForm: document.querySelector('#mcp-form'),
  mcpName: document.querySelector('#mcp-name'),
  mcpTransport: document.querySelector('#mcp-transport'),
  mcpCommandGroup: document.querySelector('#mcp-command-group'),
  mcpCommand: document.querySelector('#mcp-command'),
  mcpArgsGroup: document.querySelector('#mcp-args-group'),
  mcpArgs: document.querySelector('#mcp-args'),
  mcpEndpointGroup: document.querySelector('#mcp-endpoint-group'),
  mcpEndpoint: document.querySelector('#mcp-endpoint'),
  mcpTimeoutMs: document.querySelector('#mcp-timeout-ms'),
  mcpAuthType: document.querySelector('#mcp-auth-type'),
  mcpTokenEnvGroup: document.querySelector('#mcp-token-env-group'),
  mcpTokenEnv: document.querySelector('#mcp-token-env'),
  mcpTokenPathGroup: document.querySelector('#mcp-token-path-group'),
  mcpTokenPath: document.querySelector('#mcp-token-path'),
  resetMcpButton: document.querySelector('#reset-mcp-button'),
  deleteMcpButton: document.querySelector('#delete-mcp-button'),
  blockViewerOverlay: document.querySelector('#block-viewer-overlay'),
  blockViewer: document.querySelector('#block-viewer'),
  blockViewerTitle: document.querySelector('#block-viewer-title'),
  blockViewerMeta: document.querySelector('#block-viewer-meta'),
  blockViewerContent: document.querySelector('#block-viewer-content'),
  blockViewerCopyButton: document.querySelector('#block-viewer-copy-button'),
  blockViewerCloseButton: document.querySelector('#block-viewer-close-button'),
}

const ACP_CHANNEL_DEFINITIONS = [
  {
    type: 'discord',
    nameKey: 'acp.channelDiscordName',
    copyKey: 'acp.channelDiscordCopy',
    modeKey: 'acp.channelHybridMode',
  },
]

function getAcpChannelDefinition(type = state.selectedChannelType) {
  return ACP_CHANNEL_DEFINITIONS.find((item) => item.type === type) || ACP_CHANNEL_DEFINITIONS[0]
}

function currentAcpChannels(settings = currentAcpOverview().settings || {}) {
  const channels = Array.isArray(settings.channels) ? settings.channels.filter(Boolean) : []
  if (channels.length) return channels
  return [{
    channelType: 'discord',
    label: t('acp.channelDiscordName'),
    enabled: Boolean(settings.discordEnabled),
    config: {
      token: settings.discordToken || '',
      tokenEnv: settings.discordTokenEnv || '',
      guildId: settings.discordGuildId || '',
      pollMs: Number(settings.discordPollMs || 5000),
      commandPrefix: settings.commandPrefix || '!oc',
    },
  }]
}

function findAcpChannelConfig(type = state.selectedChannelType, settings = currentAcpOverview().settings || {}) {
  const channels = currentAcpChannels(settings)
  return channels.find((channel) => channel.channelType === type) || channels[0] || null
}

function getAcpChannelSnapshot(type, settings = {}, status = {}) {
  const channel = findAcpChannelConfig(type, settings)
  const definition = getAcpChannelDefinition(channel?.channelType || type)
  const config = channel?.config || {}
  switch (definition.type) {
    case 'discord': {
      const configured = Boolean(channel?.enabled)
      const runtimeTone = status.lastError ? 'error' : (status.running ? 'running' : '')
      return {
        definition,
        configured,
        title: channel?.label || t(definition.nameKey),
        description: t(definition.copyKey),
        summary: configured ? t('acp.channelConfigured') : t(definition.copyKey),
        detail: {
          status: acpBridgeStatusLabel(status),
          bot: status.botUsername
            ? `${status.botUsername}${status.botUserId ? ` (${status.botUserId})` : ''}`
            : '-',
          lastPoll: acpLastPollLabel(status),
          lastError: status.lastError || '-',
          meta: t('acp.channelsMeta', {
            count: Number(status.scannedChannels || 0),
            pollMs: Number(status.pollMs || 0),
          }),
        },
        chips: [
          {
            text: acpBridgeStatusLabel(status),
            tone: runtimeTone,
          },
          {
            text: config.guildId || t('acp.channelNotConfigured'),
            tone: config.guildId ? '' : 'error',
          },
          {
            text: `${Number(config.pollMs || 5000)} ms`,
            tone: '',
          },
          {
            text: t(definition.modeKey),
            tone: '',
          },
        ],
      }
    }
    default:
      return {
        definition,
        configured: false,
        title: '-',
        description: '-',
        summary: '-',
        detail: {
          status: t('acp.statusDisabled'),
          bot: '-',
          lastPoll: '-',
          lastError: '-',
          meta: '-',
        },
        chips: [],
      }
  }
}

const MESSAGES = {
  zh: {
    'slash.title': '斜杠命令',
    'slash.loading': '正在加载命令、工具和技能…',
    'slash.empty': '没有匹配的命令、工具、Skill 或 MCP。',
    'slash.section.commands': '命令',
    'slash.section.actions': '快捷操作',
    'slash.section.skills': 'Skills',
    'slash.section.mcp': 'MCP',
    'slash.section.tools': '工具',
    'slash.action.new': '/new',
    'slash.action.newSummary': '新建一个空白会话。',
    'slash.action.history': '/history',
    'slash.action.historySummary': '打开会话历史页。',
    'slash.action.settings': '/settings',
    'slash.action.settingsSummary': '打开设置页。',
    'slash.action.provider': '/provider',
    'slash.action.providerSummary': '打开 Provider 设置。',
    'slash.action.skills': '/skills',
    'slash.action.skillsSummary': '浏览和编辑 Skills。',
    'slash.action.mcp': '/mcp',
    'slash.action.mcpSummary': '浏览和编辑 MCP 服务。',
    'slash.action.acpSummary': '打开渠道/ACP 设置。',
    'slash.action.tools': '/tools',
    'slash.action.toolsSummary': '查看当前可用工具清单。',
    'slash.action.skill': '/skill {{name}}',
    'slash.action.skillSummary': '查看 Skill 详情并打开编辑器。',
    'slash.action.mcpServer': '/mcp {{name}}',
    'slash.action.mcpServerSummary': '查看 MCP 服务详情。',
    'slash.action.tool': '/tool {{name}}',
    'slash.action.toolSummary': '查看工具说明和权限。',
    'slash.executed': '已执行 {{command}}。',
    'slash.unknown': '未知斜杠命令。',
    'session.drawerKicker': '会话概览',
    'session.drawerTitle': '当前会话摘要',
    'utility.kicker': '运行辅助',
    'utility.title': '工作区与活动',
    'composer.sending': '发送中…',
    'composer.waiting': '等待响应…',
    'composer.streaming': '输出中…',
    'message.pendingUser': '刚刚发送',
    'message.working': '工作中',
    'app.title': 'OpenCowork',
    'brand.kicker': 'OpenCoWork 智能体',
    'sidebar.newSession': '新建会话',
    'sidebar.conversations': '会话列表',
    'sidebar.refresh': '刷新会话',
    'sidebar.search': '搜索会话',
    'sidebar.searchPlaceholder': '搜索项目、标题或摘要',
    'sidebar.noMatch': '没有匹配当前筛选条件的会话。',
    'sidebar.empty': '还没有已保存的会话。',
    'menu.chat': '对话',
    'menu.history': '会话',
    'menu.schedules': '定时任务',
    'menu.assistant': '自主助手',
    'assistant.intro': '从你打开的消息、附件和网页中观察工作过程。',
    'assistant.observation': '屏幕观察',
    'assistant.start': '开始观察',
    'assistant.pause': '暂停观察',
    'assistant.rate': '本地采样',
    'assistant.second': '每秒',
    'assistant.half': '每半秒',
    'assistant.preview': '屏幕预览',
    'assistant.observations': '近期观察',
    'assistant.retention': '近期观察在本地保留 30 天，每页显示 10 条。关联到事项的关键证据可以在事项详情回查。',
    'assistant.pagination': '观察记录分页',
    'assistant.previousPage': '上一页',
    'assistant.nextPage': '下一页',
    'assistant.latestPage': '查看最新',
    'assistant.empty': '暂无记录',
    'assistant.decision': '预测与决策模型',
    'assistant.auto': '开启后台预测，使用聊天模型理解屏幕文字',
    'composer.dictate': '语音输入',
    'assistant.guideOnly': '仅引导，暂停助手办理和代发',
    'assistant.quickTriage': '重要变化提前分析，普通变化按原周期整理',
    'assistant.streamPlan': '流式规划时提前检查目标窗口',
    'assistant.backgroundControls': '后台操作支持的控件，三局通代发仍在前台',
    'assistant.escape': '连按两次 Esc 暂停观察和执行。后台操作时切回目标窗口可接管。',
    'assistant.useNative': '使用独立决策模型（提前分析开启时判断紧急程度，否则选择候选）',
    'assistant.decisionProvider': '决策模型 Provider',
    'assistant.decisionHint': '从 Provider 管理中选择已保存的模型。关闭独立决策模型时，由主模型完成判断；接口、模型和密钥统一在新建或编辑 Provider 中配置。',
    'provider.apiFormat': '接口格式',
    'provider.formatChat': 'OpenAI 兼容，可用于对话或决策',
    'provider.formatDecisions': 'Decisions 原生选项接口',
    'provider.decisionAuth': '决策接口认证方式',
    'provider.apiKeyEnv': 'API Key 环境变量',
    'provider.apiKeyEnvHint': '可直接保存 API Key，或填写运行环境中已有的密钥变量名。',
    'provider.decisionUrlHint': '填写完整决策接口地址，包括路径，例如 https://你的中转站/v1/responses。',
    'assistant.useImages': '允许按需将当前窗口裁剪图发给支持图片的模型',
    'assistant.endpointHint': '填写完整决策接口地址。中转站配置原生透传路由后，可填写其入口地址，例如 https://你的中转站/v1/responses。',
    'assistant.dailyLimit': '后台预测每日上限',
    'assistant.textProvider': '文字分析 Provider',
    'assistant.visionProvider': '图片分析 Provider',
    'assistant.skillProvider': 'Skill 整理 Provider',
    'assistant.appRules': '按应用设置上传范围',
    'assistant.appRulesHint': '每行填写 程序.exe=allow、textOnly、localOnly 或 ignore。依次表示允许、只传文字、只在本地记录和前台时跳过采集。',
    'assistant.notifications': '主窗口收起时，通知我可办理的事项和执行结果',
    'assistant.autoRun': '允许自动执行已就绪的方案，无需逐笔授权',
    'assistant.autoReplies': '允许自动代发已就绪的三局通文字回复，无需逐笔授权',
    'assistant.analyze': '预测这一步',
    'assistant.analyzeImage': '用截图预测',
    'assistant.usedImage': '已使用当前窗口截图',
    'assistant.analyzing': '正在预测…',
    'assistant.budget': '滚动 24 小时内还可自动预测 {{remaining}} 次。',
    'assistant.suggested': '建议下一步',
    'assistant.basis': '依据',
    'assistant.missing': '缺少的信息',
    'assistant.options': '当时的候选',
    'assistant.selector.chat': '聊天模型',
    'assistant.selector.chatFallback': '独立决策模型未返回有效结果，使用主模型建议',
    'assistant.selector.geminiDecisions': '决策模型',
    'assistant.selector.decisionModel': '决策模型',
    'assistant.lessons': '已确认经验',
    'assistant.addOutcome': '记录实际处理结果',
    'assistant.outcome': '你实际上怎么处理的？',
    'assistant.lesson': '这次学到什么？例如，这次是临时代班。',
    'assistant.endpoint': '完整接口地址',
    'assistant.model': '模型名',
    'assistant.auth': '认证方式',
    'assistant.keyEnv': '密钥环境变量名',
    'assistant.keyHint': '留空时，可复用同一站点的当前聊天密钥。',
    'assistant.save': '保存',
    'assistant.test': '用模拟请求测试',
    'assistant.saved': '已保存',
    'assistant.testing': '正在测试接口…',
    'assistant.testResult': '返回选项 {{choice}}，置信度 {{confidence}}，耗时 {{latency}} 毫秒。',
    'assistant.unavailable': '请从 Windows 桌面版开启屏幕观察。',
    'assistant.ocr': 'OCR 语言 {{language}}',
    'assistant.forget': '删除记录',
    'assistant.phase.paused': '已暂停',
    'assistant.phase.starting': '正在启动',
    'assistant.phase.observing': '观察中',
    'assistant.phase.waiting': '等待切换到工作窗口',
    'assistant.phase.locked': '锁屏期间暂停',
    'assistant.phase.error': '无法启动',
    'assistant.phase.captureError': '暂时无法读取屏幕',
    'menu.settings': '设置',
    'locale.switchToEnglish': 'English',
    'locale.switchToChinese': '中文',
    'locale.current.zh': '中文',
    'locale.current.en': 'English',
    'empty.title': 'OpenCowork',
    'empty.copy': '试着提个问题，或说说你想完成的任务。',
    'empty.example1': '看看这个项目，告诉我从哪里开始。',
    'empty.example2': '检查最近的代码更改，找出需要修复的问题。',
    'empty.example3': '把我的任务拆成步骤，并逐项完成。',
    'session.kicker': '当前会话',
    'session.defaultTitle': 'OpenCowork 会话',
    'session.defaultSubtitle': '从侧边栏加载已有会话，或者新建一个继续工作。',
    'session.empty': '暂无活动会话',
    'session.waiting': '等待第一轮输入',
    'session.loaded': '已从当前状态加载',
    'session.updated': '更新于 {{time}}',
    'session.title': 'OpenCowork / {{id}}',
    'session.subtitle': '继续处理当前后端会话，共有 {{count}} 条已存消息。',
    'session.copyId': '复制会话号',
    'session.new': '新建空白会话',
    'metric.messages': '消息数',
    'metric.tools': '工具块',
    'metric.tokens': '会话 Tokens',
    'metric.memory': '记忆',
    'metric.loaded': '已加载',
    'metric.notLoaded': '未加载',
    'conversation.title': '对话',
    'conversation.expandAll': '全部展开',
    'conversation.collapseAll': '全部收起',
    'common.expand': '展开',
    'common.collapse': '收起',
    'common.edit': '编辑',
    'common.inspect': '查看',
    'common.delete': '删除',
    'common.reset': '重置',
    'common.refresh': '刷新',
    'common.close': '关闭',
    'common.copy': '复制',
    'common.yes': '是',
    'common.no': '否',
    'common.updated': '更新时间',
    'common.status': '状态',
    'common.active': '当前',
    'common.saved': '已保存',
    'common.draft': '草稿',
    'workspace.title': '工作区',
    'workspace.path': '路径',
    'workspace.settings': '配置',
    'workspace.teamSync': '团队记忆同步',
    'workspace.visible': '{{count}} 个可见',
    'activity.title': '本轮活动',
    'activity.iterations': '迭代次数',
    'activity.prompt': '提示词预算',
    'activity.compacted': '是否压缩',
    'activity.events': '事件数',
    'activity.empty': '当前还没有活动事件。',
    'composer.placeholder': '描述任务，或输入 / 查看快捷操作…',
    'composer.ready': '就绪。',
    'composer.send': '发送',
    'composer.stop': '停止',
    'composer.stopping': '正在停止…',
    'composer.stopped': '已停止，已保留收到的结果。',
    'composer.stopFirst': '请先停止当前任务，再切换或删除会话。',
    'composer.shortcut': 'Enter 发送，Ctrl + Enter 换行。',
    'composer.empty': '请先输入内容。',
    'composer.calling': '正在调用当前运行时...',
    'composer.done': '完成。本轮 {{iterations}} 次迭代，提示词估算 {{tokens}}。',
    'composer.sendFailed': '发送失败。',
    'composer.newSessionReady': '新会话已准备好。',
    'composer.deletedSession': '已删除会话 {{id}}。',
    'composer.messageCopied': '消息已复制。',
    'composer.blockCopied': '代码块已复制。',
    'composer.sessionIdCopied': '会话号已复制。',
    'composer.pathCopied': '路径已复制。',
    'composer.copyFailed': '复制失败。',
    'composer.exampleApplied': '示例内容已填入输入框。',
    'composer.refreshDone': '会话列表已刷新。',
    'composer.refreshFailed': '刷新失败。',
    'history.kicker': '会话记录',
    'history.title': '已保存会话',
    'history.empty': '还没有已保存会话。开始一次对话后，这里会自动出现。',
    'history.open': '打开',
    'history.copyId': '复制 ID',
    'history.messages': '{{count}} 条消息',
    'history.searchPlaceholder': '搜索全部会话正文与归档',
    'history.today': '今天',
    'history.yesterday': '昨天',
    'history.earlier': '更早',
    'history.more': '更多操作',
    'settings.overview': '配置概览',
    'history.count': '{{visible}} / {{total}}',
    'settings.kicker': '配置中心',
    'settings.search': '搜索设置',
    'settings.back': '返回工作区',
    'memory.addNote': '新建笔记',
    'memory.addNoteList': '笔记',
    'memory.details': '文档信息',
    'settings.defaultModel': '默认模型',
    'settings.defaultChatModel': '对话默认模型',
    'settings.providerPreset': '供应商预设',
    'settings.fetchModels': '获取模型列表',
    'settings.getKey': '获取 API Key',
    'settings.languageSystem': '跟随系统',
    'settings.tab.extensions': '扩展',
    'settings.tab.advanced': '高级',
    'settings.openMemory': '打开记忆库',
    'settings.editGoals': '编辑整理规则',
    'settings.memoryHelp': '了解记忆如何工作',
    'settings.remoteChannels': '远程渠道（实验性）',
    'settings.defaultProject': '默认项目目录',
    'settings.chooseProject': '选择目录',
    'settings.navHistory': '历史',
    'settings.advancedOptions': '高级选项',
    'settings.title': '设置',
    'settings.copy': '管理模型、执行预算、工具权限、技能与记忆。',
    'settings.editApi': '编辑 API',
    'settings.pathsTitle': '项目路径',
    'settings.pathsCopy': '把最常用的配置和 Skills 路径直接放到这里，避免来回找文件。',
    'settings.configPath': '配置文件',
    'settings.skillsPath': 'Skills 目录',
    'settings.copyConfigPath': '复制配置路径',
    'settings.copySkillsDir': '复制 Skills 路径',
    'settings.newSkillShortcut': '新建 Skill',
    'settings.noPath': '暂无路径',
    'settings.tab.provider': '模型服务',
    'settings.tab.permission': '权限与执行',
    'settings.tab.skills': 'Skills',
    'settings.tab.mcp': 'MCP',
    'settings.tab.memory': '记忆',
    'settings.tab.acp': '渠道/ACP',
    'settings.tab.environment': '通用',
    'settings.overviewSkillsMeta': '项目 {{project}} / 总计 {{total}}',
    'settings.overviewMcpMeta': '已配置 {{count}} 个服务',
    'settings.overviewLocaleMeta': '点击切换语言',
    'permission.title': '工具与编辑权限',
    'permission.copy': '控制工具调用和文件编辑时的权限策略。默认推荐完全允许，减少交互打断。',
    'permission.current': '当前模式',
    'permission.save': '保存权限模式',
    'permission.saved': '权限模式已保存。',
    'permission.mode.danger': '完全允许',
    'permission.mode.workspace': '运行前确认写入',
    'permission.mode.readonly': '只读',
    'provider.title': '当前 Provider',
    'provider.copy': '当前启用的 Provider 档位。真正的新增、管理和启用在下方配置档列表里完成。',
    'provider.label': 'Provider 标签',
    'provider.apiKey': 'API Key',
    'provider.apiKeyReveal': '显示',
    'provider.apiKeyHide': '隐藏',
    'provider.apiKeyClear': '保存时清空当前 API Key',
    'provider.apiKeyStatusExisting': '已保存 API Key；留空会保持原值。',
    'provider.apiKeyStatusUpdating': '保存后会覆盖当前 API Key。',
    'provider.apiKeyStatusClearing': '保存后会清空当前 API Key。',
    'provider.apiKeyStatusNew': '保存后会写入新的 API Key。',
    'provider.baseUrlEnv': 'Base URL 环境变量',
    'provider.save': '保存 Provider',
    'provider.defaults': '使用默认值',
    'provider.saved': 'Provider 设置已保存。',
    'provider.reset': 'Provider 已恢复默认设置。',
    'provider.defaultState': '使用默认值',
    'provider.savedState': '已保存到项目',
    'provider.formNote': '模型、API Key、Base URL、超时和重试次数会随当前 Provider 档一起保存。',
    'provider.formNoteSaved': '当前 Provider 已保存到项目配置；修改后会继续覆盖项目级设置。',
    'provider.formNoteDefault': '当前 Provider 仍在使用默认值；保存后才会落到项目配置。',
    'provider.modelPlaceholder': 'claude-sonnet-4-5',
    'provider.namePlaceholder': 'openai-compatible',
    'provider.apiKeyPlaceholder': 'sk-...',
    'provider.baseUrlPlaceholder': 'https://api.openai.com/v1',
    'provider.baseUrlEnvPlaceholder': 'OPENAI_BASE_URL',
    'provider.modelHint': '填写服务商提供的模型标识，可在对话或自主助手中选择使用。',
    'provider.nameHint': '用于辨认供应商。',
    'provider.apiKeyHint': '使用供应商发给你的 API Key。',
    'provider.baseUrlHint': '填写兼容接口根地址；如果走官方默认地址，可保留默认值。',
    'provider.baseUrlEnvHint': '如果你会在不同环境之间切换地址，可以只在这里保存变量名。',
    'provider.timeoutHint': '请求超时只影响这层壳子的请求等待时间。',
    'provider.streaming': '流式输出',
    'provider.contextWindow': '上下文窗口（tokens）',
    'provider.contextWindowHint': '填写服务商公布的模型容量。留空使用项目设置。',
    'provider.outputLimit': '最大输出（tokens）',
    'provider.requestConcurrency':'服务商共享并发请求上限',
    'provider.images': '图片输入',
    'provider.imagesAuto': '未指定',
    'provider.imagesYes': '支持',
    'provider.imagesNo': '不支持',
    'provider.reasoningReplay': '接口要求回传 reasoning_content（含空值）',
    'provider.maxRetries': '临时错误重试次数',
    'provider.maxRetriesHint': '默认重试 2 次。仅重试连接失败、HTTP 408/409/429 和 5xx；已经开始输出的流不会自动重放。',
    'providerProfiles.title': '模型供应商',
    'providerProfiles.copy': '添加模型服务并管理连接。',
    'providerProfiles.new': '添加供应商',
    'providerProfiles.count': '{{visible}} / {{total}}',
    'providerProfiles.label': '配置档名称',
    'providerProfiles.labelPlaceholder': 'OpenAI 默认',
    'providerProfiles.labelHint': '用来区分不同 API 提供商和环境，推荐写清用途。',
    'providerProfiles.activate': '保存后设为当前启用',
    'providerProfiles.save': '保存配置档',
    'providerProfiles.saved': 'Provider 配置档已保存。',
    'providerProfiles.created': '创建新的 Provider 配置档。',
    'providerProfiles.editing': '正在编辑 {{name}}。',
    'providerProfiles.active': '当前启用',
    'providerProfiles.activateButton': '启用',
    'providerProfiles.activated': 'Provider 配置档已启用。',
    'providerProfiles.deleted': 'Provider 配置档已删除。',
    'providerProfiles.deleteConfirm': '确定删除 Provider 配置档 {{name}} 吗？',
    'providerProfiles.empty': '还没有 Provider 配置档。先创建一个可切换的 API 配置。',
    'providerProfiles.runtime': '配置档',
    'runtime.title': '运行时快照',
    'runtime.copy': '当前外壳环境的只读概览。',
    'locale.title': '界面语言',
    'locale.copy': '默认中文，可在中英文之间快速切换。',
    'locale.switch': '切换语言',
    'locale.current': '当前语言',
    'skills.title': 'Skill 库',
    'skills.copy': '项目级 Skill 可编辑，来自其他根目录的 Skill 保持只读。',
    'skills.new': '新建 Skill',
    'skills.empty': '还没有 Skill。你可以先创建一个项目级 Skill。',
    'skills.searchPlaceholder': '搜索 Skill 名称或描述',
    'skills.projectOnly': '只看项目级 Skill',
    'skills.count': '{{visible}} / {{total}}',
    'skills.noMatch': '当前筛选条件下没有匹配的 Skill。',
    'skills.none': '没有说明。',
    'skills.project': '项目级',
    'skills.readonly': '只读',
    'skills.created': '创建新的项目 Skill。',
    'skills.editing': '正在编辑 {{name}}。',
    'skills.readonlyNote': '{{name}} 来自其他目录，这里只能查看，不能直接改写。',
    'skills.reset': 'Skill 表单已重置。',
    'skills.saved': 'Skill 已保存。',
    'skills.deleted': 'Skill 已删除。',
    'skills.deleteConfirm': '确定删除 Skill {{name}} 吗？',
    'skill.formNote': 'Skill 内容会写入项目目录下的 `.opencowork/skills`，路径和允许工具会影响自动激活。',
    'skill.formNoteReadonly': '当前 Skill 来自外部目录，只能查看，不能直接在这个壳层里写回。',
    'skill.template': '内容模板',
    'skill.template.blank': '空白',
    'skill.template.basic': '基础技能',
    'skill.template.file': '文件处理',
    'skill.template.review': '代码审查',
    'skill.templateApply': '填入模板',
    'skill.templateConfirm': '当前内容不为空，确定用模板覆盖吗？',
    'skill.templateApplied': '模板已填入表单。',
    'skill.namePlaceholder': 'review-rust-runtime',
    'skill.nameHint': '名称会影响 slug 和文件夹名，尽量保持稳定。',
    'skill.whenHint': '这里写清楚触发时机，后续给模型展示的 listing 会优先用这段。',
    'skill.toolsHint': '逗号分隔。这里只限制 skill 暴露给子流程的工具面。',
    'skill.pathsHint': '命中文件路径后，skill 会在同一轮或下一轮自动回注到上下文。',
    'skill.contextHint': '只有需要和主会话隔离时才用 fork。',
    'skill.bodyHint': '这里保存真正写进 SKILL.md 的内容，可以直接写步骤、规则和边界。',
    'mcp.title': 'MCP 服务',
    'mcp.copy': '连接可以在对话中使用的工具服务。',
    'mcp.new': '新建服务',
    'mcp.searchPlaceholder': '搜索 MCP 名称、命令或地址',
    'mcp.count': '{{visible}} / {{total}}',
    'mcp.noMatch': '当前筛选条件下没有匹配的 MCP 服务。',
    'mcp.transport': '传输方式',
    'mcp.command': '命令',
    'mcp.args': '参数',
    'mcp.endpoint': '地址',
    'mcp.auth': '认证',
    'mcp.auth.none': '无',
    'mcp.auth.env': 'Bearer 环境变量',
    'mcp.auth.file': 'Bearer 文件',
    'mcp.tokenEnv': 'Token 环境变量',
    'mcp.tokenPath': 'Token 文件路径',
    'mcp.save': '保存 MCP',
    'mcp.empty': '还没有 MCP 服务。你可以先创建一个。',
    'mcp.none': '没有命令或地址。',
    'mcp.created': '创建新的 MCP 服务项。',
    'mcp.editing': '正在编辑 {{name}}。',
    'mcp.reset': 'MCP 表单已重置。',
    'mcp.saved': 'MCP 已保存。',
    'mcp.deleted': 'MCP 服务已删除。',
    'mcp.deleteConfirm': '确定删除 MCP 服务 {{name}} 吗？',
    'mcp.preset': '快速预设',
    'mcp.preset.blank': '空白',
    'mcp.preset.stdioNode': '本地 Node stdio',
    'mcp.preset.httpBearer': '远端 HTTP + Bearer',
    'mcp.preset.sseReadonly': '远端 SSE 只读',
    'mcp.presetApply': '应用预设',
    'mcp.presetConfirm': '当前 MCP 表单已经有内容，确定用预设覆盖吗？',
    'mcp.presetApplied': 'MCP 预设已应用。',
    'mcp.namePlaceholder': 'filesystem',
    'mcp.nameHint': '建议和服务职责一致，后续工具名会以它作为前缀或分组提示。',
    'mcp.commandHint': 'stdio 模式下填写启动命令，参数单独填在下方。',
    'mcp.argsHint': '使用逗号分隔，保存时会拆成参数数组。',
    'mcp.endpointHint': 'http / sse / ws 都走这里，填写完整服务地址。',
    'mcp.timeoutHint': '超时主要用于工具发现和调用等待，不改底层 transport 逻辑。',
    'mcp.authModeHint': '只有需要壳层代带 Bearer Token 时再配置认证方式。',
    'mcp.transportHint.stdio': 'stdio 模式使用本地命令启动服务，通常需要填写命令和参数。',
    'mcp.transportHint.network': '网络模式直接连接远端地址，通常只需要填写 Endpoint。',
    'mcp.authHint.none': '当前不附带认证信息。',
    'mcp.authHint.env': '请求时会从环境变量读取 Bearer Token。',
    'mcp.authHint.file': '请求时会从本地文件读取 Bearer Token。',
    'memory.title': '记忆管理',
    'memory.copy': '查看三层记忆的当前状态，并直接管理项目、团队和当前会话的记忆文档。',
    'memory.searchPlaceholder': '搜索记忆文档',
    'memory.scopeFilter': '范围',
    'memory.scope.all': '全部',
    'memory.scope.personal': '个人',
    'memory.remember': '记住',
    'memory.openSource': '打开来源会话',
    'memory.rememberContent': '记忆内容',
    'memory.rememberDestination': '读取方式',
    'memory.rememberNote': '项目 · 按需召回',
    'memory.rememberFixed': '项目 · 每轮加载',
    'memory.rememberPersonal': '个人 · 每轮加载',
    'memory.personalTitle': '个人主记忆',
    'memory.personalUsage': '用户确认的个人偏好，每个工作区都会加载。',
    'memory.scope.project': '项目',
    'memory.scope.team': '团队',
    'memory.scope.session': '会话',
    'memory.overviewTitle': '记忆总览',
    'memory.overviewCopy': '项目长期记忆、团队共享记忆、当前会话记忆和可召回候选都会集中显示在这里。',
    'memory.guideButton': '记忆原理',
    'memory.guideTitle': '记忆原理与用法',
    'memory.guideCopy': '先看这里，再去编辑记忆文档，会更容易理解每一类该写什么。',
    'memory.guide.projectTitle': '项目长期记忆',
    'memory.guide.projectCopy': '写长期有效的规则、关键约束、重要决定。适合一直跟着项目走的内容。',
    'memory.guide.teamTitle': '团队共享记忆',
    'memory.guide.teamCopy': '写多人协作约定、共享流程和注意事项。适合需要团队一起遵守的内容。',
    'memory.guide.sessionTitle': '当前会话记忆',
    'memory.guide.sessionCopy': '这是系统为当前会话维护的工作笔记。一般以查看和轻微修正为主，不需要当成长期文档来写。',
    'memory.guide.noteTitle': '补充记忆笔记',
    'memory.guide.noteCopy': '把某个主题拆成单独笔记，例如 API 路由、部署约束、测试要求。需要时系统会把它们召回。',
    'memory.guide.loadLabel': '加载时机',
    'memory.guide.fileLabel': '文件名',
    'memory.guide.locationLabel': '存放位置',
    'memory.guide.howToOpenLabel': '怎么看到文件',
    'memory.guide.projectLoad': '只要这个文件存在，就会在每次请求组装 prompt 时作为长期背景一起加载。',
    'memory.guide.teamLoad': '只要这个文件存在，也会在每次请求组装 prompt 时一起加载，作为团队共享背景。',
    'memory.guide.sessionLoad': '当前会话选中后会读入；后台达到阈值后会刷新 summary.md，并在后续请求里带上。当前阈值是初始化约 10k tokens，之后新增约 5k tokens 且满足更新条件时刷新。',
    'memory.guide.noteLoad': '不会每次都加载。只有当前请求和这些笔记足够相关时，系统才会把少量补充笔记召回到上下文里。',
    'memory.guide.projectFile': 'MEMORY.md',
    'memory.guide.teamFile': 'team/MEMORY.md',
    'memory.guide.sessionFile': 'summary.md',
    'memory.guide.noteFile': '自定义 .md 文件，例如 decisions/api-routing.md',
    'memory.guide.openHint': '想查看具体文件位置：先在下方按分组点选对应文档，再在右侧看完整路径，或点击“复制路径”。',
    'memory.guide.sessionPathMissing': '先选中一个会话后，这里才会出现 session-memory/summary.md 的真实路径。',
    'memory.guide.stepsTitle': '怎么用最合适',
    'memory.guide.step1': '长期规则和重要决定，优先写进“项目主记忆”。',
    'memory.guide.step2': '多人共享的约定，写进“团队共享记忆”。',
    'memory.guide.step3': '某个专题太长时，再拆成“补充记忆笔记”。',
    'memory.guide.step4': '“当前会话记忆”主要用来理解系统此刻记住了什么，不建议把它当知识库来堆内容。',
    'memory.documentsTitle': '记忆文档',
    'memory.documentsCopy': '按用途分组查看记忆文档。先看分组说明，再决定写到哪一类。',
    'memory.createScope': '新建到',
    'memory.createPath': '文件名',
    'memory.createPathPlaceholder': 'decisions/api-routing.md',
    'memory.create': '新建记忆',
    'memory.createHint': '这里新建的是补充记忆笔记，不会覆盖项目主记忆或团队主记忆入口。',
    'memory.editorTitle': '记忆编辑器',
    'memory.editorCopy': '选择左侧文档后，可以在这里查看和编辑它。',
    'memory.copyPath': '复制路径',
    'memory.scopeLabel': '范围',
    'memory.typeLabel': '记忆类型',
    'memory.usageLabel': '适合存什么',
    'memory.relativePath': '相对路径',
    'memory.filePath': '文件路径',
    'memory.editorPlaceholder': '在这里查看或编辑记忆内容',
    'memory.editorReady': '选择一个记忆文档开始查看或编辑。',
    'memory.save': '保存记忆',
    'memory.reload': '重新载入',
    'memory.loading': '正在加载记忆状态...',
    'memory.empty': '当前范围下还没有记忆文档。',
    'memory.noMatch': '没有匹配当前筛选条件的记忆文档。',
    'memory.sessionMissing': '当前没有选中的会话，会话记忆会在选择会话后出现。',
    'memory.currentSession': '当前会话记忆',
    'memory.projectEntrypoint': '项目记忆入口',
    'memory.teamEntrypoint': '团队记忆入口',
    'memory.projectNotes': '项目记忆文档',
    'memory.teamNotes': '团队记忆文档',
    'memory.relevantCandidates': '可召回候选',
    'memory.memoryReady': '项目、团队和会话记忆已接入，可在此查看来源并管理文档。',
    'memory.inFlight': '后台更新中',
    'memory.idle': '空闲',
    'memory.exists': '已存在',
    'memory.missing': '未创建',
    'memory.saved': '记忆文档已保存。',
    'memory.deleted': '记忆文档已删除。',
    'memory.created': '记忆文档已创建。',
    'memory.reloaded': '记忆文档已重新载入。',
    'memory.createPathRequired': '请先输入要创建的记忆文档路径。',
    'memory.selectFirst': '请先选择一个记忆文档。',
    'memory.deleteConfirm': '确定删除记忆文档 {{name}} 吗？',
    'memory.type.entrypoint': '入口',
    'memory.type.note': '文档',
    'memory.type.session': '会话',
    'memory.docType.projectEntry': '项目主记忆',
    'memory.docType.projectNote': '项目补充笔记',
    'memory.docType.teamEntry': '团队共享记忆',
    'memory.docType.teamNote': '团队补充笔记',
    'memory.docType.session': '当前会话记忆',
    'memory.doc.projectEntryTitle': '项目主记忆',
    'memory.doc.teamEntryTitle': '团队共享记忆',
    'memory.doc.sessionTitle': '当前会话记忆',
    'memory.doc.projectEntryUsage': '适合长期规则、关键约束、重要决定。',
    'memory.doc.projectNoteUsage': '适合某个专题的补充说明，按需被召回。',
    'memory.doc.teamEntryUsage': '适合多人共享流程、协作约定和团队注意事项。',
    'memory.doc.teamNoteUsage': '适合团队内部某个专题的共享笔记。',
    'memory.doc.sessionUsage': '系统维护的当前会话工作笔记，用来承接上下文。',
    'memory.group.projectEntryTitle': '项目主记忆',
    'memory.group.projectEntryCopy': '最重要的项目级长期记忆。优先放规则、约束和关键决定。',
    'memory.group.projectNotesTitle': '项目补充笔记',
    'memory.group.projectNotesCopy': '给项目主记忆分流的专题笔记，例如 API、测试、部署、目录约定。',
    'memory.group.teamEntryTitle': '团队共享记忆',
    'memory.group.teamEntryCopy': '团队层面的共享规则和协作约定，适合所有成员一起遵守。',
    'memory.group.teamNotesTitle': '团队补充笔记',
    'memory.group.teamNotesCopy': '团队共享记忆的专题延伸，用来存更细的共享资料。',
    'memory.group.sessionTitle': '当前会话记忆',
    'memory.group.sessionCopy': '本次会话的临时工作笔记，会随当前会话变化。',
    'memory.countSummary': '共 {{count}} 份',
    'memory.status.done': '已完成',
    'memory.status.next': '待继续',
    'memory.overview.activeSession': '当前会话',
    'memory.overview.activeSessionNone': '未选择',
    'memory.overview.projectRoot': '项目根',
    'memory.overview.teamRoot': '团队根',
    'memory.overview.sessionPath': '会话路径',
    'memory.overview.projectCount': '{{count}} 份',
    'memory.overview.teamCount': '{{count}} 份',
    'memory.overview.relevantCount': '{{count}} 份',
    'memory.overview.sessionState': '初始化 {{initialized}} / 触发 {{triggered}} / 摘要 {{summarized}} / tokens {{tokens}}',
    'drawer.kicker': '编辑器',
    'drawer.ready': '就绪。',
    'drawer.editProvider': '编辑 Provider',
    'drawer.editChannel': '编辑 {{name}}',
    'drawer.createSkill': '创建 Skill',
    'drawer.editSkill': '编辑 {{name}}',
    'drawer.createMcp': '创建 MCP 服务',
    'drawer.editMcp': '编辑 {{name}}',
    'field.model': '模型',
    'field.name': '名称',
    'field.baseUrl': 'Base URL',
    'field.timeout': '超时',
    'field.timeoutMs': '超时毫秒',
    'field.permission': '权限模式',
    'field.persisted': '持久化',
    'field.sessions': '会话数',
    'field.skills': '技能数',
    'field.description': '描述',
    'skill.when': '适用场景',
    'skill.argumentHint': '参数提示',
    'skill.allowedTools': '允许工具',
    'skill.paths': '触发路径',
    'skill.context': '执行上下文',
    'skill.version': '版本',
    'skill.agent': 'Agent',
    'skill.effort': '推理强度',
    'skill.body': '内容',
    'skill.save': '保存 Skill',
    'context.default': '默认',
    'context.current': '当前',
    'context.fork': '分叉',
    'teamMemory.notConfigured': '未配置',
    'teamMemory.error': '错误',
    'teamMemory.running': '运行中',
    'teamMemory.syncing': '同步中',
    'teamMemory.configured': '已配置',
    'teamMemory.none': '暂无活动',
    'teamMemory.stats': '拉取 {{pulled}} / 推送 {{pushed}}',
    'event.assistantOutput': '模型输出',
    'event.toolCall': '工具调用',
    'event.toolResult': '工具结果',
    'event.tokenUsage': 'Token 使用',
    'event.messageStop': '消息结束',
    'event.messageStopBody': '当前这轮输出已经结束。',
    'event.usage': '输入 {{input}} / 输出 {{output}} / 缓存读取 {{cacheRead}} / 缓存写入 {{cacheCreate}}',
    'message.user': '用户',
    'message.assistant': '助手',
    'message.system': '系统',
    'message.copy': '复制',
    'message.resume': '继续任务',
    'message.resumePrompt': '继续完成上一轮未完成的任务。先检查已保存的工具结果和当前文件状态，避免重复执行已经完成的操作。',
    'message.copyBlock': '复制块',
    'message.blocks': '{{count}} 个块',
    'message.chars': '{{count}} 字符',
    'message.lines': '{{count}} 行',
    'message.deleteSession': '删除会话',
    'message.inspectBlock': '查看',
    'message.viewerKicker': '块查看器',
    'message.viewerMeta': '{{type}} · {{chars}} 字符 · {{lines}} 行',
    'message.success': '成功',
    'message.failed': '失败',
    'message.summaryPath': '路径',
    'message.summaryCommand': '命令',
    'message.summaryQuery': '查询',
    'message.summaryPattern': '模式',
    'message.summaryEndpoint': '地址',
    'message.summaryCount': '数量',
    'message.summaryPreview': '预览',
    'message.summaryStored': '已落盘',
    'message.summaryToolInput': '工具输入参数',
    'message.summaryToolOutput': '工具结果预览',
    'confirm.deleteSession': '确定删除会话 {{id}} 吗？',
    'status.permissionFallback': '权限',
    'status.modelFallback': '模型',
    'status.providerSaved': 'provider: 已保存',
    'status.providerDefault': 'provider: 默认',
    'errors.providerNameRequired': 'Provider 名称不能为空。',
    'errors.providerProfileLabelRequired': 'Provider 配置档名称不能为空。',
    'errors.providerModelRequired': 'Provider 模型不能为空。',
    'errors.providerApiKeyEnvRequired': 'API Key 环境变量不能为空。',
    'errors.providerBaseUrlRequired': 'Base URL 不能为空。',
    'errors.skillNameRequired': 'Skill 名称不能为空。',
    'errors.skillContentRequired': 'Skill 内容不能为空。',
    'errors.mcpNameRequired': 'MCP 名称不能为空。',
    'errors.mcpCommandRequired': 'stdio 模式下必须填写命令。',
    'errors.mcpEndpointRequired': '当前传输方式必须填写 Endpoint。',
    'errors.mcpTokenEnvRequired': '当前认证方式必须填写 Token 环境变量。',
    'errors.mcpTokenPathRequired': '当前认证方式必须填写 Token 文件路径。',
    'acp.title': '渠道/ACP',
    'acp.copy': '把 Discord 配置成远程开发渠道。未绑定 ACP 时按普通助理使用；绑定后切换到独立的 Codex CLI / Claude Code CLI 会话。',
    'acp.channelsTitle': '渠道列表',
    'acp.channelsCopy': '各个远程渠道统一在这里管理。当前先支持 Discord，后面要接微信、Telegram 也会继续放在这一层。',
    'acp.channelsCount': '{{visible}} / {{total}}',
    'acp.channelDiscordName': 'Discord 渠道',
    'acp.channelDiscordCopy': '一个 Discord 机器人同时支持普通助理模式和 ACP 直连模式。',
    'acp.channelConfigured': '已配置',
    'acp.channelNotConfigured': '未配置',
    'acp.channelHybridMode': '普通助理 + ACP',
    'acp.defaultsTitle': 'ACP 默认配置',
    'acp.defaultsCopy': '这些默认项只作用于绑定后的 ACP 直连线程，不影响未绑定频道的普通助理模式。',
    'acp.sectionChannelTitle': '1. 渠道配置',
    'acp.sectionChannelCopy': '先把 Discord 接入为远程开发渠道。只完成这一步时，未绑定 ACP 的频道会按普通助理模式工作，每个频道各自保留聊天上下文。',
    'acp.sectionChannelHint': '单个机器人 Token + 单个服务器 ID 就够了。不绑定 ACP 也能直接在频道里当普通助理用；之后对某个频道执行 !oc bind codex 或 !oc bind claude，才会切到直连模式。',
    'acp.defaultCwd': '默认工作目录',
    'acp.defaultCwdPlaceholder': 'd:/你的项目',
    'acp.defaultCwdHint': '新绑定 Discord 频道时，如果没单独指定路径，就使用这里。',
    'acp.codexArgs': 'Codex CLI 参数',
    'acp.codexArgsHint': '每行一个参数。留空则使用内置的 Codex ACP 默认参数。',
    'acp.claudeArgs': 'Claude Code CLI 参数',
    'acp.claudeArgsHint': '每行一个参数。留空则使用内置的 Claude ACP 默认参数。',
    'acp.discordToken': 'Discord 机器人 Token',
    'acp.discordTokenPlaceholder': '机器人 Token',
    'acp.discordTokenHint': '这里直接填写机器人的 Token。系统会自动优先读取内置环境变量 DISCORD_BOT_TOKEN，不需要额外填写变量名。',
    'acp.discordGuildId': '服务器 ID',
    'acp.pollMs': '轮询间隔（毫秒）',
    'acp.channelType': '渠道类型',
    'acp.channelTypeHint': '当前只有 Discord，一个机器人就能同时支持普通助理模式和 ACP 直连模式。',
    'acp.channelGuildHint': '保存后会自动开始监听这个服务器下的频道和线程。',
    'acp.channelPollHint': '一般保持 5000 即可；更小会更快，但请求也会更多。',
    'acp.saveDefaults': '保存 ACP 默认配置',
    'acp.channelSave': '保存渠道配置',
    'acp.refresh': '刷新状态',
    'acp.runtimeTitle': '渠道运行状态',
    'acp.runtimeCopy': '配置完成后，Discord 会作为远程开发渠道使用：未绑定 ACP 的频道走普通助理模式，绑定后改为把普通消息转发给对应的 CLI 会话。',
    'acp.bridgeStatus': '桥接状态',
    'acp.botIdentity': '机器人身份',
    'acp.lastPoll': '最近轮询',
    'acp.lastError': '最近错误',
    'acp.noChannelsScanned': '还没有扫描到频道',
    'acp.sectionThreadTitle': '2. ACP 线程接入',
    'acp.sectionThreadCopy': 'ACP 线程用于把某个 Discord 频道切换成直连的远程编程通道。绑定后，该频道里的普通消息不再走普通助理，而是继续对应的 CLI 会话。',
    'acp.sectionThreadHint': '绑定方式有两种：1. 在 Discord 频道里发送 !oc bind codex 或 !oc bind claude；2. 在下面手动填写频道 ID 直接绑定。解绑后，该频道会回到普通助理模式。',
    'acp.manualTitle': '渠道绑定',
    'acp.manualCopy': '手动把某个 Discord 频道绑定到 ACP 线程。适合提前完成直连模式配置。',
    'acp.runtime': '运行时',
    'acp.channelId': 'Discord 频道 ID',
    'acp.channelName': 'Discord 频道名',
    'acp.channelNamePlaceholder': '远程开发',
    'acp.threadTitle': '线程标题',
    'acp.threadTitlePlaceholder': '远程 Codex 线程',
    'acp.overrideCwd': '工作目录覆盖',
    'acp.overrideCwdPlaceholder': '留空则使用默认 ACP 工作目录',
    'acp.createThread': '创建或重绑线程',
    'acp.threadsTitle': '渠道线程',
    'acp.threadsCopy': '下面每张卡片都是一个独立渠道线程，底层连接到 Codex CLI 或 Claude Code CLI。',
    'acp.statusDisabled': '未启用',
    'acp.statusRunning': '运行中',
    'acp.statusIdle': '空闲',
    'acp.statusError': '错误',
    'acp.lastPollStarted': '开始于 {{time}}',
    'acp.lastPollCompleted': '完成于 {{time}}',
    'acp.channelsMeta': '{{count}} 个频道 / {{pollMs}} ms',
    'acp.helpText': 'Discord 命令：\n{{prefix}} bind codex\n{{prefix}} bind claude\n{{prefix}} status\n{{prefix}} reset\n{{prefix}} unbind\n\n未绑定频道会走普通助理模式并保留各自上下文；绑定后，普通消息会继续对应的 CLI 线程。reset 会清空当前模式的上下文，unbind 会切回普通助理。',
    'acp.threadsEmpty': '还没有绑定任何 ACP 线程。',
    'acp.noProviderSession': '还没有 provider session',
    'acp.threadNeverRun': '这个 ACP 线程还没有执行过任何 prompt。',
    'acp.channelDrawerState': '编辑 {{name}} 配置。',
    'acp.channelDrawerNote': '这里不再单独做启用开关。保存后会根据配置自动生效：填好服务器 ID 和 Token 就开始轮询；清空其一即可停用。后续微信、Telegram 也会放在这里管理。',
    'acp.refreshDone': 'ACP 状态已刷新。',
    'acp.refreshFailed': '刷新 ACP 状态失败。',
    'acp.defaultsSaved': 'ACP 默认配置已保存。',
    'acp.channelSaved': '渠道配置已保存。',
    'acp.saveFailed': '保存 ACP 配置失败。',
    'acp.channelIdRequired': '必须填写 Discord 频道 ID。',
    'acp.threadBound': '已绑定到 Discord 频道 {{channelId}}。',
    'acp.threadCreateFailed': '创建 ACP 线程失败。',
    'acp.threadReset': 'ACP 线程 {{threadId}} 已重置。',
    'acp.threadResetFailed': '重置 ACP 线程失败。',
    'acp.threadDeleteConfirm': '确定删除 ACP 线程 “{{label}}” 吗？',
    'acp.threadDeleted': 'ACP 线程 {{threadId}} 已删除。',
    'acp.threadDeleteFailed': '删除 ACP 线程失败。',
  },
  en: {
    'slash.title': 'Slash Commands',
    'slash.loading': 'Loading commands, tools, skills, and MCP entries…',
    'slash.empty': 'No matching command, tool, skill, or MCP entry.',
    'slash.section.commands': 'Commands',
    'slash.section.actions': 'Actions',
    'slash.section.skills': 'Skills',
    'slash.section.mcp': 'MCP',
    'slash.section.tools': 'Tools',
    'slash.action.new': '/new',
    'slash.action.newSummary': 'Start a new blank session.',
    'slash.action.history': '/history',
    'slash.action.historySummary': 'Open session history.',
    'slash.action.settings': '/settings',
    'slash.action.settingsSummary': 'Open settings.',
    'slash.action.provider': '/provider',
    'slash.action.providerSummary': 'Open provider settings.',
    'slash.action.skills': '/skills',
    'slash.action.skillsSummary': 'Browse and edit skills.',
    'slash.action.mcp': '/mcp',
    'slash.action.mcpSummary': 'Browse and edit MCP servers.',
    'slash.action.acpSummary': 'Open Channel/ACP settings.',
    'slash.action.tools': '/tools',
    'slash.action.toolsSummary': 'Show the current tool manifest.',
    'slash.action.skill': '/skill {{name}}',
    'slash.action.skillSummary': 'Inspect the skill and open its editor.',
    'slash.action.mcpServer': '/mcp {{name}}',
    'slash.action.mcpServerSummary': 'Inspect an MCP server entry.',
    'slash.action.tool': '/tool {{name}}',
    'slash.action.toolSummary': 'Inspect a tool summary and permission.',
    'slash.executed': 'Executed {{command}}.',
    'slash.unknown': 'Unknown slash command.',
    'session.drawerKicker': 'Overview',
    'session.drawerTitle': 'Current Session',
    'utility.kicker': 'Runtime',
    'utility.title': 'Workspace & Activity',
    'composer.sending': 'Sending…',
    'composer.waiting': 'Waiting for a response…',
    'composer.streaming': 'Streaming…',
    'message.pendingUser': 'Just sent',
    'message.working': 'Working',
    'app.title': 'OpenCowork',
    'brand.kicker': 'OpenCoWork Agent',
    'sidebar.newSession': 'New Session',
    'sidebar.conversations': 'Conversations',
    'sidebar.refresh': 'Refresh sessions',
    'sidebar.search': 'Search sessions',
    'sidebar.searchPlaceholder': 'Search projects or chats',
    'sidebar.noMatch': 'No sessions match the current filter.',
    'sidebar.empty': 'No saved sessions yet.',
    'menu.chat': 'Chat',
    'menu.history': 'Sessions',
    'menu.schedules': 'Scheduled tasks',
    'menu.assistant': 'Assistant',
    'assistant.intro': 'Observe your work as you open messages, attachments and webpages.',
    'assistant.observation': 'Screen observation',
    'assistant.start': 'Start observing',
    'assistant.pause': 'Pause observation',
    'assistant.rate': 'Local sampling',
    'assistant.second': 'Every second',
    'assistant.half': 'Every half second',
    'assistant.preview': 'Screen preview',
    'assistant.observations': 'Recent observations',
    'assistant.retention': 'Recent observations are kept locally for 30 days, with 10 per page. Case evidence is available in the case details.',
    'assistant.pagination': 'Observation history pages',
    'assistant.previousPage': 'Previous',
    'assistant.nextPage': 'Next',
    'assistant.latestPage': 'View latest',
    'assistant.empty': 'No observations yet',
    'assistant.decision': 'Predictions and decision model',
    'assistant.auto': 'Use the chat model to predict next steps in the background',
    'composer.dictate': 'Dictate',
    'assistant.guideOnly': 'Guide only. Pause automatic and approved actions and replies.',
    'assistant.quickTriage': 'Analyze important changes early and keep routine updates on schedule',
    'assistant.streamPlan': 'Inspect the target while the plan streams',
    'assistant.backgroundControls': 'Use background controls when available. Send Sanjutong replies in the foreground.',
    'assistant.escape': 'Press Esc twice to pause observation and actions. Return to the target to take over.',
    'assistant.useNative': 'Use a separate decision model for early triage when enabled, otherwise for action selection',
    'assistant.decisionProvider': 'Decision model Provider',
    'assistant.decisionHint': 'Choose a saved Provider. When disabled, the main model makes the decision. Configure endpoints, models, and credentials in the Provider editor.',
    'provider.apiFormat': 'API format',
    'provider.formatChat': 'OpenAI-compatible, for chat or decisions',
    'provider.formatDecisions': 'Native Decisions options API',
    'provider.decisionAuth': 'Decision API authentication',
    'provider.apiKeyEnv': 'API Key environment variable',
    'provider.apiKeyEnvHint': 'Save an API Key directly or enter the name of an existing key environment variable.',
    'provider.decisionUrlHint': 'Enter the complete decision endpoint, including its path, such as https://your-relay/v1/responses.',
    'assistant.useImages': 'Allow the vision model to receive a crop of the current window when needed',
    'assistant.endpointHint': 'Enter the full Decisions endpoint. When your relay has a native passthrough route, enter its full URL, such as https://your-relay/v1/responses.',
    'assistant.dailyLimit': 'Daily background prediction limit',
    'assistant.textProvider': 'Text analysis Provider',
    'assistant.visionProvider': 'Vision analysis Provider',
    'assistant.skillProvider': 'Skill drafting Provider',
    'assistant.appRules': 'Upload rules by application',
    'assistant.appRulesHint': 'Enter one executable.exe=allow, textOnly, localOnly, or ignore rule per line. Ignore skips capture when the app is in front.',
    'assistant.notifications': 'Notify me about ready cases and results while the window is hidden',
    'assistant.autoRun': 'Allow execution of ready plans without approving each case',
    'assistant.autoReplies': 'Allow sending ready Sanjutong replies without approving each one',
    'assistant.analyze': 'Predict next step',
    'assistant.analyzeImage': 'Predict from screenshot',
    'assistant.usedImage': 'Used a screenshot of the current window',
    'assistant.analyzing': 'Analyzing…',
    'assistant.budget': '{{remaining}} automatic predictions remaining in the rolling 24-hour window.',
    'assistant.suggested': 'Suggested next step',
    'assistant.basis': 'Evidence',
    'assistant.missing': 'Missing information',
    'assistant.options': 'Options at the time',
    'assistant.selector.chat': 'Chat model',
    'assistant.selector.chatFallback': 'Decision model unavailable, using the main model suggestion',
    'assistant.selector.geminiDecisions': 'Decision model',
    'assistant.selector.decisionModel': 'Decision model',
    'assistant.lessons': 'Confirmed lessons',
    'assistant.addOutcome': 'Record what happened',
    'assistant.outcome': 'What did you do?',
    'assistant.lesson': 'What should the assistant remember? Include exceptions if relevant.',
    'assistant.endpoint': 'Full endpoint URL',
    'assistant.model': 'Model name',
    'assistant.auth': 'Authentication',
    'assistant.keyEnv': 'API key environment variable',
    'assistant.keyHint': 'Leave blank to reuse the active chat key on the same origin.',
    'assistant.save': 'Save',
    'assistant.test': 'Test with a sample request',
    'assistant.saved': 'Saved',
    'assistant.testing': 'Testing the endpoint…',
    'assistant.testResult': 'Selected {{choice}} with {{confidence}} confidence in {{latency}} ms.',
    'assistant.unavailable': 'Start the Windows desktop app to observe your screen.',
    'assistant.ocr': 'OCR language {{language}}',
    'assistant.forget': 'Delete observation',
    'assistant.phase.paused': 'Paused',
    'assistant.phase.starting': 'Starting',
    'assistant.phase.observing': 'Observing',
    'assistant.phase.waiting': 'Waiting for a work window',
    'assistant.phase.locked': 'Paused while locked',
    'assistant.phase.error': 'Unable to start',
    'assistant.phase.captureError': 'Screen temporarily unavailable',
    'menu.settings': 'Settings',
    'locale.switchToEnglish': 'English',
    'locale.switchToChinese': '中文',
    'locale.current.zh': 'Chinese',
    'locale.current.en': 'English',
    'empty.title': 'OpenCowork',
    'empty.copy': 'Ask a question or describe the task you have in mind.',
    'empty.example1': 'Explore this project and suggest where to start.',
    'empty.example2': 'Review recent changes and find issues to fix.',
    'empty.example3': 'Break my task into steps and work through them.',
    'session.kicker': 'Session',
    'session.defaultTitle': 'OpenCowork Session',
    'session.defaultSubtitle': 'Load an existing session from the sidebar or start a new one.',
    'session.empty': 'No active session',
    'session.waiting': 'Waiting for first turn',
    'session.loaded': 'Loaded from current state',
    'session.updated': 'Updated {{time}}',
    'session.title': 'OpenCowork / {{id}}',
    'session.subtitle': 'Continue the same backend session with {{count}} stored messages.',
    'session.copyId': 'Copy Session ID',
    'session.new': 'New Blank Session',
    'metric.messages': 'Messages',
    'metric.tools': 'Tool Blocks',
    'metric.tokens': 'Session Tokens',
    'metric.memory': 'Memory',
    'metric.loaded': 'Loaded',
    'metric.notLoaded': 'Not loaded',
    'conversation.title': 'Conversation',
    'conversation.expandAll': 'Expand All',
    'conversation.collapseAll': 'Collapse All',
    'common.expand': 'Expand',
    'common.collapse': 'Collapse',
    'common.edit': 'Edit',
    'common.inspect': 'Inspect',
    'common.delete': 'Delete',
    'common.reset': 'Reset',
    'common.refresh': 'Refresh',
    'common.close': 'Close',
    'common.copy': 'Copy',
    'common.yes': 'Yes',
    'common.no': 'No',
    'common.updated': 'Updated',
    'common.status': 'Status',
    'common.active': 'Active',
    'common.saved': 'Saved',
    'common.draft': 'Draft',
    'workspace.title': 'Workspace',
    'workspace.path': 'Path',
    'workspace.settings': 'Settings',
    'workspace.teamSync': 'Team Sync',
    'workspace.visible': '{{count}} visible',
    'activity.title': 'Turn Activity',
    'activity.iterations': 'Iterations',
    'activity.prompt': 'Prompt Budget',
    'activity.compacted': 'Compacted',
    'activity.events': 'Events',
    'activity.empty': 'No turn activity yet.',
    'composer.placeholder': 'Describe a task, or type / for shortcuts…',
    'composer.ready': 'Ready.',
    'composer.send': 'Send',
    'composer.stop': 'Stop',
    'composer.stopping': 'Stopping…',
    'composer.stopped': 'Stopped. Received results have been saved.',
    'composer.stopFirst': 'Stop the current turn before switching or deleting sessions.',
    'composer.shortcut': 'Enter sends, Ctrl + Enter adds a new line.',
    'composer.empty': 'Enter some input first.',
    'composer.calling': 'Calling the existing runtime...',
    'composer.done': 'Done. {{iterations}} iteration(s), prompt estimate {{tokens}}.',
    'composer.sendFailed': 'Send failed.',
    'composer.newSessionReady': 'New session ready.',
    'composer.deletedSession': 'Deleted session {{id}}.',
    'composer.messageCopied': 'Message copied.',
    'composer.blockCopied': 'Block copied.',
    'composer.sessionIdCopied': 'Session ID copied.',
    'composer.pathCopied': 'Path copied.',
    'composer.copyFailed': 'Copy failed.',
    'composer.exampleApplied': 'Example copied to input.',
    'composer.refreshDone': 'Session list refreshed.',
    'composer.refreshFailed': 'Refreshing failed.',
    'history.kicker': 'Sessions',
    'history.title': 'Saved Sessions',
    'history.empty': 'No saved sessions yet. Start a conversation and it will appear here.',
    'history.open': 'Open',
    'history.copyId': 'Copy ID',
    'history.messages': '{{count}} messages',
    'history.searchPlaceholder': 'Search all messages and archives',
    'history.today': 'Today',
    'history.yesterday': 'Yesterday',
    'history.earlier': 'Earlier',
    'history.more': 'More actions',
    'settings.overview': 'Configuration overview',
    'history.count': '{{visible}} / {{total}}',
    'settings.kicker': 'Configuration',
    'settings.search': 'Search settings',
    'settings.back': 'Back to workspace',
    'memory.addNote': 'New note',
    'memory.addNoteList': 'Notes',
    'memory.details': 'Document details',
    'settings.defaultModel': 'Default model',
    'settings.defaultChatModel': 'Default chat model',
    'settings.providerPreset': 'Provider preset',
    'settings.fetchModels': 'List models',
    'settings.getKey': 'Get an API key',
    'settings.languageSystem': 'System default',
    'settings.tab.extensions': 'Extensions',
    'settings.tab.advanced': 'Advanced',
    'settings.openMemory': 'Open memory library',
    'settings.editGoals': 'Edit organization goals',
    'settings.memoryHelp': 'How memory works',
    'settings.remoteChannels': 'Remote channels (experimental)',
    'settings.defaultProject': 'Default project directory',
    'settings.chooseProject': 'Choose directory',
    'settings.navHistory': 'History',
    'settings.advancedOptions': 'Advanced options',
    'settings.title': 'Settings',
    'settings.copy': 'Manage models, execution budgets, tool permissions, skills and memories.',
    'settings.editApi': 'Edit API',
    'settings.pathsTitle': 'Project Paths',
    'settings.pathsCopy': 'Keep the most-used config and skill paths here so you do not have to hunt for them.',
    'settings.configPath': 'Config File',
    'settings.skillsPath': 'Skills Directory',
    'settings.copyConfigPath': 'Copy Config Path',
    'settings.copySkillsDir': 'Copy Skills Path',
    'settings.newSkillShortcut': 'New Skill',
    'settings.noPath': 'No path yet',
    'settings.tab.provider': 'Models',
    'settings.tab.permission': 'Permissions & execution',
    'settings.tab.skills': 'Skills',
    'settings.tab.mcp': 'MCP',
    'settings.tab.memory': 'Memory',
    'settings.tab.acp': 'Channel/ACP',
    'settings.tab.environment': 'General',
    'acp.title': 'Channel/ACP',
    'acp.copy': 'Configure Discord as a remote development channel. Unbound channels stay in normal assistant mode; bound channels switch into isolated Codex CLI or Claude Code CLI sessions.',
    'acp.channelsTitle': 'Channel List',
    'acp.channelsCopy': 'Manage every remote channel from one place. Discord is first; WeChat, Telegram, and other channel types can be added here later.',
    'acp.channelsCount': '{{visible}} / {{total}}',
    'acp.channelDiscordName': 'Discord Channel',
    'acp.channelDiscordCopy': 'One Discord bot can serve both normal assistant mode and direct ACP mode.',
    'acp.channelConfigured': 'Configured',
    'acp.channelNotConfigured': 'Not Configured',
    'acp.channelHybridMode': 'Assistant + ACP',
    'acp.defaultsTitle': 'ACP Defaults',
    'acp.defaultsCopy': 'These defaults only affect bound ACP direct threads and do not change the normal assistant flow in unbound channels.',
    'acp.sectionChannelTitle': '1. Channel Setup',
    'acp.sectionChannelCopy': 'First connect Discord as a remote development channel. With only this step, unbound channels work in normal assistant mode and each channel keeps its own chat context.',
    'acp.sectionChannelHint': 'One bot token plus one server ID is enough. You can use Discord as a normal assistant channel without ACP, then run !oc bind codex or !oc bind claude in a specific channel when you want direct mode.',
    'acp.defaultCwd': 'Default Working Directory',
    'acp.defaultCwdPlaceholder': 'd:/your/project',
    'acp.defaultCwdHint': 'Used when a newly bound Discord channel does not provide an explicit path.',
    'acp.codexArgs': 'Codex CLI Args',
    'acp.codexArgsHint': 'One argument per line. Leave empty to use the built-in Codex ACP defaults.',
    'acp.claudeArgs': 'Claude Code CLI Args',
    'acp.claudeArgsHint': 'One argument per line. Leave empty to use the built-in Claude ACP defaults.',
    'acp.discordToken': 'Discord Bot Token',
    'acp.discordTokenPlaceholder': 'Bot token',
    'acp.discordTokenHint': 'Paste the bot token directly here. The app automatically checks the built-in DISCORD_BOT_TOKEN environment variable first, so no extra env var field is needed.',
    'acp.discordGuildId': 'Server ID',
    'acp.pollMs': 'Poll Interval (ms)',
    'acp.channelType': 'Channel Type',
    'acp.channelTypeHint': 'Discord is the only channel today, and one bot is enough for both normal assistant mode and direct ACP mode.',
    'acp.channelGuildHint': 'After saving, the bridge starts monitoring channels and threads in this server automatically.',
    'acp.channelPollHint': '5000 ms is usually enough. Lower values respond faster but create more requests.',
    'acp.saveDefaults': 'Save ACP Defaults',
    'acp.channelSave': 'Save Channel Settings',
    'acp.refresh': 'Refresh Status',
    'acp.runtimeTitle': 'Channel Runtime',
    'acp.runtimeCopy': 'Once configured, Discord acts as a remote development channel: unbound channels use normal assistant mode, and bound channels forward plain messages into the linked CLI session.',
    'acp.bridgeStatus': 'Bridge Status',
    'acp.botIdentity': 'Bot Identity',
    'acp.lastPoll': 'Last Poll',
    'acp.lastError': 'Last Error',
    'acp.noChannelsScanned': 'No channels scanned yet',
    'acp.sectionThreadTitle': '2. ACP Thread Binding',
    'acp.sectionThreadCopy': 'ACP binding switches a Discord channel into direct remote coding mode. After binding, plain messages no longer use the normal assistant flow and instead continue the linked CLI session.',
    'acp.sectionThreadHint': 'There are two binding methods: 1. send !oc bind codex or !oc bind claude inside the Discord channel; 2. bind it manually below with the channel ID. After unbinding, the channel returns to normal assistant mode.',
    'acp.manualTitle': 'Channel Binding',
    'acp.manualCopy': 'Bind a Discord channel to an ACP thread manually. Useful when you want direct mode ready before the first bot command arrives.',
    'acp.runtime': 'Runtime',
    'acp.channelId': 'Discord Channel ID',
    'acp.channelName': 'Discord Channel Name',
    'acp.channelNamePlaceholder': 'remote-dev',
    'acp.threadTitle': 'Thread Title',
    'acp.threadTitlePlaceholder': 'Remote Codex Thread',
    'acp.overrideCwd': 'Working Directory Override',
    'acp.overrideCwdPlaceholder': 'Leave empty to use the default ACP working directory',
    'acp.createThread': 'Create or Rebind Thread',
    'acp.threadsTitle': 'Channel Threads',
    'acp.threadsCopy': 'Each card below is an isolated channel thread backed by either Codex CLI or Claude Code CLI.',
    'acp.statusDisabled': 'Disabled',
    'acp.statusRunning': 'Running',
    'acp.statusIdle': 'Idle',
    'acp.statusError': 'Error',
    'acp.lastPollStarted': 'Started {{time}}',
    'acp.lastPollCompleted': 'Completed {{time}}',
    'acp.channelsMeta': '{{count}} channels / {{pollMs}} ms',
    'acp.helpText': 'Discord commands:\n{{prefix}} bind codex\n{{prefix}} bind claude\n{{prefix}} status\n{{prefix}} reset\n{{prefix}} unbind\n\nUnbound channels stay in normal assistant mode and keep their own context. After binding, plain messages continue the linked CLI thread. reset clears the current mode context, and unbind switches the channel back to normal assistant mode.',
    'acp.threadsEmpty': 'No Channel/ACP threads are bound yet.',
    'acp.noProviderSession': 'no provider session yet',
    'acp.threadNeverRun': 'This Channel/ACP thread has not run any prompts yet.',
    'acp.channelDrawerState': 'Editing {{name}} settings.',
    'acp.channelDrawerNote': 'There is no separate enable switch anymore. Save is enough: once the server ID and token are present, polling starts automatically; clear either field to disable it. Future channel types such as WeChat or Telegram will live here too.',
    'acp.refreshDone': 'Channel/ACP status refreshed.',
    'acp.refreshFailed': 'Failed to refresh Channel/ACP status.',
    'acp.defaultsSaved': 'ACP defaults saved.',
    'acp.channelSaved': 'Channel settings saved.',
    'acp.saveFailed': 'Failed to save Channel/ACP settings.',
    'acp.channelIdRequired': 'Discord channel id is required.',
    'acp.threadBound': 'Bound to Discord channel {{channelId}}.',
    'acp.threadCreateFailed': 'Failed to create Channel/ACP thread.',
    'acp.threadReset': 'Channel/ACP thread {{threadId}} reset.',
    'acp.threadResetFailed': 'Failed to reset Channel/ACP thread.',
    'acp.threadDeleteConfirm': 'Delete Channel/ACP thread "{{label}}"?',
    'acp.threadDeleted': 'Channel/ACP thread {{threadId}} deleted.',
    'acp.threadDeleteFailed': 'Failed to delete Channel/ACP thread.',
    'settings.overviewSkillsMeta': 'Project {{project}} / Total {{total}}',
    'settings.overviewMcpMeta': '{{count}} configured',
    'settings.overviewLocaleMeta': 'Click to switch language',
    'permission.title': 'Tool and Edit Permissions',
    'permission.copy': 'Controls permission strategy for tool calls and file edits. Full access is recommended by default to reduce interruptions.',
    'permission.current': 'Current Mode',
    'permission.save': 'Save Permission Mode',
    'permission.saved': 'Permission mode saved.',
    'permission.mode.danger': 'Full Access',
    'permission.mode.workspace': 'Ask Before Write',
    'permission.mode.readonly': 'Read Only',
    'provider.title': 'Current Provider',
    'provider.copy': 'This shows the currently active provider profile. Create, manage, and switch profiles in the list below.',
    'provider.label': 'Provider Label',
    'provider.apiKey': 'API Key',
    'provider.apiKeyReveal': 'Show',
    'provider.apiKeyHide': 'Hide',
    'provider.apiKeyClear': 'Clear saved API key on save',
    'provider.apiKeyStatusExisting': 'An API key is already saved. Leave this blank to keep it unchanged.',
    'provider.apiKeyStatusUpdating': 'Saving will replace the current API key.',
    'provider.apiKeyStatusClearing': 'Saving will clear the current API key.',
    'provider.apiKeyStatusNew': 'Saving will store a new API key.',
    'provider.baseUrlEnv': 'Base URL Env',
    'provider.save': 'Save Provider',
    'provider.defaults': 'Use Defaults',
    'provider.saved': 'Provider settings saved.',
    'provider.reset': 'Provider settings reset to defaults.',
    'provider.defaultState': 'Using defaults',
    'provider.savedState': 'Saved in project',
    'provider.formNote': 'Model, API key, Base URL, timeout, and retries are saved with the current provider profile.',
    'provider.formNoteSaved': 'This provider is already saved in the project config; changes here will overwrite the project-level entry.',
    'provider.formNoteDefault': 'This provider is still using defaults; it will only be written after you save it.',
    'provider.modelPlaceholder': 'claude-sonnet-4-5',
    'provider.namePlaceholder': 'openai-compatible',
    'provider.apiKeyPlaceholder': 'sk-...',
    'provider.baseUrlPlaceholder': 'https://api.openai.com/v1',
    'provider.baseUrlEnvPlaceholder': 'OPENAI_BASE_URL',
    'provider.modelHint': 'Enter the model ID supplied by the service. Select this Provider in chat or the autonomous assistant.',
    'provider.nameHint': 'Identify this provider.',
    'provider.apiKeyHint': 'Use the API key issued by your provider.',
    'provider.baseUrlHint': 'Use the compatible API root. Keep the default if you rely on the standard host.',
    'provider.baseUrlEnvHint': 'If you switch endpoints by environment, keep only the variable name here.',
    'provider.timeoutHint': 'Timeout only affects request waiting on this shell layer.',
    'provider.streaming': 'Stream responses',
    'provider.contextWindow': 'Context window (tokens)',
    'provider.contextWindowHint': 'Use the model capacity published by your provider. Leave blank to use project settings.',
    'provider.outputLimit': 'Maximum output (tokens)',
    'provider.requestConcurrency':'Shared provider request limit',
    'provider.images': 'Image input',
    'provider.imagesAuto': 'Unspecified',
    'provider.imagesYes': 'Supported',
    'provider.imagesNo': 'Unsupported',
    'provider.reasoningReplay': 'API requires reasoning_content replay, including empty values',
    'provider.maxRetries': 'Transient error retries',
    'provider.maxRetriesHint': 'Defaults to 2 retries. Only connection failures and HTTP 408/409/429/5xx are retried; a stream that already started is never replayed.',
    'providerProfiles.title': 'Providers',
    'providerProfiles.copy': 'Manage your model connections.',
    'providerProfiles.new': 'Add provider',
    'providerProfiles.count': '{{visible}} / {{total}}',
    'providerProfiles.label': 'Profile Label',
    'providerProfiles.labelPlaceholder': 'OpenAI Default',
    'providerProfiles.labelHint': 'Use a clear label so different providers or environments stay easy to distinguish.',
    'providerProfiles.activate': 'Set as active after saving',
    'providerProfiles.save': 'Save Profile',
    'providerProfiles.saved': 'Provider profile saved.',
    'providerProfiles.created': 'Create a new provider profile.',
    'providerProfiles.editing': 'Editing {{name}}.',
    'providerProfiles.active': 'Active',
    'providerProfiles.activateButton': 'Activate',
    'providerProfiles.activated': 'Provider profile activated.',
    'providerProfiles.deleted': 'Provider profile deleted.',
    'providerProfiles.deleteConfirm': 'Delete provider profile {{name}}?',
    'providerProfiles.empty': 'No provider profiles yet. Create one first.',
    'providerProfiles.runtime': 'profile',
    'runtime.title': 'Runtime Snapshot',
    'runtime.copy': 'Read-only context around the current shell environment.',
    'locale.title': 'Interface Language',
    'locale.copy': 'Chinese by default, with quick switching between Chinese and English.',
    'locale.switch': 'Switch Language',
    'locale.current': 'Current Language',
    'skills.title': 'Skill Library',
    'skills.copy': 'Project skills are editable. Skills from other roots stay read-only.',
    'skills.new': 'New Skill',
    'skills.empty': 'No skills yet. Create a project skill first.',
    'skills.searchPlaceholder': 'Search skill name or description',
    'skills.projectOnly': 'Project skills only',
    'skills.count': '{{visible}} / {{total}}',
    'skills.noMatch': 'No skills match the current filter.',
    'skills.none': 'No description.',
    'skills.project': 'project',
    'skills.readonly': 'readonly',
    'skills.created': 'Create a new project skill.',
    'skills.editing': 'Editing {{name}}.',
    'skills.readonlyNote': '{{name}} is discovered from another root and is read-only here.',
    'skills.reset': 'Skill form reset.',
    'skills.saved': 'Skill saved.',
    'skills.deleted': 'Skill deleted.',
    'skills.deleteConfirm': 'Delete skill {{name}}?',
    'skill.formNote': 'Skill content is written to `.opencowork/skills`, and paths / allowed tools affect automatic activation.',
    'skill.formNoteReadonly': 'This skill comes from another root and can only be inspected from this shell.',
    'skill.template': 'Content Template',
    'skill.template.blank': 'Blank',
    'skill.template.basic': 'Basic Skill',
    'skill.template.file': 'File Workflow',
    'skill.template.review': 'Code Review',
    'skill.templateApply': 'Apply Template',
    'skill.templateConfirm': 'The current content is not empty. Replace it with the selected template?',
    'skill.templateApplied': 'Template applied to the form.',
    'skill.namePlaceholder': 'review-rust-runtime',
    'skill.nameHint': 'The name affects the slug and folder path, so keep it stable when possible.',
    'skill.whenHint': 'Describe the trigger moment clearly; the model-facing listing will rely on this first.',
    'skill.toolsHint': 'Comma separated. This limits the tool surface exposed through the skill path.',
    'skill.pathsHint': 'When touched files match these paths, the skill can be injected in the same or next turn.',
    'skill.contextHint': 'Use fork only when the skill truly needs to isolate from the main session.',
    'skill.bodyHint': 'This becomes the actual SKILL.md body, so keep steps, rules, and boundaries explicit.',
    'mcp.title': 'MCP Servers',
    'mcp.copy': 'Connect tools to use in chats.',
    'mcp.new': 'New Server',
    'mcp.searchPlaceholder': 'Search MCP name, command, or endpoint',
    'mcp.count': '{{visible}} / {{total}}',
    'mcp.noMatch': 'No MCP servers match the current filter.',
    'mcp.transport': 'Transport',
    'mcp.command': 'Command',
    'mcp.args': 'Args',
    'mcp.endpoint': 'Endpoint',
    'mcp.auth': 'Auth',
    'mcp.auth.none': 'none',
    'mcp.auth.env': 'bearer env',
    'mcp.auth.file': 'bearer file',
    'mcp.tokenEnv': 'Token Env',
    'mcp.tokenPath': 'Token Path',
    'mcp.save': 'Save MCP',
    'mcp.empty': 'No MCP servers yet. Create one first.',
    'mcp.none': 'No command or endpoint.',
    'mcp.created': 'Create a new MCP server entry.',
    'mcp.editing': 'Editing {{name}}.',
    'mcp.reset': 'MCP form reset.',
    'mcp.saved': 'MCP saved.',
    'mcp.deleted': 'MCP server deleted.',
    'mcp.deleteConfirm': 'Delete MCP server {{name}}?',
    'mcp.preset': 'Quick Preset',
    'mcp.preset.blank': 'Blank',
    'mcp.preset.stdioNode': 'Local Node stdio',
    'mcp.preset.httpBearer': 'Remote HTTP + Bearer',
    'mcp.preset.sseReadonly': 'Remote SSE Read-only',
    'mcp.presetApply': 'Apply Preset',
    'mcp.presetConfirm': 'The current MCP form already has content. Replace it with the selected preset?',
    'mcp.presetApplied': 'MCP preset applied.',
    'mcp.namePlaceholder': 'filesystem',
    'mcp.nameHint': 'Use a stable service-oriented name; later tool discovery will group around it.',
    'mcp.commandHint': 'Fill this only for stdio transport; args stay in the next field.',
    'mcp.argsHint': 'Comma separated values that are persisted as an argument array.',
    'mcp.endpointHint': 'http / sse / ws all use this field for the full remote endpoint.',
    'mcp.timeoutHint': 'Timeout mainly affects tool discovery and call waiting on the shell layer.',
    'mcp.authModeHint': 'Configure auth only when the shell should attach a Bearer token on your behalf.',
    'mcp.transportHint.stdio': 'stdio mode launches a local command and usually needs command plus args.',
    'mcp.transportHint.network': 'Network mode connects to a remote endpoint and usually only needs Endpoint.',
    'mcp.authHint.none': 'No auth data will be attached.',
    'mcp.authHint.env': 'Bearer token will be read from an environment variable.',
    'mcp.authHint.file': 'Bearer token will be read from a local file.',
    'memory.title': 'Memory',
    'memory.copy': 'Inspect the current three-layer memory state and manage project, team, and current-session memory documents.',
    'memory.searchPlaceholder': 'Search memory documents',
    'memory.scopeFilter': 'Scope',
    'memory.scope.all': 'All',
    'memory.scope.personal': 'Personal',
    'memory.remember': 'Remember',
    'memory.openSource': 'Open source conversation',
    'memory.rememberContent': 'Memory text',
    'memory.rememberDestination': 'When to load',
    'memory.rememberNote': 'Project · Recalled when relevant',
    'memory.rememberFixed': 'Project · Loaded each turn',
    'memory.rememberPersonal': 'Personal · Loaded each turn',
    'memory.personalTitle': 'Personal Memory',
    'memory.personalUsage': 'User-confirmed preferences loaded across workspaces.',
    'memory.scope.project': 'Project',
    'memory.scope.team': 'Team',
    'memory.scope.session': 'Session',
    'memory.overviewTitle': 'Memory Overview',
    'memory.overviewCopy': 'Project-long memory, team-shared memory, current session memory, and recall candidates are summarized here.',
    'memory.guideButton': 'Memory Guide',
    'memory.guideTitle': 'Memory Model & Usage',
    'memory.guideCopy': 'Read this first, then edit memory documents. It explains what each memory layer is for.',
    'memory.guide.projectTitle': 'Project-long memory',
    'memory.guide.projectCopy': 'Store durable rules, hard constraints, and major decisions that should stay with the project.',
    'memory.guide.teamTitle': 'Team-shared memory',
    'memory.guide.teamCopy': 'Store shared team conventions, workflows, and coordination notes that multiple people should follow.',
    'memory.guide.sessionTitle': 'Current session memory',
    'memory.guide.sessionCopy': 'This is the working note maintained for the active session. It is usually for inspection and light correction, not a long-term knowledge base.',
    'memory.guide.noteTitle': 'Supplemental memory notes',
    'memory.guide.noteCopy': 'Break specific topics into standalone notes such as API routing, deployment constraints, or testing requirements. These are recalled when useful.',
    'memory.guide.loadLabel': 'Load Timing',
    'memory.guide.fileLabel': 'File Name',
    'memory.guide.locationLabel': 'Location',
    'memory.guide.howToOpenLabel': 'How to inspect it',
    'memory.guide.projectLoad': 'If this file exists, it is loaded into prompt assembly on every request as durable background context.',
    'memory.guide.teamLoad': 'If this file exists, it is also loaded on every request as shared team background context.',
    'memory.guide.sessionLoad': 'It is read after an active session is selected; summary.md is refreshed in the background after thresholds are met and then carried into later requests. The current thresholds are about 10k tokens to initialize, then about 5k new tokens plus update conditions before refresh.',
    'memory.guide.noteLoad': 'These are not loaded every time. Only a small set of relevant notes is recalled when the current request clearly matches them.',
    'memory.guide.projectFile': 'MEMORY.md',
    'memory.guide.teamFile': 'team/MEMORY.md',
    'memory.guide.sessionFile': 'summary.md',
    'memory.guide.noteFile': 'Custom .md files such as decisions/api-routing.md',
    'memory.guide.openHint': 'To inspect the real file location, select a document in the grouped list below, then read the full path on the right or use “Copy Path.”',
    'memory.guide.sessionPathMissing': 'Select an active session first to see the real session-memory/summary.md path.',
    'memory.guide.stepsTitle': 'Best way to use it',
    'memory.guide.step1': 'Put durable rules and major decisions in the project primary memory first.',
    'memory.guide.step2': 'Put team-wide conventions in team shared memory.',
    'memory.guide.step3': 'When one topic gets too large, split it into supplemental memory notes.',
    'memory.guide.step4': 'Treat current session memory as a working note that helps the runtime carry context, not as a place to dump long-term docs.',
    'memory.documentsTitle': 'Memory Documents',
    'memory.documentsCopy': 'Documents are grouped by purpose so it is obvious where each note belongs.',
    'memory.createScope': 'Create In',
    'memory.createPath': 'File Name',
    'memory.createPathPlaceholder': 'decisions/api-routing.md',
    'memory.create': 'New Memory',
    'memory.createHint': 'This creates a supplemental memory note and will not replace the primary project or team memory entrypoint.',
    'memory.editorTitle': 'Memory Editor',
    'memory.editorCopy': 'Select a memory document on the left to inspect or edit it here.',
    'memory.copyPath': 'Copy Path',
    'memory.scopeLabel': 'Scope',
    'memory.typeLabel': 'Memory Type',
    'memory.usageLabel': 'Best For',
    'memory.relativePath': 'Relative Path',
    'memory.filePath': 'File Path',
    'memory.editorPlaceholder': 'View or edit the memory content here',
    'memory.editorReady': 'Select a memory document to inspect or edit it.',
    'memory.save': 'Save Memory',
    'memory.reload': 'Reload',
    'memory.loading': 'Loading memory state...',
    'memory.empty': 'No memory documents exist for the current scope.',
    'memory.noMatch': 'No memory documents match the current filter.',
    'memory.sessionMissing': 'No active session is selected yet, so session memory will appear after you load a session.',
    'memory.currentSession': 'Current Session Memory',
    'memory.projectEntrypoint': 'Project Entrypoint',
    'memory.teamEntrypoint': 'Team Entrypoint',
    'memory.projectNotes': 'Project Memory Notes',
    'memory.teamNotes': 'Team Memory Notes',
    'memory.relevantCandidates': 'Recall Candidates',
    'memory.memoryReady': 'Project, team and session memory are available here with source details and document management.',
    'memory.inFlight': 'Refreshing in background',
    'memory.idle': 'Idle',
    'memory.exists': 'Exists',
    'memory.missing': 'Missing',
    'memory.saved': 'Memory document saved.',
    'memory.deleted': 'Memory document deleted.',
    'memory.created': 'Memory document created.',
    'memory.reloaded': 'Memory document reloaded.',
    'memory.createPathRequired': 'Enter the memory document path first.',
    'memory.selectFirst': 'Select a memory document first.',
    'memory.deleteConfirm': 'Delete memory document {{name}}?',
    'memory.type.entrypoint': 'Entrypoint',
    'memory.type.note': 'Note',
    'memory.type.session': 'Session',
    'memory.docType.projectEntry': 'Project Primary Memory',
    'memory.docType.projectNote': 'Project Note',
    'memory.docType.teamEntry': 'Team Shared Memory',
    'memory.docType.teamNote': 'Team Note',
    'memory.docType.session': 'Current Session Memory',
    'memory.doc.projectEntryTitle': 'Project Primary Memory',
    'memory.doc.teamEntryTitle': 'Team Shared Memory',
    'memory.doc.sessionTitle': 'Current Session Memory',
    'memory.doc.projectEntryUsage': 'Durable rules, hard constraints, and major decisions.',
    'memory.doc.projectNoteUsage': 'Supplemental project notes that can be recalled when useful.',
    'memory.doc.teamEntryUsage': 'Shared workflows, coordination notes, and team-wide conventions.',
    'memory.doc.teamNoteUsage': 'More focused team notes for a specific shared topic.',
    'memory.doc.sessionUsage': 'The working note for the active session that carries short-term context.',
    'memory.group.projectEntryTitle': 'Project Primary Memory',
    'memory.group.projectEntryCopy': 'The most important project-level memory. Put long-lived rules, constraints, and decisions here first.',
    'memory.group.projectNotesTitle': 'Project Notes',
    'memory.group.projectNotesCopy': 'Topic-specific project notes such as API, testing, deployment, or directory conventions.',
    'memory.group.teamEntryTitle': 'Team Shared Memory',
    'memory.group.teamEntryCopy': 'Shared rules and collaboration conventions that the whole team should follow.',
    'memory.group.teamNotesTitle': 'Team Notes',
    'memory.group.teamNotesCopy': 'More focused shared references that extend the team primary memory.',
    'memory.group.sessionTitle': 'Current Session Memory',
    'memory.group.sessionCopy': 'The temporary working note for this active session.',
    'memory.countSummary': '{{count}} files',
    'memory.status.done': 'Done',
    'memory.status.next': 'Next',
    'memory.overview.activeSession': 'Active Session',
    'memory.overview.activeSessionNone': 'None',
    'memory.overview.projectRoot': 'Project Root',
    'memory.overview.teamRoot': 'Team Root',
    'memory.overview.sessionPath': 'Session Path',
    'memory.overview.projectCount': '{{count}} files',
    'memory.overview.teamCount': '{{count}} files',
    'memory.overview.relevantCount': '{{count}} files',
    'memory.overview.sessionState': 'initialized {{initialized}} / triggered {{triggered}} / summarized {{summarized}} / tokens {{tokens}}',
    'drawer.kicker': 'Editor',
    'drawer.ready': 'Ready.',
    'drawer.editProvider': 'Edit Provider',
    'drawer.editChannel': 'Edit {{name}}',
    'drawer.createSkill': 'Create Skill',
    'drawer.editSkill': 'Edit {{name}}',
    'drawer.createMcp': 'Create MCP Server',
    'drawer.editMcp': 'Edit {{name}}',
    'field.model': 'Model',
    'field.name': 'Name',
    'field.baseUrl': 'Base URL',
    'field.timeout': 'Timeout',
    'field.timeoutMs': 'Timeout Ms',
    'field.permission': 'Permission',
    'field.persisted': 'Persisted',
    'field.sessions': 'Sessions',
    'field.skills': 'Skills',
    'field.description': 'Description',
    'skill.when': 'When To Use',
    'skill.argumentHint': 'Argument Hint',
    'skill.allowedTools': 'Allowed Tools',
    'skill.paths': 'Paths',
    'skill.context': 'Context',
    'skill.version': 'Version',
    'skill.agent': 'Agent',
    'skill.effort': 'Effort',
    'skill.body': 'Body',
    'skill.save': 'Save Skill',
    'context.default': 'default',
    'context.current': 'current',
    'context.fork': 'fork',
    'teamMemory.notConfigured': 'Not configured',
    'teamMemory.error': 'Error',
    'teamMemory.running': 'Running',
    'teamMemory.syncing': 'Syncing',
    'teamMemory.configured': 'Configured',
    'teamMemory.none': 'No activity',
    'teamMemory.stats': 'pull {{pulled}} / push {{pushed}}',
    'event.assistantOutput': 'Assistant Output',
    'event.toolCall': 'Tool Call',
    'event.toolResult': 'Tool Result',
    'event.tokenUsage': 'Token Usage',
    'event.messageStop': 'Message Stop',
    'event.messageStopBody': 'Current assistant message finished.',
    'event.usage': 'input {{input}} / output {{output}} / cache read {{cacheRead}} / cache create {{cacheCreate}}',
    'message.user': 'User',
    'message.assistant': 'Assistant',
    'message.system': 'System',
    'message.copy': 'Copy',
    'message.resume': 'Resume task',
    'message.resumePrompt': 'Continue the preceding unfinished task. Check the saved tool results and current files first so completed actions are not repeated.',
    'message.copyBlock': 'Copy Block',
    'message.blocks': '{{count}} blocks',
    'message.chars': '{{count}} chars',
    'message.lines': '{{count}} lines',
    'message.deleteSession': 'Delete session',
    'message.inspectBlock': 'Inspect',
    'message.viewerKicker': 'Block Viewer',
    'message.viewerMeta': '{{type}} · {{chars}} chars · {{lines}} lines',
    'message.success': 'Success',
    'message.failed': 'Failed',
    'message.summaryPath': 'Path',
    'message.summaryCommand': 'Command',
    'message.summaryQuery': 'Query',
    'message.summaryPattern': 'Pattern',
    'message.summaryEndpoint': 'Endpoint',
    'message.summaryCount': 'Count',
    'message.summaryPreview': 'Preview',
    'message.summaryStored': 'Stored',
    'message.summaryToolInput': 'Tool input payload',
    'message.summaryToolOutput': 'Tool result preview',
    'confirm.deleteSession': 'Delete session {{id}}?',
    'status.permissionFallback': 'permission',
    'status.modelFallback': 'model',
    'status.providerSaved': 'provider: saved',
    'status.providerDefault': 'provider: default',
    'errors.providerNameRequired': 'Provider name must not be empty.',
    'errors.providerProfileLabelRequired': 'Provider profile label must not be empty.',
    'errors.providerModelRequired': 'Provider model must not be empty.',
    'errors.providerApiKeyEnvRequired': 'API key env must not be empty.',
    'errors.providerBaseUrlRequired': 'Base URL must not be empty.',
    'errors.skillNameRequired': 'Skill name must not be empty.',
    'errors.skillContentRequired': 'Skill content must not be empty.',
    'errors.mcpNameRequired': 'MCP name must not be empty.',
    'errors.mcpCommandRequired': 'Command is required for stdio transport.',
    'errors.mcpEndpointRequired': 'Endpoint is required for this transport.',
    'errors.mcpTokenEnvRequired': 'Token env is required for this auth mode.',
    'errors.mcpTokenPathRequired': 'Token path is required for this auth mode.',
  },
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...workspaceHeaders,
      ...(options.headers || {}),
    },
  })

  if (!response.ok) {
    let message = `Request failed: ${response.status}`
    try {
      const payload = await response.json()
      if (payload?.error) {
        message = payload.error
      }
    } catch {}
    throw new Error(message)
  }

  return response.status === 204 ? null : response.json()
}

function t(key, vars = {}) {
  const active = MESSAGES[state.locale] || MESSAGES.zh
  let value = active[key] || MESSAGES.zh[key] || key
  Object.entries(vars).forEach(([name, replacement]) => {
    value = value.replaceAll(`{{${name}}}`, String(replacement))
  })
  return value
}

function persistLocale() {
  localStorage.setItem('opencowork-shell-locale', state.locale)
}

function persistPaneState() {
  localStorage.setItem(
    'opencowork-shell-pane-state',
    JSON.stringify({
      workspace: state.paneState.workspace,
      activity: state.paneState.activity,
    }),
  )
}

function draftStorageKey(sessionId = state.currentSessionId) {
  return `opencowork-shell-draft:${sessionId || `__new__:${workspaceKey(state.bootstrap?.cwd) || selectedWorkspaceId || 'default'}`}`
}

function persistComposerDraft() {
  const value = String(els.composerInput?.value || '')
  const key = draftStorageKey()
  if (value.trim()) {
    localStorage.setItem(key, value)
    return
  }
  localStorage.removeItem(key)
}

function restoreComposerDraft(sessionId = state.currentSessionId) {
  if (!els.composerInput) return
  if (!sessionId && !selectedWorkspaceId && localStorage.getItem(draftStorageKey()) === null) {
    const legacy = localStorage.getItem('opencowork-shell-draft:__new__')
    if (legacy !== null) { localStorage.setItem(draftStorageKey(), legacy); localStorage.removeItem('opencowork-shell-draft:__new__') }
  }
  const value = localStorage.getItem(draftStorageKey(sessionId)) || ''
  els.composerInput.value = value
  syncComposerHeight()
  updateComposerState()
}

function clearComposerDraft(sessionId = state.currentSessionId) {
  localStorage.removeItem(draftStorageKey(sessionId))
}

function hasComposerDraft(sessionId) {
  const value = localStorage.getItem(draftStorageKey(sessionId)) || ''
  return Boolean(value.trim())
}

function sortedSessions(sessions) {
  return [...(sessions || [])].sort((left, right) => {
    const leftTs = Number(left?.updatedAtUnixMs || 0)
    const rightTs = Number(right?.updatedAtUnixMs || 0)
    return rightTs - leftTs
  })
}

function sessionMemoryContent(session) {
  return getValue(session, 'currentSessionMemory', 'current_session_memory') || ''
}

function normalizeSessionText(value, maxLength = 96) {
  const normalized = String(value || '').replace(/\s+/g, ' ').trim()
  if (!normalized) return ''
  return normalized.length > maxLength
    ? `${normalized.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`
    : normalized
}

function extractSessionMemorySection(memory, heading) {
  const source = String(memory || '')
  if (!source) return ''
  const lines = source.split(/\r?\n/)
  const target = `# ${heading}`.toLowerCase()
  let active = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('#')) {
      if (active) break
      active = trimmed.toLowerCase() === target
      continue
    }
    if (!active || !trimmed) continue
    if (trimmed.startsWith('_') && trimmed.endsWith('_')) continue
    return normalizeSessionText(trimmed)
  }
  return ''
}

function firstRoleText(session, role, maxLength = 72) {
  const messages = getValue(session, 'messages') || []
  const targetRole = String(role || '').toLowerCase()
  for (const message of messages) {
    if (String(message?.role || '').toLowerCase() !== targetRole) continue
    const text = (message.blocks || [])
      .filter((block) => block.type === 'text')
      .map((block) => getValue(block, 'text') || '')
      .join('\n\n')
    const normalized = normalizeSessionText(text, maxLength)
    if (normalized) return normalized
  }
  return ''
}

function latestRoleText(session, role, maxLength = 144) {
  const messages = getValue(session, 'messages') || []
  const targetRole = String(role || '').toLowerCase()
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (String(message?.role || '').toLowerCase() !== targetRole) continue
    const text = (message.blocks || [])
      .filter((block) => block.type === 'text')
      .map((block) => getValue(block, 'text') || '')
      .join('\n\n')
    const normalized = normalizeSessionText(text, maxLength)
    if (normalized) return normalized
  }
  return ''
}

function derivedSessionTitle(session, fallbackId = '') {
  return session?.title || extractSessionMemorySection(sessionMemoryContent(session), 'Session Title')
    || firstRoleText(session, 'user')
    || firstRoleText(session, 'assistant')
    || fallbackId
    || ''
}

function derivedSessionPreview(session) {
  return extractSessionMemorySection(sessionMemoryContent(session), 'Current State')
    || latestRoleText(session, 'assistant')
    || latestRoleText(session, 'user')
    || ''
}

function sessionDisplayTitle(sessionDescriptor, fallbackSession = null) {
  return normalizeSessionText(sessionDescriptor?.title, 72)
    || derivedSessionTitle(fallbackSession, sessionDescriptor?.id || state.currentSessionId || '')
    || normalizeSessionText(state.pendingTurn?.userInput, 72)
    || t('session.defaultTitle')
}

function sessionDisplayPreview(sessionDescriptor, fallbackSession = null) {
  return normalizeSessionText(sessionDescriptor?.preview, 144)
    || derivedSessionPreview(fallbackSession)
    || normalizeSessionText(state.pendingTurn?.userInput, 144)
}

function sessionStateKey(sessionId) {
  if (state.turns.has(sessionId)) return 'running'
  if (state.unread.has(sessionId)) return state.unread.get(sessionId)
  if (state.currentSessionId === sessionId) return 'active'
  if (hasComposerDraft(sessionId)) return 'draft'
  return 'saved'
}

function sessionStateLabel(sessionId) {
  const key = sessionStateKey(sessionId)
  if (key === 'running') return state.locale === 'zh' ? '工作中' : 'Working'
  if (key === 'unread') return state.locale === 'zh' ? '已完成' : 'Done'
  if (key === 'interrupted') return state.locale === 'zh' ? '已中断' : 'Interrupted'
  if (key === 'active') return t('common.active')
  if (key === 'draft') return t('common.draft')
  return t('common.saved')
}

function matchesSessionQuery(session, rawQuery) {
  const query = String(rawQuery || '').trim().toLowerCase()
  if (!query) return true
  return [
    session?.id,
    session?.title,
    session?.preview,
    session?.workspace,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .includes(query)
}

function getValue(object, ...keys) {
  for (const key of keys) {
    if (object && object[key] !== undefined && object[key] !== null) {
      return object[key]
    }
  }
  return null
}

function safeCount(value) {
  return Array.isArray(value) ? value.length : 0
}

function compactText(value, maxLength = 64) {
  const text = String(value || '')
  if (!text) return '-'
  if (text.length <= maxLength) return text
  const head = Math.max(22, Math.floor(maxLength / 2) - 2)
  const tail = Math.max(14, Math.floor(maxLength / 2) - 4)
  return `${text.slice(0, head)} ... ${text.slice(-tail)}`
}

function copyText(value) {
  return navigator.clipboard.writeText(String(value || ''))
}

function lineCount(value) {
  const text = String(value || '')
  return text ? text.split('\n').length : 0
}

function shellSlashActions() {
  return [
    { key: 'new', title: t('slash.action.new'), subtitle: t('slash.action.newSummary'), action: { type: 'new-session' } },
    { key: 'history', title: t('slash.action.history'), subtitle: t('slash.action.historySummary'), action: { type: 'open-history' } },
    { key: 'settings', title: t('slash.action.settings'), subtitle: t('slash.action.settingsSummary'), action: { type: 'open-settings' } },
    { key: 'provider', title: t('slash.action.provider'), subtitle: t('slash.action.providerSummary'), action: { type: 'open-settings-tab', tab: 'provider' } },
    { key: 'skills', title: t('slash.action.skills'), subtitle: t('slash.action.skillsSummary'), action: { type: 'open-settings-tab', tab: 'skills' } },
    { key: 'mcp', title: t('slash.action.mcp'), subtitle: t('slash.action.mcpSummary'), action: { type: 'open-settings-tab', tab: 'mcp' } },
    { key: 'memory', title: '/memory', subtitle: 'Open memory management.', action: { type: 'open-settings-tab', tab: 'memory' } },
    { key: 'acp', title: '/acp', subtitle: t('slash.action.acpSummary'), action: { type: 'open-settings-tab', tab: 'acp' } },
    { key: 'tools', title: t('slash.action.tools'), subtitle: t('slash.action.toolsSummary'), action: { type: 'show-tools' } },
  ]
}

function slashQuery() {
  return String(els.composerInput?.value || '').trimStart()
}

function isSlashInput(value = slashQuery()) {
  return value.startsWith('/')
}

function closeSlashMenu() {
  state.slashMenu.open = false
  state.slashMenu.query = ''
  state.slashMenu.items = []
  state.slashMenu.activeIndex = 0
  if (els.slashMenu) {
    els.slashMenu.classList.add('is-hidden')
  }
}

function slashItemText(item) {
  return [item.title, item.insertion, item.subtitle, item.keyword, item.meta].filter(Boolean).join(' ').toLowerCase()
}

function selectedCapabilityInput(raw = slashQuery()) {
  try {
    const catalog = {
      skills: (state.bootstrap?.skills || []).filter(skill => !state.bootstrap?.disabledExtensions?.skills?.[skill.name]).map(skill => ({ ...skill, slug: deriveSkillSlug(skill) })),
      mcpServers: (state.bootstrap?.mcpServers || []).filter(server => !state.bootstrap?.disabledExtensions?.mcp?.[server.name]), tools: state.slashCatalog.tools || [],
    }
    const prefixes = [
      ...catalog.skills.flatMap(skill => [`/skill ${skill.slug}`, `/skill ${skill.name}`]),
      ...catalog.mcpServers.map(server => `/mcp ${server.name}`),
      ...catalog.tools.map(tool => `/tool ${tool.name}`),
    ]
    // Keep View available for an exact selection; hide suggestions only once
    // task arguments are being entered.
    return !prefixes.includes(raw.trim()) && resolveSlashInvocation(raw, catalog) !== null
  } catch { return false }
}

function groupedSlashItems() {
  const query = state.slashMenu.query.trim().toLowerCase()
  const matches = (item) => !query || slashItemText(item).includes(query)
  const commandItems = (state.slashCatalog.commands || []).map((command) => ({
    id: `command:${command.name}`,
    section: 'commands',
    title: `/${command.name}${command.argumentHint ? ` ${command.argumentHint}` : ''}`,
    subtitle: command.summary,
    keyword: command.name,
    meta: state.locale === 'zh' ? '命令' : 'Command',
    insertion: `/${command.name}`,
    takesArguments: Boolean(command.argumentHint),
    action: { type: 'builtin-command', input: `/${command.name}` },
  }))
  const actionItems = shellSlashActions().map((action) => ({
    id: `action:${action.key}`,
    section: 'actions',
    title: action.title,
    subtitle: action.subtitle,
    keyword: action.key,
    meta: state.locale === 'zh' ? '导航' : 'Navigation',
    insertion: `/${action.key}`,
    action: action.action,
  }))
  const skillItems = (state.bootstrap?.skills || []).map((skill) => ({
    id: `skill:${deriveSkillSlug(skill)}`,
    section: 'skills',
    title: t('slash.action.skill', { name: skill.name }),
    subtitle: skill.whenToUse || skill.description || skill.path,
    keyword: `${skill.name} ${deriveSkillSlug(skill)}`,
    meta: 'Skill',
    insertion: `/skill ${deriveSkillSlug(skill)}`,
    aliases: [`/skill ${skill.name}`],
    action: { type: 'open-skill', slug: deriveSkillSlug(skill), name: skill.name },
  }))
  const mcpItems = (state.bootstrap?.mcpServers || []).map((server) => ({
    id: `mcp:${server.name}`,
    section: 'mcp',
    title: t('slash.action.mcpServer', { name: server.name }),
    subtitle: server.endpoint || server.command || server.transport,
    keyword: `${server.name} ${server.transport}`,
    meta: server.transport?.toUpperCase?.() || 'MCP',
    insertion: `/mcp ${server.name}`,
    action: { type: 'open-mcp', name: server.name },
  }))
  const toolItems = (state.slashCatalog.tools || []).map((tool) => ({
    id: `tool:${tool.name}`,
    section: 'tools',
    title: t('slash.action.tool', { name: tool.name }),
    subtitle: `${tool.description || '-'} · ${tool.permission}`,
    keyword: `${tool.name} ${tool.source} ${tool.permission}`,
    meta: `${tool.source} · ${tool.permission}`,
    insertion: `/tool ${tool.name}`,
    action: { type: 'show-tool', name: tool.name },
  }))
  const groups = [
    { key: 'commands', label: t('slash.section.commands'), items: commandItems.filter(matches) },
    { key: 'actions', label: t('slash.section.actions'), items: actionItems.filter(matches) },
    { key: 'skills', label: t('slash.section.skills'), items: skillItems.filter(matches) },
    { key: 'mcp', label: t('slash.section.mcp'), items: mcpItems.filter(matches) },
    { key: 'tools', label: t('slash.section.tools'), items: toolItems.filter(matches) },
  ].filter((group) => group.items.length)
  // A capability prefix should choose the capability, not a similarly named
  // settings shortcut such as /skills or /mcp.
  const capability = { skill: 'skills', tool: 'tools', mcp: 'mcp' }[query.split(/\s+/)[0]]
  if (capability) groups.sort((a, b) => Number(b.key === capability) - Number(a.key === capability))
  return groups
}

function refreshSlashItems() {
  const groups = groupedSlashItems()
  state.slashMenu.items = groups.flatMap((group) => group.items)
  if (!state.slashMenu.items.length) {
    state.slashMenu.activeIndex = 0
    return groups
  }
  state.slashMenu.activeIndex = Math.max(0, Math.min(state.slashMenu.activeIndex, state.slashMenu.items.length - 1))
  return groups
}

function renderSlashMenu() {
  if (!els.slashMenu || !els.slashMenuList || !els.slashMenuMeta) return
  if (!state.slashMenu.open) {
    els.slashMenu.classList.add('is-hidden')
    return
  }
  els.slashMenu.classList.remove('is-hidden')
  const groups = refreshSlashItems()
  const totalCount = state.slashMenu.items.length
  els.slashMenuMeta.textContent = state.slashCatalog.loading
    ? t('slash.loading')
    : state.slashMenu.query
      ? `/${state.slashMenu.query} · ${totalCount}`
      : `/${totalCount ? ` · ${totalCount}` : ''}`.trim()
  if (state.slashCatalog.loading && !groups.length) {
    els.slashMenuList.innerHTML = `<div class="slash-menu-empty">${t('slash.loading')}</div>`
    return
  }
  if (!groups.length) {
    els.slashMenuList.innerHTML = `<div class="slash-menu-empty">${t('slash.empty')}</div>`
    return
  }
  els.slashMenuList.innerHTML = ''
  let runningIndex = 0
  groups.forEach((group) => {
    const section = document.createElement('section')
    section.className = 'slash-menu-section'
    const label = document.createElement('div')
    label.className = 'slash-menu-section-label'
    label.textContent = group.label
    section.appendChild(label)
    group.items.forEach((item) => {
      const currentIndex = runningIndex
      const button = document.createElement('button')
      button.type = 'button'
      button.className = `slash-menu-item${currentIndex === state.slashMenu.activeIndex ? ' is-active' : ''}`
      button.addEventListener('click', async () => {
        state.slashMenu.activeIndex = currentIndex
        renderSlashMenu()
        await executeSlashItem(item).catch(error => setComposerStatus(error.message, true))
      })
      const copy = document.createElement('div')
      copy.className = 'slash-menu-item-copy'
      const title = document.createElement('strong')
      title.textContent = item.title
      const subtitle = document.createElement('span')
      subtitle.textContent = item.subtitle
      copy.appendChild(title)
      copy.appendChild(subtitle)
      button.appendChild(copy)
      if (item.meta) {
        const meta = document.createElement('span')
        meta.className = 'slash-menu-item-meta'
        meta.textContent = item.meta
        button.appendChild(meta)
      }
      const row = document.createElement('div'); row.className = 'slash-menu-row'
      const view = document.createElement('button'); view.type = 'button'; view.className = 'slash-menu-view'
      view.textContent = state.locale === 'zh' ? '查看' : 'View'
      view.setAttribute('aria-label', `${view.textContent} ${item.title}`)
      view.addEventListener('click', () => { void viewSlashItem(item).catch(error => setComposerStatus(error.message, true)) })
      row.append(button, view); section.appendChild(row)
      runningIndex += 1
    })
    els.slashMenuList.appendChild(section)
  })
  requestAnimationFrame(() => {
    const active = els.slashMenuList.querySelector('.slash-menu-item.is-active')
    active?.scrollIntoView({ block: 'nearest' })
  })
}

const ensureSlashCatalogLoaded = coalesceAsync(async () => {
  if (state.slashCatalog.loaded) return
  state.slashCatalog.loading = true
  renderSlashMenu()
  try {
    const [commands, tools] = await Promise.all([
      request('/api/slash-specs'),
      request('/api/tool-manifest'),
    ])
    state.slashCatalog.commands = commands || []
    state.slashCatalog.tools = tools || []
    state.slashCatalog.loaded = true
    if (selectedCapabilityInput()) closeSlashMenu()
  } catch (error) {
    setComposerStatus(error.message || t('slash.empty'), true)
    throw error
  } finally {
    state.slashCatalog.loading = false
    renderSlashMenu()
  }
})

function updateSlashMenuFromComposer() {
  if (state.sending) return closeSlashMenu()
  const raw = slashQuery()
  if (!isSlashInput(raw) || selectedCapabilityInput(raw)) {
    closeSlashMenu()
    return
  }
  state.slashMenu.open = true
  state.slashMenu.query = raw.slice(1)
  state.slashMenu.activeIndex = 0
  renderSlashMenu()
  void ensureSlashCatalogLoaded().catch(() => {})
}

function moveSlashSelection(direction) {
  if (!state.slashMenu.open || !state.slashMenu.items.length) return
  const total = state.slashMenu.items.length
  state.slashMenu.activeIndex = (state.slashMenu.activeIndex + direction + total) % total
  renderSlashMenu()
}

function projectSkillDirectory() {
  const cwd = state.bootstrap?.cwd
  if (!cwd) return ''
  const separator = cwd.includes('\\') ? '\\' : '/'
  return `${cwd}${separator}.opencowork${separator}skills`
}

function updateComposerState() {
  featurePanels?.updateControls()
  const settingsBusy = Boolean(document.querySelector('.composer-toolbar [data-busy]'))
  const empty = !els.composerInput.value.trim()
  els.sendButton.disabled = state.sending || state.slashExecuting || state.workspaceSwitching || settingsBusy || empty
  els.sendButton.classList.toggle('is-hidden', state.sending)
  els.sendButton.setAttribute('aria-label', t('composer.send'))
  els.sendButton.title = t('composer.send')
  els.composerInput.readOnly = (state.sending && !state.activeTurnId) || state.slashExecuting
  syncFollowup()
  els.stopButton.classList.toggle('is-hidden', !state.sending)
  els.stopButton.disabled = !state.activeTurnId || state.stopping
  els.stopButton.setAttribute('aria-label', t(state.stopping ? 'composer.stopping' : 'composer.stop'))
  els.stopButton.title = els.stopButton.getAttribute('aria-label')
  els.composerPermission.disabled = state.sending || settingsBusy
  els.composerModel.disabled = state.sending || settingsBusy
  renderWorkspacePicker()
}

function syncComposerHeight() {
  if (!els.composerInput) return
  els.composerInput.style.height = 'auto'
  const next = Math.min(Math.max(els.composerInput.scrollHeight, 72), 220)
  els.composerInput.style.height = `${next}px`
}

function skillTemplates() {
  if (state.locale === 'en') {
    return {
      blank: { description: '', when: '', content: '' },
      basic: {
        description: 'Reusable workflow guidance for a focused task.',
        when: 'Use when this task shows up repeatedly and needs stable boundaries.',
        content: `# Goal
Handle this task in a repeatable and bounded way.

# When To Use
- The task clearly matches this workflow
- The user wants consistent output and boundaries

# Steps
1. Gather the minimum context needed.
2. Execute the task with the allowed tools only.
3. Verify the result before responding.

# Boundaries
- Do not exceed the requested scope.
- Ask for clarification only when blocked by missing information.

# Output
- Return the concrete result first.
- Keep explanations concise and actionable.`,
      },
      file: {
        description: 'File-oriented workflow for reading, editing, and verifying project files.',
        when: 'Use when the task depends on inspecting or updating files inside the workspace.',
        content: `# Goal
Work on repository files safely and efficiently.

# Steps
1. Inspect the relevant files before editing.
2. Make the smallest change set that solves the task.
3. Run the narrowest verification that proves the change.

# Boundaries
- Do not rewrite unrelated files.
- Preserve user changes unless explicitly asked to replace them.

# Output
- Summarize changed files and verification results.`,
      },
      review: {
        description: 'Code review mode focused on bugs, regressions, and missing tests.',
        when: 'Use when the task is to review changes or inspect a diff with a reviewer mindset.',
        content: `# Goal
Review code with a bug-finding mindset.

# Priorities
- Behavioral regressions
- Edge cases and failure paths
- Missing validation or tests

# Steps
1. Read the changed code and surrounding context.
2. Identify concrete findings with file references.
3. Separate findings from open questions.

# Output
- List findings first, ordered by severity.
- Keep summaries brief.`,
      },
    }
  }

  return {
    blank: { description: '', when: '', content: '' },
    basic: {
      description: '针对某类重复任务的稳定工作流说明。',
      when: '当这类任务反复出现，且需要固定边界和输出方式时使用。',
      content: `# 目标
用稳定、可复用的方式完成这类任务。

# 适用场景
- 当前任务明显符合这套流程
- 需要固定边界、固定输出风格

# 工作步骤
1. 先收集最少但必要的上下文。
2. 只使用允许的工具执行任务。
3. 在回复前做最小但有效的验证。

# 边界
- 不扩大任务范围。
- 只有在缺少关键信息时才追问。

# 输出要求
- 先给结果，再补充必要说明。
- 说明保持简洁、可执行。`,
    },
    file: {
      description: '面向文件读写、修改和验证的工作流。',
      when: '当任务依赖读取、编辑或验证工作区文件时使用。',
      content: `# 目标
安全、高效地处理仓库内的文件任务。

# 工作步骤
1. 编辑前先检查相关文件和上下文。
2. 用尽量小的改动完成任务。
3. 运行最小必要的验证来证明结果成立。

# 边界
- 不改无关文件。
- 除非用户明确要求，否则不要覆盖已有用户修改。

# 输出要求
- 总结改动文件。
- 说明验证是否通过。`,
    },
    review: {
      description: '以代码审查模式检查风险、回归和缺失测试。',
      when: '当任务是 Review、检查 diff 或排查回归风险时使用。',
      content: `# 目标
用代码审查视角识别问题，而不是复述改动。

# 优先级
- 行为回归
- 边界条件和失败路径
- 缺失校验或测试

# 工作步骤
1. 阅读改动和周边上下文。
2. 给出具体问题，并标明文件位置。
3. 把问题和开放问题分开。

# 输出要求
- 先列 findings，再给简短总结。
- 按严重程度排序。`,
    },
  }
}

function mcpPresets() {
  return {
    blank: {
      name: '',
      transport: 'stdio',
      command: '',
      args: '',
      endpoint: '',
      timeoutMs: '90000',
      authType: 'none',
      tokenEnv: '',
      tokenPath: '',
    },
    'stdio-node': {
      name: '',
      transport: 'stdio',
      command: 'node',
      args: 'server.js',
      endpoint: '',
      timeoutMs: '90000',
      authType: 'none',
      tokenEnv: '',
      tokenPath: '',
    },
    'http-bearer': {
      name: '',
      transport: 'http',
      command: '',
      args: '',
      endpoint: 'http://127.0.0.1:3000/mcp',
      timeoutMs: '90000',
      authType: 'bearer-env',
      tokenEnv: 'MCP_AUTH_TOKEN',
      tokenPath: '',
    },
    'sse-readonly': {
      name: '',
      transport: 'sse',
      command: '',
      args: '',
      endpoint: 'http://127.0.0.1:3000/sse',
      timeoutMs: '90000',
      authType: 'none',
      tokenEnv: '',
      tokenPath: '',
    },
  }
}

function toLocaleTimestamp(value) {
  if (!value) return state.locale === 'zh' ? '刚刚' : 'Just now'
  return new Date(Number(value)).toLocaleString(state.locale === 'zh' ? 'zh-CN' : 'en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function splitComma(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function slugify(value) {
  const slug = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'custom-skill'
}

function normalizePath(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .toLowerCase()
}

function deriveSkillSlug(skill) {
  const parts = String(skill?.path || '')
    .split(/[\\/]/)
    .filter(Boolean)
  return parts.length >= 2 ? parts[parts.length - 2] : slugify(skill?.name)
}

function isProjectLocalSkill(skill) {
  return normalizePath(skill?.path).includes('/.opencowork/skills/')
}

function currentSessionDescriptor() {
  return (state.bootstrap?.sessions || []).find((session) => session.id === state.currentSessionId) || null
}

function visibleSessionCount() {
  const sessions = sortedSessions(state.bootstrap?.sessions || [])
  const query = state.sessionFilter.trim().toLowerCase()
  return query
    ? sessions.filter((session) => matchesSessionQuery(session, query)).length
    : sessions.length
}

function buildPendingMessages() {
  if (!state.pendingTurn) return []
  return [
    ...(!state.pendingTurn.userAlreadySaved ? [{
      role: 'user', task_id: state.pendingTurn.id,
      blocks: [{ type: 'text', text: state.pendingTurn.userInput }],
      __pending: true,
      __pendingState: 'user',
    }] : []),
    ...state.pendingTurn.messages,
  ]
}

function buildVisibleMessages() {
  const saved = (state.currentSession?.messages || []).filter(message => {
    if (message.role !== 'user') return true
    return !(message.blocks || []).some(block => block.type === 'text' && String(block.text || '').startsWith('[OpenCowork automatic continuation]'))
  })
  return [...saved, ...buildPendingMessages()]
}

function renderConversationSurface() {
  featurePanels?.refresh()
  renderChatSummary()
  renderWorkspaceMeta()
  renderTurnStats()
  renderMessages()
  renderEvents()
  renderPaneState()
  updateComposerState()
}

function providerErrorText(message) {
  if (state.locale !== 'zh' || typeof message !== 'string') return message
  const match = message.match(/^(?:The preceding turn did not complete: )?provider_(connection|timeout|request): (.*)$/)
  if (!match) return message
  if (match[1] === 'request') return '无法发送请求，请检查模型服务地址、请求头和重定向设置。'
  const count = match[2].match(/after (\d+) attempts?/)?.[1]
  const reason = match[1] === 'timeout' ? '模型请求超时' : '未收到模型服务的响应'
  return reason + (count ? '（已尝试 ' + count + ' 次）' : '') + '。请检查服务地址、代理和网络，恢复后可点击「继续任务」。'
}

function setComposerStatus(message, isError = false) {
  els.composerStatus.textContent = isError ? providerErrorText(message) : message
  els.composerStatus.dataset.tone = isError ? 'error' : 'default'
}

function setDrawerStatus(message, isError = false) {
  els.drawerStatus.textContent = message
  els.drawerStatus.dataset.tone = isError ? 'error' : 'default'
}

function updateLocaleControls() {
  document.documentElement.lang = state.locale === 'zh' ? 'zh-CN' : 'en'
  document.title = t('app.title')
  els.localeToggleIcon.textContent = state.locale === 'zh' ? 'EN' : '中'
  els.localeToggleLabel.textContent =
    state.locale === 'zh' ? t('locale.switchToEnglish') : t('locale.switchToChinese')
  if (els.localeCurrentValue) {
    els.localeCurrentValue.textContent =
      state.locale === 'zh' ? t('locale.current.zh') : t('locale.current.en')
  }
}

function applyStaticLocale() {
  els.historySearch.setAttribute('aria-label', t('history.searchPlaceholder'))
  document.querySelectorAll('[data-i18n]').forEach((node) => {
    const key = node.dataset.i18n
    if (!key) return
    node.textContent = t(key)
  })
  document.querySelectorAll('[data-i18n-placeholder]').forEach((node) => {
    const key = node.dataset.i18nPlaceholder
    if (!key) return
    node.setAttribute('placeholder', t(key))
  })
  document.querySelectorAll('[data-i18n-title]').forEach((node) => {
    const key = node.dataset.i18nTitle
    if (!key) return
    node.setAttribute('title', t(key))
    if (node.id === 'composer-dictate') node.setAttribute('aria-label', t(key))
  })
  if (document.querySelector('meta[name=opencowork-macos]')) {
    const macText = (key, zh, en) => {
      const el = document.querySelector('[data-i18n="' + key + '"]')
      if (el) el.textContent = document.documentElement.lang.startsWith('zh') ? zh : en
    }
    macText('assistant.intro', '仅观察前台窗口。请在系统设置 → 隐私与安全性中允许屏幕录制，操作控件还需允许辅助功能。关闭窗口后可从程序坞重新打开。', 'Observes the front window only. Allow Screen Recording in Privacy & Security. Controls also require Accessibility. Click the Dock icon to reopen.')
    macText('assistant.appRulesHint', '每行填写应用标识和规则，例如 com.apple.safari=textOnly。支持 allow、textOnly、localOnly 和 ignore。', 'One bundle ID per line, e.g. com.apple.safari=textOnly. Use allow, textOnly, localOnly or ignore.')
    macText('assistant.backgroundControls', '在后台操作支持的辅助功能控件', 'Use supported Accessibility controls in the background')
  }
  if (els.composerStatus.dataset.tone !== 'error' && !state.sending) {
    els.composerStatus.textContent = t('composer.ready')
  }
  if (els.drawerStatus.dataset.tone !== 'error') {
    els.drawerStatus.textContent = t('drawer.ready')
  }
  updateLocaleControls()
  settingsPreferences?.renderLocale()
  renderProviderFormNote()
  renderSkillFormNote()
  renderMcpFieldState()
  renderPaneState()
  updateComposerState()
  refreshBlockViewer()
}

function setLocale(locale) {
  state.locale = locale === 'en' ? 'en' : 'zh'
  persistLocale()
  applyStaticLocale()
  updateSettingsHeading()
  featurePanels?.localize()
  window.dispatchEvent(new Event('opencowork:locale-changed'))
  renderAll()
  setDrawerMode(state.drawerMode)
}

function toggleLocale() {
  setLocale(state.locale === 'zh' ? 'en' : 'zh')
}

function renderPaneState() {
  const overviewCollapsed = Boolean(state.paneState.overview)
  const utilityCollapsed = Boolean(state.paneState.utility)
  const workspaceCollapsed = Boolean(state.paneState.workspace)
  const activityCollapsed = Boolean(state.paneState.activity)
  const metrics = computeSessionMetrics({
    messages: buildVisibleMessages(),
    currentSessionMemory: sessionMemoryContent(state.currentSession),
  })
  const eventCount = normalizeEvents(state.lastEvents).length

  const hasOverview = Boolean(state.bootstrap)

  if (els.sessionOverviewDrawer) {
    els.sessionOverviewDrawer.classList.toggle('is-hidden', !hasOverview || overviewCollapsed)
    els.sessionOverviewDrawer.classList.toggle('is-collapsed', false)
  }
  if (els.sessionOverviewContent) {
    els.sessionOverviewContent.classList.remove('is-hidden')
  }
  if (els.sessionOverviewToggle) {
    els.sessionOverviewToggle.textContent = t('common.close')
  }
  if (els.sessionOverviewMeta) {
    const bits = []
    const messageCount = buildVisibleMessages().length
    if (messageCount) bits.push(t('history.messages', { count: messageCount }))
    if (metrics.totalTokens) bits.push(`${metrics.totalTokens} tokens`)
    if (state.pendingTurn) {
      bits.push(t(state.pendingTurn.phase === 'streaming' ? 'composer.streaming' : 'composer.waiting'))
    }
    els.sessionOverviewMeta.textContent = bits.join(' · ') || '-'
  }
  if (els.sessionOverviewLaunchButton) {
    els.sessionOverviewLaunchButton.disabled = !hasOverview
    els.sessionOverviewLaunchButton.classList.toggle('is-active', hasOverview && !overviewCollapsed)
    els.sessionOverviewLaunchButton.setAttribute('aria-expanded', String(hasOverview && !overviewCollapsed))
    els.sessionOverviewLaunchButton.textContent = t('session.drawerKicker')
    els.sessionOverviewLaunchButton.title = els.sessionOverviewMeta?.textContent || t('session.drawerTitle')
  }

  if (els.utilityDrawer) {
    els.utilityDrawer.classList.toggle('is-hidden', utilityCollapsed)
  }
  if (els.utilityDrawerContent) {
    els.utilityDrawerContent.classList.remove('is-hidden')
  }
  if (els.utilityDrawerToggle) {
    els.utilityDrawerToggle.textContent = t('common.close')
  }
  if (els.utilityDrawerMeta) {
    els.utilityDrawerMeta.textContent = `${t('workspace.visible', { count: visibleSessionCount() })} · ${eventCount}`
  }
  if (els.utilityLaunchButton) {
    els.utilityLaunchButton.classList.toggle('is-active', !utilityCollapsed)
    els.utilityLaunchButton.textContent = eventCount > 0
      ? `${t('utility.kicker')} · ${eventCount}`
      : t('utility.kicker')
    els.utilityLaunchButton.title = `${t('workspace.visible', { count: visibleSessionCount() })} · ${eventCount}`
  }

  els.workspacePaneCard.classList.toggle('is-collapsed', workspaceCollapsed)
  els.workspacePaneContent.classList.toggle('is-hidden', workspaceCollapsed)
  els.workspacePaneToggle.textContent = workspaceCollapsed ? t('common.expand') : t('common.collapse')

  els.activityPaneCard.classList.toggle('is-collapsed', activityCollapsed)
  els.activityPaneContent.classList.toggle('is-hidden', activityCollapsed)
  els.activityPaneToggle.textContent = activityCollapsed ? t('common.expand') : t('common.collapse')
}

function togglePane(name) {
  const nextValue = !state.paneState[name]
  state.paneState[name] = nextValue
  if (nextValue === false) {
    if (name === 'overview') {
      state.paneState.utility = true
    } else if (name === 'utility') {
      state.paneState.overview = true
    }
  }
  persistPaneState()
  renderPaneState()
}

function isNetworkTransport(value) {
  return ['http', 'sse', 'ws'].includes(String(value || '').toLowerCase())
}

function renderProviderFormNote() {
  if (els.providerFormNote) {
    const profile = selectedProviderProfile()
    els.providerFormNote.textContent = profile ? t('provider.formNoteSaved') : t('provider.formNoteDefault')
  }
}

function renderProviderApiKeyState() {
  const profile = selectedProviderProfile()
  const hasSavedKey = Boolean(profile?.hasApiKey)
  const hasTypedKey = Boolean(els.providerApiKey?.value.trim())
  const clearing = Boolean(els.providerClearApiKey?.checked)

  if (els.providerApiKey) {
    els.providerApiKey.type = state.providerApiKeyVisible ? 'text' : 'password'
  }
  if (els.providerApiKeyVisibilityButton) {
    els.providerApiKeyVisibilityButton.textContent = state.providerApiKeyVisible
      ? t('provider.apiKeyHide')
      : t('provider.apiKeyReveal')
  }
  if (els.providerClearApiKeyRow) {
    els.providerClearApiKeyRow.classList.toggle('is-hidden', !hasSavedKey)
  }
  if (els.providerApiKeyStatus) {
    const key = clearing
      ? 'provider.apiKeyStatusClearing'
      : hasTypedKey
        ? 'provider.apiKeyStatusUpdating'
        : hasSavedKey
          ? 'provider.apiKeyStatusExisting'
          : 'provider.apiKeyStatusNew'
    els.providerApiKeyStatus.textContent = t(key)
  }
}

function renderProjectPaths() {
  const settingsPath = state.bootstrap?.settingsFile || ''
  const skillsPath = projectSkillDirectory()
  if (els.settingsFilePath) {
    els.settingsFilePath.textContent = settingsPath || t('settings.noPath')
    els.settingsFilePath.title = settingsPath
  }
  if (els.skillsDirPath) {
    els.skillsDirPath.textContent = skillsPath || t('settings.noPath')
    els.skillsDirPath.title = skillsPath
  }
}

function renderSkillFormNote() {
  if (els.skillFormNote) {
    const detail = state.selectedSkillDetail
    const readonly = detail && !isProjectLocalSkill(detail)
    els.skillFormNote.textContent = readonly ? t('skill.formNoteReadonly') : t('skill.formNote')
  }
}

function renderMcpFieldState() {
  const transport = els.mcpTransport.value
  const authType = els.mcpAuthType.value
  const network = isNetworkTransport(transport)

  els.mcpCommandGroup.classList.toggle('is-hidden', network)
  els.mcpArgsGroup.classList.toggle('is-hidden', network)
  els.mcpEndpointGroup.classList.toggle('is-hidden', !network)
  els.mcpTokenEnvGroup.classList.toggle('is-hidden', authType !== 'bearer-env')
  els.mcpTokenPathGroup.classList.toggle('is-hidden', authType !== 'bearer-file')

  if (els.mcpTransportHint) {
    els.mcpTransportHint.textContent = network
      ? t('mcp.transportHint.network')
      : t('mcp.transportHint.stdio')
  }
  if (els.mcpAuthHint) {
    const key =
      authType === 'bearer-env'
        ? 'mcp.authHint.env'
        : authType === 'bearer-file'
          ? 'mcp.authHint.file'
          : 'mcp.authHint.none'
    els.mcpAuthHint.textContent = t(key)
  }
}


function usageSummary(message) {
  const usage = getValue(message, 'usage') || {}
  const inputTokens = Number(getValue(usage, 'input_tokens', 'inputTokens') || 0)
  const outputTokens = Number(getValue(usage, 'output_tokens', 'outputTokens') || 0)
  const cacheRead = Number(getValue(usage, 'cache_read_input_tokens', 'cacheReadInputTokens') || 0)
  const cacheCreate = Number(getValue(usage, 'cache_creation_input_tokens', 'cacheCreationInputTokens') || 0)
  const total = inputTokens + outputTokens + cacheRead + cacheCreate
  return total > 0 ? `${total} ${state.locale === 'zh' ? 'tokens' : 'tokens'}` : null
}

function messageRoleLabel(role) {
  const normalized = String(role || '').toLowerCase()
  if (normalized === 'user') return t('message.user')
  if (normalized === 'assistant') return t('message.assistant')
  if (normalized === 'tool') return state.locale === 'zh' ? '工具' : 'Tool'
  return normalized ? normalized : t('message.system')
}

function messageAvatarLabel(role) {
  const normalized = String(role || '').toLowerCase()
  if (normalized === 'user') return 'U'
  if (normalized === 'assistant') return 'A'
  return 'S'
}

function messagePlainText(message) {
  return (message.blocks || [])
    .map((block) => blockContent(block))
    .filter(Boolean)
    .join('\n\n')
}

function blockLabel(block) {
  switch (block.type) {
    case 'text':
      return 'text'
    case 'tool_use':
      return `${state.locale === 'zh' ? '调用' : 'Call'} · ${getValue(block, 'name') || (state.locale === 'zh' ? '未知' : 'unknown')}`
    case 'tool_result':
      return `${state.locale === 'zh' ? '结果' : 'Result'} · ${getValue(block, 'tool_name', 'toolName') || (state.locale === 'zh' ? '未知' : 'unknown')}`
    default:
      return block.type || 'block'
  }
}

function structuredBlockValue(value) {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return value }
}

function blockContent(block) {
  if (block.type === 'text') return getValue(block, 'text') || ''
  if (block.type === 'tool_use') return JSON.stringify(structuredBlockValue(getValue(block, 'input')) || {}, null, 2)
  if (block.type === 'tool_result') {
    const output = getValue(block, 'output')
    return typeof output === 'string' ? output : JSON.stringify(output || {}, null, 2)
  }
  return JSON.stringify(block, null, 2)
}

function inlineSummaryText(value, maxLength = 120) {
  const text = String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
  return text ? compactText(text, maxLength) : null
}

function summarizeFieldValue(value, maxLength = 48) {
  if (value === null || value === undefined) return null
  if (Array.isArray(value)) {
    return value.length ? compactText(value.map((item) => String(item)).join(', '), maxLength) : null
  }
  if (typeof value === 'object') {
    const direct =
      getValue(value, 'path', 'file', 'target', 'message', 'summary', 'preview', 'stdout', 'stderr') || null
    if (direct && typeof direct !== 'object') {
      return summarizeFieldValue(direct, maxLength)
    }
    return inlineSummaryText(JSON.stringify(value), maxLength)
  }
  return inlineSummaryText(value, maxLength)
}

function summaryLabelForKey(key) {
  if (['path', 'file', 'target'].includes(key)) return 'message.summaryPath'
  if (key === 'command') return 'message.summaryCommand'
  if (key === 'query') return 'message.summaryQuery'
  if (key === 'pattern') return 'message.summaryPattern'
  if (['endpoint', 'url'].includes(key)) return 'message.summaryEndpoint'
  if (['preview', 'message', 'summary', 'stdout', 'stderr'].includes(key)) return 'message.summaryPreview'
  return null
}

function collectSummaryEntries(source, keys, limit = 3) {
  const entries = []
  keys.forEach((key) => {
    if (entries.length >= limit) return
    const labelKey = summaryLabelForKey(key)
    const value = summarizeFieldValue(getValue(source, key))
    if (!labelKey || !value) return
    if (entries.some((entry) => entry.labelKey === labelKey && entry.value === value)) return
    entries.push({ labelKey, value })
  })
  return entries
}

function summaryCount(source) {
  if (!source || typeof source !== 'object') return null
  const direct = getValue(source, 'count', 'total', 'matches', 'results', 'items', 'files', 'diagnostics', 'lines')
  if (typeof direct === 'number' && Number.isFinite(direct)) return direct
  if (Array.isArray(direct)) return direct.length
  return null
}

function summarySuccess(source) {
  if (!source || typeof source !== 'object') return null
  const value = getValue(source, 'success', 'ok')
  return typeof value === 'boolean' ? value : null
}

function formatSummaryEntries(entries) {
  return entries.map((entry) => `${t(entry.labelKey)}: ${entry.value}`).join(' · ')
}

function blockSummaryText(block) {
  if (block.type === 'tool_use') {
    const input = structuredBlockValue(getValue(block, 'input')) || {}
    const entries = collectSummaryEntries(input, ['path', 'file', 'target', 'command', 'query', 'pattern', 'url', 'endpoint'])
    return entries.length ? formatSummaryEntries(entries) : t('message.summaryToolInput')
  }

  if (block.type === 'tool_result') {
    const output = structuredBlockValue(getValue(block, 'output'))
    if (typeof output === 'string') return inlineSummaryText(output, 140) || t('message.summaryToolOutput')
    const entries = collectSummaryEntries(output || {}, [
      'path',
      'file',
      'target',
      'summary',
      'message',
      'preview',
      'stdout',
      'stderr',
      'url',
      'endpoint',
    ])
    const count = summaryCount(output)
    if (count !== null && entries.length < 3) {
      entries.push({ labelKey: 'message.summaryCount', value: String(count) })
    }
    return entries.length ? formatSummaryEntries(entries) : t('message.summaryToolOutput')
  }

  return null
}

function blockSummaryChips(block) {
  const chips = []

  if (block.type === 'tool_use') {
    const input = structuredBlockValue(getValue(block, 'input')) || {}
    const path = summarizeFieldValue(getValue(input, 'path', 'file', 'target'), 28)
    const command = summarizeFieldValue(getValue(input, 'command'), 28)
    const query = summarizeFieldValue(getValue(input, 'query', 'pattern'), 24)
    if (path) chips.push({ tone: 'neutral', text: `${t('message.summaryPath')}: ${path}` })
    if (command) chips.push({ tone: 'neutral', text: `${t('message.summaryCommand')}: ${command}` })
    if (query) chips.push({ tone: 'neutral', text: `${t('message.summaryQuery')}: ${query}` })
  }

  if (block.type === 'tool_result') {
    const output = structuredBlockValue(getValue(block, 'output'))
    const failed = getValue(block, 'is_error', 'isError')
    const success = failed === true ? false : summarySuccess(output) ?? (failed === false ? true : null)
    const path = summarizeFieldValue(getValue(output, 'path', 'file', 'target'), 28)
    const count = summaryCount(output)
    const stored = summarizeFieldValue(getValue(output, 'stored_path', 'storedPath', 'preview_path', 'previewPath'), 24)

    if (success !== null) {
      chips.push({
        tone: success ? 'success' : 'danger',
        text: success ? t('message.success') : t('message.failed'),
      })
    }
    if (path) chips.push({ tone: 'neutral', text: `${t('message.summaryPath')}: ${path}` })
    if (count !== null) chips.push({ tone: 'neutral', text: `${t('message.summaryCount')}: ${count}` })
    if (stored) chips.push({ tone: 'success', text: t('message.summaryStored') })
  }

  return chips.slice(0, 4)
}

function looksLikeCodeContent(content, label = '', type = '') {
  const text = String(content || '')
  if (!text.trim()) return false
  if (String(type || '').toLowerCase() !== 'text') return true
  if (/```/.test(text)) return true
  if (/(json|diff|patch|bash|shell|command|tool|code)/i.test(String(label || ''))) return true
  const lines = text.split('\n')
  if (lines.length < 3) return false
  let score = 0
  if (/^\s{2,}\S/m.test(text)) score += 1
  if (/[{}[\]();<>=>]/.test(text)) score += 1
  if (/\b(function|const|let|var|class|def|fn|return|import|export|from|SELECT|INSERT|UPDATE|DELETE|CREATE|cargo|git|npm|pnpm|yarn|powershell)\b/i.test(text)) {
    score += 1
  }
  return score >= 2
}

function renderBlockViewerContent() {
  const content = String(state.blockViewer.content || '')
  if (state.blockViewer.markdown) {
    els.blockViewerContent.classList.remove('is-code')
    els.blockViewerContent.replaceChildren(renderMarkdown(content, {
      onFile: openFileReference, onError: error => setComposerStatus(error.message, true), locale: state.locale,
    }))
    return
  }
  const isCodeish = Boolean(state.blockViewer.line) || looksLikeCodeContent(content, state.blockViewer.title, state.blockViewer.kind)
  els.blockViewerContent.innerHTML = ''
  els.blockViewerContent.classList.toggle('is-code', isCodeish)
  els.blockViewerContent.classList.toggle('is-plain', !isCodeish)

  if (!isCodeish) {
    els.blockViewerContent.textContent = content
    return
  }

  const shell = document.createElement('div')
  shell.className = 'block-viewer-shell'

  const linesNode = document.createElement('div')
  linesNode.className = 'block-viewer-lines'

  content.split('\n').forEach((line, index) => {
    const lineNode = document.createElement('div')
    lineNode.className = 'block-viewer-line'

    const lineNumber = document.createElement('span')
    lineNumber.className = 'block-viewer-line-number'
    lineNumber.textContent = String(index + 1)

    const lineText = document.createElement('span')
    lineText.className = 'block-viewer-line-text'
    lineText.textContent = line || ' '

    lineNode.appendChild(lineNumber)
    lineNode.appendChild(lineText)
    linesNode.appendChild(lineNode)
  })

  shell.appendChild(linesNode)
  els.blockViewerContent.appendChild(shell)
}

function openBlockViewer({ title, content, line = null, markdown = false, actions = [] }) {
  const normalized = String(content || '')
  state.blockViewer = {
    title: title || 'block',
    content: normalized,
    kind: title || 'block', line,
    markdown,
    meta: t('message.viewerMeta', {
      type: title || 'block',
      chars: normalized.length,
      lines: lineCount(normalized),
    }),
  }
  els.blockViewerTitle.textContent = state.blockViewer.title
  for (const [index, id] of ['#block-viewer-action-button', '#block-viewer-secondary-button'].entries()) {
    const button = document.querySelector(id)
    const action = actions[index]
    button.hidden = !action
    button.textContent = action?.label || ''
    button.onclick = action ? () => Promise.resolve(action.run()).catch(error => setComposerStatus(error.message, true)) : null
  }
  els.blockViewerMeta.textContent = state.blockViewer.meta
  renderBlockViewerContent()
  els.blockViewerOverlay.classList.remove('is-hidden')
  els.blockViewer.classList.remove('is-hidden')
  els.blockViewer.setAttribute('aria-hidden', 'false')
  if (line) requestAnimationFrame(() => { const target = els.blockViewerContent.querySelectorAll('.block-viewer-line')[Math.max(0, line - 1)]; target?.classList.add('is-search-match'); target?.scrollIntoView({ block: 'center' }) })
}

function closeBlockViewer() {
  els.blockViewerOverlay.classList.add('is-hidden')
  els.blockViewer.classList.add('is-hidden')
  els.blockViewer.setAttribute('aria-hidden', 'true')
}

function refreshBlockViewer() {
  if (els.blockViewer.classList.contains('is-hidden')) return
  const content = state.blockViewer.content || ''
  els.blockViewerTitle.textContent = state.blockViewer.title || 'block'
  els.blockViewerMeta.textContent = t('message.viewerMeta', {
    type: state.blockViewer.title || 'block',
    chars: content.length,
    lines: lineCount(content),
  })
  renderBlockViewerContent()
}

function normalizeEvents(events) {
  const normalized = []
  ;(events || []).forEach((event) => {
    if (
      event?.type === 'assistant_text_delta' &&
      normalized.length &&
      normalized[normalized.length - 1].type === 'assistant_text_delta'
    ) {
      normalized[normalized.length - 1].text += getValue(event, 'text') || ''
      return
    }
    normalized.push({ ...event })
  })
  return normalized
}

function eventTitle(event) {
  switch (event.type) {
    case 'assistant_text_delta':
      return t('event.assistantOutput')
    case 'tool_call':
      return getValue(event, 'name') || t('event.toolCall')
    case 'tool_result':
      return getValue(event, 'tool_name', 'toolName') || t('event.toolResult')
    case 'usage':
      return t('event.tokenUsage')
    case 'message_stop':
      return t('event.messageStop')
    default:
      return event.type || 'event'
  }
}

function eventBody(event) {
  switch (event.type) {
    case 'assistant_text_delta':
      return (getValue(event, 'text') || '').trim() || 'Model is streaming text.'
    case 'tool_call':
      return JSON.stringify(getValue(event, 'input') || {}, null, 2)
    case 'tool_result': {
      const output = getValue(event, 'output')
      return typeof output === 'string' ? output : JSON.stringify(output || {}, null, 2)
    }
    case 'usage': {
      const usage = getValue(event, 'usage') || {}
      const inputTokens = Number(getValue(usage, 'input_tokens', 'inputTokens') || 0)
      const outputTokens = Number(getValue(usage, 'output_tokens', 'outputTokens') || 0)
      const cacheRead = Number(getValue(usage, 'cache_read_input_tokens', 'cacheReadInputTokens') || 0)
      const cacheCreate = Number(getValue(usage, 'cache_creation_input_tokens', 'cacheCreationInputTokens') || 0)
      return t('event.usage', {
        input: inputTokens,
        output: outputTokens,
        cacheRead,
        cacheCreate,
      })
    }
    case 'message_stop':
      return t('event.messageStopBody')
    default:
      return JSON.stringify(event, null, 2)
  }
}

let memoryLibrary, settingsPreferences, selectDefaultProject
const providerResults = new Map()
const turnOptions = new Map()
const conversationOptions = () => turnOptions.get(state.currentSessionId || 'draft') || {}
function chooseConversationOption(key, value) {
  const id = state.currentSessionId || 'draft'
  turnOptions.set(id, { ...conversationOptions(), [key]: value || null })
  renderComposerSettings()
}
// RENDER
let settingsReturnView = 'chat'
const assistantView = initAssistant({ request, t })
function setView(view) {
  if (!['chat', 'history', 'settings', 'assistant', 'schedules', 'memory'].includes(view)) return
  const enteringSettings = view === 'settings' && state.currentView !== 'settings'
  if (enteringSettings) settingsReturnView = state.currentView
  state.currentView = view
  if (view === 'history') renderHistoryList()
  if (view === 'chat' && state.unread.delete(state.currentSessionId)) renderSidebarSessions()
  els.body.classList.toggle('show-settings', view === 'settings')
  els.chatView.classList.toggle('is-hidden', view !== 'chat')
  els.historyView.classList.toggle('is-hidden', view !== 'history')
  els.settingsView.classList.toggle('is-hidden', view !== 'settings')
  assistantView.show(view === 'assistant')
  document.querySelector('#schedules-view').classList.toggle('is-hidden', view !== 'schedules')
  if (view === 'schedules') schedulesPage?.refresh()
  document.querySelector('#memory-view').classList.toggle('is-hidden', view !== 'memory')
  if (view === 'memory') { void loadMemoryData(); memoryLibrary?.refresh() }
  if (enteringSettings) {
    settingsPreferences?.refresh()
    document.querySelector('#settings-section-title').focus({ preventScroll: true })
  }
  document.querySelector('.sidebar-section').hidden = view !== 'chat' && view !== 'history'
  els.navButtons.forEach((button) => {
    const active = button.dataset.view === view
    button.classList.toggle('is-active', active)
    if (active) button.setAttribute('aria-current', 'page')
    else button.removeAttribute('aria-current')
  })
}

function updateSettingsHeading() {
  document.querySelector('#settings-section-title').textContent = t('settings.tab.' + state.settingsTab)
}
function returnFromSettings() {
  setView(settingsReturnView)
  els.navButtons.find(button => button.dataset.view === settingsReturnView)?.focus({ preventScroll: true })
}
function setSettingsTab(tab) {
  const requested = tab
  if (['skills', 'mcp', 'acp'].includes(tab)) tab = 'extensions'
  if (tab !== state.settingsTab) document.querySelector('.settings-pages').scrollTop = 0
  state.settingsTab = tab
  updateSettingsHeading()
  els.settingsTabs.forEach((button) => {
    const active = button.dataset.settingsTab === tab
    button.classList.toggle('is-active', active)
    button.setAttribute('role', 'tab')
    button.setAttribute('aria-selected', String(active))
    button.setAttribute('aria-controls', 'settings-' + button.dataset.settingsTab + '-panel')
    button.tabIndex = active ? 0 : -1
    const panel = document.querySelector('#settings-' + button.dataset.settingsTab + '-panel')
    button.id = 'settings-tab-' + button.dataset.settingsTab
    panel.setAttribute('role', 'tabpanel')
    panel.setAttribute('aria-labelledby', button.id)
    panel.classList.toggle('is-hidden', !active)
  })
  if (requested === 'acp') openDrawer('remote')
  if (requested === 'mcp' || requested === 'skills') document.querySelector('#settings-' + requested + '-panel').scrollIntoView({ block: 'nearest' })
}

function setDrawerMode(mode) {
  state.drawerMode = mode
  const activeChannel = getAcpChannelDefinition()
  const activeChannelConfig = findAcpChannelConfig(state.selectedChannelType)
  const titles = {
    provider: t('drawer.editProvider'),
    channel: t('drawer.editChannel', { name: activeChannelConfig?.label || t(activeChannel.nameKey) }),
    skill: state.selectedSkillDetail
      ? t('drawer.editSkill', { name: state.selectedSkillDetail.name })
      : t('drawer.createSkill'),
    remote: t('settings.remoteChannels'),
    goals: t('settings.editGoals'),
    memoryHelp: t('settings.memoryHelp'),
    memoryNew: t('memory.addNote'),
    mcp: state.selectedMcpName
      ? t('drawer.editMcp', { name: state.selectedMcpName })
      : t('drawer.createMcp'),
  }
  els.drawerTitle.textContent = titles[mode]
  els.drawerProviderPanel.classList.toggle('is-hidden', mode !== 'provider')
  els.drawerChannelPanel.classList.toggle('is-hidden', mode !== 'channel')
  els.drawerSkillPanel.classList.toggle('is-hidden', mode !== 'skill')
  els.drawerMcpPanel.classList.toggle('is-hidden', mode !== 'mcp')
  document.querySelector('#drawer-remote-panel').classList.toggle('is-hidden', mode !== 'remote')
  document.querySelector('#drawer-goals-panel').classList.toggle('is-hidden', mode !== 'goals')
  document.querySelector('#drawer-memory-new-panel').classList.toggle('is-hidden', mode !== 'memoryNew')
  document.querySelector('#drawer-memory-help').classList.toggle('is-hidden', mode !== 'memoryHelp')
}

let drawerSnapshot = null
let drawerOpener = null
const desktopShell = document.querySelector(".desktop-shell")
function drawerValues() {
  const form = els.settingsDrawer.querySelector('.drawer-panel:not(.is-hidden) form')
  return form ? JSON.stringify(Array.from(form.querySelectorAll('input, textarea, select'), control =>
    ['checkbox', 'radio'].includes(control.type) ? control.checked : control.value
  )) : null
}
function openDrawer(mode) {
  if (els.settingsDrawer.classList.contains('is-hidden')) drawerOpener = document.activeElement
  setDrawerMode(mode)
  drawerSnapshot = drawerValues()
  els.body.classList.add('is-drawer-open')
  els.drawerOverlay.classList.remove('is-hidden')
  els.settingsDrawer.classList.remove('is-hidden')
  els.settingsDrawer.setAttribute('aria-hidden', 'false')
  desktopShell.inert = true
  setDrawerStatus(t('drawer.ready'))
  queueMicrotask(() => {
    if (mode === 'provider') {
      els.providerProfileLabel.focus()
      return
    }
    if (mode === 'channel') {
      if (els.channelDiscordGuildId?.value.trim()) {
        els.channelDiscordGuildId.focus()
      } else {
        els.channelDiscordToken.focus()
      }
      return
    }
    if (mode === 'skill') {
      els.skillName.focus()
      return
    }
    if (mode === 'mcp') els.mcpName.focus()
    else if (mode === 'memoryNew') els.memoryRememberContent.focus()
    else if (mode === 'goals') document.querySelector('#memory-goals-form textarea').focus()
    else els.closeDrawerButton.focus()
  })
}

function closeDrawer() {
  if (drawerSnapshot !== null && drawerSnapshot !== drawerValues() && !window.confirm(state.locale === 'zh' ? '放弃未保存的修改？' : 'Discard unsaved changes?')) return
  drawerSnapshot = null
  els.body.classList.remove('is-drawer-open')
  els.drawerOverlay.classList.add('is-hidden')
  els.settingsDrawer.classList.add('is-hidden')
  desktopShell.inert = false
  els.settingsDrawer.setAttribute('aria-hidden', 'true')
  if (drawerOpener?.isConnected && drawerOpener !== document.body && drawerOpener.getClientRects().length) drawerOpener.focus()
  else if (state.drawerMode === 'memoryNew') document.querySelector('#memory-add-button').focus()
  else if (state.currentView === 'settings') document.querySelector('#settings-section-title').focus()
  drawerOpener = null
}

function toggleSidebar() {
  state.sidebarCollapsed = !state.sidebarCollapsed
  els.body.classList.toggle('sidebar-collapsed', state.sidebarCollapsed)
  els.sidebar.classList.toggle('is-collapsed', state.sidebarCollapsed)
}

function teamMemoryLabel(teamMemory) {
  if (!teamMemory) return t('teamMemory.notConfigured')
  if (getValue(teamMemory, 'last_error')) return t('teamMemory.error')
  if (getValue(teamMemory, 'running')) {
    return getValue(teamMemory, 'pending_changes') ? t('teamMemory.syncing') : t('teamMemory.running')
  }
  return getValue(teamMemory, 'endpoint') ? t('teamMemory.configured') : t('teamMemory.notConfigured')
}

function teamMemoryDetail(teamMemory) {
  if (!teamMemory) return t('teamMemory.none')
  const lastError = getValue(teamMemory, 'last_error')
  if (lastError) return compactText(lastError, 52)
  const pulled = Number(getValue(teamMemory, 'files_pulled') || 0)
  const pushed = Number(getValue(teamMemory, 'files_pushed') || 0)
  return getValue(teamMemory, 'endpoint')
    ? t('teamMemory.stats', { pulled, pushed })
    : t('teamMemory.none')
}

function computeSessionMetrics(session) {
  const metrics = {
    messageCount: 0,
    toolBlockCount: 0,
    totalTokens: 0,
    hasMemory: false,
  }
  if (!session) return metrics

  metrics.messageCount = safeCount(session.messages)
  metrics.hasMemory = Boolean(sessionMemoryContent(session))

  ;(session.messages || []).forEach((message) => {
    ;(message.blocks || []).forEach((block) => {
      if (block.type === 'tool_use' || block.type === 'tool_result') {
        metrics.toolBlockCount += 1
      }
    })
    const usage = message.usage || {}
    metrics.totalTokens += Number(getValue(usage, 'input_tokens', 'inputTokens') || 0)
    metrics.totalTokens += Number(getValue(usage, 'output_tokens', 'outputTokens') || 0)
    metrics.totalTokens += Number(getValue(usage, 'cache_creation_input_tokens', 'cacheCreationInputTokens') || 0)
    metrics.totalTokens += Number(getValue(usage, 'cache_read_input_tokens', 'cacheReadInputTokens') || 0)
  })

  return metrics
}

function workspaceKey(path) { return String(path || '').replace(/^\\\\\?\\/, '').replaceAll('\\', '/').replace(/\/$/, '').toLowerCase() }
function workspaceName(path) { return String(path || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path }

function workspaceRemoveButton(entry) {
  const button = document.createElement('button'); button.type = 'button'; button.className = 'workspace-remove'
  button.textContent = '×'
  const current = workspaceKey(entry.path) === workspaceKey(state.bootstrap?.cwd)
  button.title = current
    ? (state.locale === 'zh' ? '当前正在此项目工作，请先切换工作区再移除' : 'Switch workspaces before removing the current project')
    : (state.locale === 'zh' ? '从最近工作区移除，不删除文件或会话' : 'Remove from recent workspaces; keep files and conversations')
  button.setAttribute('aria-label', `${state.locale === 'zh' ? '移除工作区' : 'Remove workspace'} ${workspaceName(entry.path)}`)
  button.disabled = current
  button.addEventListener('click', async event => {
    event.preventDefault(); event.stopPropagation(); button.disabled = true
    try {
      state.workspaceEntries = await request(`/api/workspaces/${encodeURIComponent(entry.id)}`, { method: 'DELETE' })
      if (entry.id === localStorage.getItem('opencowork-default-workspace-id')) {
        localStorage.removeItem('opencowork-default-workspace-id')
        localStorage.removeItem('opencowork-default-workspace-path')
        document.querySelector('#default-project-path').textContent = state.bootstrap.cwd
      }
      renderSidebarSessions(); window.dispatchEvent(new Event('opencowork:workspaces-changed'))
      setComposerStatus(state.locale === 'zh' ? '已从最近工作区移除，文件和历史会话保留。' : 'Removed from recent workspaces. Files and conversations are kept.')
    } catch (error) { button.disabled = false; setComposerStatus(error.message, true) }
  })
  return button
}

function closeSessionMenu(restoreFocus = false) {
  document.querySelector('#session-context-menu').hidden = true
  document.querySelector('#session-context-button').setAttribute('aria-expanded', 'false')
  if (restoreFocus) document.querySelector('#session-context-button').focus()
}

function isRecoverableTurnFailure(message) {
  if (String(message?.role || '').toLowerCase() !== 'system') return false
  return messagePlainText(message).trim().startsWith('The preceding turn did not complete:')
}

function initSessionActions() {
  const context = document.querySelector('#session-context'), trigger = document.querySelector('#session-context-button')
  const menu = document.querySelector('#session-context-menu'), dialog = document.querySelector('#session-rename-dialog')
  const input = document.querySelector('#session-rename-input'), feedback = document.querySelector('#session-rename-status')
  const save = document.querySelector('#session-rename-save')
  const text = (zh, en) => state.locale === 'zh' ? zh : en
  let renameId = null
  function showMenu() {
    menu.hidden = false; menu.dataset.sessionId = state.currentSessionId || ''
    trigger.setAttribute('aria-expanded', 'true'); menu.querySelector('button:not(:disabled)').focus()
  }
  trigger.addEventListener('click', () => menu.hidden ? showMenu() : closeSessionMenu(true))
  trigger.addEventListener('keydown', event => { if (event.key === 'ArrowDown') { event.preventDefault(); showMenu() } })
  menu.addEventListener('keydown', event => {
    const items = [...menu.querySelectorAll('button:not(:disabled)')]
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault()
      const index = items.indexOf(document.activeElement)
      items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
    }
    if (event.key === 'Escape') { event.preventDefault(); closeSessionMenu(true) }
    if (event.key === 'Tab') closeSessionMenu()
  })
  document.addEventListener('pointerdown', event => { if (!context.contains(event.target)) closeSessionMenu() })
  context.addEventListener('focusout', event => { if (event.relatedTarget && !context.contains(event.relatedTarget)) closeSessionMenu() })
  document.querySelector('#session-reveal').addEventListener('click', async () => {
    const id = state.currentSessionId; closeSessionMenu(true)
    if (!id) return
    try { await request(`/api/sessions/${encodeURIComponent(id)}/reveal`, { method: 'POST' }) }
    catch (error) { setComposerStatus(error.message, true) }
  })
  document.querySelector('#session-rename').addEventListener('click', () => {
    closeSessionMenu()
    if (!state.currentSessionId || state.sending) return
    renameId = state.currentSessionId
    document.querySelector('#session-rename-heading').textContent = text('重命名会话', 'Rename conversation')
    document.querySelector('#session-rename-label').textContent = text('会话名称', 'Conversation name')
    document.querySelector('#session-rename-cancel').textContent = text('取消', 'Cancel')
    save.textContent = text('保存', 'Save'); save.disabled = false
    input.value = sessionDisplayTitle(currentSessionDescriptor(), state.currentSession)
    feedback.textContent = text('只修改会话名称，工作区位置保持不变。', 'Only the conversation name changes. Its workspace stays the same.')
    dialog.showModal(); input.focus(); input.select()
  })
  document.querySelector('#session-rename-cancel').addEventListener('click', () => dialog.close())
  dialog.addEventListener('close', () => { renameId = null; trigger.focus() })
  document.querySelector('#session-rename-form').addEventListener('submit', async event => {
    event.preventDefault()
    const id = renameId, title = input.value.trim()
    if (!id || save.disabled) return
    if (!title || [...title].length > 72 || /[\u0000-\u001f\u007f-\u009f]/.test(title)) {
      feedback.textContent = text('请输入 1–72 个字符的单行名称。', 'Enter a single-line name of 1–72 characters.'); return
    }
    save.disabled = true
    try {
      const session = await request(`/api/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ title }) })
      const descriptor = state.bootstrap?.sessions?.find(item => item.id === id)
      if (descriptor) descriptor.title = session.title
      if (state.currentSessionId === id) state.currentSession = session
      if (renameId === id) dialog.close()
      renderAll()
    } catch (error) { if (renameId === id) feedback.textContent = error.message }
    finally { save.disabled = false }
  })
}

function renderWorkspacePicker() {
  const button = document.querySelector('#workspace-picker-button'), path = state.bootstrap?.cwd || ''
  const active = Boolean(state.currentSessionId || state.currentSession || state.pendingTurn)
  document.querySelector('#composer-workspace-row').hidden = active
  document.querySelector('#session-context').hidden = !active
  const contextButton = document.querySelector('#session-context-button')
  document.querySelector('#session-context-title').textContent = sessionDisplayTitle(currentSessionDescriptor(), state.currentSession)
  document.querySelector('#session-context-workspace').textContent = workspaceName(path)
  contextButton.title = path
  contextButton.setAttribute('aria-label', state.locale === 'zh' ? '会话操作' : 'Conversation actions')
  contextButton.disabled = !state.currentSessionId || state.workspaceSwitching
  document.querySelector('#session-reveal').textContent = state.locale === 'zh' ? '在资源管理器中打开' : 'Open in file manager'
  document.querySelector('#session-rename').textContent = state.locale === 'zh' ? '重命名会话' : 'Rename conversation'
  document.querySelector('#session-rename').disabled = state.sending
  document.querySelector('#session-switch-workspace').textContent = state.locale === 'zh' ? '切换项目…' : 'Switch project…'
  if (!active || document.querySelector('#session-context-menu').dataset.sessionId !== state.currentSessionId) closeSessionMenu()
  button.textContent = `▱ ${workspaceName(path) || (state.locale === 'zh' ? '选择工作区' : 'Choose workspace')} ▾`
  button.title = path; button.setAttribute('aria-label', state.locale === 'zh' ? '选择工作区' : 'Choose workspace')
  button.disabled = (state.sending && !state.activeTurnId) || state.workspaceSwitching
  document.querySelector('#workspace-path-label').textContent = path
}

async function switchWorkspace(path, sessionId = null, match = null) {
  if (workspaceKey(path) === workspaceKey(state.bootstrap?.cwd) && !sessionId) return startNewSession()
  if (state.sending && !state.activeTurnId) return setComposerStatus(t('composer.waiting'))
  if (state.workspaceSwitching) return
  persistComposerDraft(); state.workspaceSwitching = true; updateComposerState(); renderWorkspacePicker()
  try {
    const workspace = await request('/api/workspaces/open', { method: 'POST', body: JSON.stringify({ path }) })
    const url = new URL(location.href); url.search = ''; url.searchParams.set('workspace', workspace.id)
    if (sessionId) url.searchParams.set('session', sessionId)
    if (match) { url.searchParams.set('message', String(match.messageIndex)); url.searchParams.set('archived', String(Boolean(match.archived))); url.searchParams.set('query', match.query || '') }
    location.assign(url.href)
  } catch (error) {
    document.querySelector('#workspace-dialog-status').textContent = error.message
    setComposerStatus(error.message, true); state.workspaceSwitching = false; updateComposerState(); renderWorkspacePicker()
  }
}

function initWorkspacePicker() {
  const dialog = document.querySelector('#workspace-dialog'), filter = document.querySelector('#workspace-search')
  const recent = document.querySelector('#workspace-recent-list'), feedback = document.querySelector('#workspace-dialog-status')
  const pathInput = document.querySelector('#workspace-directory-path'), folderList = document.querySelector('#workspace-directory-list')
  const open = document.querySelector('#workspace-directory-open'), browse = document.querySelector('#workspace-browse')
  const load = document.querySelector('#workspace-directory-load'), close = document.querySelector('#workspace-dialog-close')
  let selectedPath = '', browseVersion = 0, choosingDefault = false
  async function choose(path) {
    if (!choosingDefault) return switchWorkspace(path)
    const saved = await request('/api/workspaces/open', { method: 'POST', body: JSON.stringify({ path }) })
    localStorage.setItem('opencowork-default-workspace-id', saved.id)
    localStorage.setItem('opencowork-default-workspace-path', saved.path)
    document.querySelector('#default-project-path').textContent = saved.path
    dialog.close()
  }
  const select = path => { void choose(path).catch(e => { feedback.textContent = e.message }) }
  const text = (zh, en) => state.locale === 'zh' ? zh : en
  function folderButton(label, path, action) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'workspace-folder'
    button.textContent = label; button.title = path
    button.addEventListener('click', () => action(path)); return button
  }
  function renderRecent() {
    recent.replaceChildren(...state.workspaceEntries.filter(w => w.path.toLowerCase().includes(filter.value.toLowerCase())).map(w => {
      const selected = workspaceKey(w.path) === workspaceKey(state.bootstrap?.cwd)
      const row = document.createElement('div'); row.className = 'workspace-recent-row'
      row.append(folderButton(`▱ ${workspaceName(w.path)}${selected ? '  ✓' : ''}`, w.path, select), workspaceRemoveButton(w))
      return row
    }))
    if (!recent.children.length) recent.textContent = text('没有匹配的工作区', 'No matching workspaces')
  }
  async function browseDirectory(path) {
    const version = ++browseVersion; selectedPath = ''; open.disabled = true; feedback.textContent = text('正在读取文件夹…', 'Loading folders…')
    try {
      const data = await request(`/api/workspaces/directories?path=${encodeURIComponent(path)}`)
      if (version !== browseVersion) return
      selectedPath = data.path; pathInput.value = data.path
      folderList.replaceChildren(...(data.parent ? [folderButton(text('↑ 上一级', '↑ Parent folder'), data.parent, browseDirectory)] : []), ...data.folders.map(p => folderButton(`▱ ${workspaceName(p)}`, p, browseDirectory)))
      document.querySelector('#workspace-drives').replaceChildren(...data.drives.map(p => folderButton(p, p, browseDirectory)))
      feedback.textContent = data.truncated ? text('仅显示前 1000 个文件夹，可输入完整路径打开。', 'Showing up to 1,000 folders. Enter a full path to open another.') : data.folders.length ? '' : text('此文件夹没有子目录，可以直接在这里工作。', 'No subfolders. You can work in this folder.')
      open.disabled = false
    } catch (error) { if (version === browseVersion) { folderList.replaceChildren(); feedback.textContent = error.message } }
  }
  async function openPicker(makeDefault = false) {
    choosingDefault = makeDefault
    if (state.sending && !state.activeTurnId) return setComposerStatus(t('composer.waiting'))
    document.querySelector('#workspace-dialog-title').textContent = makeDefault ? text('选择默认项目', 'Choose default project') : text('选择工作区', 'Choose workspace')
    filter.placeholder = text('搜索最近工作区', 'Search recent workspaces'); filter.setAttribute('aria-label', filter.placeholder)
    close.setAttribute('aria-label', t('common.close')); browse.textContent = text('打开文件夹…', 'Open folder…')
    load.textContent = text('读取', 'Load'); open.textContent = text('在此文件夹中工作', 'Work in this folder')
    pathInput.setAttribute('aria-label', text('文件夹路径', 'Folder path')); pathInput.placeholder = text('输入文件夹完整路径', 'Enter an absolute folder path')
    document.querySelector('#workspace-directory-browser').hidden = true
    feedback.textContent = ''; filter.value = ''; renderRecent(); dialog.showModal(); filter.focus()
    try { state.workspaceEntries = await request('/api/workspaces'); renderRecent() } catch (error) { feedback.textContent = error.message }
  }
  selectDefaultProject = () => openPicker(true)
  document.querySelector('#workspace-picker-button').addEventListener('click', () => openPicker())
  document.querySelector('#session-switch-workspace').onclick = () => { closeSessionMenu(); void openPicker() }
  close.addEventListener('click', () => dialog.close())
  dialog.addEventListener('click', event => { if (event.target === dialog) { const r = dialog.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dialog.close() } })
  filter.addEventListener('input', renderRecent)
  window.addEventListener('opencowork:workspaces-changed', renderRecent)
  browse.addEventListener('click', () => { document.querySelector('#workspace-directory-browser').hidden = false; void browseDirectory(state.bootstrap?.cwd || state.workspaceEntries[0]?.path || '') })
  load.addEventListener('click', () => browseDirectory(pathInput.value))
  pathInput.addEventListener('input', () => { ++browseVersion; selectedPath = ''; open.disabled = true })
  pathInput.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); void browseDirectory(pathInput.value) } })
  open.addEventListener('click', () => { if (selectedPath) select(selectedPath) })
  const grouping = document.createElement('select'); grouping.id = 'sidebar-grouping'; grouping.className = 'sidebar-grouping'
  for (const [value, label] of [['project', '项目'], ['time', '时间']]) { const option = document.createElement('option'); option.value = value; option.textContent = label; grouping.append(option) }
  grouping.addEventListener('change', () => { state.sidebarGrouping = grouping.value; localStorage.setItem('opencowork-sidebar-grouping', grouping.value); renderSidebarSessions() })
  document.querySelector('.sidebar-section-header').prepend(grouping)
}

function renderComposerSettings() {
  const provider = state.bootstrap?.provider || {}
  els.composerPermission.value = conversationOptions().permissionMode || state.bootstrap?.permissionMode || 'danger-full-access'
  els.composerPermission.setAttribute('aria-label', t('field.permission'))
  els.composerPermission.title = permissionModeLabel(els.composerPermission.value)
  els.composerModel.setAttribute('aria-label', state.locale === 'zh' ? '选择模型' : 'Choose model')
  const profiles = currentProviderProfiles().filter(profile => profile.apiFormat !== 'decisions')
  const options = profiles.map(profile => {
    const option = document.createElement('option')
    option.value = profile.id
    option.textContent = profile.model || profile.label
    option.title = `${profile.label} · ${profile.model || ''}`
    return option
  })
  if (!profiles.some(p => p.active)) {
    const option = document.createElement('option'); option.value = ''; option.textContent = provider.model || t('status.modelFallback'); options.unshift(option)
  }
  const manage = document.createElement('option'); manage.value = '__configure__'; manage.textContent = state.locale === 'zh' ? '配置模型…' : 'Configure models…'; options.push(manage)
  els.composerModel.replaceChildren(...options)
  els.composerModel.value = conversationOptions().providerProfileId || profiles.find(p => p.active)?.id || ''
  const reasoning = document.querySelector('#composer-reasoning')
  if (reasoning) reasoning.value = conversationOptions().reasoningEffort || ''
  const defaultModel = document.querySelector('#default-provider-select')
  defaultModel.replaceChildren(...profiles.map(profile => new Option(profile.label + ' · ' + profile.model, profile.id)))
  defaultModel.value = profiles.find(profile => profile.active)?.id || ''
  els.composerModel.title = provider.model || t('status.modelFallback')
}


function renderShellMeta() {
  renderWorkspacePicker()
  renderComposerSettings()
  const provider = state.bootstrap?.provider || {}
  els.runtimeModel.textContent = provider.model || t('status.modelFallback')
  els.runtimePermission.textContent = permissionModeLabel(state.bootstrap?.permissionMode || t('status.permissionFallback'))
  els.providerPersisted.textContent = provider.persisted ? t('status.providerSaved') : t('status.providerDefault')
  els.teamMemoryState.textContent = `${state.locale === 'zh' ? '团队记忆同步' : 'Team memory sync'}：${teamMemoryLabel(state.bootstrap?.teamMemorySync)}`
  els.teamMemoryState.title = state.locale === 'zh' ? '可选的团队记忆同步服务，与模型、电脑控制的配置无关。' : 'Optional shared memory service, separate from model and computer settings.'
  const settingsPath = state.bootstrap?.cwd || ''
  els.settingsWorkspaceChip.textContent = settingsPath ? workspaceName(settingsPath) : ''
  els.settingsWorkspaceChip.title = settingsPath
  if (els.localeCurrentValue) {
    els.localeCurrentValue.textContent =
      state.locale === 'zh' ? t('locale.current.zh') : t('locale.current.en')
  }
}


function currentMemoryDocuments() {
  return state.memory.overview?.documents || []
}

function memoryDocumentKey(document) {
  if (!document) return ''
  return `${document.scope}:${document.relativePath}:${document.activeSession ? 'active' : 'static'}`
}

function filteredMemoryDocuments() {
  const documents = currentMemoryDocuments()
  const query = state.memory.search.trim().toLowerCase()
  return documents.filter((document) => {
    const matchesScope = state.memory.filter === 'all' || document.scope === state.memory.filter
    if (!matchesScope) return false
    if (!query) return true
    if (state.memory.searchMatches?.query === query) {
      return state.memory.searchMatches.keys.has(memoryDocumentKey(document))
    }
    const haystack = [document.title, document.description, document.relativePath, document.path]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    return haystack.includes(query)
  })
}

function memoryDocumentFileLabel(document) {
  const normalized = String(document?.relativePath || '').replace(/\\/g, '/')
  const fileName = normalized.split('/').filter(Boolean).pop() || normalized || document?.title || '-'
  return fileName.replace(/\.[^.]+$/, '')
}

function memoryDocumentGroupKey(document) {
  if (document.scope === 'personal') return 'personal'
  if (document.scope === 'session') return 'session'
  if (document.scope === 'project' && document.kind === 'entrypoint') return 'project-entry'
  if (document.scope === 'project') return 'project-notes'
  if (document.scope === 'team' && document.kind === 'entrypoint') return 'team-entry'
  return 'team-notes'
}

function memoryDocumentGroupConfig(groupKey) {
  switch (groupKey) {
    case 'personal':
      return { title: t('memory.personalTitle'), copy: t('memory.personalUsage') }
    case 'project-entry':
      return {
        title: t('memory.group.projectEntryTitle'),
        copy: t('memory.group.projectEntryCopy'),
      }
    case 'project-notes':
      return {
        title: t('memory.group.projectNotesTitle'),
        copy: t('memory.group.projectNotesCopy'),
      }
    case 'team-entry':
      return {
        title: t('memory.group.teamEntryTitle'),
        copy: t('memory.group.teamEntryCopy'),
      }
    case 'team-notes':
      return {
        title: t('memory.group.teamNotesTitle'),
        copy: t('memory.group.teamNotesCopy'),
      }
    default:
      return {
        title: t('memory.group.sessionTitle'),
        copy: t('memory.group.sessionCopy'),
      }
  }
}

function memoryDocumentTypeLabel(document) {
  if (document.scope === 'personal') return t('memory.personalTitle')
  if (document.scope === 'session') return t('memory.docType.session')
  if (document.scope === 'project' && document.kind === 'entrypoint') return t('memory.docType.projectEntry')
  if (document.scope === 'project') return t('memory.docType.projectNote')
  if (document.scope === 'team' && document.kind === 'entrypoint') return t('memory.docType.teamEntry')
  return t('memory.docType.teamNote')
}

function memoryDocumentUsageLabel(document) {
  if (document.scope === 'personal') return t('memory.personalUsage')
  if (document.scope === 'session') return t('memory.doc.sessionUsage')
  if (document.scope === 'project' && document.kind === 'entrypoint') return t('memory.doc.projectEntryUsage')
  if (document.scope === 'project') return t('memory.doc.projectNoteUsage')
  if (document.scope === 'team' && document.kind === 'entrypoint') return t('memory.doc.teamEntryUsage')
  return t('memory.doc.teamNoteUsage')
}

function memoryDocumentDisplayTitle(document) {
  if (document.scope === 'personal') return t('memory.personalTitle')
  if (document.scope === 'session') return t('memory.doc.sessionTitle')
  if (document.scope === 'project' && document.kind === 'entrypoint') return t('memory.doc.projectEntryTitle')
  if (document.scope === 'team' && document.kind === 'entrypoint') return t('memory.doc.teamEntryTitle')
  return document.title || memoryDocumentFileLabel(document)
}

function renderMemoryPanel() {
  if (els.memorySearch) {
    els.memorySearch.value = state.memory.search
  }
  if (els.memoryScopeFilter) {
    els.memoryScopeFilter.value = state.memory.filter
  }
  if (els.memoryGuidePanel) {
    els.memoryGuidePanel.classList.toggle('is-hidden', !state.memory.guideOpen)
  }
  if (els.memoryGuideButton) {
    els.memoryGuideButton.classList.toggle('is-active', state.memory.guideOpen)
  }
  renderMemoryGuide()
  renderMemoryList()
  renderMemoryEditor()
}

function renderMemoryGuide() {
  if (!els.memoryGuideGrid || !els.memoryGuideSteps) return
  els.memoryGuideGrid.innerHTML = ''
  els.memoryGuideSteps.innerHTML = ''
  const overview = state.memory.overview

  const sections = [
    {
      title: t('memory.guide.projectTitle'),
      copy: t('memory.guide.projectCopy'),
      load: t('memory.guide.projectLoad'),
      file: t('memory.guide.projectFile'),
      location: overview?.projectEntrypointPath || '-',
    },
    {
      title: t('memory.guide.teamTitle'),
      copy: t('memory.guide.teamCopy'),
      load: t('memory.guide.teamLoad'),
      file: t('memory.guide.teamFile'),
      location: overview?.teamEntrypointPath || '-',
    },
    {
      title: t('memory.guide.sessionTitle'),
      copy: t('memory.guide.sessionCopy'),
      load: t('memory.guide.sessionLoad'),
      file: t('memory.guide.sessionFile'),
      location: overview?.activeSessionMemoryPath || t('memory.guide.sessionPathMissing'),
    },
    {
      title: t('memory.guide.noteTitle'),
      copy: t('memory.guide.noteCopy'),
      load: t('memory.guide.noteLoad'),
      file: t('memory.guide.noteFile'),
      location: [overview?.projectMemoryRoot, overview?.teamMemoryRoot].filter(Boolean).join('\n') || '-',
    },
  ]

  sections.forEach((section) => {
    const card = document.createElement('article')
    card.className = 'memory-guide-card'

    const title = document.createElement('strong')
    title.textContent = section.title

    const copy = document.createElement('p')
    copy.className = 'memory-guide-copy'
    copy.textContent = section.copy

    const detailList = document.createElement('dl')
    detailList.className = 'memory-guide-detail-list'

    ;[
      [t('memory.guide.loadLabel'), section.load],
      [t('memory.guide.fileLabel'), section.file],
      [t('memory.guide.locationLabel'), section.location],
    ].forEach(([label, value]) => {
      const row = document.createElement('div')
      const dt = document.createElement('dt')
      dt.textContent = label
      const dd = document.createElement('dd')
      dd.textContent = value
      dd.title = value
      row.appendChild(dt)
      row.appendChild(dd)
      detailList.appendChild(row)
    })

    card.appendChild(title)
    card.appendChild(copy)
    card.appendChild(detailList)
    els.memoryGuideGrid.appendChild(card)
  })

  const steps = document.createElement('article')
  steps.className = 'memory-guide-steps-card'

  const heading = document.createElement('strong')
  heading.textContent = t('memory.guide.stepsTitle')

  const list = document.createElement('ol')
  list.className = 'memory-guide-step-list'
  ;[
    t('memory.guide.step1'),
    t('memory.guide.step2'),
    t('memory.guide.step3'),
    t('memory.guide.step4'),
  ].forEach((line) => {
    const item = document.createElement('li')
    item.textContent = line
    list.appendChild(item)
  })

  steps.appendChild(heading)
  steps.appendChild(list)

  const openHint = document.createElement('p')
  openHint.className = 'memory-guide-copy'
  openHint.textContent = t('memory.guide.openHint')
  steps.appendChild(openHint)

  els.memoryGuideSteps.appendChild(steps)
}

function renderMemoryList() {
  if (!els.memoryList) return
  const all = currentMemoryDocuments()
  const visible = filteredMemoryDocuments()
  if (els.memoryCountChip) {
    els.memoryCountChip.textContent = t('memory.countSummary', { count: visible.length })
  }
  els.memoryList.innerHTML = ''

  if (!all.length) {
    els.memoryList.innerHTML = `<div class="settings-empty">${t(state.memory.loading ? 'memory.loading' : 'memory.empty')}</div>`
    return
  }
  if (!visible.length) {
    const key = state.memory.search.trim() || state.memory.filter !== 'all' ? 'memory.noMatch' : 'memory.empty'
    els.memoryList.innerHTML = `<div class="settings-empty">${t(key)}</div>`
    return
  }

  const groupOrder = ['project-entry', 'project-notes', 'personal', 'team-entry', 'team-notes', 'session']
  const grouped = new Map(groupOrder.map((key) => [key, []]))
  visible.forEach((document) => {
    const groupKey = memoryDocumentGroupKey(document)
    grouped.get(groupKey)?.push(document)
  })

  groupOrder.forEach((groupKey) => {
    const documents = grouped.get(groupKey) || []
    if (!documents.length) return

    const section = document.createElement('section')
    section.className = 'memory-group'

    const title = document.createElement('h4')
    title.textContent = memoryDocumentGroupConfig(groupKey).title
    section.append(title)
    documents.slice()
      .sort((left, right) => String(left.relativePath || '').localeCompare(String(right.relativePath || '')))
      .forEach(entry => {
        const item = document.createElement('button')
        item.type = 'button'
        item.className = 'memory-document-row'
        item.setAttribute('aria-pressed', String(state.memory.selectedKey === memoryDocumentKey(entry)))
        const label = document.createElement('span')
        label.textContent = memoryDocumentDisplayTitle(entry)
        label.title = entry.relativePath
        item.append(label)
        if (!entry.exists) {
          const hint = document.createElement('small')
          hint.textContent = t('memory.missing')
          item.append(hint)
        }
        item.addEventListener('click', async () => {
          if (item.getAttribute('aria-pressed') === 'true' || !confirmMemoryDiscard()) return
          const restoreFocus = document.activeElement === item
          try {
            await selectMemoryDocument(entry)
            if (restoreFocus) els.memoryList.querySelector('[aria-pressed=true]')?.focus()
          } catch (error) {
            setMemoryEditorFeedback(error.message, true)
          }
        })
        section.append(item)
      })

    els.memoryList.appendChild(section)
  })
}

function confirmMemoryDiscard() {
  return !state.memory.editing || state.memory.draftContent === state.memory.originalContent
    || window.confirm(state.locale === 'zh' ? '放弃这篇笔记的未保存修改？' : 'Discard unsaved changes to this note?')
}

function setMemoryEditorFeedback(message, isError = false) {
  els.memoryEditorStatus.textContent = message
  els.memoryEditorStatus.hidden = !message
  els.memoryEditorStatus.dataset.tone = isError ? 'error' : 'default'
}

function renderMemoryEditor() {
  const doc = state.memory.selectedDocument
  const editing = Boolean(doc && state.memory.editing)
  const edit = document.querySelector('#memory-edit-button')
  const read = document.querySelector('#memory-document-preview')
  const material = document.querySelector('#memory-material-button')
  const versions = document.querySelector('#memory-versions-button')
  els.memorySourceButton.hidden = !doc?.sourceSession
  material.hidden = !doc?.sourceMaterial
  versions.hidden = !doc?.exists || doc.scope === 'session'
  material.textContent = state.locale === 'zh' ? '查看资料出处' : 'View material citation'
  versions.textContent = state.locale === 'zh' ? '历史版本' : 'Version history'
  edit.hidden = !doc || editing
  read.hidden = editing
  els.memoryContent.hidden = !editing
  els.memorySaveButton.hidden = !editing
  els.memoryReloadButton.hidden = !editing
  els.memoryDeleteButton.hidden = !editing || !doc?.exists
  setMemoryEditorFeedback('')
  if (!editing) {
    const content = state.memory.originalContent
      .replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
      .replace(/<!--[^]*?-->/g, '').trim()
    if (content) {
      read.replaceChildren(renderMarkdown(content, {
        locale: state.locale, onFile: openFileReference,
        onError: error => setMemoryEditorFeedback(error.message, true),
      }))
    } else {
      read.textContent = doc
        ? (state.locale === 'zh' ? '这篇笔记还是空的。点击编辑即可补充内容。' : 'This note is empty. Choose Edit to add something.')
        : t('memory.editorReady')
    }
  }
  if (!doc) {
    els.memoryEditorTitle.textContent = t('memory.editorTitle')
    els.memoryEditorCopy.textContent = t('memory.editorCopy')
    els.memoryEditorScope.textContent = '-'
    els.memoryEditorType.textContent = '-'
    els.memoryEditorUsage.textContent = '-'
    els.memoryEditorRelativePath.textContent = '-'
    els.memoryEditorPath.textContent = '-'
    els.memoryEditorUpdated.textContent = '-'
    els.memoryContent.value = ''
    els.memoryContent.disabled = true
    els.memorySaveButton.disabled = true
    els.memoryReloadButton.disabled = true
    els.memoryDeleteButton.disabled = true
    els.memoryCopyPathButton.disabled = true
    return
  }

  els.memoryEditorTitle.textContent = memoryDocumentDisplayTitle(doc)
  els.memoryEditorCopy.textContent = memoryDocumentUsageLabel(doc)
  els.memoryEditorScope.textContent = t(`memory.scope.${doc.scope}`)
  els.memoryEditorType.textContent = memoryDocumentTypeLabel(doc)
  els.memoryEditorUsage.textContent = memoryDocumentUsageLabel(doc)
  els.memoryEditorRelativePath.textContent = doc.relativePath
  els.memoryEditorRelativePath.title = doc.relativePath
  els.memoryEditorPath.textContent = compactText(doc.path, 72)
  els.memoryEditorPath.title = doc.path
  els.memoryEditorUpdated.textContent = doc.updatedAtUnixMs ? toLocaleTimestamp(doc.updatedAtUnixMs) : '-'
  if (els.memoryContent.value !== state.memory.draftContent) els.memoryContent.value = state.memory.draftContent
  els.memoryContent.disabled = false
  els.memorySaveButton.disabled = false
  els.memoryReloadButton.disabled = false
  els.memoryDeleteButton.disabled = !doc.exists
  els.memoryCopyPathButton.disabled = false
}

function permissionModeLabel(value) {
  switch (String(value || '').toLowerCase()) {
    case 'danger-full-access':
      return t('permission.mode.danger')
    case 'workspace-write':
      return t('permission.mode.workspace')
    case 'read-only':
      return t('permission.mode.readonly')
    default:
      return value || '-'
  }
}

function currentProviderProfiles() {
  return [...(state.bootstrap?.providerProfiles || [])].sort((left, right) => {
    if (left.active !== right.active) return left.active ? -1 : 1
    return String(left.label || '').localeCompare(String(right.label || ''))
  })
}

function selectedProviderProfile() {
  const profiles = state.bootstrap?.providerProfiles || []
  return profiles.find(profile => profile.id === state.selectedProviderProfileId) || null
}

const sidebarPager = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (entry.isIntersecting && entry.target.isConnected) entry.target.click()
  }
}, { root: els.sessionList, rootMargin: '80px' })

function renderSidebarSessions() {
  sidebarPager.disconnect()
  const sessions = sortedSessions(state.bootstrap?.sessions || [])
  const query = state.sessionFilter.trim().toLowerCase()
  const visible = query
    ? sessions.filter((session) => matchesSessionQuery(session, query))
    : sessions

  const grouping = document.querySelector('#sidebar-grouping')
  if (grouping) { grouping.value = state.sidebarGrouping; grouping.setAttribute('aria-label', state.locale === 'zh' ? '会话分类' : 'Group conversations'); grouping.options[0].textContent = state.locale === 'zh' ? '项目' : 'Projects'; grouping.options[1].textContent = state.locale === 'zh' ? '时间' : 'Timeline' }
  els.sessionList.innerHTML = ''
  if (!visible.length && (query || state.sidebarGrouping !== 'project')) {
    els.sessionList.innerHTML = query
      ? `<div class="sidebar-empty">${t('sidebar.noMatch')}</div>`
      : `<div class="sidebar-empty">${t('sidebar.empty')}</div>`
    return
  }

  const groups = new Map()
  const occupied = new Set(sessions.map(item => workspaceKey(item.workspace)))
  const zh = state.locale === 'zh'
  function getGroup(path, label, pinned = false) {
    const key = pinned ? 'pinned:' : state.sidebarGrouping === 'project' ? workspaceKey(path) : 'time:' + label
    if (groups.has(key)) return groups.get(key)
    const section = document.createElement('details'); section.className = 'sidebar-project'
    const local = !path || state.sidebarGrouping !== 'project' || workspaceKey(path) === workspaceKey(state.bootstrap?.cwd)
    const initiallyOpen = Boolean(query) || (!state.collapsedProjects.has(key) && (local || state.expandedProjects.has(key)))
    section.open = initiallyOpen
    const summary = document.createElement('summary'), name = document.createElement('span')
    name.textContent = label; summary.append(name); summary.title = path || label
    if (path && state.sidebarGrouping === 'project') {
      const open = document.createElement('button'); open.type = 'button'; open.className = 'sidebar-project-open'; open.textContent = '↗'
      open.title = state.locale === 'zh' ? '在此项目中新建会话' : 'New chat in this project'
      open.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); void switchWorkspace(path) })
      summary.append(open)
      const entry = state.workspaceEntries.find(w => workspaceKey(w.path) === workspaceKey(path))
      if (entry && !occupied.has(workspaceKey(path))) {
        summary.append(workspaceRemoveButton(entry))
      }
      section.classList.toggle('is-current', workspaceKey(path) === workspaceKey(state.bootstrap?.cwd))
    }
    const body = document.createElement('div'); body.className = 'sidebar-project-sessions'
    const items = []
    let limit = 0
    const more = document.createElement('button')
    more.type = 'button'
    more.className = 'sidebar-more'
    function nextPage() {
      sidebarPager.unobserve(more)
      more.remove()
      for (const [item, age] of items.slice(limit, limit + 40)) renderRow(body, item, age)
      limit += 40
      if (limit < items.length) {
        more.textContent = (zh ? '更多会话 · ' : 'More chats · ') + (items.length - limit)
        body.append(more)
        sidebarPager.observe(more)
      }
    }
    more.onclick = nextPage
    section.append(summary, body)
    els.sessionList.append(section)
    groups.set(key, { items, populate: () => { if (section.open && !limit) nextPage() } })
    let open = initiallyOpen
    section.addEventListener('toggle', () => {
      if (open === section.open || !section.isConnected) return
      open = section.open
      if (!query) {
        state.collapsedProjects[open ? 'delete' : 'add'](key)
        state.expandedProjects[open ? 'add' : 'delete'](key)
        saveKeys('collapsed', state.collapsedProjects)
        saveKeys('expanded', state.expandedProjects)
      }
      if (open && !limit) nextPage()
    })
    return groups.get(key)
  }
  const pinned = visible.some(row => state.pinned.has(row.id)) ? getGroup('', zh ? '置顶' : 'Pinned', true) : null
  if (state.sidebarGrouping === 'project' && !query) {
    const paths = [state.bootstrap?.cwd, ...state.workspaceEntries.map(w => w.path)].filter(Boolean)
    paths.forEach(path => getGroup(path, workspaceName(path)))
  }
  visible.forEach((session) => {
    const path = session.workspace
    const age = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(session.updatedAtUnixMs).setHours(0, 0, 0, 0)) / 86400000)
    const label = state.sidebarGrouping === 'project' ? (path ? workspaceName(path) : (state.locale === 'zh' ? '未归属项目' : 'Unassigned')) : t(age <= 0 ? 'history.today' : age === 1 ? 'history.yesterday' : 'history.earlier')
    const group = state.pinned.has(session.id) ? pinned : getGroup(path, label)
    group.items.push([session, age])
  })
  for (const group of groups.values()) group.populate()

  function renderRow(container, session, age) {
    const row = document.createElement('div')
    row.className = `conversation-item${state.currentSessionId === session.id ? ' is-active' : ''}`

    const infoButton = document.createElement('button')
    infoButton.type = 'button'
    infoButton.className = 'conversation-main'
    infoButton.addEventListener('click', async () => {
      setView('chat')
      await loadSession(session.id)
    })

    const title = document.createElement('span')
    title.className = 'conversation-title'
    title.textContent = sessionDisplayTitle(session)
    title.title = title.textContent + (session.workspace ? ' · ' + session.workspace : '')

    const footer = document.createElement('div')
    footer.className = 'conversation-footer'

    const updated = document.createElement('span')
    updated.className = 'conversation-updated'
    updated.textContent = age <= 0 ? new Date(session.updatedAtUnixMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : `${age}${state.locale === 'zh' ? '天' : 'd'}`
    updated.title = toLocaleTimestamp(session.updatedAtUnixMs)

    const statePill = document.createElement('span')
    const stateKey = sessionStateKey(session.id)
    statePill.className = `conversation-state conversation-state--${stateKey}`
    statePill.textContent = sessionStateLabel(session.id)

    if (['running', 'interrupted', 'unread', 'draft'].includes(stateKey)) {
      statePill.title = statePill.textContent
      statePill.setAttribute('aria-label', statePill.title)
      statePill.textContent = ''
      footer.append(statePill)
    } else footer.append(updated)
    row.dataset.sessionId = session.id
    const pin = document.createElement('button')
    const isPinned = state.pinned.has(session.id)
    pin.type = 'button'
    pin.className = 'conversation-pin'
    pin.textContent = isPinned ? '★' : '☆'
    pin.title = isPinned ? (zh ? '取消置顶' : 'Unpin') : (zh ? '置顶' : 'Pin')
    pin.setAttribute('aria-label', pin.title)
    pin.onclick = () => {
      state.pinned[isPinned ? 'delete' : 'add'](session.id)
      saveKeys('pinned', state.pinned)
      state.collapsedProjects.delete('pinned:')
      saveKeys('collapsed', state.collapsedProjects)
      renderSidebarSessions()
      if (!isPinned) els.sessionList.scrollTop = 0
    }

    infoButton.appendChild(title)
    infoButton.appendChild(footer)

    const deleteButton = document.createElement('button')
    deleteButton.type = 'button'
    deleteButton.className = 'conversation-delete'
    deleteButton.textContent = '×'
    deleteButton.title = t('message.deleteSession')
    deleteButton.addEventListener('click', async (event) => {
      event.stopPropagation()
      await deleteSession(session.id)
    })

    deleteButton.disabled = state.turns.has(session.id)
    row.append(infoButton, pin, deleteButton)
    container.appendChild(row)
  }
}

function renderChatSummary() {
  const descriptor = currentSessionDescriptor()
  const activeMessages = buildVisibleMessages()
  const metrics = computeSessionMetrics({
    messages: activeMessages,
    currentSessionMemory: sessionMemoryContent(state.currentSession),
  })
  const hasSurface = Boolean(state.currentSessionId || state.currentSession || state.pendingTurn)
  const displayTitle = sessionDisplayTitle(descriptor, state.currentSession)

  els.summaryMessages.textContent = String(metrics.messageCount)
  els.summaryTools.textContent = String(metrics.toolBlockCount)
  els.summaryTokens.textContent = String(metrics.totalTokens)
  els.summaryMemory.textContent = metrics.hasMemory ? t('metric.loaded') : t('metric.notLoaded')

  if (!hasSurface) {
    els.chatEmptyState.classList.remove('is-hidden')
    els.sessionBanner.classList.add('is-hidden')
    els.metricsGrid.classList.add('is-hidden')
    els.messageToolbar.classList.add('is-hidden')
    if (els.sessionOverviewDrawer) {
      els.sessionOverviewDrawer.classList.add('is-hidden')
    }
    els.chatTitle.textContent = t('session.defaultTitle')
    els.chatSubtitle.textContent = t('session.defaultSubtitle')
    els.currentSessionChip.textContent = t('session.empty')
    els.currentSessionChip.title = ''
    els.sessionUpdatedChip.textContent = t('session.waiting')
    if (els.sessionCopyIdButton) els.sessionCopyIdButton.disabled = true
    return
  }

  els.chatEmptyState.classList.add('is-hidden')
  els.sessionBanner.classList.remove('is-hidden')
  els.metricsGrid.classList.remove('is-hidden')
  els.messageToolbar.classList.remove('is-hidden')
  els.chatTitle.textContent = displayTitle
  els.chatSubtitle.textContent = ''
  els.currentSessionChip.textContent = ''
  els.currentSessionChip.title = ''
  els.sessionUpdatedChip.textContent = state.pendingTurn
    ? t(state.pendingTurn.phase === 'streaming' ? 'composer.streaming' : 'composer.waiting')
    : descriptor
      ? t('session.updated', { time: toLocaleTimestamp(descriptor.updatedAtUnixMs) })
      : t('session.loaded')
  if (els.sessionCopyIdButton) els.sessionCopyIdButton.disabled = !state.currentSessionId
}

function renderWorkspaceMeta() {
  els.workspaceCwd.textContent = compactText(state.bootstrap?.cwd || '-')
  els.workspaceCwd.title = state.bootstrap?.cwd || ''
  els.workspaceSettings.textContent = compactText(state.bootstrap?.settingsFile || '-')
  els.workspaceSettings.title = state.bootstrap?.settingsFile || ''
  const detail = teamMemoryDetail(state.bootstrap?.teamMemorySync)
  els.teamMemoryDetail.textContent = detail
  els.teamMemoryDetail.title = detail
  const sessions = sortedSessions(state.bootstrap?.sessions || [])
  const query = state.sessionFilter.trim().toLowerCase()
  const visible = query
    ? sessions.filter((session) => matchesSessionQuery(session, query))
    : sessions
  els.sessionMeta.textContent = t('workspace.visible', { count: visible.length })
}

function renderTurnStats() {
  els.turnIterations.textContent = state.turnStats.iterations === null ? '-' : String(state.turnStats.iterations)
  els.turnPromptTokens.textContent =
    state.turnStats.estimatedPromptTokens === null ? '-' : String(state.turnStats.estimatedPromptTokens)
  els.turnCompacted.textContent =
    state.turnStats.compacted === null ? '-' : state.turnStats.compacted ? t('common.yes') : t('common.no')
}

function renderMessages() {
  const messages = buildVisibleMessages()
  const processIndexes = processMessageIndexes(messages)
  const groups = processMessageGroups(messages, processIndexes)
  const groupStarts = new Map(groups.map(group => [group.start, group]))
  const processKeyPrefix = `${state.currentSessionId || 'pending'}:`
  const previousGroups = new Map([...els.messageList.querySelectorAll('.execution-process')].map(node => [
    node.dataset.processKey, { open: node.open, scrollTop: node.querySelector('.execution-process-body').scrollTop },
  ]).filter(([key]) => key.startsWith(processKeyPrefix)))
  const collapsibleKeys = []
  const previousScrollTop = els.messageScroll.scrollTop
  const previousBottomGap = els.messageScroll.scrollHeight - els.messageScroll.scrollTop - els.messageScroll.clientHeight
  const keepPinned = state.forceMessageScroll || (previousBottomGap < 96 &&
    ![...previousGroups.values()].some(group => group.open))
  const latest = state.pendingTurn?.messages.at(-1)
  const lastBlock = latest?.blocks.at(-1)
  const showingReply = latest?.role === 'assistant' && lastBlock?.type === 'text' && lastBlock.text
  els.turnWait.hidden = !state.pendingTurn || state.stopping || Boolean(showingReply)
  els.messageList.innerHTML = ''
  els.messageCount.textContent = String(messages.length)

  if (!messages.length) {
    els.expandAllButton.disabled = true
    els.expandAllButton.textContent = t('conversation.expandAll')
    state.forceMessageScroll = false
    return
  }

  let processBody = null
  let processEnd = -1
  const restoredPanels = []
  const refreshExpandAll = () => {
    const allExpanded = collapsibleKeys.length > 0 &&
      collapsibleKeys.every(key => state.expandedBlocks.has(key)) &&
      [...els.messageList.querySelectorAll('.execution-process')].every(node => node.open)
    els.expandAllButton.disabled = collapsibleKeys.length === 0
    els.expandAllButton.textContent = allExpanded ? t('conversation.collapseAll') : t('conversation.expandAll')
  }
  messages.forEach((message, messageIndex) => {
    const group = groupStarts.get(messageIndex)
    if (group) {
      const disclosure = document.createElement('details')
      disclosure.className = 'execution-process'
      disclosure.dataset.processKey = `${processKeyPrefix}${group.start}`
      const previous = previousGroups.get(disclosure.dataset.processKey)
      disclosure.open = previous?.open || false
      const summary = document.createElement('summary')
      summary.className = 'execution-process-toggle'
      const title = document.createElement('span')
      title.textContent = state.locale === 'zh' ? '执行过程' : 'Work log'
      const count = document.createElement('span')
      count.className = 'execution-process-count'
      count.textContent = state.locale === 'zh' ? `${group.count} 条记录` : `${group.count} records`
      summary.append(title, count)
      processBody = document.createElement('div')
      processBody.className = 'execution-process-body'
      processBody.tabIndex = 0
      processBody.setAttribute('role', 'region')
      processBody.setAttribute('aria-label', state.locale === 'zh' ? '执行过程，可上下滚动查看' : 'Work log, scroll to browse')
      disclosure.append(summary, processBody)
      disclosure.addEventListener('toggle', refreshExpandAll)
      els.messageList.appendChild(disclosure)
      restoredPanels.push({ body: processBody, scrollTop: previous?.scrollTop || 0 })
      processEnd = group.end
    }
    const roleValue = String(message.role || 'assistant').toLowerCase()
    const isPending = Boolean(message.__pending)
    const row = document.createElement('div')
    row.className = `message-row message-row--${roleValue}`
    row.classList.toggle('message-row--process', processIndexes.has(messageIndex))

    const avatar = document.createElement('div')
    avatar.className = `message-avatar message-avatar--${roleValue}`
    if (isPending) {
      avatar.classList.add('message-avatar--pending')
    }
    avatar.textContent = messageAvatarLabel(roleValue)

    const article = document.createElement('article')
    article.className = `message-card message-card--${roleValue}`
    if (isPending) {
      article.classList.add('message-card--pending')
    }

    const header = document.createElement('div')
    header.className = 'message-header'

    const heading = document.createElement('div')
    heading.className = 'message-heading'

    const role = document.createElement('div')
    role.className = 'message-role'
    role.textContent = messageRoleLabel(roleValue)

    const meta = document.createElement('div')
    meta.className = 'message-card-meta'
    if (isPending) {
      meta.textContent =
        message.__pendingState === 'user'
          ? t('message.pendingUser')
          : t(message.__pendingState === 'streaming' ? 'composer.streaming' : 'composer.waiting')
    } else {
      const usage = usageSummary(message)
      if (usage) {
        const details = document.createElement('details')
        details.className = 'message-usage'
        const summary = document.createElement('summary')
        summary.textContent = state.locale === 'zh' ? '用量' : 'Usage'
        const value = document.createElement('span')
        value.textContent = usage
        details.append(summary, value)
        meta.append(details)
      }
    }

    const actions = document.createElement('div')
    actions.className = 'message-actions'

    const copyButton = document.createElement('button')
    copyButton.type = 'button'
    copyButton.className = 'message-action-button'
    copyButton.textContent = t('message.copy')
    copyButton.addEventListener('click', async () => {
      try {
        await copyText(messagePlainText(message))
        setComposerStatus(t('composer.messageCopied'))
      } catch {
        setComposerStatus(t('composer.copyFailed'), true)
      }
    })

    heading.appendChild(role)
    heading.appendChild(meta)
    if (isRecoverableTurnFailure(message) && messageIndex === messages.length - 1) {
      const resumeButton = document.createElement('button')
      resumeButton.type = 'button'
      resumeButton.className = 'message-action-button'
      resumeButton.textContent = t('message.resume')
      resumeButton.disabled = state.sending || state.slashExecuting
      resumeButton.addEventListener('click', () => {
        if (state.sending || state.slashExecuting) return
        prepareTask(t('message.resumePrompt'), { submit: true })
      })
      actions.appendChild(resumeButton)
    }
    actions.appendChild(copyButton)
    const sourceText = message.blocks?.find(block => block.type === 'text')?.text?.trim()
    if (!isPending && sourceText && (roleValue === 'user' || roleValue === 'assistant')) {
      const rememberButton = document.createElement('button')
      rememberButton.type = 'button'
      rememberButton.className = 'message-action-button'
      rememberButton.textContent = t('memory.remember')
      rememberButton.addEventListener('click', () => {
        const sourceMessageIndex = state.currentSession?.messages?.indexOf(message) ?? -1
        if (!state.currentSessionId || sourceMessageIndex < 0) return
        openMemoryNote(sourceText, { sessionId: state.currentSessionId, sourceMessageIndex, sourceText })
      })
      actions.appendChild(rememberButton)
    }
    header.appendChild(heading)
    header.appendChild(actions)
    article.appendChild(header)

    const body = document.createElement('div')
    body.className = 'message-body'

    ;(message.blocks || []).forEach((block, blockIndex) => {
      if (block.type === 'reasoning' || block.type === 'tool_call_draft') {
        const reasoning = document.createElement('details')
        reasoning.className = 'message-reasoning'
        reasoning.dataset.blockIndex = String(blockIndex)
        const key = `reasoning:${messageIndex}:${blockIndex}`
        reasoning.open = state.expandedBlocks.has(key)
        const title = document.createElement('summary')
        title.textContent = block.type === 'reasoning' ? (state.locale === 'zh' ? '思考过程' : 'Reasoning')
          : (state.locale === 'zh' ? '准备工具 · ' : 'Preparing tool · ') + (block.name || '…')
        const text = document.createElement('div')
        text.className = 'message-reasoning-text'
        text.textContent = block.type === 'reasoning' ? block.text : block.input
        reasoning.append(title, text)
        reasoning.addEventListener('toggle', () => {
          if (reasoning.open) state.expandedBlocks.add(key)
          else state.expandedBlocks.delete(key)
        })
        body.appendChild(reasoning)
        return
      }
      const rawContent = blockContent(block)
      const content = roleValue === 'system' ? providerErrorText(rawContent) : rawContent
      const label = blockLabel(block)
      const isTextBlock = block.type === 'text'
      const markdown = isTextBlock && roleValue === 'assistant'
      const summary = blockSummaryText(block)
      const chips = blockSummaryChips(block).filter(chip => chip.tone !== 'neutral')
      const key = `${messageIndex}:${blockIndex}`
      const isCodeish = !markdown && looksLikeCodeContent(content, label, block.type)
      const isToolBlock = block.type === 'tool_use' || block.type === 'tool_result'
      const isProcessBlock = isToolBlock || processIndexes.has(messageIndex)
      const collapseCandidate = isProcessBlock
      const isExpanded = state.expandedBlocks.has(key)
      const shouldShowTextHeader =
        !isTextBlock ||
        isCodeish ||
        collapseCandidate
      if (collapseCandidate) collapsibleKeys.push(key)

      const blockNode = document.createElement('section')
      blockNode.className = `message-block message-block--${String(block.type || 'block').replace(/[^a-z0-9_-]+/gi, '-')}`
      if (content !== rawContent) blockNode.title = rawContent
      blockNode.classList.toggle('message-block--process', isProcessBlock)
      blockNode.classList.toggle('is-expanded', isExpanded)
      if (isCodeish) {
        blockNode.classList.add('message-block--codeish')
      }
      if (isPending) {
        blockNode.classList.add('message-block--pending')
      }

      const blockHeader = document.createElement('div')
      blockHeader.className = 'message-block-header'

      const blockActions = document.createElement('div')
      blockActions.className = 'inline-actions'
      if (!isTextBlock || isProcessBlock) {
        const tag = document.createElement('span')
        tag.className = `message-block-tag message-block-tag--${String(block.type || 'block').replace(/[^a-z0-9_-]+/gi, '-')}`
        tag.textContent = isTextBlock ? (state.locale === 'zh' ? '过程' : 'Progress') : label
        blockHeader.appendChild(tag)
      }
      if (!isTextBlock || isProcessBlock || shouldShowTextHeader) {
        const length = document.createElement('span')
        length.className = 'message-block-length'
        length.textContent = `${t('message.chars', { count: String(content).length })} / ${t('message.lines', { count: lineCount(content) })}`
        blockActions.appendChild(length)

        const inspectButton = document.createElement('button')
        inspectButton.type = 'button'
        inspectButton.className = 'inline-ghost'
        inspectButton.textContent = t('message.inspectBlock')
        inspectButton.addEventListener('click', () => {
          openBlockViewer({ title: label, content })
        })
        blockActions.appendChild(inspectButton)

        const copyBlockButton = document.createElement('button')
        copyBlockButton.type = 'button'
        copyBlockButton.className = 'inline-ghost'
        copyBlockButton.textContent = t('message.copyBlock')
        copyBlockButton.addEventListener('click', async () => {
          try {
            await copyText(content)
            setComposerStatus(t('composer.blockCopied'))
          } catch {
            setComposerStatus(t('composer.copyFailed'), true)
          }
        })
        blockActions.appendChild(copyBlockButton)

        if (collapseCandidate) {
          const button = document.createElement('button')
          button.type = 'button'
          button.className = 'inline-ghost'
          button.textContent = isExpanded ? t('common.collapse') : t('common.expand')
          button.setAttribute('aria-expanded', String(isExpanded))
          button.setAttribute('aria-controls', `message-block-${messageIndex}-${blockIndex}`)
          button.addEventListener('click', () => {
            if (state.expandedBlocks.has(key)) {
              state.expandedBlocks.delete(key)
            } else {
              state.expandedBlocks.add(key)
            }
            renderMessages()
            document.querySelector(`[aria-controls="message-block-${messageIndex}-${blockIndex}"]`)?.focus({ preventScroll: true })
          })
          blockActions.appendChild(button)
        }
      }

      if (blockActions.childNodes.length) {
        blockHeader.appendChild(blockActions)
      }

      if (summary || chips.length || isProcessBlock) {
        const details = document.createElement('div')
        details.className = 'message-block-details'

        if (summary || isProcessBlock) {
          const summaryNode = document.createElement('p')
          summaryNode.className = 'message-block-summary'
          summaryNode.textContent = summary || inlineSummaryText(content, 160)
          summaryNode.title = summaryNode.textContent
          details.appendChild(summaryNode)
        }

        if (chips.length) {
          const chipRow = document.createElement('div')
          chipRow.className = 'message-block-chip-row'
          chips.forEach((chip) => {
            const chipNode = document.createElement('span')
            chipNode.className = `message-block-chip message-block-chip--${chip.tone || 'neutral'}`
            chipNode.textContent = chip.text
            chipRow.appendChild(chipNode)
          })
          details.appendChild(chipRow)
        }

        if (blockHeader.childNodes.length) {
          blockNode.appendChild(blockHeader)
        }
        if (isProcessBlock) blockHeader.insertBefore(details, blockActions)
        else blockNode.appendChild(details)
      } else if (blockHeader.childNodes.length) {
        blockNode.appendChild(blockHeader)
      }

      if (block.type === 'tool_result' && ['Computer', 'Browser'].includes(getValue(block, 'tool_name', 'toolName'))) {
        try {
          const raw = getValue(block, 'output')
          const computer = typeof raw === 'string' ? JSON.parse(raw) : raw
          const name = String(computer?.screenshotPath || '').split(/[\\/]/).pop()
          if (/^[a-zA-Z0-9.-]+\.jpg$/.test(name)) {
            const preview = document.createElement('details')
            preview.className = 'computer-preview'
            preview.hidden = isProcessBlock && !isExpanded
            const caption = document.createElement('summary')
            caption.textContent = (state.locale === 'zh' ? '查看电脑截图' : 'View computer screenshot') + (computer.window?.title ? ` · ${computer.window.title}` : '')
            const picture = document.createElement('img')
            picture.loading = 'lazy'
            picture.alt = caption.textContent
            picture.src = `/api/computer/screenshots/${encodeURIComponent(name)}`
            picture.addEventListener('error', () => { picture.remove(); caption.textContent = state.locale === 'zh' ? '截图已不可用' : 'Screenshot unavailable' })
            preview.append(caption, picture)
            blockNode.appendChild(preview)
          }
        } catch { /* Keep non-JSON tool errors visible as ordinary text. */ }
      }

      const contentNode = markdown ? renderMarkdown(content, { onFile: openFileReference, onError: error => setComposerStatus(error.message, true), locale: state.locale }) : document.createElement('pre')
      contentNode.classList.add('message-block-content')
      contentNode.id = `message-block-${messageIndex}-${blockIndex}`
      contentNode.tabIndex = 0
      if (isCodeish && !markdown) {
        contentNode.classList.add('message-block-content--codeish')
      }
      if (isPending) {
        contentNode.classList.add('message-block-content--pending')
      }
      if (collapseCandidate && !isExpanded) {
        if (isProcessBlock) contentNode.hidden = true
        else contentNode.classList.add('is-collapsed')
      }
      if (!markdown) contentNode.textContent = content

      blockNode.appendChild(contentNode)
      body.appendChild(blockNode)
    })

    article.appendChild(body)
    row.appendChild(avatar)
    row.appendChild(article)
    row.dataset.messageIndex = String(messageIndex)
    if (processBody && messageIndex <= processEnd) processBody.appendChild(row)
    else els.messageList.appendChild(row)
  })

  restoredPanels.forEach(({ body, scrollTop }) => { body.scrollTop = scrollTop })
  refreshExpandAll()
  if (keepPinned) {
    els.messageScroll.scrollTop = els.messageScroll.scrollHeight
  } else {
    els.messageScroll.scrollTop = previousScrollTop
  }
  state.forceMessageScroll = false
}

function renderStreamingTail() {
  const messages = buildVisibleMessages()
  const index = messages.length - 1
  const message = messages[index]
  if (message?.role !== 'assistant') return false
  const row = els.messageList.querySelector(`[data-message-index="${index}"]`)
  if (!row || !message.blocks.length) return false
  const pinned = els.messageScroll.scrollHeight - els.messageScroll.scrollTop - els.messageScroll.clientHeight < 96
  for (const [blockIndex, block] of message.blocks.entries()) {
    if (block.type === 'reasoning' || block.type === 'tool_call_draft') {
      const text = row.querySelector(`.message-reasoning[data-block-index="${blockIndex}"] .message-reasoning-text`)
      if (!text) return false
      const next = block.type === 'reasoning' ? block.text : block.input
      if (text.textContent !== next) text.textContent = next
      if (block.type === 'tool_call_draft') {
        const title = text.closest('details').querySelector('summary')
        title.textContent = (state.locale === 'zh' ? '准备工具 · ' : 'Preparing tool · ') + (block.name || '…')
      }
    } else if (block.type === 'text') {
      const content = document.getElementById(`message-block-${index}-${blockIndex}`)
      if (!content) return false
      if (content.__streamText === block.text) continue
      const markdown = renderMarkdown(block.text, { onFile: openFileReference, onError: error => setComposerStatus(error.message, true), locale: state.locale })
      content.replaceChildren(...markdown.childNodes)
      content.__streamText = block.text
    } else return false
  }
  if (pinned) els.messageScroll.scrollTop = els.messageScroll.scrollHeight
  return true
}

function renderEvents() {
  const events = normalizeEvents(state.lastEvents)
  els.eventList.innerHTML = ''
  els.eventCount.textContent = String(events.length)
  els.turnEventTotal.textContent = String(events.length)

  if (!events.length) {
    const key = state.pendingTurn
      ? state.pendingTurn.phase === 'streaming'
        ? 'composer.streaming'
        : 'composer.waiting'
      : 'activity.empty'
    els.eventList.innerHTML = `<div class="pane-empty">${t(key)}</div>`
    return
  }

  events.forEach((event) => {
    const item = document.createElement('article')
    item.className = 'event-item'

    const titleRow = document.createElement('div')
    titleRow.className = 'event-title-row'

    const title = document.createElement('h4')
    title.className = 'event-title'
    title.textContent = eventTitle(event)

    const type = document.createElement('span')
    type.className = 'event-type'
    type.textContent = event.type || 'event'

    const body = document.createElement('pre')
    body.className = 'event-body'
    body.textContent = eventBody(event)

    titleRow.appendChild(title)
    titleRow.appendChild(type)
    item.appendChild(titleRow)
    item.appendChild(body)
    els.eventList.appendChild(item)
  })
}

function renderHistoryList() {
  const sessions = sortedSessions(state.bootstrap?.sessions || [])
  const query = state.historyFilter.trim().toLowerCase()
  if (query && fullHistorySearch) { fullHistorySearch.render(query); return }
  fullHistorySearch?.clear()
  const visible = query
    ? sessions.filter((session) => matchesSessionQuery(session, query))
    : sessions
  els.historyList.innerHTML = ''
  if (els.historyCountChip) {
    els.historyCountChip.textContent = t('history.count', {
      visible: visible.length,
      total: sessions.length,
    })
  }

  if (!visible.length) {
    els.historyList.innerHTML =
      `<div class="history-empty">${sessions.length ? t('sidebar.noMatch') : t('history.empty')}</div>`
    return
  }

  const today = new Date(); today.setHours(0, 0, 0, 0)
  const yesterday = new Date(today); yesterday.setDate(yesterday.getDate() - 1)
  let previousGroup = ''
  visible.forEach((session) => {
    const group = session.updatedAtUnixMs >= today.getTime() ? 'today' : session.updatedAtUnixMs >= yesterday.getTime() ? 'yesterday' : 'earlier'
    if (group !== previousGroup) {
      const heading = document.createElement('h3')
      heading.className = 'history-date-heading'; heading.textContent = t(`history.${group}`)
      els.historyList.append(heading); previousGroup = group
    }
    const card = document.createElement('article')
    card.className = `history-card${state.currentSessionId === session.id ? ' is-active' : ''}`
    card.addEventListener('click', async () => {
      setView('chat')
      await loadSession(session.id)
    })

    const header = document.createElement('div')
    header.className = 'history-card-header'

    const title = document.createElement('div')
    title.className = 'history-card-title'

    const heading = document.createElement('button')
    heading.type = 'button'
    heading.className = 'history-open-title'
    heading.textContent = sessionDisplayTitle(session)
    heading.title = session.id

    const titleMeta = document.createElement('span')
    titleMeta.textContent = session.id

    title.appendChild(heading)

    const actions = document.createElement('div')
    actions.className = 'page-actions'

    const more = document.createElement('details')
    more.className = 'history-more'
    more.addEventListener('click', event => event.stopPropagation())
    more.addEventListener('keydown', event => { if (event.key === 'Escape') { more.open = false; more.querySelector('summary').focus() } })
    const moreTrigger = document.createElement('summary')
    moreTrigger.textContent = t('history.more')
    const moreBody = document.createElement('div')
    moreBody.className = 'history-more-body'
    moreBody.append(titleMeta)

    const copyIdButton = document.createElement('button')
    copyIdButton.type = 'button'
    copyIdButton.className = 'ghost-button'
    copyIdButton.textContent = t('history.copyId')
    copyIdButton.addEventListener('click', async (event) => {
      event.stopPropagation()
      try {
        await copyText(session.id)
        setComposerStatus(t('composer.sessionIdCopied'))
      } catch {
        setComposerStatus(t('composer.copyFailed'), true)
      }
    })

    const deleteButton = document.createElement('button')
    deleteButton.type = 'button'
    deleteButton.className = 'ghost-button ghost-button--danger'
    deleteButton.textContent = t('common.delete')
    deleteButton.addEventListener('click', async (event) => {
      event.stopPropagation()
      await deleteSession(session.id)
      renderHistoryList()
    })

    moreBody.append(copyIdButton, deleteButton)
    more.append(moreTrigger, moreBody)
    actions.appendChild(more)
    header.appendChild(title)
    header.appendChild(actions)

    const body = document.createElement('div')
    body.className = 'history-card-body'

    const preview = sessionDisplayPreview(session)
    if (preview) {
      const previewNode = document.createElement('p')
      previewNode.className = 'history-card-preview'
      previewNode.textContent = preview
      previewNode.title = preview
      body.appendChild(previewNode)
    }

    const metaRow = document.createElement('div')
    metaRow.className = 'history-card-meta-row'

    const updatedChip = document.createElement('span')
    updatedChip.className = 'history-chip history-chip--time'
    updatedChip.textContent = toLocaleTimestamp(session.updatedAtUnixMs)

    const stateChip = document.createElement('span')
    const stateKey = sessionStateKey(session.id)
    stateChip.className = `history-chip history-chip--${stateKey}`
    stateChip.textContent = sessionStateLabel(session.id)

    metaRow.appendChild(updatedChip)
    if (stateKey !== 'saved') metaRow.appendChild(stateChip)
    body.appendChild(metaRow)

    card.appendChild(header)
    card.appendChild(body)
    els.historyList.appendChild(card)
  })
}

function renderProviderSummary() {
  const provider = state.bootstrap?.provider || {}
  els.providerSummaryPermission.textContent = permissionModeLabel(state.bootstrap?.permissionMode || '-')
  els.providerSummaryPersisted.textContent = provider.persisted ? t('provider.savedState') : t('provider.defaultState')
  els.providerSummarySessionCount.textContent = String(safeCount(state.bootstrap?.sessions))
  els.providerSummarySkillCount.textContent = String(safeCount(state.bootstrap?.skills))
  renderProviderFormNote()
}


function renderProviderProtocol() {
  const native = els.providerApiFormat.value === 'decisions'
  els.providerDecisionAuthRow.classList.toggle('is-hidden', !native)
  els.providerProfileActivate.disabled = native
  if (native) els.providerProfileActivate.checked = false
  els.providerStreaming.disabled = native
  document.querySelector('#provider-fetch-models').hidden = native
  const hint = native ? 'provider.decisionUrlHint' : 'provider.baseUrlHint'
  els.providerBaseUrlHint.dataset.i18n = hint
  els.providerBaseUrlHint.textContent = t(hint)
}

function renderProviderProfileEditor() {
  const profile = selectedProviderProfile()
  document.querySelector('#provider-preset-field').hidden = Boolean(profile)
  document.querySelector('#provider-key-link').hidden = true
  document.querySelector('#provider-model-options').replaceChildren()
  const runtimeProvider = state.bootstrap?.provider || {}
  const source = profile || {
    label: '',
    model: runtimeProvider.model || '',
    name: runtimeProvider.name || '',
    apiKey: '',
    baseUrl: runtimeProvider.baseUrl || '',
    baseUrlEnv: runtimeProvider.baseUrlEnv || '',
    timeoutMs: runtimeProvider.timeoutMs || 90000,
    maxRetries: runtimeProvider.maxRetries ?? 2,
    modelCapabilities: runtimeProvider.modelCapabilities || {},
    active: true,
  }

  els.providerProfileLabel.value = source.label || ''
  els.providerModel.value = source.model || ''
  els.providerName.value = source.name || ''
  els.providerApiFormat.value = source.apiFormat || 'chatCompletions'
  els.providerDecisionAuth.value = source.decisionAuth || 'bearer'
  els.providerApiKeyEnv.value = source.apiKeyEnv || runtimeProvider.apiKeyEnv || 'OPENAI_API_KEY'
  els.providerApiKey.value = ''
  els.providerBaseUrl.value = source.baseUrl || ''
  els.providerBaseUrlEnv.value = source.baseUrlEnv || ''
  els.providerTimeoutMs.value = source.timeoutMs || 90000
  els.providerStreaming.checked = source.streaming ?? true
  const capabilities = source.modelCapabilities || {}
  els.providerContextWindow.value = capabilities.contextWindow ?? ''
  els.providerRequestConcurrency.value=capabilities.maxConcurrentRequests ?? 64
  els.providerOutputLimit.value = capabilities.maxOutputTokens ?? ''
  els.providerImages.value = capabilities.supportsImages == null ? '' : String(capabilities.supportsImages)
  els.providerReasoningReplay.checked = Boolean(capabilities.requiresReasoningContent)
  els.providerMaxRetries.value = source.maxRetries ?? 2
  els.providerProfileActivate.checked = profile ? Boolean(profile.active) : true
  renderProviderProtocol()
  if (els.providerClearApiKey) {
    els.providerClearApiKey.checked = false
  }
  els.deleteProviderProfileButton.disabled = !profile
  els.providerProfileState.textContent = profile
    ? t('providerProfiles.editing', { name: profile.label })
    : t('providerProfiles.created')
  state.providerApiKeyVisible = false
  renderProviderFormNote()
  renderProviderApiKeyState()
}

function renderProviderProfilesList() {
  const profiles = currentProviderProfiles()
  els.providerProfileList.replaceChildren()
  const details = document.querySelector('#provider-profile-details')
  details.replaceChildren()
  details.hidden = !profiles.length
  const onboarding = document.querySelector('#provider-onboarding')
  const canUseProvider = profiles.some(profile => profile.apiFormat !== 'decisions' && profile.hasApiKey)
  onboarding.hidden = canUseProvider
  onboarding.textContent = state.locale === 'zh' ? '选择供应商，填写 Key，保存后检查连接。' : 'Choose a provider, enter its key, then check the connection.'
  if (!profiles.length) {
    els.providerProfileList.innerHTML = `<div class="settings-empty">${t('providerProfiles.empty')}</div>`
    return
  }

  const selected = profiles.find(profile => profile.id === state.selectedProviderProfileId) || profiles[0]
  for (const profile of profiles) {
    const item = document.createElement('button')
    item.type = 'button'
    item.className = 'settings-list-card provider-list-item'
    item.classList.toggle('is-selected', selected.id === profile.id)
    item.setAttribute('aria-pressed', String(selected.id === profile.id))
    item.append(providerStatusDot(profile), profile.label)
    item.addEventListener('click', () => {
      state.selectedProviderProfileId = profile.id
      renderProviderProfilesList()
      els.providerProfileList.querySelector('[aria-pressed=true]')?.focus()
    })
    els.providerProfileList.append(item)
  }

  const profile = selected
  const card = document.createElement('article')
  card.className = 'settings-list-card'
  const header = document.createElement('div')
  header.className = 'settings-list-header'
  const titleBlock = document.createElement('div')
  titleBlock.className = 'settings-list-copy'
  const title = document.createElement('h4')
  title.textContent = profile.label
  const description = document.createElement('p')
  description.textContent = profile.model
  titleBlock.append(title, description)

  const actions = document.createElement('div')
  actions.className = 'page-actions'

  const activateButton = document.createElement('button')
  activateButton.type = 'button'
  activateButton.className = 'ghost-button'
  activateButton.textContent = profile.active ? t('providerProfiles.active') : t('providerProfiles.activateButton')
  activateButton.disabled = profile.active || profile.apiFormat === 'decisions'
  if (profile.apiFormat === 'decisions') activateButton.textContent = t('assistant.selector.decisionModel')
  activateButton.addEventListener('click', async (event) => {
    event.stopPropagation()
    try { await activateProviderProfile(profile.id) } catch (error) { showSettingsSave(error) }
  })

  const editButton = document.createElement('button')
  editButton.type = 'button'
  editButton.className = 'ghost-button'
  editButton.textContent = t('common.edit')
  editButton.addEventListener('click', (event) => {
    event.stopPropagation()
    state.selectedProviderProfileId = profile.id
    renderProviderProfileEditor()
    openDrawer('provider')
  })

  if (!profile.active) actions.append(activateButton)
  actions.append(editButton)
  const capability = providerChecks(profile)
  const check = document.createElement('button')
  check.type = 'button'; check.className = 'ghost-button'
  check.textContent = state.locale === 'zh' ? '检查连接' : 'Check connection'
  check.addEventListener('click', async event => {
    event.stopPropagation()
    check.disabled = true
    check.setAttribute('aria-busy', 'true')
    try {
      const data = await request('/api/provider-probe', { method: 'POST', body: JSON.stringify({ id: profile.id }) })
      providerResults.set(profile.id, data)
    } catch (error) { providerResults.set(profile.id, { error: error.message }) }
    finally { check.disabled = false; check.removeAttribute('aria-busy'); renderProviderProfilesList() }
  })
  if (profile.apiFormat !== 'decisions') actions.append(check)
  header.appendChild(titleBlock)
  header.appendChild(actions)

  const meta = document.createElement('div')
  meta.className = 'settings-chip-row'
  ;[
    profile.active ? t('providerProfiles.active') : t('providerProfiles.runtime'),
    compactText(profile.baseUrl, 32),
    `${profile.timeoutMs} ms`,
  ]
    .filter(Boolean)
    .forEach((value, index) => {
      const chip = document.createElement('span')
      chip.className = `status-tag${index === 0 && profile.active ? ' status-tag--accent' : ''}`
      chip.textContent = value
      meta.appendChild(chip)
    })

  card.appendChild(header)
  if (profile.apiFormat !== 'decisions') card.append(capability.row)
  card.appendChild(meta)
  details.append(card)
}

function providerStatusDot(profile) {
  const verification = providerResults.get(profile.id)
  const connection = verification?.checks?.find(item => item.kind === 'connection')
  const dot = document.createElement('span')
  dot.className = 'provider-dot'
  dot.dataset.status = connection?.status || (verification?.error ? 'failed' : 'unknown')
  dot.title = dot.dataset.status === 'verified' ? (state.locale === 'zh' ? '可用' : 'Available')
    : dot.dataset.status === 'failed' ? (state.locale === 'zh' ? '检查失败' : 'Check failed')
    : (state.locale === 'zh' ? '尚未验证' : 'Unchecked')
  return dot
}

function renderSkillEditor() {
  const detail = state.selectedSkillDetail
  const editable = detail ? isProjectLocalSkill(detail) : true
  if (els.skillTemplate) {
    els.skillTemplate.value = 'blank'
  }
  if (els.applySkillTemplateButton) {
    els.applySkillTemplateButton.disabled = !editable
  }

  if (!detail) {
    els.skillEditorState.textContent = t('skills.created')
    els.skillForm.reset()
    els.deleteSkillButton.disabled = true
    ;[
      els.skillName,
      els.skillDescription,
      els.skillWhen,
      els.skillArgumentHint,
      els.skillTools,
      els.skillPaths,
      els.skillContext,
      els.skillVersion,
      els.skillAgent,
      els.skillModel,
      els.skillEffort,
      els.skillContent,
    ].forEach((field) => {
      field.disabled = false
    })
    renderSkillFormNote()
    return
  }

  els.skillName.value = detail.name || ''
  els.skillDescription.value = detail.description || ''
  els.skillWhen.value = detail.whenToUse || ''
  els.skillArgumentHint.value = detail.argumentHint || ''
  els.skillTools.value = (detail.allowedTools || []).join(', ')
  els.skillPaths.value = (detail.paths || []).join(', ')
  els.skillContext.value = detail.executionContext || ''
  els.skillVersion.value = detail.version || ''
  els.skillAgent.value = detail.agent || ''
  els.skillModel.value = detail.model || ''
  els.skillEffort.value = detail.effort || ''
  els.skillContent.value = detail.content || ''
  els.skillEditorState.textContent = editable
    ? t('skills.editing', { name: detail.name })
    : t('skills.readonlyNote', { name: detail.name })
  els.deleteSkillButton.disabled = !editable
  ;[
    els.skillName,
    els.skillDescription,
    els.skillWhen,
    els.skillArgumentHint,
    els.skillTools,
    els.skillPaths,
    els.skillContext,
    els.skillVersion,
    els.skillAgent,
    els.skillModel,
    els.skillEffort,
    els.skillContent,
  ].forEach((field) => {
    field.disabled = !editable
  })
  renderSkillFormNote()
}

function extensionToggle(kind, name) {
  const label = document.createElement('label')
  label.className = 'toggle-chip'
  const control = document.createElement('input')
  control.type = 'checkbox'
  const description = state.locale === 'zh' ? '启用' : 'Enabled'
  control.setAttribute('aria-label', description + ' ' + name)
  const groups = state.bootstrap.disabledExtensions ??= {}
  const disabled = groups[kind] ??= {}
  control.checked = !disabled[name]
  label.append(control, description)
  label.addEventListener('click', event => event.stopPropagation())
  control.addEventListener('change', async () => {
    control.disabled = true
    const enabled = control.checked
    try {
      await request('/api/settings-extension', { method: 'POST', body: JSON.stringify({ kind, name, enabled }) })
      if (enabled) delete disabled[name]
      else disabled[name] = true
    } catch (error) {
      control.checked = !enabled
      label.title = error.message
      setComposerStatus(error.message, true)
    } finally { control.disabled = false }
  })
  return label
}

function renderSkillsList() {
  const skills = [...(state.bootstrap?.skills || [])].sort((left, right) => {
    const leftLocal = isProjectLocalSkill(left) ? 0 : 1
    const rightLocal = isProjectLocalSkill(right) ? 0 : 1
    if (leftLocal !== rightLocal) return leftLocal - rightLocal
    return String(left.name || '').localeCompare(String(right.name || ''))
  })
  const query = state.skillFilter.trim().toLowerCase()
  const visible = skills.filter((skill) => {
    const matchesQuery = !query
      || String(skill.name || '').toLowerCase().includes(query)
      || String(skill.description || '').toLowerCase().includes(query)
      || String(skill.whenToUse || '').toLowerCase().includes(query)
    const matchesScope = !state.skillProjectOnly || isProjectLocalSkill(skill)
    return matchesQuery && matchesScope
  })
  els.skillList.innerHTML = ''
  if (els.skillCountChip) {
    els.skillCountChip.textContent = t('skills.count', {
      visible: visible.length,
      total: skills.length,
    })
  }

  if (!visible.length) {
    els.skillList.innerHTML =
      `<div class="settings-empty">${skills.length ? t('skills.noMatch') : t('skills.empty')}</div>`
    return
  }

  visible.forEach((skill) => {
    const slug = deriveSkillSlug(skill)
    const editable = isProjectLocalSkill(skill)
    const card = document.createElement('article')
    card.className = `settings-list-card${state.selectedSkillSlug === slug ? ' is-selected' : ''}`
    card.addEventListener('click', async () => {
      await selectSkill(slug)
      openDrawer('skill')
    })

    const header = document.createElement('div')
    header.className = 'settings-list-header'

    const titleBlock = document.createElement('div')
    titleBlock.className = 'settings-list-copy'

    const title = document.createElement('h4')
    title.textContent = skill.name

    const description = document.createElement('p')
    description.textContent = skill.description || skill.whenToUse || t('skills.none')

    titleBlock.appendChild(title)
    titleBlock.appendChild(description)

    const actions = document.createElement('div')
    actions.className = 'page-actions'

    const editButton = document.createElement('button')
    editButton.type = 'button'
    editButton.className = 'ghost-button'
    editButton.textContent = editable ? t('common.edit') : t('common.inspect')
    editButton.addEventListener('click', async (event) => {
      event.stopPropagation()
      await selectSkill(slug)
      openDrawer('skill')
    })

    actions.append(extensionToggle('skills', skill.name), editButton)
    header.appendChild(titleBlock)
    header.appendChild(actions)

    const meta = document.createElement('div')
    meta.className = 'settings-chip-row'
    ;[
      editable ? t('skills.project') : skill.origin || t('skills.readonly'),
      skill.executionContext,
      ...(skill.allowedTools || []).slice(0, 3),
    ]
      .filter(Boolean)
      .forEach((value) => {
        const chip = document.createElement('span')
        chip.className = 'status-tag'
        chip.textContent = value
        meta.appendChild(chip)
      })

    card.appendChild(header)
    card.appendChild(meta)
    els.skillList.appendChild(card)
  })
}

function renderMcpEditor() {
  const server = (state.bootstrap?.mcpServers || []).find((item) => item.name === state.selectedMcpName)
  if (els.mcpPreset) {
    els.mcpPreset.value = 'blank'
  }

  if (!server) {
    els.mcpEditorState.textContent = t('mcp.created')
    els.mcpForm.reset()
    els.mcpTransport.value = 'stdio'
    els.mcpAuthType.value = 'none'
    els.deleteMcpButton.disabled = true
    renderMcpFieldState()
    return
  }

  els.mcpName.value = server.name || ''
  els.mcpTransport.value = server.transport || 'stdio'
  els.mcpCommand.value = server.command || ''
  els.mcpArgs.value = (server.args || []).join(', ')
  els.mcpEndpoint.value = server.endpoint || ''
  els.mcpTimeoutMs.value = server.timeoutMs || ''
  els.mcpAuthType.value = server.authType || 'none'
  els.mcpTokenEnv.value = server.tokenEnv || ''
  els.mcpTokenPath.value = server.tokenPath || ''
  els.mcpEditorState.textContent = t('mcp.editing', { name: server.name })
  els.deleteMcpButton.disabled = false
  renderMcpFieldState()
}

function renderMcpList() {
  const templates = document.querySelector('#mcp-preset-cards')
  templates.replaceChildren()
  for (const [value, zh, en] of [
    ['stdio-node', '本地 Node 服务', 'Local Node service'],
    ['http-bearer', 'HTTP 服务', 'HTTP service'],
    ['sse-readonly', 'SSE 服务', 'SSE service'],
  ]) {
    const control = document.createElement('button')
    control.type = 'button'
    control.className = 'ghost-button'
    control.textContent = state.locale === 'zh' ? zh : en
    control.addEventListener('click', () => {
      newMcp()
      els.mcpPreset.value = value
      applySelectedMcpPreset()
    })
    templates.append(control)
  }
  const servers = [...(state.bootstrap?.mcpServers || [])].sort((left, right) =>
    String(left.name || '').localeCompare(String(right.name || ''))
  )
  const query = state.mcpFilter.trim().toLowerCase()
  const visible = servers.filter((server) => {
    const haystack = [server.name, server.command, server.endpoint, server.transport, server.authType]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    return !query || haystack.includes(query)
  })
  els.mcpList.innerHTML = ''
  if (els.mcpCountChip) {
    els.mcpCountChip.textContent = t('mcp.count', {
      visible: visible.length,
      total: servers.length,
    })
  }

  if (!visible.length) {
    els.mcpList.innerHTML =
      `<div class="settings-empty">${servers.length ? t('mcp.noMatch') : t('mcp.empty')}</div>`
    return
  }

  visible.forEach((server) => {
    const card = document.createElement('article')
    card.className = `settings-list-card${state.selectedMcpName === server.name ? ' is-selected' : ''}`
    card.addEventListener('click', () => {
      state.selectedMcpName = server.name
      renderMcpEditor()
      renderMcpList()
      openDrawer('mcp')
    })

    const header = document.createElement('div')
    header.className = 'settings-list-header'

    const titleBlock = document.createElement('div')
    titleBlock.className = 'settings-list-copy'

    const title = document.createElement('h4')
    title.textContent = server.name

    const description = document.createElement('p')
    description.textContent = server.command || server.endpoint || t('mcp.none')

    titleBlock.appendChild(title)
    titleBlock.appendChild(description)

    const actions = document.createElement('div')
    actions.className = 'page-actions'

    const editButton = document.createElement('button')
    editButton.type = 'button'
    editButton.className = 'ghost-button'
    editButton.textContent = t('common.edit')
    editButton.addEventListener('click', (event) => {
      event.stopPropagation()
      state.selectedMcpName = server.name
      renderMcpEditor()
      renderMcpList()
      openDrawer('mcp')
    })

    actions.append(extensionToggle('mcp', server.name), editButton)
    header.appendChild(titleBlock)
    header.appendChild(actions)

    const meta = document.createElement('div')
    meta.className = 'settings-chip-row'
    ;[server.transport, server.authType, server.timeoutMs ? `${server.timeoutMs} ms` : null]
      .filter(Boolean)
      .forEach((value) => {
        const chip = document.createElement('span')
        chip.className = 'status-tag'
        chip.textContent = value
        meta.appendChild(chip)
      })

    card.appendChild(header)
    card.appendChild(meta)
    els.mcpList.appendChild(card)
  })
}

function currentAcpOverview() {
  return state.bootstrap?.acp || {
    settings: {
      defaultCwd: state.bootstrap?.cwd || '',
      codexArgsText: '',
      claudeArgsText: '',
      channels: [{
        channelType: 'discord',
        label: t('acp.channelDiscordName'),
        enabled: false,
        config: {
          token: '',
          tokenEnv: '',
          guildId: '',
          pollMs: 5000,
          commandPrefix: '!oc',
        },
      }],
      discordEnabled: false,
      discordToken: '',
      discordTokenEnv: '',
      discordGuildId: '',
      discordPollMs: 5000,
      commandPrefix: '!oc',
    },
    discordStatus: {
      enabled: false,
      running: false,
      guildId: null,
      botUserId: null,
      botUsername: null,
      pollMs: 5000,
      scannedChannels: 0,
      lastPollStartedAtUnixMs: null,
      lastPollCompletedAtUnixMs: null,
      lastError: null,
    },
    threads: [],
  }
}

function acpBridgeStatusLabel(status) {
  if (!status?.enabled) return t('acp.statusDisabled')
  if (status?.lastError) return t('acp.statusError')
  return status?.running ? t('acp.statusRunning') : t('acp.statusIdle')
}

function acpThreadStatusLabel(thread) {
  const raw = String(thread?.status || 'idle')
  if (raw === 'running') return t('acp.statusRunning')
  if (raw === 'error') return t('acp.statusError')
  return t('acp.statusIdle')
}

function acpLastPollLabel(status) {
  const started = status?.lastPollStartedAtUnixMs
  const completed = status?.lastPollCompletedAtUnixMs
  if (!started && !completed) return '-'
  const parts = []
  if (started) parts.push(t('acp.lastPollStarted', { time: toLocaleTimestamp(started) }))
  if (completed) parts.push(t('acp.lastPollCompleted', { time: toLocaleTimestamp(completed) }))
  return parts.join(' / ')
}

function applyAcpOverview(overview) {
  if (!state.bootstrap) {
    state.bootstrap = { acp: overview }
  } else {
    state.bootstrap.acp = overview
  }
  renderAcpPanel()
}

function renderAcpPanel() {
  const overview = currentAcpOverview()
  const settings = overview.settings || {}
  const status = overview.discordStatus || {}
  const channels = currentAcpChannels(settings)
  if (!channels.some((channel) => channel.channelType === state.selectedChannelType) && channels[0]?.channelType) {
    state.selectedChannelType = channels[0].channelType
  }
  const selectedChannel = getAcpChannelSnapshot(state.selectedChannelType, settings, status)
  const threads = [...(overview.threads || [])].sort((left, right) =>
    Number(right?.updatedAtUnixMs || 0) - Number(left?.updatedAtUnixMs || 0)
  )

  if (els.acpDefaultCwd) els.acpDefaultCwd.value = settings.defaultCwd || state.bootstrap?.cwd || ''
  if (els.acpCodexArgs) els.acpCodexArgs.value = settings.codexArgsText || ''
  if (els.acpClaudeArgs) els.acpClaudeArgs.value = settings.claudeArgsText || ''
  if (els.acpCommandPrefix) els.acpCommandPrefix.textContent = settings.commandPrefix || '!oc'
  if (els.acpSelectedChannelChip) els.acpSelectedChannelChip.textContent = selectedChannel.title
  if (els.acpChannelStatus) els.acpChannelStatus.textContent = selectedChannel.detail.status
  if (els.acpChannelBot) els.acpChannelBot.textContent = selectedChannel.detail.bot
  if (els.acpChannelLastPoll) els.acpChannelLastPoll.textContent = selectedChannel.detail.lastPoll
  if (els.acpChannelError) els.acpChannelError.textContent = selectedChannel.detail.lastError
  if (els.acpChannelMeta) els.acpChannelMeta.textContent = selectedChannel.detail.meta
  if (els.acpCommandHelp) {
    const prefix = settings.commandPrefix || '!oc'
    els.acpCommandHelp.textContent = t('acp.helpText', { prefix })
  }
  renderAcpChannelsList(settings, status)
  renderAcpChannelEditor(settings)
  renderAcpThreadsList(threads)
}

function renderAcpChannelsList(settings = {}, status = {}) {
  const channels = currentAcpChannels(settings)
  if (els.acpChannelCountChip) {
    els.acpChannelCountChip.textContent = t('acp.channelsCount', {
      visible: channels.length,
      total: channels.length,
    })
  }
  if (!els.acpChannelList) return

  els.acpChannelList.innerHTML = ''
  channels.forEach((channel) => {
    const snapshot = getAcpChannelSnapshot(channel.channelType, settings, status)
    const card = document.createElement('article')
    card.className = `settings-list-card${state.selectedChannelType === channel.channelType ? ' is-selected' : ''}`
    card.addEventListener('click', () => {
      state.selectedChannelType = channel.channelType
      renderAcpPanel()
    })

    const header = document.createElement('div')
    header.className = 'settings-list-header'

    const titleBlock = document.createElement('div')
    titleBlock.className = 'settings-list-copy'
    const title = document.createElement('h4')
    title.textContent = snapshot.title
    const description = document.createElement('p')
    description.textContent = snapshot.description
    titleBlock.appendChild(title)
    titleBlock.appendChild(description)

    const actions = document.createElement('div')
    actions.className = 'page-actions'
    const editButton = document.createElement('button')
    editButton.type = 'button'
    editButton.className = 'ghost-button'
    editButton.textContent = t('common.edit')
    editButton.addEventListener('click', (event) => {
      event.stopPropagation()
      openAcpChannelDrawer(channel.channelType)
    })
    actions.appendChild(editButton)

    header.appendChild(titleBlock)
    header.appendChild(actions)

    const meta = document.createElement('div')
    meta.className = 'settings-chip-row'
    snapshot.chips.forEach((item) => {
      const chip = document.createElement('span')
      chip.className = `status-tag${item.tone === 'running' ? ' status-tag--accent' : ''}${item.tone === 'error' ? ' status-tag--danger' : ''}`
      chip.textContent = item.text
      meta.appendChild(chip)
    })

    const copy = document.createElement('p')
    copy.className = 'page-copy acp-thread-copy'
    copy.textContent = snapshot.summary

    card.appendChild(header)
    card.appendChild(meta)
    card.appendChild(copy)
    els.acpChannelList.appendChild(card)
  })
}

function renderAcpChannelEditor(settings = currentAcpOverview().settings || {}) {
  const channel = findAcpChannelConfig(state.selectedChannelType, settings)
  const definition = getAcpChannelDefinition(channel?.channelType)
  const config = channel?.config || {}
  if (els.channelType) {
    els.channelType.value = channel?.label || t(definition.nameKey)
  }
  if (els.channelEditorState) {
    els.channelEditorState.textContent = t('acp.channelDrawerState', {
      name: channel?.label || t(definition.nameKey),
    })
  }
  if (els.channelFormNote) {
    els.channelFormNote.textContent = t('acp.channelDrawerNote')
  }
  if (els.channelDiscordToken) {
    els.channelDiscordToken.value = config.token || ''
  }
  if (els.channelDiscordGuildId) {
    els.channelDiscordGuildId.value = config.guildId || ''
  }
  if (els.channelDiscordPollMs) {
    els.channelDiscordPollMs.value = String(config.pollMs || 5000)
  }
}

function openAcpChannelDrawer(channelType = 'discord') {
  state.selectedChannelType = channelType
  renderAcpPanel()
  renderAcpChannelEditor()
  openDrawer('channel')
}

function renderAcpThreadsList(threads) {
  if (els.acpThreadCount) {
    els.acpThreadCount.textContent = String(threads.length)
  }
  if (!els.acpThreadList) {
    return
  }
  els.acpThreadList.innerHTML = ''
  if (!threads.length) {
    els.acpThreadList.innerHTML = `<div class="settings-empty">${t('acp.threadsEmpty')}</div>`
    return
  }

  threads.forEach((thread) => {
    const card = document.createElement('article')
    card.className = 'settings-list-card'

    const header = document.createElement('div')
    header.className = 'settings-list-header'

    const titleBlock = document.createElement('div')
    titleBlock.className = 'settings-list-copy'
    const title = document.createElement('h4')
    title.textContent = thread.title || thread.channelName || thread.id
    const description = document.createElement('p')
    description.textContent = `${thread.runtime} -> ${thread.channelName || thread.channelId}`
    titleBlock.appendChild(title)
    titleBlock.appendChild(description)

    const actions = document.createElement('div')
    actions.className = 'page-actions'

    const resetButton = document.createElement('button')
    resetButton.type = 'button'
    resetButton.className = 'ghost-button'
    resetButton.textContent = t('common.reset')
    resetButton.addEventListener('click', () => {
      void resetAcpThread(thread.id)
    })

    const deleteButton = document.createElement('button')
    deleteButton.type = 'button'
    deleteButton.className = 'ghost-button ghost-button--danger'
    deleteButton.textContent = t('common.delete')
    deleteButton.addEventListener('click', () => {
      void deleteAcpThread(thread.id, thread.title || thread.channelId)
    })

    actions.appendChild(resetButton)
    actions.appendChild(deleteButton)
    header.appendChild(titleBlock)
    header.appendChild(actions)

    const meta = document.createElement('div')
    meta.className = 'settings-chip-row'
    ;[
      { text: acpThreadStatusLabel(thread), tone: thread.status },
      { text: thread.channelId, tone: '' },
      { text: thread.providerSessionId || t('acp.noProviderSession'), tone: '' },
      { text: toLocaleTimestamp(thread.updatedAtUnixMs), tone: '' },
    ].forEach((item) => {
      const chip = document.createElement('span')
      chip.className = `status-tag${item.tone === 'running' ? ' status-tag--accent' : ''}${item.tone === 'error' ? ' status-tag--danger' : ''}`
      chip.textContent = item.text
      meta.appendChild(chip)
    })

    const cwd = document.createElement('div')
    cwd.className = 'memory-doc-path'
    cwd.textContent = thread.cwd || '-'
    cwd.title = thread.cwd || ''

    const copy = document.createElement('p')
    copy.className = 'page-copy acp-thread-copy'
    copy.textContent = thread.lastError || thread.lastResultPreview || t('acp.threadNeverRun')

    card.appendChild(header)
    card.appendChild(meta)
    card.appendChild(cwd)
    card.appendChild(copy)
    els.acpThreadList.appendChild(card)
  })
}

function renderAll() {
  featurePanels?.refresh()
  renderShellMeta()
  renderSidebarSessions()
  renderChatSummary()
  renderWorkspaceMeta()
  renderTurnStats()
  renderMessages()
  renderEvents()
  renderPaneState()
  if (state.currentView === 'history') renderHistoryList()
  renderProviderSummary()
  renderProviderProfileEditor()
  renderProviderProfilesList()
  renderProjectPaths()
  renderSkillEditor()
  renderSkillsList()
  renderMcpEditor()
  renderMcpList()
  renderAcpPanel()
  renderMemoryPanel()
  updateComposerState()
  syncComposerHeight()
  updateSlashMenuFromComposer()
}

// DATA
async function loadMemoryData({ preserveSelection = true } = {}) {
  state.memory.loading = true
  if (state.currentView === 'memory') {
    renderMemoryPanel()
  }
  const suffix = state.currentSessionId ? `?sessionId=${encodeURIComponent(state.currentSessionId)}` : ''
  try {
    const overview = await request(`/api/memory${suffix}`)
    state.memory.overview = overview
    state.memory.loaded = true

    const documents = overview.documents || []
    const existingSelection = preserveSelection
      ? documents.find((document) => memoryDocumentKey(document) === state.memory.selectedKey)
      : null
    const nextSelection =
      existingSelection
      || documents.find((document) => document.scope === 'project' && document.kind === 'entrypoint')
      || documents.find((document) => document.exists)
      || documents[0]
      || null

    if (nextSelection) {
      if (!state.memory.editing || memoryDocumentKey(nextSelection) !== state.memory.selectedKey) {
        await selectMemoryDocument(nextSelection, { skipRender: true })
      }
    } else {
      state.memory.selectedKey = null
      state.memory.selectedDocument = null
      state.memory.draftContent = ''
      state.memory.originalContent = ''
      state.memory.editing = false
    }
  } catch (error) {
    setComposerStatus(error.message || t('memory.loading'), true)
  } finally {
    state.memory.loading = false
    if (state.currentView === 'memory') {
      renderMemoryPanel()
      memoryLibrary?.refreshWiki()
      const query = state.memory.search.trim().toLowerCase()
      if (query) void searchMemoryDocuments(query)
    }
  }
}

async function selectMemoryDocument(document, { skipRender = false } = {}) {
  if (!document) return
  const response = await request('/api/memory/read', {
    method: 'POST',
    body: JSON.stringify({
      scope: document.scope,
      relativePath: document.relativePath,
      sessionId: state.currentSessionId || null,
    }),
  })
  state.memory.selectedKey = memoryDocumentKey(response.document)
  state.memory.selectedDocument = response.document
  state.memory.revision = response.revision || ''
  state.memory.originalContent = response.content || ''
  state.memory.draftContent = state.memory.originalContent
  state.memory.editing = false
  if (!skipRender) {
    renderMemoryPanel()
  }
}

let teamMemoryRefresh = null

function refreshTeamMemorySync() {
  // Coalesce refreshes while the initial network sync is still running.
  if (teamMemoryRefresh) return
  teamMemoryRefresh = request('/api/team-memory-sync')
    .then((status) => {
      if (state.bootstrap) state.bootstrap.teamMemorySync = status
    })
    .catch((error) => {
      if (state.bootstrap) {
        state.bootstrap.teamMemorySync = {
          ...state.bootstrap.teamMemorySync,
          last_error: error.message,
        }
      }
    })
    .finally(() => {
      teamMemoryRefresh = null
      renderShellMeta()
      renderWorkspaceMeta()
    })
}

async function loadBootstrap({ allowAutoSelect = false } = {}) {
  const bootstrap = await request('/api/bootstrap')
  const current = state.bootstrap?.sessions || []
  for (const item of current) {
    if (state.turns.has(item.id) && !bootstrap.sessions.some(s => s.id === item.id)) bootstrap.sessions.unshift(item)
  }
  state.bootstrap = bootstrap
  document.querySelector('#default-project-path').textContent = localStorage.getItem('opencowork-default-workspace-path') || state.bootstrap.cwd || ''
  window.dispatchEvent(new Event('opencowork:bootstrap-loaded'))
  refreshTeamMemorySync()
  if (state.sending) {
    renderShellMeta()
    renderSidebarSessions()
    return
  }
  state.slashCatalog.loaded = false
  state.slashCatalog.tools = []

  const availableProviderProfileIds = new Set((state.bootstrap.providerProfiles || []).map((profile) => profile.id))
  if (
    state.selectedProviderProfileId
    && !availableProviderProfileIds.has(state.selectedProviderProfileId)
  ) {
    state.selectedProviderProfileId = null
  }
  if (!state.selectedProviderProfileId) {
    state.selectedProviderProfileId = state.bootstrap.activeProviderProfileId || null
  }

  const availableSkillSlugs = new Set((state.bootstrap.skills || []).map(deriveSkillSlug))
  if (state.selectedSkillSlug && !availableSkillSlugs.has(state.selectedSkillSlug)) {
    state.selectedSkillSlug = null
    state.selectedSkillDetail = null
  }

  const availableMcpNames = new Set((state.bootstrap.mcpServers || []).map((server) => server.name))
  if (state.selectedMcpName && !availableMcpNames.has(state.selectedMcpName)) {
    state.selectedMcpName = null
  }

  const sessions = state.bootstrap.sessions || []
  const stillExists = state.currentSessionId
    ? sessions.some((session) => session.id === state.currentSessionId)
    : false

  if (!stillExists) {
    if (state.currentSessionId) state.openedMaterialId = null
    state.currentSessionId = null
    state.currentSession = null
    state.lastEvents = []
  }

  if (state.currentSessionId && !state.currentSession) {
    await loadSession(state.currentSessionId, false)
    renderAll()
    return
  }

  if (allowAutoSelect && !state.currentSessionId && sessions.length) {
    await loadSession(sessions[0].id, false)
    renderAll()
    return
  }

  renderAll()
  if (state.currentView === 'memory') {
    await loadMemoryData()
  }
  if (!state.currentSessionId) {
    restoreComposerDraft(null)
  }
}

// Each stream owns its transcript. Only the selected conversation renders into the chat.
function selectTurn(turn) {
  state.liveTurn = turn
  state.pendingTurn = turn?.pending ?? null
  state.sending = Boolean(turn)
  state.stopping = Boolean(turn?.stopping)
  state.activeTurnId = turn?.started ? turn.id : null
  state.lastEvents = turn?.events ?? []
  window.dispatchEvent(new Event('opencowork:composer-state'))
}

function turnStatus(turn) {
  if (turn.stopping) return t('composer.stopping')
  const phase = turn.pending.phase
  return phase === 'reasoning' ? (state.locale === 'zh' ? '思考中…' : 'Reasoning…')
    : phase === 'preparing' ? (state.locale === 'zh' ? '准备工具中…' : 'Preparing tool…')
      : phase === 'tool' ? (state.locale === 'zh' ? '执行工具中…' : 'Running tools…')
        : t(phase === 'streaming' ? 'composer.streaming' : 'composer.waiting')
}

function syncFollowup() {
  const turn = state.liveTurn
  const zh = state.locale === 'zh'
  const bar = document.getElementById('composer-followup')
  const steer = document.getElementById('steer-now')
  const queue = document.getElementById('queue-next')
  bar.hidden = !turn
  els.composerInput.placeholder = turn
    ? (zh ? '输入补充要求，Enter 补充当前任务…' : 'Type instructions, Enter to steer…') : t('composer.placeholder')
  document.querySelector('.composer-helper-copy').textContent = turn
    ? (zh ? 'Enter 补充，Ctrl + Enter 换行' : 'Enter steers, Ctrl + Enter adds a line') : t('composer.shortcut')
  if (!turn) return
  steer.textContent = zh ? '补充当前任务' : 'Steer now'
  queue.textContent = zh ? '排入下一轮' : 'Queue next'
  steer.disabled = queue.disabled = !turn.started || turn.posting || turn.stopping || !els.composerInput.value.trim()
  document.getElementById('delivery-status').textContent = turn.posting
    ? (zh ? '正在提交…' : 'Sending…') : turn.delivery || (zh ? '任务进行中' : 'Working')
}

async function sendFollowup(action) {
  const turn = state.liveTurn
  const text = els.composerInput.value
  if (!turn?.started || turn.stopping || turn.posting || !text.trim()) return
  const id = crypto.randomUUID()
  const zh = state.locale === 'zh'
  turn.posting = true
  turn.noticeId = id
  syncFollowup()
  try {
    await request('/api/workflows/' + encodeURIComponent(turn.sessionId), {
      method:'POST', body:JSON.stringify({ action, id, text }),
    })
    if (!turn.delivered.has(id)) {
      turn.queued.add(id)
      turn.delivery = action === 'steer' ? (zh ? '已保存，等待送达' : 'Saved, pending delivery')
        : (zh ? '已排入下一轮' : 'Queued for next turn')
    }
    if (state.currentSessionId === turn.sessionId) {
      if (els.composerInput.value === text) {
        els.composerInput.value = ''
        persistComposerDraft()
        syncComposerHeight()
      }
      if (!state.sending && !turn.delivered.has(id)) {
        setComposerStatus(zh ? '本轮已结束，消息仍在队列，可在「＋」中查看。' : 'Turn ended. Message still queued under +.')
      }
      void featurePanels.refreshGoal().catch(() => {})
      els.composerInput.focus()
    } else if (localStorage.getItem(draftStorageKey(turn.sessionId)) === text) {
      clearComposerDraft(turn.sessionId)
    }
  } catch (error) {
    turn.delivery = error.message
    if (state.currentSessionId === turn.sessionId) setComposerStatus(error.message, true)
  } finally {
    turn.posting = false
    syncFollowup()
  }
}

function upsertConversation(id, session, input) {
  if (!state.bootstrap || !id) return
  const entries = state.bootstrap.sessions || []
  const old = entries.find(s => s.id === id)
  const item = {
    ...old, id, workspace: state.bootstrap.cwd, updatedAtUnixMs: Date.now(),
    title: derivedSessionTitle(session) || old?.title || normalizeSessionText(input, 72),
    preview: derivedSessionPreview(session) || old?.preview,
    messageCount: session?.messages?.length || 1,
  }
  state.bootstrap.sessions = [item, ...entries.filter(s => s.id !== id)]
}

function announceTurn(turn, failed) {
  const zh = state.locale === 'zh'
  const text = failed ? (zh ? '任务中断' : 'Interrupted') : (zh ? '任务完成' : 'Completed')
  state.unread.set(turn.sessionId, failed ? 'interrupted' : 'unread')
  const toast = document.getElementById('turn-toast')
  toast.textContent = text + ' · ' + normalizeSessionText(turn.pending.userInput, 36)
  toast.hidden = false
  clearTimeout(toast.hideTimer)
  toast.hideTimer = setTimeout(() => { toast.hidden = true }, 7500)
  toast.onclick = () => {
    toast.hidden = true
    setView('chat')
    void loadSession(turn.sessionId)
  }
}

async function loadSession(sessionId, rerender = true) {
  if (state.sending && !state.activeTurnId) return setComposerStatus(t('composer.waiting'))
  const descriptor = (state.bootstrap?.sessions || []).find(s => s.id === sessionId)
  if (descriptor?.workspace && workspaceKey(descriptor.workspace) !== workspaceKey(state.bootstrap?.cwd)) return switchWorkspace(descriptor.workspace, sessionId)
  const token = ++state.sessionLoadToken
  const live = state.turns.get(sessionId)
  if (live?.remote) {
    try { await background.snapshot(live) }
    catch (error) {
      // Completion can race with opening the snapshot. Prefer the final file.
      const items = await request('/api/background')
      if (items.some(item => item.id === live.id && !item.finishedAt)) throw error
      if (state.turns.get(sessionId) === live) state.turns.delete(sessionId)
      live.session = null
    }
  }
  const session = live?.session || await request('/api/sessions/' + encodeURIComponent(sessionId))
  if (token !== state.sessionLoadToken || state.workspaceSwitching) return
  persistComposerDraft()
  if (state.currentSessionId !== sessionId) {
    state.openedMaterialId = null
    state.expandedBlocks.clear()
    featurePanels?.clear()
  }
  state.currentSessionId = sessionId
  state.unread.delete(sessionId)
  state.currentSession = session
  selectTurn(state.turns.get(sessionId))
  state.forceMessageScroll = true
  closeBlockViewer()
  state.turnStats = { iterations:null, estimatedPromptTokens:null, compacted:null }
  restoreComposerDraft(sessionId)
  if (rerender) renderAll()
  setComposerStatus(state.liveTurn ? turnStatus(state.liveTurn) : t('composer.ready'))
  if (state.currentView === 'memory') await loadMemoryData()
}

// ACTIONS
async function submitChat(event) {
  event.preventDefault()
  if (state.slashExecuting) return
  if (state.workspaceSwitching) return
  if (document.querySelector('.composer-toolbar [data-busy]')) return
  if (state.sending) return sendFollowup('steer')

  let input = els.composerInput.value.trim()
  const previousDraftSessionId = state.currentSessionId
  const openedMaterialId = state.openedMaterialId
  if (!input) {
    setComposerStatus(t('composer.empty'), true)
    return
  }

  if (input.startsWith('/')) {
    try {
      if (/^\/(skill|mcp|tool)\s+/.test(input)) await ensureSlashCatalogLoaded()
      if (state.sending || state.workspaceSwitching || state.currentSessionId !== previousDraftSessionId || els.composerInput.value.trim() !== input) return
      const task = resolveSlashInvocation(input, {
        skills: (state.bootstrap?.skills || []).filter(skill => !state.bootstrap?.disabledExtensions?.skills?.[skill.name]).map(skill => ({ ...skill, slug: deriveSkillSlug(skill) })),
        mcpServers: (state.bootstrap?.mcpServers || []).filter(server => !state.bootstrap?.disabledExtensions?.mcp?.[server.name]), tools: state.slashCatalog.tools || [],
      })
      if (task) input = task
      else { await executeSlashInput(input); return }
    } catch (error) { setComposerStatus(error.message, true); return }
  }
  closeSlashMenu()

  ++state.sessionLoadToken
  const turnId = crypto.randomUUID()
  const turn = {
    id:turnId, startedAt:performance.now(), sessionId:previousDraftSessionId, session:state.currentSession,
    pending:{ id:turnId, currentTask:turnId, userInput:input, messages:[], phase:'waiting' },
    events:[], delivered:new Set(), queued:new Set(), outstanding:new Set(), posting:false, stopping:false, started:false,
  }
  selectTurn(turn)
  els.composerInput.value = ''
  clearComposerDraft(previousDraftSessionId)
  syncComposerHeight()
  state.forceMessageScroll = true
  renderConversationSurface()
  setComposerStatus(t('composer.waiting'))
  let result, failure, timer
  try {
    const stream = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...workspaceHeaders },
      body: JSON.stringify({
        background:true, turnId, sessionId:previousDraftSessionId, input,
        openedMaterialId: openedMaterialId || undefined,
        references: featurePanels?.references() || [],
        ...conversationOptions(),
        ...featurePanels?.requestExtras(input),
        model: state.bootstrap?.provider?.model || undefined,
      }),
    })
    result = await readChatStream(stream, (message) => {
      if (message.type === 'started') {
        // A budget continuation can start a new worker for a background task.
        if (turn.started) return
        turn.started = true
        turn.sessionId = message.session_id
        state.turns.set(turn.sessionId, turn)
        background.changed(turn.id)
        if (state.openedMaterialId === openedMaterialId) state.openedMaterialId = null
        if (!previousDraftSessionId && turnOptions.has('draft')) {
          turnOptions.set(turn.sessionId, turnOptions.get('draft'))
          turnOptions.delete('draft')
        }
        state.currentSessionId = turn.sessionId
        state.activeTurnId = message.turn_id
        featurePanels?.clear()
        upsertConversation(turn.sessionId, turn.session, input)
        renderSidebarSessions()
        updateComposerState()
        featurePanels?.refresh()
        return
      }
      if (message.type !== 'event') return
      const e = message.event, pending = turn.pending
      if (e.type === 'tool_call') turn.outstanding.add(e.id)
      if (e.type === 'tool_result') turn.outstanding.delete(e.tool_use_id)
      const selected = state.liveTurn === turn
      if (e.type === 'context_compacted') {
        turn.session = e.session
        pending.messages = []
        pending.userAlreadySaved = true
        if (selected) {
          state.currentSession = turn.session
          setComposerStatus((state.locale === 'zh' ? '上下文已整理 ' : 'Context compacted ') + e.before_tokens + ' → ' + e.after_tokens + ' tokens')
        }
      }
      if (e.type === 'user_message') {
        if (e.task_id && pending.currentTask !== e.task_id) turn.startedAt = performance.now()
        pending.currentTask = e.task_id || pending.currentTask
        turn.outstanding.clear()
        turn.delivered.add(e.id)
        turn.queued.delete(e.id)
        if (e.id === turn.noticeId) turn.delivery = state.locale === 'zh' ? '已交给智能体' : 'Delivered'
        if (selected) {
          syncFollowup()
          void featurePanels?.refreshGoal().catch(() => {})
        }
      }
      const phase = { assistant_reasoning_delta:'reasoning', assistant_text_delta:'streaming',
        tool_call:'tool', tool_call_delta:'preparing', tool_result:turn.outstanding.size ? 'tool' : 'waiting', user_message:'waiting' }[e.type]
      if (phase && phase !== pending.phase) {
        pending.phase = phase
        if (selected && !turn.stopping) setComposerStatus(turnStatus(turn))
      }
      turn.events.push(e)
      appendChatEvent(pending.messages, e.type === 'user_message' ? {...e,task_id:pending.currentTask} : e)
      if (!selected || timer) return
      timer = setTimeout(() => {
        timer = null
        if (state.liveTurn === turn && !renderStreamingTail()) renderConversationSurface()
      }, 50)
    })
    turn.session = result.session
    turn.events = result.events || turn.events
  } catch (error) {
    // A failed subscriber connection does not imply a failed task.
    if (turn.started) result = await background.recoverStream(turn).catch(() => null)
    if (result?.session) turn.session = result.session
    if (result?.remote && state.liveTurn === turn) setComposerStatus(turnStatus(turn))
    if (!result) failure = error.message || t('composer.sendFailed')
    if (turn.started && !result) {
      // A broken transport may not send the host's completion record.
      const messages = [...(turn.session?.messages || [])]
      if (!turn.pending.userAlreadySaved) messages.push({ role:'user', task_id:turnId, blocks:[{type:'text',text:input}] })
      messages.push(...turn.pending.messages, { role:'system', blocks:[{type:'text',text:'The preceding turn did not complete: ' + failure}] })
      turn.session = {...turn.session,messages}
    } else if (!turn.started && state.liveTurn === turn) {
      els.composerInput.value = input
      persistComposerDraft()
      syncComposerHeight()
    }
  } finally {
    clearTimeout(timer)
    if (turn.remote) return
    if (turn.started) {
      state.turns.delete(turn.sessionId)
      background.changed(turn.id)
      upsertConversation(turn.sessionId, turn.session, input)
    }
    const failed = Boolean(failure || result?.status === 'failed')
    if (state.liveTurn === turn) {
      state.currentSession = turn.session
      selectTurn(null)
      state.lastEvents = turn.events
      state.turnStats = { iterations:result?.iterations ?? null, estimatedPromptTokens:result?.estimatedPromptTokens ?? null, compacted:result?.compacted ?? null }
      renderConversationSurface()
      setComposerStatus(failure || (result.status === 'cancelled' ? t('composer.stopped') : result.error || t('composer.done', {
        iterations: result.iterations, tokens: result.estimatedPromptTokens,
      })), failed)
      if (turn.queued.size && !failed) {
        setComposerStatus(state.locale === 'zh' ? '本轮已结束，仍有消息在队列中，可在「＋」中查看。' : 'Turn ended. Messages still queued under +.')
      }
    } else {
      window.dispatchEvent(new Event('opencowork:composer-state'))
    }
    if (turn.started && (state.currentSessionId !== turn.sessionId || state.currentView !== 'chat' || document.hidden)) {
      announceTurn(turn, failed || result?.status === 'cancelled')
    }
    renderSidebarSessions()
    if (state.currentView === 'history') renderHistoryList()
  }
}

async function stopChat() {
  const turn = state.liveTurn
  if (!turn?.started || turn.stopping) return
  turn.stopping = state.stopping = true
  els.turnWait.hidden = true
  updateComposerState()
  setComposerStatus(t('composer.stopping'))
  try {
    await request('/api/chat/' + encodeURIComponent(turn.id) + '/cancel', { method:'POST' })
  } catch (error) {
    turn.stopping = false
    if (state.liveTurn !== turn) return
    state.stopping = false
    renderMessages()
    updateComposerState()
    setComposerStatus(error.message, true)
  }
}

function startNewSession() {
  if (state.sending && !state.activeTurnId) return setComposerStatus(t('composer.waiting'))
  selectTurn(null)
  featurePanels?.clear()
  ++state.sessionLoadToken
  persistComposerDraft()
  setView('chat')
  state.openedMaterialId = null
  state.currentSessionId = null
  state.currentSession = null
  state.lastEvents = []
  state.forceMessageScroll = true
  closeBlockViewer()
  state.turnStats = {
    iterations: null,
    estimatedPromptTokens: null,
    compacted: null,
  }
  state.expandedBlocks.clear()
  restoreComposerDraft(null)
  renderAll()
  setComposerStatus(t('composer.newSessionReady'))
  queueMicrotask(() => els.composerInput.focus())
}

async function copyCurrentSessionId() {
  if (!state.currentSessionId) return
  try {
    await copyText(state.currentSessionId)
    setComposerStatus(t('composer.sessionIdCopied'))
  } catch {
    setComposerStatus(t('composer.copyFailed'), true)
  }
}

async function copyProjectPath(kind) {
  const value = kind === 'skills' ? projectSkillDirectory() : state.bootstrap?.settingsFile || ''
  if (!value) {
    setComposerStatus(t('settings.noPath'), true)
    return
  }
  try {
    await copyText(value)
    setComposerStatus(t('composer.pathCopied'))
  } catch {
    setComposerStatus(t('composer.copyFailed'), true)
  }
}

async function copyMemoryPath() {
  const document = state.memory.selectedDocument
  if (!document) {
    setComposerStatus(t('memory.selectFirst'), true)
    return
  }
  try {
    await copyText(document.path)
    setComposerStatus(t('composer.pathCopied'))
  } catch {
    setComposerStatus(t('composer.copyFailed'), true)
  }
}

async function refreshMemory() {
  await loadMemoryData({ preserveSelection: true })
  setComposerStatus(t('common.refresh'))
}

function openMemoryNote(content = '', source = null) {
  if (!confirmMemoryDiscard()) return
  state.memory.editing = false
  state.memory.draftContent = state.memory.originalContent
  state.memory.rememberSource = source
  els.memoryRememberDestination.value = 'projectNote'
  els.memoryRememberContent.value = content
  els.memoryCreatePath.value = ''
  document.querySelector('#memory-named-options').open = false
  els.memoryRememberStatus.hidden = true
  if (state.currentView !== 'memory') setView('memory')
  memoryLibrary?.select('notes')
  openDrawer('memoryNew')
}

async function rememberFromSettings(event) {
  event.preventDefault()
  const content = els.memoryRememberContent.value.trim()
  if (!content) return
  const destination = els.memoryRememberDestination.value
  const form = els.memoryRememberForm
  const button = form.querySelector('button[type="submit"]')
  const status = els.memoryRememberStatus
  button.disabled = true
  status.hidden = true
  setDrawerStatus(t('memory.loading'))
  try {
    const source = destination === 'projectNote' ? state.memory.rememberSource : null
    const { document: saved } = await request('/api/memory/remember', {
      method: 'POST',
      body: JSON.stringify({ destination, content, ...source }),
    })
    if (els.memoryRememberContent.value.trim() === content) {
      els.memoryRememberContent.value = ''
      state.memory.rememberSource = null
    }
    state.memory.selectedKey = memoryDocumentKey(saved)
    state.memory.search = ''
    state.memory.filter = 'all'
    const usage = {
      projectNote: 'memory.rememberNote',
      projectFixed: 'memory.rememberFixed',
      personal: 'memory.rememberPersonal',
    }[destination]
    status.textContent = t('memory.saved') + ' ' + t(usage)
    status.hidden = false
    await loadMemoryData()
    drawerSnapshot = drawerValues()
    closeDrawer()
  } catch (error) {
    setDrawerStatus(error.message, true)
  } finally {
    button.disabled = false
  }
}

let memorySearchTimer
async function searchMemoryDocuments(query) {
  const sessionId = state.currentSessionId
  const params = new URLSearchParams({ q: query })
  if (sessionId) params.set('sessionId', sessionId)
  try {
    const results = await request(`/api/memory?${params}`)
    if (state.memory.search.trim().toLowerCase() !== query || state.currentSessionId !== sessionId) return
    state.memory.searchMatches = { query, keys: new Set(results.documents.map(memoryDocumentKey)) }
    renderMemoryList()
  } catch (error) {
    if (state.memory.search.trim().toLowerCase() === query) setComposerStatus(error.message, true)
  }
}

async function createMemoryDocument() {
  const relativePathRaw = String(els.memoryCreatePath.value || '').trim()
  if (!relativePathRaw) {
    setComposerStatus(t('memory.createPathRequired'), true)
    els.memoryCreatePath.focus()
    return
  }
  const relativePath = /\.[a-z0-9]+$/i.test(relativePathRaw) ? relativePathRaw : `${relativePathRaw}.md`
  try {
    await request('/api/memory/save', {
      method: 'POST',
      body: JSON.stringify({
        scope: els.memoryCreateScope.value,
        relativePath,
        sessionId: null,
        expectedRevision: '',
        content: els.memoryRememberContent.value.trim(),
      }),
    })
    els.memoryCreatePath.value = ''
    els.memoryRememberContent.value = ''
    await loadMemoryData({ preserveSelection: false })
    const next = currentMemoryDocuments().find((document) =>
      document.scope === els.memoryCreateScope.value && document.relativePath === relativePath.replace(/\\/g, '/')
    )
    if (next) {
      await selectMemoryDocument(next)
    }
    els.memoryRememberStatus.hidden = false
    els.memoryRememberStatus.textContent = t('memory.created')
    drawerSnapshot = drawerValues()
    closeDrawer()
  } catch (error) {
    setDrawerStatus(error.message || t('memory.create'), true)
  }
}

async function saveMemoryDocument() {
  const document = state.memory.selectedDocument
  if (!document) {
    setComposerStatus(t('memory.selectFirst'), true)
    return
  }
  try {
    const response = await request('/api/memory/save', {
      method: 'POST',
      body: JSON.stringify({
        scope: document.scope,
        relativePath: document.relativePath,
        sessionId: state.currentSessionId || null,
        expectedRevision: state.memory.revision,
        content: els.memoryContent.value,
      }),
    })
    state.memory.selectedKey = memoryDocumentKey(response.document)
    state.memory.selectedDocument = response.document
    state.memory.revision = response.revision || ''
    state.memory.originalContent = response.content || ''
    state.memory.draftContent = state.memory.originalContent
    state.memory.editing = false
    await loadBootstrap({ allowAutoSelect: false })
    if (state.currentView === 'memory') {
      await loadMemoryData({ preserveSelection: true })
    }
    setMemoryEditorFeedback(t('memory.saved'))
    globalThis.document.querySelector('#memory-edit-button').focus()
  } catch (error) {
    setMemoryEditorFeedback(error.message || t('memory.save'), true)
  }
}

function cancelMemoryEdit() {
  if (!confirmMemoryDiscard()) return
  state.memory.draftContent = state.memory.originalContent
  state.memory.editing = false
  renderMemoryEditor()
  document.querySelector('#memory-edit-button').focus()
}

async function deleteMemoryDocumentAction() {
  const document = state.memory.selectedDocument
  if (!document || !document.exists) {
    setComposerStatus(t('memory.selectFirst'), true)
    return
  }
  const confirmed = window.confirm(t('memory.deleteConfirm', { name: document.relativePath }))
  if (!confirmed) return
  try {
    state.memory.overview = await request('/api/memory/delete', {
      method: 'POST',
      body: JSON.stringify({
        scope: document.scope,
        relativePath: document.relativePath,
        sessionId: state.currentSessionId || null,
      }),
    })
    state.memory.selectedKey = null
    state.memory.selectedDocument = null
    state.memory.draftContent = ''
    await loadBootstrap({ allowAutoSelect: false })
    await loadMemoryData({ preserveSelection: false })
    setComposerStatus(t('memory.deleted'))
  } catch (error) {
    setComposerStatus(error.message || t('common.delete'), true)
  }
}

function applySelectedSkillTemplate() {
  if (!els.skillTemplate) return
  const template = skillTemplates()[els.skillTemplate.value] || skillTemplates().blank
  const hasContent = els.skillContent.value.trim().length > 0
  const willReplace = hasContent && els.skillContent.value !== (template.content || '')
  if (willReplace && !window.confirm(t('skill.templateConfirm'))) {
    return
  }

  if (!els.skillDescription.value.trim() && template.description) {
    els.skillDescription.value = template.description
  }
  if (!els.skillWhen.value.trim() && template.when) {
    els.skillWhen.value = template.when
  }
  els.skillContent.value = template.content || ''
  setDrawerStatus(t('skill.templateApplied'))
}

function applySelectedMcpPreset() {
  if (!els.mcpPreset) return
  const preset = mcpPresets()[els.mcpPreset.value] || mcpPresets().blank
  const hasContent = [
    els.mcpName.value,
    els.mcpCommand.value,
    els.mcpArgs.value,
    els.mcpEndpoint.value,
    els.mcpTokenEnv.value,
    els.mcpTokenPath.value,
  ].some((value) => String(value || '').trim().length > 0)
  if (hasContent && !window.confirm(t('mcp.presetConfirm'))) {
    return
  }

  els.mcpName.value = preset.name
  els.mcpTransport.value = preset.transport
  els.mcpCommand.value = preset.command
  els.mcpArgs.value = preset.args
  els.mcpEndpoint.value = preset.endpoint
  els.mcpTimeoutMs.value = preset.timeoutMs
  els.mcpAuthType.value = preset.authType
  els.mcpTokenEnv.value = preset.tokenEnv
  els.mcpTokenPath.value = preset.tokenPath
  renderMcpFieldState()
  setDrawerStatus(t('mcp.presetApplied'))
}


function toolByName(name) {
  return (state.slashCatalog.tools || []).find((tool) => tool.name === name) || null
}

async function showToolManifest(name = null) {
  await ensureSlashCatalogLoaded()
  if (name) {
    const tool = toolByName(name)
    if (!tool) {
      setComposerStatus(t('slash.unknown'), true)
      return
    }
    openBlockViewer({
      title: tool.name,
      content: `${tool.description}\n\nPermission: ${tool.permission}\nSource: ${tool.source}`,
    })
    return
  }
  const content = (state.slashCatalog.tools || [])
    .map((tool) => `- ${tool.name} [${tool.source}] (${tool.permission})\n  ${tool.description}`)
    .join('\n\n')
  openBlockViewer({
    title: '/tools',
    content: content || '-',
  })
}

async function openSkillFromSlash(slug) {
  setView('settings')
  setSettingsTab('skills')
  await selectSkill(slug)
  openDrawer('skill')
}

function openMcpFromSlash(name) {
  setView('settings')
  setSettingsTab('mcp')
  state.selectedMcpName = name
  renderMcpEditor()
  renderMcpList()
  openDrawer('mcp')
}

async function executeSlashInput(rawInput) {
  if (state.slashExecuting || state.sending) return false
  const input = String(rawInput || '').trim()
  if (!input.startsWith('/')) return false
  const [command, ...rest] = input.slice(1).split(/\s+/)
  const argument = rest.join(' ').trim()
  const originSession = state.currentSessionId, originDraft = els.composerInput.value

  const finishSlash = (statusKeyOrText, vars = {}) => {
    if (state.currentSessionId !== originSession || els.composerInput.value !== originDraft) return
    els.composerInput.value = ''
    clearComposerDraft()
    closeSlashMenu()
    syncComposerHeight()
    updateComposerState()
    setComposerStatus(
      statusKeyOrText.includes('.') ? t(statusKeyOrText, vars) : statusKeyOrText,
    )
  }

  switch (command) {
    case 'remember':
    case 'help':
    case 'status':
    case 'compact':
    case 'permissions': {
      state.slashExecuting = true
      closeSlashMenu(); updateComposerState()
      setComposerStatus(state.locale === 'zh' ? `正在执行 ${input}…` : `Running ${input}…`)
      try {
        const response = await request('/api/slash', {
          method: 'POST',
          body: JSON.stringify({ input, sessionId: originSession }),
        })
        if (state.currentSessionId !== originSession) return true
        if (response.memory) {
          finishSlash('memory.saved')
          state.memory.selectedKey = memoryDocumentKey(response.memory)
          state.memory.search = ''
          state.memory.filter = 'all'
          setView('memory')
          memoryLibrary?.select('notes')
          openBlockViewer({ title: response.title, content: response.output })
          return true
        }
        finishSlash('slash.executed', { command: input })
        await loadBootstrap({ allowAutoSelect: false })
        if (command === 'compact' && originSession && state.currentSessionId === originSession) await loadSession(originSession)
        // loadSession closes old viewers; show the command result after refresh.
        if (state.currentSessionId === originSession) openBlockViewer({ title: response.title, content: response.output })
        return true
      } finally { state.slashExecuting = false; updateComposerState() }
    }
    case 'new':
      finishSlash('slash.executed', { command: input })
      startNewSession()
      return true
    case 'history':
      finishSlash('slash.executed', { command: input })
      setView('history')
      return true
    case 'settings':
      finishSlash('slash.executed', { command: input })
      setView('settings')
      return true
    case 'provider':
      finishSlash('slash.executed', { command: input })
      setView('settings')
      setSettingsTab('provider')
      return true
    case 'skills':
      finishSlash('slash.executed', { command: input })
      setView('settings')
      setSettingsTab('skills')
      return true
    case 'mcp':
      if (argument) {
        const server = (state.bootstrap?.mcpServers || []).find((item) => item.name === argument)
        if (!server) {
          setComposerStatus(t('slash.unknown'), true)
          return true
        }
        finishSlash('slash.executed', { command: input })
        openMcpFromSlash(server.name)
        return true
      }
      finishSlash('slash.executed', { command: input })
      setView('settings')
      setSettingsTab('mcp')
      return true
    case 'memory':
      finishSlash('slash.executed', { command: input })
      setView('memory')
      memoryLibrary?.select('notes')
      return true
    case 'acp':
      finishSlash('slash.executed', { command: input })
      setView('settings')
      setSettingsTab('acp')
      return true
    case 'tools':
      await showToolManifest()
      finishSlash('slash.executed', { command: input })
      return true
    case 'tool':
      await showToolManifest(argument)
      finishSlash('slash.executed', { command: input })
      return true
    case 'skill': {
      const target = (state.bootstrap?.skills || []).find((skill) => {
        const slug = deriveSkillSlug(skill)
        return slug === argument || skill.name === argument
      })
      if (!target) {
        setComposerStatus(t('slash.unknown'), true)
        return true
      }
      finishSlash('slash.executed', { command: input })
      await openSkillFromSlash(deriveSkillSlug(target))
      return true
    }
    default:
      setComposerStatus(t('slash.unknown'), true)
      return true
  }
}

function insertSlashItem(item) {
  if (!item || state.sending) return
  const existing = slashQuery().trim()
  // Selecting an exact command must not discard arguments already entered.
  els.composerInput.value = completeSlashInput(existing, item)
  persistComposerDraft(); closeSlashMenu(); syncComposerHeight(); updateComposerState(); els.composerInput.focus()
  setComposerStatus(state.locale === 'zh' ? '已选入命令，可补充任务或参数后发送。' : 'Command selected. Add a task or arguments, then send.')
}

async function viewSlashItem(item) {
  closeSlashMenu()
  switch (item.action.type) {
    case 'open-skill': return openSkillFromSlash(item.action.slug)
    case 'open-mcp': return openMcpFromSlash(item.action.name)
    case 'show-tool': return showToolManifest(item.action.name)
    default: openBlockViewer({ title: item.title, content: item.subtitle })
  }
}

async function executeSlashItem(item) {
  if (!item || state.sending) return
  if (['open-skill', 'open-mcp', 'show-tool'].includes(item.action.type) || item.takesArguments) {
    insertSlashItem(item); return
  }
  await executeSlashInput(item.insertion)
}

async function deleteSession(sessionId) {
  if (state.turns.has(sessionId) || state.sending) return setComposerStatus(t('composer.stopFirst'), true)
  const confirmed = window.confirm(t('confirm.deleteSession', { id: sessionId }))
  if (!confirmed) return

  try {
    const sessions = await request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    })
    if (state.bootstrap) {
      state.bootstrap.sessions = sessions
    }
    state.unread.delete(sessionId)
    if (state.pinned.delete(sessionId)) saveKeys('pinned', state.pinned)
    if (state.currentSessionId === sessionId) {
      state.openedMaterialId = null
      state.currentSessionId = null
      state.currentSession = null
      state.lastEvents = []
      state.turnStats = {
        iterations: null,
        estimatedPromptTokens: null,
        compacted: null,
      }
    }
    renderAll()
    setComposerStatus(t('composer.deletedSession', { id: sessionId }))
  } catch (error) {
    setComposerStatus(error.message || t('common.delete'), true)
  }
}

function toggleExpandAll() {
  const keys = []
  const messages = buildVisibleMessages(), processIndexes = processMessageIndexes(messages)
  messages.forEach((message, messageIndex) => {
    ;(message.blocks || []).forEach((block, blockIndex) => {
      const key = `${messageIndex}:${blockIndex}`
      if (processIndexes.has(messageIndex) || block.type === 'tool_use' || block.type === 'tool_result') keys.push(key)
    })
  })

  const allExpanded = keys.length > 0 && keys.every((key) => state.expandedBlocks.has(key)) &&
    [...els.messageList.querySelectorAll('.execution-process')].every(node => node.open)
  if (allExpanded) {
    keys.forEach((key) => state.expandedBlocks.delete(key))
  } else {
    keys.forEach((key) => state.expandedBlocks.add(key))
  }
  els.messageList.querySelectorAll('.execution-process').forEach(node => { node.open = !allExpanded })
  renderMessages()
}

async function submitProvider(event) {
  event.preventDefault()
  if (!els.providerProfileLabel.value.trim()) {
    setDrawerStatus(t('errors.providerProfileLabelRequired'), true)
    els.providerProfileLabel.focus()
    return
  }
  if (!els.providerModel.value.trim()) {
    setDrawerStatus(t('errors.providerModelRequired'), true)
    els.providerModel.focus()
    return
  }
  if (!els.providerBaseUrl.value.trim()) {
    setDrawerStatus(t('errors.providerBaseUrlRequired'), true)
    els.providerBaseUrl.focus()
    return
  }
  try {
    const editingId = state.selectedProviderProfileId
    const existingIds = new Set(currentProviderProfiles().map(profile => profile.id))
    const saved = await request('/api/provider-profiles', {
      method: 'POST',
      body: JSON.stringify({
        id: state.selectedProviderProfileId,
        label: els.providerProfileLabel.value.trim(),
        model: els.providerModel.value.trim(),
        name: els.providerName.value.trim() || els.providerProfileLabel.value.trim(),
        apiKey: els.providerApiKey.value.trim() || null,
        clearApiKey: Boolean(els.providerClearApiKey?.checked),
        baseUrl: els.providerBaseUrl.value.trim(),
        baseUrlEnv: els.providerBaseUrlEnv.value.trim() || null,
        timeoutMs: Number(els.providerTimeoutMs.value || 90000),
        streaming: els.providerStreaming.checked,
        modelCapabilities: {
          contextWindow: els.providerContextWindow.value ? Number(els.providerContextWindow.value) : null,
          maxConcurrentRequests:Number(els.providerRequestConcurrency.value||64),
          maxOutputTokens: els.providerOutputLimit.value ? Number(els.providerOutputLimit.value) : null,
          supportsImages: els.providerImages.value ? els.providerImages.value === 'true' : null,
          requiresReasoningContent: els.providerReasoningReplay.checked,
        },
        maxRetries: Math.max(0, Math.min(5, Math.trunc(Number(els.providerMaxRetries.value || 2)))),
        apiFormat: els.providerApiFormat.value,
        decisionAuth: els.providerDecisionAuth.value,
        apiKeyEnv: els.providerApiKeyEnv.value.trim(),
        activate: Boolean(els.providerProfileActivate.checked),
      }),
    })
    // Keep the saved profile selected even when the active chat model is unchanged.
    const created = saved.find(profile => !existingIds.has(profile.id)
      && profile.apiFormat === els.providerApiFormat.value
      && profile.label === els.providerProfileLabel.value.trim())
    await loadBootstrap({ allowAutoSelect: false })
    state.selectedProviderProfileId = editingId || created?.id || state.selectedProviderProfileId
    renderProviderProfileEditor()
    renderProviderProfilesList()
    drawerSnapshot = drawerValues()
    setDrawerStatus(t('providerProfiles.saved'))
  } catch (error) {
    setDrawerStatus(error.message || t('providerProfiles.save'), true)
  }
}

function newProviderProfile() {
  document.querySelector('#provider-preset-field').hidden = false
  document.querySelector('#provider-preset').value = ''
  document.querySelector('#provider-key-link').hidden = true
  document.querySelector('#provider-model-options').replaceChildren()
  state.selectedProviderProfileId = null
  setSettingsTab('provider')
  renderProviderProfileEditor()
  renderProviderProfilesList()
  openDrawer('provider')
}

function resetProvider() {
  renderProviderProfileEditor()
  setDrawerStatus(t('common.reset'))
}

async function activateProviderProfile(profileId) {
  try {
    await request(`/api/provider-profiles/${encodeURIComponent(profileId)}/activate`, {
      method: 'POST',
    })
    await loadBootstrap({ allowAutoSelect: false })
    state.selectedProviderProfileId = profileId
    setComposerStatus(t('providerProfiles.activated'))
  } catch (error) {
    renderComposerSettings()
    setComposerStatus(error.message || t('providerProfiles.activateButton'), true)
    throw error
  }
}

async function deleteProviderProfile() {
  const profile = selectedProviderProfile()
  if (!profile) return
  const confirmed = window.confirm(t('providerProfiles.deleteConfirm', { name: profile.label }))
  if (!confirmed) return

  try {
    await request(`/api/provider-profiles/${encodeURIComponent(profile.id)}`, {
      method: 'DELETE',
    })
    state.selectedProviderProfileId = null
    await loadBootstrap({ allowAutoSelect: false })
    closeDrawer()
    setComposerStatus(t('providerProfiles.deleted'))
  } catch (error) {
    setDrawerStatus(error.message || t('common.delete'), true)
  }
}

async function selectSkill(slug) {
  state.selectedSkillSlug = slug
  state.selectedSkillDetail = await request(`/api/skills/${encodeURIComponent(slug)}`)
  renderSkillEditor()
  renderSkillsList()
}

function newSkill() {
  state.selectedSkillSlug = null
  state.selectedSkillDetail = null
  renderSkillEditor()
  renderSkillsList()
  openDrawer('skill')
}

function resetSkillEditor() {
  if (state.selectedSkillDetail) {
    renderSkillEditor()
  } else {
    state.selectedSkillSlug = null
    state.selectedSkillDetail = null
    renderSkillEditor()
    renderSkillsList()
  }
  setDrawerStatus(t('skills.reset'))
}

async function submitSkill(event) {
  event.preventDefault()
  if (!els.skillName.value.trim()) {
    setDrawerStatus(t('errors.skillNameRequired'), true)
    els.skillName.focus()
    return
  }
  if (!els.skillContent.value.trim()) {
    setDrawerStatus(t('errors.skillContentRequired'), true)
    els.skillContent.focus()
    return
  }
  try {
    const nextSlug = state.selectedSkillSlug || slugify(els.skillName.value)
    const skills = await request('/api/skills', {
      method: 'POST',
      body: JSON.stringify({
        slug: state.selectedSkillSlug || null,
        name: els.skillName.value.trim(),
        description: els.skillDescription.value.trim() || null,
        whenToUse: els.skillWhen.value.trim() || null,
        argumentHint: els.skillArgumentHint.value.trim() || null,
        allowedTools: splitComma(els.skillTools.value),
        paths: splitComma(els.skillPaths.value),
        executionContext: els.skillContext.value || null,
        version: els.skillVersion.value.trim() || null,
        agent: els.skillAgent.value.trim() || null,
        model: els.skillModel.value.trim() || null,
        effort: els.skillEffort.value.trim() || null,
        content: els.skillContent.value.trim(),
      }),
    })
    if (state.bootstrap) state.bootstrap.skills = skills
    await loadBootstrap({ allowAutoSelect: false })
    await selectSkill(nextSlug)
    openDrawer('skill')
    setDrawerStatus(t('skills.saved'))
  } catch (error) {
    setDrawerStatus(error.message || t('skill.save'), true)
  }
}

async function deleteSkill() {
  if (!state.selectedSkillSlug || !state.selectedSkillDetail || !isProjectLocalSkill(state.selectedSkillDetail)) {
    return
  }

  const confirmed = window.confirm(t('skills.deleteConfirm', { name: state.selectedSkillDetail.name }))
  if (!confirmed) return

  try {
    const skills = await request(`/api/skills/${encodeURIComponent(state.selectedSkillSlug)}`, {
      method: 'DELETE',
    })
    if (state.bootstrap) state.bootstrap.skills = skills
    state.selectedSkillSlug = null
    state.selectedSkillDetail = null
    renderSkillEditor()
    renderSkillsList()
    closeDrawer()
    setComposerStatus(t('skills.deleted'))
  } catch (error) {
    setDrawerStatus(error.message || t('common.delete'), true)
  }
}

function newMcp() {
  state.selectedMcpName = null
  renderMcpEditor()
  renderMcpList()
  openDrawer('mcp')
}

function resetMcpEditor() {
  renderMcpEditor()
  setDrawerStatus(t('mcp.reset'))
}

async function submitMcp(event) {
  event.preventDefault()
  const transport = els.mcpTransport.value
  const authType = els.mcpAuthType.value
  if (!els.mcpName.value.trim()) {
    setDrawerStatus(t('errors.mcpNameRequired'), true)
    els.mcpName.focus()
    return
  }
  if (!isNetworkTransport(transport) && !els.mcpCommand.value.trim()) {
    setDrawerStatus(t('errors.mcpCommandRequired'), true)
    els.mcpCommand.focus()
    return
  }
  if (isNetworkTransport(transport) && !els.mcpEndpoint.value.trim()) {
    setDrawerStatus(t('errors.mcpEndpointRequired'), true)
    els.mcpEndpoint.focus()
    return
  }
  if (authType === 'bearer-env' && !els.mcpTokenEnv.value.trim()) {
    setDrawerStatus(t('errors.mcpTokenEnvRequired'), true)
    els.mcpTokenEnv.focus()
    return
  }
  if (authType === 'bearer-file' && !els.mcpTokenPath.value.trim()) {
    setDrawerStatus(t('errors.mcpTokenPathRequired'), true)
    els.mcpTokenPath.focus()
    return
  }
  try {
    const nextName = els.mcpName.value.trim()
    const servers = await request('/api/mcp', {
      method: 'POST',
      body: JSON.stringify({
        originalName: state.selectedMcpName || null,
        name: nextName,
        transport: els.mcpTransport.value,
        command: els.mcpCommand.value.trim() || null,
        args: splitComma(els.mcpArgs.value),
        endpoint: els.mcpEndpoint.value.trim() || null,
        timeoutMs: els.mcpTimeoutMs.value ? Number(els.mcpTimeoutMs.value) : null,
        authType: els.mcpAuthType.value,
        tokenEnv: els.mcpTokenEnv.value.trim() || null,
        tokenPath: els.mcpTokenPath.value.trim() || null,
      }),
    })
    if (state.bootstrap) state.bootstrap.mcpServers = servers
    state.selectedMcpName = nextName
    await loadBootstrap({ allowAutoSelect: false })
    openDrawer('mcp')
    setDrawerStatus(t('mcp.saved'))
  } catch (error) {
    setDrawerStatus(error.message || t('mcp.save'), true)
  }
}

async function deleteMcp() {
  if (!state.selectedMcpName) return
  const confirmed = window.confirm(t('mcp.deleteConfirm', { name: state.selectedMcpName }))
  if (!confirmed) return

  try {
    const servers = await request(`/api/mcp/${encodeURIComponent(state.selectedMcpName)}`, {
      method: 'DELETE',
    })
    if (state.bootstrap) state.bootstrap.mcpServers = servers
    state.selectedMcpName = null
    renderMcpEditor()
    renderMcpList()
    closeDrawer()
    setComposerStatus(t('mcp.deleted'))
  } catch (error) {
    setDrawerStatus(error.message || t('common.delete'), true)
  }
}

async function refreshAcp() {
  try {
    const overview = await request('/api/acp')
    applyAcpOverview(overview)
    setComposerStatus(t('acp.refreshDone'))
  } catch (error) {
    setComposerStatus(error.message || t('acp.refreshFailed'), true)
  }
}

function buildAcpSettingsPayload({ source = 'defaults' } = {}) {
  const settings = currentAcpOverview().settings || {}
  const channels = currentAcpChannels(settings)
  const useDrawerValues = source === 'channel'
  const nextChannels = channels.map((channel) => {
    if (channel.channelType !== state.selectedChannelType || !useDrawerValues) {
      return {
        channelType: channel.channelType,
        label: channel.label,
        config: channel.config || {},
      }
    }
    switch (channel.channelType) {
      case 'discord':
        return {
          channelType: channel.channelType,
          label: channel.label || t('acp.channelDiscordName'),
          config: {
            ...(channel.config || {}),
            token: els.channelDiscordToken?.value.trim() || '',
            guildId: els.channelDiscordGuildId?.value.trim() || '',
            pollMs: els.channelDiscordPollMs?.value ? Number(els.channelDiscordPollMs.value) : 5000,
          },
        }
      default:
        return {
          channelType: channel.channelType,
          label: channel.label,
          config: channel.config || {},
        }
    }
  })

  return {
    defaultCwd: els.acpDefaultCwd.value.trim() || null,
    codexArgsText: els.acpCodexArgs.value,
    claudeArgsText: els.acpClaudeArgs.value,
    channels: nextChannels,
  }
}

async function saveAcpSettings({ source = 'defaults' } = {}) {
  try {
    const overview = await request('/api/acp', {
      method: 'POST',
      body: JSON.stringify(buildAcpSettingsPayload({ source })),
    })
    applyAcpOverview(overview)
    if (source === 'channel') {
      setDrawerStatus(t('acp.channelSaved'))
      setComposerStatus(t('acp.channelSaved'))
      renderAcpChannelEditor(overview.settings || {})
      drawerSnapshot = drawerValues()
    } else {
      setComposerStatus(t('acp.defaultsSaved'))
    }
  } catch (error) {
    if (source === 'channel') {
      setDrawerStatus(error.message || t('acp.saveFailed'), true)
    } else {
      setComposerStatus(error.message || t('acp.saveFailed'), true)
    }
  }
}

async function saveChannelSettings(event) {
  event.preventDefault()
  await saveAcpSettings({ source: 'channel' })
}

function resetChannelEditor() {
  renderAcpChannelEditor()
  setDrawerStatus(t('drawer.ready'))
}

async function createAcpThread() {
  const channelId = els.acpThreadChannelId.value.trim()
  if (!channelId) {
    setComposerStatus(t('acp.channelIdRequired'), true)
    els.acpThreadChannelId.focus()
    return
  }

  try {
    const overview = await request('/api/acp/threads', {
      method: 'POST',
      body: JSON.stringify({
        title: els.acpThreadTitle.value.trim() || null,
        runtime: els.acpThreadRuntime.value,
        channelId,
        channelName: els.acpThreadChannelName.value.trim() || null,
        cwd: els.acpThreadCwd.value.trim() || null,
      }),
    })
    applyAcpOverview(overview)
    els.acpThreadTitle.value = ''
    els.acpThreadChannelName.value = ''
    els.acpThreadCwd.value = ''
    setComposerStatus(t('acp.threadBound', { channelId }))
  } catch (error) {
    setComposerStatus(error.message || t('acp.threadCreateFailed'), true)
  }
}

async function resetAcpThread(threadId) {
  try {
    const overview = await request(`/api/acp/threads/${encodeURIComponent(threadId)}/reset`, {
      method: 'POST',
    })
    applyAcpOverview(overview)
    setComposerStatus(t('acp.threadReset', { threadId }))
  } catch (error) {
    setComposerStatus(error.message || t('acp.threadResetFailed'), true)
  }
}

async function deleteAcpThread(threadId, label = threadId) {
  const confirmed = window.confirm(t('acp.threadDeleteConfirm', { label }))
  if (!confirmed) return

  try {
    const overview = await request(`/api/acp/threads/${encodeURIComponent(threadId)}`, {
      method: 'DELETE',
    })
    applyAcpOverview(overview)
    setComposerStatus(t('acp.threadDeleted', { threadId }))
  } catch (error) {
    setComposerStatus(error.message || t('acp.threadDeleteFailed'), true)
  }
}

// EVENTS
els.sidebarToggleButton.addEventListener('click', toggleSidebar)
els.newSessionButton.addEventListener('click', startNewSession)
els.sessionNewButton.addEventListener('click', startNewSession)
els.sessionCopyIdButton.addEventListener('click', copyCurrentSessionId)
els.localeToggleButton.addEventListener('click', toggleLocale)
els.sessionOverviewLaunchButton.addEventListener('click', () => togglePane('overview'))
els.utilityLaunchButton.addEventListener('click', () => togglePane('utility'))
function closeSessionOverview() {
  if (state.paneState.overview) return
  togglePane('overview')
  els.sessionOverviewLaunchButton.focus({ preventScroll: true })
}
els.sessionOverviewToggle.addEventListener('click', closeSessionOverview)
els.utilityDrawerToggle.addEventListener('click', () => togglePane('utility'))
els.workspacePaneToggle.addEventListener('click', () => togglePane('workspace'))
els.activityPaneToggle.addEventListener('click', () => togglePane('activity'))
els.reloadSessionsButton.addEventListener('click', async () => {
  try {
    await loadBootstrap({ allowAutoSelect: state.currentView === 'chat' })
    setComposerStatus(t('composer.refreshDone'))
  } catch (error) {
    setComposerStatus(error.message || t('composer.refreshFailed'), true)
  }
})
els.sessionSearch.addEventListener('input', (event) => {
  state.sessionFilter = event.target.value || ''
  renderSidebarSessions()
  renderWorkspaceMeta()
})
els.navButtons.forEach((button) => {
  button.addEventListener('click', () => setView(button.dataset.view))
})
els.examplePills.forEach((button) => {
  button.addEventListener('click', () => {
    const promptKey = button.dataset.promptKey
    const prompt = promptKey ? t(promptKey) : button.dataset.prompt || ''
    els.composerInput.value = appendDraft(els.composerInput.value, prompt)
    persistComposerDraft()
    els.composerInput.focus()
    syncComposerHeight()
    updateComposerState()
    setComposerStatus(t('composer.exampleApplied'))
  })
})
els.expandAllButton.addEventListener('click', toggleExpandAll)
els.composerForm.addEventListener('submit', submitChat)
els.stopButton.addEventListener('click', stopChat)
window.addEventListener('pagehide', () => {
  persistComposerDraft()
  if (state.currentSessionId && state.sending) sessionStorage.setItem('cowork-live-session', state.currentSessionId)
  else sessionStorage.removeItem('cowork-live-session')
})
document.getElementById('steer-now').onclick = () => sendFollowup('steer')
document.getElementById('queue-next').onclick = () => sendFollowup('queue')
const dictateButton = document.querySelector('#composer-dictate')
let dictation
dictateButton.addEventListener('click', async () => {
  if (document.querySelector('meta[name=opencowork-macos]')) {
    els.composerInput.focus()
    setComposerStatus(document.documentElement.lang.startsWith('zh') ? '按 Mac 的听写快捷键输入语音。可在系统设置 → 键盘 → 听写中查看。' : 'Use your Mac dictation shortcut. See System Settings → Keyboard → Dictation.')
    return
  }
  if (dictation) {
    dictation.abort()
    return
  }
  const input = els.composerInput
  if (input.readOnly || input.disabled) return
  const controller = new AbortController()
  dictation = controller
  const draft = input.value
  const session = state.currentSessionId
  const start = input.selectionStart
  const end = input.selectionEnd
  const english = state.locale === 'en'
  dictateButton.setAttribute('aria-pressed', 'true')
  dictateButton.textContent = '■'
  setComposerStatus(english ? 'Listening locally. Click again to cancel.' : '正在本机听写，再点一次取消。')
  try {
    const result = await request('/api/assistant/dictate', { method: 'POST', signal: controller.signal })
    if (session !== state.currentSessionId || input.value !== draft || input.readOnly || controller.signal.aborted) return
    input.setRangeText(result.text, start, end, 'end')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.focus()
  } catch (error) {
    if (!controller.signal.aborted) {
      setComposerStatus(english ? 'Check Windows speech recognition and microphone access, or use Win + H.' : '未识别到语音，请检查 Windows 语音识别和麦克风，或按 Win + H 听写。', true)
      return
    }
  } finally {
    dictation = null
    dictateButton.setAttribute('aria-pressed', 'false')
    dictateButton.textContent = '🎙'
  }
  setComposerStatus(t('composer.ready'))
})
window.addEventListener('pagehide', () => dictation?.abort())
document.addEventListener('visibilitychange', () => {
  if (document.hidden) dictation?.abort()
})
els.composerInput.addEventListener('input', () => {
  persistComposerDraft()
  syncComposerHeight()
  updateComposerState()
  updateSlashMenuFromComposer()
})
els.composerInput.addEventListener('keydown', (event) => {
  if (event.isComposing) {
    return
  }
  if (state.slashMenu.open) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveSlashSelection(1)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveSlashSelection(-1)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      closeSlashMenu()
      renderSlashMenu()
      return
    }
    if (event.key === 'Tab' && state.slashMenu.items.length) {
      event.preventDefault()
      insertSlashItem(state.slashMenu.items[state.slashMenu.activeIndex])
      return
    }
  }
  if (
    event.key === 'Enter'
    && !event.ctrlKey
    && !event.metaKey
    && !event.shiftKey
    && !event.altKey
  ) {
    event.preventDefault()
    if (state.slashMenu.open) {
      const current = slashQuery()
      const selected = state.slashMenu.items[state.slashMenu.activeIndex]
      if (!selected || current.trim() === selected.insertion || current.trim().startsWith(`${selected.insertion} `)) {
        els.composerForm.requestSubmit()
      } else {
        void executeSlashItem(selected).catch(error => setComposerStatus(error.message, true))
      }
      return
    }
    els.composerForm.requestSubmit()
  }
})
els.providerApiFormat.addEventListener('change', renderProviderProtocol)
els.providerApiKeyVisibilityButton.addEventListener('click', () => {
  state.providerApiKeyVisible = !state.providerApiKeyVisible
  renderProviderApiKeyState()
})
els.providerApiKey.addEventListener('input', () => {
  if (els.providerApiKey.value.trim() && els.providerClearApiKey?.checked) {
    els.providerClearApiKey.checked = false
  }
  renderProviderApiKeyState()
})
els.providerClearApiKey.addEventListener('change', () => {
  if (els.providerClearApiKey.checked) {
    els.providerApiKey.value = ''
  }
  renderProviderApiKeyState()
})
els.historyRefreshButton.addEventListener('click', async () => {
  await loadBootstrap({ allowAutoSelect: false })
})
els.historyNewSessionButton.addEventListener('click', startNewSession)
els.historySearch.addEventListener('input', (event) => {
  state.historyFilter = event.target.value || ''
  renderHistoryList()
})
els.skillSearch.addEventListener('input', (event) => {
  state.skillFilter = event.target.value || ''
  renderSkillsList()
})
els.skillProjectOnly.addEventListener('change', (event) => {
  state.skillProjectOnly = Boolean(event.target.checked)
  renderSkillsList()
})
els.mcpSearch.addEventListener('input', (event) => {
  state.mcpFilter = event.target.value || ''
  renderMcpList()
})
els.memorySearch.addEventListener('input', (event) => {
  state.memory.search = event.target.value || ''
  state.memory.searchMatches = null
  clearTimeout(memorySearchTimer)
  const query = state.memory.search.trim().toLowerCase()
  if (query) memorySearchTimer = setTimeout(() => searchMemoryDocuments(query), 180)
  renderMemoryList()
})
els.memoryScopeFilter.addEventListener('change', (event) => {
  state.memory.filter = event.target.value || 'all'
  renderMemoryList()
})
els.memoryGuideButton.addEventListener('click', () => {
  state.memory.guideOpen = true
  renderMemoryGuide()
  openDrawer('memoryHelp')
})
els.settingsTabs.forEach((button) => {
  button.addEventListener('click', () => setSettingsTab(button.dataset.settingsTab))
  button.addEventListener('keydown', event => {
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const tabs = els.settingsTabs, index = tabs.indexOf(button)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : -1) + tabs.length) % tabs.length
    setSettingsTab(tabs[next].dataset.settingsTab)
    tabs[next].focus()
  })
})
els.newProviderProfileButton.addEventListener('click', newProviderProfile)
els.composerPermission.addEventListener('change', () => chooseConversationOption('permissionMode', els.composerPermission.value))
els.composerModel.addEventListener('change', () => {
  const id = els.composerModel.value
  if (id === '__configure__') { renderComposerSettings(); setView('settings'); setSettingsTab('provider'); return }
  chooseConversationOption('providerProfileId', id)
})
document.querySelector('#composer-reasoning').addEventListener('change', event => chooseConversationOption('reasoningEffort', event.target.value))
let defaultProviderTimer
function showSettingsSave(error) {
  settingsPreferences?.announce(error?.message || (state.locale === 'zh' ? '已保存' : 'Settings saved'), Boolean(error))
}
document.querySelector('#default-provider-select').addEventListener('change', event => {
  const profileId = event.target.value
  clearTimeout(defaultProviderTimer)
  if (!profileId) return
  defaultProviderTimer = setTimeout(async () => {
    try { await activateProviderProfile(profileId); showSettingsSave() }
    catch (error) { showSettingsSave(error) }
  }, 400)
})
els.copySettingsPathButton.addEventListener('click', () => copyProjectPath('config'))
els.copySkillsDirButton.addEventListener('click', () => copyProjectPath('skills'))
els.saveAcpButton.addEventListener('click', saveAcpSettings)
els.refreshAcpButton.addEventListener('click', refreshAcp)
els.channelForm.addEventListener('submit', saveChannelSettings)
els.resetChannelButton.addEventListener('click', resetChannelEditor)
els.createAcpThreadButton.addEventListener('click', createAcpThread)
document.querySelector('#settings-back-button').addEventListener('click', returnFromSettings)
document.querySelector('#memory-add-button').addEventListener('click', () => openMemoryNote())
els.memoryRefreshButton.addEventListener('click', refreshMemory)
els.memoryRememberForm.addEventListener('submit', event => {
  if (document.querySelector('#memory-named-options').open && els.memoryCreatePath.value.trim()) {
    event.preventDefault()
    void createMemoryDocument()
  } else void rememberFromSettings(event)
})
els.memoryRememberContent.addEventListener('input', () => {
  if (!els.memoryRememberContent.value.trim()) state.memory.rememberSource = null
})
els.memorySourceButton.addEventListener('click', async () => {
  const source = state.memory.selectedDocument?.sourceSession
  if (!source) return
  setView('chat')
  try {
    await loadSession(source)
  } catch (error) {
    setComposerStatus(error.message, true)
  }
})
document.querySelector('#memory-material-button').onclick = async () => {
  try {
    const citation = state.memory.selectedDocument?.sourceMaterial
    if (citation) await openCitation(citation)
  } catch (error) { setComposerStatus(error.message, true) }
}
document.querySelector('#memory-versions-button').onclick = async () => {
  try {
    const selected = state.memory.selectedDocument
    if (selected) await openMemoryVersions(selected)
  } catch (error) { setComposerStatus(error.message, true) }
}
els.memoryCopyPathButton.addEventListener('click', copyMemoryPath)
els.memorySaveButton.addEventListener('click', saveMemoryDocument)
els.memoryReloadButton.addEventListener('click', cancelMemoryEdit)
document.querySelector('#memory-edit-button').addEventListener('click', () => {
  state.memory.editing = true
  renderMemoryEditor()
  els.memoryContent.focus()
})
els.memoryDeleteButton.addEventListener('click', deleteMemoryDocumentAction)
els.memoryContent.addEventListener('input', () => {
  state.memory.draftContent = els.memoryContent.value
})
els.drawerOverlay.addEventListener('click', closeDrawer)
els.closeDrawerButton.addEventListener('click', closeDrawer)
els.blockViewerOverlay.addEventListener('click', closeBlockViewer)
els.blockViewerCloseButton.addEventListener('click', closeBlockViewer)
document.addEventListener('pointerdown', (event) => {
  const target = event.target
  if (!(target instanceof Node)) return
  let changed = false
  if (
    !state.paneState.overview
    && !els.sessionOverviewDrawer?.contains(target)
    && !els.sessionOverviewLaunchButton?.contains(target)
  ) {
    state.paneState.overview = true
    changed = true
  }
  if (
    !state.paneState.utility
    && !els.utilityDrawer?.contains(target)
    && !els.utilityLaunchButton?.contains(target)
  ) {
    state.paneState.utility = true
    changed = true
  }
  if (changed) {
    persistPaneState()
    renderPaneState()
  }
})
els.blockViewerCopyButton.addEventListener('click', async () => {
  try {
    await copyText(state.blockViewer.content || '')
    setComposerStatus(t('composer.blockCopied'))
  } catch {
    setComposerStatus(t('composer.copyFailed'), true)
  }
})
els.providerForm.addEventListener('submit', submitProvider)
els.resetProviderButton.addEventListener('click', resetProvider)
els.deleteProviderProfileButton.addEventListener('click', deleteProviderProfile)
els.newSkillButton.addEventListener('click', newSkill)
els.applySkillTemplateButton.addEventListener('click', applySelectedSkillTemplate)
els.skillForm.addEventListener('submit', submitSkill)
els.resetSkillButton.addEventListener('click', resetSkillEditor)
els.deleteSkillButton.addEventListener('click', deleteSkill)
els.newMcpButton.addEventListener('click', newMcp)
els.applyMcpPresetButton.addEventListener('click', applySelectedMcpPreset)
els.mcpForm.addEventListener('submit', submitMcp)
els.mcpTransport.addEventListener('change', renderMcpFieldState)
els.mcpAuthType.addEventListener('change', renderMcpFieldState)
els.resetMcpButton.addEventListener('click', resetMcpEditor)
els.deleteMcpButton.addEventListener('click', deleteMcp)
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (!els.blockViewer.classList.contains('is-hidden')) {
      closeBlockViewer()
      return
    }
    if (!els.settingsDrawer.classList.contains('is-hidden')) {
      closeDrawer()
    } else if (!event.defaultPrevented && !document.querySelector('dialog[open]')) {
      if (state.currentView === 'settings') returnFromSettings()
      else if (state.currentView === 'chat' && !state.paneState.overview) closeSessionOverview()
    }
  }
  if ((event.ctrlKey || event.metaKey) && event.key === ',' && els.settingsDrawer.classList.contains('is-hidden')) {
    event.preventDefault()
    setView('settings')
  }
})

setView(state.currentView)
setSettingsTab(state.settingsTab)
applyStaticLocale()
setDrawerMode('provider')
renderSkillEditor()
renderMcpEditor()

const background = initBackground({
  state, request, workspaceName, workspaceKey, renderSidebarSessions, announceTurn,
  open: async item => {
    if (workspaceKey(item.workspace) !== workspaceKey(state.bootstrap.cwd)) return switchWorkspace(item.workspace,item.sessionId)
    setView('chat')
    await loadSession(item.sessionId)
  },
  renderRemote(turn) {
    if (state.liveTurn !== turn) return
    state.currentSession = turn.session
    state.stopping = turn.stopping
    renderConversationSurface()
    setComposerStatus(turnStatus(turn))
  },
  async finished(turn, item) {
    if (state.liveTurn === turn) {
      selectTurn(null)
      await loadSession(turn.sessionId)
    }
    if (state.currentSessionId !== turn.sessionId || document.hidden || state.currentView !== 'chat') {
      announceTurn(turn, item?.status !== 'completed')
    }
  },
})
loadBootstrap({ allowAutoSelect: false }).then(async () => {
  await background.start()
  const remembered = sessionStorage.getItem('cowork-live-session')
  const session = performance.getEntriesByType('navigation')[0]?.type === 'reload' && state.turns.has(remembered)
    ? remembered : new URL(location.href).searchParams.get('session')
  if (session) { await loadSession(session); const params = new URL(location.href).searchParams; if (params.has('message')) showSearchMatch({ messageIndex: Number(params.get('message')), archived: params.get('archived') === 'true', query: params.get('query') || '' }) }
  state.workspaceEntries = await request('/api/workspaces'); renderSidebarSessions()
}).catch((error) => {
  setComposerStatus(error.message || t('composer.refreshFailed'), true)
  setDrawerStatus(error.message || t('composer.refreshFailed'), true)
})

function prepareTask(instruction, { prepend = false, submit = false } = {}) {
  if (state.sending) return
  const hadDraft = Boolean(els.composerInput.value.trim())
  els.composerInput.value = appendDraft(els.composerInput.value, instruction, prepend)
  persistComposerDraft(); syncComposerHeight(); updateComposerState()
  if (submit && !hadDraft) els.composerForm.requestSubmit()
  else {
    els.composerInput.focus()
    setComposerStatus(state.locale === 'zh' ? '已保留草稿并加入任务要求，请检查后发送。' : 'Draft preserved with task instructions. Review before sending.')
  }
}
fullHistorySearch = initHistorySearch({ state, request, container: els.historyList, count: els.historyCountChip, openMatch: openHistoryMatch })
initWorkspacePicker()
initSessionActions()
window.addEventListener('opencowork:composer-state', updateComposerState)
featurePanels = initFeaturePanels({state, request, composer: els.composerInput, status: setComposerStatus, openSession: loadSession, prepareTask, setView})
schedulesPage = initSchedules({state, request, openSession: async id => { await loadSession(id); setView('chat') }})

memoryLibrary = initMemoryLibrary({
  root: document.querySelector('#memory-library'),
  request, state,
  documents: currentMemoryDocuments,
  refreshMemory: loadMemoryData,
  openDocument: openMemoryPreview,
  openSession: async id => { setView('chat'); await loadSession(id) },
  openExcerpt: openMaterialExcerpt,
  openOriginal: openMaterialOriginal,
  askMaterial(item) {
    setView('chat')
    const current = els.composerInput.value.trim()
    els.composerInput.value = `@material/${item.id} ${current}`
    persistComposerDraft()
    syncComposerHeight()
    updateComposerState()
    els.composerInput.focus()
  },
})

const providerPresets = {
  anthropic: ['Anthropic', 'https://api.anthropic.com/v1', 'https://platform.claude.com/settings/keys', 'ANTHROPIC_API_KEY', 200000, 8192, true, false],
  openai: ['OpenAI', 'https://api.openai.com/v1', 'https://platform.openai.com/api-keys', 'OPENAI_API_KEY', '', '', null, false],
  gemini: ['Gemini', 'https://generativelanguage.googleapis.com/v1beta/openai', 'https://aistudio.google.com/app/apikey', 'GEMINI_API_KEY', '', '', true, false],
  deepseek: ['DeepSeek', 'https://api.deepseek.com/v1', 'https://platform.deepseek.com/api_keys', 'DEEPSEEK_API_KEY', '', '', false, true],
  openrouter: ['OpenRouter', 'https://openrouter.ai/api/v1', 'https://openrouter.ai/keys', 'OPENROUTER_API_KEY', '', '', null, false],
  siliconflow: ['硅基流动', 'https://api.siliconflow.cn/v1', 'https://cloud.siliconflow.cn/account/ak', 'SILICONFLOW_API_KEY', '', '', null, false],
  qwen: ['通义 / Qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'https://bailian.console.aliyun.com/', 'DASHSCOPE_API_KEY', '', '', null, false],
  kimi: ['Kimi', 'https://api.moonshot.cn/v1', 'https://platform.moonshot.cn/console/api-keys', 'MOONSHOT_API_KEY', '', '', null, false],
  zhipu: ['智谱 / GLM', 'https://open.bigmodel.cn/api/paas/v4', 'https://open.bigmodel.cn/usercenter/apikeys', 'ZHIPUAI_API_KEY', '', '', null, false],
  ollama: ['Ollama', 'http://127.0.0.1:11434/v1', '', 'OLLAMA_API_KEY', '', '', null, false],
  custom: ['自定义 / Custom', '', '', 'OPENAI_API_KEY', '', '', null, false],
}

function initSettingsActions() {
  const tr = (zh, en) => state.locale === 'zh' ? zh : en
  const advanced = document.querySelector('#advanced-preferences')
  const tools = document.createElement('article')
  tools.className = 'settings-card settings-transfer'
  const info = document.createElement('p')
  info.setAttribute('role', 'status')
  const post = (path, body) => request(path, { method: 'POST', body: JSON.stringify(body) })
  function action(zh, en, run) {
    const control = document.createElement('button')
    control.type = 'button'
    control.className = 'ghost-button'
    control.textContent = tr(zh, en)
    control.addEventListener('click', async () => {
      control.disabled = true
      try { await run() } catch (error) { info.textContent = error.message }
      finally { control.disabled = false }
    })
    return control
  }
  const file = document.createElement('input')
  file.type = 'file'; file.accept = '.json,application/json'; file.hidden = true
  file.addEventListener('change', async () => {
    try {
      const item = file.files?.[0]
      if (!item) return
      if (item.size > 1024 * 1024) throw new Error(tr('配置文件不能超过 1 MiB', 'Settings files must be at most 1 MiB'))
      const data = JSON.parse(await item.text())
      if (!window.confirm(tr('用所选文件替换这个工作区的配置？当前配置会先保存一份备份。', 'Replace this workspace configuration? A backup will be saved first.'))) return
      await post('/api/settings-transfer', { action: 'import', document: data })
      await loadBootstrap(); await settingsPreferences.refresh()
      info.textContent = tr('配置已导入。备份为 settings.previous.json。', 'Settings imported. Backup: settings.previous.json.')
    } catch (error) { info.textContent = error.message }
    finally { file.value = '' }
  })
  tools.append(
    action('打开配置文件', 'Open settings file', () => post('/api/settings-file/open', {})),
    action('导出配置', 'Export settings', async () => {
      const data = await request('/api/settings-transfer')
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
      const link = document.createElement('a')
      link.href = url; link.download = 'opencowork-settings.json'; link.click()
      setTimeout(() => URL.revokeObjectURL(url), 2000)
    }),
    action('导入配置', 'Import settings', () => file.click()),
    action('恢复全部默认值', 'Restore defaults', async () => {
      if (!window.confirm(tr('重置当前工作区的配置？原配置会保存为 settings.previous.json。', 'Restore defaults for this workspace? The previous configuration will be backed up.'))) return
      if (window.prompt(tr('输入 RESET 确认重置', 'Type RESET to confirm')) !== 'RESET') return
      await post('/api/settings-transfer', { action: 'reset', confirm: 'RESET' })
      await loadBootstrap(); await settingsPreferences.refresh()
      info.textContent = tr('已恢复默认值。备份为 settings.previous.json。', 'Defaults restored. Backup: settings.previous.json.')
    }),
    action('打开模型能力检测', 'Open connection checks', () => setSettingsTab('provider')), file, info,
  )
  advanced.append(tools)
  document.querySelector('#runtime-card').append(action('复制快照', 'Copy snapshot', () => navigator.clipboard.writeText(document.querySelector('#runtime-card dl').innerText)))
  const language = document.querySelector('#settings-language')
  const syncLanguage = () => {
    language.value = localStorage.getItem('opencowork-shell-locale') || 'system'
  }
  language.addEventListener('change', () => {
    const choice = language.value
    if (choice === 'system') {
      setLocale(systemLocale())
      localStorage.removeItem('opencowork-shell-locale')
      syncLanguage()
    } else setLocale(choice)
  })
  window.addEventListener('opencowork:locale-changed', syncLanguage)
  syncLanguage()
  const picker = document.querySelector('#provider-preset')
  picker.add(new Option(tr('选择供应商', 'Choose a provider'), ''))
  for (const [key, [name]] of Object.entries(providerPresets)) picker.add(new Option(name, key))
  picker.addEventListener('change', () => {
    const preset = providerPresets[picker.value]
    if (!preset) return
    const [name, endpoint, keyUrl, env, context, output, images, reasoning] = preset
    els.providerProfileLabel.value = name
    els.providerName.value = picker.value
    els.providerBaseUrl.value = endpoint
    els.providerBaseUrlEnv.value = ''
    els.providerModel.value = ''
    els.providerApiKey.value = picker.value === 'ollama' ? 'ollama' : ''
    els.providerContextWindow.value = context
    els.providerOutputLimit.value = output
    els.providerImages.value = images === null ? '' : String(images)
    els.providerReasoningReplay.checked = reasoning
    els.providerStreaming.checked = true
    els.providerApiKeyEnv.value = env || ''
    els.providerApiFormat.value = 'chatCompletions'
    renderProviderProtocol()
    const link = document.querySelector('#provider-key-link')
    link.hidden = !keyUrl
    if (keyUrl) link.href = keyUrl
    document.querySelector('#provider-model-options').replaceChildren()
  })
  document.querySelector('#provider-fetch-models').addEventListener('click', async event => {
    const control = event.currentTarget
    control.disabled = true
    try {
      const models = await post('/api/provider-models', {
        id: state.selectedProviderProfileId || null, baseUrl: els.providerBaseUrl.value.trim(),
        apiKey: els.providerApiKey.value || null,
      })
      document.querySelector('#provider-model-options').replaceChildren(...models.map(id => new Option('', id)))
      if (!els.providerModel.value && models.length) els.providerModel.value = models[0]
      setDrawerStatus(models.length + ' ' + tr('个可选模型，也可手动填写', 'models found. You can also type a model name.'))
      els.providerModel.focus()
    } catch (error) { setDrawerStatus(error.message, true) }
    finally { control.disabled = false }
  })
}

function providerChecks(profile) {
  const row = document.createElement('div')
  row.className = 'provider-checks'
  const draw = () => {
    row.replaceChildren()
    const data = providerResults.get(profile.id)
    const translate = state.locale === 'zh'
    const names = { connection: ['连接', 'Connection'], tools: ['工具调用', 'Tools'], vision: ['图片', 'Images'], streaming: ['流式', 'Streaming'] }
    for (const check of data?.checks || []) {
      const chip = document.createElement('span')
      chip.className = 'status-tag'
      chip.textContent = (check.status === 'verified' ? '✓ ' : check.status === 'failed' ? '× ' : '· ') + (names[check.kind]?.[translate ? 0 : 1] || check.kind)
      if (check.error) chip.title = check.error
      row.append(chip)
    }
    const replay = document.createElement('span')
    replay.className = 'status-tag'
    replay.textContent = (profile.modelCapabilities?.requiresReasoningContent ? '✓ ' : '· ') + (translate ? '推理回放（配置）' : 'Reasoning replay (configured)')
    if (data?.checks) row.append(replay)
    if (data?.error) row.append(document.createTextNode(data.error))
  }
  draw()
  return { row, draw }
}
settingsPreferences = initSettings({
  state, request, setTab: setSettingsTab,
  onPermission(value) { if (state.bootstrap) state.bootstrap.permissionMode = value; renderComposerSettings() },
  openDefaultProject: () => selectDefaultProject?.(),
})
initSettingsActions()
document.querySelector('#open-remote-channels').addEventListener('click', () => openDrawer('remote'))
document.querySelector('#open-memory-library').addEventListener('click', () => setView('memory'))
document.querySelector('#open-memory-help').addEventListener('click', () => {
  state.memory.guideOpen = true
  renderMemoryGuide()
  openDrawer('memoryHelp')
})
const goalsForm = document.querySelector('#memory-goals-form')
let goalsRevision = ''
const openGoals = async () => {
  try {
    const [documentView, config] = await Promise.all([
      request('/api/memory/read', { method: 'POST', body: JSON.stringify({ scope: 'project', relativePath: 'DREAM.md' }) }),
      request('/api/memory/preferences'),
    ])
    goalsRevision = documentView.revision
    goalsForm.elements.content.value = documentView.document.exists ? documentView.content : config.goals
    openDrawer('goals')
    goalsForm.elements.content.focus()
  } catch (error) { setComposerStatus(error.message, true) }
}
document.querySelector('#open-memory-goals').addEventListener('click', openGoals)
goalsForm.addEventListener('submit', async event => {
  event.preventDefault()
  try {
    await request('/api/memory/save', { method: 'POST', body: JSON.stringify({ scope: 'project', relativePath: 'DREAM.md', content: goalsForm.elements.content.value, expectedRevision: goalsRevision }) })
    drawerSnapshot = drawerValues()
    closeDrawer()
    void settingsPreferences.refresh()
  } catch (error) { setDrawerStatus(error.message, true) }
})

async function openMemoryPreview(relativePath) {
  const result = await request('/api/memory/read', {
    method: 'POST', body: JSON.stringify({ scope: 'project', relativePath }),
  })
  const doc = result.document
  const actions = []
  if (doc.sourceMaterial) actions.push({ label: state.locale === 'zh' ? '查看资料出处' : 'View material citation',
    run: () => openCitation(doc.sourceMaterial) })
  else if (doc.sourceSession) actions.push({ label: t('memory.openSource'), run: async () => {
    closeBlockViewer(); setView('chat'); await loadSession(doc.sourceSession)
  } })
  actions.push({ label: state.locale === 'zh' ? '历史版本' : 'Version history', run: () => openMemoryVersions(doc) })
  openBlockViewer({ title: doc.title, content: result.content, markdown: true, actions })
}

async function openMemoryVersions(doc) {
  const payload = { scope: doc.scope, relativePath: doc.relativePath }
  const get = (revision = null) => request('/api/memory/versions', {
    method: 'POST', body: JSON.stringify({ ...payload, revision }),
  })
  const { versions } = await get()
  if (!versions.length) {
    openBlockViewer({ title: doc.title, content: state.locale === 'zh' ? '没有更早的版本。' : 'No earlier revisions.' })
    return
  }
  const show = async index => {
    const version = versions[index]
    const details = await get(version.revision)
    const actions = []
    if (index > 0) actions.push({ label: state.locale === 'zh' ? '较新' : 'Newer', run: () => show(index - 1) })
    if (index < versions.length - 1) actions.push({ label: state.locale === 'zh' ? '较旧' : 'Older', run: () => show(index + 1) })
    openBlockViewer({
      title: `${doc.title} · ${toLocaleTimestamp(version.updatedAtUnixMs)} · ${index + 1}/${versions.length}`,
      content: details.content,
      actions,
    })
  }
  await show(0)
}

async function openMaterialOriginal(id, name, page = null) {
  const sessionId = state.currentSessionId
  const sessionToken = state.sessionLoadToken
  const response = await fetch(`/api/materials/${id}/original`, { headers: workspaceHeaders })
  if (!response.ok) throw new Error(state.locale === 'zh' ? '原件已移除或无法打开。' : 'Original unavailable.')
  const pdf = /\.pdf$/i.test(name)
  // Use a same-origin viewer address for PDFs; the original bytes are already scoped by the request above.
  const address = URL.createObjectURL(await response.blob())
  if (state.currentSessionId === sessionId && state.sessionLoadToken === sessionToken) state.openedMaterialId = id
  const link = document.createElement('a')
  link.href = pdf && page ? `${address}#page=${page}` : address
  if (pdf) { link.target = '_blank'; link.rel = 'noopener' }
  else link.download = name
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(address), 60000)
}

function openMaterialExcerpt(hit) {
  state.openedMaterialId = hit.id
  const page = hit.location.match(/^第 (\d+) 页$/)?.[1]
  openBlockViewer({
    title: `${hit.name} · ${hit.location}`,
    content: hit.text,
    actions: [
      { label: state.locale === 'zh' ? '打开原件' : 'Open original', run: () => openMaterialOriginal(hit.id, hit.name, page) },
      { label: t('memory.remember'), run: () => {
        closeBlockViewer()
        openMemoryNote(hit.text, { sourceMaterial: hit.citation })
      } },
    ],
  })
}

async function openCitation(citation) {
  const parts = /^@material\/([a-f0-9]{32})#L(\d+)$/.exec(citation)
  if (!parts) throw new Error('Invalid material citation')
  openMaterialExcerpt(await request(`/api/materials/${parts[1]}/excerpt/${parts[2]}`))
}

async function openFileReference(path, line = 1) {
  let relative = String(path).replaceAll('\\', '/')
  if (relative.startsWith('@material/')) return openCitation(`${relative}#L${line}`)
  if (relative.startsWith('@memory/')) return openMemoryPreview(relative.slice('@memory/'.length))
  const root = String(state.bootstrap?.cwd || '').replaceAll('\\', '/').replace(/\/$/, '')
  if (relative.toLowerCase().startsWith(`${root.toLowerCase()}/`)) relative = relative.slice(root.length + 1)
  relative = relative.replace(/^\.\//, '')
  const result = await request(`/api/workspace/file?path=${encodeURIComponent(relative)}`)
  openBlockViewer({ title: `${relative}:${line}${result.truncated ? ' (truncated)' : ''}`, content: result.content, line })
}
function showSearchMatch(match) {
  const messages = match.archived ? state.currentSession?.context_collapse_archive : state.currentSession?.messages
  const message = messages?.[match.messageIndex]
  if (!message || (match.query && !(message.blocks || []).map(blockContent).join('\n').toLocaleLowerCase().includes(match.query.toLocaleLowerCase()))) throw new Error(state.locale === 'zh' ? '历史已变化，请重新搜索。' : 'History changed. Search again.')
  if (match.archived) { openBlockViewer({ title: state.locale === 'zh' ? '匹配的归档消息' : 'Matching archived message', content: (message.blocks || []).map(blockContent).join('\n\n') }); return }
  const visibleIndex = buildVisibleMessages().indexOf(message)
  if (visibleIndex < 0) { openBlockViewer({ title: t('message.inspectBlock'), content: messagePlainText(message) }); return }
  revealMessage(visibleIndex, message)
}
function revealMessage(visibleIndex, message) {
  for (let i = 0; i < (message.blocks || []).length; i++) state.expandedBlocks.add(`${visibleIndex}:${i}`)
  state.forceMessageScroll = false; renderMessages()
  requestAnimationFrame(() => {
    const row = els.messageList.querySelector(`[data-message-index="${visibleIndex}"]`)
    const process = row?.closest('.execution-process')
    if (process) process.open = true
    row?.classList.add('is-search-match')
    row?.scrollIntoView({ block: 'center' })
  })
}
async function openHistoryMatch(match) {
  const path = match.workspace
  if (path && workspaceKey(path) !== workspaceKey(state.bootstrap?.cwd)) return switchWorkspace(path, match.sessionId, match)
  try { setView('chat'); await loadSession(match.sessionId); if (state.currentSessionId === match.sessionId) showSearchMatch(match) }
  catch (error) { setComposerStatus(error.message, true); throw error }
}
