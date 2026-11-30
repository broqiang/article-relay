import { createHash } from 'node:crypto'

export const bilibiliHome = 'https://www.bilibili.com/'
export const bilibiliLoginUrl = `https://passport.bilibili.com/login?gourl=${encodeURIComponent(bilibiliHome)}`
const bilibiliNavUrl = 'https://api.bilibili.com/x/web-interface/nav?build=0&mobi_app=web'

export function isBilibiliLoginCallback(url: URL): boolean {
  return !url.username && !url.password && url.origin === 'https://passport.biligame.com' &&
    (url.pathname === '/x/passport-login/web/crossDomain' || url.pathname === '/crossDomain')
}

export async function checkBilibiliAccount(request: (url: string, init: RequestInit) => Promise<Response>) {
  try {
    const response = await request(bilibiliNavUrl, {
      headers: { Accept: 'application/json', Referer: bilibiliHome },
      credentials: 'include',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) throw new Error()

    const { code, data } = await response.json() as {
      code?: unknown
      data?: { isLogin?: unknown; mid?: unknown; uname?: unknown }
    }
    if ((code === -101 || code === 0) && data?.isLogin === false) return null
    if (code === 0 && data?.isLogin === true) {
      const { mid, uname } = data
      const id = typeof mid === 'number' && Number.isSafeInteger(mid) ? String(mid) : mid
      if (typeof id === 'string' && /^[1-9]\d*$/.test(id) && typeof uname === 'string' && uname.trim()) {
        return { id, name: uname.trim() }
      }
    }
  } catch {
    // 网络或接口异常时，界面保留「登录状态待确认」。
  }
  throw new Error('无法确认哔哩哔哩登录状态，请稍后重试。')
}

export const bilibiliCreator = 'https://member.bilibili.com'
export const bilibiliManagement = `${bilibiliCreator}/platform/upload-manager/opus`
export const bilibiliQuotaNotice = '哔哩哔哩已达到当日投稿上限。草稿已保存，可在投稿额度恢复后继续。'
const editorUrl = `${bilibiliCreator}/york/read-editor`
const api = 'https://api.bilibili.com'
const editorVersion = 'eva3-4.0.0'
export const bilibiliPublishEndpoint = `${api}/x/dynamic/feed/create/opus`

type Request = (url: string, init: RequestInit) => Promise<Response>
type Picture = { url: string; width: number; height: number; size: number }
type Paragraph = {
  para_type: number
  format?: Record<string, unknown>
  text?: { nodes: {
    node_type: number
    word?: { words: string }
    link?: { show_text: string; link?: string; link_type?: number; style?: Record<string, unknown> }
  }[] }
  pic?: { pics: Picture[]; style: number }
  code?: { content: string }
  line?: { line_type: number }
}
type Content = { paragraphs: Paragraph[] }
type Draft = { article_id: unknown; title: string; opus?: { content?: Content } }
type Post = { dyn_id?: unknown; rid?: unknown; filter_group?: { filter_type?: unknown; timing_waiting_pub?: unknown } }

export function bilibiliId(value: unknown): string | undefined {
  const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value
  return typeof id === 'string' && /^[1-9]\d*$/.test(id) ? id : undefined
}

export function bilibiliDraftUrl(id: string): string {
  if (!bilibiliId(id)) throw new Error('无效的哔哩哔哩草稿编号。')
  return `${editorUrl}?aid=${id}`
}

export function bilibiliArticleUrl(input?: string): string | undefined {
  if (!input) return
  try {
    const url = new URL(input)
    if (url.origin === new URL(bilibiliHome).origin && !url.username && !url.password && /^\/opus\/[1-9]\d*$/.test(url.pathname)) {
      return url.origin + url.pathname
    }
  } catch { /* 链接格式错误。 */ }
}

function imageKey(value: string): string {
  const url = new URL(value, bilibiliHome)
  return url.hostname + url.pathname.split('@')[0]
}

function contentEvidence(content: Content) {
  const segments: string[] = []
  let text = ''
  for (const paragraph of content.paragraphs) {
    if (paragraph.pic) {
      for (const pic of paragraph.pic.pics) {
        segments.push(text, imageKey(pic.url))
        text = ''
      }
    } else {
      text += paragraph.code?.content ?? paragraph.text?.nodes.map((node) => node.word?.words ?? node.link?.show_text ?? '').join('') ?? ''
    }
  }
  segments.push(text)
  return segments
}

// Runs in the workspace renderer with the sanitized HTML from the article importer.
export function bilibiliContent(html: string, pictures: Picture[]): Content {
  const root = new DOMParser().parseFromString(html, 'text/html').body
  const paragraphs: Paragraph[] = []
  let nodes: NonNullable<Paragraph['text']>['nodes'] = []
  let imageIndex = 0
  function flush(format: Record<string, unknown>) {
    if (nodes.length) paragraphs.push({ para_type: 1, format, text: { nodes } })
    nodes = []
  }
  function walk(node: Node, style: Record<string, boolean>, format: Record<string, unknown>) {
    if (node.nodeType === Node.TEXT_NODE) {
      const words = node.textContent?.replace(/[\t\r\n ]+/g, ' ')
      if (words) {
        const word = { words, font_size: Number(format.font_size ?? 17), font_level: String(format.font_level ?? 'regular'), style }
        nodes.push({ node_type: 1, word })
      }
      return
    }
    if (!(node instanceof Element)) return
    const tag = node.tagName
    if (tag === 'IMG') {
      flush(format)
      if (node.getAttribute('data-relay-image') !== String(imageIndex) || !pictures[imageIndex]) throw new Error('正文图片未上传完整。')
      paragraphs.push({ para_type: 2, pic: { pics: [pictures[imageIndex++]], style: 0 } })
      return
    }
    if (tag === 'HR') {
      flush(format)
      paragraphs.push({ para_type: 3, line: { line_type: 1 } })
      return
    }
    if (tag === 'BR') {
      flush(format)
      return
    }
    if (tag === 'PRE' && !node.querySelector('img')) {
      flush(format)
      paragraphs.push({ para_type: 8, code: { content: node.textContent ?? '' } })
      return
    }
    const href = node.getAttribute('href')
    if (tag === 'A' && href && /^https?:\/\//i.test(href) && !node.querySelector('img')) {
      nodes.push({ node_type: 4, link: { show_text: node.textContent ?? href, link: href,
        link_type: 16, style: { ...style, font_size: 0, font_level: 'regular' } } })
      return
    }
    const block = /^(P|DIV|H[1-6]|BLOCKQUOTE|LI|SECTION|FIGURE|FIGCAPTION|TR)$/.test(tag)
    if (block) flush(format)
    const heading = /^H[1-6]$/.test(tag)
    const nextFormat = heading ? { font_size: tag === 'H1' ? 24 : 20, font_level: tag === 'H1' ? 'xxLarge' : 'xLarge' } : format
    const mark = ({ STRONG: 'bold', B: 'bold', EM: 'italic', I: 'italic', U: 'underline', S: 'strikethrough', DEL: 'strikethrough' } as Record<string, string>)[tag]
    const nextStyle = mark ? { ...style, [mark]: true } : style
    for (const child of node.childNodes) walk(child, nextStyle, nextFormat)
    if (block) flush(nextFormat)
  }
  for (const child of root.childNodes) walk(child, {}, {})
  flush({})
  if (imageIndex !== pictures.length) throw new Error('公众号正文与图片列表不一致，请重新导入。')
  return { paragraphs }
}

export class Bilibili {
  constructor(private readonly request: Request, private readonly publicRequest: Request, private readonly csrf: () => Promise<string | undefined>) {}

  account() { return checkBilibiliAccount(this.request) }

  private async requireOwner(owner: string) {
    if ((await this.account())?.id !== owner) throw new Error('请先登录保存这份稿件的哔哩哔哩账号。')
  }

  private async call<T>(path: string, body?: object | FormData): Promise<{ code: number; data?: T }> {
    const headers: Record<string, string> = { Accept: 'application/json', Referer: `${bilibiliCreator}/`, Origin: bilibiliCreator }
    const url = new URL(path, api)
    let payload: BodyInit | undefined
    if (body) {
      const token = await this.csrf()
      if (!token) throw new Error('哔哩哔哩登录凭证已失效，请重新登录。')
      if (body instanceof FormData) {
        body.set('csrf', token)
        payload = body
      } else {
        headers['Content-Type'] = 'application/json'
        url.searchParams.set('csrf', token)
        payload = JSON.stringify(body)
      }
    }
    const response = await this.request(url.href, {
      method: body ? 'POST' : 'GET', headers, body: payload, credentials: 'include', cache: 'no-store',
      redirect: 'error', signal: AbortSignal.timeout(body ? 20_000 : 8_000),
    })
    if (!response.ok) throw new Error(`哔哩哔哩请求失败（HTTP ${response.status}）。`)
    const result = await response.json() as { code: number; data?: T }
    if (typeof result.code !== 'number') throw new Error('哔哩哔哩返回了无法识别的结果。')
    return result
  }

  async draft(owner: string, id: string): Promise<Draft | undefined> {
    if (!bilibiliId(id)) throw new Error('无效的哔哩哔哩草稿编号。')
    await this.requireOwner(owner)
    const result = await this.call<{ draft?: Draft }>(`/x/dynamic/feed/article/draft/view?article_id=${id}`)
    if (result.code === 47030) return
    if (result.code !== 0 || bilibiliId(result.data?.draft?.article_id) !== id) {
      throw new Error('无法读取指定的哔哩哔哩草稿。')
    }
    return result.data?.draft
  }

  async upload(owner: string, image: Blob): Promise<Picture> {
    await this.requireOwner(owner)
    const form = new FormData()
    const extension = image.type.split('/')[1]?.replace('jpeg', 'jpg') || 'img'
    form.set('file_up', image, `image.${extension}`)
    form.set('biz', 'new_dyn')
    form.set('category', 'daily')
    const { code, data } = await this.call<{ image_url?: string; image_width?: number; image_height?: number; image_size?: number }>(
      '/x/dynamic/feed/draw/upload_bfs', form)
    if (code !== 0 || !data?.image_url) throw new Error(`哔哩哔哩图片上传失败（业务码 ${code}）。`)
    const url = new URL(data.image_url, bilibiliHome)
    if (!['http:', 'https:'].includes(url.protocol) || !/\.(?:hdslb|biliimg)\.com$/.test(url.hostname) ||
        !url.pathname.startsWith('/bfs/') || url.username || url.password || url.port) {
      throw new Error('哔哩哔哩未返回有效的图片地址。')
    }
    url.protocol = 'https:'
    return { url: url.href, width: data.image_width ?? 0, height: data.image_height ?? 0, size: data.image_size ?? image.size / 1024 }
  }

  async saveDraft(owner: string, title: string, content: Content, existing: string | undefined, onSaved: (id: string) => Promise<void>) {
    await this.requireOwner(owner)
    const { code, data } = await this.call<{ article_id?: unknown }>('/x/dynamic/feed/article/draft/add', {
      arg: {
        type: 4, template_id: 1, category_id: 15, article_id: existing && Number(existing), title,
        private_pub: 2, reprint: 1, original: 0, list_id: 0, comment_selected: 0, up_closed_reply: 0, timer_pub_time: 0,
        only_fans_level: 0, only_fans_dnd: 0,
        summary: content.paragraphs.flatMap((p) => p.text?.nodes.map((node) => node.word?.words ?? '') ?? []).join('').slice(0, 250),
        opus: { opus_source: 2, title, content, pub_info: { editor_version: editorVersion }, attachments: { is_aigc: 0 } },
      },
    })
    const id = bilibiliId(data?.article_id)
    if (code !== 0 || !id || !Number.isSafeInteger(Number(id)) || (existing && id !== existing)) {
      throw new Error(`哔哩哔哩草稿保存结果未确认（业务码 ${code}）。`)
    }
    await onSaved(id)
    const expected = fingerprint(title, content)
    if (!await this.verifyDraft(owner, id, expected)) throw new Error('哔哩哔哩草稿回读时，标题、正文或图片与导入内容不一致。')
    return { id, fingerprint: expected }
  }

  async verifyDraft(owner: string, id: string, expected?: string) {
    const draft = await this.draft(owner, id)
    return Boolean(expected && draft?.opus?.content && fingerprint(draft.title, draft.opus.content) === expected)
  }

  async draftQuotaReached(owner: string, id: string): Promise<boolean> {
    if (!bilibiliId(id)) return false
    await this.requireOwner(owner)
    const result = await this.call<{ verify?: { post_count_exceeded?: { result?: number } } }>(
      `/x/dynamic/feed/create/opus_init_check?draft_id=${id}&editor_version=${editorVersion}`)
    return result.code === 0 && result.data?.verify?.post_count_exceeded?.result === 1
  }

  async isSavedQuotaDraft(owner: string, id: string, expected?: string): Promise<boolean> {
    return Boolean(expected && await this.draftQuotaReached(owner, id) && await this.verifyDraft(owner, id, expected))
  }

  async publicPost(owner: string, id: string): Promise<'published' | 'missing' | undefined> {
    const url = new URL('/x/polymer/web-dynamic/v1/detail', api)
    url.searchParams.set('id', id)
    const response = await this.publicRequest(url.href, {
      headers: { Accept: 'application/json', Referer: bilibiliHome }, credentials: 'omit',
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8_000),
    })
    if (!response.ok) return
    const result = await response.json() as { code: number; data?: { item?: {
      id_str?: unknown; modules?: { module_author?: { mid?: unknown } }
    } } }
    const item = result.data?.item
    if (result.code === 0 && item?.id_str === id && bilibiliId(item.modules?.module_author?.mid) === owner) return 'published'
    if (result.code === 4101131) return 'missing'
  }

  async publicArticle(owner: string, id: string, title?: string): Promise<'published' | 'missing' | undefined> {
    if (!bilibiliId(id)) return
    const response = await this.publicRequest(`${api}/x/article/viewinfo?id=${id}`, {
      headers: { Accept: 'application/json', Referer: bilibiliHome }, credentials: 'omit',
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8_000),
    })
    if (!response.ok) return
    const result = await response.json() as { code?: unknown; data?: { mid?: unknown; title?: unknown } }
    if (result.code === 0 && bilibiliId(result.data?.mid) === owner && (!title || result.data?.title === title)) return 'published'
    if (result.code === -404) return 'missing'
  }

  async publication(owner: string, id?: string, articleId?: string, evidence?: { fingerprint: string; startedAt: string }):
    Promise<{ url?: string; articleId?: string; audit?: 'reviewing' | 'rejected' } | undefined> {
    if (!bilibiliId(id) && !bilibiliId(articleId)) return
    if (id && !evidence && await this.publicPost(owner, id).catch(() => undefined) === 'published') {
      return { url: `${bilibiliHome}opus/${id}` }
    }
    await this.requireOwner(owner)
    for (let page = 1; page <= 3; page++) {
      const { code, data } = await this.call<{ items?: Post[]; has_more?: boolean }>(
        `/x/polymer/web-dynamic/v1/opus/creationlist?pn=${page}&ps=20&classification_type=0&creation_type=2`)
      if (code !== 0 || !Array.isArray(data?.items)) return
      const post = data.items.find((item) => id ? bilibiliId(item.dyn_id) === id : bilibiliId(item.rid) === articleId)
      if (post) {
        const type = post.filter_group?.filter_type
        if (!evidence && type === 1) return { audit: 'reviewing' }
        if (!evidence && type === 3) return { audit: 'rejected' }
        const candidate = bilibiliId(post.dyn_id)
        const rid = bilibiliId(post.rid)
        if (type === 2 && candidate && rid && !Number(post.filter_group?.timing_waiting_pub)) {
          if (!id && !evidence && await this.publicPost(owner, candidate).catch(() => undefined) === 'published') {
            return { url: `${bilibiliHome}opus/${candidate}` }
          }
          // 专栏详情把稿件编号关联到图文编号，公开文章查询再验证读者可见。
          const detail = await this.call<{ id?: unknown; dyn_id_str?: unknown; state?: unknown; title?: string;
            private_pub?: unknown; only_fans?: unknown; publish_time?: number; opus?: { content?: Content } }>(
            `/x/article/creative/article/view?aid=${rid}`)
          const article = detail.data
          if (evidence && (!article?.title || !article.opus?.content || !article.publish_time ||
              article.publish_time < Math.floor(Date.parse(evidence.startedAt) / 1000) ||
              fingerprint(article.title, article.opus.content) !== evidence.fingerprint)) return
          if (detail.code === 0 && bilibiliId(article?.id) === rid && article?.dyn_id_str === candidate &&
              article.state === 0 && article.private_pub !== 1 && !article.only_fans && article.title &&
              typeof article.publish_time === 'number' && article.publish_time > 0 && article.publish_time * 1000 <= Date.now() &&
              await this.publicArticle(owner, rid, article.title).catch(() => undefined) === 'published') {
            return { url: `${bilibiliHome}opus/${candidate}`, articleId: rid }
          }
        }
        return
      }
      if (!data.has_more) return
    }
  }
}

function fingerprint(title: string, content: Content): string {
  return digestEvidence(title, contentEvidence(content))
}

function digestEvidence(title: string, segments: string[]): string {
  return createHash('sha256').update(JSON.stringify([title, segments.map((part) => part.replace(/\s+/g, ' ').trim())])).digest('hex')
}

export function bilibiliEditorScript(id: string, expected?: { title: string; segments: string[]; deadline: number }): string {
  function inspect(expectedId: string, submit?: { title: string; segments: string[]; deadline: number }) {
    if (location.origin !== 'https://member.bilibili.com' || location.pathname !== '/york/read-editor' ||
        new URLSearchParams(location.search).get('aid') !== expectedId) return
    const editor = document.querySelector('.eva3-editor')
    const title = document.querySelector<HTMLTextAreaElement>('.title-input textarea')
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.footer button')].filter((button) => button.textContent?.trim() === '发布')
    if (!editor || !title || buttons.length !== 1) return
    const segments: string[] = []
    let text = ''
    function walk(node: Node) {
      if (node.nodeType === Node.TEXT_NODE) {
        text += node.textContent ?? ''
        return
      }
      if (!(node instanceof Element) || node.matches('.ProseMirror-widget, .eva3-image-caption, .eva3-image-tools')) return
      if (node instanceof HTMLImageElement) {
        const url = new URL(node.src, location.href)
        segments.push(text, url.hostname + url.pathname.split('@')[0])
        text = ''
      } else {
        for (const child of node.childNodes) walk(child)
      }
    }
    walk(editor)
    segments.push(text)
    const button = buttons[0]
    const enabled = !button.disabled && button.getClientRects().length > 0
    if (submit && Date.now() < submit.deadline && enabled && submit.title === title.value &&
        JSON.stringify(submit.segments) === JSON.stringify(segments)) button.click()
    return { title: title.value, segments, enabled }
  }
  return `(${inspect.toString()})(${JSON.stringify(id)}, ${JSON.stringify(expected)})`
}

export function bilibiliEditorMatches(expected: string, page: { title: string; segments: string[] }): boolean {
  return digestEvidence(page.title, page.segments) === expected
}

export type BilibiliSubmission = { code: number; id?: string; articleId?: string }

export function bilibiliSubmissionRejected(result?: BilibiliSubmission): boolean {
  return result !== undefined && [-352, -101, 61001, 61002, 37424].includes(result.code)
}

export async function bilibiliEditorTimeout<T>(work: Promise<T>, waitMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('哔哩哔哩编辑器响应超时。')), waitMs)
    })])
  } finally {
    clearTimeout(timer)
  }
}

export async function watchBilibiliSubmission(client: import('electron').Debugger, draftId: string,
  accepted?: (result: BilibiliSubmission) => void) {
  let result: BilibiliSubmission | undefined
  let active = true
  let dispatched = false
  let detached = false
  const matches = new Set<string>()
  const read = async (id: string) => {
    try {
      const { body, base64Encoded } = await client.sendCommand('Network.getResponseBody', { requestId: id })
      const reply = JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body)
      if (active && result?.code !== 0 && Number.isSafeInteger(reply?.code)) {
        result = { code: reply.code, id: reply.code === 0 ? bilibiliId(reply.data?.dyn_id_str) : undefined,
          articleId: reply.code === 0 ? bilibiliId(reply.data?.dyn_rid) : undefined }
        if (result.code === 0) accepted?.(result)
      }
    } catch { /* 无法读取响应时交由稿件核对。 */ }
    finally { matches.delete(id) }
  }
  function onMessage(_event: unknown, method: string, params: {
    requestId?: string; request?: { url: string; method: string; postData?: string }
  }) {
    const id = params.requestId
    if (!id) return
    if (method === 'Network.requestWillBeSent') {
      const request = params.request
      if (request?.method !== 'POST' || request.url.split('?')[0] !== bilibiliPublishEndpoint) return
      dispatched = true
      try {
        if (JSON.parse(request.postData ?? '{}').draft_id_str === draftId) {
          matches.add(id)
          if (result?.code !== 0) result = undefined
        }
      } catch { /* 缺少草稿关联时保留待核对。 */ }
    }
    if (method === 'Network.loadingFinished' && matches.has(id)) void read(id)
  }
  if (client.isAttached()) throw new Error('哔哩哔哩编辑器的发布请求监听被占用。')
  client.attach()
  const onDetach = () => { detached = true }
  const close = () => {
    if (!active) return
    active = false
    client.removeListener('message', onMessage)
    client.removeListener('detach', onDetach)
    if (client.isAttached()) client.detach()
  }
  try {
    client.on('message', onMessage)
    client.on('detach', onDetach)
    await bilibiliEditorTimeout(client.sendCommand('Network.enable', { maxPostDataSize: 8 * 1024 * 1024 }), 2_000)
  } catch (error) {
    close()
    throw error
  }
  return { close, result: () => result?.code === 0 || matches.size === 0 ? result : undefined,
    mayHaveDispatched: () => dispatched || detached }
}
