import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { wechatArticleUrl } from '../dist/wechat.js'
import { draftUrl, Zhihu } from '../dist/zhihu.js'
import { checkZhihuArticle, publishZhihuDraft } from '../dist/zhihu-publish.js'
import { Weibo, findWeiboPublishedUrl, isWeiboSsoCallback, weiboArticleUrl, weiboDraftUrl, weiboEditor, weiboHistoryUrl } from '../dist/weibo.js'
import { checkWeiboArticle, publishWeiboDraft } from '../dist/weibo-publish.js'
import { chromiumUserAgent, publicationUrlStatus } from '../dist/browser.js'
import { Cto51, checkCto51Account, cto51EditorUrl, cto51Fingerprint, parseCto51Defaults } from '../dist/cto51.js'
import { Bilibili, bilibiliEditorScript, bilibiliHome, bilibiliPublishEndpoint, checkBilibiliAccount, isBilibiliLoginCallback, watchBilibiliSubmission } from '../dist/bilibili.js'
import { checkDoubanAccount, Douban, doubanAccountUrl, doubanArticleUrl, doubanDraftFingerprint, doubanDraftUrl } from '../dist/douban.js'
import { checkJianshuAccount, Jianshu, jianshuArticleUrl, jianshuDraftUrl, jianshuHome } from '../dist/jianshu.js'
import { checkSegmentfaultAccount, Segmentfault, segmentfaultDraftFingerprint } from '../dist/segmentfault.js'
import { Sspai, sspaiManualSubmission } from '../dist/sspai.js'
import { blockingPublication, canCheckJuejinAudit, canOpenDraft, clearPublishedRun, finishSegmentfaultManual,
  isLegacySegmentfaultDraftHandoff, publishMissingPlatforms, restoreSegmentfaultDraft, TaskStore, taskSummary } from '../dist/tasks.js'
import { Juejin, juejinArticleId, juejinDraftUrl, parseJuejinDefaults } from '../dist/juejin.js'
import { uploadJuejinImage } from '../dist/juejin-images.js'
import { publishJuejinDraft } from '../dist/juejin-publish.js'
import { monitorJuejinPublishResponse } from '../dist/juejin-publish-response.js'
import { monitorJuejinAudits } from '../dist/juejin-audit.js'

test('checks 51CTO editor account and distinguishes sign-out from unavailable account evidence', async () => {
  const html = (profile = 'http://blog.51cto.com/u_123', csrf = '<meta content="test-token" name="csrf-token">') =>
    `<head>${csrf}</head><li class="more user"><a href="javascript:;"><img src="avatar.png"></a>
      <div class="ins"><a href="${profile}" target="_blank">我的博客</a><a href="/user/logout">退出</a></div></li>`
  const session = {}
  const check = (event, ...args) => checkCto51Account(session, (options) => {
    assert.deepEqual(options, { url: cto51EditorUrl, session, credentials: 'include', cache: 'no-store', redirect: 'manual' })
    const probe = new EventEmitter()
    probe.setHeader = (name, value) => assert.deepEqual([name, value], ['Accept', 'text/html'])
    probe.end = () => {
      if (event === 'response') args[0].once?.('end', () => probe.emit('close'))
      probe.emit(event, ...args)
    }
    probe.abort = () => probe.emit('close')
    return probe
  })
  const page = (body) => {
    const response = Object.assign(new EventEmitter(), { statusCode: 200 })
    const result = check('response', response)
    response.emit('data', Buffer.from(body))
    response.emit('end')
    return result
  }

  assert.deepEqual(await page(html()), { id: 'u_123', csrfToken: 'test-token' })
  assert.equal(await check('redirect', 302, 'GET', 'https://blog.51cto.com/user/login?reback=editor'), null)
  assert.equal(await check('response', { statusCode: 401 }), null)
  await assert.rejects(check('redirect', 302, 'GET', 'https://example.org/user/login'), /非预期地址/)
  await assert.rejects(check('response', { statusCode: 503 }), /HTTP 503/)
  assert.deepEqual(await page(html('/u_123', '')), { id: 'u_123', csrfToken: undefined })
  await assert.rejects(page(html('https://example.org/u_123')), /未返回可识别/)
  await assert.rejects(page(html().replace('/user/logout', '/user/login')), /未返回可识别/)
  await assert.rejects(page('<meta name="csrf-token" content="test-token">'), /未返回可识别/)
})

test('verifies 51CTO Markdown and images, reuses the draft and checks submission by article ID', async () => {
  const id = '41'
  const title = '测试标题'
  const publicUrl = 'https://blog.51cto.com/owner/73'
  const writes = []
  let owner = 'owner'
  let draft
  let corrupt = false
  let uploadFailed = true
  let uploadCount = 0
  let dispatched = false
  let audit = '1'
  let anonymousChallenge = false
  let reply = 'offline'
  const original = { title, html: '<img data-relay-image="0"><img data-relay-image="1">', images: ['first', 'second'] }
  const identity = async () => ({ id: owner, csrfToken: 'session-token' })
  const site = new Cto51(async (url, init) => {
    const { pathname } = new URL(url)
    const fields = init.body
    if (pathname === '/getUploadSign') return Response.json({ code: 0, data: { sign: 'upload-token', allows: 'image/png', sizeLimit: 100 } })
    if (pathname === '/getUploadConfig') {
      assert.equal(fields.get('ext'), 'image/png')
      return Response.json({ code: 0, data: { url: 'https://51cto-edu-image-1253198479.cos.ap-beijing.myqcloud.com/', fields: {
        key: `images/blog/front/test/${++uploadCount}.png`, policy: 'p', 'x-amz-algorithm': 'a',
        'x-amz-signature': 's', 'x-amz-credential': 'c', 'X-Amz-Date': 'd',
      } } })
    }
    if (pathname === '/blogger/draft') {
      writes.push(fields.get('did'))
      assert.equal(fields.get('_csrf'), 'session-token')
      draft = Object.fromEntries(fields)
      return Response.json({ status: 1, data: { did: id } })
    }
    if (pathname === `/blogger/draft/${id}`) {
      const form = { title: draft.title, content: corrupt ? '损坏' : draft.content, did: id, is_old: '0', pid: draft.pid, cate_id: draft.cate_id, tag: draft.tag }
      return new Response(`<a href="/${owner}">我的博客</a><a href="/user/logout">退出</a><script>var submitForm = {\n${
        Object.entries(form).map(([key, value]) => `${key}: ${JSON.stringify(value)},`).join('\n')}\n}</script>`)
    }
    if (pathname === '/category/get-child') return Response.json({ status: 1, data: [
      { id: '17', name: '一级', item: [{ id: '18', name: '二级' }] }, { id: '19', name: '无二级分类' },
      { id: '20', name: '手动一级', item: [{ id: '21', name: '手动二级' }] },
    ] })
    if (pathname === '/blogger/publish') {
      assert.equal(dispatched, true)
      assert.equal(fields.get('did'), id)
      assert.equal(fields.get('blog_id'), id)
      assert.equal(fields.get('check'), '1')
      if (reply === 'offline') throw new Error('connection lost')
      if (reply === 'rejected') return Response.json({ status: 0, msg: '请完成验证。' })
      return Response.json({ status: 1, msg: 'success', data: { request: publicUrl } })
    }
    assert.equal(pathname, '/creative-center-ajax/list')
    const { type } = JSON.parse(fields.get('data'))
    const item = { blog_id: '73', title, type: audit, blog_url: publicUrl }
    const matchingTab = type === (audit === '6' ? 6 : 0) || (type === 2 && audit === '2')
    return Response.json({ status: 1, data: { list: matchingTab ? [item, { ...item, blog_id: '74' }] : [] } })
  }, async (url, init) => {
    assert.equal(init.credentials, 'omit')
    if (init.method === 'POST') {
      assert.deepEqual([...init.body.keys()], ['key', 'policy', 'x-amz-algorithm', 'x-amz-signature', 'x-amz-credential', 'X-Amz-Date', 'Content-Type', 'file'])
      return new Response(null, { status: uploadFailed && uploadCount === 2 ? 503 : 204 })
    }
    assert.equal(url, publicUrl)
    return new Response(anonymousChallenge ? '<title>Security Verification</title>' :
      `<meta property="og:url" content="${publicUrl}"><div class="article-content">公开正文</div>`)
  }, identity)
  const saved = []
  const save = (existing) => site.saveDraft('owner', original, existing, async (value) => saved.push(value),
    async () => new Blob(['image'], { type: 'image/png' }), () => {},
    async (_html, images) => images.map((url) => `![](<${url}>)`).join('\n\n'))
  await assert.rejects(save(), /上传失败/)
  assert.deepEqual(writes, [])
  uploadFailed = false
  corrupt = true
  await assert.rejects(save(), /回读与标题/)
  assert.deepEqual(saved, [id])
  corrupt = false
  const current = await save(id)
  assert.deepEqual(writes, ['', id])
  assert.equal(current.fingerprint, cto51Fingerprint(title, draft.content))
  assert.match((await site.submit('owner', id, current.fingerprint, async () => assert.fail('unexpected submit'))).rejected, /分类和标签/)
  const defaults = { categoryId: '17', subcategoryId: '18', tags: ['默认一', '默认二'] }
  const stop = async () => { throw new Error('stop before final submission') }
  await assert.rejects(site.submit('owner', id, current.fingerprint, stop, defaults), /stop before final submission/)
  assert.deepEqual([draft.pid, draft.cate_id, draft.tag], ['17', '18', '默认一,默认二'])
  assert.deepEqual(writes, ['', id, id])
  draft.pid = ''
  draft.cate_id = '19'
  draft.tag = ''
  await assert.rejects(site.submit('owner', id, current.fingerprint, stop, defaults), /stop before final submission/)
  assert.deepEqual([draft.pid, draft.cate_id, draft.tag], ['', '19', '默认一,默认二'])
  draft.pid = '17'
  draft.cate_id = ''
  draft.tag = '手动标签'
  await assert.rejects(site.submit('owner', id, current.fingerprint, stop, defaults), /stop before final submission/)
  assert.deepEqual([draft.pid, draft.cate_id, draft.tag], ['17', '18', '手动标签'])
  draft.pid = '20'
  draft.cate_id = ''
  draft.tag = ''
  const partial = await site.submit('owner', id, current.fingerprint, async () => assert.fail('missing manual child'), defaults)
  assert.match(partial.rejected, /二级分类/)
  assert.deepEqual([draft.pid, draft.cate_id, draft.tag], ['20', '', '默认一,默认二'])
  draft.pid = '19'
  draft.cate_id = ''
  draft.tag = '手动标签'
  const beforeManual = writes.length
  await assert.rejects(site.submit('owner', id, current.fingerprint, stop, defaults), /stop before final submission/)
  assert.equal(writes.length, beforeManual)
  draft.pid = '17'
  draft.cate_id = ''
  draft.tag = '测试'
  assert.match((await site.submit('owner', id, current.fingerprint, async () => assert.fail('missing child'))).rejected, /二级分类/)
  draft.cate_id = '18'
  owner = 'other'
  await assert.rejects(site.submit('owner', id, current.fingerprint, async () => assert.fail('wrong account')), /回读当前账号/)
  owner = 'owner'
  const submit = () => site.submit('owner', id, current.fingerprint, async () => { dispatched = true })
  await assert.rejects(submit(), /connection lost/)
  reply = 'rejected'
  assert.deepEqual(await submit(), { rejected: '请完成验证。' })
  reply = 'accepted'
  assert.deepEqual(await submit(), { accepted: true, id: '73' })
  assert.equal(await site.publication('owner', id, title), undefined)
  assert.deepEqual(await site.publication('owner', id, title, '73'), { audit: 'reviewing' })
  audit = '6'
  assert.deepEqual(await site.publication('owner', id, title, '73'), { audit: 'rejected', articleId: '73', reason: '' })
  audit = '2'
  assert.deepEqual(await site.publication('owner', id, title, '73'), { url: publicUrl })
  anonymousChallenge = true
  assert.deepEqual(await site.publication('owner', id, title, '73'), { url: publicUrl })
})

test('recovers a missing 51CTO article ID from a single rejected record at the submission minute', async () => {
  const title = '同名文章'
  const finishedAt = '2026-12-01T02:09:14.657Z'
  const rejectedArticle = { title, blog_id: 73, add_time_str: '2026-12-01 10:09', reason: '非原创' }
  const earlierArticle = { ...rejectedArticle, blog_id: 72, add_time_str: '2026-12-01 10:08' }
  let rejected = [earlierArticle, rejectedArticle]
  let pagination = ''
  const site = new Cto51(async (_url, init) => {
    const { type, q } = JSON.parse(init.body.get('data'))
    assert.equal(q, title)
    return Response.json({ status: 1, data: { list: type === 6 ? rejected : [], pagination } })
  }, async () => assert.fail('rejected records must not be checked as public'), async () => ({ id: 'owner', csrfToken: 'token' }))

  const check = () => site.publication('owner', '41', title, undefined, finishedAt)
  assert.deepEqual(await check(), { audit: 'rejected', articleId: '73', reason: '非原创' })
  assert.equal(await site.publication('owner', '41', title, '74', finishedAt), undefined)
  assert.equal(await site.publication('owner', '41', title), undefined)
  pagination = '<ul class="pagination"></ul>'
  assert.equal(await check(), undefined)
  pagination = ''
  rejected.push({ ...rejectedArticle, blog_id: 74 })
  assert.equal(await check(), undefined)
  rejected = [earlierArticle, { ...rejectedArticle, title: '不同标题' }]
  assert.equal(await check(), undefined)
})

test('stores and reloads 51CTO publishing defaults per account', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'article-relay-51cto-defaults-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = await TaskStore.open(root)
  const first = parseCto51Defaults({ categoryId: '17', subcategoryId: '18', tags: [' 文档 ', '工具', '文档'] })
  const second = parseCto51Defaults({ categoryId: '19', tags: ['另一账号'] })
  assert.equal(parseCto51Defaults({ categoryId: '17', tags: ['<'] }), undefined)
  assert.equal(parseCto51Defaults({ categoryId: '17', tags: ['1', '2', '3', '4', '5', '6'] }), undefined)
  assert.deepEqual(first.tags, ['文档', '工具'])
  await store.saveCto51Defaults('u_first', first)
  await store.saveCto51Defaults('u_second', second)
  const reopened = await TaskStore.open(root)
  assert.deepEqual(await reopened.cto51Defaults('u_first'), first)
  assert.deepEqual(await reopened.cto51Defaults('u_second'), second)
  assert.equal(await reopened.cto51Defaults('u_third'), undefined)
})

test('keeps interrupted 51CTO submissions blocked after a restart', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'article-relay-51cto-interrupted-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = await TaskStore.open(root)
  const task = await store.findOrCreate('https://mp.weixin.qq.com/s/cto51interrupt')
  const run = { id: 'run', platform: '51cto', owner: 'owner', account: 'owner', startedAt: new Date().toISOString(),
    state: 'publishing', draftId: '41', articleId: '73', cto51Fingerprint: 'verified' }
  await store.update(task.id, { importState: 'ready', article: { title: '测试', images: [] }, runs: [run] })
  const reopened = await TaskStore.open(root)
  const interrupted = reopened.get(task.id).runs[0]
  assert.equal(interrupted.state, 'publish-uncertain')
  assert.equal(interrupted.articleId, '73')
  assert.equal(canOpenDraft(interrupted, [interrupted]), false)
  const results = await publishMissingPlatforms(() => reopened.get(task.id), async () => assert.fail('unexpected resubmit'), ['51cto'])
  assert.deepEqual(results, [{ platform: '51cto', state: 'needs-check' }])
})

test('checks the current SSPAI account and distinguishes sign-out from an unavailable response', async () => {
  const anonymousRequest = async () => assert.fail('unexpected anonymous request')
  const check = (response) => new Sspai(async (url, init) => {
    assert.equal(url, 'https://sspai.com/api/v1/user/info/get')
    assert.equal(init.headers.Authorization, 'Bearer test-token')
    assert.equal(init.redirect, 'error')
    return response
  }, anonymousRequest, async () => 'test-token').account()

  assert.equal(await new Sspai(anonymousRequest, anonymousRequest, async () => undefined).account(), null)
  assert.deepEqual(await check(Response.json({ error: 0, data: { id: 123, nickname: '测试账号' } })),
    { id: '123', name: '测试账号', slug: undefined, verified: false, newAuthor: false })
  assert.equal(await check(Response.json({ error: 3004, data: null })), null)
  assert.equal(await check(new Response(null, { status: 401 })), null)
  await assert.rejects(check(new Response(null, { status: 503 })), /HTTP 503/)
  await assert.rejects(check(Response.json({ error: 0, data: { nickname: '测试账号' } })), /未返回有效/)
})

test('saves and verifies an SSPAI draft before submission and reuses its ID after save failure', async () => {
  const root = '/matrix/editor/article/'
  const ids = []
  const actions = []
  let draft
  let accountId = 123
  let imageNumber = 0
  let failImage = false
  let corruptRead = true
  let submit = 'accepted'
  const json = (data) => Response.json({ error: 0, data })
  const sspai = new Sspai(async (url, init) => {
    const { pathname, searchParams } = new URL(url)
    const path = pathname.slice('/api/v1'.length)
    assert.equal(init.headers.Authorization, 'Bearer test-token')
    if (path === '/user/info/get') return json({ id: accountId, nickname: '作者', slug: 'author', id_card_auth: true, apply_audit_permissions: false })
    if (path.endsWith('/upload/token/get')) {
      assert.match(searchParams.get('cname'), /\.png$/)
      return json({ key: `test/image-${++imageNumber}.png`, token: 'image-token' })
    }
    if (path === `${root}single/info/get`) {
      assert.equal(searchParams.get('id'), '456')
      return json(corruptRead ? { ...draft, body_last: '<p>缺少图片</p>' } : draft)
    }
    const body = JSON.parse(init.body)
    if (path === `${root}add`) {
      actions.push('create')
      assert.equal(body.type, 4)
      draft = { ...body, id: 456, token: 'draft-token' }
      return json(draft)
    }
    assert.equal(path, `${root}update`)
    assert.equal(body.id, 456)
    assert.equal(body.token, 'draft-token')
    if (body.type === 4) {
      actions.push('update')
      draft = body
      return json(draft)
    }
    assert.equal(body.type, 5)
    assert.equal(body.body, draft.body_last)
    actions.push('submit')
    if (submit === 'interrupted') throw new Error('connection lost')
    if (submit === 'rejected') return Response.json({ error: 1001, msg: '请补充内容' })
    return json(null)
  }, async (url, init) => {
    assert.equal(url, 'https://upload.qiniup.com/')
    assert.equal(init.headers, undefined)
    assert.equal(init.body.get('token'), 'image-token')
    assert.equal(init.body.get('file').type, 'image/png')
    return failImage ? new Response(null, { status: 503 }) : Response.json({ key: init.body.get('key') })
  }, async () => 'test-token')
  const article = { title: '标题', html: '<p>第一段</p><img data-relay-image="0"><p>第二段</p><img data-relay-image="1">', images: ['one', 'two'] }
  const evidence = async (html) => html
  const save = (existing) => sspai.saveDraft('123', article, existing, async (id) => { ids.push(id) },
    async (url) => new Blob([url], { type: 'image/png' }), () => {}, evidence)
  failImage = true
  await assert.rejects(save(), /没有确认图片/)
  assert.deepEqual(actions, [])
  failImage = false
  await assert.rejects(save(), /草稿回读/)
  assert.deepEqual(ids, ['456'])
  corruptRead = false
  const saved = await save('456')
  assert.deepEqual(ids, ['456', '456'])
  assert.deepEqual(actions, ['create', 'update'])
  assert.match(draft.body_last, /第一段.*image-4\.png.*第二段.*image-5\.png/s)

  const publish = () => sspai.submit('123', '456', article.title, saved.fingerprint, evidence, async () => { actions.push('record-publishing') })
  accountId = 999
  await assert.rejects(publish(), /登录保存这份草稿/)
  accountId = 123
  corruptRead = true
  assert.match((await publish()).saved, /线上草稿内容已变化/)
  assert.deepEqual(actions, ['create', 'update'])
  corruptRead = false
  submit = 'interrupted'
  await assert.rejects(publish(), /connection lost/)
  assert.deepEqual(actions.slice(-2), ['record-publishing', 'submit'])
  submit = 'rejected'
  assert.match((await publish()).saved, /请补充内容/)
  submit = 'accepted'
  assert.deepEqual(await publish(), { reviewing: true })
})

test('matches SSPAI review and public results by exact article and author', async () => {
  let audit = [{ id: 999, status: 2 }]
  let publicArticle
  const sspai = new Sspai(async (url) => {
    if (url.endsWith('/user/info/get')) return Response.json({ error: 0, data: { id: 123, nickname: '作者', slug: 'author' } })
    if (url.includes('/user/signed/article/')) return Response.json({ error: 0, data: audit })
    return Response.json({ error: 0, data: { id: 456, type: 4, title_last: '标题', body_last: '正文', token: 'draft', delete_status: false } })
  }, async (url, init) => {
    assert.equal(url, 'https://sspai.com/api/v1/article/info/get?id=456&view=second&support_webp=true')
    assert.equal(init.headers.Authorization, undefined)
    return Response.json(publicArticle ? { error: 0, data: publicArticle } : { error: 1003, data: null })
  }, async () => 'test-token')

  assert.equal(await sspai.publication('123', '456', 'author'), 'unknown')
  audit = [{ id: 456, status: 2 }]
  assert.equal(await sspai.publication('123', '456', 'author'), 'reviewing')
  audit = [{ id: 456, status: 1 }]
  assert.equal(await sspai.publication('123', '456', 'author'), 'rejected')
  publicArticle = { id: 456, body: '<p>正文</p>', released_time: 123, is_preview: false, author: { slug: 'someone-else' } }
  assert.equal(await sspai.publication('123', '456', 'author'), 'rejected')
  publicArticle.author.slug = 'author'
  assert.equal(await sspai.publication('123', '456', 'author'), 'published')
  publicArticle.is_preview = true
  assert.equal(await sspai.publication('123', '456', 'author'), 'rejected')
  assert.equal(sspaiManualSubmission('{"id":456,"type":4,"delete_status":false}'), undefined)
  assert.equal(sspaiManualSubmission('{"id":456,"type":5,"delete_status":false}'), '456')
})

test('initializes the bridge without CommonJS exports in a sandboxed preload', async () => {
  const preload = readFileSync(new URL('../dist/preload.js', import.meta.url), 'utf8')
  let bridge
  let weiboAccountChanged
  const electron = {
    contextBridge: {
      exposeInMainWorld(name, api) {
        assert.equal(name, 'relay')
        bridge = api
      },
    },
    ipcRenderer: {
      invoke: async (channel, args) => args ? { channel, args } : channel,
      on(channel, listener) {
        assert.equal(channel, 'relay:weibo-account-changed')
        weiboAccountChanged = listener
      },
    },
  }
  runInNewContext(preload, { require: (name) => {
    assert.equal(name, 'electron')
    return electron
  } })
  assert.equal(await bridge.getVersion(), 'relay:version')
  assert.equal(await bridge.hasUpdate(), 'relay:has-update')
  assert.equal(await bridge.openReleases(), 'relay:open-releases')
  assert.equal(await bridge.openRepository(), 'relay:open-repository')
  assert.equal(JSON.stringify(await bridge.setSettingsOpen(false)), '{"channel":"relay:settings-open","args":{"settingsOpen":false}}')
  assert.equal(await bridge.restart(), 'relay:restart')
  assert.equal(await bridge.openZhihu(), 'relay:open-zhihu')
  assert.equal(await bridge.openWeibo(), 'relay:open-weibo')
  assert.equal(await bridge.openJuejin(), 'relay:open-juejin')
  assert.equal(await bridge.openJianshu(), 'relay:open-jianshu')
  assert.equal(await bridge.openDouban(), 'relay:open-douban')
  assert.equal(await bridge.openBilibili(), 'relay:open-bilibili')
  assert.equal(await bridge.openSegmentfault(), 'relay:open-segmentfault')
  assert.equal(await bridge.openSspai(), 'relay:open-sspai')
  assert.equal(JSON.stringify(await bridge.openSspaiArticle('task', 'run')),
    '{"channel":"relay:show-article","args":{"taskId":"task","runId":"run","openOnly":true}}')
  assert.equal(JSON.stringify(await bridge.openSspaiResult('task', 'run')),
    '{"channel":"relay:open-sspai-result","args":{"taskId":"task","runId":"run"}}')
  assert.equal(await bridge.getSegmentfaultDefaults(), 'relay:segmentfault-defaults')
  assert.equal(JSON.stringify(await bridge.searchSegmentfaultTags('owner', 'electron')),
    '{"channel":"relay:segmentfault-tags","args":{"owner":"owner","query":"electron"}}')
  assert.equal(await bridge.getJuejinDefaults(), 'relay:juejin-defaults')
  assert.equal(JSON.stringify(await bridge.searchJuejinTags('123', 'JavaScript')),
    '{"channel":"relay:juejin-tags","args":{"owner":"123","query":"JavaScript"}}')
  assert.equal(await bridge.checkAccount(), 'relay:account')
  assert.equal(JSON.stringify(await bridge.checkAccount('jianshu')),
    '{"channel":"relay:account","args":{"platform":"jianshu"}}')
  assert.equal(JSON.stringify(await bridge.checkAccount('douban')),
    '{"channel":"relay:account","args":{"platform":"douban"}}')
  assert.equal(JSON.stringify(await bridge.checkAccount('bilibili')),
    '{"channel":"relay:account","args":{"platform":"bilibili"}}')
  assert.equal(JSON.stringify(await bridge.checkAccount('segmentfault')),
    '{"channel":"relay:account","args":{"platform":"segmentfault"}}')
  assert.equal(JSON.stringify(await bridge.checkAccount('sspai')),
    '{"channel":"relay:account","args":{"platform":"sspai"}}')
  assert.equal(JSON.stringify(await bridge.deleteTask('task')), '{"channel":"relay:delete-task","args":{"taskId":"task"}}')
  assert.equal(JSON.stringify(await bridge.deletePublication('task', 'run')), '{"channel":"relay:delete-publication","args":{"taskId":"task","runId":"run"}}')
  assert.equal(JSON.stringify(await bridge.publishAll('task')), '{"channel":"relay:publish-all","args":{"taskId":"task"}}')
  assert.equal(JSON.stringify(await bridge.publishArticle('task')), '{"channel":"relay:publish","args":{"taskId":"task"}}')
  assert.equal(JSON.stringify(await bridge.publishArticle('task', 'weibo')), '{"channel":"relay:publish","args":{"taskId":"task","platform":"weibo"}}')
  assert.equal(JSON.stringify(await bridge.publishArticle('task', 'douban')),
    '{"channel":"relay:publish","args":{"taskId":"task","platform":"douban"}}')
  assert.equal(JSON.stringify(await bridge.openDoubanResult('task', 'run')),
    '{"channel":"relay:open-douban-result","args":{"taskId":"task","runId":"run"}}')
  assert.equal(JSON.stringify(await bridge.showDraft('task', 'run')), '{"channel":"relay:show-draft","args":{"taskId":"task","runId":"run"}}')
  assert.equal(JSON.stringify(await bridge.hideBrowser(true)),
    '{"channel":"relay:hide-browser","args":{"returnFromDraft":true}}')
  assert.equal(JSON.stringify(await bridge.openZhihuArticle('task', 'run')),
    '{"channel":"relay:show-article","args":{"taskId":"task","runId":"run","openOnly":true}}')
  assert.equal(JSON.stringify(await bridge.openJuejinResult('task', 'run')),
    '{"channel":"relay:open-juejin-result","args":{"taskId":"task","runId":"run"}}')
  assert.equal(JSON.stringify(await bridge.openWeiboResult('task', 'run')),
    '{"channel":"relay:open-weibo-result","args":{"taskId":"task","runId":"run"}}')
  assert.equal(JSON.stringify(await bridge.markPublished('task', 'run')), '{"channel":"relay:mark-published","args":{"taskId":"task","runId":"run"}}')
  assert.equal(JSON.stringify(await bridge.markCto51Rejected('task', 'run')),
    '{"channel":"relay:mark-51cto-rejected","args":{"taskId":"task","runId":"run"}}')
  const accounts = []
  bridge.onWeiboAccountChanged((name) => accounts.push(name))
  weiboAccountChanged({ sender: 'internal event' }, '微博账号')
  weiboAccountChanged({ sender: 'internal event' }, null)
  assert.deepEqual(accounts, ['微博账号', null])
})

test('allows the HTTPS Bilibili cross-domain login callback paths only', () => {
  for (const path of ['/x/passport-login/web/crossDomain', '/crossDomain']) {
    assert.equal(isBilibiliLoginCallback(new URL(`https://passport.biligame.com${path}?gourl=${encodeURIComponent(bilibiliHome)}`)), true)
  }
  for (const url of [
    'http://passport.biligame.com/crossDomain',
    'https://passport.biligame.com:8443/crossDomain',
    'https://passport.biligame.com.example.org/crossDomain',
    'https://user@passport.biligame.com/crossDomain',
    'https://passport.biligame.com/login',
    'https://passport.biligame.com/crossDomain/other',
  ]) {
    assert.equal(isBilibiliLoginCallback(new URL(url)), false)
  }
})

test('checks Bilibili account identity and distinguishes signed out from an unavailable status', async () => {
  const probe = (body) => checkBilibiliAccount(async (url, options) => {
    assert.equal(url, 'https://api.bilibili.com/x/web-interface/nav?build=0&mobi_app=web')
    assert.equal(options.headers.Referer, bilibiliHome)
    assert.equal(options.credentials, 'include')
    assert.equal(options.cache, 'no-store')
    assert.equal(options.redirect, 'error')
    return Response.json(body)
  })
  assert.deepEqual(await probe({ code: 0, data: { isLogin: true, mid: 123, uname: '测试账号' } }),
    { id: '123', name: '测试账号' })
  assert.equal(await probe({ code: -101, data: { isLogin: false } }), null)
  for (const body of [
    { code: 0, data: { isLogin: true, uname: '测试账号' } },
    { code: -101, data: { isLogin: true } },
    { code: -352, data: { isLogin: false } },
  ]) {
    await assert.rejects(probe(body), /无法确认哔哩哔哩登录状态/)
  }
  await assert.rejects(checkBilibiliAccount(async () => new Response('<html>登录</html>')), /无法确认哔哩哔哩登录状态/)
})

test('checks SegmentFault account data even when Electron leaves the response URL empty', async () => {
  const userAgent = 'Chromium account view user agent'
  const probe = (body, status = 200) => checkSegmentfaultAccount(async (address, options) => {
    assert.equal(address, 'https://segmentfault.com/')
    assert.equal(options.credentials, 'include')
    assert.equal(options.headers['User-Agent'], userAgent)
    assert.equal(options.redirect, 'error')
    return new Response(body, { status, headers: { 'content-type': 'text/html' } })
  }, userAgent)
  const page = (global) => `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { initialState: { global } } },
  })}</script>`
  const signedIn = page({ sessionInfo: { login: true }, sessionUser: { user: { slug: 'my_account', name: '测试账号' } } })
  const signedOut = page({ sessionInfo: { login: false }, sessionUser: null })
  const unrelatedLinks = '<a href="/u/another">其他用户</a><a href="/u/someone">推荐用户</a>'
  assert.deepEqual(await probe(signedIn + unrelatedLinks), { id: 'my_account', name: '测试账号' })
  assert.equal(await probe(signedOut), null)
  assert.equal(await probe(null, 401), null)
  await assert.rejects(probe(signedOut, 302), /无法确认思否登录状态/)
  await assert.rejects(probe(signedIn, 410), /无法确认思否登录状态/)
  await assert.rejects(probe('<html>服务暂不可用</html>'), /无法确认思否登录状态/)
  await assert.rejects(probe(unrelatedLinks), /无法确认思否登录状态/)
  await assert.rejects(probe(page({ sessionInfo: { login: true }, sessionUser: null })), /无法确认思否登录状态/)
})

test('confirms images and reuses the exact SegmentFault draft before submitting a repost', async () => {
  const origin = 'https://segmentfault.com'
  const sourceUrl = 'https://mp.weixin.qq.com/s/example'
  const original = 'https://mmbiz.qpic.cn/one'
  const image = 'https://image-static.segmentfault.com/123/a.png'
  const article = { sourceUrl, title: '测试文章', html: '<p>正文</p><img data-relay-image="0">', images: [original] }
  const html = (initialState, body = '') => new Response(`${body}<script id="__NEXT_DATA__">${JSON.stringify({
    props: { pageProps: { initialState } },
  })}</script>`, { headers: { 'content-type': 'text/html' } })
  const global = { sessionInfo: { login: true }, sessionUser: { user: { slug: 'owner' } } }
  const calls = []
  let stored
  let breakImage = false
  let breakRead = false
  let interrupted = false
  let blocked = false
  let publicVisible = false
  const adapter = new Segmentfault(async (address, options) => {
    const url = new URL(address)
    if (url.pathname === '/') return html({ global })
    if (url.pathname === '/write') return html({ global, editor: { detail: { draft: breakRead ? { ...stored, text: '图片丢失' } : stored } } })
    if (url.pathname === '/a/456') return html({ articleDetail: { artDetail: { 456: {
      article: { id: 456, status_key: 'rejected', user: { url: '/u/owner' } },
    } } } })
    assert.equal(options.credentials, 'include')
    assert.equal(options.headers.Authorization, 'Bearer test-token')
    calls.push(`${options.method} ${url.pathname}`)
    if (url.pathname === '/gateway/image') {
      assert.equal(options.body.get('image').type, 'image/png')
      return Response.json(breakImage ? { error: 'failed' } : { result: image })
    }
    const body = JSON.parse(options.body)
    if (url.pathname.startsWith('/gateway/draft')) {
      stored = { ...body, id: '123' }
      return Response.json({ id: '123' })
    }
    assert.equal(address, `${origin}/gateway/article`)
    assert.deepEqual(body, { title: article.title, text: stored.text, tags: ['19'], draft_id: '123',
      blog_id: '0', type: 2, url: sourceUrl, cover: '', license: 0, log: '' })
    assert.equal(calls.at(-2), 'persist publishing')
    if (interrupted) throw new Error('connection lost')
    if (blocked) return Response.json({ tags: '请选择标签' }, { status: 400 })
    return Response.json({ data: { id: 456 }, msg: '已进入审核' })
  }, async (address, options) => {
    assert.equal(address, `${origin}/a/456`)
    assert.equal(options.credentials, 'omit')
    if (!publicVisible) return new Response(null, { status: 404 })
    return html({ articleDetail: { artDetail: { 456: {
      article: { id: '456', status_key: 'available', parsed_text: '', user: { url: '/u/owner' } },
    } } } }, '<article class="article fmt article-content "><p>正文</p></article>')
  }, 'browser UA', async () => 'test-token')
  const ids = []
  const save = (id) => adapter.saveDraft('owner', article, id, async (saved) => { ids.push(saved) },
    async (url) => {
      assert.equal(url, original)
      return new Blob(['data'], { type: 'image/png' })
    }, () => {}, async (_html, images) => `正文\n\n![](${images[0]})`)
  breakImage = true
  await assert.rejects(save(), /未确认图片上传/)
  assert.equal(calls.some((call) => call.includes('/gateway/draft')), false)
  breakImage = false
  breakRead = true
  await assert.rejects(save(), /回读未通过/)
  assert.deepEqual(ids, ['123'])
  breakRead = false
  stored.tags = [{ id: '19' }]
  const saved = await save('123')
  const draft = await adapter.draft('owner', saved.id)
  assert.deepEqual(ids, ['123', '123'])
  assert.equal(saved.fingerprint, segmentfaultDraftFingerprint(draft))
  assert.ok(calls.includes('PUT /gateway/draft/123'))
  assert.equal(calls.filter((call) => call === 'POST /gateway/draft').length, 1)
  const publish = () => adapter.publish('owner', draft, sourceUrl, async () => { calls.push('persist publishing') })
  const withoutTags = { ...draft, tags: [] }
  const count = calls.length
  const missingDefaults = await adapter.publish('owner', withoutTags, sourceUrl, async () => assert.fail('missing tags must prevent submission'))
  assert.match(missingDefaults.rejected, /默认标签/)
  assert.equal(calls.length, count)
  const defaultTags = [{ id: '19', name: '已配置的默认标签' }]
  assert.deepEqual(await adapter.publish('owner', withoutTags, sourceUrl, async () => { calls.push('persist publishing') }, defaultTags),
    { id: '456', reviewing: true })
  assert.deepEqual(await adapter.publish('owner', draft, sourceUrl, async () => { calls.push('persist publishing') }, [{ id: '20', name: '不覆盖草稿标签' }]),
    { id: '456', reviewing: true })
  blocked = true
  assert.deepEqual(await publish(), { rejected: '请选择标签' })
  blocked = false
  interrupted = true
  await assert.rejects(publish(), /connection lost/)
  interrupted = false
  assert.deepEqual(await publish(), { id: '456', reviewing: true })
  assert.equal(await adapter.publication('owner', '456'), 'rejected')
  publicVisible = true
  assert.equal(await adapter.publication('owner', '456'), 'published')
  assert.ok(blockingPublication([{ platform: 'segmentfault', state: 'publish-uncertain' }], 'segmentfault'))
  const batch = await publishMissingPlatforms(() => ({ importState: 'ready', article,
    runs: [{ platform: 'segmentfault', state: 'publish-uncertain', segmentfaultAudit: 'reviewing' }] }),
  async () => assert.fail('reviewing article must not be submitted again'), ['segmentfault'])
  assert.deepEqual(batch, [{ platform: 'segmentfault', state: 'reviewing' }])
})

test('saves SegmentFault default tags per account across restarts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'article-relay-segmentfault-defaults-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = await TaskStore.open(root)
  const alice = [{ id: '1040000000089436', name: 'javascript' }]
  const bob = [{ id: '1040000000089899', name: '前端' }]
  assert.deepEqual(await store.segmentfaultDefaults('alice'), [])
  await store.saveSegmentfaultDefaults('alice', alice)
  await store.saveSegmentfaultDefaults('bob', bob)
  const reopened = await TaskStore.open(root)
  assert.deepEqual(await reopened.segmentfaultDefaults('alice'), alice)
  assert.deepEqual(await reopened.segmentfaultDefaults('bob'), bob)
  assert.deepEqual(await reopened.segmentfaultDefaults('other'), [])
})

test('keeps the SegmentFault draft saved when leaving its editor without a submission', () => {
  const saved = { id: 'sync', platform: 'segmentfault', draftId: '123', state: 'saved', segmentfaultFingerprint: 'fingerprint' }
  assert.equal(finishSegmentfaultManual(saved), saved)
  assert.equal(canOpenDraft(saved, [saved]), true)
  const publishing = { ...saved, state: 'publishing' }
  const rejected = finishSegmentfaultManual(publishing, undefined, true)
  assert.equal(rejected.state, 'saved')
  assert.equal(canOpenDraft(rejected, [rejected]), true)
  const uncertain = finishSegmentfaultManual(publishing)
  assert.equal(uncertain.state, 'publish-uncertain')
  assert.equal(blockingPublication([uncertain], 'segmentfault'), uncertain)
  const accepted = finishSegmentfaultManual(publishing, { id: '456', reviewing: true })
  assert.equal(accepted.articleId, '456')
  assert.equal(accepted.segmentfaultAudit, 'reviewing')
  const oldHandoff = { ...uncertain, manualHandoff: true, error: '已打开思否草稿。提交后请返回工作区核对发布结果。' }
  assert.equal(isLegacySegmentfaultDraftHandoff(oldHandoff), true)
  assert.equal(isLegacySegmentfaultDraftHandoff({ ...oldHandoff, articleId: '456' }), false)
  assert.equal(isLegacySegmentfaultDraftHandoff({ ...uncertain, manualHandoff: true }), false)
  assert.equal(restoreSegmentfaultDraft(oldHandoff).state, 'saved')
})

test('checks the protected Douban account page and distinguishes login redirects from errors', async () => {
  const session = {}
  const check = (event, ...args) => checkDoubanAccount(session, (options) => {
    assert.deepEqual(options, {
      url: doubanAccountUrl, session, cache: 'no-store', credentials: 'include', redirect: 'manual',
    })
    const probe = new EventEmitter()
    probe.end = () => {
      probe.emit(event, ...args)
      probe.emit('close')
    }
    probe.abort = () => probe.emit('close')
    return probe
  })
  const html = { 'content-type': 'text/html; charset=utf-8' }
  assert.equal(await check('response', { statusCode: 200, headers: html }), true)
  for (const path of ['/accounts/login', '/passport/login']) {
    assert.equal(await check('redirect', 302, 'GET', new URL(path, doubanAccountUrl).href), false)
  }
  for (const url of ['https://accounts.douban.com/passport/verify', 'https://example.org/passport/login']) {
    await assert.rejects(check('redirect', 302, 'GET', url), /暂时无法确认豆瓣登录状态/)
  }
  await assert.rejects(check('response', { statusCode: 403, headers: html }), /暂时无法确认豆瓣登录状态/)
  await assert.rejects(check('error', new Error('offline')), /offline/)
})

test('saves and reuses a Douban diary draft and rejects incomplete body or image writes', async () => {
  const account = { id: 37, name: '测试账号' }
  let stored
  let failedUpload = false
  let changedBody = false
  const requests = []
  const checkpoints = []
  const editor = {
    async loadURL(url) { assert.equal(url, 'https://www.douban.com/topic/create?subtype=note') },
    executeJavaScript(script) {
      return runInNewContext(script, {
        location: { href: 'https://www.douban.com/topic/create?subtype=note' },
        window: { __INIT_STATE__: { user: account, upload_auth_token: 'upload' } },
        document: { cookie: 'ck=test' }, URL, URLSearchParams, AbortSignal, FormData, Blob, Uint8Array, atob,
        fetch: async (url, options) => {
          const { pathname } = new URL(url)
          requests.push([options.method ?? 'GET', pathname])
          assert.equal(options.credentials, 'include')
          if (pathname.endsWith('/add_photo')) {
            assert.equal(options.body.get('image_file').type, 'image/png')
            return Response.json({ r: failedUpload ? 1 : 0, photo: { id: 890, url: 'https://img1.doubanio.com/p890.png' } })
          }
          if (options.method === 'POST') {
            assert.equal(options.headers['X-CSRF-TOKEN'], 'test')
            const props = JSON.parse(JSON.parse(options.body).draft_props)
            if (changedBody) props.content.blocks[0].text = '被截断'
            stored = { id: 78, user_id: 37, draft_props: props }
            return Response.json(stored)
          }
          return Response.json(stored)
        },
      })
    },
  }
  const douban = new Douban(editor, async () => true, () => assert.fail('unexpected public request'))
  assert.deepEqual(await douban.account(), { id: '37', name: '测试账号' })
  const article = { title: '文章标题', html: 'raw', images: ['local'] }
  const convert = (_html, [photo]) => ({
    blocks: [
      { type: 'unstyled', text: '第一段', entityRanges: [] },
      { type: 'atomic', text: ' ', entityRanges: [{ key: 0 }] },
    ],
    entityMap: { 0: { type: 'IMAGE', data: photo } },
  })
  const save = (id) => douban.saveDraft('37', article, id, async (draftId) => { checkpoints.push(draftId) },
    async () => new Blob(['png'], { type: 'image/png' }), () => {}, convert)
  const first = await save()
  const next = await save(first.id)
  assert.equal(first.id, '78')
  assert.equal(first.fingerprint, next.fingerprint)
  assert.deepEqual(checkpoints, ['78', '78'])
  assert.deepEqual(requests.filter(([method, path]) => method === 'POST' && path.includes('/dwarf')), [
    ['POST', '/rexxar/api/v2/dwarf/drafts'], ['POST', '/rexxar/api/v2/dwarf/78'],
  ])
  assert.match(doubanDraftUrl(first.id), /subtype=note&draft_id=78$/)
  await assert.rejects(douban.draft('99', first.id), /豆瓣账号/)
  changedBody = true
  await assert.rejects(save(first.id), /标题、正文或图片/)
  assert.equal(checkpoints.at(-1), '78')
  const writes = checkpoints.length
  failedUpload = true
  await assert.rejects(save(first.id), /未确认第 1 张图片/)
  assert.equal(checkpoints.length, writes)
})

test('matches the Douban submission to an anonymous public diary and propagates interruption', async () => {
  const owner = '37'
  const draft = { title: '标题', content: { blocks: [{ type: 'unstyled', text: '正文', entityRanges: [] }], entityMap: {} },
    image_ids: [], subtype: 'note' }
  const published = { id: '812', url: 'https://www.douban.com/topic/812/?track=1',
    subtype: 'note', author: { id: owner }, is_private: false, content: '<p>正文</p>',
    title: draft.title, create_time: '2026-11-26 19:02:01' }
  let reply = { status: 200, data: published }
  const douban = new Douban({ executeJavaScript: async () => {
    if (reply instanceof Error) throw reply
    return reply
  } }, async () => true, async (url, init) => {
    assert.equal(url, 'https://m.douban.com/rexxar/api/v2/group/topic/812')
    assert.equal(init.credentials, 'omit')
    return Response.json(published)
  })
  const url = 'https://www.douban.com/topic/812/'
  assert.equal(doubanArticleUrl(published.url), url)
  assert.equal(doubanArticleUrl('https://other.example/topic/812/'), undefined)
  assert.deepEqual(await douban.publish(owner, draft), { url })
  reply = { status: 200, data: { ...published, label: '内容审核中' } }
  assert.deepEqual(await douban.publish(owner, draft), { url, audit: 'reviewing' })
  assert.equal(await douban.publicArticle(url, owner, {
    startedAt: '2026-11-26T11:02:00Z', fingerprint: doubanDraftFingerprint(draft),
    evidence: async () => JSON.stringify(['正文']),
  }), true)
  assert.equal(await douban.publicArticle(url, '99'), false)
  published.is_private = true
  assert.equal(await douban.publicArticle(url, owner), false)
  reply = { status: 403, data: { code: 1078, localized_message: '需要验证' } }
  assert.deepEqual(await douban.publish(owner, draft), { saved: true })
  reply = new Error('connection reset')
  await assert.rejects(douban.publish(owner, draft), /connection reset/)
  const run = { platform: 'douban', draftId: '78', state: 'publish-uncertain', doubanCandidateUrl: url, manualHandoff: true }
  assert.equal(blockingPublication([run], 'douban'), run)
  assert.equal(canOpenDraft(run, [run]), false)
})

test('reads Jianshu account state without treating invalid pages as signed out', async () => {
  const page = (data) => new Response(
    `<script type="application/json" data-name="page-data">${JSON.stringify(data)}</script>`,
  )
  const signedOut = await checkJianshuAccount(async (url, init) => {
    assert.equal(url, jianshuHome)
    assert.equal(init.credentials, 'include')
    assert.equal(init.cache, 'no-store')
    assert.equal(init.redirect, 'manual')
    return page({ user_signed_in: false })
  })
  assert.equal(signedOut, null)
  assert.deepEqual(await checkJianshuAccount(async () =>
    page({ user_signed_in: true, current_user: { id: 123, nickname: '测试账号' } })),
  { id: '123', name: '测试账号' })
  await assert.rejects(checkJianshuAccount(async () => page({ user_signed_in: true })), /无法识别|未返回可识别/)
  await assert.rejects(checkJianshuAccount(async () => new Response('<html>验证码</html>')), /未返回可识别/)
  await assert.rejects(checkJianshuAccount(async () => new Response(null, { status: 403 })), /HTTP 403/)
})

test('reuses a Jianshu draft after save failure and uploads each WeChat image once per attempt', async () => {
  const image = 'https://mmbiz.qpic.cn/example'
  const article = {
    title: '测试文章',
    html: '<h2>标题</h2><img data-relay-image="0"><img data-relay-image="1">',
    images: [image, image],
  }
  const note = { id: 23, notebook_id: 12, note_type: 2, autosave_control: 0, shared: false }
  let created = 0
  let uploads = 0
  let updates = 0
  let draft
  let savedContent = ''
  const site = new Jianshu(async (url, init) => {
    const { pathname, searchParams } = new URL(url)
    if (pathname === '/author/current_user') return Response.json({ id: 5 })
    if (pathname === '/author/notebooks') return Response.json([{ id: 12 }, { id: 13 }])
    if (pathname === '/upload_images/token.json') {
      assert.equal(searchParams.get('filename'), 'image-1.png')
      return Response.json({ key: 'upload_images/example.png', token: 'upload-token' })
    }
    if (url === 'https://upload.qiniup.com') {
      uploads++
      assert.equal(init.credentials, 'omit')
      assert.equal(init.body.get('file').name, 'image-1.png')
      assert.equal(await init.body.get('file').text(), 'local image')
      assert.equal(init.body.get('token'), 'upload-token')
      return Response.json({ url: '//upload-images.jianshu.io/upload_images/example.png' })
    }
    if (pathname === '/author/notes') {
      created++
      assert.equal(init.method, 'POST')
      assert.deepEqual(JSON.parse(init.body), { notebook_id: 12, title: article.title, at_bottom: false })
      return Response.json(note)
    }
    if (pathname === '/author/notebooks/12/notes') {
      assert.equal(searchParams.get('nid'), '23')
      return Response.json([note])
    }
    if (pathname === '/author/notes/23/content') return Response.json({ content: savedContent })
    if (pathname === '/author/notes/23') {
      updates++
      assert.deepEqual(draft, { id: '23', notebookId: '12' })
      assert.equal(init.method, 'PUT')
      const { id, content, autosave_control } = JSON.parse(init.body)
      assert.equal(id, '23')
      assert.equal(autosave_control, note.autosave_control + 1)
      assert.equal(content, note.note_type === 2 ? '## 标题\n图片' :
        '<h2>标题</h2>' + '<div class="image-package"><img src="https://upload-images.jianshu.io/upload_images/example.png"><div class="image-caption"></div></div>'.repeat(2))
      if (updates === 1) return Response.json({ error: '保存冲突' }, { status: 409 })
      if (updates !== 2) savedContent = note.note_type === 1 ? `<section>${content}</section>` : content
      return Response.json({ content_updated_at: 'now' })
    }
    assert.fail(url)
  })
  const save = () => site.saveDraft('5', article, draft, async (ref) => { draft = ref }, async (url) => {
    assert.equal(url, image)
    return new Blob(['local image'], { type: 'image/png' })
  }, (index, total) => assert.deepEqual([index, total], [1, 1]), {
    toMarkdown: async (html, urls) => {
      assert.equal(note.note_type, 2)
      assert.equal(html, article.html)
      assert.deepEqual(urls, Array(2).fill('https://upload-images.jianshu.io/upload_images/example.png'))
      return '## 标题\n图片'
    },
    sameRichText: async (expected, stored) => {
      assert.equal(note.note_type, 1)
      assert.notEqual(stored, expected)
      return stored === `<section>${expected}</section>`
    },
  })
  await assert.rejects(save(), /HTTP 409/)
  note.autosave_control = 1
  await assert.rejects(save(), /正文尚未保存成功/)
  assert.deepEqual(await save(), draft)
  note.note_type = 1
  assert.deepEqual(await save(), draft)
  assert.deepEqual([created, uploads, updates], [1, 4, 4])
  assert.equal(jianshuDraftUrl(draft), 'https://www.jianshu.com/writer#/notebooks/12/notes/23')
})

test('checks the exact Jianshu draft after an ambiguous submission and skips a second submission', async () => {
  const draft = { id: '23', notebookId: '12' }
  const note = { id: 23, shared: false, slug: '012345abcdef' }
  const url = 'https://www.jianshu.com/p/012345abcdef'
  let submit = 0
  let owner = 5
  let reject = false
  let content = '<p><br></p>'
  const site = new Jianshu(async (url, init) => {
    const { pathname } = new URL(url)
    if (pathname === '/author/current_user') return Response.json({ id: owner })
    if (pathname === '/author/notebooks/12/notes') return Response.json([{ id: 24, shared: true, slug: 'aaaaaaaaaaaa' }, note])
    if (pathname === '/author/notes/23/content') return Response.json({ content })
    if (pathname === '/author/notes/23/publicize') {
      assert.equal(init.method, 'POST')
      assert.deepEqual(JSON.parse(init.body), {})
      submit++
      if (reject) return Response.json({ error: '请完成实名认证' }, { status: 422 })
      throw new Error('连接中断')
    }
    assert.fail(url)
  })
  owner = 6
  assert.deepEqual(await site.publish('5', draft), { saved: true })
  assert.equal(submit, 0)
  owner = 5
  assert.deepEqual(await site.publication('5', draft), { needsContent: true })
  assert.deepEqual(await site.publish('5', draft), { needsContent: true })
  assert.equal(submit, 0)
  content = '<p>正文</p>'
  reject = true
  assert.deepEqual(await site.publish('5', draft), { saved: true })
  reject = false
  assert.deepEqual(await site.publish('5', draft), { saved: false })
  assert.deepEqual(await site.publication('5', draft), { needsContent: false })
  note.shared = true
  assert.deepEqual(await site.publication('5', draft), { url })
  assert.deepEqual(await site.publish('5', draft), { url })
  assert.equal(submit, 2)
  assert.equal(jianshuArticleUrl(url + '?v=1'), url)
  assert.equal(jianshuArticleUrl('https://example.org/p/012345abcdef'), undefined)
  const run = { platform: 'jianshu', draftId: draft.id, jianshuNotebookId: draft.notebookId, state: 'publish-uncertain' }
  assert.equal(canOpenDraft(run, [run]), true)
  assert.equal(blockingPublication([run], 'jianshu'), run)
})

test('publishes only eligible platforms, keeps going after failures, and includes a cleared platform on retry', async () => {
  const published = { id: 'wb', platform: 'weibo', owner: 'original', draftId: '9', state: 'published' }
  const relatedFailure = { ...published, id: 'wb-failed', state: 'failed' }
  const zhihuFailure = { id: 'zh-failed', platform: 'zhihu', state: 'failed' }
  const task = { importState: 'ready', article: {}, runs: [relatedFailure, zhihuFailure, published] }
  const attempts = []
  const batch = (publish) => publishMissingPlatforms(() => task, async (current, platform) => {
    attempts.push(platform)
    return publish(current, platform)
  })
  const states = (outcomes) => outcomes.map(({ state }) => state)

  assert.equal(blockingPublication(task.runs, 'weibo'), published)
  assert.deepEqual(states(await batch(() => ({ loginRequired: true }))), ['login-required', 'already-published', 'login-required', 'login-required', 'login-required', 'login-required', 'login-required', 'login-required', 'login-required'])
  assert.deepEqual(attempts, ['zhihu', 'juejin', 'jianshu', 'douban', 'bilibili', 'segmentfault', 'sspai', '51cto'])

  task.runs = clearPublishedRun(task.runs, published)
  assert.deepEqual(task.runs, [zhihuFailure])
  attempts.length = 0
  const retried = await batch((_task, platform) => {
    if (platform === 'zhihu') throw new Error('连接失败')
    if (platform === 'juejin') return { saved: true, publishNotice: '请补齐分类和标签。' }
    return { published: true }
  })
  assert.deepEqual(states(retried), ['failed', 'published', 'saved', 'published', 'published', 'published', 'published', 'published', 'published'])
  assert.equal(retried[0].detail, '连接失败')
  assert.deepEqual(attempts, ['zhihu', 'weibo', 'juejin', 'jianshu', 'douban', 'bilibili', 'segmentfault', 'sspai', '51cto'])

  task.runs = [{ ...zhihuFailure, state: 'publish-uncertain' }, published]
  attempts.length = 0
  task.runs.push({ platform: 'juejin', state: 'publish-uncertain' })
  task.runs.push({ platform: 'jianshu', state: 'publish-uncertain' })
  task.runs.push({ platform: 'douban', state: 'publish-uncertain' })
  task.runs.push({ platform: 'bilibili', state: 'publish-uncertain', bilibiliAudit: 'reviewing' })
  task.runs.push({ platform: 'segmentfault', state: 'publish-uncertain', segmentfaultAudit: 'reviewing' })
  task.runs.push({ platform: 'sspai', state: 'publish-uncertain', sspaiAudit: 'reviewing' })
  task.runs.push({ platform: '51cto', state: 'publish-uncertain', cto51Audit: 'reviewing' })
  assert.deepEqual(states(await batch(() => assert.fail('unexpected publication'))),
    ['needs-check', 'already-published', 'needs-check', 'needs-check', 'needs-check', 'reviewing', 'reviewing', 'reviewing', 'reviewing'])
  assert.deepEqual(attempts, [])
})

test('persists enabled platforms and includes only those platforms in batch publication', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'article-relay-platforms-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = await TaskStore.open(root)
  const defaultPlatforms = ['zhihu', 'weibo', 'juejin', 'douban', 'bilibili']
  assert.deepEqual(await store.enabledPlatforms(), defaultPlatforms)
  assert.deepEqual(await store.saveEnabledPlatforms(['51cto', 'jianshu', 'weibo']), ['weibo', 'jianshu', '51cto'])
  await assert.rejects(store.saveEnabledPlatforms([]), /至少选择一个/)
  await assert.rejects(store.saveEnabledPlatforms(['weibo', 'unknown']), /不支持/)
  const reopened = await TaskStore.open(root)
  const enabled = await reopened.enabledPlatforms()
  assert.deepEqual(enabled, ['weibo', 'jianshu', '51cto'])

  const task = { importState: 'ready', article: {}, runs: [{ platform: 'weibo', state: 'published' }] }
  const attempts = []
  const outcomes = await publishMissingPlatforms(() => task, async (_task, platform) => {
    attempts.push(platform)
    return { published: true }
  }, enabled)
  assert.deepEqual(attempts, ['jianshu', '51cto'])
  assert.deepEqual(outcomes.map(({ platform, state }) => [platform, state]), [
    ['weibo', 'already-published'], ['jianshu', 'published'], ['51cto', 'published'],
  ])
  assert.deepEqual(await store.saveEnabledPlatforms(['51cto']), ['51cto'])
  assert.deepEqual(await reopened.enabledPlatforms(), ['51cto'])
  task.runs.push({ platform: '51cto', state: 'published' })
  assert.deepEqual(await publishMissingPlatforms(() => task, async () => assert.fail('unexpected publication'), ['51cto']),
    [{ platform: '51cto', state: 'already-published' }])

  const settings = join(root, 'publication-platforms.json')
  await writeFile(settings, JSON.stringify(['jianshu', 'retired-platform']))
  assert.deepEqual(await reopened.enabledPlatforms(), ['jianshu'])
  await writeFile(settings, JSON.stringify(['retired-platform']))
  assert.deepEqual(await reopened.enabledPlatforms(), defaultPlatforms)
})

test('checks the Juejin account and reuses only its own draft with the saved publishing fields', async () => {
  const id = '7325611798135062578'
  const owner = '254742430764728'
  let account = null
  const draft = { id, user_id: owner, article_id: '0', category_id: '123', tag_ids: ['456'], brief_content: '原来的摘要' }
  const changed = []
  const requests = []
  const juejin = new Juejin(async (input, init) => {
    const url = new URL(input)
    assert.equal(url.origin, 'https://api.juejin.cn')
    assert.equal(url.searchParams.get('aid'), '2608')
    assert.equal(init.credentials, 'include')
    if (url.pathname.endsWith('/user/get')) return Response.json({ err_no: 0, data: account })
    const body = JSON.parse(init.body)
    requests.push([url.pathname, body])
    if (url.pathname.endsWith('/detail')) return Response.json({ err_no: 0, data: draft })
    if (url.pathname.endsWith('/update')) return Response.json({ err_no: 0, data: null })
    if (url.pathname.endsWith('/create')) return Response.json({ err_no: 0, data: { id, user_id: owner } })
    assert.fail(`Unexpected URL ${url}`)
  })
  assert.equal(await juejin.account(), null)
  account = { user_id: owner, user_name: '测试作者' }
  assert.equal((await juejin.account()).name, '测试作者')
  const content = { markdown: '## 正文', summary: '摘要', images: [] }
  const remember = async (next) => changed.push(next)
  assert.equal(await juejin.saveDraft(owner, '标题', content, undefined, remember), id)
  assert.deepEqual(changed, [id])
  assert.equal(requests[0][1].category_id, '0')
  assert.deepEqual(requests[0][1].tag_ids, [])
  assert.equal(await juejin.saveDraft(owner, '标题', content, id, remember), id)
  assert.equal(requests[2][1].id, id)
  assert.equal(requests[2][1].mark_content, content.markdown)
  assert.equal(requests[2][1].brief_content, '原来的摘要')
  assert.deepEqual(requests[2][1].tag_ids, ['456'])
  await assert.rejects(juejin.saveDraft('987', '标题', content, id, remember), /无法核对/)
  assert.equal(requests.length, 4)
})

test('loads and validates Juejin defaults and saves them with a new draft', async () => {
  const id = '7325611798135062578'
  const owner = '254742430764728'
  const category = { id: '6809637767543259144', name: '前端' }
  const tag = { id: '6809640408797167623', name: 'JavaScript' }
  const changed = []
  const juejin = new Juejin(async (input, init) => {
    const path = new URL(input).pathname
    if (path.endsWith('/user/get')) return Response.json({ err_no: 0, data: { user_id: owner, can_tag_cnt: 1 } })
    if (path.endsWith('/query_category_list')) return Response.json({ err_no: 0, data: [
      { category: { category_id: category.id, category_name: category.name } },
    ] })
    if (path.endsWith('/query_tag_list')) {
      assert.deepEqual(JSON.parse(init.body), { cursor: '0', key_word: tag.name, limit: 20, sort_type: 1 })
      return Response.json({ err_no: 0, data: [{ tag: { tag_id: tag.id, tag_name: tag.name } }] })
    }
    assert.ok(path.endsWith('/create'))
    const body = JSON.parse(init.body)
    assert.equal(body.category_id, category.id)
    assert.deepEqual(body.tag_ids, [tag.id])
    assert.equal(body.brief_content, '正文摘要')
    return Response.json({ err_no: 0, data: { id, user_id: owner } })
  })
  const defaults = await juejin.validateDefaults({ category, tags: [tag] }, (await juejin.account()).tagLimit)
  assert.deepEqual(defaults, { category, tags: [tag] })
  await assert.rejects(juejin.validateDefaults({ category, tags: [tag] }, 0), /无法添加标签/)
  await assert.rejects(juejin.validateDefaults({ category, tags: [{ ...tag, id: '456' }] }, 1), /已失效/)
  assert.equal(parseJuejinDefaults({ category, tags: [tag, tag] }), undefined)
  assert.equal(await juejin.saveDraft(owner, '标题', { markdown: '正文', summary: '正文摘要', images: [] }, undefined,
    async (next) => changed.push(next), defaults), id)
  assert.deepEqual(changed, [id])
})

test('isolates Juejin defaults by account and retains them across restarts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'article-relay-juejin-defaults-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const first = { category: { id: '11', name: '前端' }, tags: [{ id: '12', name: 'JavaScript' }] }
  const second = { category: { id: '21', name: '后端' }, tags: [{ id: '22', name: 'Java' }] }
  const store = await TaskStore.open(root)
  assert.equal(await store.juejinDefaults('1'), undefined)
  await store.saveJuejinDefaults('1', first)
  await store.saveJuejinDefaults('2', second)
  const reopened = await TaskStore.open(root)
  assert.deepEqual(await reopened.juejinDefaults('1'), first)
  assert.deepEqual(await reopened.juejinDefaults('2'), second)
  assert.equal(await reopened.juejinDefaults('3'), undefined)
})

test('reads native Juejin draft details only for the expected owner', async () => {
  let draftOwner = '123'
  const juejin = new Juejin(async (input, init) => {
    const path = new URL(input).pathname
    assert.ok(path.endsWith('/detail'))
    assert.deepEqual(JSON.parse(init.body), { draft_id: '456' })
    return Response.json({ err_no: 0, data: {
      article_draft: { id: '456', article_id: '0', mark_content: '正文' }, author_user_info: { user_id: draftOwner },
      category: { category: { category_id: '789' } }, tags: [{ tag_id: '321' }],
    } })
  })
  const draft = await juejin.draft('456', '123')
  assert.equal(draft.category_id, '789')
  assert.deepEqual(draft.tag_ids, ['321'])
  draftOwner = '999'
  await assert.rejects(juejin.draft('456', '123'), /无法核对/)
})

test('clears all local Juejin publication attempts while preserving the task, other platforms and other tasks', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'article-relay-juejin-history-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = await TaskStore.open(root)
  const task = await store.findOrCreate('https://mp.weixin.qq.com/s/juejin-history')
  const other = await store.findOrCreate('https://mp.weixin.qq.com/s/another-article')
  const attempt = { id: 'pending', platform: 'juejin', owner: '123', account: '掘金账号', startedAt: new Date().toISOString(),
    state: 'publish-uncertain', draftId: '456', articleId: '789' }
  const history = [attempt, { ...attempt, id: 'saved', state: 'saved', owner: '999' }, { ...attempt, id: 'failed', state: 'failed' }]
  const otherPlatform = { ...attempt, id: 'weibo', platform: 'weibo', state: 'published' }
  const article = { title: '原文', html: '<p>正文</p>', images: [], sourceUrl: task.sourceUrl }
  await store.update(task.id, { article, runs: [...history, otherPlatform] })
  await store.update(other.id, { runs: [attempt] })

  await assert.rejects(store.clearJuejinPublicationHistory(task.id, 'weibo'), /无法清理/)
  await store.update(task.id, { runs: [...history, otherPlatform, { ...attempt, id: 'published', state: 'published' }] })
  await assert.rejects(store.clearJuejinPublicationHistory(task.id, 'pending'), /无法清理/)
  await store.update(task.id, { runs: [...history, otherPlatform] })
  await store.clearJuejinPublicationHistory(task.id, 'pending')
  const reopened = await TaskStore.open(root)
  assert.deepEqual(reopened.get(task.id).runs, [otherPlatform])
  assert.deepEqual(reopened.get(task.id).article, article)
  assert.deepEqual(reopened.get(other.id).runs, [attempt])
})

test('requires a publicly accessible Juejin article with the exact draft and article identifiers', async () => {
  const id = '7099412338641469453'
  const draftId = '7099392333216481311'
  const url = `https://juejin.cn/post/${id}`
  assert.equal(juejinArticleId(`${url}?utm_source=relay`), id)
  assert.equal(juejinArticleId(`https://juejin.cn/spost/${id}`), undefined)
  assert.equal(juejinArticleId(`https://juejin.cn.example.com/post/${id}`), undefined)
  let html = `<article class="article" data-entry-id="${id}" data-draft-id="${draftId}">正文</article>`
  const juejin = new Juejin(async (address, options) => {
    assert.equal(address, url)
    assert.equal(options.credentials, 'omit')
    assert.equal(options.redirect, 'error')
    return { ok: true, url: '', text: async () => html }
  })
  assert.equal(await juejin.publicArticle(id, draftId), true)
  assert.equal(await juejin.publicArticle(id, '999'), false)
  html = `<p>审核中</p><article data-entry-id="${id}"></article>`
  assert.equal(await juejin.publicArticle(id, draftId), false)
})

test('uploads each distinct Juejin image through ImageX and passes the native image references to the draft', async () => {
  const uri = 'tos-cn-i-73owjymdk6/test-picture'
  const cdn = `https://p3-juejin.byteimg.com/${uri}~tplv-73owjymdk6-image.image`
  const stages = []
  const progress = []
  let reads = 0
  const juejin = new Juejin(async (input, init) => {
    const url = new URL(input)
    if (url.hostname === 'api.juejin.cn') {
      assert.equal(init.credentials, 'include')
      if (url.pathname.endsWith('/gen_token')) {
        stages.push('token')
        return Response.json({ err_no: 0, data: { token: {
          AccessKeyId: 'test-id', SecretAccessKey: 'test-secret', SessionToken: 'test-token',
        } } })
      }
      assert.equal(url.searchParams.get('uri'), uri)
      stages.push('image-url')
      return Response.json({ err_no: 0, data: { main_url: cdn } })
    }
    assert.equal(init.credentials, 'omit')
    assert.equal(init.redirect, 'error')
    if (url.hostname === 'imagex.bytedanceapi.com') {
      assert.match(init.headers.Authorization, /^AWS4-HMAC-SHA256 Credential=test-id\//)
      if (url.searchParams.get('Action') === 'ApplyImageUpload') {
        stages.push('apply')
        return Response.json({ Result: { UploadAddress: {
          SessionKey: Buffer.from(JSON.stringify({ uploadHost: 'https://unsupported.example' })).toString('base64'),
          UploadHosts: ['tos-lq-x.bytedancevod.com'],
          StoreInfos: [{ StoreUri: uri, Auth: 'transfer-token' }],
        } } })
      }
      stages.push('commit')
      assert.equal(init.method, 'POST')
      return Response.json({ Result: { Results: [{ UriStatus: 2000 }] } })
    }
    stages.push('upload')
    assert.equal(url.href, `https://tos-lq-x.bytedancevod.com/${uri}`)
    assert.equal(init.method, 'POST')
    assert.equal(init.headers.Authorization, 'transfer-token')
    assert.equal(init.headers['Content-CRC32'], 'cbf43926')
    assert.equal(Buffer.from(init.body).toString(), '123456789')
    return new Response(null, { status: 200 })
  })
  const content = await juejin.prepareContent({ html: '导入正文', images: ['local-a', 'local-a'] }, async () => {
    reads++
    return new Blob(['123456789'], { type: 'image/png' })
  }, (completed, total) => progress.push([completed, total]), async (html, images) => {
    assert.equal(html, '导入正文')
    assert.deepEqual(images, [uri, uri])
    return { markdown: `![](${uri})`, summary: '导入正文' }
  })
  assert.equal(reads, 1)
  assert.deepEqual(progress, [[0, 1], [1, 1]])
  assert.deepEqual(stages, ['token', 'apply', 'upload', 'commit', 'image-url'])
  assert.deepEqual(content.images, [{ pic_uri: uri, pic_url: cdn }])
})

test('uses the first ImageX upload host across domain families and rejects malformed destinations', async () => {
  const api = async () => ({ token: { AccessKeyId: 'test-id', SecretAccessKey: 'test-secret', SessionToken: 'test-token' } })
  const uri = 'tos-cn-i-73owjymdk6/test-picture'
  const cases = [
    { hosts: ['https://tos-lf-x-tob.bytecdn.cn/'], expected: `https://tos-lf-x-tob.bytecdn.cn/${uri}` },
    { hosts: ['https://tos-d-x-lf.douyin.com', 'tos-d-x-hl.snssdk.com'],
      expected: `https://tos-d-x-lf.douyin.com/${uri}` },
    { hosts: ['tos-lq-x.bytedancevod.com'], expected: `https://tos-lq-x.bytedancevod.com/${uri}` },
    { hosts: ['upload-test.net'], expected: `https://upload-test.net/${uri}` },
    ...[undefined, [], ['https://user@upload-test.net'], ['http://upload-test.net'], ['upload-test.net:8080'],
      ['upload-test.net/redirect'], ['upload-test.net?token=private'], ['127.0.0.1'], ['[::1]'], ['app.localhost'],
      ['unsupported.example', 'tos-d-x-hl.snssdk.com']].map((hosts) => ({ hosts })),
  ]
  const sessionKey = Buffer.from(JSON.stringify({ uploadHost: 'tos-d-x-hl.snssdk.com' })).toString('base64')
  for (const { hosts, expected } of cases) {
    const calls = []
    const request = async (input, init) => {
      calls.push(input)
      if (calls.length === 1) return Response.json({ Result: { UploadAddress: {
        UploadHosts: hosts, SessionKey: sessionKey, StoreInfos: [{ StoreUri: uri, Auth: 'transfer-token' }],
      } } })
      assert.equal(input, expected)
      assert.equal(init.redirect, 'error')
      return new Response(null, { status: 500 })
    }
    await assert.rejects(uploadJuejinImage(api, request, new Blob(['test'])),
      expected ? /图片上传失败（HTTP 500）/ : /ImageX 未返回有效的 HTTPS 上传主机/)
    assert.equal(calls.length, expected ? 2 : 1)
  }
})

test('uses different ImageX upload hosts per image and leaves an invalid fourth image unconfirmed', async () => {
  const progress = []
  const hosts = ['tos-d-x-hl.snssdk.com', 'tos-d-x-lf.douyin.com', 'tos-lq-x.bytedancevod.com', '127.0.0.1']
  const uploadedHosts = []
  let image = 0
  const juejin = new Juejin(async (input) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/gen_token')) {
      image++
      return Response.json({ err_no: 0, data: { token: {
        AccessKeyId: 'test-id', SecretAccessKey: 'test-secret', SessionToken: 'test-token',
      } } })
    }
    if (url.searchParams.get('Action') === 'ApplyImageUpload') {
      return Response.json({ Result: { UploadAddress: {
        SessionKey: 'opaque', UploadHosts: [hosts[image - 1]],
        StoreInfos: [{ StoreUri: `tos-cn-i-73owjymdk6/test-${image}`, Auth: 'transfer-token' }],
      } } })
    }
    assert.ok(image < 4)
    if (url.searchParams.get('Action') === 'CommitImageUpload') {
      return Response.json({ Result: { Results: [{ UriStatus: 2000 }] } })
    }
    if (url.pathname.endsWith('/get_img_url')) {
      return Response.json({ err_no: 0, data: { main_url: `https://p3-juejin.byteimg.com/tos-cn-i-73owjymdk6/test-${image}` } })
    }
    uploadedHosts.push(url.hostname)
    return new Response(null, { status: 200 })
  })
  await assert.rejects(juejin.prepareContent({ html: '', images: ['1', '2', '3', '4'] }, async () => new Blob(['test']),
    (completed, total) => progress.push([completed, total]), async () => assert.fail('正文转换应在全部图片确认后开始')),
  /第 4\/4 张图片失败，已确认 3 张.*ImageX 未返回有效的 HTTPS 上传主机/)
  assert.deepEqual(progress, [[0, 4], [1, 4], [2, 4], [3, 4]])
  assert.deepEqual(uploadedHosts, hosts.slice(0, 3))
})

test('matches Juejin creator history by draft identifier and reports the audit status', async () => {
  const owner = '123456'
  const juejin = new Juejin(async (input) => {
    const path = new URL(input).pathname
    if (path.endsWith('/user/get')) return Response.json({ err_no: 0, data: { user_id: owner } })
    if (path.endsWith('/detail')) return Response.json({ err_no: 0, data: { id: '111', user_id: owner, article_id: '0' } })
    assert.ok(path.endsWith('/list_by_user'))
    return Response.json({ err_no: 0, data: [
      { article_info: { article_id: '999', draft_id: '222', audit_status: 2 } },
      { article_info: { article_id: '333', draft_id: '111', audit_status: 1 } },
    ] })
  })
  assert.deepEqual(await juejin.findArticle('111', owner), { id: '333', status: '审核中', audit: 'reviewing' })
})

test('extracts a Juejin publish error only from the current draft and keeps only safe diagnostics', async () => {
  const debuggerClient = new EventEmitter()
  let attached = false
  const inspected = []
  Object.assign(debuggerClient, {
    isAttached: () => attached,
    attach: () => { attached = true },
    detach: () => { attached = false },
    async sendCommand(method, params) {
      if (method === 'Network.enable') return {}
      assert.equal(method, 'Network.getResponseBody')
      inspected.push(params.requestId)
      return { base64Encoded: true, body: Buffer.from(JSON.stringify({
        err_no: 123, err_msg: '发布受限 https://example.com/?token=hidden cookie=secret', data: { content: '隐藏正文' },
      })).toString('base64') }
    },
  })
  const url = 'https://api.juejin.cn/content_api/v1/article/publish?aid=2608'
  const observer = monitorJuejinPublishResponse(debuggerClient, '456')
  await observer.start()
  const emit = (method, args) => debuggerClient.emit('message', {}, `Network.${method}`, args)
  for (const [requestId, method, address, draftId] of [
    ['other-draft', 'POST', url, '999'], ['preflight', 'OPTIONS', url, '456'],
    ['other-host', 'POST', url.replace('api.juejin.cn', 'api.juejin.cn.example.org'), '456'], ['publish', 'POST', url, '456'],
  ]) {
    emit('requestWillBeSent', { requestId, request: { url: address, method, postData: JSON.stringify({ draft_id: draftId }) } })
    emit('responseReceived', { requestId, response: { url: address, status: 200 } })
    emit('loadingFinished', { requestId })
  }
  await Promise.resolve()
  observer.close()
  assert.deepEqual(inspected, ['publish'])
  const diagnostic = observer.diagnostic()
  assert.equal(diagnostic.rejected, true)
  assert.match(diagnostic.notice, /HTTP 200，业务码 123.*发布受限 〔链接〕 〔凭证〕/)
  assert.doesNotMatch(diagnostic.notice, /hidden|secret|隐藏正文/)
  assert.equal(debuggerClient.listenerCount('message'), 0)
  assert.equal(attached, false)
})

test('distinguishes a verified Juejin review preview, an explicit rejection, and a public article', async () => {
  const draft = '111'
  const article = '222'
  const owner = '333'
  const markup = `<article data-entry-id="${article}" data-draft-id="${draft}">正文</article>`
  let auditStatus
  let preview = markup
  let publicStatus = 404
  let previewReads = 0
  const juejin = new Juejin(async (input, init) => {
    const path = new URL(input).pathname
    if (path === `/post/${article}`) {
      assert.equal(init.credentials, 'omit')
      return new Response(markup, { status: publicStatus })
    }
    if (path === `/spost/${article}`) {
      assert.equal(init.credentials, 'include')
      assert.equal(init.redirect, 'error')
      previewReads++
      return new Response(preview)
    }
    if (path.endsWith('/user/get')) return Response.json({ err_no: 0, data: { user_id: owner } })
    if (path.endsWith('/detail')) return Response.json({ err_no: 0, data: { id: draft, user_id: owner, article_id: article } })
    assert.ok(path.endsWith('/list_by_user'))
    return Response.json({ err_no: 0, data: auditStatus === undefined ? [] : [
      { article_info: { article_id: article, draft_id: draft, audit_status: auditStatus } },
    ] })
  })
  assert.deepEqual(await juejin.publicationStatus(draft, owner, article), { id: article, audit: 'reviewing', status: '审核中' })
  assert.equal(previewReads, 1)
  assert.deepEqual(await juejin.publicationStatus(draft, '987', article), {})
  assert.equal(previewReads, 1)
  preview = markup.replace(`data-draft-id="${draft}"`, 'data-draft-id="999"')
  assert.deepEqual(await juejin.publicationStatus(draft, owner), { id: article })
  auditStatus = -1
  assert.deepEqual(await juejin.publicationStatus(draft, owner, article), { id: article, audit: 'rejected', status: '审核未通过' })
  assert.equal(previewReads, 2)
  publicStatus = 200
  assert.deepEqual(await juejin.publicationStatus(draft, owner, article), { id: article, url: `https://juejin.cn/post/${article}` })
})

test('checks Juejin audits after 30 seconds and every minute until a manual check or window close', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const first = { taskId: 'task', runId: 'first' }
  const second = { taskId: 'task', runId: 'second' }
  const checked = []
  let finishSecond
  const monitor = monitorJuejinAudits(async (target) => {
    checked.push(target.runId)
    if (target === second) await new Promise((resolve) => { finishSecond = resolve })
  })
  monitor.sync([first])
  t.mock.timers.tick(29_999)
  assert.deepEqual(checked, [])
  t.mock.timers.tick(1)
  await Promise.resolve()
  assert.deepEqual(checked, ['first'])
  monitor.sync([first, second])
  t.mock.timers.tick(30_000)
  assert.deepEqual(checked, ['first', 'second'])
  monitor.sync([first])
  finishSecond()
  await Promise.resolve()
  t.mock.timers.tick(30_000)
  await Promise.resolve()
  assert.deepEqual(checked, ['first', 'second', 'first'])
  monitor.close()
  monitor.sync([first, second])
  t.mock.timers.tick(120_000)
  assert.deepEqual(checked, ['first', 'second', 'first'])
})

test('keeps Juejin audit tracking disabled after reopening a manually checked record', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'article-relay-juejin-audit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = await TaskStore.open(root)
  const task = await store.findOrCreate('https://mp.weixin.qq.com/s/review')
  const run = { id: 'run', platform: 'juejin', owner: '123', account: '掘金账号', startedAt: new Date().toISOString(),
    draftId: '456', state: 'publish-uncertain', juejinAudit: 'reviewing' }
  assert.equal(canCheckJuejinAudit(run), true)
  assert.equal(blockingPublication([run], 'juejin'), run)
  assert.equal(canCheckJuejinAudit({ ...run, juejinAudit: 'rejected' }), false)
  assert.equal(canCheckJuejinAudit({ ...run, state: 'published' }), false)
  await store.update(task.id, { runs: [{ ...run, juejinAutoCheckStopped: true }] })
  const reopened = await TaskStore.open(root)
  const restored = reopened.get(task.id).runs[0]
  assert.equal(restored.juejinAutoCheckStopped, true)
  assert.equal(canCheckJuejinAudit(restored), false)
})

test('hides the draft action for submitted or published drafts, including older attempts', () => {
  const saved = { id: 'saved', platform: 'juejin', draftId: '456', state: 'saved' }
  const opened = { ...saved, id: 'current', state: 'publish-uncertain', manualHandoff: true }
  assert.equal(canOpenDraft(saved, [saved]), true)
  assert.equal(canOpenDraft(opened, [opened, saved]), true)
  const reviewing = { ...opened, articleId: '789', juejinAudit: 'reviewing' }
  assert.equal(canOpenDraft(reviewing, [reviewing, saved]), false)
  assert.equal(canOpenDraft(saved, [reviewing, saved]), false)
  const published = { ...reviewing, id: 'published', state: 'published', juejinAudit: undefined }
  assert.equal(canOpenDraft(opened, [published, opened]), false)
  assert.equal(canOpenDraft(opened, [{ ...published, draftId: '999' }, opened]), true)
  const task = { images: [], runs: [reviewing, saved] }
  assert.deepEqual(taskSummary(task).runs.map(({ canOpenDraft }) => canOpenDraft), [false, false])
})

test('clicks only the exact Juejin draft controls and treats losing the reply as an uncertain submission', async () => {
  const id = '7325611798135062578'
  const articleId = '7327100727163174950'
  const draft = juejinDraftUrl(id)
  const defaults = { category: { id: '456', name: '前端' }, tags: [{ id: '789', name: 'JavaScript' }] }
  for (const behavior of ['redirect', 'redirect-after-abort', 'published-route', 'unknown', 'unavailable', 'other-draft',
    'wrong-owner', 'wrong-title', 'missing-defaults', 'short-summary']) {
    let url = ''
    let opened = false
    let resultReads = 0
    const clicks = []
    const post = { id, title: behavior === 'wrong-title' ? '另一篇文章' : '标题', markdown: '## 正文',
      category: { id: '0' }, tags: [], brief_content: '摘要'.repeat(behavior === 'short-summary' ? 5 : 25) }
    const popup = { post, userId: behavior === 'wrong-owner' ? '999' : '123', isDraft: true, canPublish: true, tagLimit: 1,
      categoryList: [{ id: defaults.category.id, title: defaults.category.name }],
      handleTagsChange(tags) { post.tags = Array.from(tags, (tag) => ({ ...tag })) },
    }
    const controls = [false, true].filter((confirm) => !confirm || behavior !== 'unavailable').map((confirm) => ({
      textContent: confirm ? '确定并发布' : '发布', closest: () => confirm,
      getClientRects: () => confirm && !opened ? [] : [{}], getAttribute: () => null,
      click() {
        clicks.push(confirm)
        if (!confirm) { opened = true; return }
        assert.deepEqual(post.category, popup.categoryList[0])
        assert.deepEqual(post.tags, [{ id: '789', title: 'JavaScript' }])
        if (behavior === 'unknown') throw new Error('导航中断')
        url = behavior === 'published-route' ? 'https://juejin.cn/published/?source=editor' : `https://juejin.cn/spost/${articleId}`
        if (behavior === 'redirect-after-abort') throw new Error('导航中断')
      },
    }))
    const page = {
      async loadURL(address) { url = behavior === 'other-draft' ? juejinDraftUrl('123') : address },
      getURL() { return url },
      async executeJavaScript(script) {
        if (script.includes("sessionStorage.getItem('PUB_INFO')")) {
          if (resultReads++ === 0) throw new Error('结果页面正在加载')
          return articleId
        }
        assert.ok(script.includes(draft))
        return runInNewContext(script, {
          location: new URL(url), document: { querySelector: () => ({ __vue__: popup, querySelectorAll: () => controls }) },
        })
      },
    }
    const result = await publishJuejinDraft(page, id, { owner: '123', title: '标题',
      defaults: behavior === 'missing-defaults' ? undefined : defaults }, { waitMs: 240, resultWaitMs: 450 })
    const confirmed = ['redirect', 'redirect-after-abort', 'published-route'].includes(behavior)
    assert.equal(result.submitted, confirmed || behavior === 'unknown')
    assert.equal(result.articleId, confirmed ? articleId : undefined)
    assert.deepEqual(clicks, ['other-draft', 'wrong-owner', 'wrong-title'].includes(behavior) ? [] :
      confirmed || behavior === 'unknown' ? [false, true] : [false])
  }
})

test('accepts missing-article status only from the exact, non-redirected publication URL', async () => {
  const url = 'https://zhuanlan.zhihu.com/p/123456'
  const probe = (status, finalUrl = url, redirected = false) => publicationUrlStatus(async (address, options) => {
    assert.equal(address, url)
    assert.equal(options.redirect, 'manual')
    assert.equal(options.cache, 'no-store')
    return { status, url: finalUrl, redirected }
  }, url)
  assert.equal(await probe(404), 'missing')
  assert.equal(await probe(410), 'missing')
  for (const status of [200, 302, 401, 403, 429, 500]) assert.equal(await probe(status), 'unknown')
  assert.equal(await probe(404, 'https://www.zhihu.com/signin'), 'unknown')
  assert.equal(await probe(404, url, true), 'unknown')
  assert.equal(await publicationUrlStatus(async () => { throw new Error('超时') }, url), 'unknown')
})

test('allows only the observed HTTPS Weibo SSO callback paths', () => {
  for (const host of ['passport.weibo.cn', 'passport.sina.cn', 'passport.krcom.cn']) {
    assert.equal(isWeiboSsoCallback(new URL(`https://${host}/sso/crossdomain?action=logout`)), true)
  }
  for (const url of [
    'http://passport.weibo.cn/sso/crossdomain',
    'https://passport.weibo.cn/sso/other',
    'https://passport.weibo.cn.example.com/sso/crossdomain',
    'https://user@passport.weibo.cn/sso/crossdomain',
  ]) {
    assert.equal(isWeiboSsoCallback(new URL(url)), false)
  }
})

test('uploads local Weibo images once and records a replacement draft before saving', async () => {
  const source = 'https://mmbiz.qpic.cn/image'
  const uploads = []
  const drafts = []
  const saved = []
  const progress = []
  const adapter = new Weibo(async (address, init) => {
    assert.equal(init.credentials, 'include')
    const url = new URL(address)
    if (address === weiboEditor) {
      return new Response(String.raw`<script>var props = { config: JSON.parse('{"uid":"90","nick":"O\'Neil"}') };</script>`)
    }
    if (url.hostname === 'picupload.weibo.com') {
      uploads.push(await init.body.text())
      return Response.json({ data: { pics: { pic_1: { pid: 'aBc123' } } } })
    }
    assert.equal(url.searchParams.get('uid'), '90')
    assert.equal(init.headers['SN-REQID'], url.searchParams.get('_rid'))
    if (url.pathname.endsWith('/create')) return new Response('{"code":100000,"data":{"id":9876543210123456789}}')
    assert.ok(url.pathname.endsWith('/save'))
    const id = url.searchParams.get('id')
    if (id === '15') return new Response(null, { status: 404 })
    assert.deepEqual(drafts, [undefined, id])
    assert.equal(init.body.get('id'), id)
    saved.push(init.body)
    return Response.json({ code: '100000' })
  })
  assert.deepEqual(await adapter.account(), { id: '90', name: "O'Neil" })
  const article = { title: '图文', images: [source, source], html: '<p>图文</p><img data-relay-image="0"><img data-relay-image="1">' }
  const content = await adapter.prepareContent('90', article, async (url) => {
    assert.equal(url, source)
    return new Blob(['local original'], { type: 'image/jpeg' })
  }, (...args) => progress.push(args))
  assert.deepEqual(uploads, ['local original'])
  assert.deepEqual(progress, [[1, 1]])
  assert.equal(await adapter.saveDraft('90', article.title, content, '15', async (id) => drafts.push(id)), '9876543210123456789')
  assert.equal(saved[0].get('cover'), 'https://wx3.sinaimg.cn/large/aBc123.jpg')
  assert.equal(saved[0].get('content').match(/data-pid="aBc123"/g).length, 2)
  assert.equal(saved[0].get('status'), '0')

  const loggedOut = new Weibo(async () => new Response('<meta http-equiv="refresh" content="0; url=https://weibo.com/">'))
  assert.equal(await loggedOut.account(), null)
})

test('uses the exact Weibo draft ID and published status from the account history', async () => {
  const adapter = new Weibo(async (address, init) => {
    const url = new URL(address)
    assert.equal(url.origin, 'https://card.weibo.com')
    assert.equal(url.pathname, '/article/v5/aj/editor/draft/historylist')
    assert.equal(url.searchParams.get('uid'), '90')
    assert.equal(url.searchParams.get('allow_pay'), '1')
    assert.equal(init.credentials, 'include')
    assert.equal(init.method, undefined)
    assert.equal(init.headers['SN-REQID'], url.searchParams.get('_rid'))
    return Response.json({ code: 100000, data: { list: [
      { id: '4172993', title: '同名文章', updated: '2026-11-25 13:08:17', status: 1, error_code: 0 },
      { id: '4172994', title: '同名文章', status: 0, error_code: 0 },
      { id: '4172995', status: 1, error_code: 1 },
      { id: '4172996', status: 2, error_code: 0 },
    ] } })
  })
  assert.deepEqual(await adapter.publishedDrafts('90'), new Map([
    ['4172993', { title: '同名文章', updatedAt: Date.parse('2026-11-25T13:08:17+08:00') }],
  ]))
  assert.equal(weiboHistoryUrl('4172993'), `${weiboEditor}#/history/4172993`)
})

test('resolves published Weibo links without confusing same-title posts from different times or accounts', async () => {
  const title = '这种"自由"为什么还没被广泛接受？'
  const first = '2309405369125521719456'
  const second = '2309405369127853752547'
  const articleUrl = (id) => `https://weibo.com/ttarticle/p/show?id=${id}`
  const post = (id, time, owner = '90') => ({
    user: { idstr: owner },
    created_at: `Wed Nov 25 ${time} +0800 2026`,
    page_info: { object_type: 'article', page_id: id },
    url_struct: [{ url_title: title.replaceAll('"', '″'), page_id: id, long_url: articleUrl(id) }],
  })
  const adapter = new Weibo(async (address, init) => {
    const url = new URL(address)
    assert.equal(url.pathname, '/ajax/statuses/mymblog')
    assert.equal(url.searchParams.get('uid'), '90')
    assert.equal(init.credentials, 'include')
    if (url.searchParams.get('page') === '2') return new Response(null, { status: 503 })
    return Response.json({ ok: 1, data: { since_id: 'more', list: [
      post(first, '12:59:00'), post(second, '13:08:16'),
      post('2309405369127853752548', '13:08:16', '91'),
      { ...post('2309405369127853752549', '13:08:16'), retweeted_status: {} },
    ] } })
  })
  const drafts = new Map([
    ['15', { title, updatedAt: Date.parse('2026-11-25T12:59:01+08:00') }],
    ['16', { title, updatedAt: Date.parse('2026-11-25T13:08:17+08:00') }],
  ])
  const articles = await adapter.publishedArticles('90')
  assert.equal(articles.length, 2)
  assert.equal(findWeiboPublishedUrl('15', drafts, articles), articleUrl(first))
  assert.equal(findWeiboPublishedUrl('16', drafts, articles), articleUrl(second))
  drafts.set('17', { ...drafts.get('16') })
  assert.equal(findWeiboPublishedUrl('16', drafts, articles), undefined)
})

test('submits a Weibo draft only within its publish settings and confirms the public article separately', async (t) => {
  const draftId = '123'
  const articleUrl = 'https://weibo.com/ttarticle/p/show?id=2309404803154729631808'
  const title = '带"引号"的图文标题'
  const owner = '90'

  function editor({ articleAuthor = owner, settings = true, navigate = true, interrupted = false, history = false } = {}) {
    let url
    let settingsOpen = false
    let historyOpen = false
    const clicks = []
    const visible = { getClientRects: () => [1], closest: () => null, matches: () => false }
    const body = {}
    const button = (label, click) => ({
      ...visible, textContent: label, click: () => { clicks.push(label); click() },
    })
    const next = button('下一步', () => { settingsOpen = settings })
    const checkbox = {
      ...visible, checked: true, matches: (selector) => selector === 'input[type="checkbox"]',
      click() { this.checked = !this.checked },
    }
    const publish = button('发布', () => {
      assert.equal(checkbox.checked, false)
      if (navigate) url = articleUrl
      if (history) {
        settingsOpen = false
        historyOpen = true
        url = weiboHistoryUrl(draftId)
      }
    })
    const composer = { ...visible, value: `发布了头条文章：《${title}》` }
    const panel = {
      ...visible, parentElement: body, textContent: '关注@头条文章 第一时间获取官方通知',
      contains: (node) => [composer, publish].includes(node),
      querySelectorAll: () => [{ ...visible, textContent: '关注@头条文章', control: checkbox }],
    }
    publish.parentElement = panel
    const unrelated = button('发布', () => assert.fail('clicked an unrelated publish action'))
    const author = { pathname: `/u/${articleAuthor}` }
    return {
      clicks,
      loadURL: async (address) => { url = address },
      stop: () => {},
      executeJavaScriptInIsolatedWorld: async (_world, scripts) => {
        const result = runInNewContext(scripts[0].code, {
          URL,
          location: new URL(url),
          getComputedStyle: () => ({ visibility: 'visible' }),
          document: {
            body,
            querySelector: (selector) => selector === '[node-type="articleTitle"]'
              ? url === articleUrl ? { textContent: title.replaceAll('"', '″'), parentElement: { querySelector: () => author } } : null
              : historyOpen ? null : { ...visible, value: title },
            querySelectorAll: (selector) => {
              if (selector.startsWith('button,')) return historyOpen ? [] : settingsOpen ? [next, publish, unrelated] : [next, unrelated]
              if (selector.startsWith('textarea,')) return settingsOpen ? [composer] : []
              return []
            },
          },
        })
        if (interrupted && result.clicked && clicks.at(-1) === '发布') throw new Error('Navigation interrupted the script')
        return result
      },
    }
  }

  assert.equal(weiboDraftUrl(draftId), `${weiboEditor}#/draft/${draftId}`)
  assert.equal(weiboArticleUrl('https://card.weibo.com/article/m/show/id/2309404803154729631808?_wb_client_=1'), articleUrl)
  assert.equal(weiboArticleUrl('https://weibo.example/ttarticle/p/show?id=2309404803154729631808'), undefined)

  await t.test('confirms navigation to a public article after the final click', async () => {
    const page = editor({ interrupted: true })
    const result = await publishWeiboDraft(page, draftId, title, owner, 600)
    assert.equal(result.state, 'published')
    assert.equal(result.url, articleUrl)
    assert.deepEqual(page.clicks, ['下一步', '发布'])
  })
  await t.test('leaves unrecognized settings to the user and never repeats the final click', async () => {
    const manual = editor({ settings: false })
    const result = await publishWeiboDraft(manual, draftId, title, owner, 300)
    assert.deepEqual(result, { state: 'manual', step: 'submit' })
    assert.deepEqual(manual.clicks, ['下一步'])
    const uncertain = editor({ navigate: false })
    assert.equal((await publishWeiboDraft(uncertain, draftId, title, owner, 300)).state, 'uncertain')
    assert.deepEqual(uncertain.clicks, ['下一步', '发布'])
  })
  await t.test('rejects public article links belonging to another author', async () => {
    assert.equal(await checkWeiboArticle(editor({ articleAuthor: '91' }), articleUrl, title, owner, 60), false)
    assert.equal(await checkWeiboArticle(editor(), articleUrl, title, owner, 600), true)
  })
  await t.test('hands an editor history preview off to the account history check', async () => {
    const page = editor({ navigate: false, history: true })
    assert.deepEqual(await publishWeiboDraft(page, draftId, title, owner, 600), { state: 'uncertain' })
    assert.deepEqual(page.clicks, ['下一步', '发布'])
  })
})

test('submits only recognized Zhihu publication controls and requires a matching article page', async (t) => {
  const id = '123'
  const publicUrl = 'https://zhuanlan.zhihu.com/p/123'
  function editor({ confirm = false, resultUrl, modalLabel, abortAfterClick = false, successToast = false, notice } = {}) {
    let url
    let dialogOpen = Boolean(modalLabel)
    const clicks = []
    const visible = { getClientRects: () => [1], closest: () => null, matches: () => false }
    function button(label, onClick) {
      return { ...visible, textContent: label, click: () => { clicks.push(label); onClick() } }
    }
    const publish = button('发布', () => {
      if (confirm) dialogOpen = true
      else if (resultUrl) url = resultUrl
    })
    const settings = button('发布设置', () => assert.fail('clicked publish settings'))
    const confirmation = button(modalLabel || '确认发布', () => { url = resultUrl })
    const dialog = { ...visible, contains: (node) => node === confirmation }
    return {
      clicks,
      loadURL: async (address) => { assert.equal(address, draftUrl(id)); url = address },
      getURL: () => url,
      stop: () => {},
      executeJavaScriptInIsolatedWorld: async (world, scripts, userGesture) => {
        assert.equal(world, 1001)
        if (clicks.length === 0) assert.equal(userGesture, true)
        const result = runInNewContext(scripts[0].code, {
          location: new URL(url),
          getComputedStyle: () => ({ visibility: 'visible' }),
          document: {
            querySelectorAll: (selector) => {
              if (selector === 'button') return [publish, settings, ...(dialogOpen ? [confirmation] : [])]
              if (selector.startsWith('.Toast')) {
                const textContent = successToast ? '文章发布成功' : clicks.length >= (confirm ? 2 : 1) ? notice : undefined
                return textContent && clicks.length ? [{ ...visible, textContent }] : []
              }
              return dialogOpen ? [dialog] : []
            },
            querySelector: () => url === publicUrl ? {} : null,
          },
        })
        if (result === 'submitted' && abortAfterClick) throw new Error('Navigation interrupted the script')
        return result
      },
    }
  }
  await t.test('publishes with a single click when the editor has no confirmation', async () => {
    const page = editor({ resultUrl: publicUrl, abortAfterClick: true })
    assert.equal(await publishZhihuDraft(page, id, 1000), 'published')
    assert.deepEqual(page.clicks, ['发布'])
  })
  await t.test('handles one explicit confirmation', async () => {
    const page = editor({ resultUrl: publicUrl, confirm: true })
    assert.equal(await publishZhihuDraft(page, id, 1000), 'published')
    assert.deepEqual(page.clicks, ['发布', '确认发布'])
  })
  await t.test('accepts an explicit success toast while the editor remains open', async () => {
    const page = editor({ successToast: true })
    assert.equal(await publishZhihuDraft(page, id, 1000), 'published')
    assert.deepEqual(page.clicks, ['发布'])
  })
  await t.test('leaves an existing modal for the user', async () => {
    const page = editor({ modalLabel: '安全验证' })
    assert.equal(await publishZhihuDraft(page, id, 1000), 'manual')
    assert.deepEqual(page.clicks, [])
  })
  await t.test('never repeats a submission when it cannot be confirmed', async () => {
    const page = editor()
    assert.equal(await publishZhihuDraft(page, id, 300), 'uncertain')
    assert.deepEqual(page.clicks, ['发布'])
  })
  await t.test('recognizes the 24-hour rate limit and stops after the first submission', async () => {
    const page = editor({ notice: '近期发布频率过高，请 24 小时后重试~' })
    assert.equal(await publishZhihuDraft(page, id, 1000), 'rate-limited')
    assert.deepEqual(page.clicks, ['发布'])
  })
  await t.test('rejects an unexpected article URL as publication evidence', async () => {
    const page = editor({ resultUrl: 'https://zhuanlan.zhihu.com/p/999' })
    assert.equal(await publishZhihuDraft(page, id, 300), 'uncertain')
    assert.deepEqual(page.clicks, ['发布'])
  })
})

test('rechecks an aborted article navigation without clicking or trusting the aborted load', async () => {
  const id = '2108876760586757938'
  const address = `https://zhuanlan.zhihu.com/p/${id}`
  let current = 'https://www.zhihu.com/'
  let probes = 0
  const page = {
    loadURL: async (url) => {
      assert.equal(url, address)
      throw Object.assign(new Error('Provisional load canceled'), { code: 'ERR_ABORTED' })
    },
    executeJavaScriptInIsolatedWorld: async (_world, scripts, userGesture) => {
      assert.equal(userGesture, false)
      if (++probes === 2) current = address
      return runInNewContext(scripts[0].code, {
        location: new URL(current),
        document: { querySelector: () => ({}) },
      })
    },
  }
  assert.equal(await checkZhihuArticle(page, id, 1000), true)
  assert.equal(probes, 2)
  page.executeJavaScriptInIsolatedWorld = async (_world, scripts) =>
    runInNewContext(scripts[0].code, { location: new URL(draftUrl(id)), document: {} })
  assert.equal(await checkZhihuArticle(page, id, 60), false)
})

test('accepts the supplied WeChat article and rejects lookalike origins', () => {
  const url = 'https://mp.weixin.qq.com/s/H4NBO9wkVsbMxiyQdw135A'
  assert.equal(wechatArticleUrl(` ${url}#top `), url)
  assert.throws(() => wechatArticleUrl('https://mp.weixin.qq.com.example/s/test'))
  assert.throws(() => wechatArticleUrl('https://mp.weixin.qq.com/s/test/extra'))
})

test('uses the actual Chromium version and platform for site browser user agents', () => {
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko)'
  const windows = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)'
  assert.equal(chromiumUserAgent(`${mac} 文章同步/0.1.0 Chrome/156.0.8078.49 Electron/45.4.1 Safari/537.36`),
    `${mac} Chrome/156.0.8078.49 Safari/537.36`)
  assert.equal(chromiumUserAgent(`${windows} Chrome/157.0.8182.27 Electron/46.0.0 Safari/537.36`),
    `${windows} Chrome/157.0.8182.27 Safari/537.36`)
  assert.equal(chromiumUserAgent('unknown format'), 'unknown format')
})

test('uploads each distinct image once and preserves order in the saved draft', async () => {
  const calls = []
  let imageNumber = 0
  const zhihu = new Zhihu(async (url, init) => {
    calls.push({ url, init })
    if (url.endsWith('/me')) return Response.json({ id: 'account', name: '测试账号' })
    if (url === 'https://api.zhihu.com/images') return Response.json({ upload_file: { state: 1, image_id: String(++imageNumber) } })
    if (url === 'https://api.zhihu.com/images/1') {
      return Response.json({ status: 'success', original_src: '//picx.zhimg.com/a.png', src: 'https://pic4.zhimg.com/a-preview.png' })
    }
    if (url === 'https://api.zhihu.com/images/2') return Response.json({ original_hash: 'b.png' })
    if (url.endsWith('/drafts')) return new Response('{"id":9876543210123456789}')
    return new Response(null, { status: 204 })
  })
  const a = 'https://mmbiz.qpic.cn/a.png'
  const b = 'https://mmbiz.qpic.cn/b.png'
  const progress = []
  const reads = []
  const html = await zhihu.prepareContent({
    title: '图文', sourceUrl: 'https://mp.weixin.qq.com/s/test', images: [a, b, a],
    html: '<p>正文</p><img data-relay-image="0"><img data-relay-image="1"><img data-relay-image="2">',
  }, async (url) => {
    reads.push(url)
    return new Blob([url], { type: 'image/png' })
  }, (index, total) => progress.push([index, total]))
  assert.deepEqual(reads, [a, b])
  assert.deepEqual(progress, [[1, 2], [2, 2]])
  assert.deepEqual([...html.matchAll(/src="([^"]+)"/g)].map((match) => match[1]), [
    'https://picx.zhimg.com/a.png', 'https://pic4.zhimg.com/b.png', 'https://picx.zhimg.com/a.png',
  ])
  assert.deepEqual(await zhihu.account(), { id: 'account', name: '测试账号' })
  const id = await zhihu.createDraft('图文')
  await zhihu.updateDraft(id, '图文', html)
  assert.equal(draftUrl(id), 'https://zhuanlan.zhihu.com/p/9876543210123456789/edit')
  assert.equal(calls.length, 7)
  const update = calls.at(-1)
  assert.equal(update.url, 'https://zhuanlan.zhihu.com/api/articles/9876543210123456789/draft')
  assert.equal(update.init.method, 'PATCH')
  assert.equal(update.init.credentials, 'include')
  assert.deepEqual(JSON.parse(update.init.body), { title: '图文', content: html })
})

test('uses the processed Zhihu image URL when the original URL is unusable', async () => {
  const zhihu = new Zhihu(async (url) => {
    if (url === 'https://api.zhihu.com/images') return Response.json({ upload_file: { state: 1, image_id: '1' } })
    return Response.json({
      status: 'success',
      original_src: 'https://pic4.zhimg.com.example/a.png',
      src: 'https://pic1.zhimg.com/a.png',
    })
  })
  const html = await zhihu.prepareContent({
    title: '图文', sourceUrl: 'https://mp.weixin.qq.com/s/test',
    images: ['https://mmbiz.qpic.cn/a.png'], html: '<img data-relay-image="0">',
  }, async () => new Blob(['file'], { type: 'image/png' }), () => {})
  assert.equal(html, '<figure><img src="https://pic1.zhimg.com/a.png"></figure>')
})

test('reuses a Zhihu CDN image only after checking that the URL serves an image', async () => {
  const hash = createHash('md5').update('file').digest('hex')
  const cdn = `https://picx.zhimg.com/v2-${hash}`
  const article = {
    title: '图文', sourceUrl: 'https://mp.weixin.qq.com/s/test',
    images: ['https://mmbiz.qpic.cn/a.png'], html: '<img data-relay-image="0">',
  }
  const read = async () => new Blob(['file'], { type: 'image/png' })
  const adapter = (type) => new Zhihu(async (url, init) => {
    if (url === 'https://api.zhihu.com/images') return Response.json({ upload_file: { state: 1, image_id: '1' } })
    if (url === 'https://api.zhihu.com/images/1') return Response.json({ status: 'success' })
    assert.equal(url, cdn)
    assert.equal(init.method, 'HEAD')
    assert.equal(init.credentials, 'omit')
    return new Response(null, { headers: { 'content-type': type } })
  })
  assert.equal(await adapter('image/png').prepareContent(article, read, () => {}), `<figure><img src="${cdn}"></figure>`)
  await assert.rejects(adapter('text/html').prepareContent(article, read, () => {}), /知乎未返回可用的图片链接/)
})

test('reports image transfer errors with the affected image index', async () => {
  const zhihu = new Zhihu(async () => new Response(null, { status: 500 }))
  await assert.rejects(zhihu.prepareContent({
    title: '图文', sourceUrl: 'https://mp.weixin.qq.com/s/test',
    images: ['https://mmbiz.qpic.cn/a.png'], html: '<img data-relay-image="0">',
  }, async () => new Blob(['file'], { type: 'image/png' }), () => {}), /上传图片 1\/1：请求图片上传凭证失败（HTTP 500）/)
})

test('reports dropped image markers before transferring any images', async () => {
  const zhihu = new Zhihu(async () => assert.fail('unexpected transfer'))
  await assert.rejects(zhihu.prepareContent({
    title: '图文', sourceUrl: 'https://mp.weixin.qq.com/s/test',
    images: ['https://mmbiz.qpic.cn/a.png'], html: '<p>正文</p>',
  }, () => assert.fail('unexpected local read'), () => {}), /公众号正文与图片列表不一致/)
})

test('uploads local bytes without requesting the source URL from the target adapter', async () => {
  const source = 'https://mmbiz.qpic.cn/carousel.jpg'
  const bytes = new Uint8Array([255, 216, 255, 217])
  const calls = []
  const zhihu = new Zhihu(async (url, init) => {
    calls.push(url)
    if (url === 'https://api.zhihu.com/images') {
      assert.equal(init.credentials, 'include')
      assert.equal(JSON.parse(init.body).image_hash, createHash('md5').update(bytes).digest('hex'))
      return Response.json({ upload_file: { state: 0, object_key: 'v2-photo.jpg' }, upload_token: {
        access_id: 'test-id', access_key: 'test-secret', access_token: 'test-token',
      } })
    }
    assert.equal(url, 'https://zhihu-pics-upload.zhimg.com/v2-photo.jpg')
    assert.equal(init.method, 'PUT')
    assert.equal(init.credentials, 'omit')
    assert.deepEqual(new Uint8Array(init.body), bytes)
    const date = init.headers['x-oss-date']
    const signature = createHmac('sha1', 'test-secret').update([
      'PUT', '', 'image/jpeg', date, `x-oss-date:${date}`,
      'x-oss-security-token:test-token', 'x-oss-user-agent:aliyun-sdk-js/6.8.0', '/zhihu-pics/v2-photo.jpg',
    ].join('\n')).digest('base64')
    assert.equal(init.headers.Authorization, `OSS test-id:${signature}`)
    return new Response(null, { status: 200 })
  })
  const progress = []
  const content = await zhihu.prepareContent({
    title: '图文', sourceUrl: 'https://mp.weixin.qq.com/s/test', images: [source],
    html: '<img data-relay-image="0"><p>正文</p>',
  }, async (url) => {
    assert.equal(url, source)
    return new Blob([bytes], { type: 'image/jpeg' })
  }, (...args) => progress.push(args))
  assert.equal(calls.length, 2)
  assert.deepEqual(progress, [[1, 1]])
  assert.equal(content, '<figure><img src="https://pic4.zhimg.com/v2-photo.jpg"></figure><p>正文</p>')
})

test('resumes a partially downloaded import across application restarts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'article-relay-task-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const first = 'https://mmbiz.qpic.cn/first.png'
  const second = 'https://mmbiz.qpic.cn/second.png'
  let store = await TaskStore.open(root)
  const url = 'https://mp.weixin.qq.com/s/one'
  const task = await store.findOrCreate(`${url}?scene=1`)
  await store.update(task.id, {
    title: '图文', article: { title: '图文', images: [first, second, first], html: '', sourceUrl: url },
  })
  const calls = []
  const image = () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } })
  await assert.rejects(store.downloadImages(task.id, async (address, options) => {
    calls.push(address)
    assert.equal(options.referrer, 'https://mp.weixin.qq.com/')
    return address === second ? new Response(null, { status: 503 }) : image()
  }, () => {}), /下载图片 2\/2失败/)
  assert.equal(taskSummary(store.get(task.id)).downloaded, 1)
  store = await TaskStore.open(root)
  assert.equal((await store.findOrCreate(`${url}?scene=2`)).id, task.id)
  await store.downloadImages(task.id, async (address) => { calls.push(address); return image() }, () => {})
  assert.deepEqual(calls, [first, second, second])
  assert.equal(store.list()[0].importState, 'ready')
  store = await TaskStore.open(root)
  await store.downloadImages(task.id, () => assert.fail('unexpected redownload'), () => {})
  assert.deepEqual(new Uint8Array(await (await store.readImage(task.id, first)).arrayBuffer()), new Uint8Array([1, 2, 3]))
})

test('preserves the legacy draft and task history across restarts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'article-relay-legacy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const url = 'https://mp.weixin.qq.com/s/legacy'
  await writeFile(join(root, 'last-draft.json'), JSON.stringify({ source: url, title: '旧稿', owner: 'account', id: '123', saved: true }))
  let store = await TaskStore.open(root)
  const task = await store.findOrCreate(url)
  assert.equal(task.runs[0].draftId, '123')
  assert.equal(task.importState, 'pending')
  await store.update(task.id, { importState: 'reading', runs: [
    { ...task.runs[0], id: 'new-run', state: 'running' },
    { ...task.runs[0], id: 'publish-run', state: 'publishing', draftId: '456' },
    ...task.runs,
  ] })
  store = await TaskStore.open(root)
  const restored = store.get(task.id)
  assert.equal(restored.importState, 'failed')
  assert.deepEqual(restored.runs.map((run) => run.state), ['failed', 'publish-uncertain', 'saved'])
  assert.equal(restored.runs[1].draftId, '456')
  assert.match(restored.runs[1].error, /尚未确认发布结果/)
  assert.equal(restored.runs[2].draftId, '123')
  assert.equal(store.list()[0].runs[2].owner, undefined)
})

test('lists newer tasks first even after an older task is updated and the store is reopened', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'article-relay-order-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2025-01-01T00:00:00Z') })
  const store = await TaskStore.open(root)
  const first = await store.findOrCreate('https://mp.weixin.qq.com/s/first')
  t.mock.timers.tick(1000)
  const second = await store.findOrCreate('https://mp.weixin.qq.com/s/second')
  t.mock.timers.tick(1000)
  await store.update(first.id, { title: '更新后的标题' })
  const order = [second.id, first.id]
  assert.deepEqual(store.list().map(({ id }) => id), order)
  const reopened = await TaskStore.open(root)
  assert.deepEqual(reopened.list().map(({ id }) => id), order)
})

test('deletes only the selected task and its media, and allows the source to be imported again', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'article-relay-delete-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = await TaskStore.open(root)
  const source = 'https://mp.weixin.qq.com/s/delete-test'
  const image = 'https://mmbiz.qpic.cn/shared.png'
  const removed = await store.findOrCreate(source)
  const kept = await store.findOrCreate('https://mp.weixin.qq.com/s/keep-test')
  for (const task of [removed, kept]) {
    await store.update(task.id, { article: { title: '图片', images: [image], html: '', sourceUrl: task.sourceUrl } })
    await store.downloadImages(task.id, async () => new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'Content-Type': 'image/png' },
    }), () => {})
  }
  assert.deepEqual(await store.delete(removed.id), { mediaRemoved: true })
  await assert.rejects(access(join(root, 'media', removed.id)), { code: 'ENOENT' })
  const reopened = await TaskStore.open(root)
  assert.deepEqual(reopened.list().map((task) => task.id), [kept.id])
  assert.deepEqual(new Uint8Array(await (await reopened.readImage(kept.id, image)).arrayBuffer()), new Uint8Array([1, 2, 3]))
  const recreated = await reopened.findOrCreate(source)
  assert.equal(recreated.id, removed.id)
  assert.equal(recreated.importState, 'pending')
  assert.deepEqual(recreated.runs, [])
})

test('recreates a deleted draft once using the same prepared content', async () => {
  const calls = []
  const photos = '<figure><img src="https://pic4.zhimg.com/photo.png"></figure>'
  const zhihu = new Zhihu(async (url, init) => {
    calls.push({ url, init })
    if (url.endsWith('/111/draft')) return new Response(null, { status: 404 })
    if (url.endsWith('/drafts')) return Response.json({ id: '222' })
    assert.match(url, /\/222\/draft$/)
    return new Response(null, { status: 204 })
  })
  const changes = []
  const id = await zhihu.saveDraft('标题', photos, '111', async (next) => { changes.push(next) })
  assert.equal(id, '222')
  assert.deepEqual(changes, [undefined, '222'])
  assert.deepEqual(calls.map((call) => call.init.method), ['PATCH', 'POST', 'PATCH'])
  assert.equal(calls[0].init.body, calls[2].init.body)
})

test('does not create a new draft for authorization errors or loop when a new draft is missing', async () => {
  let requests = 0
  const denied = new Zhihu(async () => { requests++; return new Response(null, { status: 403 }) })
  await assert.rejects(denied.saveDraft('标题', '<p>正文</p>', '111', () => assert.fail('unexpected draft switch')), /403/)
  assert.equal(requests, 1)
  const missing = new Zhihu(async (_url, init) => {
    requests++
    return init.method === 'POST' ? Response.json({ id: '222' }) : new Response(null, { status: 404 })
  })
  await assert.rejects(missing.saveDraft('标题', '<p>正文</p>', '111', async () => {}), /刚创建的草稿无法写入/)
  assert.equal(requests, 4)
})

test('saves and verifies the same Bilibili draft, including the position and identity of its pictures', async () => {
  const owner = '32'
  const image = 'https://i0.hdslb.com/bfs/new_dyn/test.png'
  const content = { paragraphs: [
    { para_type: 1, text: { nodes: [{ node_type: 1, word: { words: '图片前' } }] } },
    { para_type: 2, pic: { style: 0, pics: [{ url: image, width: 100, height: 100, size: 2 }] } },
    { para_type: 1, text: { nodes: [{ node_type: 1, word: { words: '图片后' } }] } },
  ] }
  let draft
  let alter = false
  let failUpload = false
  let quota = false
  let consumed = false
  const saves = []
  const json = (data, code = 0) => Response.json({ code, data })
  const request = async (address, init) => {
    const url = new URL(address)
    if (url.pathname.endsWith('/nav')) return json({ mid: owner, uname: '测试账号', isLogin: true })
    if (url.pathname.endsWith('/upload_bfs')) {
      assert.equal(init.body.get('csrf'), 'test-token')
      assert.equal(await init.body.get('file_up').text(), 'local bytes')
      return failUpload ? json({}, 4125014) : json({ image_url: image, image_width: 100, image_height: 100, image_size: 2 })
    }
    if (url.pathname.endsWith('/draft/add')) {
      assert.equal(url.searchParams.get('csrf'), 'test-token')
      draft = { ...JSON.parse(init.body).arg, article_id: 73 }
      saves.push(JSON.parse(init.body).arg.article_id)
      return json({ article_id: 73 })
    }
    if (url.pathname.endsWith('/opus_init_check')) {
      assert.equal(url.searchParams.get('draft_id'), '73')
      assert.equal(init.method, 'GET')
      return json({ verify: { post_count_exceeded: quota ? { result: 1 } : {} } })
    }
    assert.equal(url.pathname, '/x/dynamic/feed/article/draft/view')
    assert.equal(url.searchParams.get('article_id'), '73')
    if (consumed) return json({}, 47030)
    const stored = structuredClone(draft)
    if (alter) stored.opus.content.paragraphs.reverse()
    return json({ draft: stored })
  }
  const bili = new Bilibili(request, async () => assert.fail('unexpected public query'), async () => 'test-token')
  const picture = await bili.upload(owner, new Blob(['local bytes'], { type: 'image/png' }))
  assert.equal(picture.url, image)
  failUpload = true
  await assert.rejects(bili.upload(owner, new Blob(['local bytes'], { type: 'image/png' })), /图片上传失败/)
  assert.deepEqual(saves, [])
  const events = []
  const stored = await bili.saveDraft(owner, '测试草稿', content, undefined, async (id) => events.push(id))
  assert.equal(stored.id, '73')
  assert.ok(await bili.verifyDraft(owner, stored.id, stored.fingerprint))
  assert.equal(await bili.isSavedQuotaDraft(owner, stored.id, stored.fingerprint), false)
  quota = true
  assert.equal(await bili.isSavedQuotaDraft(owner, stored.id, stored.fingerprint), true)
  consumed = true
  assert.equal(await bili.isSavedQuotaDraft(owner, stored.id, stored.fingerprint), false)
  consumed = false
  alter = true
  assert.equal(await bili.isSavedQuotaDraft(owner, stored.id, stored.fingerprint), false)
  await assert.rejects(bili.saveDraft(owner, '测试草稿', content, stored.id, async (id) => events.push(id)), /草稿回读/)
  assert.deepEqual(saves, [undefined, 73])
  assert.deepEqual(events, ['73', '73'])
  await assert.rejects(bili.draft('33', stored.id), /哔哩哔哩账号/)
})

test('tracks Bilibili submissions by exact draft ID and keeps interrupted submissions blocked', async () => {
  const dynId = '990837702600492002'
  const client = Object.assign(new EventEmitter(), {
    attached: false,
    attach() { this.attached = true },
    detach() { this.attached = false },
    isAttached() { return this.attached },
    async sendCommand(command) {
      if (command === 'Network.getResponseBody') return { body: JSON.stringify({ code: 0, data: { dyn_id_str: dynId, dyn_rid: 89 } }) }
    },
  })
  const watch = await watchBilibiliSubmission(client, '73')
  const send = (requestId, draft) => client.emit('message', null, 'Network.requestWillBeSent', {
    requestId, request: { url: bilibiliPublishEndpoint + '?csrf=unused', method: 'POST', postData: JSON.stringify({ draft_id_str: draft }) },
  })
  const finish = (requestId) => client.emit('message', null, 'Network.loadingFinished', { requestId })
  send('other', '74')
  finish('other')
  await Promise.resolve()
  assert.equal(watch.result(), undefined)
  send('expected', '73')
  assert.equal(watch.mayHaveDispatched(), true)
  assert.equal(watch.result(), undefined)
  const pending = { platform: 'bilibili', draftId: '73', state: 'publish-uncertain', manualHandoff: true }
  assert.equal(blockingPublication([pending], 'bilibili'), pending)
  assert.equal(canOpenDraft(pending, [pending]), false)
  finish('expected')
  await Promise.resolve()
  assert.deepEqual(watch.result(), { code: 0, id: dynId, articleId: '89' })
  watch.close()
  assert.equal(client.isAttached(), false)
})

test('distinguishes Bilibili reviewing, rejected, and matching public posts', async () => {
  const id = '990837702600492002'
  let state = 1
  let privatePub = 0
  let publicOwner = '32'
  const json = (data, code = 0) => Response.json({ code, data })
  const bili = new Bilibili(async (address) => {
    const { pathname, searchParams } = new URL(address)
    if (pathname.endsWith('/nav')) return json({ mid: '32', uname: '测试账号', isLogin: true })
    if (pathname.endsWith('/creationlist')) {
      return json({ items: [{ dyn_id: id, rid: 89, filter_group: { filter_type: state } }], has_more: false })
    }
    assert.equal(pathname, '/x/article/creative/article/view')
    assert.equal(searchParams.get('aid'), '89')
    return json({ id: 89, dyn_id_str: id, private_pub: privatePub, title: '测试稿件', state: 0, publish_time: 1234567890 })
  }, async (address, init) => {
    assert.equal(init.credentials, 'omit')
    const { pathname, searchParams } = new URL(address)
    if (pathname.endsWith('/detail')) return json({}, -352)
    assert.equal(pathname, '/x/article/viewinfo')
    assert.equal(searchParams.get('id'), '89')
    return json({ mid: publicOwner, title: '测试稿件' })
  }, async () => undefined)
  assert.deepEqual(await bili.publication('32', id), { audit: 'reviewing' })
  assert.deepEqual(await bili.publication('32', undefined, '89'), { audit: 'reviewing' })
  state = 3
  assert.deepEqual(await bili.publication('32', id), { audit: 'rejected' })
  assert.equal(await bili.publication('32', '990837702600492001'), undefined)
  state = 2
  assert.deepEqual(await bili.publication('32', id), { url: bilibiliHome + 'opus/' + id, articleId: '89' })
  publicOwner = '33'
  assert.equal(await bili.publication('32', id), undefined)
  publicOwner = '32'
  privatePub = 1
  assert.equal(await bili.publication('32', id), undefined)
})

test('clicks the Bilibili editor only for the checked draft before the submission deadline', () => {
  const title = '已回读标题'
  let clicks = 0
  class Element {
    constructor(children) { this.childNodes = children }
    matches() { return false }
  }
  const text = { nodeType: 3, textContent: '已回读正文' }
  const editor = new Element([text])
  const textarea = { value: title }
  const button = { disabled: false, textContent: '发布', getClientRects: () => [1], click: () => { clicks++ } }
  const location = { origin: 'https://member.bilibili.com', pathname: '/york/read-editor', search: '?aid=73' }
  const context = {
    Node: { TEXT_NODE: 3 }, Element, HTMLImageElement: class {}, URLSearchParams, location,
    document: { querySelector: (selector) => selector === '.eva3-editor' ? editor : textarea, querySelectorAll: () => [button] },
  }
  const page = runInNewContext(bilibiliEditorScript('73'), context)
  assert.equal(page.title, title)
  assert.equal(clicks, 0)
  const approved = { ...page, deadline: Date.now() + 2000 }
  runInNewContext(bilibiliEditorScript('72', approved), context)
  runInNewContext(bilibiliEditorScript('73', { ...approved, deadline: 0 }), context)
  assert.equal(clicks, 0)
  text.textContent = '被修改的正文'
  runInNewContext(bilibiliEditorScript('73', approved), context)
  assert.equal(clicks, 0)
  text.textContent = '已回读正文'
  runInNewContext(bilibiliEditorScript('73', approved), context)
  assert.equal(clicks, 1)
})
