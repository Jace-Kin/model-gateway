# 贡献指南

## 环境

- Node.js ≥ 18（开发验证使用 24/25），Windows 优先
- 零第三方运行时依赖：只用 Node 内置模块，不要新增 `dependencies`
- CommonJS（`require` / `module.exports`），不要引入 ESM 或打包器

## 本地校验

改动后必须全绿：

```
npm run check
```

它依次执行 lint、配置只读校验、离线测试、secret scan、发布清单校验。单类快速校验：

```
npm run lint            # 语法 + 危险模式扫描
npm run validate:config # 只读校验 config.json，不写盘
npm test                # 全部离线测试（禁网、禁写生产数据）
npm run secret:scan     # 明文凭据扫描
npm run release:check   # 发布白名单校验
npm run test:coverage   # 覆盖率概览
```

## 硬性约束

这些是项目不可破坏的不变量，改动前请确认不违反：

- **价格只由渠道自己的官方源写入。** 禁止跨渠道借价（包括标注为“估算”）。无公开价就保持 `null`，不得填 0 或其他渠道的价。
- **ModelScope 是魔粒计费**（`billingMode: modelscope-magicube`），不是通用免费；不得标 `free: true` 或 `auto` 借价。
- **凭据不入日志、不入报告、不进测试。** 网关主 Key 与管理 Token 只存在于 `config.json`；供应商 Key 不自动修改，只生成轮换清单。
- **敏感文件 ACL 受限。** `config.json` 与受限临时目录 `.secure-tmp/` 只允许当前用户、SYSTEM、Administrators。新增敏感文件写入时使用 `atomicWriteJson(..., { windowsAcl: true })`。
- **默认不联网。** 离线测试禁止真实外部请求和写生产数据；live 验证是独立命令。
- **改 `lib/` 后必须重启 watchdog 子进程**，配置热重载只对 config 生效，不会重载代码。
- **模型同步默认只增不删。** 删除必须显式 prune 且满足连续缺失阈值；pinned/manual/非对话/embedding 模型永久保护。

## 测试约定

- 每个根目录 `test-*.js` 必须在 `tests/test-groups.json` 中恰好归入一个分组，否则门禁失败。
- 测试不得调用 `child_process`，唯一例外是 `test-windows-acl.js`（Windows ACL 验证需要系统命令），由 `test-engineering-gates.js` 白名单精确放行。
- 测试不得写 `config.json` / `state.json` 等生产数据，一律用临时目录。

## 提交前自查

- [ ] `npm run check` 全绿
- [ ] 新增/修改的敏感写入带受限 ACL
- [ ] 新增运行时文件已加入 `release-files.json`（打包）与 `scripts/secret-scan.js` 排除（不扫）
- [ ] 行为变更补了对应测试
