# Changelog

## 1.1.0

### 提速：测速从 ~23s 降到 2.6~5.5s

`bench()` 以前用 `Promise.all` 等所有候选线路返回，一条慢线路（实测有 8.4s 才跑完的）会把整体拖到 20 秒以上，哪怕最快的线路 1 秒内就已应答。

现在改为边收边判：成功线路达到阈值后再等一个短缓冲就返回，其余请求直接放弃。深采样复测只在真正咬得很紧时触发，采样量从 1MB 降到 512KB。

实测中位耗时 2.6~5.5s，提速约 4~8 倍。早退不损失选路准确性——返回结果仍按真实吞吐排序，下载失败会照常降级。

### 新增：额外 CA 包支持

支持通过 `GH_MIRROR_CA`、`NODE_EXTRA_CA_CERTS` 或 `~/.dsh/extra-ca.pem` 提供额外信任的 CA。

用于穿过本地中间人转发代理：这类工具把域名重定向到 127.0.0.1 后由本地进程转发，其根证书虽然装在系统证书库里，但 Node 的 `getCACertificates('system')` 未必能取到，导致下载报 `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`。显式提供 PEM 即可解决。

### 变更：镜像池精简为 14 条

按五轮平均吞吐剔除了最慢的 5 条（`gh-proxy.com` 3.5 KB/s、`ghproxy.net` 11.6 KB/s、`gh-proxy.cc` 57.3 KB/s、`gh.nxnow.top` 79.4 KB/s、`cdn.gh-proxy.org` 102.3 KB/s）。

`ghproxy.imciel.com` 按其维护者请求移除——该节点部署在免费套餐上，额度触顶且配置了严格限流。

### 新增：`gh_download` / `gh_clone` 支持 `mirrors` 参数

可临时指定本次测速的镜像列表，不必改全局配置。

---

## 1.0.0

首个版本。

- 四类通道并发测速：前缀镜像、raw 主机改写、jsDelivr、直连
- 按吞吐 × 延迟惩罚 × 历史成绩排序，前两名接近时加深采样
- 广告页识别：返回 `text/html` 的伪装站点自动跳过
- gzip 处理：镜像无视 `Accept-Encoding` 强压时，不拿压缩后的长度做校验
- 大文件分段并发下载，每段校验字节数，失败重试
- 下载失败按排名逐条降级
- `gh_bench` / `gh_download` / `gh_clone` 三个工具 + 独立 CLI
