import { SymphonyError, nonblank, object, type Fields } from './core.js'
import { configError, responseError } from './issue.js'
import { expand, reference } from './workflow.js'

function rateLimited(): never {
  throw new SymphonyError('tracker_rate_limited', 'GitHub rate limit reached')
}

export class GitHubClient {
  readonly api: string
  readonly secretEnvironmentNames: string[]
  readonly #token: string

  constructor(provider: Fields, env: NodeJS.ProcessEnv) {
    const token =
      provider.token === undefined ? (env.GITHUB_TOKEN ?? env.GH_TOKEN) : expand(provider.token, env)
    if (!nonblank(token)) throw new SymphonyError('missing_tracker_secret', 'Provide a GitHub token')
    this.#token = token.trim()
    const custom = reference(provider.token)
    this.secretEnvironmentNames = [
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'GITHUB_ENTERPRISE_TOKEN',
      'GH_ENTERPRISE_TOKEN',
      ...(custom ? [custom] : []),
    ]
    const api = provider.api_url === undefined ? 'https://api.github.com' : expand(provider.api_url, env)
    if (!nonblank(api) || !URL.canParse(api)) configError('api_url')
    const url = new URL(api)
    const local = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !local))
      configError('api_url')
    this.api = url.href.replace(/\/+$/, '')
  }

  async #request(url: string, signal?: AbortSignal, body?: Fields, allowMissing = false) {
    const timeout = AbortSignal.timeout(30_000)
    let response: Response
    try {
      response = await fetch(url, {
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: 'Bearer ' + this.#token,
          Accept: 'application/vnd.github+json',
          ...(body && { 'Content-Type': 'application/json' }),
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
    } catch {
      throw new SymphonyError('tracker_request', 'GitHub request failed')
    }
    const { status, headers } = response
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      if (allowMissing && status === 404) return undefined
      if (
        status === 429 ||
        (status === 403 && (headers.get('x-ratelimit-remaining') === '0' || headers.has('retry-after')))
      )
        rateLimited()
      if (status === 401 || status === 403)
        throw new SymphonyError('tracker_auth', 'Check GitHub token permissions')
      throw new SymphonyError('tracker_status', 'GitHub returned HTTP ' + status)
    }
    let data: unknown
    try {
      data = await response.json()
    } catch {
      responseError()
    }
    return { data, headers }
  }

  async issue(repo: string, id: string, signal?: AbortSignal) {
    const response = await this.#request(
      this.api + '/repos/' + repo + '/issues/' + id,
      signal,
      undefined,
      true,
    )
    if (!response) return undefined
    if (!object(response.data) || String(response.data.number) !== id) responseError()
    return response.data
  }

  async *issues(repo: string, state: string, signal?: AbortSignal) {
    const base = this.api + '/repos/' + repo + '/issues'
    for (let page = 1; ; page++) {
      const params = new URLSearchParams({
        state,
        sort: 'created',
        direction: 'asc',
        per_page: '100',
        page: String(page),
      })
      const response = await this.#request(base + '?' + params, signal)
      if (!response || !Array.isArray(response.data)) responseError()
      yield response.data as unknown[]
      const link = response.headers.get('link') ?? ''
      const next = /<([^>]+)>\s*;\s*rel="next"/i.exec(link)?.[1]
      if (!next) return
      // Build each request from the configured endpoint, even when a proxy supplies absolute links.
      if (!URL.canParse(next, base) || new URL(next, base).searchParams.get('page') !== String(page + 1))
        throw new SymphonyError('tracker_pagination', 'Invalid GitHub page sequence')
    }
  }

  async query(query: string, variables: Fields, signal?: AbortSignal) {
    const url = this.api.replace(/\/api\/v3$/, '/api') + '/graphql'
    const response = await this.#request(url, signal, { query, variables })
    const result = response?.data
    if (!object(result)) responseError()
    if (result.errors !== undefined) {
      if (!Array.isArray(result.errors)) responseError()
      if (
        result.errors.some(
          (e) =>
            object(e) &&
            (e.type === 'RATE_LIMITED' || (object(e.extensions) && e.extensions.code === 'RATE_LIMITED')),
        )
      )
        rateLimited()
      if (result.errors.length) responseError()
    }
    if (!object(result.data)) responseError()
    return result.data
  }
}
