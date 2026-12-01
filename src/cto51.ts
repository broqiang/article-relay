import { createHash, randomUUID } from 'node:crypto'
import type { Debugger, net, Session } from 'electron'
import type { Article } from './wechat.js'

export const cto51Origin = 'https://blog.51cto.com'
export const cto51LoginOrigin = 'https://home.51cto.com'
export const cto51EditorUrl = `${cto51Origin}/blogger/publish`
export const cto51ManagementUrl = `${cto51Origin}/creative-center/manager`
const draftEndpoint = `${cto51Origin}/blogger/draft`
const uploadOrigin = 'https://51cto-edu-image-1253198479.cos.ap-beijing.myqcloud.com'
const imageCdn = 'https://s2.51cto.com/'
export const cto51DraftUrl = (id: string): string => `${draftEndpoint}/${id}`

function attribute(tag: string, name: string): string | undefined {
  return new RegExp(`\\s${name}\\s*=\\s*(["'])(.*?)\\1`, 'i').exec(tag)?.[2]
}

function accountMenuId(html: string): string | undefined {
  const links = [...html.matchAll(/(<a\b[^>]*>)\s*(我的博客|退出)\s*<\/a>/gi)]
    .map(([, tag, label]) => ({ label, url: URL.parse(attribute(tag, 'href') ?? '', cto51Origin) }))
  if (!links.some(({ label, url }) => label === '退出' && url?.origin === cto51Origin && url.pathname === '/user/logout')) return

  const profiles = new Set<string>()
  for (const { label, url } of links) {
    // The current editor still emits HTTP for the personal blog link.
    if (label !== '我的博客' || !url || ![cto51Origin, 'http://blog.51cto.com'].includes(url.origin)) continue
    const id = /^\/([\w-]+)\/?$/.exec(url.pathname)?.[1]
    if (id) profiles.add(id)
  }
  if (profiles.size === 1) return profiles.values().next().value
}

function readEditor(session: Session, request: typeof net.request): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const probe = request({ url: cto51EditorUrl, session, credentials: 'include', cache: 'no-store', redirect: 'manual' })
    probe.setHeader('Accept', 'text/html')
    const timeout = setTimeout(() => {
      reject(new Error('51CTO 登录状态检查超时。'))
      probe.abort()
    }, 8_000)
    probe.once('close', () => clearTimeout(timeout))
    probe.on('error', reject)
    probe.once('redirect', (_status, _method, location) => {
      const address = URL.parse(location, cto51EditorUrl)
      if (address?.origin === cto51Origin && address.pathname === '/user/login') resolve(null)
      else reject(new Error('51CTO 创作页跳转到了非预期地址。'))
      probe.abort()
    })
    probe.once('response', (response) => {
      if (response.statusCode === 200) {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.once('error', reject)
        response.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        return
      }
      if (response.statusCode === 401) resolve(null)
      else reject(new Error(`51CTO 登录状态检查失败（HTTP ${response.statusCode}）。`))
      probe.abort()
    })
    probe.end()
  })
}

export async function checkCto51Account(session: Session, request: typeof net.request): Promise<{ id: string; csrfToken?: string } | null> {
  const html = await readEditor(session, request)
  if (html === null) return null
  const id = accountMenuId(html)
  if (!id) throw new Error('51CTO 创作页未返回可识别的账号信息。')
  const csrf = html.match(/<meta\b[^>]*>/gi)?.find((tag) => attribute(tag, 'name') === 'csrf-token')
  const csrfToken = (csrf && attribute(csrf, 'content')?.trim()) || undefined
  return { id, csrfToken }
}

type Request = (url: string, options: RequestInit) => Promise<Response>
type Reply = { status?: unknown; code?: unknown; msg?: unknown; data?: unknown }
type Cto51Draft = { id: string; title: string; content: string; fields: Record<string, string> }
type CategoryOption = { id: string; name: string }
type Cto51Category = CategoryOption & { children: CategoryOption[] }
export type Cto51Defaults = { categoryId: string; subcategoryId?: string; tags: string[] }
export type Cto51Submission = { accepted: true; id?: string } | { rejected: string }

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function itemId(value: unknown): string | undefined {
  const id = typeof value === 'string' || Number.isSafeInteger(value) ? String(value) : ''
  return /^[1-9]\d*$/.test(id) ? id : undefined
}

export function parseCto51Defaults(value: unknown): Cto51Defaults | undefined {
  const input = record(value)
  const categoryId = itemId(input.categoryId)
  const subcategoryId = itemId(input.subcategoryId)
  if (!categoryId || (input.subcategoryId !== undefined && !subcategoryId) || !Array.isArray(input.tags) ||
      !input.tags.every((tag): tag is string => typeof tag === 'string')) return
  const tags = [...new Set(input.tags.map((tag) => tag.trim()))]
  if (!tags.length || tags.length > 5 || tags.some((tag) => !tag || /[,，;；<>\x00-\x1f\x7f]/.test(tag))) return
  return { categoryId, subcategoryId, tags }
}

function categoryOption(value: unknown): CategoryOption | undefined {
  const { id: rawId, name } = record(value)
  const id = itemId(rawId)
  if (id && typeof name === 'string' && name.trim()) return { id, name: name.trim() }
}

function draftCategory(fields: Record<string, string>, categories: Cto51Category[], defaults?: Cto51Defaults) {
  const parentId = itemId(fields.pid)
  const categoryId = itemId(fields.cate_id)
  const parent = categories.find(({ id, children }) => parentId ? id === parentId :
    categoryId ? id === categoryId || children.some((child) => child.id === categoryId) : id === defaults?.categoryId)
  if (!parent) return
  const hasChild = categoryId && categoryId !== parent.id
  const selected = hasChild ? categoryId : parent.id === defaults?.categoryId ? defaults.subcategoryId : undefined
  const subcategoryId = parent.children.length ? parent.children.find(({ id }) => id === selected)?.id : undefined
  if ((parent.children.length && !subcategoryId) || (!parent.children.length && hasChild)) return
  return { parentId: parent.id, categoryId: subcategoryId ?? parent.id }
}

export function cto51ArticleUrl(value: unknown, id?: string): string | undefined {
  if (typeof value !== 'string' || !value) return
  const url = URL.parse(value, cto51Origin)
  const match = url && /^\/([\w-]+)\/([1-9]\d*)\/?$/.exec(url.pathname)
  if (match && url && !url.username && !url.password &&
      [cto51Origin, 'http://blog.51cto.com'].includes(url.origin) && (!id || match[2] === id)) {
    return `${cto51Origin}/${match[1]}/${match[2]}`
  }
}

export function cto51Fingerprint(title: string, content: string): string {
  return createHash('sha256').update(JSON.stringify([title, content.replace(/\r\n/g, '\n')])).digest('hex')
}

const defaultDraftFields = {
  pid: '', cate_id: '', custom_id: '0', tag: '', abstract: '', banner_type: '0',
  blog_type: '2', copy_code: '', is_hide: '0', top_time: '0', is_comment: '0', is_old: '0',
  work_id: '', class_id: '', subjectId: '', import_type: '-1', invite_code: '', raffle: '', orig: '',
}

function readDraft(html: string, id: string, owner: string): Cto51Draft {
  const form = /\bvar\s+submitForm\s*=\s*\{([\s\S]*?)^\s*\}/m.exec(html)?.[1] ?? ''
  const field = (key: string): string | undefined => {
    const line = new RegExp(`^\\s*${key}\\s*:\\s*("(?:\\\\.|[^"\\\\])*"|'[^'\\r\\n]*'|[-]?[0-9]+)`, 'm').exec(form)?.[1]
    if (!line) return
    if (line[0] === "'") return line.slice(1, -1)
    try { return String(JSON.parse(line)) } catch { return }
  }
  const title = field('title')
  const content = field('content')
  if (accountMenuId(html) !== owner || field('did') !== id || field('is_old') !== '0' || title === undefined || content === undefined) {
    throw new Error('无法回读当前账号的 51CTO Markdown 草稿。')
  }
  const fields = Object.fromEntries(Object.entries(defaultDraftFields).map(([key, fallback]) => [key, field(key) || fallback]))
  return { id, title, content, fields }
}

export function cto51Submission(value: unknown): Cto51Submission | undefined {
  const reply = record(value)
  if (reply.status === 1 && reply.msg === 'success') {
    const data = record(reply.data)
    const direct = cto51ArticleUrl(data.request)
    return { accepted: true, id: itemId(data.blog_id) ?? (direct ? direct.split('/').pop() : undefined) }
  }
  if ((reply.status === 0 || reply.status === -9) && typeof reply.msg === 'string' && reply.msg.trim()) {
    return { rejected: reply.msg.trim().slice(0, 150) }
  }
}

export class Cto51 {
  constructor(private readonly request: Request, private readonly anonymous: Request,
    private readonly identity: () => ReturnType<typeof checkCto51Account>) {}

  async account() {
    const account = await this.identity()
    return account && { ...account, name: account.id }
  }

  private async requireOwner(owner: string) {
    const account = await this.identity()
    if (account?.id !== owner) throw new Error('请先登录保存这份草稿的 51CTO 账号。')
    return account
  }

  async categories(): Promise<Cto51Category[]> {
    const response = await this.request(`${cto51Origin}/category/get-child`, { credentials: 'include', redirect: 'error',
      signal: AbortSignal.timeout(8_000) })
    const result = response.ok ? await response.json() as Reply : undefined
    const categories = result?.status === 1 && Array.isArray(result.data) ? result.data.flatMap((row) => {
      const parent = categoryOption(row)
      const items = record(row).item ?? []
      if (!parent || !Array.isArray(items)) return []
      const children = items.map(categoryOption).filter((child): child is CategoryOption => Boolean(child))
      return children.length === items.length ? [{ ...parent, children }] : []
    }) : []
    if (!categories.length) throw new Error('51CTO 文章分类暂时不可用。')
    return categories
  }

  private async post(url: string, values: Record<string, string>, referer = cto51EditorUrl) {
    const response = await this.request(url, { method: 'POST', credentials: 'include', redirect: 'error',
      signal: AbortSignal.timeout(15_000), body: new URLSearchParams(values), headers: {
        Accept: 'application/json, text/javascript, */*; q=0.01', 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest', Origin: cto51Origin, Referer: referer,
      } })
    if (!response.ok) throw new Error(`51CTO 请求失败（HTTP ${response.status}）。`)
    return await response.json() as Reply
  }

  async draft(owner: string, id: string): Promise<Cto51Draft> {
    if (!itemId(id)) throw new Error('51CTO 草稿编号无效。')
    const response = await this.request(cto51DraftUrl(id), { credentials: 'include', redirect: 'error',
      cache: 'no-store', signal: AbortSignal.timeout(12_000) })
    if (!response.ok) throw new Error(`51CTO 草稿回读失败（HTTP ${response.status}）。`)
    return readDraft(await response.text(), id, owner)
  }

  private async upload(image: Blob): Promise<string> {
    const sign = await this.post(`${cto51Origin}/getUploadSign`, { upload_type: 'image' })
    const { allows, sizeLimit, sign: token } = record(sign.data)
    if (sign.code !== 0 || typeof token !== 'string' || !token || typeof allows !== 'string' || typeof sizeLimit !== 'number') {
      throw new Error('51CTO 未返回有效的图片上传签名。')
    }
    const extension = /^image\/(png|jpe?g|gif|webp)$/.exec(image.type)?.[1]
    if (!extension || !allows.split(',').includes(image.type) || !image.size || image.size > sizeLimit) {
      throw new Error('正文图片不符合 51CTO 当前的格式或大小限制。')
    }
    const name = `${randomUUID()}.${extension}`
    const config = await this.post(`${cto51Origin}/getUploadConfig`, { upload_type: 'image', upload_sign: token, ext: image.type, name })
    const { url, fields: rawFields } = record(config.data)
    const destination = typeof url === 'string' ? URL.parse(url) : null
    const fields = record(rawFields)
    const key = fields.key
    if (config.code !== 0 || destination?.href !== `${uploadOrigin}/` || typeof key !== 'string' ||
        !/^images\/blog\/[\w/-]+\.[\w]+$/.test(key)) throw new Error('51CTO 未返回有效的图片上传配置。')
    const form = new FormData()
    for (const field of ['key', 'policy', 'x-amz-algorithm', 'x-amz-signature', 'x-amz-credential', 'X-Amz-Date']) {
      const value = fields[field]
      if (typeof value !== 'string' || !value) throw new Error('51CTO 图片上传字段缺失。')
      form.append(field, value)
    }
    form.append('Content-Type', image.type)
    form.append('file', image, name)
    const response = await this.anonymous(destination.href, { method: 'POST', body: form, credentials: 'omit',
      redirect: 'error', signal: AbortSignal.timeout(30_000) })
    if (!response.ok) throw new Error(`51CTO 图片上传失败（HTTP ${response.status}）。`)
    return imageCdn + key
  }

  async saveDraft(owner: string, article: Article, existing: string | undefined, saved: (id: string) => Promise<void>,
    readImage: (url: string) => Promise<Blob>, uploading: (index: number, total: number) => void,
    toMarkdown: (html: string, images: string[]) => Promise<string>) {
    const title = article.title.trim()
    if (!title || title.length > 100) throw new Error('51CTO 标题须为 1 至 100 个字符。')
    await this.requireOwner(owner)
    const previous = existing ? await this.draft(owner, existing) : undefined
    const urls = new Map<string, string>()
    const unique = [...new Set(article.images)]
    for (const [index, source] of unique.entries()) {
      uploading(index + 1, unique.length)
      urls.set(source, await this.upload(await readImage(source)))
    }
    const content = await toMarkdown(article.html, article.images.map((source) => urls.get(source)!))
    if (!content.trim()) throw new Error('51CTO 正文为空。')
    const { csrfToken } = await this.requireOwner(owner)
    if (!csrfToken) throw new Error('51CTO 未返回保存草稿所需的会话信息。')
    const result = await this.post(draftEndpoint, { ...defaultDraftFields, ...previous?.fields, title, content,
      blog_id: existing ?? '', did: existing ?? '', _csrf: csrfToken }, existing ? cto51DraftUrl(existing) : cto51EditorUrl)
    const id = itemId(record(result.data).did)
    if (result.status !== 1 || !id || (existing && existing !== id)) throw new Error('51CTO 未确认原草稿保存成功。')
    await saved(id)
    const stored = await this.draft(owner, id)
    const fingerprint = cto51Fingerprint(title, content)
    if (cto51Fingerprint(stored.title, stored.content) !== fingerprint) throw new Error('51CTO 草稿回读与标题、正文或图片顺序不一致。')
    return { id, fingerprint }
  }

  async submit(owner: string, id: string, fingerprint: string | undefined, beforeSend: () => Promise<void>,
    defaults?: Cto51Defaults): Promise<Cto51Submission | undefined> {
    const draft = await this.draft(owner, id)
    if (!fingerprint || cto51Fingerprint(draft.title, draft.content) !== fingerprint) {
      return { rejected: '线上草稿正文已变化，请核对后在编辑器中继续。' }
    }
    const tag = draft.fields.tag.trim() ? draft.fields.tag : (defaults?.tags.join(',') ?? '')
    if (!defaults && (!tag || (!itemId(draft.fields.pid) && !itemId(draft.fields.cate_id)))) {
      return { rejected: '请在默认值设置或草稿中补充平台分类和标签。' }
    }
    if (draft.fields.is_hide !== '0' || draft.fields.banner_type !== '0') {
      return { rejected: '请在编辑器中确认可见性或封面设置。' }
    }
    const categories = await this.categories()
    const existing = draftCategory(draft.fields, categories)
    const category = existing ?? draftCategory(draft.fields, categories, defaults)
    const fillCategory = !existing && category
    const fillTag = tag !== draft.fields.tag
    if (!category && !fillTag) return { rejected: '请在默认值设置或草稿中确认平台一级和二级分类。' }
    const { csrfToken } = await this.requireOwner(owner)
    if (!csrfToken) return { rejected: '请在编辑器中确认会话后提交。' }
    const fields = { ...draft.fields, title: draft.title, content: draft.content, blog_id: id, did: id, tag,
      copy_code: draft.fields.blog_type === '1' ? draft.fields.copy_code : '', _csrf: csrfToken }
    if (fillCategory || fillTag) {
      const update = fillCategory ? { ...fields, pid: fillCategory.parentId, cate_id: fillCategory.categoryId } : fields
      const result = await this.post(draftEndpoint, update, cto51DraftUrl(id))
      if (result.status !== 1 || itemId(record(result.data).did) !== id) return { rejected: '51CTO 未确认默认分类和标签已保存。' }
      const stored = await this.draft(owner, id)
      const storedCategory = draftCategory(stored.fields, categories)
      const sameCategory = category ? storedCategory?.parentId === category.parentId && storedCategory.categoryId === category.categoryId :
        itemId(stored.fields.pid) === itemId(draft.fields.pid) && itemId(stored.fields.cate_id) === itemId(draft.fields.cate_id)
      if (cto51Fingerprint(stored.title, stored.content) !== fingerprint || stored.fields.tag !== tag || !sameCategory) {
        return { rejected: '51CTO 草稿回读与分类、标签或正文不一致。' }
      }
      const current = await this.requireOwner(owner)
      if (!current.csrfToken) return { rejected: '请在编辑器中确认会话后提交。' }
      fields._csrf = current.csrfToken
    }
    if (!category) return { rejected: '请在默认值设置或草稿中确认平台一级和二级分类。' }
    if (!tag) return { rejected: '请在默认值设置或草稿中补充平台标签。' }
    await beforeSend()
    return cto51Submission(await this.post(cto51EditorUrl, { ...fields, pid: category.parentId, cate_id: category.categoryId, check: '1' }, cto51DraftUrl(id)))
  }

  private async list(type: number, title: string, csrfToken: string) {
    const result = await this.post(`${cto51Origin}/creative-center-ajax/list`, { _csrf: csrfToken,
      data: JSON.stringify({ type, blog_type: 0, year: '', month: '', ccid: '', page: 1, q: title }) }, cto51ManagementUrl)
    const { list, pagination } = record(result.data)
    if (result.status !== 1 || !Array.isArray(list)) throw new Error('51CTO 文章管理列表暂时不可用。')
    return { rows: list.map(record), singlePage: pagination === '' }
  }

  async publication(owner: string, id: string, title: string, articleId?: string, finishedAt?: string) {
    const { csrfToken } = await this.requireOwner(owner)
    if (!csrfToken) return
    const target = articleId ?? id
    const [articles, rejected] = await Promise.all([this.list(0, title, csrfToken), this.list(6, title, csrfToken)])
    const matches = (row: Record<string, unknown>) => itemId(row.blog_id) === target && row.title === title
    const article = articles.rows.find(matches)
    let rejectedArticle = rejected.rows.find(matches)
    if (!rejectedArticle && !article && !articleId && title && finishedAt && rejected.singlePage) {
      // 51CTO 的未通过列表只返回正式文章 ID，时间按北京时间显示到分钟。
      const finishedMinute = Math.floor(Date.parse(finishedAt) / 60_000)
      const candidates = rejected.rows.filter((row) => {
        if (row.title !== title || !itemId(row.blog_id) || typeof row.add_time_str !== 'string' ||
            !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(row.add_time_str)) return false
        const time = Date.parse(`${row.add_time_str.replace(' ', 'T')}:00+08:00`)
        return time / 60_000 === finishedMinute
      })
      if (candidates.length === 1) [rejectedArticle] = candidates
    }
    if (rejectedArticle) {
      const reason = typeof rejectedArticle.reason === 'string' ? rejectedArticle.reason.trim().slice(0, 150) : ''
      return { audit: 'rejected' as const, articleId: itemId(rejectedArticle.blog_id), reason }
    }
    if (String(article?.type) === '1') return { audit: 'reviewing' as const }
    if (String(article?.type) !== '2') return
    const url = cto51ArticleUrl(article?.blog_url, target)
    if (!url) return
    const visibility = await this.publicStatus(url).catch(() => 'unknown')
    if (visibility === 'published') return { url }
    if (visibility === 'missing') return
    const { rows: publicItems } = await this.list(2, title, csrfToken)
    if (publicItems.some((row) => matches(row) && String(row.type) === '2' && cto51ArticleUrl(row.blog_url, target) === url)) return { url }
  }

  async publicStatus(url: string): Promise<'published' | 'missing' | 'unknown'> {
    if (!cto51ArticleUrl(url)) return 'unknown'
    const response = await this.anonymous(url, { credentials: 'omit', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(10_000) })
    if ([404, 410].includes(response.status)) return 'missing'
    if (!response.ok) return 'unknown'
    const html = await response.text()
    const hasUrl = (html.match(/<(?:meta|link)\b[^>]*>/gi) ?? []).some((tag) =>
      (attribute(tag, 'property') === 'og:url' || attribute(tag, 'rel') === 'canonical') &&
      cto51ArticleUrl(attribute(tag, 'content') ?? attribute(tag, 'href')) === url)
    return hasUrl && /<[^>]+\bclass=["'][^"']*\barticle-content\b/i.test(html) ? 'published' : 'unknown'
  }
}

export async function watchCto51Submission(client: Debugger, draftId: string, receive: (reply: Cto51Submission) => void) {
  const requests = new Set<string>()
  let active = true
  const read = async (requestId: string) => {
    try {
      const { body, base64Encoded } = await client.sendCommand('Network.getResponseBody', { requestId })
      const result = cto51Submission(JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body))
      if (active && result) receive(result)
    } catch { /* 无法读取应答时由文章管理核对。 */ }
  }
  const onMessage = (_event: unknown, method: string, params: { requestId: string; request?: { url: string; method: string; postData?: string } }) => {
    if (method === 'Network.requestWillBeSent' && params.request?.url === cto51EditorUrl && params.request.method === 'POST' &&
        new URLSearchParams(params.request.postData).get('did') === draftId) requests.add(params.requestId)
    if (method === 'Network.loadingFinished' && requests.delete(params.requestId)) void read(params.requestId)
    if (method === 'Network.loadingFailed') requests.delete(params.requestId)
  }
  if (client.isAttached()) throw new Error('51CTO 编辑器的发布请求监听被占用。')
  client.attach()
  const close = () => {
    active = false
    client.removeListener('message', onMessage)
    if (client.isAttached()) client.detach()
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    client.on('message', onMessage)
    await Promise.race([client.sendCommand('Network.enable', { maxPostDataSize: 8 * 1024 * 1024 }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('51CTO 编辑器请求监听超时。')), 3_000)
      })])
  } catch (error) {
    close()
    throw error
  } finally {
    clearTimeout(timer)
  }
  return close
}
