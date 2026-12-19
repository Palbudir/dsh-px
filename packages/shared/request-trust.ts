interface Request {
  method?: string
  url?: string
  headers?: Record<string, string | string[] | undefined>
}
interface Response {
  writeHead: (status: number, headers: Record<string, string>) => unknown
  end: (body: string) => unknown
}
/** Public DSH Connection contract: 0.3+ uses `admit()`, legacy mocks/0.2 use `requestRejection()`. */
export interface HostAuthentication {
  admit?(request: {
    headers: Record<string, string | string[] | undefined>
    method?: string
    url?: string
  }): { rejection: 401 | 403 | 503 } | { peer: unknown }
  requestRejection?(request: {
    headers: Record<string, string | string[] | undefined>
  }): 401 | 403 | undefined
}

const CORDIS_ORIGINAL = Symbol.for('cordis.original')

/** Keep authentication with the host instead of treating loopback access as a login. */
export function rejectUnauthenticatedRequest(
  req: Request,
  res: Response,
  connection: HostAuthentication | undefined
): boolean {
  // Cordis 4.2 wraps Services in a caller-scoped traceable Proxy; invoking admit() through that proxy
  // makes HostConnectionService read `this.authentication` against the caller's inject list and throw
  // `cannot get property "connection.authentication" without inject`. Unwrap to the raw service target.
  const target =
    connection && typeof connection === 'object'
      ? (((connection as Record<symbol, HostAuthentication | undefined>)[CORDIS_ORIGINAL] as
          HostAuthentication | undefined) ?? connection)
      : connection
  let rejection: 401 | 403 | 503 | undefined
  if (target && typeof target.admit === 'function') {
    const admitted = target.admit({
      headers: req.headers ?? {},
      method: req.method,
      url: req.url
    })
    rejection = admitted && 'rejection' in admitted ? admitted.rejection : undefined
  } else if (target && typeof target.requestRejection === 'function') {
    rejection = target.requestRejection({ headers: req.headers ?? {} })
  } else if (target) {
    rejection = 503
  }
  if (!connection || rejection !== undefined) {
    res.writeHead(connection ? rejection! : 503, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    })
    res.end(
      JSON.stringify({
        code: connection ? 'HOST_AUTH_REQUIRED' : 'HOST_AUTH_UNAVAILABLE',
        error: '请通过宿主提供的登录入口连接此服务。'
      })
    )
    return true
  }
  return rejectUntrustedRequest(req, res)
}
/** Local browser-origin/DNS-rebinding fence, matching the bundled DSH deployment.
 * This is not account authentication: trusted local non-browser callers remain supported.
 */
export function trustedLocalRequest(req: Request): boolean {
  const headers = req.headers ?? {},
    host = headers.host,
    origin = headers.origin
  if (typeof host !== 'string' || headers['sec-fetch-site'] === 'cross-site') return false
  try {
    const target = new URL('http://' + host)
    if (target.username || target.password || target.pathname !== '/' || target.search || target.hash)
      return false
    const parts = target.hostname.split('.')
    const loopback =
      target.hostname === 'localhost' ||
      target.hostname === '[::1]' ||
      (parts.length === 4 &&
        parts[0] === '127' &&
        parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255))
    if (!loopback) return false
    if (origin === undefined) return true
    if (typeof origin !== 'string') return false
    const source = new URL(origin)
    // Edge may omit the port in Origin. A present, different port is not ours.
    return (
      ['http:', 'https:'].includes(source.protocol) &&
      source.hostname === target.hostname &&
      (!source.port || source.port === target.port)
    )
  } catch {
    return false
  }
}
export function rejectUntrustedRequest(req: Request, res: Response): boolean {
  if (trustedLocalRequest(req)) return false
  res.writeHead(403, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(
    JSON.stringify({
      code: 'UNTRUSTED_REQUEST',
      error: '此请求的来源不受信任，请从本机 DSH-PX 界面重试。',
      retryable: false
    })
  )
  return true
}
