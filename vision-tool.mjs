// vision-tool.mjs — 图像识别路由工具插件（host 行）
//
// 注册一个全局工具 analyze_image：读取本地图片文件，转发给 Kimi Code
// 视觉模型（kimi-for-coding，OpenAI 兼容协议）处理，返回文字结果。
// 当前 DeepSeek 模型不支持图像输入，需要理解图片内容时由本工具完成
// "图像路由"：文本模型收到图片后不自已处理，而是调用本工具转发。
//
// 挂载方式：web profile 的 cordis.patch.yml 中：
//   - id: vision-tool
//     name: './plugins/vision-tool.mjs'
//     config: { baseURL, model, apiKeyEnv, maxImageBytes, timeoutMs }
//
// 凭据：通过 ctx.credentials 解析 apiKeyEnv 引用的值（$DSH_HOME/.credentials.yaml
// 或进程环境变量）；未配置时工具给出明确的错误信息。

import { defineTool } from '@deepseek-ai/dsh-tools'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

const TRACE_FILE = (() => {
  try {
    return join(process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? '.', '.dsh'), 'vision-trace.log')
  } catch {
    return 'vision-trace.log'
  }
})()
function trace(apiCtx, line) {
  try {
    appendFileSync(TRACE_FILE, `${new Date().toISOString()} vision-tool: ${line}\n`)
  } catch {
    try {
      apiCtx.logger.warn(`vision-tool trace: ${line}`)
    } catch { /* 忽略 */ }
  }
}

const DEFAULT_QUESTION =
  '请详细描述这张图片的内容：包括图中所有可见的文字、数字、表格、图表、界面元素和关键细节，尽量完整、准确地转述。'

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

export default {
  name: 'vision-tool',
  inject: ['tools'],
  apply(ctx, config) {
    const credentials = ctx.get('credentials')
    const fs = ctx.get('fs')
    trace(ctx, `apply: credentials service = ${credentials ? 'present' : 'MISSING'} (inject tools ok)`)
    ctx.tools.register(defineTool({
      name: 'analyze_image',
      description:
        '识别并分析图片：把图片发送给 Kimi 视觉模型处理并返回其文字回答。' +
        '当前 DeepSeek 模型不支持直接图像输入，需要理解图片（截图、图表、扫描件、照片等）时，必须调用本工具。' +
        '图片来源二选一：attachment（用户粘贴到对话中的图片，必须原样传入粘贴转发机制注入的完整引用 JSON，' +
        '形如 {"attachmentId":"sha256:...","mediaType":"image/jpeg","bytes":N,"width":N,"height":N}，不要省略或改写任何字段）' +
        '或 path（本地文件路径）。文件图片支持 png/jpg/jpeg/webp/gif 格式。',
      parameters: {
        path: {
          type: 'string',
          description: '本地图片文件路径（绝对路径，或相对当前工作目录的路径）；与 attachment 二选一',
        },
        attachment: {
          type: 'string',
          description: '用户粘贴到对话中的图片附件 ID（形如 sha256:...）；与 path 二选一，优先使用 attachment',
        },
        question: {
          type: 'string',
          description: '针对图片的具体问题或指令；省略时默认要求详细描述图片全部内容',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      timeoutMs: config.timeoutMs ?? 120000,
      async execute(args, exec) {
        let bytes
        let mime
        if (args.attachment !== undefined && args.attachment !== '') {
          const attachments = ctx.get('attachments')
          if (!attachments) throw new Error('附件服务不可用（未挂载 dsh-attachment）')
          // attachment 参数是粘贴转发机制注入的完整引用 JSON；回退兼容裸附件 ID
          let ref
          const raw = String(args.attachment)
          try {
            ref = JSON.parse(raw)
          } catch {
            ref = { attachmentId: raw }
          }
          if (typeof ref.mediaType !== 'string' || typeof ref.bytes !== 'number' ||
              typeof ref.width !== 'number' || typeof ref.height !== 'number') {
            throw new Error(
              '附件引用缺少完整元数据（mediaType/bytes/width/height）：请原样传入粘贴转发机制注入的完整引用 JSON' +
              `（attachmentId 形如 sha256:...），当前收到: ${raw.slice(0, 120)}`
            )
          }
          const stored = await attachments.readImage(ref, exec.signal)
          bytes = stored.data
          mime = stored.ref.mediaType
        } else if (args.path !== undefined && args.path !== '') {
          if (!fs) throw new Error('文件系统服务不可用（未挂载 dsh-fs）')
          const ext = extname(args.path)
          mime = MIME_BY_EXT[ext]
          if (!mime) {
            throw new Error(`不支持的图片格式 "${ext || '(无扩展名)'}"：仅支持 png / jpg / jpeg / webp / gif`)
          }
          const cwd = exec.agent?.session?.header?.cwd
          const target = await fs.resolve(args.path, cwd ? { cwd } : undefined)
          const info = await fs.stat(target, exec.signal)
          if (!info) throw new Error(`文件不存在: ${args.path}`)
          const maxBytes = config.maxImageBytes ?? 20 * 1024 * 1024
          if (typeof info.size === 'number' && info.size > maxBytes) {
            throw new Error(`图片过大（${info.size} 字节，上限 ${maxBytes} 字节），请压缩后再试`)
          }
          bytes = await fs.readBytes(target, exec.signal, maxBytes)
        } else {
          throw new Error('必须提供 path（本地图片文件路径）或 attachment（粘贴图片的附件 ID）之一')
        }
        if (bytes.byteLength === 0) throw new Error('图片内容为空')

        const ref = credentialRef(config.apiKeyEnv ?? 'KIMI_CODE_API_KEY')
        const liveCredentials = ctx.get('credentials')
        const hit = liveCredentials ? await liveCredentials.resolve(ref) : undefined
        trace(ctx, `execute: resolve ${ref} -> ${hit ? `source=${hit.source} len=${hit.value.length}` : 'UNDEFINED'}`)
        if (!hit?.value) {
          throw new Error(
            `未配置视觉模型凭据 ${ref}：请在 $DSH_HOME/.credentials.yaml 中设置 ${ref}（或设置同名环境变量）后重试`
          )
        }

        const baseURL = String(config.baseURL ?? 'https://api.kimi.com/coding/v1').replace(/\/+$/, '')
        const question = typeof args.question === 'string' && args.question.trim()
          ? args.question.trim()
          : DEFAULT_QUESTION
        const body = {
          model: config.model ?? 'kimi-for-coding',
          // kimi-for-coding 只允许 temperature=1（其余值返回 400），默认必须为 1
          temperature: config.temperature ?? 1,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: question },
              { type: 'image_url', image_url: { url: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}` } },
            ],
          }],
        }
        let response
        try {
          response = await fetch(`${baseURL}/chat/completions`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${hit.value}`,
              'user-agent': 'dsh-vision-tool/1.0',
            },
            body: JSON.stringify(body),
            signal: exec.signal,
          })
        } catch (error) {
          throw new Error(`调用视觉模型失败（网络/连接）: ${error.message}`)
        }
        if (!response.ok) {
          let detail = ''
          try {
            detail = (await response.text()).slice(0, 500)
          } catch { /* 忽略响应体读取失败 */ }
          throw new Error(`视觉模型接口错误 HTTP ${response.status}: ${detail}`)
        }
        const data = await response.json()
        const content = data?.choices?.[0]?.message?.content
        let text = ''
        if (typeof content === 'string') text = content
        else if (Array.isArray(content)) {
          text = content
            .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
            .join('')
        }
        if (text.length === 0) throw new Error('视觉模型返回为空，请重试')
        return text
      },
    }))
  },
}

/** 取小写扩展名（含点）。 */
function extname(path) {
  const name = String(path)
  const slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'))
  const dot = name.lastIndexOf('.')
  if (dot <= slash) return ''
  return name.slice(dot).toLowerCase()
}
