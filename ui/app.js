const byId = (id) => document.getElementById(id)
const relay = window.relay
const platforms = {
  zhihu: { name: '知乎', icon: 'zhihu.ico', open: () => relay.openZhihu() },
  weibo: { name: '微博', icon: 'weibo.ico', open: () => relay.openWeibo() },
  juejin: { name: '掘金', icon: 'juejin.ico', open: () => relay.openJuejin() },
  jianshu: { name: '简书', icon: 'jianshu.ico', open: () => relay.openJianshu() },
  douban: { name: '豆瓣', icon: 'douban.ico', open: () => relay.openDouban() },
  bilibili: { name: '哔哩哔哩', icon: 'bilibili.ico', open: () => relay.openBilibili() },
  segmentfault: { name: '思否', icon: 'segmentfault.ico', open: () => relay.openSegmentfault() },
  sspai: { name: '少数派', icon: 'sspai.ico', open: () => relay.openSspai() },
  '51cto': { name: '51CTO 博客', icon: '51cto.png', open: () => relay.openCto51() },
}
const platformEntries = Object.entries(platforms)
let enabledPlatforms = []
const enabledEntries = () => platformEntries.filter(([id]) => enabledPlatforms.includes(id))
const importLabels = {
  pending: '待导入', reading: '读取中', paused: '待继续', downloading: '下载图片中', ready: '已导入', failed: '导入失败',
}
const runLabels = {
  running: '准备发布中', saved: '平台草稿已保存', failed: '发布失败',
  publishing: '发布中', published: '已发布', 'publish-uncertain': '发布结果待核对',
}
const auditLabels = { reviewing: '已提交 · 审核中', rejected: '审核未通过' }
const accountLabels = { checking: '正在检查登录状态…', signedIn: '已登录', signedOut: '未登录', unknown: '登录状态待确认' }
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
const accounts = Object.fromEntries(platformEntries.map(([id]) => [id, { state: 'checking' }]))
let tasks = []
let selectedId
let busy = false
let screen = 'article'
let importReturnScreen = 'article'
let settingsReturnScreen = 'article'
let browserLabel = ''
let pendingMessage = ''
let messageIsError = false
let confirmedWeiboAccount
let juejinDefaults
let juejinSettings
let segmentfaultDefaults
let segmentfaultSettings
let cto51Defaults
let cto51Settings

function renderMessage() {
  const target = browserLabel ? 'browser-status' : {
    article: 'status', accounts: 'account-status', import: 'import-status', 'system-settings': 'system-settings-status',
  }[screen]
  for (const id of ['status', 'account-status', 'import-status', 'browser-status', 'system-settings-status']) {
    const node = byId(id)
    node.textContent = id === target ? pendingMessage : ''
    node.classList.toggle('error', id === target && messageIsError)
  }
}

function message(text, error = false) {
  pendingMessage = text
  messageIsError = error
  renderMessage()
}

function renderScreen() {
  const managing = screen === 'accounts'
  byId('workspace-heading').textContent = browserLabel || {
    article: '同步工作区', accounts: '发布账号', import: '导入文章', 'system-settings': '系统设置',
  }[screen]
  for (const page of ['article', 'accounts', 'import', 'system-settings']) {
    byId(`${page}-workspace`).hidden = screen !== page || Boolean(browserLabel)
  }
  byId('browser-status').hidden = !browserLabel
  byId('back').hidden = !browserLabel && screen === 'article'
  const backToAccounts = browserLabel && managing || screen === 'import' && importReturnScreen === 'accounts' ||
    screen === 'system-settings' && settingsReturnScreen === 'accounts'
  byId('back-label').textContent = backToAccounts ? '返回账号列表' :
    screen === 'system-settings' && settingsReturnScreen === 'import' ? '返回导入文章' : '返回工作区'
  if ((screen !== 'system-settings' || browserLabel) && juejinSettings) closeJuejinDefaults()
  if ((screen !== 'system-settings' || browserLabel) && segmentfaultSettings) closeSegmentfaultDefaults()
  if ((screen !== 'system-settings' || browserLabel) && cto51Settings) closeCto51Defaults()
  if (managing) byId('open-accounts').setAttribute('aria-current', 'page')
  else byId('open-accounts').removeAttribute('aria-current')
  if (screen === 'import') byId('open-import').setAttribute('aria-current', 'page')
  else byId('open-import').removeAttribute('aria-current')
  renderMessage()
}

function element(tag, text, className) {
  const node = document.createElement(tag)
  node.textContent = text
  if (className) node.className = className
  return node
}

function buttonIcon(name) {
  const namespace = 'http://www.w3.org/2000/svg'
  const icon = document.createElementNS(namespace, 'svg')
  icon.classList.add('button-icon')
  icon.setAttribute('aria-hidden', 'true')
  const use = document.createElementNS(namespace, 'use')
  use.setAttribute('href', `button-icons.svg#${name}`)
  icon.append(use)
  return icon
}

function button(icon, label, className, handler) {
  const control = element('button', label, className)
  if (icon) control.prepend(buttonIcon(icon))
  control.type = 'button'
  control.disabled = busy
  control.addEventListener('click', handler)
  return control
}

function deletePublicationButton(handler) {
  return button('trash', '删除本地发布记录', 'quiet danger delete-publication', handler)
}

function selectedTask() {
  return tasks.find((task) => task.id === selectedId)
}

function platformRun(runs) {
  return runs.find((run) => run.state === 'published') ??
    runs.find((run) => ['publishing', 'publish-uncertain'].includes(run.state)) ?? runs[0]
}

function runAudit(run) {
  return run?.juejinAudit ?? run?.doubanAudit ?? run?.bilibiliAudit ?? run?.segmentfaultAudit ?? run?.sspaiAudit ?? run?.cto51Audit
}

function runLabel(run) {
  return auditLabels[runAudit(run)] || runLabels[run.state]
}

function runClass(run) {
  return `run-state ${runAudit(run) || run.state}`
}

function taskStatus(task) {
  if (task.importState !== 'ready') {
    return element('span', importLabels[task.importState], `task-status ${task.importState}`)
  }
  const current = enabledPlatforms.map((id) => platformRun(task.runs.filter((run) => run.platform === id)))
  const published = current.filter((run) => run?.state === 'published').length
  const checking = current.filter((run) => run?.state === 'publish-uncertain' && !runAudit(run)).length
  const audited = current.filter(runAudit)
  const working = current.some((run) => ['running', 'publishing'].includes(run?.state))
  const failures = current.filter((run) => run?.state === 'failed').length
  const parts = [
    published && `已发布 ${published} 个平台`,
    checking && `${checking} 个平台待核对`,
    ...audited.map((run) => `${platforms[run.platform].name}${runAudit(run) === 'reviewing' ? '审核中' : '审核未通过'}`),
    working && '发布中',
    failures && `${failures} 个平台发布失败`,
  ].filter(Boolean)
  const status = failures || audited.some((run) => runAudit(run) === 'rejected') ? 'failed' :
    published > 0 && published === current.length ? 'published' : 'in-progress'
  return element('span', parts.join(' · ') || '待发布', `task-status ${status}`)
}

function renderControls(task) {
  document.querySelectorAll('.workspace button, .workspace input, #restart').forEach((control) => {
    if (!control.closest('#system-settings-workspace')) control.disabled = busy
  })
  byId('open-system-settings').disabled = busy || !enabledPlatforms.length
  byId('edit-platform-settings').disabled = busy || !enabledPlatforms.length
  byId('check-all-accounts').disabled = busy
  renderJuejinDefaultsCard()
  renderSegmentfaultDefaultsCard()
  renderCto51DefaultsCard()
  const ready = task?.importState === 'ready'
  const canPublish = ready && enabledPlatforms.some((id) => {
    const run = platformRun(task.runs.filter((item) => item.platform === id))
    return !['published', 'publish-uncertain', 'publishing'].includes(run?.state)
  })
  byId('publish-all').disabled = busy || !canPublish
  byId('retry-import').hidden = !task || !['pending', 'failed', 'paused'].includes(task.importState)
  byId('refresh-import').hidden = !task?.hasArticle || !ready
  byId('continue').hidden = task?.importState !== 'paused' || browserLabel !== '公众号原文'
  document.querySelectorAll('[data-requires-import]').forEach((control) => { control.disabled = busy || !ready })
}

function platformIcon(platform) {
  if (!platform.icon) {
    const fallback = element('span', platform.name[0], 'platform-icon platform-icon-text')
    fallback.setAttribute('aria-hidden', 'true')
    return fallback
  }
  const icon = document.createElement('img')
  icon.className = 'platform-icon'
  icon.src = platform.icon
  icon.alt = ''
  icon.width = 40
  icon.height = 40
  return icon
}

function renderPlatformSettingsSummary() {
  const items = platformEntries.map(([id, platform]) => {
    const item = document.createElement('li')
    const enabled = enabledPlatforms.includes(id)
    item.classList.toggle('enabled', enabled)
    const status = element('span', enabled ? '已启用' : '未启用', 'platform-setting-state')
    if (enabled) status.prepend(buttonIcon('check'))
    item.append(platformIcon(platform), element('span', platform.name, 'platform-setting-name'), status)
    return item
  })
  byId('platform-settings-summary').replaceChildren(...items)
}

function renderAccounts() {
  const entries = enabledEntries()
  const states = entries.map(([id]) => accounts[id])
  const signedIn = states.filter(({ state }) => state === 'signedIn').length
  const checking = states.some(({ state }) => state === 'checking')
  const unknown = states.filter(({ state }) => state === 'unknown').length
  byId('account-summary').textContent = `${states.length} 个平台可登录 · 已登录 ${signedIn} 个` +
    (checking ? ' · 检测中' : unknown ? ` · ${unknown} 个待确认` : '')
  const rows = entries.map(([id, platform]) => {
    const row = element('div', '', 'account-row')
    const identity = element('div', '', 'platform-identity')
    const account = accounts[id]
    const heading = element('div', '', 'account-row-heading')
    heading.append(
      element('strong', platform.name),
      element('span', accountLabels[account.state], `account-badge ${account.state}`),
    )
    identity.append(heading)
    if (account.name) identity.append(element('small', account.name, 'muted'))
    const actions = element('div', '', 'platform-actions')
    actions.append(
      button('login', account.state === 'signedOut' ? '登录' : `打开${platform.name}`, 'secondary', () => void runAction(() => openAccount(platform))),
      button('search', '检查登录', 'quiet', () => void runAction(async () => {
        message(`正在检查${platform.name}登录状态…`)
        const signedIn = await checkAccount(id)
        message(signedIn ? `${platform.name}已登录。` : `${platform.name}尚未登录。`)
      })),
    )
    row.append(platformIcon(platform), identity, actions)
    return row
  })
  byId('account-list').replaceChildren(...rows)
}

function setAccount(id, state, name) {
  accounts[id] = { state, name }
  renderAccounts()
  const task = selectedTask()
  if (task) renderPlatforms(task)
  renderControls(task)
}

function runTime(run) {
  const time = run.finishedAt || run.startedAt
  const node = element('time', dateFormat.format(new Date(time)), 'publication-time muted')
  node.dateTime = time
  return node
}

function publicationActions(task, id, run, canClearLocalHistory = false, current = true) {
  const actions = element('div', '', 'platform-actions publication-actions')
  if (run?.canOpenDraft) {
    actions.append(button('document', '打开草稿', 'secondary', () => void runAction(() => relay.showDraft(task.id, run.id))))
  }
  const primary = current ? platformAction(task, id, run) : run?.draftId && ['published', 'publish-uncertain'].includes(run.state) ?
    articleButton(task, run) : undefined
  if (primary) actions.append(primary)
  if (id === 'sspai' && run?.state === 'publish-uncertain') {
    actions.append(button('document', '打开少数派文章管理', 'secondary',
      () => void runAction(() => relay.openSspaiResult(task.id, run.id))))
  }
  if (id === '51cto' && run?.state === 'publish-uncertain') {
    actions.append(button('document', '打开 51CTO 文章管理', 'secondary',
      () => void runAction(() => relay.openCto51Result(task.id, run.id))))
    if (run.draftId && run.cto51Audit !== 'rejected') {
      actions.append(button('check', '标记审核未通过', 'quiet', () => void runAction(async () => {
        if (!window.confirm('确认这篇 51CTO 文章审核未通过，并将结果记录到本地？')) return
        message(await relay.markCto51Rejected(task.id, run.id))
      })))
    }
  }
  if (run?.state === 'publish-uncertain' && run.platform === 'zhihu' && run.draftId) {
    actions.append(button('check', '标记已发布', 'quiet', () => void runAction(async () => {
      if (window.confirm('确认已在知乎看到这篇文章公开发布？')) {
        await showPublishResult(await relay.markPublished(task.id, run.id), run.platform)
      }
    })))
  }
  if (run?.state === 'publish-uncertain' && run.draftId &&
      (id === 'douban' && !run.doubanCandidateUrl || id === 'bilibili' && !run.bilibiliPostId && !run.articleId ||
        id === 'segmentfault' && !run.articleId && run.segmentfaultFingerprint)) {
    const verify = element('form', '', 'platform-actions')
    const input = element('input')
    input.type = 'url'
    input.required = true
    input.placeholder = id === 'bilibili' ? '公开的哔哩哔哩专栏链接' : id === 'segmentfault' ? '公开的思否文章链接' : '公开的豆瓣日记链接'
    input.setAttribute('aria-label', input.placeholder)
    const submit = element('button', '核对链接', 'quiet')
    submit.prepend(buttonIcon('check'))
    submit.disabled = busy
    submit.type = 'submit'
    verify.append(input, submit)
    verify.addEventListener('submit', (event) => {
      event.preventDefault()
      void runAction(async () => showPublishResult(await relay.markPublished(task.id, run.id, input.value), id))
    })
    actions.append(verify)
  }
  if (canClearLocalHistory) {
    actions.append(deletePublicationButton(() => void runAction(async () => {
      if (!window.confirm('删除这篇文章的全部掘金本地发布记录和历史？掘金上的草稿和文章会保留。')) return
      await relay.deletePublication(task.id, run.id)
      message('掘金本地发布记录和历史已删除。')
    })))
  }
  if (run?.state === 'published' && run.draftId) {
    actions.append(deletePublicationButton(() => void runAction(async () => {
      const name = platforms[id].name
      if (!window.confirm(`核对${name}已删除这篇文章后，清理该平台的本地发布记录？清理后可以再次发布。`)) return
      await relay.deletePublication(task.id, run.id)
      message(`${name}的本地发布记录已删除，可以再次发布。`)
    })))
  }
  return actions
}

function articleButton(task, run) {
  const refresh = run.state === 'publish-uncertain' || (run.platform === 'weibo' && !run.publishedUrl)
  if (!refresh && publishedArticleUrl(run)) return
  const [icon, label] = refresh ? ['restart', '刷新状态'] : ['document', '查看文章']
  return button(icon, label, 'secondary', () => void runAction(async () =>
    showPublishResult(await relay.showArticle(task.id, run.id), run.platform)))
}

function zhihuPublicationUrl(run) {
  return run?.platform === 'zhihu' && /^[1-9]\d*$/.test(run.draftId ?? '') ?
    `https://zhuanlan.zhihu.com/p/${run.draftId}` : ''
}

function publishedArticleUrl(run) {
  return run?.state === 'published' ? run.publishedUrl || zhihuPublicationUrl(run) : ''
}

function platformLink(href, label, open) {
  const link = element('a', label, 'platform-link')
  link.href = href
  link.addEventListener('click', (event) => {
    event.preventDefault()
    void runAction(open)
  })
  return link
}

function publicationLinks(task, id, run) {
  const links = element('div', '', 'publication-links')
  const line = (label, value) => {
    const row = element('div', '', 'publication-link-row')
    row.append(element('span', `${label}：`, 'muted'), typeof value === 'string' ? element('span', value, 'muted') : value)
    links.append(row)
  }
  const pending = run?.state === 'publish-uncertain'
  const published = run?.state === 'published'
  const zhihuUrl = zhihuPublicationUrl(run)
  const segmentfaultUrl = id === 'segmentfault' && pending && /^[1-9]\d*$/.test(run.articleId ?? '') ?
    `https://segmentfault.com/a/${run.articleId}` : ''
  const sspaiUrl = id === 'sspai' && pending && /^[1-9]\d*$/.test(run.draftId ?? '') ?
    `https://sspai.com/post/${run.draftId}` : ''
  const url = publishedArticleUrl(run) || segmentfaultUrl || sspaiUrl
  const open = async () => {
    if (segmentfaultUrl) {
      await showPublishResult(await relay.openSegmentfaultResult(task.id, run.id), id)
    } else if (sspaiUrl) {
      await showPublishResult(await relay.openSspaiArticle(task.id, run.id), id)
    } else if (id === 'zhihu') {
      await showPublishResult(await relay.openZhihuArticle(task.id, run.id), id)
    } else if (id === 'jianshu' || id === 'douban' || id === 'bilibili' || id === 'segmentfault' || id === 'sspai' || id === '51cto') {
      await showPublishResult(await relay.showArticle(task.id, run.id), id)
    } else {
      await (id === 'weibo' ? relay.openWeiboResult(task.id, run.id) : relay.openJuejinResult(task.id, run.id))
      message('')
    }
  }
  if (id === 'juejin' && pending && run.juejinAudit !== 'rejected' && /^[1-9]\d*$/.test(run.articleId ?? '')) {
    const preview = `https://juejin.cn/spost/${run.articleId}`
    line('审核链接', platformLink(preview, preview, open))
  }
  line('文章链接', url ? platformLink(url, url, open) : published ? '待匹配' : pending ? '待核对' : '未发布')
  if (id === 'douban' && pending && run.doubanCandidateUrl) {
    line('核对链接', platformLink(run.doubanCandidateUrl, run.doubanCandidateUrl,
      () => relay.openDoubanResult(task.id, run.id)))
  }
  if (id === 'douban' && pending && !run.doubanCandidateUrl) {
    links.append(button('document', '打开我的豆瓣', 'quiet', () => void runAction(() => relay.openDoubanResult(task.id, run.id))))
  }
  if (id === 'bilibili' && pending) {
    links.append(button('document', '打开哔哩哔哩图文管理', 'quiet', () => void runAction(() => relay.openBilibiliResult(task.id, run.id))))
  }
  if (id === 'segmentfault' && pending && !segmentfaultUrl) {
    links.append(button('document', '打开思否文章记录', 'quiet',
      () => void runAction(() => relay.openSegmentfaultResult(task.id, run.id))))
  }
  if (pending && zhihuUrl) line('核对链接', platformLink(zhihuUrl, zhihuUrl, open))
  if (id === 'weibo' && !url && run?.draftId && (pending || published)) {
    const editor = 'https://card.weibo.com/article/v5/editor'
    links.append(platformLink(published ? `${editor}#/history/${run.draftId}` : editor,
      published ? '打开微博发布记录' : '打开微博文章管理', open))
  }
  if (id === 'juejin' && pending && run.draftId && !run.draftMissing &&
      (run.juejinAudit === 'rejected' || !/^[1-9]\d*$/.test(run.articleId ?? ''))) {
    links.append(platformLink('https://juejin.cn/creator/content/article/essays?status=all', '打开掘金创作者中心', open))
  }
  return links
}

function platformAction(task, id, run) {
  if (run && ['published', 'publish-uncertain'].includes(run.state) && run.draftId) return articleButton(task, run)
  if (run && ['running', 'publishing', 'publish-uncertain', 'published'].includes(run.state)) return
  if (accounts[id].state === 'signedOut') {
    return button('login', '登录', 'secondary', () => void runAction(() => openAccount(platforms[id])))
  }
  const retry = run?.state === 'failed' || run?.state === 'saved'
  const publish = button(retry ? 'restart' : 'publish', retry ? '重试发布' : '发布', 'secondary', () => void runAction(async () =>
    showPublishResult(await relay.publishArticle(task.id, id), id)))
  publish.dataset.requiresImport = ''
  return publish
}

function renderPlatforms(task) {
  const list = byId('platform-list')
  const detailsState = new Map([...list.querySelectorAll('details')].map((node) => [node.dataset.detailsKey, node.open]))
  list.replaceChildren(...enabledEntries().map(([id, platform]) => {
    const runs = task.runs.filter((run) => run.platform === id)
    const current = platformRun(runs)
    const row = element('article', '', 'platform-row')
    const content = element('div', '', 'platform-row-content')
    const header = element('div', '', 'platform-row-heading')
    const identity = element('div', '', 'platform-identity')
    const account = current?.account && current.account !== '账号未确认' ? current.account :
      accounts[id].name || accountLabels[accounts[id].state]
    const metadata = element('small', '', 'publication-account muted')
    metadata.append(element('span', account))
    if (current) metadata.append(runTime(current))
    const state = current?.state
    const ready = task.importState === 'ready'
    const label = current ? runLabel(current) : ready ? '待发布' : '待导入'
    const labelClass = current ? runClass(current) : ready ? 'run-state pending' : 'run-state'
    identity.append(element('strong', platform.name), metadata, element('span', label, labelClass))
    header.append(platformIcon(platform), identity)
    const canClearLocalHistory = id === 'juejin' && runs.length > 0 &&
      runs.every((run) => ['saved', 'failed', 'publish-uncertain'].includes(run.state))
    const details = element('div', '', 'publication-details')
    details.append(header, publicationLinks(task, id, current))

    const audit = runAudit(current)
    const needsAttention = audit === 'reviewing' || (audit !== 'rejected' && (
      (id === 'bilibili' && (state === 'saved' || state === 'publish-uncertain')) ||
      (id === '51cto' && state === 'publish-uncertain')
    ))
    if (current?.error && state !== 'published') details.append(element('p', current.error,
      `platform-note ${needsAttention ? 'muted' : 'run-error'}`))
    if (id === 'juejin' && state === 'publish-uncertain' && current.draftId && !current.draftMissing) {
      if (current.juejinAudit !== 'rejected') {
        details.append(element('p', current.juejinAutoCheckStopped ? '手动核对后已停止自动核对，可继续刷新状态。' :
          '自动核对：首次 30 秒，之后每分钟一次。关闭应用后暂停，手动刷新后停止。', 'platform-note muted'))
      }
    }
    if (current?.draftMissing) details.append(element('p', '平台草稿已失效。', 'platform-note muted'))
    const actions = publicationActions(task, id, current, canClearLocalHistory)
    content.append(details)
    if (actions.childElementCount) content.append(actions)
    row.append(content)
    const older = runs.filter((run) => run !== current)
    if (older.length) {
      const history = element('details', '', 'platform-history')
      history.dataset.detailsKey = `history-${current.id}`
      history.open = detailsState.get(history.dataset.detailsKey) ?? false
      history.append(element('summary', `历史记录（${older.length}）`, 'muted'))
      for (const run of older) {
        const entry = element('div', '', 'history-entry')
        const heading = element('div', '', 'history-heading')
        heading.append(element('strong', runLabel(run), runClass(run)), element('small', run.account, 'muted'), runTime(run))
        entry.append(heading)
        const historyActions = publicationActions(task, id, run, false, false)
        if (historyActions.childElementCount) entry.append(historyActions)
        entry.append(publicationLinks(task, id, run))
        if (run.draftMissing) entry.append(element('p', '平台草稿已失效。', 'platform-note muted'))
        if (run.error) entry.append(element('p', run.error, 'platform-note muted'))
        history.append(entry)
      }
      row.append(history)
    }
    return row
  }))
}

function render() {
  const task = selectedTask()
  byId('no-tasks').hidden = tasks.length > 0
  const list = byId('task-list')
  list.replaceChildren()
  for (const item of tasks) {
    const row = document.createElement('li')
    const control = button(null, '', 'task-button', () => void runAction(async () => {
      selectedId = item.id
      screen = 'article'
      message('')
      await relay.hideBrowser()
    }))
    if (item === task && screen !== 'import') control.setAttribute('aria-current', 'true')
    control.append(element('strong', item.title || '公众号文章'), taskStatus(item))
    row.append(control)
    list.append(row)
  }
  byId('no-article').hidden = Boolean(task)
  byId('summary').hidden = !task
  byId('platform-results').hidden = !task
  if (task) {
    const importStatus = byId('task-status')
    importStatus.textContent = importLabels[task.importState]
    importStatus.className = `result-status ${task.importState}`
    byId('task-title').textContent = task.title || '公众号文章'
    byId('task-source').textContent = task.sourceUrl
    byId('import-extraction').textContent = task.importState === 'ready' ? '' : task.extraction || ''
    byId('import-progress').textContent = task.importDetail
    const progress = byId('download-progress')
    progress.hidden = !task.total || !['downloading', 'failed'].includes(task.importState)
    progress.max = task.total || 1
    progress.value = task.downloaded
    progress.setAttribute('aria-valuetext', `已下载 ${task.downloaded}/${task.total} 张原图`)
    renderPlatforms(task)
  } else {
    byId('platform-list').replaceChildren()
  }
  renderAccounts()
  renderScreen()
  renderControls(task)
}

function updateTasks(items, selection) {
  tasks = items
  selectedId = selection || selectedTask()?.id || tasks[0]?.id
  if (selection && screen === 'import') {
    screen = 'article'
    byId('source-form').reset()
  }
  render()
}

function errorText(error) {
  return String(error.message).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
}

async function runAction(work) {
  if (busy) return
  busy = true
  renderControls(selectedTask())
  try {
    await work()
  } catch (error) {
    message(errorText(error), true)
  } finally {
    busy = false
    render()
  }
}

async function checkAccount(id) {
  const previous = accounts[id]
  const confirmation = confirmedWeiboAccount
  try {
    const status = await relay.checkAccount(id)
    if (id === 'weibo' && confirmation !== confirmedWeiboAccount) return Boolean(confirmedWeiboAccount.name)
    const signedIn = status.signedIn ?? Boolean(status.name)
    if (enabledPlatforms.includes(id) && accounts[id] === previous) setAccount(id, signedIn ? 'signedIn' : 'signedOut', status.name)
    return signedIn
  } catch (error) {
    if (id === 'weibo' && confirmation !== confirmedWeiboAccount) return Boolean(confirmedWeiboAccount.name)
    if (enabledPlatforms.includes(id) && accounts[id] === previous) setAccount(id, 'unknown')
    throw error
  }
}

async function openAccount(platform) {
  screen = 'accounts'
  message('登录后点击「返回账号列表」检查登录状态。')
  await platform.open()
}

function juejinSettingsMessage(text, error = false) {
  const node = byId('juejin-defaults-status')
  node.textContent = text
  node.classList.toggle('error', error)
}

function renderJuejinDefaultsCard() {
  const enabled = enabledPlatforms.includes('juejin')
  const loaded = enabled && juejinDefaults
  const edit = byId('open-juejin-defaults')
  edit.hidden = !enabled
  edit.disabled = busy
  byId('juejin-defaults-summary').hidden = !loaded
  byId('juejin-defaults-account').textContent = loaded ? juejinDefaults.account.name : ''
  if (!loaded) return
  const defaults = juejinDefaults.defaults
  byId('juejin-default-category').textContent = defaults?.category.name ?? '未设置'
  const tags = byId('juejin-default-tags')
  if (defaults?.tags.length) {
    tags.replaceChildren(...defaults.tags.map(({ name }) => element('span', name, 'juejin-summary-tag')))
  } else {
    tags.textContent = '未设置'
  }
}

async function loadJuejinDefaults() {
  const status = byId('juejin-defaults-card-status')
  status.classList.remove('error')
  status.textContent = ''
  if (!enabledPlatforms.includes('juejin')) {
    juejinDefaults = undefined
    status.textContent = '请先在上方启用掘金并保存。'
    renderJuejinDefaultsCard()
    return
  }
  status.textContent = '正在读取掘金发布默认值…'
  try {
    juejinDefaults = await relay.getJuejinDefaults()
    status.textContent = ''
  } catch (error) {
    juejinDefaults = undefined
    status.textContent = errorText(error)
    status.classList.add('error')
  }
  renderJuejinDefaultsCard()
}

function closeJuejinDefaults() {
  juejinSettings = undefined
  byId('juejin-defaults-dialog').close()
}

function renderCto51DefaultsCard() {
  const enabled = enabledPlatforms.includes('51cto')
  const loaded = enabled && cto51Defaults
  const edit = byId('open-cto51-defaults')
  edit.hidden = !enabled
  edit.disabled = busy
  byId('cto51-defaults-summary').hidden = !loaded
  byId('cto51-defaults-account').textContent = loaded ? loaded.account.name : ''
  if (!loaded) return
  const { categories, defaults } = loaded
  const category = categories.find(({ id }) => id === defaults?.categoryId)
  const subcategory = category?.children.find(({ id }) => id === defaults?.subcategoryId)
  const categoryLabel = category && (!category.children.length || subcategory) ?
    [category.name, subcategory?.name].filter(Boolean).join(' → ') : ''
  byId('cto51-default-category').textContent = defaults ? categoryLabel || '请重新选择' : '未设置'
  const tags = byId('cto51-default-tags')
  if (defaults) tags.replaceChildren(...defaults.tags.map((tag) => element('span', tag, 'juejin-summary-tag')))
  else tags.textContent = '未设置'
}

async function loadCto51Defaults() {
  const status = byId('cto51-defaults-card-status')
  status.classList.remove('error')
  if (!enabledPlatforms.includes('51cto')) {
    cto51Defaults = undefined
    status.textContent = '请先在上方启用 51CTO 博客并保存。'
  } else {
    status.textContent = '正在读取 51CTO 发布默认值…'
    try {
      cto51Defaults = await relay.getCto51Defaults()
      status.textContent = ''
    } catch (error) {
      cto51Defaults = undefined
      status.textContent = errorText(error)
      status.classList.add('error')
    }
  }
  renderCto51DefaultsCard()
}

function closeCto51Defaults() {
  cto51Settings = undefined
  byId('cto51-defaults-dialog').close()
}

function cto51DefaultValues() {
  const categoryId = byId('cto51-category').value
  const subcategoryId = byId('cto51-subcategory').value || undefined
  const tags = [...new Set(byId('cto51-tags').value.split(/[,，;；]/).map((tag) => tag.trim()).filter(Boolean))]
  return { categoryId, subcategoryId, tags }
}

function renderCto51DefaultsForm() {
  const { categoryId, subcategoryId, tags } = cto51DefaultValues()
  const saving = cto51Settings.saving
  const subcategory = byId('cto51-subcategory')
  byId('cto51-category').disabled = saving
  subcategory.disabled = saving || !subcategory.required
  byId('cto51-tags').disabled = saving
  byId('cto51-close-defaults').disabled = saving
  byId('cto51-save-defaults').disabled = saving || !categoryId || (subcategory.required && !subcategoryId) ||
    !tags.length || tags.length > 5
  byId('cto51-tag-hint').textContent = `已输入 ${tags.length} 个标签，最多 5 个，以逗号或分号分隔。`
  byId('cto51-tag-hint').classList.toggle('error', tags.length > 5)
}

function selectCto51Subcategory(selected = '') {
  const options = cto51Settings.categories.find(({ id }) => id === byId('cto51-category').value)?.children ?? []
  const select = byId('cto51-subcategory')
  select.replaceChildren(new Option('请选择二级分类', ''), ...options.map(({ id, name }) => new Option(name, id)))
  select.value = options.some(({ id }) => id === selected) ? selected : ''
  select.required = options.length > 0
  byId('cto51-subcategory-field').hidden = !select.required
  renderCto51DefaultsForm()
}

function renderTagChoices(platform, settings, refresh, full) {
  const { tags, found, saving } = settings
  const selected = new Set(tags.map(({ id }) => id))
  byId(`${platform}-selected-tags`).replaceChildren(...tags.map((tag) => {
    const control = button('close', tag.name, 'quiet juejin-selected-tag', () => {
      settings.tags = tags.filter(({ id }) => id !== tag.id)
      refresh()
      byId(`${platform}-tag-query`).focus()
    })
    control.setAttribute('aria-label', `移除标签 ${tag.name}`)
    control.disabled = saving
    return control
  }))
  byId(`${platform}-tag-results`).replaceChildren(...found.filter(({ id }) => !selected.has(id)).map((tag) => {
    const control = button('check', tag.name, 'secondary', () => {
      settings.tags.push(tag)
      refresh()
    })
    control.disabled = full || saving
    return control
  }))
}

function renderJuejinTags() {
  const { tags, account, saving, searching } = juejinSettings
  renderTagChoices('juejin', juejinSettings, renderJuejinTags, account.tagLimit !== undefined && tags.length >= account.tagLimit)
  byId('juejin-category').disabled = saving
  byId('juejin-tag-query').disabled = saving
  byId('juejin-search-tags').disabled = saving || searching
  byId('juejin-close-defaults').disabled = saving
  byId('juejin-save-defaults').disabled = saving || !byId('juejin-category').value || !tags.length ||
    (account.tagLimit !== undefined && tags.length > account.tagLimit)
}

function openJuejinDefaults() {
  const { account, categories, defaults } = juejinDefaults
  juejinSettings = { account, categories, tags: [...(defaults?.tags ?? [])], found: [], saving: false, searching: false }
  const select = byId('juejin-category')
  select.replaceChildren(new Option('请选择分类', ''), ...categories.map(({ id, name }) => new Option(name, id)))
  select.value = categories.some(({ id }) => id === defaults?.category.id) ? defaults.category.id : ''
  byId('juejin-defaults-dialog-account').textContent = account.tagLimit === undefined ? account.name :
    `${account.name} · 最多 ${account.tagLimit} 个标签`
  byId('juejin-tag-query').value = ''
  juejinSettingsMessage(account.tagLimit === 0 ? '当前掘金账号暂时无法添加标签。' : '')
  renderJuejinTags()
  byId('juejin-defaults-dialog').showModal()
  select.focus()
}

async function searchJuejinTags() {
  const settings = juejinSettings
  if (!settings || settings.saving || settings.searching) return
  const query = byId('juejin-tag-query').value.trim()
  if (!query) {
    juejinSettingsMessage('请输入要搜索的标签。', true)
    return
  }
  settings.searching = true
  settings.found = []
  juejinSettingsMessage('正在搜索掘金标签…')
  renderJuejinTags()
  try {
    const tags = await relay.searchJuejinTags(settings.account.id, query)
    if (settings !== juejinSettings || settings.saving) return
    settings.found = tags
    juejinSettingsMessage(tags.length ? '' : '没有找到匹配的标签。')
  } catch (error) {
    if (settings === juejinSettings && !settings.saving) juejinSettingsMessage(errorText(error), true)
  } finally {
    settings.searching = false
    if (settings === juejinSettings) renderJuejinTags()
  }
}

function segmentfaultSettingsMessage(text, error = false) {
  const node = byId('segmentfault-defaults-status')
  node.textContent = text
  node.classList.toggle('error', error)
}

function renderSegmentfaultDefaultsCard() {
  const enabled = enabledPlatforms.includes('segmentfault')
  const loaded = enabled && segmentfaultDefaults
  const edit = byId('open-segmentfault-defaults')
  edit.hidden = !enabled
  edit.disabled = busy
  byId('segmentfault-defaults-account').textContent = loaded ? loaded.account.name : ''
  const tags = byId('segmentfault-default-tags')
  tags.hidden = !loaded
  if (!loaded) return
  if (loaded.tags.length) tags.replaceChildren(...loaded.tags.map(({ name }) => element('span', name, 'juejin-summary-tag')))
  else tags.textContent = '未设置'
}

async function loadSegmentfaultDefaults() {
  const status = byId('segmentfault-defaults-card-status')
  status.classList.remove('error')
  if (!enabledPlatforms.includes('segmentfault')) {
    segmentfaultDefaults = undefined
    status.textContent = '请先在上方启用思否并保存。'
  } else {
    status.textContent = '正在读取思否默认标签…'
    try {
      segmentfaultDefaults = await relay.getSegmentfaultDefaults()
      status.textContent = ''
    } catch (error) {
      segmentfaultDefaults = undefined
      status.textContent = errorText(error)
      status.classList.add('error')
    }
  }
  renderSegmentfaultDefaultsCard()
}

function closeSegmentfaultDefaults() {
  segmentfaultSettings = undefined
  byId('segmentfault-defaults-dialog').close()
}

function renderSegmentfaultTags() {
  const { tags, saving, searching } = segmentfaultSettings
  renderTagChoices('segmentfault', segmentfaultSettings, renderSegmentfaultTags, false)
  byId('segmentfault-tag-query').disabled = saving
  byId('segmentfault-search-tags').disabled = saving || searching
  byId('segmentfault-close-defaults').disabled = saving
  byId('segmentfault-save-defaults').disabled = saving || searching || !tags.length
}

async function searchSegmentfaultTags() {
  const settings = segmentfaultSettings
  if (!settings || settings.saving || settings.searching) return
  const query = byId('segmentfault-tag-query').value.trim()
  if (!query) return segmentfaultSettingsMessage('请输入要搜索的标签。', true)
  settings.searching = true
  settings.found = []
  segmentfaultSettingsMessage('正在搜索思否标签…')
  renderSegmentfaultTags()
  try {
    const tags = await relay.searchSegmentfaultTags(settings.account.id, query)
    if (settings !== segmentfaultSettings) return
    settings.found = tags
    segmentfaultSettingsMessage(tags.length ? '' : '没有找到匹配的标签。')
  } catch (error) {
    if (settings === segmentfaultSettings) segmentfaultSettingsMessage(errorText(error), true)
  } finally {
    settings.searching = false
    if (settings === segmentfaultSettings) renderSegmentfaultTags()
  }
}

async function importTask(request) {
  message('正在准备公众号文章…')
  await request()
  const task = selectedTask()
  message(task?.importState === 'paused' ? task.importDetail : '')
}

async function showPublishResult(result, id) {
  const { name } = platforms[id]
  if (result.loginRequired) {
    setAccount(id, 'signedOut')
    message(`请先登录${name}，再重试发布。`, true)
  } else if (result.published || result.publishedUrl) {
    message(`${name}文章已发布。`)
  } else if (result.articleOpened) {
    message(result.needsConfirmation
      ? '已在系统浏览器打开链接。看到文章后，可在发布详情中标记为已发布。'
      : `已在系统浏览器打开${name}文章。`)
  } else if (result.checkNotice) {
    message(result.checkNotice)
  } else if (result.publishNotice) {
    message(result.publishNotice, !result.saved && !result.reviewing)
  }
}

async function publishAll() {
  message('正在逐个平台发布…')
  const outcomes = await relay.publishAll(selectedId)
  const labels = {
    published: '已发布', 'already-published': '已发布，跳过', 'login-required': '未登录，登录后可补发',
    'needs-check': '结果待核对', reviewing: '已提交，审核中', saved: '草稿已保存', failed: '发布失败',
  }
  for (const { platform, state } of outcomes) {
    if (state === 'login-required') setAccount(platform, 'signedOut')
  }
  message(outcomes.map(({ platform, state, detail }) =>
    `${platforms[platform].name}：${['failed', 'saved'].includes(state) && detail ? detail : labels[state]}`).join('\n'),
    outcomes.some(({ state }) => state === 'failed'))
}

byId('open-accounts').addEventListener('click', () => void runAction(async () => {
  screen = 'accounts'
  message('')
  await relay.hideBrowser()
}))
byId('check-all-accounts').addEventListener('click', () => void runAction(async () => {
  message('正在检查列表中的平台登录状态…')
  const ids = enabledEntries().map(([id]) => id)
  for (const id of ids) accounts[id] = { ...accounts[id], state: 'checking' }
  renderAccounts()
  renderControls(selectedTask())
  const results = await Promise.allSettled(ids.map(checkAccount))
  const signedIn = results.filter((result) => result.status === 'fulfilled' && result.value).length
  const signedOut = results.filter((result) => result.status === 'fulfilled' && !result.value).length
  const unknown = results.length - signedIn - signedOut
  message(`检查完成，已登录 ${signedIn} 个，未登录 ${signedOut} 个` +
    (unknown ? `，${unknown} 个平台的登录状态待确认。` : '。'), unknown > 0)
}))
byId('open-import').addEventListener('click', async () => {
  if (busy) return
  if (screen !== 'import') {
    await runAction(async () => {
      if (browserLabel) await relay.hideBrowser(true)
      if (screen !== 'system-settings' || settingsReturnScreen !== 'import') {
        importReturnScreen = screen === 'system-settings' ? settingsReturnScreen : screen
      }
      screen = 'import'
      message('')
    })
  }
  if (screen === 'import') byId('source-url').focus()
})
byId('source-form').addEventListener('submit', (event) => {
  event.preventDefault()
  const url = byId('source-url').value.trim()
  void runAction(() => importTask(() => relay.importArticle(url)))
})
byId('continue').addEventListener('click', () => void runAction(() => importTask(() => relay.readArticle(selectedId))))
byId('retry-import').addEventListener('click', () => void runAction(() => importTask(() =>
  selectedTask().importState === 'paused' ? relay.readArticle(selectedId) : relay.importTask(selectedId))))
byId('refresh-import').addEventListener('click', () => void runAction(() => importTask(() => relay.importTask(selectedId, true))))
byId('publish-all').addEventListener('click', () => void runAction(publishAll))
byId('delete-task').addEventListener('click', () => void runAction(async () => {
  const task = selectedTask()
  if (!task || !window.confirm(`删除「${task.title || '公众号文章'}」的本地任务、发布记录和已下载的图片？平台上的文章和草稿将继续保留。`)) return
  const { mediaRemoved } = await relay.deleteTask(task.id)
  message(mediaRemoved ? '已删除任务。' : '任务已删除，部分本地图片未能清理。', !mediaRemoved)
}))
byId('back').addEventListener('click', () => void runAction(async () => {
  message('')
  if (!browserLabel) {
    if (screen === 'import') screen = importReturnScreen
    else if (screen === 'system-settings') screen = settingsReturnScreen
    else screen = 'article'
    return
  }
  const loginPlatform = enabledEntries().find(([, platform]) => browserLabel === `${platform.name}账号`)?.[0]
  await relay.hideBrowser(true)
  if (loginPlatform) void checkAccount(loginPlatform).catch(() => {})
}))
if (relay) {
  const cto51Dialog = byId('cto51-defaults-dialog')
  const openCto51Defaults = byId('open-cto51-defaults')
  const cto51Status = byId('cto51-defaults-status')
  openCto51Defaults.addEventListener('click', async () => {
    if (busy) return
    await runAction(loadCto51Defaults)
    if (!cto51Defaults || screen !== 'system-settings' || browserLabel) return
    const { account, categories, defaults } = cto51Defaults
    cto51Settings = { account, categories, saving: false }
    const select = byId('cto51-category')
    select.replaceChildren(new Option('请选择一级分类', ''), ...categories.map(({ id, name }) => new Option(name, id)))
    select.value = defaults?.categoryId ?? ''
    byId('cto51-tags').value = defaults?.tags.join('，') ?? ''
    byId('cto51-defaults-dialog-account').textContent = account.name
    cto51Status.textContent = ''
    cto51Status.classList.remove('error')
    selectCto51Subcategory(defaults?.subcategoryId)
    cto51Dialog.showModal()
    select.focus()
  })
  byId('cto51-close-defaults').addEventListener('click', closeCto51Defaults)
  cto51Dialog.addEventListener('cancel', (event) => {
    event.preventDefault()
    if (!cto51Settings?.saving) closeCto51Defaults()
  })
  cto51Dialog.addEventListener('close', () => openCto51Defaults.focus())
  byId('cto51-category').addEventListener('change', () => selectCto51Subcategory())
  byId('cto51-subcategory').addEventListener('change', renderCto51DefaultsForm)
  byId('cto51-tags').addEventListener('input', renderCto51DefaultsForm)
  byId('cto51-defaults-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    const settings = cto51Settings
    if (!settings || byId('cto51-save-defaults').disabled) return
    const values = cto51DefaultValues()
    settings.saving = true
    renderCto51DefaultsForm()
    cto51Status.textContent = '正在保存 51CTO 发布默认值…'
    cto51Status.classList.remove('error')
    try {
      const defaults = await relay.saveCto51Defaults(settings.account.id, values)
      if (settings !== cto51Settings) return
      cto51Defaults = { ...cto51Defaults, defaults }
      renderCto51DefaultsCard()
      byId('cto51-defaults-card-status').textContent = '51CTO 发布默认值已保存。'
      closeCto51Defaults()
    } catch (error) {
      if (settings !== cto51Settings) return
      settings.saving = false
      cto51Status.textContent = errorText(error)
      cto51Status.classList.add('error')
      renderCto51DefaultsForm()
    }
  })

  byId('open-juejin-defaults').addEventListener('click', async () => {
    if (busy) return
    await runAction(loadJuejinDefaults)
    if (juejinDefaults && screen === 'system-settings' && !browserLabel) {
      byId('open-juejin-defaults').focus()
      openJuejinDefaults()
    }
  })
  byId('juejin-close-defaults').addEventListener('click', closeJuejinDefaults)
  byId('juejin-defaults-dialog').addEventListener('cancel', (event) => {
    event.preventDefault()
    if (!juejinSettings?.saving) closeJuejinDefaults()
  })
  byId('juejin-category').addEventListener('change', renderJuejinTags)
  byId('juejin-search-tags').addEventListener('click', () => void searchJuejinTags())
  byId('juejin-tag-query').addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return
    event.preventDefault()
    void searchJuejinTags()
  })
  byId('juejin-defaults-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    const settings = juejinSettings
    const category = settings?.categories.find(({ id }) => id === byId('juejin-category').value)
    if (!category || byId('juejin-save-defaults').disabled) return
    settings.saving = true
    juejinSettingsMessage('正在保存发布默认值…')
    renderJuejinTags()
    try {
      const defaults = await relay.saveJuejinDefaults(settings.account.id, { category, tags: settings.tags })
      if (settings !== juejinSettings) return
      juejinDefaults = { ...juejinDefaults, defaults }
      renderJuejinDefaultsCard()
      byId('juejin-defaults-card-status').textContent = '掘金发布默认值已保存。'
      closeJuejinDefaults()
    } catch (error) {
      if (settings === juejinSettings) {
        settings.saving = false
        juejinSettingsMessage(errorText(error), true)
        renderJuejinTags()
      }
    }
  })

  const segmentfaultDialog = byId('segmentfault-defaults-dialog')
  const openSegmentfaultDefaults = byId('open-segmentfault-defaults')
  openSegmentfaultDefaults.addEventListener('click', async () => {
    if (busy) return
    await runAction(loadSegmentfaultDefaults)
    if (!segmentfaultDefaults || screen !== 'system-settings' || browserLabel) return
    segmentfaultSettings = { account: segmentfaultDefaults.account, tags: [...segmentfaultDefaults.tags],
      found: [], saving: false, searching: false }
    byId('segmentfault-defaults-dialog-account').textContent = segmentfaultSettings.account.name
    const input = byId('segmentfault-tag-query')
    input.value = ''
    segmentfaultSettingsMessage('')
    renderSegmentfaultTags()
    segmentfaultDialog.showModal()
    input.focus()
  })
  byId('segmentfault-close-defaults').addEventListener('click', closeSegmentfaultDefaults)
  segmentfaultDialog.addEventListener('cancel', (event) => {
    event.preventDefault()
    if (!segmentfaultSettings?.saving) closeSegmentfaultDefaults()
  })
  segmentfaultDialog.addEventListener('close', () => openSegmentfaultDefaults.focus())
  byId('segmentfault-search-tags').addEventListener('click', () => void searchSegmentfaultTags())
  byId('segmentfault-tag-query').addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return
    event.preventDefault()
    void searchSegmentfaultTags()
  })
  byId('segmentfault-defaults-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    const settings = segmentfaultSettings
    if (!settings || byId('segmentfault-save-defaults').disabled) return
    settings.saving = true
    segmentfaultSettingsMessage('正在保存思否默认标签…')
    renderSegmentfaultTags()
    try {
      const tags = await relay.saveSegmentfaultDefaults(settings.account.id, settings.tags)
      if (settings !== segmentfaultSettings) return
      segmentfaultDefaults = { account: settings.account, tags }
      renderSegmentfaultDefaultsCard()
      byId('segmentfault-defaults-card-status').textContent = '思否默认标签已保存。'
      closeSegmentfaultDefaults()
    } catch (error) {
      if (settings === segmentfaultSettings) {
        settings.saving = false
        segmentfaultSettingsMessage(errorText(error), true)
        renderSegmentfaultTags()
      }
    }
  })

  const releaseLink = byId('open-releases')
  releaseLink.addEventListener('click', () => {
    void relay.openReleases().catch((error) => message(errorText(error), true))
  })
  const repository = byId('open-repository')
  repository.disabled = false
  repository.addEventListener('click', () => {
    void relay.openRepository().catch((error) => message(errorText(error), true))
  })

  const settings = byId('settings-popover')
  const settingsStatus = byId('settings-status')
  const platformDialog = byId('platform-settings-dialog')
  const editPlatforms = byId('edit-platform-settings')
  const platformForm = byId('platform-settings-form')
  const platformStatus = byId('platform-settings-status')
  let savingPlatforms = false

  function updateSettingsVisibility() {
    return relay.setSettingsOpen(settings.matches(':popover-open')).catch((error) => {
      message(errorText(error), true)
    })
  }

  function platformOptions() {
    return [...byId('platform-options').querySelectorAll('input')]
  }

  function renderPlatformSelection() {
    const options = platformOptions()
    const anySelected = options.some((option) => option.checked)
    for (const option of options) option.disabled = savingPlatforms
    byId('select-all-platforms').disabled = savingPlatforms || options.every((option) => option.checked)
    byId('deselect-all-platforms').disabled = savingPlatforms || !anySelected
    byId('cancel-platform-settings').disabled = savingPlatforms
    byId('save-platform-settings').disabled = savingPlatforms || !anySelected
    platformStatus.textContent = anySelected ? '' : '请至少选择一个发布平台。'
    platformStatus.classList.toggle('error', !anySelected)
  }

  function resetPlatformSelection() {
    const options = platformEntries.map(([id, platform]) => {
      const label = element('label', '', 'platform-option')
      const input = document.createElement('input')
      input.type = 'checkbox'
      input.value = id
      input.checked = enabledPlatforms.includes(id)
      label.append(input, platformIcon(platform), element('span', platform.name))
      return label
    })
    byId('platform-options').replaceChildren(...options)
    renderPlatformSelection()
  }

  byId('open-system-settings').addEventListener('click', () => void runAction(async () => {
    if (screen !== 'system-settings') {
      if (browserLabel) await relay.hideBrowser(true)
      settings.hidePopover()
      settingsReturnScreen = screen
      screen = 'system-settings'
      renderPlatformSettingsSummary()
      juejinDefaults = undefined
      segmentfaultDefaults = undefined
      cto51Defaults = undefined
      renderJuejinDefaultsCard()
      renderSegmentfaultDefaultsCard()
      renderCto51DefaultsCard()
      message('')
      renderScreen()
      byId('system-settings-workspace').scrollTop = 0
      byId('workspace-heading').focus()
      await Promise.all([loadJuejinDefaults(), loadSegmentfaultDefaults(), loadCto51Defaults()])
    } else {
      settings.hidePopover()
    }
  }))
  platformForm.addEventListener('change', renderPlatformSelection)
  for (const [id, checked] of [['select-all-platforms', true], ['deselect-all-platforms', false]]) {
    byId(id).addEventListener('click', () => {
      for (const option of platformOptions()) option.checked = checked
      renderPlatformSelection()
    })
  }
  editPlatforms.addEventListener('click', () => {
    resetPlatformSelection()
    platformDialog.showModal()
  })
  byId('cancel-platform-settings').addEventListener('click', () => platformDialog.close())
  platformDialog.addEventListener('cancel', (event) => {
    if (savingPlatforms) event.preventDefault()
  })
  platformDialog.addEventListener('close', () => editPlatforms.focus())
  platformForm.addEventListener('submit', (event) => {
    event.preventDefault()
    const selected = platformOptions().filter((option) => option.checked).map((option) => option.value)
    if (savingPlatforms || !selected.length) return
    void runAction(async () => {
      const previous = enabledPlatforms
      savingPlatforms = true
      renderPlatformSelection()
      try {
        enabledPlatforms = await relay.saveEnabledPlatforms(selected)
        const newlyEnabled = enabledPlatforms.filter((id) => !previous.includes(id))
        for (const id of newlyEnabled) accounts[id] = { state: 'checking' }
        savingPlatforms = false
        renderPlatformSettingsSummary()
        platformDialog.close()
        message('发布平台设置已保存。')
        for (const id of newlyEnabled) void checkAccount(id).catch(() => {})
        if (previous.includes('juejin') !== enabledPlatforms.includes('juejin')) await loadJuejinDefaults()
        if (previous.includes('segmentfault') !== enabledPlatforms.includes('segmentfault')) await loadSegmentfaultDefaults()
        if (previous.includes('51cto') !== enabledPlatforms.includes('51cto')) await loadCto51Defaults()
      } catch (error) {
        savingPlatforms = false
        renderPlatformSelection()
        platformStatus.textContent = errorText(error)
        platformStatus.classList.add('error')
      }
    })
  })

  byId('open-settings').disabled = false
  settings.addEventListener('beforetoggle', (event) => {
    if (event.newState === 'open') settingsStatus.textContent = ''
  })
  settings.addEventListener('toggle', () => void updateSettingsVisibility())
  byId('restart').addEventListener('click', () => void runAction(async () => {
    settingsStatus.textContent = ''
    try {
      await relay.restart()
    } catch (error) {
      settingsStatus.textContent = errorText(error)
    }
  }))

  relay.onProgress((taskId, label) => {
    if (taskId !== selectedId) return
    message(label)
  })
  relay.onBrowser((label) => {
    browserLabel = label
    renderScreen()
    renderControls(selectedTask())
  })
  relay.onWeiboAccountChanged((name) => {
    if (!enabledPlatforms.includes('weibo')) return
    confirmedWeiboAccount = { name }
    setAccount('weibo', name ? 'signedIn' : 'signedOut', name)
  })
  relay.onTasksChanged(updateTasks)
  void runAction(async () => {
    const [configuredPlatforms, items] = await Promise.all([relay.getEnabledPlatforms(), relay.listTasks()])
    enabledPlatforms = configuredPlatforms
    updateTasks(items)
    for (const [id] of enabledEntries()) void checkAccount(id).catch(() => {})
  })
  void relay.getVersion().then((version) => {
    byId('app-version').textContent = `v${version}`
    releaseLink.hidden = false
    return relay.hasUpdate()
  }).then((hasUpdate) => {
    byId('update-badge').hidden = !hasUpdate
  }).catch(() => {})
} else {
  busy = true
  for (const [id] of platformEntries) accounts[id] = { state: 'unknown' }
  message('应用连接未能启动，请关闭并重新打开应用。', true)
  render()
}
document.documentElement.dataset.relayReady = 'true'
