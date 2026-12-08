/** 冒烟测试：用假的 Cordis ctx 加载插件，验证注册、schema、测速与下载链路。 */
import { apply, name } from '../index.js'
import { formatBench, resolveCandidates } from '../lib/engine.js'
import { rm, stat } from 'node:fs/promises'

const registered = []
const sections = []

const fakeCtx = {
  inject(_deps, fn) {
    fn({
      effect(factory) {
        const out = factory()
        return typeof out === 'function' ? out : () => {}
      },
      tools: { register(def) { registered.push(def); return () => {} } },
      systemPrompt: { section(opts) { sections.push(opts); return () => {} } },
    })
  },
}

apply(fakeCtx, { connections: 4, timeoutMs: 7000 })

console.log('plugin:', name)
console.log('prompt:', sections.map((s) => `${s.name}@${s.order} ${s.text.length}chars`))
console.log('tools:', registered.map((t) => t.name))

for (const tool of registered) {
  const p = tool.parameters
  console.log(`${tool.name}: root=${p.type} required=${JSON.stringify(p.required)} props=${Object.keys(p.properties).length}`)
  console.log(`${tool.name}: out=${tool.output.schema.type}`)
}

// 候选展开自检
const raw = resolveCandidates('https://raw.githubusercontent.com/nodejs/node/main/README.md')
const rel = resolveCandidates('https://github.com/cli/cli/releases/download/v2.63.2/gh_2.63.2_windows_amd64.zip')
const zip = resolveCandidates('https://codeload.github.com/octocat/Hello-World/zip/refs/heads/master')
const byKind = (list) => {
  const m = new Map()
  for (const c of list) m.set(c.strategy, (m.get(c.strategy) ?? 0) + 1)
  return JSON.stringify(Object.fromEntries(m))
}
console.log('\n候选展开:')
console.log('  raw  :', raw.length, byKind(raw))
console.log('  rel  :', rel.length, byKind(rel))
console.log('  cargo:', zip.length, byKind(zip))

const dlTool = registered.find((t) => t.name === 'gh_download')
const benchTool = registered.find((t) => t.name === 'gh_bench')
const signal = new AbortController().signal
const TARGET = 'https://github.com/cli/cli/releases/download/v2.63.2/gh_2.63.2_windows_amd64.zip'

const t1 = Date.now()
const dlRes = await dlTool.execute({ url: TARGET, out: 'test/out.zip' }, { signal })
console.log(`\n[download] ${Date.now() - t1}ms`)
console.log(dlTool.output.render({}, dlRes)[0].text)
console.log('file bytes:', (await stat('test/out.zip')).size)
await rm('test/out.zip', { force: true })

const b = await benchTool.execute({ url: 'https://raw.githubusercontent.com/facebook/react/main/README.md' }, { signal })
console.log('\n[bench raw]')
console.log(benchTool.output.render({}, b)[0].text)
