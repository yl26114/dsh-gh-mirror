/**
 * 多目标横向评测：用插件自身的 bench 引擎，对同一批候选镜像在多个真实目标上排名，
 * 汇总"平均名次"决定谁该进 DEFAULT_MIRRORS。
 *
 *   node test/bench-all.mjs
 */
import { bench } from '../lib/engine.js'

const CANDIDATES = [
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
  'https://moeyy.cn/gh-proxy',
  'https://github.akams.cn',
  'https://gh.con.sh',
  'https://ghps.cc',
  'https://gh.llkk.cc',
  'https://gh-proxy.ygxz.in',
]

const TARGETS = [
  ['raw 大文件', 'https://raw.githubusercontent.com/nodejs/node/main/doc/api/http.md'],
  ['Release 资产', 'https://github.com/cli/cli/releases/download/v2.63.2/gh_2.63.2_windows_amd64.zip'],
  ['codeload 归档', 'https://codeload.github.com/octocat/Hello-World/zip/refs/heads/master'],
]

const score = new Map() // host -> { ranks:[], kbps:[], fails:0, sizes:Set }

function note(host, rank, kbps, ok) {
  if (!score.has(host)) score.set(host, { ranks: [], kbps: [], fails: 0 })
  const s = score.get(host)
  if (ok) {
    s.ranks.push(rank)
    s.kbps.push(kbps)
  } else s.fails += 1
}

for (const [label, url] of TARGETS) {
  console.log(`\n===== ${label} =====\n${url}`)
  const r = await bench(url, { mirrors: CANDIDATES, sampleBytes: 512 * 1024, timeoutMs: 9000 })
  console.log(`耗时 ${r.elapsedMs}ms，候选 ${r.candidates}`)
  r.ranked.forEach((row, i) => {
    console.log(
      `${String(i + 1).padStart(2)}. ${row.host.padEnd(24)} ${String(row.kbps).padStart(7)} KB/s  ` +
        `TTFB ${String(row.ttfb ?? '-').padStart(5)}ms  ${row.direct ? '直连' : '镜像'}${row.ranged ? ' / 分段' : ''}` +
        (row.encoded ? ' / gzip' : ''),
    )
    note(row.host, i + 1, row.kbps, true)
  })
  if (r.failed.length) console.log('不可用：' + r.failed.map((f) => `${f.host}(${f.error})`).join(', '))
  for (const f of r.failed) note(f.host, 99, 0, false)
}

console.log('\n===== 汇总 =====')
const rows = [...score.entries()]
  .map(([host, s]) => ({
    host,
    ok: s.ranks.length,
    fails: s.fails,
    avgRank: s.ranks.length ? s.ranks.reduce((a, b) => a + b, 0) / s.ranks.length : 99,
    medKbps: s.kbps.length ? s.kbps.slice().sort((a, b) => a - b)[Math.floor(s.kbps.length / 2)] : 0,
    maxKbps: s.kbps.length ? Math.max(...s.kbps) : 0,
  }))
  .sort((a, b) => b.ok - a.ok || a.avgRank - b.avgRank)

console.log('可用 失败 平均名次 中位速度 峰值速度  镜像')
for (const r of rows) {
  console.log(
    `${String(r.ok).padStart(4)} ${String(r.fails).padStart(4)} ${r.avgRank.toFixed(2).padStart(8)} ` +
      `${String(r.medKbps).padStart(8)} ${String(r.maxKbps).padStart(8)}  ${r.host}`,
  )
}

console.log('\n推荐池（可用 2 次以上且平均名次靠前）：')
const pool = rows.filter((r) => r.ok >= 2).map((r) => `  '${r.host}',`)
console.log(pool.join('\n'))
