import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { Orchestrator } from './scheduler.js'

export async function serveStatus(runtime: Orchestrator, port: number) {
  const html = await readFile(new URL('./dashboard.html', import.meta.url))
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    )
    function json(status: number, body: unknown) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(body))
    }
    function error(status: number, code: string, message: string) {
      json(status, { error: { code, message } })
    }
    const path = req.url?.split('?')[0] ?? ''
    const detail = /^\/api\/v1\/([^/]+)$/.exec(path)?.[1]
    if (path !== '/' && !detail) return error(404, 'not_found', 'Unknown route')
    const method = path === '/api/v1/refresh' ? 'POST' : 'GET'
    if (req.method !== method) {
      res.setHeader('Allow', method)
      return error(405, 'method_not_allowed', 'Use ' + method)
    }
    if (path === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(html)
      return
    }
    if (runtime.stopped) return error(503, 'unavailable', 'Scheduler is shutting down')
    try {
      if (path === '/api/v1/state') return json(200, runtime.snapshot())
      if (path === '/api/v1/refresh') {
        const origin = req.headers.origin
        if (origin && origin !== 'http://' + req.headers.host)
          return error(403, 'invalid_origin', 'Use the local dashboard')
        return json(202, runtime.requestRefresh())
      }
      const row = runtime.detail(decodeURIComponent(detail!))
      if (!row) return error(404, 'issue_not_found', 'Unknown issue identifier')
      json(200, row)
    } catch (e) {
      if (e instanceof URIError) return error(400, 'bad_request', 'Invalid URL encoding')
      error(503, 'unavailable', 'Runtime state unavailable')
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('Unable to read the local address')
  return {
    url: 'http://127.0.0.1:' + address.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}
