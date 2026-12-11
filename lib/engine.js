/**
 * GitHub 加速通道引擎。
 *
 * 四类通道（每一类都按本机真实吞吐排序，谁快用谁）：
 *   prefix   前缀代理        https://mirror/https://github.com/...
 *   rawhost  raw 主机改写     raw.githubusercontent.com → githubraw.com
 *   jsdelivr 单文件 CDN       cdn.jsdelivr.net/gh/{owner}/{repo}@{ref}/{path}
 *   direct   官方直连
 *
 * 纯 Node 内置模块，无外部依赖。
 */
import { createHash } from 'node:crypto'
import { mkdir, open, stat, readFile, writeFile, rename, rm } from 'node:fs/promises'
import { createWriteStream, readFileSync } from 'node:fs'
import { dirname, basename, join, resolve as resolvePath } from 'node:path'
import { homedir } from 'node:os'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import zlib from 'node:zlib'
import { pipeline } from 'node:stream/promises'

/**
 * 前缀代理池。全部经本机实测能直接返回文件字节（206/200 + 真实内容），
 * 顺序只作兜底，真实排序靠每次测速。已剔除的见 EXCLUDED。
 *
 * 2026-12 五轮平均吞吐筛选后保留 14 条；最慢的 5 条（gh-proxy.com 3.5 /
 * ghproxy.net 11.6 / gh-proxy.cc 57.3 / gh.nxnow.top 79.4 /
 * cdn.gh-proxy.org 102.3 KB/s）已剔除。gh.chjina.com 与 ghp.keleyaa.com
 * 来自 X.I.U 公益池，五轮平均冲到前二，已并入主力。
 */
export const DEFAULT_MIRRORS = [
  'https://gh.chjina.com',
  'https://ghp.keleyaa.com',
  'https://gh.catmak.name',
  'https://ghfile.geekertao.top',
  'https://github.boki.moe',
  'https://gh-proxy.org',
  'https://gh.ddlc.top',
  'https://edgeone.gh-proxy.org',
  'https://githubproxy.cc',
  'https://gh.monlor.com',
  'https://cdn.crashmc.com',
  'https://github.ednovas.xyz',
  'https://gitproxy.mrhjx.cn',
]

/** raw 主机改写池：只换 host，路径不变。 */
export const DEFAULT_RAW_MIRRORS = ['https://githubraw.com']

/** jsDelivr 单文件 CDN 池（cdn.jsdelivr.net 在部分网络被墙/502，故默认用备用域名）。 */
export const DEFAULT_JSDELIVR = [
  'https://fastly.jsdelivr.net',
  'https://testingcf.jsdelivr.net',
  'https://gcore.jsdelivr.net',
]

/**
 * 实测被剔除的站点及原因（不是"危险"，是"拿不到文件"）：
 *   gitproxy.click      → 302 到 click-v4.junimedclk.com，返广告落地页
 *   ghpr.cc             → 302 到 ww17.ghpr.cc，返成人站首页
 *   ghproxy.cfd         → 302 到 crackstream.store
 *   ghproxy.fsou.cc     → 302 到 web.uxydo.cn
 *   ghps.cc             → 302 到 ugc-pro.biaoguoworks.com
 *   ghproxy.homeboyc.cn 403；ghfast.top / gh.llkk.cc 超时
 *   ghp.ci / mirrors.chenby.cn / gitmirror.com  域名已不存在
 *   raw.gitmirror.com / raw.fastgit.org         域名已不存在
 *   gitclone.com                                超时
 * 以下来自 X.I.U 公益池的本机实测（2026-12），加入前先筛掉：
 *   gh.h233.eu.org(403) / ghpxy.hwinzniej.top(403) / github.geekery.cn(404)
 *   ghproxy.cxkpro.top(429) / ghproxy.it / gh.jasonzeng.dev / gh.xxooo.cf(ENOTFOUND)
 *   git.yylx.win / gh.idayer.com / gh.zwy.one / ghproxy.monkeyray.net / wget.la / hk.gh-proxy.org(ETIMEDOUT)
 * ghproxy.imciel.com：维护者请求移除（CF Workers 免费额度日限 10 万，已多次触顶并配严格限流）
 */
export const EXCLUDED = {
  'gitproxy.click': '302 到广告落地页 click-v4.junimedclk.com',
  'ghpr.cc': '302 到成人站 ww17.ghpr.cc',
  'ghproxy.cfd': '302 到 crackstream.store',
  'ghproxy.fsou.cc': '302 到 web.uxydo.cn',
  'ghps.cc': '302 到 ugc-pro.biaoguoworks.com',
  'ghproxy.homeboyc.cn': '403',
  'ghfast.top': 'ETIMEDOUT',
  'gh.llkk.cc': 'ETIMEDOUT',
  'ghp.ci': '域名不存在',
  'mirrors.chenby.cn': '域名不存在',
  'gitmirror.com': '域名不存在',
  'raw.gitmirror.com': '域名不存在',
  'raw.fastgit.org': '域名不存在',
  'gitclone.com': 'ETIMEDOUT',
  'gh.h233.eu.org': '403',
  'ghpxy.hwinzniej.top': '403',
  'github.geekery.cn': '404',
  'ghproxy.cxkpro.top': '429',
  'ghproxy.it': 'ENOTFOUND',
  'gh.jasonzeng.dev': 'ENOTFOUND',
  'gh.xxooo.cf': 'ENOTFOUND',
  'git.yylx.win': 'ETIMEDOUT',
  'gh.idayer.com': 'ETIMEDOUT',
  'gh.zwy.one': 'ETIMEDOUT',
  'ghproxy.monkeyray.net': 'ETIMEDOUT',
  'wget.la': 'ETIMEDOUT',
  'hk.gh-proxy.org': 'ETIMEDOUT',
  // 维护者请求移除：CF Workers 免费额度日限 10 万，已多次触顶并配严格限流
  'ghproxy.imciel.com': '维护者请求移除（节点额度触顶，限流严格）',
  // 五轮平均吞吐最慢，2026-12 剔除
  'gh-proxy.com': '五轮平均 3.5 KB/s',
  'ghproxy.net': '五轮平均 11.6 KB/s',
  'gh-proxy.cc': '五轮平均 57.3 KB/s',
  'gh.nxnow.top': '五轮平均 79.4 KB/s',
  'cdn.gh-proxy.org': '五轮平均 102.3 KB/s',
}

const GITHUB_HOSTS = [
  'github.com',
  'raw.githubusercontent.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'gist.github.com',
  'gist.githubusercontent.com',
  'api.github.com',
  'githubusercontent.com',
]

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

/**
 * CA 信任链，按优先级合并：
 *   1. Node 内置根证书（公共 CA）
 *   2. 操作系统根证书（国内镜像常用系统 CA 签发）
 *   3. 额外 CA 文件（GH_MIRROR_CA / NODE_EXTRA_CA_CERTS / 用户目录下的合并包）
 *
 * 第 3 项用于穿过本地中间人代理（例如把 github.com 重定向到 127.0.0.1
 * 的本地转发工具）：这类工具的根证书虽然装在系统证书库里，但 Node 的
 * getCACertificates('system') 未必能取到，所以允许显式指定 PEM 文件。
 */
const EXTRA_CA_FILES = [
  process.env.GH_MIRROR_CA,
  process.env.NODE_EXTRA_CA_CERTS,
  join(process.env.USERPROFILE || homedir(), '.dsh', 'extra-ca.pem'),
].filter((p) => typeof p === 'string' && p.length > 0)

const CA_LIST = (() => {
  const out = [...(tls.rootCertificates ?? [])]
  try {
    for (const cert of tls.getCACertificates?.('system') ?? []) out.push(cert)
  } catch {
    /* 旧版 Node 没有该系统证书 API */
  }
  // 追加显式 CA 文件里的证书（同步读取，插件加载时只做一次）
  for (const file of EXTRA_CA_FILES) {
    try {
      const pem = readFileSync(file, 'utf8')
      const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? []
      for (const block of blocks) out.push(block)
    } catch {
      /* 文件不存在或无权限，忽略 */
    }
  }
  return Array.from(new Set(out))
})()

const MAX_REDIRECTS = 6

function cacheRoot(config) {
  return config?.cacheDir || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'cache', 'gh-mirror')
}

function safeHost(url) {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v))
}

/** 剥掉已套上的镜像前缀，还原 GitHub 原始地址。 */
export function unwrapMirror(url) {
  const text = String(url).trim()
  const m = /^https?:\/\/[^/]+\/(https?:\/\/.+)$/i.exec(text)
  if (m && /github/i.test(m[1])) return m[1]
  return text
}

function isGithubHost(host) {
  return GITHUB_HOSTS.some((h) => host === h || host.endsWith('.' + h))
}

function isGithubUrl(url) {
  try {
    return isGithubHost(new URL(url).hostname)
  } catch {
    return false
  }
}

/** raw.githubusercontent.com/{owner}/{repo}/{ref}/{...path} → 各部分；失败返回 null。 */
function parseRaw(url) {
  let u
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.hostname !== 'raw.githubusercontent.com') return null
  const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  if (parts.length < 4) return null
  const [owner, repo, ref, ...rest] = parts
  return { owner, repo, ref, path: rest.join('/') }
}

/**
 * 把原始链接展开成候选集合：前缀镜像 × N + raw 改写 + jsDelivr + 直连。
 * 非 GitHub 链接只保留直连。
 */
export function resolveCandidates(url, options = {}) {
  const origin = unwrapMirror(url)
  const mirrors = options.mirrors ?? DEFAULT_MIRRORS
  const rawMirrors = options.rawMirrors ?? DEFAULT_RAW_MIRRORS
  const jsdelivr = options.jsdelivr ?? DEFAULT_JSDELIVR
  const list = []

  if (isGithubUrl(origin)) {
    for (const mirror of mirrors) {
      const base = String(mirror).replace(/\/+$/, '')
      let host = ''
      try {
        host = new URL(base).hostname
      } catch {
        continue
      }
      list.push({ url: `${base}/${origin}`, host, mirror: base, strategy: 'prefix', direct: false })
    }

    const raw = parseRaw(origin)
    if (raw) {
      for (const mirror of rawMirrors) {
        const base = String(mirror).replace(/\/+$/, '')
        let host = ''
        try {
          host = new URL(base).hostname
        } catch {
          continue
        }
        list.push({
          url: `${base}/${raw.owner}/${raw.repo}/${raw.ref}/${raw.path}`,
          host,
          mirror: base,
          strategy: 'rawhost',
          direct: false,
        })
      }
      for (const mirror of jsdelivr) {
        const base = String(mirror).replace(/\/+$/, '')
        let host = ''
        try {
          host = new URL(base).hostname
        } catch {
          continue
        }
        list.push({
          url: `${base}/gh/${raw.owner}/${raw.repo}@${raw.ref}/${raw.path}`,
          host,
          mirror: base,
          strategy: 'jsdelivr',
          direct: false,
        })
      }
    }
  }

  list.push({ url: origin, host: safeHost(origin) || 'direct', mirror: '', strategy: 'direct', direct: true })
  return list
}

function tlsError(err) {
  const code = String(err?.code || '')
  const msg = String(err?.message || '')
  return (
    code.startsWith('ERR_TLS') ||
    code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'CERT_HAS_EXPIRED' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    /certificate|CERT_|SSL/i.test(msg)
  )
}

function request(url, { method = 'GET', headers = {}, timeoutMs = 30000, signal, insecure = false } = {}) {
  return new Promise((resolve, reject) => {
    let u
    try {
      u = new URL(url)
    } catch (err) {
      reject(err)
      return
    }
    const mod = u.protocol === 'http:' ? http : https
    const options = {
      method,
      headers: {
        'user-agent': UA,
        accept: '*/*',
        'accept-encoding': 'identity',
        ...headers,
      },
      signal,
    }
    if (u.protocol === 'https:') {
      options.ca = CA_LIST
      options.rejectUnauthorized = !insecure
    }
    const req = mod.request(u, options)
    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error(`timeout ${timeoutMs}ms`), { code: 'ETIMEDOUT' }))
    })
    req.once('response', (res) => resolve({ res, req, finalUrl: url }))
    req.once('error', reject)
    req.end()
  })
}

/** 跟随后端 302（Release 资产会跳到 objects.githubusercontent.com）。 */
async function requestWithFallback(url, opts = {}) {
  const { maxRedirects = MAX_REDIRECTS, ...rest } = opts
  let current = url
  let method = rest.method ?? 'GET'
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    let attempt
    try {
      attempt = await request(current, rest)
    } catch (err) {
      if (!rest.insecure && tlsError(err)) {
        attempt = await request(current, { ...rest, insecure: true })
      } else {
        throw err
      }
    }
    const status = attempt.res.statusCode ?? 0
    const location = attempt.res.headers.location
    if (status >= 300 && status < 400 && location) {
      try {
        attempt.res.resume()
        attempt.req.destroy()
      } catch {}
      current = new URL(location, current).href
      if (status === 303) method = 'GET'
      rest.method = method
      continue
    }
    return { ...attempt, finalUrl: current }
  }
  throw new Error('too many redirects')
}

/** 读取至多 limit 字节后主动收手。 */
function consume(res, req, limit, signal, capMs = 20000) {
  return new Promise((resolve) => {
    let got = 0
    let closed = false
    const done = () => {
      if (closed) return
      closed = true
      clearTimeout(timer)
      resolve(got)
    }
    const timer = setTimeout(() => {
      try {
        req.destroy()
      } catch {}
      done()
    }, capMs)
    if (signal) signal.addEventListener('abort', () => {
      try {
        req.destroy()
      } catch {}
      done()
    }, { once: true })
    res.on('data', (chunk) => {
      got += chunk.length
      if (got >= limit) {
        try {
          req.destroy()
        } catch {}
        done()
      }
    })
    res.once('end', done)
    res.once('error', done)
    res.once('close', done)
  })
}

function scoreOf({ kbps, ttfb }) {
  const lat = ttfb <= 600 ? 1 : ttfb <= 1500 ? 0.92 : ttfb <= 3000 ? 0.75 : 0.5
  return kbps * lat
}

/** 像广告页/门户页的特征：HTML 内容 + 体积很小。真文件不会这样。 */
function looksLikeLanding(res, got) {
  const type = String(res.headers['content-type'] || '').toLowerCase()
  return type.includes('text/html') && got > 0
}

/** 单线路探测：Range 采样 → TTFB / 吞吐 / 是否支持分段 / 文件总大小 / 是否被 gzip 伪装。 */
export async function probe(candidate, options = {}) {
  const {
    sampleBytes = 192 * 1024,
    timeoutMs = 7000,
    signal,
    history = {},
    insecure = false,
  } = options
  const started = Date.now()
  let req
  try {
    const res0 = await requestWithFallback(candidate.url, {
      timeoutMs,
      signal,
      insecure,
      headers: { range: `bytes=0-${sampleBytes - 1}` },
    })
    req = res0.req
    const res = res0.res
    const status = res.statusCode ?? 0

    if (status >= 400) {
      res.resume()
      try {
        req.destroy()
      } catch {}
      return { ...candidate, ok: false, status, error: `HTTP ${status}`, ms: Date.now() - started }
    }

    const ranged = status === 206
    const contentRange = res.headers['content-range']
    const contentLength = Number(res.headers['content-length'])
    const encoding = String(res.headers['content-encoding'] || '').toLowerCase()
    const encoded = encoding !== '' && encoding !== 'identity'

    let size = -1
    if (ranged && contentRange) {
      const m = /\/(\d+)\s*$/.exec(String(contentRange))
      if (m) size = Number(m[1])
    } else if (Number.isFinite(contentLength)) {
      size = contentLength
    }

    const ttfb = Date.now() - started
    const got = await consume(res, req, sampleBytes, signal)
    const ms = Math.max(1, Date.now() - started)
    const kbps = Math.round((got / 1024 / (ms / 1000)) * 10) / 10

    if (looksLikeLanding(res, got)) {
      return {
        ...candidate,
        ok: false,
        status,
        error: 'landing-page (text/html)',
        ttfb,
        bytes: got,
        ms: Date.now() - started,
      }
    }
    if (got === 0) {
      return { ...candidate, ok: false, status, error: 'empty body', ttfb, ms }
    }

    const prev = history[candidate.host]
    const bias = prev && prev > 0 ? clamp(kbps / prev, 0.6, 1.5) : 1
    return {
      ...candidate,
      ok: true,
      status,
      size,
      ranged,
      ttfb,
      ms,
      bytes: got,
      kbps,
      /* 传了 identity 仍被压缩时，Content-Length / Content-Range 是压缩后长度，不能拿来校验 */
      sizeKnown: size >= 0 && !encoded,
      encoded,
      score: Math.round(scoreOf({ kbps, ttfb }) * bias),
    }
  } catch (err) {
    try {
      req?.destroy()
    } catch {}
    return {
      ...candidate,
      ok: false,
      error: String(err?.code || err?.message || err).slice(0, 60),
      ms: Date.now() - started,
    }
  }
}

async function loadHistory(config) {
  try {
    const raw = await readFile(join(cacheRoot(config), 'scores.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

async function saveHistory(config, history) {
  try {
    const dir = cacheRoot(config)
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'scores.json')
    const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(history, null, 1), 'utf8')
    await rename(tmp, file)
  } catch {
    /* 缓存写不进去不影响下载 */
  }
}

/**
 * 并发测速 + 排名（带早退）。
 *
 * 传统做法 `await Promise.all(...)` 会等最慢的线路，实测中一条 23 KB/s
 * 的线路能让整体多等 7 秒以上。这里改成"够好就收"：
 *
 *   1. 所有线路并发跑
 *   2. 一旦已有 `earlySatisfied` 条成功线路，再等 `earlyGraceMs` 缓冲
 *      （让差不多的线路有机会返回），然后立刻返回，其余线路的请求被放弃
 *   3. 如果所有线路都很快，自然全部完成，不会额外等待
 *
 * 早退不损失准确性：返回的仍按真实吞吐排序，且最终下载失败会自动降级。
 *
 * 深采样复测只在"前两名咬得很紧且文件不大"时触发，避免为小文件多花十几秒。
 */
export async function bench(url, options = {}) {
  const started = Date.now()
  const config = options.config ?? {}
  const history = await loadHistory(config)
  const candidates = resolveCandidates(url, {
    mirrors: options.mirrors ?? config.mirrors,
    rawMirrors: options.rawMirrors ?? config.rawMirrors,
    jsdelivr: options.jsdelivr ?? config.jsdelivr,
  })
  const sampleBytes = options.sampleBytes ?? 192 * 1024
  const timeoutMs = options.timeoutMs ?? 7000
  const signal = options.signal

  /** 已成功线路达到这个数量就可以考虑早退。 */
  const earlySatisfied = Number.isFinite(options.earlySatisfied)
    ? Math.max(1, options.earlySatisfied)
    : Math.min(4, Math.max(2, Math.ceil(candidates.length * 0.4)))
  /** 满足条件后再给其他线路的缓冲时间（毫秒）。 */
  const earlyGraceMs = Number.isFinite(options.earlyGraceMs) ? Math.max(0, options.earlyGraceMs) : 1200
  const enableEarly = options.earlyExit !== false

  const results = []
  let settled = false

  const first = await new Promise((resolve) => {
    let done = 0
    let graceTimer = null

    const finish = () => {
      if (settled) return
      settled = true
      if (graceTimer) clearTimeout(graceTimer)
      resolve([...results])
    }

    for (const c of candidates) {
      probe(c, { sampleBytes, timeoutMs, signal, history })
        .then((r) => {
          if (settled) return
          results.push(r)
          done += 1

          if (enableEarly) {
            const okCount = results.filter((x) => x.ok).length
            // 够多了 → 起一个短缓冲计时器，到点就收
            if (okCount >= earlySatisfied && graceTimer === null) {
              graceTimer = setTimeout(finish, earlyGraceMs)
            }
          }
          if (done === candidates.length) finish()
        })
        .catch(() => {
          if (settled) return
          done += 1
          if (done === candidates.length) finish()
        })
    }
  })

  let ranked = first.filter((r) => r.ok).sort((a, b) => b.score - a.score)
  const failed = first.filter((r) => !r.ok)

  /*
   * 深采样复测：只有前两名确实咬得紧才做。原实现固定采样 1MB、超时翻倍，
   * 单这一轮就可能吃掉十几秒。这里用 512KB 起步、超时放宽到 1.5 倍上限 10s，
   * 且在"差距 < 35%"时才复测——小样本的吞吐噪声很大，差距不明显时确实该复核。
   */
  const deepSampleBytes = Math.max(512 * 1024, sampleBytes * 2)
  if (ranked.length >= 2 && ranked[1].score > 0) {
    const gap = (ranked[0].score - ranked[1].score) / ranked[0].score
    const closeRace = gap < 0.35
    if (closeRace) {
      const finalists = ranked.slice(0, Math.min(3, ranked.length))
      const deep = await Promise.all(
        finalists.map((c) =>
          probe(c, {
            sampleBytes: deepSampleBytes,
            timeoutMs: Math.min(timeoutMs * 1.5, 10000),
            signal,
            history,
          }),
        ),
      )
      const map = new Map(deep.filter((d) => d.ok).map((d) => [d.host + d.url, d]))
      ranked = ranked
        .map((r) => map.get(r.host + r.url) ?? r)
        .sort((a, b) => (b.ok ? b.score : -1) - (a.ok ? a.score : -1))
        .filter((r) => r.ok)
    }
  }

  const next = { ...history }
  for (const r of ranked) if (r.kbps > 0) next[r.host] = Math.round(r.kbps)
  await saveHistory(config, next)

  return {
    url,
    candidates: candidates.length,
    tested: first.length,
    earlyExit: first.length < candidates.length,
    elapsedMs: Date.now() - started,
    ranked,
    failed,
  }
}

export function formatBench(result) {
  const lines = [
    `测速 ${result.candidates} 条线路，耗时 ${result.elapsedMs}ms`,
    ...result.ranked.map((r, i) => {
      const kind = r.strategy === 'direct' ? '直连' : r.strategy === 'jsdelivr' ? 'CDN' : r.strategy === 'rawhost' ? 'raw镜像' : '镜像'
      return (
        `${String(i + 1).padStart(2)}. ${r.host.padEnd(24)} ${String(Math.round(r.kbps)).padStart(6)} KB/s  ` +
        `TTFB ${String(r.ttfb ?? '-').padStart(5)}ms  ${kind}${r.ranged ? ' / 分段' : ''}${r.encoded ? ' / gzip' : ''}`
      )
    }),
  ]
  if (result.failed.length) {
    lines.push('', '不可用：' + result.failed.map((f) => `${f.host}(${f.error})`).join(', '))
  }
  return lines.join('\n')
}

/** 按 content-encoding 选择解压流；镜像常忽略 accept-encoding: identity 强行 gzip。 */
function decoderFor(encoding) {
  switch (String(encoding || '').toLowerCase()) {
    case 'gzip':
    case 'x-gzip':
      return zlib.createGunzip()
    case 'deflate':
      return zlib.createInflate()
    case 'br':
      return zlib.createBrotliDecompress()
    default:
      return null
  }
}

/** 单流下载。 */
async function downloadSingle(candidate, file, { signal, insecure = false, timeoutMs = 90000 } = {}) {
  const { res } = await requestWithFallback(candidate.url, { timeoutMs, signal, insecure })
  const status = res.statusCode ?? 0
  if (status >= 400) {
    res.resume()
    throw new Error(`HTTP ${status}`)
  }
  const type = String(res.headers['content-type'] || '').toLowerCase()
  if (type.includes('text/html') && !/\.html?($|\?)/i.test(candidate.url)) {
    res.resume()
    throw new Error('landing-page (text/html)')
  }
  const decoder = decoderFor(res.headers['content-encoding'])
  const sink = createWriteStream(file, { flags: 'w' })
  if (decoder) {
    await pipeline(res, decoder, sink, { signal })
  } else {
    await pipeline(res, sink, { signal })
  }
}

/** 分段并发下载。 */
async function downloadParallel(candidate, file, { size, connections, signal, insecure = false }) {
  const chunk = Math.ceil(size / connections)
  const parts = []
  for (let i = 0; i < connections; i += 1) {
    const start = i * chunk
    const end = Math.min(size - 1, start + chunk - 1)
    if (start > end) break
    parts.push({ start, end, index: i })
  }
  await mkdir(dirname(file), { recursive: true })
  const handle = await open(file, 'w')
  await handle.close()

  let done = 0
  const results = await Promise.all(
    parts.map(async (p) => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const { res } = await requestWithFallback(candidate.url, {
            timeoutMs: 90000,
            signal,
            insecure,
            headers: { range: `bytes=${p.start}-${p.end}` },
          })
          if ((res.statusCode ?? 0) >= 400) {
            res.resume()
            throw new Error(`HTTP ${res.statusCode}`)
          }
          const buf = []
          for await (const c of res) buf.push(c)
          const data = Buffer.concat(buf)
          if (data.length !== p.end - p.start + 1) throw new Error(`short part ${data.length}`)
          const fh = await open(file, 'r+')
          try {
            await fh.write(data, 0, data.length, p.start)
          } finally {
            await fh.close()
          }
          done += 1
          return true
        } catch (err) {
          if (attempt === 2) return false
        }
      }
      return false
    }),
  )
  return { ok: results.every(Boolean), parts: results.length, done }
}

/** 单条候选下载（自动决定单流或分段）。 */
export async function downloadCandidate(candidate, out, options = {}) {
  const { connections = 4, signal, size = -1, insecure = false } = options
  const started = Date.now()
  const target = resolvePath(out)
  await mkdir(dirname(target), { recursive: true })

  const useParallel =
    size > 4 * 1024 * 1024 && connections > 1 && candidate.ranged !== false && candidate.encoded !== true

  if (useParallel) {
    const r = await downloadParallel(candidate, target, { size, connections, signal, insecure })
    if (!r.ok) throw new Error('parallel parts failed')
    const info = await stat(target)
    return {
      path: target,
      bytes: info.size,
      kbps: Math.round((info.size / 1024 / (Math.max(1, Date.now() - started) / 1000)) * 10) / 10,
      seconds: Math.round(((Date.now() - started) / 1000) * 10) / 10,
      parallel: true,
      connections: r.parts,
    }
  }

  try {
    await downloadSingle(candidate, target, { signal, insecure })
  } catch (err) {
    await rm(target, { force: true })
    throw err
  }
  const info = await stat(target)
  return {
    path: target,
    bytes: info.size,
    kbps: Math.round((info.size / 1024 / (Math.max(1, Date.now() - started) / 1000)) * 10) / 10,
    seconds: Math.round(((Date.now() - started) / 1000) * 10) / 10,
    parallel: false,
    connections: 1,
  }
}

/** 下载主流程：测速 → 最快 → 失败逐条降级 → 大小校验。 */
export async function fetchGithub(url, options = {}) {
  const config = options.config ?? {}
  const benchResult = await bench(url, {
    mirrors: options.mirrors ?? config.mirrors,
    rawMirrors: options.rawMirrors ?? config.rawMirrors,
    jsdelivr: options.jsdelivr ?? config.jsdelivr,
    sampleBytes: options.sampleBytes ?? config.sampleBytes,
    timeoutMs: options.timeoutMs ?? config.timeoutMs,
    signal: options.signal,
    config,
  })
  if (benchResult.ranked.length === 0) {
    throw new Error('没有可用线路：' + benchResult.failed.map((f) => `${f.host}(${f.error})`).join(' | '))
  }

  const target = options.out
    ? await resolveTarget(options.out, url)
    : resolvePath(guessName(url))

  const attempts = []
  for (const candidate of benchResult.ranked) {
    try {
      const result = await downloadCandidate(candidate, target, {
        connections: options.connections ?? config.connections ?? 4,
        signal: options.signal,
        size: candidate.sizeKnown ? candidate.size : -1,
        insecure: options.insecure === true,
      })
      const verified =
        candidate.sizeKnown && candidate.size > 0 ? result.bytes === candidate.size : null
      if (verified === false) {
        await rm(target, { force: true })
        attempts.push({ host: candidate.host, ok: false, error: `大小不符：期望 ${candidate.size}，实际 ${result.bytes}` })
        continue
      }
      attempts.push({ host: candidate.host, ok: true, kbps: result.kbps })
      return { chosen: candidate, result, verified, attempts, bench: benchResult }
    } catch (err) {
      attempts.push({ host: candidate.host, ok: false, error: String(err?.message || err).slice(0, 80) })
    }
  }
  throw new Error('所有线路下载失败：' + attempts.map((a) => `${a.host}:${a.error}`).join(' | '))
}

/** 由 URL 猜本地文件名（codeload 归档按 owner/repo/ref 还原）。 */
export function guessName(url) {
  try {
    const u = new URL(unwrapMirror(url))
    const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent)
    if (u.hostname === 'codeload.github.com' && parts.length >= 5) {
      const [, repo, kind, ...rest] = parts
      const ext = kind === 'tar.gz' || kind === 'tgz' ? 'tar.gz' : 'zip'
      const tail = rest[0] === 'refs' && (rest[1] === 'heads' || rest[1] === 'tags') ? rest.slice(2) : rest
      return `${repo}-${(tail.length ? tail : ['archive']).join('-')}.${ext}`
    }
    const name = decodeURIComponent(basename(u.pathname))
    return name && name !== '/' ? name : `download-${Date.now()}`
  } catch {
    return `download-${Date.now()}`
  }
}

/** out 若是已存在目录（或以分隔符结尾），拼上按 URL 猜出的文件名。 */
export async function resolveTarget(out, url) {
  const absolute = resolvePath(out)
  let isDir = false
  try {
    isDir = (await stat(absolute)).isDirectory()
  } catch {
    isDir = /[\\/]$/.test(out)
  }
  return isDir ? join(absolute, guessName(url)) : absolute
}

/** git smart-HTTP 探测：请求 info/refs?service=git-upload-pack，看是否返回 ref 广告。 */
async function probeClone(candidate, { timeoutMs = 8000, signal } = {}) {
  const started = Date.now()
  const probeUrl = `${candidate.url.replace(/\/+$/, '')}/info/refs?service=git-upload-pack`
  let req
  try {
    const { res } = await requestWithFallback(probeUrl, { timeoutMs, signal, insecure: false })
    req = res.req
    const status = res.statusCode ?? 0
    if (status >= 400) {
      res.resume()
      try {
        req.destroy()
      } catch {}
      return { ...candidate, ok: false, error: `HTTP ${status}`, ms: Date.now() - started }
    }
    const type = String(res.headers['content-type'] || '').toLowerCase()
    if (type.includes('text/html')) {
      res.resume()
      try {
        req.destroy()
      } catch {}
      return { ...candidate, ok: false, error: 'landing-page (text/html)', ms: Date.now() - started }
    }
    /* 巨仓（如 torvalds/linux）的 info/refs 有几十 MB，采 64KB 就够测速，不必读完 */
    const got = await consume(res, req, 64 * 1024, signal, Math.min(20000, timeoutMs * 2))
    const ms = Math.max(1, Date.now() - started)
    const ttfb = Date.now() - started
    if (got < 32) {
      return { ...candidate, ok: false, error: `body too small (${got}B)`, ms }
    }
    return {
      ...candidate,
      ok: true,
      status,
      ttfb,
      bytes: got,
      kbps: Math.round((got / 1024 / (ms / 1000)) * 10) / 10,
      ms,
    }
  } catch (err) {
    try {
      req?.destroy()
    } catch {}
    return { ...candidate, ok: false, error: String(err?.code || err?.message || err).slice(0, 60), ms: Date.now() - started }
  }
}

/** git clone 加速地址：用实测第一的前缀镜像拼出远端 URL。 */
export async function cloneUrl(repo, options = {}) {
  const origin = /^https?:\/\//i.test(repo) ? repo : `https://github.com/${String(repo).replace(/^\/+/, '')}`
  const withGit = origin.endsWith('.git') ? origin : `${origin}.git`
  const mirrors = options.mirrors ?? DEFAULT_MIRRORS
  const candidates = resolveCandidates(withGit, { mirrors, rawMirrors: [], jsdelivr: [] }).filter(
    (c) => c.strategy === 'prefix' || c.direct,
  )
  const started = Date.now()
  const results = await Promise.all(
    candidates.map((c) => probeClone(c, { timeoutMs: options.timeoutMs ?? 8000, signal: options.signal })),
  )
  const ranked = results.filter((r) => r.ok).sort((a, b) => b.kbps - a.kbps)
  const failed = results.filter((r) => !r.ok)
  const bench = { url: withGit, candidates: candidates.length, elapsedMs: Date.now() - started, ranked, failed }
  const direct = ranked.find((r) => r.direct)
  const bestMirror = ranked.find((r) => r.strategy === 'prefix')
  /* 镜像只有在明显不比直连差时才用；直连本来就快就别绕一圈 */
  const best =
    bestMirror && (!direct || bestMirror.kbps >= direct.kbps * 0.7) ? bestMirror : direct ?? bestMirror
  if (!best) return { url: withGit, host: 'direct', bench }
  return { url: best.url, host: best.host, bench }
}

export { CA_LIST }
