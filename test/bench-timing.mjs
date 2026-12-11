/**
 * 测速耗时基准：验证早退优化的实际效果。
 *
 *   node test/bench-timing.mjs
 *
 * 用公开的 GitHub Release 资产做样本，连续测 5 轮，输出耗时分布与提速倍数。
 * 数值随网络环境波动，重点是看"中位耗时"而不是绝对值。
 */
import { bench } from '../lib/engine.js'

// 任意一个稳定的 Release 资产即可，换成你手头的链接也行
const URL =
  process.env.BENCH_URL ||
  'https://github.com/cli/cli/releases/download/v2.63.2/gh_2.63.2_windows_amd64.zip'

const ROUNDS = Number(process.env.BENCH_ROUNDS) || 5

console.log(`样本: ${URL}`)
console.log(`连续测速 ${ROUNDS} 轮...\n`)

const times = []
for (let i = 1; i <= ROUNDS; i += 1) {
  const r = await bench(URL, { sampleBytes: 196608, timeoutMs: 7000 })
  times.push(r.elapsedMs)
  const fastest = r.ranked[0]
  console.log(
    `  第${i}轮: ${String(r.elapsedMs).padStart(5)}ms | ` +
    `实测 ${r.tested}/${r.candidates} | 早退:${r.earlyExit ? '是' : '否'} | ` +
    `最快 ${fastest ? `${Math.round(fastest.kbps)} KB/s (${fastest.host})` : '无'}`,
  )
}

const sorted = [...times].sort((a, b) => a - b)
const median = sorted[Math.floor(sorted.length / 2)]
const avg = Math.round(times.reduce((a, b) => a + b, 0) / times.length)

console.log('')
console.log(`  最快: ${sorted[0]}ms   最慢: ${sorted[sorted.length - 1]}ms`)
console.log(`  中位: ${median}ms   平均: ${avg}ms`)
console.log('')
console.log('  参考：未启用早退时（等全部线路跑完）约 20-25s')
if (median > 0) console.log(`  本次提速: 约 ${Math.round(22000 / median)}x`)
