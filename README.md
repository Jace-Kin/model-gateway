# model-gateway — 多供应商大模型统一网关

> 一个地址调用全部供应商 · 智能路由 · 动态降级 · 令牌管理 · 用量看板 · 渠道自愈 · 配置热重载
>
> **零第三方依赖**（仅需 Node.js ≥ 18），CommonJS，无需 `npm install`。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

## 快速开始

```bat
npm run setup        用 config.example.json 生成 config.json，并注入随机网关凭据
start.bat            启动 watchdog 守护并打开工作台 http://127.0.0.1:8787/admin
npm run check        完整门禁：lint + 配置只读校验 + 离线测试 + secret scan + 发布清单
npm run test:coverage  离线测试 + 覆盖率概览
```

仓库不含任何凭据。首次运行先执行 `npm run setup`（已存在 `config.json` 时不会覆盖），再在
`config.json` 填写供应商 `apiKey` 或改用环境变量注入，最后启动网关。

工作台需先在 `/admin/login` 用管理 Token 登录（Token 只在 `config.json` 的 `gateway.adminToken`，不进入 URL 或浏览器存储）。

### 凭据注入方式

| 环境变量 | 作用 |
|---|---|
| `MODEL_GATEWAY_CONFIG_PATH` | 配置文件路径（默认 `./config.json`） |
| `MODEL_GATEWAY_API_KEY` | 网关主 Key（覆盖 `gateway.apiKey`） |
| `MODEL_GATEWAY_ADMIN_TOKEN` | 工作台管理 Token（覆盖 `gateway.adminToken`） |
| `MODEL_GATEWAY_KEY_<PROVIDER>` | 供应商 Key；`<PROVIDER>` 为渠道 `name` 转大写、非字母数字转 `_` |

环境变量优先级高于 `config.json`，适合容器或 CI 中不落盘存放凭据。

## 功能总览

### 网关核心

- OpenAI 兼容端点 `/v1/chat/completions`、`/v1/models`、`/v1/embeddings`，另支持 Anthropic 原生 `/v1/messages`（Claude Code 等工具直连）
- 智能路由：`model:"auto"` 按任务类型识别走对应链路；变体 `auto:fast`（p50 最快）/ `auto:cheap`（免费优先）/ `auto:offline`（无日限渠道）
- 稳定性：熔断器（指数退避 + 半开探测）、429/403 冷却、多 Key 池轮换重试、精确响应缓存（SHA-256 键，TTL 24h）
- 可观测：健康分滑动窗口（30min，p50/p95 驱动链路调序）、小时趋势、请求回放、Webhook 通知、运行状态页与告警
- 令牌体系：子密钥发放、模型范围、过期、配额、RPM 限流
- 协议互译：OpenAI ↔ Anthropic 请求/响应/SSE 完整转换，含 tool_use、thinking、图片与流式

### 安全

- 正式管理台登录 + HttpOnly 会话 Cookie（`SameSite=Strict`、Path 限定 `/admin`）、CSRF 校验、登录限速
- `X-Admin-Token` 头保留兼容（CLI/旧脚本），新前端不再使用
- 管理配置导出、state/token API、自动备份默认脱敏
- 敏感文件（`config.json`）与受限临时目录 `.secure-tmp/` 只允许当前用户、SYSTEM、Administrators
- 供应商凭据只生成轮换清单，不自动修改；网关主 Key 与管理 Token 可一键轮换

### 价格治理（核心特色）

- 每个渠道的价格与发布日期**只由该渠道自己的官方源**写入；无公开价如实标注，不跨渠道借价
- 限免/折扣自动追踪与还原；阶梯、忙闲、按次/按图/按秒计费口径标注
- 模型与价格按 `gateway.modelSyncHours` / `priceSyncHours` 周期自动同步，新模型 → 首页横幅 + 模型库 NEW 徽标 + Webhook
- ModelScope 按官方魔粒体系计费，不标通用免费
- 派生记账（价格/元数据证据、新鲜度）拆分到 `config.derived.json`，核心 `config.json` 保持精简

### 订阅账号渠道

- claude-sub：Claude 订阅 OAuth，token 自动续期 + 401 自愈
- bigmodel-sub：GLM Coding Plan 订阅（普通 Key + 专用端点），套餐到期 429 code=1309 特判冷却
- 路由层级：subscription → free → paid

### 计量保真（v2.1）

token 与成本不再靠"看起来差不多"，而是可对账：

- **usage 完整解构**：按 OpenAI / Anthropic / Gemini 三家不同语义归一到统一口径——OpenAI 的 `prompt_tokens` 已含缓存、`completion_tokens` 已含思维链；Anthropic 的 `input_tokens` 不含缓存；Gemini 的 `candidatesTokenCount` 不含 `thoughtsTokenCount`。归一后区分未缓存输入 / 缓存读 / 缓存写(5m·1h) / 推理 / 普通输出，并断言「缓存读 ≤ 总输入」防符号错误
- **7 维成本引擎**（`lib/server/cost.js`）：缓存读按输入 0.1×、缓存写 5m 1.25×、1h 2×（可用 `model.cacheRates` 覆盖），推理 token 走输出费率
- **强制 `stream_options.include_usage`**：OpenAI 流式默认不返回 usage，不注入就只能估算；客户端显式设置的 `include_usage` 不被覆盖
- **估算与真实分账**：每条记录带 `usageSource`（provider / estimated），管理台「运行状态 → 09 计量保真」直接显示估算占比
- **缓存盈亏提示**：命中率低于 21.7%（5 分钟缓存）/ 52.6%（1 小时）时开缓存反而更贵，面板常驻提示

### 流式可靠性

- **四项保真指标**：首字节延迟（TTFB）P50/P95、分片数、是否收到 `[DONE]`、截断原因（上游提前结束 / 空闲超时 / 客户端断开 / 连接重置 / 超限）——截断的流在协议上与正常流无法区分，而上游照样计费，故单独告警
- **客户端断开处理**：`AbortController` 贯穿到上游请求
- **同链路重试**：仅对瞬时错误（408/429/5xx/网络错/空响应）重试，遵守 `Retry-After`（支持秒数/HTTP-date/`retry-after-ms`），无该头时用 full jitter 退避（base 200ms / cap 2s）；400/401/403/404 属确定性错误直接降级——**重试即花费乘数，协议层没有幂等键**

### 连接与性能

- **HTTP keep-alive 连接池**（`lib/upstream.js`）：按 origin 缓存 `https.Agent`，复用 TCP+TLS 连接，省掉每次请求的握手（30~80ms 量级）；并发上限随渠道 `maxConcurrent` 自适应
- 渠道级并发许可 + 全局信号量 + 最小请求间隔

### 可观测性

- **模型漂移检测**：记录上游实际返回的 `response.model`，与请求模型不符时告警（价格治理的前提是"价格绑定模型"，供应商把模型换成便宜变体会让计费立刻失真）
- **OpenTelemetry GenAI 导出**（`lib/telemetry.js`）：OTLP/HTTP + JSON，零依赖手写编码，默认关闭；启用后按 `gen_ai.*` 语义约定上报 span 与 `gen_ai.client.operation.duration`（唯一 Required 信号），默认不采集提示词/响应内容
- **管理台「运行状态」页新增 09 计量保真面板**：估算占比、缓存命中率、首字节 P50/P95、流式截断、重试与 Retry-After 遵守情况、模型漂移，每项带悬停说明

### 熔断判据

双通道并联：连续失败 streak（快路径，对突发硬故障响应快）+ 滑动窗口错误率 ≥ 阈值且样本数 ≥ 最小样本量（稳路径——streak 会被任意一次成功清零，半数报错的渠道因此永不熔断；最小样本量则避免低流量渠道因个别失败被误判）。命中后走半开探测与 6 级指数退避。

```jsonc
"autoBanMinSamples": 10,     // 窗口判据最小样本量
"autoBanErrorRate": 0.5,     // 窗口错误率阈值
"maxSameChainRetries": 2,    // 同模型内重试上限
"otel": { "enabled": false, "endpoint": "" }  // OTLP/HTTP+JSON 端点
```

### 工程质量

- 零第三方依赖；`npm run check` 为唯一门禁（lint / 只读配置校验 / 离线测试 / secret scan / 发布白名单）
- 离线测试默认禁网、禁写生产数据；live 验证为独立命令
- 日志 UTF-8 独立轮转（5 MiB × 3）、启动自动脱敏备份（保留 10 份）、config 热重载（改配置免重启）
- 模型同步默认只增不删；删除需显式 prune + 连续缺失阈值；pinned/manual/非对话/embedding 永久保护
- 覆盖率可用 `npm run test:coverage` 查看

## 运维端点

| 端点 | 用途 |
|---|---|
| `GET /health` | 存活（`{ok}`） |
| `GET /health/live` | 存活 + uptime |
| `GET /health/ready` | 就绪（draining、配置持久化、是否有可用凭据渠道、模型目录非空） |
| `GET /admin/api/runtime` | 完整运行快照（请求/缓存/回放/容量/同步/OAuth/持久化/供应商） |
| `GET /admin/api/alerts` | 当前告警（同步降级、渠道无凭据、持久化异常等） |

## 目录结构

```
server.js            网关主程序（HTTP / 路由 / 熔断 / 缓存 / 管理台 API）
watchdog.js          进程守护（崩溃指数退避拉起）
lib/router.js        链路构建 + auto 变体 + 权重洗牌
lib/upstream.js      上游调用（OpenAI 转发 + Anthropic OAuth 分支）
lib/anthropic.js     OpenAI ↔ Anthropic 协议互译（请求/响应/SSE）
lib/oauth.js         订阅凭据管理（Claude token 刷新）
lib/pricesync.js     价格同步调度（官方源 gate + 通用跨源兜底）
lib/docsprice.js     各渠道官方价适配器（API/官网/快照/HTML/ratio 计费）
lib/config.js        配置加载 / sidecar 拆分 / 模型索引 / 免费识别
lib/atomic-file.js   原子写 + Windows 受限 ACL + 安全临时目录
lib/quota.js         配额计数 / 熔断 / 官方额度探测 / 新模型事件
lib/metrics.js       健康分滑动窗口 + 趋势
lib/server/          运行快照、持久化健康、同步健康、缓存/回放等模块
public/admin.html    工作台外壳；业务脚本在 public/assets/
research/legacy/     已归档的历史研究残留（不在发布包内）
```

## 凭据与安全说明

- `config.json` 含明文凭据，仅限本机使用，且已被收紧为受限 ACL；不要提交到版本库或分享
- 派生记账在 `config.derived.json`，只含来源/时间，不含任何凭据
- 启动时自动生成脱敏备份到 `backups/`（保留 10 份）
- 改 `lib/` 后必须重启 watchdog 子进程（配置热重载只对 config 生效，不重载代码）

## 贡献

见 [CONTRIBUTING.md](CONTRIBUTING.md)。核心不变量（价格只由渠道自有源治理、ModelScope 魔粒计费、凭据不入日志、模型同步默认不删）改动前请务必确认不违反。

## 开源协议

[MIT](LICENSE) © 2026 archjasonchenz-design

可自由使用、修改、分发与商用，保留版权声明即可。仓库内不含任何真实 API Key、管理 Token 或订阅凭据；`config.json`、`state.json`、日志与备份均被 `.gitignore` 排除。

