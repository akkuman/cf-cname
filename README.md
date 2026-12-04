# DNSPod DDNS

每小时优选 CF IP，
按 DNSPod 线路更新指定子域名的 A / AAAA 记录。

依赖腾讯云官方 SDK `tencentcloud-sdk-nodejs-dnspod`，由 SDK 负责鉴权签名与请求；
工作流使用 `actions/setup-node` 的 npm 缓存 + `npm ci` 安装依赖。

## 配置

在目标仓库的 `Settings → Secrets and variables → Actions` 中配置：

| 类型 | 名称 | 必填 | 说明 |
| --- | --- | --- | --- |
| Secret | `TENCENTCLOUD_SECRET_ID` | 是 | 腾讯云 API 密钥 SecretId，建议使用只授权 DNSPod 域名记录权限的子账号 |
| Secret | `TENCENTCLOUD_SECRET_KEY` | 是 | 腾讯云 API 密钥 SecretKey |
| Variable | `DNSPOD_DOMAIN` | 是 | 主域名，如 `example.com` |
| Variable | `DNSPOD_SUBDOMAIN` | 是 | 子域名（DNSPod 记录名），根记录填 `@`，如 `cf` |
| Secret | `DNSPOD_DOMAIN` / `DNSPOD_SUBDOMAIN` | 否 | 不想用 Variable 时，也可以放在 Secret 中 |

工作流中的域名读取顺序为 `vars.DNSPOD_DOMAIN` → `secrets.DNSPOD_DOMAIN`，子域名同理。

脚本支持的环境变量（工作流已内置，本地运行时可直接设置）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DRY_RUN` | 空（false） | `true` 时只打印计划变更，不修改 DNSPod |
| `DNSPOD_ENDPOINT` | `https://dnspod.tencentcloudapi.com` | DNSPod API 地址，仅本地联调指向 mock 服务时使用 |

## 依赖缓存与定时策略

- `actions/setup-node` 的 `cache: npm` 按 `package-lock.json` 哈希缓存 npm 下载缓存；
  依赖不变时 `npm ci` 直接复用缓存，不重复下载。
- 脚本每次运行都会查询一次 DNSPod 记录并与目标 IP 比对，只对变化的记录调用 `ModifyRecord`，
  不额外维护“上次已生效 IP”的状态文件。
- 每小时运行一次，满足“IP 变化后一小时内生效”。
- 定时任务使用 UTC，cron 为 `17 * * * *`；GitHub 对计划任务可能有数分钟到数十分钟延迟，
  且公共仓库连续 60 天无提交时计划任务会被自动停用（本目录附带 `keepalive.yml` 规避，见下节）。


## 本地运行

需要 Node.js 18+（脚本使用内置 `fetch` 与 `AbortSignal.timeout`）。

```bash
npm ci
export TENCENTCLOUD_SECRET_ID=...
export TENCENTCLOUD_SECRET_KEY=...
export DNSPOD_DOMAIN=example.com
export DNSPOD_SUBDOMAIN=cf
export DRY_RUN=true
npm start
```

确认输出无误后去掉 `DRY_RUN` 再执行一次即可。
