// vision-prompt.mjs — 粘贴图片自动转发到 analyze_image 工具（host 行）
//
// 拦截 /api/session.prompt（WebServer 路由最长前缀优先，本路由遮蔽 /api 通道）：
// - 请求体含图片、且当前会话模型明确不支持图像输入时：把图片落盘为附件
//   （ctx.attachments），将图片部分原位改写为文本提示（携带附件 ID），转发给
//   真实 api-proxy 处理；模型随后调用 analyze_image 工具（attachment 参数），
//   由 Kimi 视觉模型分析图片并返回文字。
// - 其余情况（无图片 / 会话模型支持图像 / 能力未知 / 解析失败 / 改写失败）：
//   原样转发，绝不吞掉或篡改请求。
//
// 安全：逐行复刻 client-connection 的 /api 信任护栏（DNS rebinding 与跨站
// 防御）；请求体上限与 http-bridge 一致（413）。
// 拦截失败一律降级为原样转发：任何异常都退回官方行为（图片被官方准入拒绝并
// 给出明确错误），不会让客户端挂起或收到畸形响应。

import { toFetchHandler } from '@deepseek-ai/dsh-host-apiproxy'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

const PROMPT_PATH = '/api/session.prompt'
const MAX_BODY_BYTES = 167772160 // 与 client-connection maxRequestBodyBytes 默认一致

// 诊断追踪：写入 $DSH_HOME/vision-trace.log（$DSH_HOME 不可用时退回 os.tmpdir）
const TRACE_FILE = (() => {
  try {
    return join(process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? '.', '.dsh'), 'vision-trace.log')
  } catch {
    return 'vision-trace.log'
  }
})()

function trace(apiCtx, line) {
  try {
    appendFileSync(TRACE_FILE, `${new Date().toISOString()} ${line}\n`)
  } catch {
    try {
      apiCtx.logger.warn(`vision-prompt trace: ${line}`)
    } catch { /* 忽略 */ }
  }
}

export default {
  name: 'vision-prompt',
  inject: ['webServer'],
  apply(ctx, config) {
    ctx.inject(['apiProxy'], (apiCtx) => {
      trace(apiCtx, 'apply: apiProxy inject fired')
      const realFetch = toFetchHandler(apiCtx.apiProxy)
      const route = {
        kind: 'prefix',
        path: PROMPT_PATH,
        handler: (req, res) => handle(apiCtx, req, res, realFetch),
      }
      apiCtx.effect(() => apiCtx.webServer.register(route), 'vision-prompt: shadow /api/session.prompt')
      trace(apiCtx, 'apply: route registered')
      // 自检：真实 realm 的字节能否走通 attachments.saveImage（与改写路径完全一致）
      ;(async () => {
        try {
          const att = apiCtx.get('attachments')
          if (!att) { trace(apiCtx, 'selftest: attachments 缺失'); return }
          const png = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
            'base64'
          )
          const ref = await att.saveImage({ data: new Uint8Array(png), mediaType: 'image/png', name: 'selftest.png' })
          trace(apiCtx, `selftest: saveImage OK -> ${ref.attachmentId} ${ref.mediaType} ${ref.width}x${ref.height}`)
          const stored = await att.readImage(ref, undefined)
          trace(apiCtx, `selftest: readImage OK -> ${stored.data.byteLength} bytes`)
        } catch (error) {
          trace(apiCtx, `selftest: FAIL ${error instanceof Error ? (error.stack || error.message) : String(error)}`)
        }
      })()
    })
  },
}

// 命名导出仅供单元测试使用；Loader 只消费 default，不受影响。
export { handle, rewritePrompt, isTrustedApiRequest }

/** 拦截入口：信任护栏 → 读体 → 改写决策 → 转发。 */
async function handle(apiCtx, req, res, realFetch) {
  trace(apiCtx, `handle: enter ${req.method} ${req.url} host=${req.headers?.host}`)
  const trustedHosts = apiCtx.get('webRuntime')?.trustedHosts ?? []
  if (!isTrustedApiRequest(req.headers, trustedHosts)) {
    trace(apiCtx, 'handle: FENCE REJECT')
    res.writeHead(403)
    res.end('forbidden')
    return
  }
  const declaredLength = req.headers['content-length']
  if (declaredLength !== undefined && Number(declaredLength) > MAX_BODY_BYTES) {
    res.writeHead(413, { connection: 'close' })
    res.end()
    req.destroy()
    return
  }
  const chunks = []
  let received = 0
  for await (const chunk of req) {
    received += chunk.byteLength
    if (received > MAX_BODY_BYTES) {
      res.writeHead(413, { connection: 'close' })
      res.end()
      req.destroy()
      return
    }
    chunks.push(chunk)
  }
  const rawBody = Buffer.concat(chunks)
  trace(apiCtx, `handle: body ${rawBody.length} bytes`)
  let message = null
  try {
    message = JSON.parse(rawBody.toString('utf8'))
  } catch { /* 交由真实处理器给出规范错误 */ }
  let rewritten = null
  if (
    message &&
    message.type === 'client-request' &&
    message.method === 'session.prompt' &&
    message.payload &&
    typeof message.payload === 'object'
  ) {
    try {
      rewritten = await rewritePrompt(apiCtx, message)
      trace(apiCtx, `handle: rewrite result = ${rewritten === null ? 'null (passthrough)' : 'REWRITTEN'}`)
    } catch (error) {
      trace(apiCtx, `handle: rewrite THREW: ${error instanceof Error ? (error.stack || error.message) : String(error)}`)
      apiCtx.logger.warn(`vision-prompt: rewrite failed (${error instanceof Error ? error.message : String(error)}), forwarding original request`)
    }
  } else {
    trace(apiCtx, `handle: non-prompt envelope (${message?.method ?? 'unparsed'}), passthrough`)
  }
  await forward(apiCtx, req, res, realFetch, rawBody, rewritten)
}

/**
* 有图片且当前模型明确不支持图像 → 改写为文本提示（附件落盘，携带附件 ID）；
* 其余情况返回 null（原样转发）。返回的新封套只替换 content，保留其余字段。
*/
async function rewritePrompt(apiCtx, message) {
  const payload = message.payload
  const content = payload.content
  if (!Array.isArray(content)) { trace(apiCtx, 'rewrite: content 非数组, passthrough'); return null }
  const imageParts = content.filter((part) => part && typeof part === 'object' && part.type === 'image')
  if (imageParts.length === 0) { trace(apiCtx, 'rewrite: 无图片, passthrough'); return null }

  // 当前会话模型能力（与官方准入读取同一来源：logged header → 全局默认）
  const agents = apiCtx.get('agents')
  const sessionId = payload.sessionId
  const agent = typeof sessionId === 'string' && agents ? agents.get(sessionId) : undefined
  if (!agent) { trace(apiCtx, `rewrite: agent 未找到 (sessionId=${String(sessionId)}), passthrough`); return null }
  let config = agent.session.requestHeader()?.config
  if (!config) {
    const defaults = apiCtx.get('agentDefaultModel')
    config = defaults?.currentSelection?.() ?? null
  }
  if (!config?.provider || !config?.model) { trace(apiCtx, 'rewrite: config 缺失, passthrough'); return null }
  trace(apiCtx, `rewrite: config = ${config.provider}/${config.model}`)
  const llm = apiCtx.get('llm')
  if (!llm) { trace(apiCtx, 'rewrite: llm 缺失, passthrough'); return null }
  const info = await llm.resolveModelInfo(config.provider, config.model)
  const modalities = info.inputModalities
  trace(apiCtx, `rewrite: inputModalities = ${JSON.stringify(modalities)}`)
  if (modalities === undefined || modalities.includes('image')) { trace(apiCtx, 'rewrite: 视觉/未知能力, passthrough'); return null }

  const attachments = apiCtx.get('attachments')
  if (!attachments) { trace(apiCtx, 'rewrite: attachments 缺失, passthrough'); return null }
  const limits = attachments.imageLimits
  if (imageParts.length > limits.maxImagesPerMessage) throw new Error('too many images')
  const saved = []
  let total = 0
  for (const part of imageParts) {
    if (typeof part.data !== 'string' || typeof part.mediaType !== 'string') throw new Error('malformed image part')
    const data = Buffer.from(part.data, 'base64')
    if (data.length === 0 || data.toString('base64') !== part.data) throw new Error('non-canonical base64')
    total += data.byteLength
    if (total > limits.maxMessageImageBytes) throw new Error('images too large')
    trace(apiCtx, `rewrite: saveImage ${part.mediaType} ${data.length} bytes`)
    const ref = await attachments.saveImage({
      data: new Uint8Array(data),
      mediaType: part.mediaType,
      ...(typeof part.name === 'string' ? { name: part.name } : {}),
    })
    trace(apiCtx, `rewrite: saveImage OK -> ${ref.attachmentId}`)
    saved.push(ref)
  }
  const newContent = []
  for (const part of content) {
    if (part && typeof part === 'object' && part.type === 'image') {
      const ref = saved.shift()
      if (!ref) continue
      const refJson = JSON.stringify({
        attachmentId: String(ref.attachmentId),
        mediaType: ref.mediaType,
        bytes: ref.bytes,
        width: ref.width,
        height: ref.height,
        ...(typeof ref.name === 'string' ? { name: ref.name } : {}),
      })
      newContent.push({
        type: 'text',
        text:
          `【用户粘贴了一张图片。请调用 analyze_image 工具，attachment 参数必须原样传入以下 JSON（不要省略或改写任何字段）：${refJson}】`,
      })
    } else {
      newContent.push(part)
    }
  }
  return { ...message, payload: { ...payload, content: newContent } }
}

/** 转发（原样或改写后）并中继响应；客户端断开时中止转发。 */
async function forward(apiCtx, req, res, realFetch, rawBody, rewritten) {
  const abort = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) abort.abort()
  })
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([, v]) => typeof v === 'string'))
  const body = rewritten ? Buffer.from(JSON.stringify(rewritten), 'utf8') : rawBody
  const request = new Request(new URL(req.url ?? '/', 'http://dsh.internal'), {
    method: req.method ?? 'GET',
    headers,
    ...(body.length > 0 ? { body } : {}),
    signal: abort.signal,
  })
  const response = await realFetch.fetch(request)
  res.writeHead(response.status, Object.fromEntries(response.headers.entries()))
  if (response.body === null) {
    res.end()
    return
  }
  for await (const chunk of response.body) {
    if (!res.write(chunk)) await new Promise((resolve) => {
      const done = () => {
        res.off('drain', done)
        res.off('close', done)
        resolve()
      }
      res.once('drain', done)
      res.once('close', done)
    })
  }
  res.end()
}

// ── 信任护栏（复刻 dsh-client-connection 的 isTrustedApiRequest）─────────────

function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return parts.length === 4 && parts[0] === '127' && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

function parseAuthority(authority) {
  try {
    return new URL(`http://${authority}`)
  } catch {
    return undefined
  }
}

function canonicalAuthority(entry, entryUrl) {
  const port = entryUrl.port !== '' ? entryUrl.port : new URL(`https://${entry}`).port
  return port === '' ? entryUrl.hostname : `${entryUrl.hostname}:${port}`
}

function isTrustedAuthority(hostUrl, trustedHosts) {
  return trustedHosts.some((entry) => {
    const entryUrl = parseAuthority(entry)
    if (entryUrl === undefined) return false
    return canonicalAuthority(entry, entryUrl) === entryUrl.hostname
      ? entryUrl.hostname === hostUrl.hostname
      : entryUrl.host === hostUrl.host
  })
}

function isTrustedApiRequest(headers, trustedHosts) {
  const host = headers?.host
  if (host === undefined) return false
  const hostUrl = parseAuthority(host)
  if (hostUrl === undefined) return false
  if (!isLoopbackHostname(hostUrl.hostname) && !isTrustedAuthority(hostUrl, trustedHosts)) return false
  if (headers['sec-fetch-site'] === 'cross-site') return false
  const origin = headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}
