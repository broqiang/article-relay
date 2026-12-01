import { createHash, randomUUID } from 'node:crypto'
import { replaceArticleImages } from './article-images.js'
import type { Article } from './wechat.js'

export const sspaiOrigin = 'https://sspai.com'
export const sspaiAccountUrl = `${sspaiOrigin}/setting/account`
export const sspaiSessionCookie = 'sspai_jwt_token'
export const sspaiWeChatCallback = 'http://sspai.com/callback/weixin'
export const sspaiManagementUrl = `${sspaiOrigin}/my/post/publish`
const apiRoot = `${sspaiOrigin}/api/v1`
const editorArticle = '/matrix/editor/article'
const editorUpdate = `${editorArticle}/update`
export const sspaiUpdateUrl = `${apiRoot}${editorUpdate}`
const imageCdn = 'https://cdnfile.sspai.com/'
const uploadOrigin = 'https://upload.qiniup.com/'

type Request = (url: string, init: RequestInit) => Promise<Response>
type ApiResponse = { error?: unknown; msg?: unknown; data?: unknown }
type SspaiRecord = Record<string, unknown>
type Account = { id: string; name: string; slug?: string; verified: boolean; newAuthor: boolean }
type Draft = SspaiRecord & { id: number; type: number; title_last: string; body_last: string; token: string }

function record(value: unknown): SspaiRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as SspaiRecord : undefined
}

function articleId(value: unknown): string | undefined {
  const id = typeof value === 'string' || Number.isSafeInteger(value) ? String(value) : ''
  if (/^[1-9]\d*$/.test(id)) return id
}

export const sspaiDraftUrl = (id: string): string => `${sspaiOrigin}/write/${id}`
export const sspaiArticleUrl = (id: string): string => `${sspaiOrigin}/post/${id}`

function requestOptions(token?: string): RequestInit {
  return {
    headers: token ? { Accept: 'application/json', Authorization: `Bearer ${token}` } : { Accept: 'application/json' },
    cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(12_000),
  }
}

async function accountInfo(request: Request, token?: string): Promise<Account | null> {
  if (!token) return null
  const response = await request(`${apiRoot}/user/info/get`, requestOptions(token))
  if (response.status === 401) return null
  if (!response.ok) throw new Error(`少数派登录状态检查失败（HTTP ${response.status}）。`)

  const info = await response.json() as ApiResponse
  if (info?.error === 3004) return null
  const data = record(info?.data)
  const id = articleId(data?.id)
  const name = data?.nickname
  if (info?.error !== 0 || !id || typeof name !== 'string' || !name.trim()) {
    throw new Error('少数派未返回有效的账号信息。')
  }
  const slug = typeof data?.slug === 'string' && data.slug ? data.slug : undefined
  return { id, name: name.trim(), slug, verified: data?.id_card_auth === true, newAuthor: data?.apply_audit_permissions === false }
}

// Runs in the local workspace renderer. Ignore editor wrappers and CDN rendering parameters.
export function sspaiBodyEvidence(html: string): string {
  const body = document.createElement('template')
  body.innerHTML = html
  const images = Array.from(body.content.querySelectorAll('img'), (image) => {
    try {
      const url = new URL(image.getAttribute('src') ?? '')
      if (url.origin === 'https://cdnfile.sspai.com') return url.pathname
    } catch { /* The image is not a valid CDN reference. */ }
    return null
  })
  const links = Array.from(body.content.querySelectorAll('a[href]'), (link) => link.getAttribute('href'))
  const text = (body.content.textContent ?? '').replace(/\s+/g, '')
  return images.includes(null) || (!text && !images.length) ? '' : JSON.stringify({ text, images, links })
}

function fingerprint(evidence: string): string {
  return evidence ? createHash('sha256').update(evidence).digest('hex') : ''
}

export function sspaiManualSubmission(body: string): string | undefined {
  try {
    const data = record(JSON.parse(body))
    if (data?.delete_status === false && (data.type === 2 || data.type === 5)) return articleId(data.id)
  } catch { /* The editor request has no article identifier. */ }
}

export class Sspai {
  constructor(
    private readonly request: Request,
    private readonly anonymousRequest: Request,
    private readonly token: () => Promise<string | undefined>,
  ) {}

  async account() {
    return accountInfo(this.request, await this.token())
  }

  private async authenticated(owner: string) {
    const token = await this.token()
    const account = token ? await accountInfo(this.request, token) : null
    if (!token || account?.id !== owner) throw new Error('请先登录保存这份草稿的少数派账号。')
    return { token, account }
  }

  private async api(token: string, path: string, data?: SspaiRecord) {
    const defaults = requestOptions(token)
    const response = await this.request(`${apiRoot}${path}`, data ? {
      ...defaults, method: 'POST', headers: { ...defaults.headers, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    } : defaults)
    if (response.status === 401) return { error: 3004, msg: '请先登录少数派。' }
    if (!response.ok) {
      if ([400, 403, 422].includes(response.status)) {
        const rejected = await response.json().catch(() => undefined) as ApiResponse | undefined
        if (typeof rejected?.error === 'number' && rejected.error !== 0) return rejected
      }
      throw new Error(`少数派请求失败（HTTP ${response.status}）。`)
    }
    const result = await response.json() as ApiResponse
    if (typeof result?.error !== 'number') throw new Error('少数派返回了无法识别的结果。')
    return result
  }

  private async readDraft(token: string, id: string): Promise<Draft | undefined> {
    if (!articleId(id)) throw new Error('少数派稿件编号无效。')
    const result = await this.api(token, `${editorArticle}/single/info/get?id=${id}`)
    const data = record(result.data)
    if (result.error === 2007 || (result.error === 0 && articleId(data?.id) === id && data?.delete_status === true)) return undefined
    if (result.error !== 0 || articleId(data?.id) !== id || typeof data?.id !== 'number' ||
        typeof data.type !== 'number' || typeof data.title_last !== 'string' || typeof data.body_last !== 'string' ||
        typeof data.token !== 'string' || !data.token || data.delete_status !== false) {
      throw new Error('无法核实这份少数派稿件。请在少数派文章管理中查看。')
    }
    return data as Draft
  }

  async draft(owner: string, id: string): Promise<boolean> {
    const { token } = await this.authenticated(owner)
    return (await this.readDraft(token, id))?.type === 4
  }

  async articleRemoved(owner: string, id: string): Promise<boolean> {
    const { token } = await this.authenticated(owner)
    return !await this.readDraft(token, id)
  }

  private async upload(token: string, image: Blob) {
    const extension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif' }[image.type]
    if (!extension || !image.size || image.size > 5 * 1024 * 1024) {
      throw new Error('少数派正文图片须为 JPG、PNG 或 GIF，大小不得超过 5 MB。')
    }
    const filename = `${randomUUID()}.${extension}`
    const signature = await this.api(token, `/matrix/editor/attachment/upload/token/get?cname=${filename}`)
    const data = record(signature.data)
    const key = data?.key
    if (signature.error !== 0 || typeof data?.token !== 'string' || !data.token || typeof key !== 'string' ||
        !key.split('/').every((segment) => /^[a-z\d_-][a-z\d._-]*$/i.test(segment))) {
      throw new Error('少数派没有返回有效的图片上传凭据。')
    }
    const form = new FormData()
    form.append('file', image, filename)
    form.append('token', data.token)
    form.append('key', key)
    const response = await this.anonymousRequest(uploadOrigin, {
      method: 'POST', body: form, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(25_000),
    })
    if (!response.ok || (await response.json() as { key?: unknown })?.key !== key) {
      throw new Error('少数派没有确认图片上传成功。')
    }
    return `<figure class="image"><img src="${imageCdn}${key}"></figure>`
  }

  async saveDraft(
    owner: string, article: Article, existing: string | undefined, onDraft: (id?: string) => Promise<void>,
    readImage: (url: string) => Promise<Blob>, onUpload: (index: number, total: number) => void,
    evidence: (body: string) => Promise<string>,
  ) {
    const { token } = await this.authenticated(owner)
    const previous = existing ? await this.readDraft(token, existing) : undefined
    if (previous && previous.type !== 4) throw new Error('这份少数派稿件已离开草稿状态，请先在文章管理中核对。')
    if (existing && !previous) await onDraft()
    const body = await replaceArticleImages(article, async (url, index, total) => {
      onUpload(index, total)
      return this.upload(token, await readImage(url))
    })
    const expected = await evidence(body)
    if (!article.title.trim() || !expected) throw new Error('少数派稿件标题或正文为空。')

    const fields = { title: article.title, title_last: article.title, body, body_last: body, type: 4, delete_status: false }
    const reply = previous ? await this.api(token, editorUpdate, { ...previous, ...fields }) :
      await this.api(token, `${editorArticle}/add`, { ...fields, banner: '', banner_id: 0, allow_comment: true, tags: [], custom_tags: [] })
    const id = previous ? existing : articleId(record(reply.data)?.id)
    if (reply.error !== 0 || !id) throw new Error('少数派未确认草稿保存成功。')
    await onDraft(id)
    const draft = await this.readDraft(token, id)
    if (draft?.type !== 4 || draft.title_last !== article.title || await evidence(draft.body_last) !== expected) {
      throw new Error('少数派草稿回读与标题、正文或图片不一致。')
    }
    return { id, fingerprint: fingerprint(expected) }
  }

  async submit(
    owner: string, id: string, title: string, expected: string | undefined,
    evidence: (body: string) => Promise<string>, beforeSubmit: () => Promise<void>,
  ): Promise<{ missing: true } | { saved: string } | { reviewing: boolean }> {
    const { token, account } = await this.authenticated(owner)
    const draft = await this.readDraft(token, id)
    if (!draft) return { missing: true }
    if (draft.type !== 4) return { reviewing: false }
    const handoff = (message: string) => ({ saved: `少数派草稿已保存。${message}可打开草稿继续处理。` })
    if (!expected || draft.title_last !== title || fingerprint(await evidence(draft.body_last)) !== expected) {
      return handoff('线上草稿内容已变化。')
    }
    if (!account.verified) return handoff('请先完成少数派实名认证。')
    if (draft.benefits_statement_on === true && !articleId(draft.benefits_statement_id)) {
      return handoff('请补充利益相关声明。')
    }

    await beforeSubmit()
    const result = await this.api(token, editorUpdate, {
      ...draft, type: 5, delete_status: false, title: draft.title_last, body: draft.body_last,
    })
    if (result.error === 0) return { reviewing: account.newAuthor }
    const detail = typeof result.msg === 'string' ? result.msg.trim().slice(0, 150) : ''
    return handoff(detail ? `平台提示「${detail}」。` : '平台未接受提交。')
  }

  async publicStatus(id: string, ownerSlug?: string): Promise<'published' | 'missing' | 'unknown'> {
    if (!articleId(id)) return 'unknown'
    const response = await this.anonymousRequest(`${apiRoot}/article/info/get?id=${id}&view=second&support_webp=true`, requestOptions())
    if (!response.ok) return 'unknown'
    const result = await response.json() as ApiResponse
    if (result?.error === 1003 && !result.data) return 'missing'
    const article = record(result?.data)
    if (result?.error !== 0 || !ownerSlug || articleId(article?.id) !== id || record(article?.author)?.slug !== ownerSlug ||
        article?.is_preview !== false || typeof article.released_time !== 'number' || article.released_time <= 0 ||
        typeof article.body !== 'string' || !article.body.trim()) return 'unknown'
    return 'published'
  }

  async publication(owner: string, id: string, ownerSlug?: string) {
    if (await this.publicStatus(id, ownerSlug).catch(() => 'unknown') === 'published') return 'published'
    const { token, account } = await this.authenticated(owner)
    if (account.slug && account.slug !== ownerSlug && await this.publicStatus(id, account.slug).catch(() => 'unknown') === 'published') {
      return 'published'
    }
    const result = await this.api(token, '/user/signed/article/page/get?limit=99&offset=0').catch(() => undefined)
    const audit = result?.error === 0 && Array.isArray(result.data) ?
      result.data.map(record).find((item) => articleId(item?.id) === id)?.status : undefined
    if (audit === 1) return 'rejected'
    if (audit === 2) return 'reviewing'
    const draft = await this.readDraft(token, id).catch(() => undefined)
    if (draft && [1, 2].includes(draft.type)) return 'reviewing'
    return 'unknown'
  }
}
