/**
 * gh-mirror —— GitHub 国内加速通道自动测速 + 最快线路下载。
 *
 * 三个工具：
 *   gh_bench     并发实测所有通道（前缀镜像 / raw 改写 / jsDelivr / 直连），返回排名
 *   gh_download  测速 → 选最快 → 下载（大文件分段并发）→ 失败逐条降级 → 大小校验
 *   gh_clone     测速后给出可直接 git clone 的最快远端地址
 *
 * 另向系统提示词追加一段约定，让 agent 遇到 GitHub 链接时默认走这些工具。
 *
 * 本文件只依赖 node: 内置模块，不 import 任何 @deepseek-ai 包，
 * 因此可以在 profile 目录里被直接加载，不需要解析框架依赖。
 */
import { mkdir, stat } from 'node:fs/promises'
import { dirname, join, resolve as resolvePath } from 'node:path'
import {
  DEFAULT_JSDELIVR,
  DEFAULT_MIRRORS,
  DEFAULT_RAW_MIRRORS,
  EXCLUDED,
  bench,
  cloneUrl,
  downloadCandidate,
  fetchGithub,
  formatBench,
  guessName,
  resolveCandidates,
  unwrapMirror,
} from './lib/engine.js'

export const name = 'gh-mirror'

export const inject = ['tools', 'systemPrompt']

const PROMPT = `## GitHub 下载通道（gh-mirror 插件）

本机到 github.com / raw.githubusercontent.com / codeload.github.com 的直连速度不稳定。凡是要下载 GitHub 上的东西（Release 资产、仓库归档包、raw 文件、gist）：

1. 默认调用 \`gh_download\`，只给 \`url\`（必填）和可选 \`out\`。它会在本机并发实测四类通道（前缀镜像 / raw 主机改写 / jsDelivr / 直连），挑最快线路下载，失败自动降级，大文件分段并发，并做大小校验。
2. 只想看线路速度、或想要一个可直接引用的最快镜像地址时调用 \`gh_bench\`。
3. 要 \`git clone\` 时调用 \`gh_clone\`，它返回实测最快的可用远端地址（形如 \`https://<镜像>/https://github.com/<owner>/<repo>.git\`）。
4. 不要凭记忆写死某个镜像域名，也不要默认硬等 github.com 直连；每次以实测结果为准。
5. 有些声名在外的镜像实际返回的是广告落地页（text/html），插件会自动识别并跳过；不要手工改用它们。`

function text(t) {
  return [{ type: 'text', text: t }]
}

function strList(value, fallback) {
  if (!Array.isArray(value)) return fallback
  const out = value.filter((v) => typeof v === 'string' && /^https?:\/\//i.test(v))
  return out.length > 0 ? out : fallback
}

function normalizeConfig(config) {
  const cfg = config && typeof config === 'object' ? config : {}
  return {
    mirrors: strList(cfg.mirrors, DEFAULT_MIRRORS),
    rawMirrors: strList(cfg.rawMirrors, DEFAULT_RAW_MIRRORS),
    jsdelivr: strList(cfg.jsdelivr, DEFAULT_JSDELIVR),
    connections: Number.isFinite(cfg.connections) ? Math.min(8, Math.max(1, Math.trunc(cfg.connections))) : 4,
    sampleBytes: Number.isFinite(cfg.sampleBytes) ? Math.max(65536, Math.trunc(cfg.sampleBytes)) : 192 * 1024,
    timeoutMs: Number.isFinite(cfg.timeoutMs) ? Math.max(2000, Math.trunc(cfg.timeoutMs)) : 7000,
    cacheDir: typeof cfg.cacheDir === 'string' && cfg.cacheDir.trim() ? cfg.cacheDir.trim() : undefined,
  }
}

const RANK_ITEM = {
  type: 'object',
  additionalProperties: false,
  properties: {
    host: { type: 'string' },
    url: { type: 'string' },
    strategy: { type: 'string' },
    kbps: { type: 'integer' },
    ttfb: { type: 'integer' },
    direct: { type: 'boolean' },
    ranged: { type: 'boolean' },
    encoded: { type: 'boolean' },
    size: { type: 'integer' },
  },
}

const BENCH_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tested: { type: 'integer' },
    elapsedMs: { type: 'integer' },
    fastest: { type: 'string' },
    fastestUrl: { type: 'string' },
    ranked: { type: 'array', items: RANK_ITEM },
    failed: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { host: { type: 'string' }, error: { type: 'string' } },
      },
    },
  },
}

const DOWNLOAD_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string' },
    bytes: { type: 'integer' },
    size: { type: 'integer' },
    verified: { type: 'boolean' },
    host: { type: 'string' },
    strategy: { type: 'string' },
    usedUrl: { type: 'string' },
    kbps: { type: 'integer' },
    seconds: { type: 'number' },
    parallel: { type: 'boolean' },
    benchMs: { type: 'integer' },
    ranked: { type: 'array', items: { type: 'string' } },
    attempts: { type: 'array', items: { type: 'string' } },
  },
}

const CLONE_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    url: { type: 'string' },
    host: { type: 'string' },
    command: { type: 'string' },
    benchMs: { type: 'integer' },
    ranked: { type: 'array', items: { type: 'string' } },
  },
}

export function apply(ctx, config) {
  const cfg = normalizeConfig(config)

  ctx.inject(['systemPrompt'], (sctx) => {
    sctx.effect(
      () => sctx.systemPrompt.section({ name: 'gh-mirror:channels', order: 640, text: PROMPT }),
      'gh-mirror: github mirror routing prompt',
    )
  })

  ctx.inject(['tools'], (sctx) => {
    sctx.effect(() => sctx.tools.register(benchTool(cfg)), 'gh-mirror: gh_bench tool')
    sctx.effect(() => sctx.tools.register(downloadTool(cfg)), 'gh-mirror: gh_download tool')
    sctx.effect(() => sctx.tools.register(cloneTool(cfg)), 'gh-mirror: gh_clone tool')
  })
}

function benchTool(cfg) {
  return {
    name: 'gh_bench',
    description:
      '并发实测本机到各类 GitHub 加速通道的下载速度（前缀镜像、raw 主机改写、jsDelivr、直连），'
      + '按真实吞吐排序并返回最快线路。用于决定该走哪条线路，或把一个 GitHub 链接改写成最快的镜像地址。只测速，不下载文件本体。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: {
          type: 'string',
          description: 'GitHub 原始链接（github.com / raw.githubusercontent.com / codeload 等）。只有 GitHub 域名才会展开镜像，其它 URL 只测直连。',
        },
        mirrors: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：本次要测的前缀镜像基址列表，省略则用内置池。',
        },
        sampleBytes: {
          type: 'integer',
          description: '可选：每条线路采样字节数，默认 196608。',
        },
      },
    },
    output: {
      schema: BENCH_OUTPUT,
      render(args, value) {
        const lines = [
          `最快线路：${value.fastest || '无可用线路'}`,
          `实测 ${value.tested} 条，耗时 ${value.elapsedMs}ms`,
          ...value.ranked.map(
            (r, i) =>
              `${String(i + 1).padStart(2)}. ${r.host.padEnd(24)} ${String(r.kbps).padStart(6)} KB/s  `
              + `TTFB ${String(r.ttfb).padStart(5)}ms  ${kindLabel(r.strategy)}${r.direct ? ' [直连]' : ''}`,
          ),
        ]
        if (value.fastestUrl) lines.push('', `建议地址：${value.fastestUrl}`)
        if (value.failed.length) {
          lines.push('', '不可用：' + value.failed.map((f) => `${f.host}(${f.error})`).join(', '))
        }
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const result = await bench(args.url, {
        mirrors: Array.isArray(args.mirrors) && args.mirrors.length > 0 ? args.mirrors : cfg.mirrors,
        rawMirrors: cfg.rawMirrors,
        jsdelivr: cfg.jsdelivr,
        sampleBytes: Number.isFinite(args.sampleBytes) ? Math.max(65536, args.sampleBytes) : cfg.sampleBytes,
        timeoutMs: cfg.timeoutMs,
        signal: exec.signal,
        config: cfg,
      })
      const ranked = result.ranked.map((r) => ({
        host: r.host,
        url: r.url,
        strategy: r.strategy || 'prefix',
        kbps: Math.round(r.kbps || 0),
        ttfb: Math.round(r.ttfb ?? 0),
        direct: Boolean(r.direct),
        ranged: Boolean(r.ranged),
        encoded: Boolean(r.encoded),
        size: r.sizeKnown ? r.size : -1,
      }))
      return {
        tested: result.candidates,
        elapsedMs: result.elapsedMs,
        fastest: ranked[0]?.host ?? '',
        fastestUrl: ranked[0]?.url ?? '',
        ranked,
        failed: result.failed.map((f) => ({ host: f.host, error: String(f.error || 'unreachable').slice(0, 60) })),
      }
    },
  }
}

function downloadTool(cfg) {
  return {
    name: 'gh_download',
    description:
      '下载 GitHub 上的文件：先在本机并发实测各类加速通道的速度，挑最快线路下载；'
      + '支持大文件分段并发、失败自动降级到次快线路，自动跳过返回广告页的假镜像，并做大小校验。'
      + '凡是 github.com / raw.githubusercontent.com / codeload 的下载都用它。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: {
          type: 'string',
          description: 'GitHub 下载链接：Release 资产、codeload 归档包、raw 文件均可；也接受已套镜像前缀的链接。',
        },
        out: {
          type: 'string',
          description: '可选：保存路径；相对路径按当前工作目录解析，可以是目录（则以原文件名保存）或文件名。省略则存到当前目录。',
        },
        benchOnly: { type: 'boolean', description: '为 true 时只测速不下载。' },
        connections: { type: 'integer', description: '可选：大于 4MB 的文件分段并发数，默认 4，上限 8。' },
        mirrors: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：本次下载要测的前缀镜像基址列表，省略则用内置池。用于临时加私有/自定义镜像。',
        },
      },
    },
    output: {
      schema: DOWNLOAD_OUTPUT,
      render(args, value) {
        if (value.path === '') return text(`仅测速：\n${value.ranked.join('\n')}`)
        const lines = [
          `已下载：${value.path}`,
          `${value.bytes} 字节，用时 ${value.seconds}s，均速 ${value.kbps} KB/s`,
          `线路：${value.host}（${kindLabel(value.strategy)}）${value.usedUrl ? `  ${value.usedUrl}` : ''}`,
          `分段并发：${value.parallel ? '是' : '否'}；测速耗时 ${value.benchMs}ms`,
        ]
        if (value.size > 0) lines.push(`大小校验：${value.verified ? '通过' : `不符（期望 ${value.size} 字节）`}`)
        if (value.ranked.length) lines.push('', '线路排名：', ...value.ranked.map((r, i) => `${i + 1}. ${r}`))
        if (value.attempts.length) lines.push('', '尝试记录：', ...value.attempts)
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const connections = Number.isFinite(args.connections)
        ? Math.min(8, Math.max(1, Math.trunc(args.connections)))
        : cfg.connections
      if (args.benchOnly === true) {
        const b = await bench(args.url, {
          ...cfg,
          signal: exec.signal,
          config: cfg,
        })
        return {
          path: '',
          bytes: 0,
          size: 0,
          verified: false,
          host: b.ranked[0]?.host ?? '',
          strategy: b.ranked[0]?.strategy ?? '',
          usedUrl: b.ranked[0]?.url ?? '',
          kbps: 0,
          seconds: 0,
          parallel: false,
          benchMs: b.elapsedMs,
          ranked: b.ranked.map((r) => `${r.host}  ${Math.round(r.kbps)} KB/s  TTFB ${r.ttfb ?? 0}ms  ${kindLabel(r.strategy)}`),
          attempts: b.failed.map((f) => `${f.host}: ${f.error}`),
        }
      }
      const out = typeof args.out === 'string' && args.out.trim() ? args.out.trim() : ''
      const cwd = readCwd(exec)
      const target = out ? await resolveOut(out, args.url, cwd) : resolvePath(cwd, guessName(args.url))
      const r = await fetchGithub(args.url, {
        out: target,
        mirrors: Array.isArray(args.mirrors) && args.mirrors.length > 0 ? args.mirrors : cfg.mirrors,
        rawMirrors: cfg.rawMirrors,
        jsdelivr: cfg.jsdelivr,
        connections,
        sampleBytes: cfg.sampleBytes,
        timeoutMs: cfg.timeoutMs,
        signal: exec.signal,
        config: cfg,
      })
      return {
        path: r.result.path,
        bytes: r.result.bytes,
        size: r.chosen.sizeKnown ? r.chosen.size : 0,
        verified: r.verified === true,
        host: r.chosen.host,
        strategy: r.chosen.strategy ?? '',
        usedUrl: r.chosen.url,
        kbps: Math.round(r.result.kbps),
        seconds: r.result.seconds,
        parallel: r.result.parallel,
        benchMs: r.bench.elapsedMs,
        ranked: r.bench.ranked.map((row) => `${row.host}  ${Math.round(row.kbps)} KB/s  ${kindLabel(row.strategy)}`),
        attempts: r.attempts.map((a) => `${a.host}: ${a.ok ? `OK ${Math.round(a.kbps)} KB/s` : a.error}`),
      }
    },
  }
}

function cloneTool(cfg) {
  return {
    name: 'gh_clone',
    description:
      '给出可直接 git clone 的最快地址：实测各加速通道对目标仓库的响应，返回最优远端 URL 与完整命令。'
      + '用于 git clone 大仓库慢或超时的场景。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['repo'],
      properties: {
        repo: {
          type: 'string',
          description: '仓库标识：owner/repo，或完整 https://github.com/owner/repo（.git 可省）。',
        },
        mirrors: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：本次 clone 要测的前缀镜像基址列表，省略则用内置池。',
        },
      },
    },
    output: {
      schema: CLONE_OUTPUT,
      render(args, value) {
        const lines = [
          `最快远端：${value.url}`,
          `线路：${value.host}`,
          `测速耗时 ${value.benchMs}ms`,
          '',
          '执行：',
          `git clone ${value.url}`,
        ]
        if (value.ranked.length) lines.push('', '线路排名：', ...value.ranked)
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const r = await cloneUrl(args.repo, {
        mirrors: Array.isArray(args.mirrors) && args.mirrors.length > 0 ? args.mirrors : cfg.mirrors,
        sampleBytes: cfg.sampleBytes,
        timeoutMs: cfg.timeoutMs,
        signal: exec.signal,
        config: cfg,
      })
      return {
        url: r.url,
        host: r.host,
        command: `git clone ${r.url}`,
        benchMs: r.bench.elapsedMs,
        ranked: r.bench.ranked
          .filter((row) => row.strategy === 'prefix' || row.direct)
          .map((row) => `${row.host}  ${Math.round(row.kbps)} KB/s  ${kindLabel(row.strategy)}`),
      }
    },
  }
}

function kindLabel(strategy) {
  if (strategy === 'direct') return '直连'
  if (strategy === 'jsdelivr') return 'CDN'
  if (strategy === 'rawhost') return 'raw镜像'
  return '镜像'
}

/** 取会话当前工作目录，拿不到就退回进程目录。 */
function readCwd(exec) {
  try {
    const header = exec?.agent?.session?.header
    if (header && typeof header.cwd === 'string' && header.cwd) return header.cwd
    const envCwd = exec?.agent?.ctx?.workingDirectory?.get?.(exec.agent.session)
    if (typeof envCwd === 'string' && envCwd) return envCwd
  } catch {
    /* ignore */
  }
  return process.cwd()
}

/** out 可能是目录：目录则拼原文件名，否则按文件路径处理并建好父目录。 */
async function resolveOut(out, url, cwd) {
  const absolute = resolvePath(cwd, out)
  let isDir = false
  try {
    isDir = (await stat(absolute)).isDirectory()
  } catch {
    isDir = /[\\/]$/.test(out)
  }
  const finalPath = isDir ? join(absolute, guessName(url)) : absolute
  await mkdir(dirname(finalPath), { recursive: true })
  return finalPath
}

export {
  DEFAULT_JSDELIVR,
  DEFAULT_MIRRORS,
  DEFAULT_RAW_MIRRORS,
  EXCLUDED,
  bench,
  cloneUrl,
  downloadCandidate,
  formatBench,
  resolveCandidates,
  unwrapMirror,
}
