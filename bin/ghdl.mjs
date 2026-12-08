#!/usr/bin/env node
/**
 * ghdl —— GitHub 加速通道测速下载命令行（插件之外的独立入口）。
 *
 *   node bin/ghdl.mjs bench  <github-url>
 *   node bin/ghdl.mjs url    <github-url>          # 只打印最快地址
 *   node bin/ghdl.mjs get    <github-url> [out]    # 测速后下载
 *   node bin/ghdl.mjs clone  <owner/repo>          # 打印最快 clone 命令
 */
import { bench, cloneUrl, fetchGithub, formatBench } from '../lib/engine.js'

const [, , cmd, ...rest] = process.argv

function usage(code = 1) {
  console.log(`用法:
  node bin/ghdl.mjs bench <github-url>          测速并列出所有通道排名
  node bin/ghdl.mjs url   <github-url>          只输出最快的地址
  node bin/ghdl.mjs get   <github-url> [out]    测速后下载（out 可为文件或目录）
  node bin/ghdl.mjs clone <owner/repo>          输出实测最快的 git clone 命令
        -c/--connections N                     分段并发数，默认 4

示例:
  node bin/ghdl.mjs get https://github.com/cli/cli/releases/download/v2.63.2/gh_2.63.2_windows_amd64.zip
  node bin/ghdl.mjs clone torvalds/linux
`)
  process.exit(code)
}

const flags = {}
const positional = []
for (let i = 0; i < rest.length; i += 1) {
  const a = rest[i]
  if (a === '-c' || a === '--connections') {
    flags.connections = Number(rest[++i])
  } else if (a.startsWith('-')) {
    flags[a.replace(/^-+/, '')] = true
  } else {
    positional.push(a)
  }
}

const target = positional[0]
if (!cmd || !target) usage()

if (cmd === 'bench' || cmd === 'url') {
  const r = await bench(target, {})
  if (cmd === 'bench') {
    console.log(formatBench(r))
  } else {
    console.log(r.ranked[0]?.url ?? '')
  }
} else if (cmd === 'get') {
  const out = positional[1]
  const r = await fetchGithub(target, { out, connections: flags.connections || 4 })
  console.log(formatBench(r.bench))
  console.log('')
  console.log(`已下载：${r.result.path}`)
  console.log(`${r.result.bytes} 字节 / ${r.result.seconds}s / ${r.result.kbps} KB/s`)
  console.log(`线路：${r.chosen.host}${r.result.parallel ? ` (${r.result.connections} 段并发)` : ''}`)
  if (r.verified === false) console.log('警告：大小校验不符')
  if (r.attempts.some((a) => !a.ok)) {
    console.log('降级记录：' + r.attempts.map((a) => `${a.host}:${a.ok ? 'OK' : a.error}`).join(' | '))
  }
} else if (cmd === 'clone') {
  const r = await cloneUrl(target, {})
  console.log(formatBench(r.bench))
  console.log('')
  console.log(`最快远端：${r.url}`)
  console.log(`线路：${r.host}`)
  console.log(`\n执行：\ngit clone ${r.url}`)
} else {
  usage()
}
