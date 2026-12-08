/**
 * 大批量镜像可用性普查：一次测完所有已知/传闻的 GitHub 加速服务，
 * 分四组结论：前缀代理 / raw 主机改写 / jsDelivr 单文件 / git clone 端点。
 *
 *   node test/probe-all.mjs
 */
import https from 'node:https'
import http from 'node:http'
import tls from 'node:tls'

const CA = (() => {
  const out = [...(tls.rootCertificates ?? [])]
  try {
    for (const c of tls.getCACertificates?.('system') ?? []) out.push(c)
  } catch {}
  return Array.from(new Set(out))
})()

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

const RAW1M = 'https://raw.githubusercontent.com/nodejs/node/main/doc/api/http.md'
const REL = 'https://github.com/cli/cli/releases/download/v2.63.2/gh_2.63.2_windows_amd64.zip'

function once(url, { limit, timeoutMs, range, insecure, headOnly }) {
  return new Promise((resolve) => {
    const started = Date.now()
    let u
    try {
      u = new URL(url)
    } catch {
      resolve({ ok: false, error: 'bad url', ms: 0 })
      return
    }
    const mod = u.protocol === 'http:' ? http : https
    const opts = {
      method: headOnly ? 'HEAD' : 'GET',
      headers: {
        'user-agent': UA,
        accept: '*/*',
        'accept-encoding': 'identity',
        ...(range ? { range } : {}),
      },
      ca: CA,
      timeout: timeoutMs,
      rejectUnauthorized: !insecure,
    }
    let ttfb = -1
    let settled = false
    const req = mod.request(u, opts, (res) => {
      ttfb = Date.now() - started
      const status = res.statusCode
      const loc = res.headers.location
      if (status >= 300 && status < 400 && loc) {
        res.resume()
        req.destroy()
        if (settled) return
        settled = true
        resolve({ redirect: new URL(loc, url).href, status, ttfb, ms: ttfb })
        return
      }
      let got = 0
      const finish = () => {
        if (settled) return
        settled = true
        const ms = Math.max(1, Date.now() - started)
        resolve({
          ok: status < 400 && (got > 0 || headOnly),
          status,
          ttfb,
          bytes: got,
          kbps: Math.round((got / 1024 / ms) * 1000),
          clen: Number(res.headers['content-length']) || -1,
          ms,
        })
      }
      if (headOnly) {
        got = Number(res.headers['content-length']) || 0
        res.resume()
        finish()
        return
      }
      res.on('data', (c) => {
        got += c.length
        if (got >= limit) {
          finish()
          res.destroy()
        }
      })
      res.once('end', finish)
      res.once('error', finish)
    })
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })))
    req.on('error', (e) => {
      if (settled) return
      settled = true
      resolve({ ok: false, error: e.code || e.message, ms: Date.now() - started })
    })
    req.end()
  })
}

async function follow(url, opts = {}) {
  let cur = url
  for (let hop = 0; hop < 6; hop += 1) {
    let r = await once(cur, opts)
    if (r.redirect) {
      cur = r.redirect
      continue
    }
    if (!r.ok && (r.error === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' || /CERT|SSL/i.test(String(r.error)))) {
      r = await once(cur, { ...opts, insecure: true })
    }
    return { ...r, finalUrl: cur, host: safeHost(cur) }
  }
  return { ok: false, error: 'redirect loop', ms: 0, host: safeHost(url) }
}

function safeHost(u) {
  try {
    return new URL(u).hostname
  } catch {
    return ''
  }
}

const PREFIX = [
  'https://gh-proxy.com',
  'https://gh-proxy.org',
  'https://ghproxy.net',
  'https://ghproxy.imciel.com',
  'https://ghfile.geekertao.top',
  'https://gh-proxy.cc',
  'https://githubproxy.cc',
  'https://gh.catmak.name',
  'https://gitproxy.click',
  'https://ghproxy.homeboyc.cn',
  'https://ghfast.top',
  'https://gh.con.sh',
  'https://ghps.cc',
  'https://gh.llkk.cc',
  'https://gh-proxy.ygxz.in',
  'https://gh.api.99988866.xyz',
  'https://ghproxy.1888866.xyz',
  'https://gh.200082.xyz',
  'https://hub.gitmirror.com',
  'https://github.moeyy.xyz',
  'https://gh-proxy.lvdp.net',
  'https://gh.xxooo.cf',
  'https://ghproxy.vin',
  'https://ghproxy.liuzhiaird.cn',
  'https://gh.jasonzeng.dev',
  'https://ghp.arislee.com',
  'https://mirror.ghproxy.com',
  'https://ghproxy.top',
  'https://gh.monlor.com',
  'https://gh-proxy.moeyy.xyz',
  'https://ghproxy.fsou.cc',
  'https://github.ur1.fun',
  'https://gh.6yit.com',
  'https://ghp.moe',
  'https://ghproxy.link',
  'https://gh.nxnow.top',
  'https://gh.ckmmm.com',
  'https://ghpr.cc',
  'https://gh.zyha.cn',
  'https://gh.yuniy.com',
  'https://gh.lcayun.cn',
  'https://gh.927223.xyz',
  'https://gh-proxy.8mi.tech',
  'https://gh.leio.me',
  'https://gh.tatsuki.dev',
  'https://hub.whtrys.space',
  'https://gh.7boe.top',
  'https://ghproxy.cfd',
  'https://gh-proxy.pages.dev',
  'https://gh-proxy.deno.dev',
  'https://ghproxy.goonas.com',
]

const RAW_HOSTS = [
  'githubraw.com',
  'raw.gitmirror.com',
  'raw.fastgit.org',
  'raw.kgithub.com',
  'raw.gitmirror.net',
  'raw.staticdn.net',
  'raw.zhangzifan.com',
  'raw.gitspeed.com',
]

const JSDELIVR = ['cdn.jsdelivr.net', 'fastly.jsdelivr.net', 'gcore.jsdelivr.net', 'testingcf.jsdelivr.net']

const CLONE = [
  'https://gitclone.com/github.com/octocat/Hello-World.git',
  'https://gh-proxy.com/https://github.com/octocat/Hello-World.git',
  'https://githubproxy.cc/https://github.com/octocat/Hello-World.git',
  'https://ghfile.geekertao.top/https://github.com/octocat/Hello-World.git',
  'https://gh-proxy.org/https://github.com/octocat/Hello-World.git',
  'https://ghproxy.imciel.com/https://github.com/octocat/Hello-World.git',
  'https://githubfast.com/octocat/Hello-World.git',
  'https://gh.catmak.name/https://github.com/octocat/Hello-World.git',
]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let i = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const k = i++
      if (k >= items.length) return
      out[k] = await fn(items[k], k)
    }
  })
  await Promise.all(workers)
  return out
}

console.log('=== 1/4 前缀代理（Release 分片 512KB，跟重定向） ===')
const p1 = await mapLimit(PREFIX, 8, async (base) => {
  const url = `${base.replace(/\/+$/, '')}/${REL}`
  const r = await follow(url, { limit: 524288, range: 'bytes=0-524287', timeoutMs: 15000 })
  return { base, ...r }
})
p1.sort((a, b) => (b.ok ? 1 : 0) - (a.ok ? 1 : 0) || b.kbps - a.kbps)
for (const r of p1) {
  const off = r.finalUrl && safeHost(r.finalUrl) !== safeHost(r.base) ? `  → ${safeHost(r.finalUrl)}` : ''
  console.log(
    `${r.ok ? 'OK  ' : 'FAIL'} ${safeHost(r.base).padEnd(24)} ${String(r.status ?? r.error ?? '-').padEnd(14)} ` +
      `${String(r.kbps ?? 0).padStart(6)} KB/s  TTFB ${String(r.ttfb ?? '-').padStart(5)}ms${off}`,
  )
}
console.log('\n可用前缀代理：')
console.log(p1.filter((r) => r.ok).map((r) => `  '${r.base}', // ${r.kbps} KB/s`).join('\n'))

await sleep(500)

console.log('\n=== 2/4 raw 主机改写（1MB 文件） ===')
for (const host of RAW_HOSTS) {
  const url = `https://${host}/nodejs/node/main/doc/api/http.md`
  const r = await follow(url, { limit: 262144, timeoutMs: 12000 })
  console.log(
    `${r.ok ? 'OK  ' : 'FAIL'} ${host.padEnd(24)} ${String(r.status ?? r.error ?? '-').padEnd(14)} ` +
      `${String(r.kbps ?? 0).padStart(6)} KB/s  TTFB ${String(r.ttfb ?? '-').padStart(5)}ms  bytes ${r.bytes ?? 0}`,
  )
}

console.log('\n=== 3/4 jsDelivr 单文件（1MB 文件） ===')
for (const host of JSDELIVR) {
  const url = `https://${host}/gh/nodejs/node@main/doc/api/http.md`
  const r = await follow(url, { limit: 262144, timeoutMs: 12000 })
  const off = r.finalUrl && safeHost(r.finalUrl) !== host ? `  → ${safeHost(r.finalUrl)}` : ''
  console.log(
    `${r.ok ? 'OK  ' : 'FAIL'} ${host.padEnd(24)} ${String(r.status ?? r.error ?? '-').padEnd(14)} ` +
      `${String(r.kbps ?? 0).padStart(6)} KB/s  TTFB ${String(r.ttfb ?? '-').padStart(5)}ms${off}`,
  )
}

console.log('\n=== 4/4 git clone 端点（info/refs 探测） ===')
for (const url of CLONE) {
  const probe = `${url.replace(/\/+$/, '')}/info/refs?service=git-upload-pack`
  const r = await follow(probe, { limit: 4096, timeoutMs: 12000 })
  const label = url.replace('https://', '').replace('https://github.com/', '…/')
  console.log(
    `${r.ok ? 'OK  ' : 'FAIL'} ${label.padEnd(46)} ${String(r.status ?? r.error ?? '-').padEnd(14)} ` +
      `${String(r.kbps ?? 0).padStart(6)} KB/s  ${r.bytes ?? 0}B`,
  )
}
