# 供应商日期接入部署验收（2026-09-17）

## 已部署验证

管理接口 `/admin/api/state` 返回 `launchCheckedAt=2026-09-17T09:33:50.779Z`。
最近 168 小时 NEW 合计 21 条：OpenRouter 13、Zenmux 4、Google 2、百炼 1、OrcaRouter 1。页面仍只消费 newModels，保持原紧凑模型标签布局。

本批上线的来源：

| 渠道 | 实际接入范围 | 官方日期 | 部署状态 |
|---|---|---|---|
| NVIDIA | 4 个已确认详情页，见 lib/supplier-release-dates.js | 2026-04-28、2026-06-04、2026-08-10、2026-08-11 | ok，total=4，近7天0 |
| B.AI | kimi-k3 官方详情 Overview 中明确 API ID 与公告日 | 2026-07-16 | ok，近7天0 |
| TokenRouter | z-ai/glm-5.3 的官方 day-0 可用性公告 | 2026-08-28 | ok，近7天0 |
| OrcaRouter | 正文可用性句子中的链接动态提取 stealth/union-alpha-free | 2026-09-17 | ok，近7天1 |

B.AI 和 TokenRouter 已通过生产 createLaunchFeed 真实公开请求，以365天窗口确认模型ID、日期和来源链接；线上管理接口仍使用7天窗口。扩大窗口仅用于验证，没有修改产品展示规则。
NVIDIA 的日期取详情 Release Date 中 Build.NVIDIA.com 日期，表格日期仅作为无平台行时的回退。没有使用配置中历史 releasedAt 覆盖详情证据。

## 回归

运行：
`node --test test-model-launches.js test-launch-coverage.js test-verified-launch-ui.js test-orca-launches.js test-siliconflow-launches.js test-disabled-launch-feed.js test-supplier-release-dates.js test-core.js test-model-sync.js`

结果：58项通过，0失败，0跳过。不是运行所有历史证据脚本的结果。
验证了公共源不带配置凭据、非法日期拒绝、窗口过滤、并发请求合并、失败保留上次成功结果，以及条目级来源链接。

部署前核对 server.js 子进程 PID36764 的父进程 PID45396 为 watchdog.js，仅停止该项目子进程，由 watchdog 重启。随后管理接口验证了上述新来源。

## 尚未完成的覆盖

- NVIDIA 仅4页，不是全模型目录。
- B.AI 仅 kimi-k3；另外两页 Gemini 3.8 Flash / GLM-5.3-Flash 虽有日期，未完成独立的精确API身份映射，未接入。
- TokenRouter、OrcaRouter 都是单公告，不是全站新公告发现器。
- HF Router / ModelScope 的目录可读不等于 created 语义已验证，仍不纳入 NEW。ModelScope 此次接口有3条目录日期候选，但都不是已验收的 NEW。
- Agnes、SenseNova、Dots 仍无本轮可接受日期记录。目录获取成功或日期未知不能解释为没有新模型。
- HF / ModelScope / Agnes 前一轮代理仅整理旧材料、0次网络请求，不算新的联网核查。
- 两个停用订阅渠道保持 disabled，没有启用或更换授权。

**结论：本批日期来源已部署并通过验证；用户要求的所有供应商、所有模型日期覆盖仍未完成。**

## 本批代码与测试文件

- lib/model-launches.js
- lib/supplier-release-dates.js
- test-launch-coverage.js
- test-model-launches.js
- test-supplier-release-dates.js

新增原始页面快照：.tmp-bai-kimi-k3.html、.tmp-bai-gemini-3-8-flash.html、.tmp-bai-glm-5-3-flash.html、.tmp-tr-glm53-blog.html。测试依赖 kimi-k3、TokenRouter 及既有 Orca 原始快照，不应作为普通临时文件删除。
