// 订阅账号导入：把订阅套餐凭据接入 model-gateway
// 支持：
//   claude    —— Claude 订阅（OAuth 凭据，Claude Code 的 .credentials.json）
//   bigmodel  —— GLM Coding Plan 订阅（普通 API Key + 专用端点 /api/coding/paas/v4，无 OAuth 刷新）
// 用法：
//   node import-claude-oauth.cjs                                    # Claude：读本机 ~/.claude/.credentials.json
//   node import-claude-oauth.cjs --file <凭据文件>
//   node import-claude-oauth.cjs --json '{"accessToken":"...","refreshToken":"...","expiresAt":...}'
//   node import-claude-oauth.cjs --kind bigmodel --key <APIKey>     # GLM Coding Plan 订阅 Key
// 导入后对应订阅渠道自动启用（tier=subscription，路由优先级最高）。
'use strict';
const fs = require('fs');
const path = require('path');

const CONFIG = path.join(__dirname, 'config.json');

// GLM Coding Plan 订阅模型（官方：套餐覆盖 GLM-5.3 系；旧名自动切换至 5.3）
const BIGMODEL_SUB_MODELS = [
  { id: 'glm-5.3', displayName: 'GLM-5.3', context: 200000, output: 128000, vision: true, tags: [], type: 'chat', priceIn: 0, priceOut: 0, priceSource: 'doc', free: false, promoFree: false },
  { id: 'glm-5.3-flash', displayName: 'GLM-5.3-Flash', context: 200000, output: 128000, vision: true, tags: [], type: 'chat', priceIn: 0, priceOut: 0, priceSource: 'doc', free: false, promoFree: false },
];

function parseArgs() {
  const args = process.argv.slice(2);
  const out = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--file') out.file = args[++i];
    if (args[i] === '--json') out.json = args[++i];
    if (args[i] === '--kind') out.kind = args[++i];
    if (args[i] === '--key') out.key = args[++i];
  }
  return out;
}

function extractCred(obj) {
  // 兼容 Claude Code 凭据文件的两种形态：{ claudeAiOauth: {...} } 或平铺 {...}
  const c = obj.claudeAiOauth || obj;
  if (!c.accessToken && !c.refreshToken) throw new Error('凭据缺少 accessToken/refreshToken 字段');
  return {
    accessToken: c.accessToken || '',
    refreshToken: c.refreshToken || '',
    expiresAt: c.expiresAt || (c.expires_in ? Date.now() + c.expires_in * 1000 : Date.now() + 3600 * 1000),
  };
}

function upsertChainHeads(cfg, provider, models) {
  // 订阅模型插入各任务链头部：auto 路由也订阅优先（tier 排序保证层级内健康分次序）
  const qual = models.map((m) => `${provider.name}/${m.id}`);
  for (const [task, chain] of Object.entries(cfg.chains || {})) {
    if (!Array.isArray(chain)) continue;
    cfg.chains[task] = [...qual, ...chain.filter((q) => !qual.includes(q))];
  }
  return Object.keys(cfg.chains || {}).filter((k) => Array.isArray(cfg.chains[k]));
}

(async () => {
  const args = parseArgs();
  const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));

  // ---- GLM Coding Plan 订阅（Key 制订阅：普通 Key + 专用端点，无 OAuth 刷新）----
  if (args.kind === 'bigmodel') {
    if (!args.key) { console.error('缺少 --key <GLM Coding Plan 订阅 API Key>'); process.exit(1); }
    let p = cfg.providers.find((x) => x.name === 'bigmodel-sub');
    if (!p) {
      p = {
        name: 'bigmodel-sub', displayName: 'GLM 订阅 (Coding Plan)', type: 'oauth', subKind: 'bigmodel', tier: 'subscription',
        baseURL: 'https://open.bigmodel.cn/api/coding/paas/v4', apiKey: '', keys: [], enabled: true,
        weight: 1, minIntervalMs: 1000, autoBan: true,
        models: JSON.parse(JSON.stringify(BIGMODEL_SUB_MODELS)),
        oauth: { kind: 'bigmodel' },
      };
      cfg.providers.unshift(p);
    }
    p.apiKey = args.key;
    p.enabled = true;
    const tasks = upsertChainHeads(cfg, p, p.models);
    fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 2));
    console.log('✓ bigmodel-sub 渠道已导入订阅 Key 并启用（tier=subscription，专用端点 /api/coding/paas/v4）');
    console.log('  已插入任务链头部：' + tasks.join(', '));
    console.log('  注意：GLM Coding Plan 到期时上游返回 429 code=1309，工作台渠道会显示套餐到期提示；续订后自动恢复。');
    return;
  }

  // ---- Claude 订阅（OAuth）----
  let cred = null;
  if (args.json) {
    cred = extractCred(JSON.parse(args.json));
  } else {
    const file = args.file || path.join(process.env.USERPROFILE || process.env.HOME || '', '.claude', '.credentials.json');
    if (!fs.existsSync(file)) {
      console.error('未找到 Claude Code 凭据文件：' + file);
      console.error('请用 --file 指定凭据文件路径，--json 直接粘贴，或 --kind bigmodel 导入 GLM 订阅');
      process.exit(1);
    }
    cred = extractCred(JSON.parse(fs.readFileSync(file, 'utf8')));
  }

  let p = cfg.providers.find((x) => x.name === 'claude-sub');
  if (!p) {
    p = {
      name: 'claude-sub', displayName: 'Claude 订阅', type: 'oauth', tier: 'subscription',
      baseURL: 'https://api.anthropic.com', apiKey: '', keys: [], enabled: true,
      weight: 1, minIntervalMs: 1000, autoBan: true,
      models: [
        { id: 'claude-fable-5.1', displayName: 'Claude Fable 5.1', context: 1000000, output: 64000, vision: true, tags: [], type: 'chat', priceIn: 0, priceOut: 0, priceSource: 'doc', free: false, promoFree: false },
        { id: 'claude-opus-5', displayName: 'Claude Opus 5', context: 1000000, output: 64000, vision: true, tags: [], type: 'chat', priceIn: 0, priceOut: 0, priceSource: 'doc', free: false, promoFree: false },
        { id: 'claude-sonnet-5', displayName: 'Claude Sonnet 5', context: 1000000, output: 64000, vision: true, tags: [], type: 'chat', priceIn: 0, priceOut: 0, priceSource: 'doc', free: false, promoFree: false },
        { id: 'claude-haiku-4.5', displayName: 'Claude Haiku 4.5', context: 200000, output: 64000, vision: true, tags: [], type: 'chat', priceIn: 0, priceOut: 0, priceSource: 'doc', free: false, promoFree: false },
      ],
      oauth: {},
    };
    cfg.providers.unshift(p); // 放最前：同名模型裸 ID 归属订阅渠道
  }
  p.oauth = { kind: 'claude', ...cred };
  p.enabled = true;
  const tasks = upsertChainHeads(cfg, p, p.models);
  fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 2));
  console.log('✓ claude-sub 渠道已导入凭据并启用（tier=subscription，路由最优先）');
  console.log('  已插入任务链头部：' + tasks.join(', '));
  console.log('  token 过期时间：' + new Date(cred.expiresAt).toISOString());
  console.log('  网关会自动续期；401 时自动强制刷新重试。工作台渠道页可看 token 倒计时。');
})();
