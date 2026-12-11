#!/usr/bin/env node
/**
 * 发布脚本：升版本 → 更新 CHANGELOG → 提交 → 打 tag → 推送。
 *
 *   node scripts/release.mjs patch "修复了 XX"
 *   node scripts/release.mjs minor "新增 XX 能力"
 *   node scripts/release.mjs major "不兼容变更"
 *
 *   --dry-run   只打印将要发生的事，不改任何文件
 *   --no-push   提交和打 tag，但不推送
 *
 * 环境变量：
 *   RELEASE_FORBIDDEN   逗号分隔的敏感词，提交前扫描，命中则中止
 *                       （放环境变量而不是写进仓库，避免敏感词本身入库）
 *   GIT_SSL_CAINFO      本地有中间人代理时指向合并后的 CA 包
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)

const flags = new Set(args.filter((a) => a.startsWith('--')))
const positional = args.filter((a) => !a.startsWith('--'))
const bump = positional[0]
const summary = positional[1] ?? ''

const DRY = flags.has('--dry-run')
const NO_PUSH = flags.has('--no-push')

const COLOR = process.stdout.isTTY
const c = {
  dim: (s) => (COLOR ? `\x1b[2m${s}\x1b[0m` : s),
  green: (s) => (COLOR ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s) => (COLOR ? `\x1b[33m${s}\x1b[0m` : s),
  red: (s) => (COLOR ? `\x1b[31m${s}\x1b[0m` : s),
  bold: (s) => (COLOR ? `\x1b[1m${s}\x1b[0m` : s),
}

function die(msg) {
  console.error(c.red(`✗ ${msg}`))
  process.exit(1)
}

function git(...argv) {
  return execFileSync('git', argv, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      // 本地有 MITM 代理时，git 需要显式 CA 才能验证远端
      ...(process.env.GIT_SSL_CAINFO ? {} : {}),
    },
  }).trim()
}

/** 带 openssl 后端跑 git，绕过 Windows schannel 的凭据问题。 */
function gitTls(...argv) {
  return execFileSync('git', ['-c', 'http.sslBackend=openssl', ...argv], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  }).trim()
}

function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v)
  if (!m) die(`版本号格式不对: ${v}`)
  return { major: +m[1], minor: +m[2], patch: +m[3] }
}

function bumpVersion(current, kind) {
  const v = parseVersion(current)
  if (kind === 'major') return `${v.major + 1}.0.0`
  if (kind === 'minor') return `${v.major}.${v.minor + 1}.0`
  if (kind === 'patch') return `${v.major}.${v.minor}.${v.patch + 1}`
  die(`bump 类型必须是 patch / minor / major，收到: ${kind}`)
}

// ── 前置检查 ───────────────────────────────────────────
if (!bump) {
  console.log(`用法:
  node scripts/release.mjs <patch|minor|major> "变更说明"
    --dry-run   只看计划，不改文件
    --no-push   提交和打 tag，但不推送`)
  process.exit(0)
}

const branch = git('rev-parse', '--abbrev-ref', 'HEAD')
if (branch !== 'master' && branch !== 'main') {
  die(`当前分支是 ${branch}，发布应在 master/main 上进行`)
}

const dirty = git('status', '--porcelain')
if (dirty) {
  die(`工作区有未提交的改动：\n${dirty}\n先提交或 stash 再发布`)
}

// ── 敏感词扫描 ─────────────────────────────────────────
const forbidden = (process.env.RELEASE_FORBIDDEN ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

if (forbidden.length > 0) {
  const { readdirSync, statSync } = await import('node:fs')
  const hits = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === '.git' || name === 'node_modules') continue
      const full = join(dir, name)
      const st = statSync(full)
      if (st.isDirectory()) walk(full)
      else if (/\.(js|mjs|json|ya?ml|md|txt)$/.test(name)) {
        const text = readFileSync(full, 'utf8')
        for (const word of forbidden) {
          if (text.includes(word)) hits.push(`${full.slice(ROOT.length + 1)} 含 "${word}"`)
        }
      }
    }
  }
  walk(ROOT)
  if (hits.length > 0) {
    die(`敏感词扫描命中，已中止：\n  ${hits.join('\n  ')}`)
  }
  console.log(c.green(`✓ 敏感词扫描通过（检查了 ${forbidden.length} 个词）`))
} else {
  console.log(c.dim('· 未设置 RELEASE_FORBIDDEN，跳过敏感词扫描'))
}

// ── 计算新版本 ─────────────────────────────────────────
const pkgPath = join(ROOT, 'package.json')
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
const oldVersion = pkg.version
const newVersion = bumpVersion(oldVersion, bump)

console.log('')
console.log(`  ${c.dim('当前版本')}  ${oldVersion}`)
console.log(`  ${c.dim('新版本')}    ${c.bold(newVersion)}`)

// ── 更新 CHANGELOG ─────────────────────────────────────
const changelogPath = join(ROOT, 'CHANGELOG.md')
let changelog = ''
if (existsSync(changelogPath)) {
  changelog = readFileSync(changelogPath, 'utf8')
} else {
  changelog = '# Changelog\n\n'
}

const date = new Date().toISOString().slice(0, 10)
const entry = `## ${newVersion}\n\n_${date}_\n\n${summary ? `- ${summary}\n` : '- （补充变更说明）\n'}\n`

// 插到第一个 "## " 之前；没有则追加到末尾
const firstSection = changelog.indexOf('\n## ')
const nextChangelog =
  firstSection === -1
    ? `${changelog.trimEnd()}\n\n${entry}`
    : `${changelog.slice(0, firstSection + 1)}${entry}${changelog.slice(firstSection + 1)}`

// ── dry-run 到此为止 ───────────────────────────────────
if (DRY) {
  console.log('')
  console.log(c.yellow('── dry-run：以下操作不会真的执行 ──'))
  console.log(`  改 package.json  version → ${newVersion}`)
  console.log(`  改 CHANGELOG.md  插入 "## ${newVersion}"`)
  console.log(`  git add / commit "Release ${newVersion}"`)
  console.log(`  git tag -a v${newVersion}`)
  if (!NO_PUSH) console.log(`  git push origin ${branch} + v${newVersion}`)
  process.exit(0)
}

// ── 写入文件 ───────────────────────────────────────────
pkg.version = newVersion
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
writeFileSync(changelogPath, nextChangelog, 'utf8')
console.log(c.green('✓ package.json / CHANGELOG.md 已更新'))

// ── 提交 ───────────────────────────────────────────────
git('add', 'package.json', 'CHANGELOG.md')
const message = `Release ${newVersion}${summary ? `\n\n${summary}` : ''}`
git('commit', '-m', message)
console.log(c.green(`✓ 已提交: Release ${newVersion}`))

// ── 打 tag ─────────────────────────────────────────────
git('tag', '-a', `v${newVersion}`, '-m', `v${newVersion}${summary ? `: ${summary}` : ''}`)
console.log(c.green(`✓ 已打 tag: v${newVersion}`))

// ── 推送 ───────────────────────────────────────────────
if (NO_PUSH) {
  console.log(c.yellow('· --no-push：跳过推送。手动推送用：'))
  console.log(`    git push origin ${branch}`)
  console.log(`    git push origin v${newVersion}`)
  process.exit(0)
}

try {
  gitTls('push', 'origin', branch)
  gitTls('push', 'origin', `v${newVersion}`)
  console.log(c.green('✓ 已推送 commit 与 tag'))
} catch (err) {
  console.error(c.red('✗ 推送失败，本地 commit 和 tag 已存在，可稍后手动重推：'))
  console.error(`    git push origin ${branch}`)
  console.error(`    git push origin v${newVersion}`)
  if (err.stderr) console.error(c.dim(String(err.stderr).trim()))
  process.exit(1)
}

console.log('')
console.log(c.bold(`发布完成: ${oldVersion} → ${newVersion}`))
console.log(c.dim('提示：已安装的用户需要重新执行 add 才会拿到新版本，'))
console.log(c.dim('      git 依赖锁定 commit SHA，不会自动更新。'))
