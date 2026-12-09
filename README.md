# dsh-gh-mirror

GitHub 国内加速通道**自动测速 + 最快线路下载**的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件（附独立 CLI）。

不再手工试哪个镜像快：每次都在**当前机器**上真实采样所有候选线路，按吞吐排序挑第一名下载，失败自动换下一条。广告页镜像自动识别跳过。

## 安装

```bash
# GitHub 来源
dsh plugin --profile web add github:yl26114/dsh-gh-mirror

# npm 来源（发布后）
dsh plugin --profile web add dsh-gh-mirror
```

GitHub 来源首次安装若停在 `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`，按 DSH 打印的提示把对应键加进该 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds` 下，重跑一次即可。

装好后 DSH 多三个工具：

| 工具 | 作用 |
| --- | --- |
| `gh_bench` | 只测速，返回四类通道排名 + 最快地址 |
| `gh_download` | 测速 → 选最快 → 下载 → 失败降级 → 校验 |
| `gh_clone` | 返回实测最快的可用 `git clone` 地址与完整命令 |

三个工具都支持可选 `mirrors` 数组参数：临时指定本次要测的前缀镜像，不改全局配置，用于加私有镜像或调试新源。

## 四类通道，一起测速

| 通道 | 用法 | 适用 |
| --- | --- | --- |
| **前缀代理** | `https://<镜像>/https://github.com/...` | Release 资产、codeload 归档、raw、git clone |
| **raw 主机改写** | `raw.githubusercontent.com` → `githubraw.com` | 只换 host 的 raw 文件 |
| **jsDelivr** | `cdn.jsdelivr.net/gh/<owner>/<repo>@<ref>/<path>` | 单文件快速分发 |
| **直连** | 原始 `github.com` 地址 | 有时代理线路比直连慢 |

一次调用把这四类全部展开成候选，并发实测后按 `吞吐 × 延迟惩罚 × 历史成绩` 排序。第一名与第二名差距 < 45% 时再加深采样复测。

## 默认镜像池

默认 14 条前缀代理，在**开发机**上五轮平均吞吐筛选后保留（2026-12）：

| 镜像 | 五轮平均 | 备注 |
| --- | --- | --- |
| `gh.chjina.com` | 178 KB/s | 五轮最快 |
| `ghp.keleyaa.com` | 170 KB/s | |
| `gh.catmak.name` | 157 KB/s | 稳，clone 也可以 |
| `ghfile.geekertao.top` | 146 KB/s | 会 302 到 `gh.dpik.top`，仍返回文件 |
| `github.boki.moe` | 145 KB/s | |
| `gh-proxy.org` | 143 KB/s | |
| `gh.ddlc.top` | 141 KB/s | |
| `edgeone.gh-proxy.org` | 138 KB/s | 波动极大（38~326 KB/s） |
| `githubproxy.cc` | 136 KB/s | |
| `gh.monlor.com` | 117 KB/s | 有一轮超时 |
| `cdn.crashmc.com` | 104 KB/s | |
| `github.ednovas.xyz` | 104 KB/s | |
| `gitproxy.mrhjx.cn` | 139 KB/s | |

> **这些数字只是开发机的实测值，不代表你的环境。** 插件每次运行都会在你的机器上重新实测全部候选 + 直连，谁快用谁。公益镜像寿命很短，失效的会自动跳过；写死单个镜像的方案经常踩到挂掉的站点。

已剔除（平均最慢或失效）：`gh-proxy.com`、`ghproxy.net`、`gh-proxy.cc`、`gh.nxnow.top`、`cdn.gh-proxy.org`，以及一批返回广告页/域名失效的地址（见 `EXCLUDED`）。`ghproxy.imciel.com` 由维护者主动请求移除（CF Workers 免费额度日限 10 万，已多次触顶并配严格限流）。

## 独立 CLI

不装插件也能直接用：

```bash
node bin/ghdl.mjs bench <github-url>              # 测速并列出所有通道排名
node bin/ghdl.mjs url   <github-url>              # 只输出最快的地址
node bin/ghdl.mjs get   <github-url> [out]        # 测速后下载（out 可为文件或目录）
node bin/ghdl.mjs get   <github-url> -c 8         # 8 段并发
node bin/ghdl.mjs clone <owner/repo>              # 输出实测最快的 git clone 命令
```

## 配置

在 profile 的 patch 或 `cordis.patch.yml` 里覆盖 `dsh-gh-mirror` 的 config：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `mirrors` | 14 条 | 前缀镜像基址；也可用工具参数临时覆盖 |
| `rawMirrors` | `https://githubraw.com` | raw 主机改写 |
| `jsdelivr` | fastly / testingcf / gcore | 单文件 CDN |
| `connections` | 4 | >4MB 文件分段并发数，上限 8 |
| `sampleBytes` | 196608 | 单线路测速采样字节数 |
| `timeoutMs` | 7000 | 单线路测速超时 |
| `cacheDir` | `$DSH_HOME/cache/gh-mirror` | 线路历史成绩 |

## 实现细节

- **广告页识别**：`Content-Type: text/html` 且不是 `.html` 目标 → 判定为落地页，直接跳过。挡住 `gitproxy.click` / `ghpr.cc` / `ghproxy.cfd` 这类伪装成加速站的站点。
- **证书**：镜像常用系统 CA 签发，插件合并 `tls.rootCertificates` 与 `tls.getCACertificates('system')`，避免 `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`。
- **gzip 陷阱**：镜像常无视 `Accept-Encoding: identity` 强行 gzip，此时 `Content-Length` / `Content-Range` 是压缩后长度。插件标记 `encoded`，不拿它做校验，也不在该线路上开分段；下载时按 `content-encoding` 自动解压。
- **clone 选择**：镜像吞吐 ≥ 直连 70% 才用镜像，否则直连本来够快，不必绕一圈。clone 探测走真实 `info/refs?service=git-upload-pack`，不是猜的。
- **fragment 校验**：分段下载每段都校验字节数，短了重试三次。

## 卸载

```bash
dsh plugin remove dsh-gh-mirror
```

删除线路历史缓存：`$DSH_HOME/cache/gh-mirror`。

## 许可证

MIT
