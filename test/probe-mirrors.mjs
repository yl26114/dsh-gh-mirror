/**
 * 镜像可用性批量探测：对每条候选线路发一次真实请求，输出状态码、TTFB、真实吞吐。
 * 会跟随重定向（很多镜像对 Release 也会 302）。
 *
 *   node test/probe-mirrors.mjs            # 全量
 *   node test/probe-mirrors.mjs ghproxy    # 只测名字含 ghproxy 的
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

/* 用稍大的文件测吞吐，不然 13 字节的 README 全显示 0 KB/s */
const RAW = 'https://raw.githubusercontent.com/facebook/react/main/README.md'
const BIG = 'https://github.com/cli/cli/releases/download/v2.63.2/gh_2.63.2_windows_amd64.zip'

function once(url, { limit, timeoutMs, range, insecure }) {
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
      method: 'GET',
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
          ok: status < 400 && got > 0,
          status,
          ttfb,
          bytes: got,
          kbps: Math.round((got / 1024 / ms) * 1000),
          ms,
        })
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

async function fetchRange(url, opts) {
  let cur = url
  for (let hop = 0; hop < 5; hop += 1) {
    let r = await once(cur, { insecure: opts.insecure ?? false, ...opts })
    if (r.redirect) {
      cur = r.redirect
      continue
    }
    if (!r.ok && !r.insecure && (r.error === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' || /CERT|SSL/.test(String(r.error)))) {
      r = await once(cur, { insecure: true, ...opts })
    }
    return { ...r, finalUrl: cur }
  }
  return { ok: false, error: 'too many redirects', ms: 0 }
}

const PREFIX = [
  // —— 现有池 ——
  ['gh-proxy.com', 'https://gh-proxy.com'],
  ['gh-proxy.org', 'https://gh-proxy.org'],
  ['ghproxy.net', 'https://ghproxy.net'],
  ['ghproxy.imciel.com', 'https://ghproxy.imciel.com'],
  ['ghfile.geekertao.top', 'https://ghfile.geekertao.top'],
  ['gh-proxy.cc', 'https://gh-proxy.cc'],
  // —— 用户给的清单 ——
  ['ghproxy.homeboyc.cn', 'https://ghproxy.homeboyc.cn'],
  ['ghfast.top', 'https://ghfast.top'],
  ['github.akams.cn', 'https://github.akams.cn'],
  ['moeyy.cn/gh-proxy', 'https://moeyy.cn/gh-proxy'],
  ['ghp.ci', 'https://ghp.ci'],
  ['githubproxy.cc', 'https://githubproxy.cc'],
  ['mirror.ghproxy.com', 'https://mirror.ghproxy.com'],
  ['mirrors.chenby.cn', 'https://mirrors.chenby.cn'],
  ['gitmirror.com', 'https://gitmirror.com'],
  ['www.webcache.cn', 'https://www.webcache.cn'],
  // —— 社区流传的其它前缀代理 ——
  ['gh.catmak.name', 'https://gh.catmak.name'],
  ['gitproxy.click', 'https://gitproxy.click'],
  ['7ed.net/gh', 'https://7ed.net/gh'],
  ['gh.con.sh', 'https://gh.con.sh'],
  ['ghps.cc', 'https://ghps.cc'],
  ['gh.llkk.cc', 'https://gh.llkk.cc'],
  ['gh-proxy.ygxz.in', 'https://gh-proxy.ygxz.in'],
  ['ghproxy.cfd', 'https://ghproxy.cfd'],
  ['gh.api.99988866.xyz', 'https://gh.api.99988866.xyz'],
  ['hub.gitmirror.com', 'https://hub.gitmirror.com'],
  ['github.moeyy.xyz', 'https://github.moeyy.xyz'],
  ['ghproxy.liuzhiaird.cn', 'https://ghproxy.liuzhiaird.cn'],
  ['gh.jasonzeng.dev', 'https://gh.jasonzeng.dev'],
  ['ghp.arislee.com', 'https://ghp.arislee.com'],
  ['ghproxy.vin', 'https://ghproxy.vin'],
  ['gh.200082.xyz', 'https://gh.200082.xyz'],
  ['alist.3island.top/gh', 'https://alist.3island.top/gh'],
  ['gh-proxy.lvdp.net', 'https://gh-proxy.lvdp.net'],
]

const RAW_HOSTS = [
  'raw.gitmirror.com',
  'githubraw.com',
  'raw.fastgit.org',
  'raw.kgithub.com',
  'raw.gitmirror.net',
  'raw.staticdn.net',
]

const JSDELIVR = ['cdn.jsdelivr.net', 'fastly.jsdelivr.net', 'gcore.jsdelivr.net', 'testingcf.jsdelivr.net']

function line(r) {
  return (
    `${r.ok ? 'OK  ' : 'FAIL'} ${r.name.padEnd(23)} ${String(r.status ?? r.error ?? '-').padEnd(13)} ` +
    `${String(r.kbps ?? 0).padStart(6)} KB/s  TTFB ${String(r.ttfb ?? '-').padStart(5)}ms` +
    (r.finalUrl && new URL(r.finalUrl).hostname !== new URL(r.url).hostname ? `  → ${new URL(r.finalUrl).hostname}` : '')
  )
}

async function main() {
  const only = process.argv[2]

  console.log('=== 前缀式：raw 文件（64KB 采样） ===')
  const rows = []
  await Promise.all(
    PREFIX.filter(([n]) => !only || n.includes(only)).map(async ([name, base]) => {
      const url = `${base.replace(/\/+$/, '')}/${RAW}`
      const r = await fetchRange(url, { limit: 65536, timeoutMs: 12000 })
      rows.push({ name, base, url, ...r })
    }),
  )
  rows.sort((a, b) => (b.ok ? 1 : 0) - (a.ok ? 1 : 0) || b.kbps - a.kbps)
  rows.forEach((r) => console.log(line(r)))
  const alive = rows.filter((r) => r.ok)

  console.log('\n=== 前缀式：Release 分片 512KB ===')
  const big = []
  await Promise.all(
    alive.map(async (r) => {
      const url = `${r.base.replace(/\/+$/, '')}/${BIG}`
      const res = await fetchRange(url, { limit: 524288, timeoutMs: 20000, range: 'bytes=0-524287' })
      big.push({ name: r.name, base: r.base, url, ...res })
    }),
  )
  big.sort((a, b) => b.kbps - a.kbps)
  big.forEach((r) => console.log(line(r)))

  console.log('\n=== raw 主机改写 ===')
  for (const host of RAW_HOSTS) {
    const url = `https://${host}/facebook/react/main/README.md`
    const r = await fetchRange(url, { limit: 65536, timeoutMs: 12000 })
    console.log(line({ name: host, url, ...r }))
  }

  console.log('\n=== jsDelivr（单文件 CDN，支持 @tag 与 /gh/ 路径） ===')
  for (const host of JSDELIVR) {
    const url = `https://${host}/gh/facebook/react@main/README.md`
    const r = await fetchRange(url, { limit: 65536, timeoutMs: 12000 })
    console.log(line({ name: host, url, ...r }))
  }

  console.log('\n=== 结论：可用前缀代理 ===')
  console.log(alive.map((r) => `'${r.base}',`).join('\n'))
}

await main()
