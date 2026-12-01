import { createHash } from 'node:crypto'
import { clearTimeout, setTimeout } from 'node:timers'
import type { WebContents } from 'electron'
import { replaceArticleImages } from './article-images.js'
import { wechatArticleUrl, type Article } from './wechat.js'

export const segmentfaultOrigin = 'https://segmentfault.com'
export const segmentfaultLoginUrl = `${segmentfaultOrigin}/user/login`
const segmentfaultHome = `${segmentfaultOrigin}/`
export const segmentfaultPublishEndpoint = `${segmentfaultOrigin}/gateway/article`

type Request = (url: string, init: RequestInit) => Promise<Response>
type Draft = { id: string; title: string; text: string; tags: string[]; cover: string }
type DraftContent = Pick<Draft, 'title' | 'text'>
type Submission = { id?: string; reviewing?: boolean; rejected?: string }
export type SegmentfaultTag = { id: string; name: string }

function segmentfaultId(value: unknown): string | undefined {
  const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value
  if (typeof id === 'string' && /^[1-9]\d*$/.test(id)) return id
}

export function parseSegmentfaultTags(value: unknown): SegmentfaultTag[] | undefined {
  if (!Array.isArray(value)) return
  const tags = new Map<string, SegmentfaultTag>()
  for (const item of value) {
    const id = segmentfaultId(item?.id)
    const name = typeof item?.name === 'string' ? item.name.trim() : ''
    if (!id || !name) return
    tags.set(id, { id, name })
  }
  return [...tags.values()]
}

export function segmentfaultDraftUrl(id: string) {
  if (!segmentfaultId(id)) throw new Error('无效的思否草稿编号。')
  return `${segmentfaultOrigin}/write?draftId=${id}`
}

export function segmentfaultArticleId(value?: string) {
  try {
    const url = new URL(value ?? '')
    if (url.origin === segmentfaultOrigin && !url.username && !url.password) {
      return segmentfaultId(/^\/a\/([^/]+)\/?$/.exec(url.pathname)?.[1])
    }
  } catch { /* 无效链接。 */ }
}

export function segmentfaultArticleUrl(id: string) {
  if (!segmentfaultId(id)) throw new Error('无效的思否文章编号。')
  return `${segmentfaultOrigin}/a/${id}`
}

function pageState(html: string) {
  const data = /<script\b[^>]*\sid=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html)?.[1]
  if (data) return JSON.parse(data)?.props?.pageProps?.initialState
}

function articleState(state: ReturnType<typeof pageState>, id: string) {
  return state?.articleDetail?.artDetail?.[id]?.article
}

export async function checkSegmentfaultAccount(request: Request, userAgent: string) {
  try {
    const response = await request(segmentfaultHome, {
      headers: { Accept: 'text/html', 'User-Agent': userAgent }, credentials: 'include', cache: 'no-store',
      redirect: 'error', signal: AbortSignal.timeout(8000),
    })
    if (response.status === 401) {
      await response.body?.cancel()
      return null
    }
    if (response.ok && response.headers.get('content-type')?.includes('text/html')) {
      const global = pageState(await response.text())?.global
      if (global) {
        const user = global?.sessionUser?.user
        if (global?.sessionInfo?.login === false && !user) return null
        const id = typeof user?.slug === 'string' ? user.slug.trim() : ''
        if (id && global?.sessionInfo?.login !== false) {
          const name = typeof user.name === 'string' ? user.name.trim() : ''
          return { id, name: name || id }
        }
      }
    }
  } catch {
    // 网络异常或页面结构变化时，由账号列表显示「登录状态待确认」。
  }
  throw new Error('无法确认思否登录状态，请稍后重试。')
}

export function segmentfaultDraftFingerprint({ title, text }: DraftContent) {
  return createHash('sha256').update(JSON.stringify([title.trim(), text.replace(/\r\n?/g, '\n').trim()])).digest('hex')
}

// Runs in the official editor after the saved draft opens.
export async function segmentfaultRepostFields(sourceUrl: string) {
  const repost = document.querySelector<HTMLInputElement>('#formHorizontalRadios2')
  if (!repost) return
  if (!repost.checked) repost.click()
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  const source = document.querySelector<HTMLInputElement>('input[placeholder="请输入原文地址"]')
  if (!source) return
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(source, sourceUrl)
  source.dispatchEvent(new Event('input', { bubbles: true }))
}

function readDraft(value: any, id: string): Draft | undefined {
  if (segmentfaultId(value?.id) !== id || typeof value?.title !== 'string' || typeof value?.text !== 'string') return
  const tags = Array.isArray(value.tags) ? value.tags.map((tag: any) => segmentfaultId(tag?.id ?? tag)) : []
  if (tags.some((tag: unknown) => !tag)) throw new Error('无法识别思否草稿的标签。')
  return { id, title: value.title, text: value.text, tags, cover: typeof value.cover === 'string' ? value.cover : '' }
}

function gatewayError(value: any): string {
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) return value[0] === 1 && typeof value[1] === 'string' ? value[1] : ''
  return [value?.message, value?.msg, value?.error, value?.tags, value?.title, value?.text, value?.url, value?.scene_id]
    .find((message) => typeof message === 'string' && message.trim()) ?? ''
}

export function segmentfaultSubmission(value: any) {
  const data = Array.isArray(value) && value[0] === 0 ? value[1] : value
  const id = segmentfaultId(data?.data?.id ?? data?.id)
  if (id) return { id, reviewing: typeof data?.msg === 'string' && /审核中|等待审核|待审核|进入审核/.test(data.msg) }
}

// Read the requests already made by the official editor in its own session.
export async function watchSegmentfaultEditor(contents: WebContents, identifier: string, kind: 'draft' | 'submission' | 'tags') {
  const debuggerApi = contents.debugger
  const endpoint = kind === 'tags' ? `${segmentfaultOrigin}/gateway/tags` : segmentfaultPublishEndpoint
  const requests = new Set<string>()
  const successful = new Set<string>()
  let pending: Promise<unknown> | undefined
  let resolve: (result: unknown) => void = () => {}
  const result = new Promise<unknown>((done) => { resolve = done })
  function message(_event: Electron.Event, method: string, params: any) {
    const requestId = params.requestId as string
    if (method === 'Network.requestWillBeSent') {
      const request = params.request
      const url = new URL(request.url)
      if (url.origin + url.pathname !== endpoint) return
      if (kind === 'tags' && request.method === 'GET' && url.searchParams.get('query') === 'search' &&
          url.searchParams.get('q') === identifier) requests.add(requestId)
      if (kind === 'draft' && request.method === 'GET' && url.searchParams.get('query') === 'prepare' &&
          url.searchParams.get('draft_id') === identifier) requests.add(requestId)
      if (kind === 'submission' && request.method === 'POST') {
        const match = (body: string) => {
          try {
            if (segmentfaultId(JSON.parse(body)?.draft_id) === identifier) requests.add(requestId)
          } catch { /* The request did not contain a recognized article payload. */ }
        }
        if (typeof request.postData === 'string') match(request.postData)
        else pending = debuggerApi.sendCommand('Network.getRequestPostData', { requestId })
          .then(({ postData }) => match(postData)).catch(() => {})
      }
    } else if (method === 'Network.responseReceived' && params.response?.url.split('?')[0] === endpoint) {
      if ([200, 201].includes(params.response.status)) successful.add(requestId)
      else if (kind === 'tags' && requests.delete(requestId)) {
        const status = params.response.status
        resolve(new Error(status === 401 ? '思否标签搜索需要有效的登录状态，请重新打开思否并登录。' :
          `思否标签搜索暂时不可用（HTTP ${status}）。`))
      }
    } else if (method === 'Network.loadingFinished') {
      void Promise.resolve(pending).then(async () => {
        const received = successful.delete(requestId)
        if (!requests.delete(requestId) || !received) return
        const { body, base64Encoded } = await debuggerApi.sendCommand('Network.getResponseBody', { requestId })
        const value = JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body)
        const found = kind === 'tags' ? parseSegmentfaultTags(value?.rows) :
          kind === 'draft' ? readDraft(value?.draft, identifier) : segmentfaultSubmission(value)
        if (found) resolve(found)
        else if (kind === 'tags') resolve(new Error('思否返回的标签列表无法识别。'))
      }).catch(() => {
        if (kind === 'tags') resolve(new Error('无法读取思否标签搜索结果。'))
      })
    }
  }
  const close = () => {
    debuggerApi.removeListener('message', message)
    if (debuggerApi.isAttached()) debuggerApi.detach()
    resolve(undefined)
  }
  debuggerApi.attach()
  debuggerApi.on('message', message)
  try {
    await debuggerApi.sendCommand('Network.enable', { maxPostDataSize: 65_536 })
  } catch (error) {
    close()
    throw error
  }
  return { result, close }
}

export async function searchSegmentfaultTags(contents: WebContents, query: string): Promise<SegmentfaultTag[]> {
  const tagPage = `${segmentfaultOrigin}/tags`
  const timeout = AbortSignal.timeout(25_000)
  let fail: () => void = () => {}
  let ready: () => void = () => {}
  let watch: Awaited<ReturnType<typeof watchSegmentfaultEditor>> | undefined
  try {
    const result = await Promise.race([
      new Promise<never>((_resolve, reject) => {
        fail = () => reject(new Error('思否标签搜索超时，请稍后重试。'))
        timeout.addEventListener('abort', fail, { once: true })
      }),
      (async () => {
        await new Promise<void>((resolve, reject) => {
          ready = resolve
          contents.once('dom-ready', ready)
          void contents.loadURL(tagPage).catch(reject)
        })
        if (contents.getURL() !== tagPage) throw new Error('思否标签页暂时无法打开。')
        timeout.throwIfAborted()
        watch = await watchSegmentfaultEditor(contents, query, 'tags')
        if (timeout.aborted) {
          watch.close()
          timeout.throwIfAborted()
        }
        const found = await contents.executeJavaScript(`(() => {
          const search = document.querySelector('input[placeholder="搜索标签"]')
          if (!search) return false
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, ${JSON.stringify(query)})
          search.dispatchEvent(new Event('input', { bubbles: true }))
          return true
        })()`)
        if (!found) throw new Error('思否标签搜索入口暂时不可用。')
        const result = await watch.result
        if (result instanceof Error) throw result
        if (!Array.isArray(result)) throw new Error('思否标签搜索已中断，请重试。')
        return result as SegmentfaultTag[]
      })(),
    ])
    return result
  } finally {
    timeout.removeEventListener('abort', fail)
    contents.removeListener('dom-ready', ready)
    watch?.close()
    await contents.loadURL('about:blank').catch(() => {})
  }
}

export async function readSegmentfaultEditorDraft(contents: WebContents, id: string) {
  const watch = await watchSegmentfaultEditor(contents, id, 'draft')
  let timer: ReturnType<typeof setTimeout> | number | undefined
  try {
    return await Promise.race([
      new Promise<undefined>((resolve) => { timer = setTimeout(resolve, 10_000) }),
      Promise.race([watch.result, contents.loadURL(segmentfaultDraftUrl(id)).then(async () => {
        const detail = await contents.executeJavaScript(`(() => {
          const data = document.getElementById('__NEXT_DATA__')?.textContent
          return data ? JSON.parse(data)?.props?.pageProps?.initialState?.editor?.detail?.draft : undefined
        })()`)
        return readDraft(detail, id) ?? await watch.result
      })]),
    ])
  } finally {
    clearTimeout(timer)
    watch.close()
    await contents.loadURL('about:blank').catch(() => {})
  }
}

function imageUrl(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) return
  try {
    const url = new URL(value, segmentfaultOrigin)
    if (!url.username && !url.password && !url.hash &&
        (url.origin === 'https://image-static.segmentfault.com' ||
          (url.origin === segmentfaultOrigin && url.pathname.startsWith('/img/')))) return url.href
  } catch { /* 无效的图片地址。 */ }
}

export class Segmentfault {
  constructor(private readonly request: Request, private readonly publicRequest: Request, private readonly userAgent: string,
    private readonly sessionToken: () => Promise<string | undefined>,
    private readonly readEditorDraft?: (id: string) => Promise<unknown>) {}

  account() { return checkSegmentfaultAccount(this.request, this.userAgent) }

  private async requireOwner(owner: string) {
    if ((await this.account())?.id !== owner) throw new Error('请登录保存这份草稿的思否账号。')
  }

  private async gateway(path: string, method: 'POST' | 'PUT', body: object | FormData, beforeSend?: () => Promise<void>) {
    const token = await this.sessionToken()
    if (!token) throw new Error('思否登录凭证已失效，请重新登录。')
    const headers: Record<string, string> = {
      Accept: 'application/json', Token: token, Authorization: `Bearer ${token}`,
      Origin: segmentfaultOrigin, Referer: `${segmentfaultOrigin}/write`, 'User-Agent': this.userAgent,
    }
    if (!(body instanceof FormData)) headers['Content-Type'] = 'application/json'
    const payload = body instanceof FormData ? body : JSON.stringify(body)
    await beforeSend?.()
    const response = await this.request(`${segmentfaultOrigin}/gateway${path}`, {
      method, headers, body: payload, credentials: 'include', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20_000),
    })
    const text = await response.text()
    let value: any = text
    try { value = JSON.parse(text) } catch { /* 部分错误以纯文本返回。 */ }
    return { response, value, data: Array.isArray(value) && value[0] === 0 ? value[1] : value }
  }

  private async readPage(url: string, publicPage = false) {
    const request = publicPage ? this.publicRequest : this.request
    const response = await request(url, {
      headers: { Accept: 'text/html', 'User-Agent': this.userAgent }, credentials: publicPage ? 'omit' : 'include',
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(12_000),
    })
    if (!response.ok) {
      await response.body?.cancel()
      return { status: response.status }
    }
    const html = await response.text()
    // 思否可能把正文直接渲染到页面，并在初始化数据中留空 parsed_text。
    const body = publicPage ? /<article\b[^>]*\sclass=["'][^"']*\barticle-content\b[^"']*["'][^>]*>([\s\S]*?)<\/article>/i.exec(html)?.[1] : undefined
    return { status: response.status, state: pageState(html), hasArticleBody: Boolean(body?.replace(/<[^>]*>/g, '').trim() || /<img\b/i.test(body ?? '')) }
  }

  async draft(owner: string, id: string) {
    const { state } = await this.readPage(segmentfaultDraftUrl(id)).catch(() => ({ state: undefined }))
    if (state?.global?.sessionUser?.user?.slug !== owner && state) throw new Error('请登录保存这份草稿的思否账号。')
    const stored = readDraft(state?.editor?.detail?.draft, id)
    if (stored || !this.readEditorDraft) return stored
    await this.requireOwner(owner)
    return readDraft(await this.readEditorDraft(id), id)
  }

  async saveDraft(owner: string, article: Article, existing: string | undefined, saved: (id: string) => Promise<void>,
    readImage: (url: string) => Promise<Blob>, uploading: (index: number, total: number) => void,
    toMarkdown: (html: string, images: string[]) => Promise<string>) {
    await this.requireOwner(owner)
    const uploaded = new Map<string, string>()
    await replaceArticleImages(article, async (url, index, total) => {
      uploading(index, total)
      const image = await readImage(url)
      const form = new FormData()
      form.append('image', image, 'article-image')
      const { response, value, data } = await this.gateway('/image', 'POST', form)
      const urlOnSite = imageUrl(data?.result) ?? imageUrl(data?.url) ??
        (Array.isArray(value) && value[0] === 0 ? imageUrl(value[1]) ??
          (typeof value[2] === 'string' ? imageUrl(`https://image-static.segmentfault.com/${value[2]}`) : undefined) : undefined)
      if (!response.ok || !urlOnSite) throw new Error('思否未确认图片上传成功。')
      uploaded.set(url, urlOnSite)
      return urlOnSite
    })
    const text = await toMarkdown(article.html, article.images.map((url) => uploaded.get(url)!))
    if (!text.trim() || [...uploaded.values()].some((url) => !text.includes(url))) throw new Error('思否草稿正文或图片转换不完整。')
    const previous = existing ? await this.draft(owner, existing) : undefined
    if (existing && !previous) throw new Error('无法确认原思否草稿，请到思否草稿箱核对。')
    await this.requireOwner(owner)
    const title = article.title
    const { response, data } = await this.gateway(existing ? `/draft/${existing}` : '/draft', existing ? 'PUT' : 'POST', {
      title, text, tags: previous?.tags ?? [], object_id: '', type: 'article', cover: previous?.cover ?? '',
      ...(existing ? { id: existing } : {}),
    })
    const id = segmentfaultId(data?.id)
    if (!response.ok || !id || (existing && existing !== id)) throw new Error('思否未确认草稿保存成功。')
    await saved(id)
    const expected = segmentfaultDraftFingerprint({ title, text })
    const verified = await this.draft(owner, id)
    if (!verified || segmentfaultDraftFingerprint(verified) !== expected) throw new Error('思否草稿回读未通过，已保留草稿编号。')
    return { id, fingerprint: expected }
  }

  async publish(owner: string, draft: Draft, sourceUrl: string, beforeSend: () => Promise<void>,
    defaultTags?: SegmentfaultTag[]): Promise<Submission> {
    const tags = draft.tags.length ? draft.tags : (defaultTags ?? []).map(({ id }) => id)
    if (!tags.length) return { rejected: '请在「系统设置 → 默认值设置」设置思否默认标签，或打开草稿选择标签。' }
    await this.requireOwner(owner)
    const { response, value, data } = await this.gateway('/article', 'POST', {
      title: draft.title, text: draft.text, tags, draft_id: draft.id,
      blog_id: '0', type: 2, url: wechatArticleUrl(sourceUrl), cover: draft.cover, license: 0, log: '',
    }, beforeSend)
    if ([400, 401, 403, 422].includes(response.status) || (Array.isArray(value) && value[0] === 1) ||
        (typeof value === 'string' && (value === 'Unauthorized' || /禁言|锁定/.test(value)))) {
      const message = gatewayError(value)
      return { rejected: message && !message.includes('<') ? message.slice(0, 180) : '思否未接受发布，请在草稿中处理。' }
    }
    return response.ok ? segmentfaultSubmission(data) ?? {} : {}
  }

  async publication(owner: string, id: string): Promise<'published' | 'reviewing' | 'rejected' | 'missing' | undefined> {
    const url = segmentfaultArticleUrl(id)
    const publicPage = await this.readPage(url, true).catch(() => undefined)
    const article = articleState(publicPage?.state, id)
    const ownArticle = (value: any) => segmentfaultId(value?.id) === id && value?.user?.url === `/u/${owner}`
    if (ownArticle(article) && article.status_key === 'available' &&
        (publicPage?.hasArticleBody || (typeof article.parsed_text === 'string' && article.parsed_text.trim()))) return 'published'
    await this.requireOwner(owner)
    const authenticated = await this.readPage(url).catch(() => undefined)
    const current = articleState(authenticated?.state, id)
    if (ownArticle(current)) {
      if (current.status_key === 'rejected') return 'rejected'
      if (current.status_key === 'deleted') return 'missing'
      const reason = authenticated?.state?.articleDetail?.artDetail?.[id]?.extra?.reason
      if (typeof reason === 'string' && /审核中|等待审核|待审核/.test(reason)) return 'reviewing'
    }
    if (publicPage?.status === authenticated?.status && [404, 410].includes(publicPage?.status ?? 0)) return 'missing'
  }

  async verifyArticle(owner: string, id: string, sourceUrl: string, fingerprint: string, startedAt: string) {
    await this.requireOwner(owner)
    const url = segmentfaultArticleUrl(id)
    const { state, hasArticleBody } = await this.readPage(url, true)
    const article = articleState(state, id)
    if (segmentfaultId(article?.id) !== id || article?.user?.url !== `/u/${owner}` || article.status_key !== 'available' ||
        (!hasArticleBody && !(typeof article.parsed_text === 'string' && article.parsed_text.trim())) ||
        article.origin_url !== sourceUrl || typeof article.created !== 'number' ||
        article.created * 1_000 < Math.floor(Date.parse(startedAt) / 1_000) * 1_000) return false
    const { state: editor } = await this.readPage(`${url}/edit`)
    const stored = editor?.editor?.detail?.article
    return segmentfaultId(stored?.id) === id && typeof stored?.title === 'string' && typeof stored?.original_text === 'string' &&
      segmentfaultDraftFingerprint({ title: stored.title, text: stored.original_text }) === fingerprint
  }
}
