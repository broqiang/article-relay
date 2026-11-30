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
