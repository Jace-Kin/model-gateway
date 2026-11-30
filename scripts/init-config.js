#!/usr/bin/env node
'use strict';

// 从 config.example.json 生成 config.json，并注入随机网关凭据。
// 示例文件本身不含任何密钥；供应商 Key 仍通过 config.json 或环境变量提供。

const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteJson } = require('../lib/atomic-file');
const { generateApiKey, generateAdminToken, inspectConfig, normalizeConfig, CONFIG_SCHEMA_VERSION } = require('../lib/config');

const ROOT = path.resolve(__dirname, '..');
const EXAMPLE_PATH = path.join(ROOT, 'config.example.json');
const TARGET_PATH = process.env.MODEL_GATEWAY_CONFIG_PATH
  ? path.resolve(process.env.MODEL_GATEWAY_CONFIG_PATH)
  : path.join(ROOT, 'config.json');

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

function main() {
  if (fs.existsSync(TARGET_PATH)) {
    fail(`已存在配置，未覆盖: ${TARGET_PATH}`);
    fail('如需重新初始化，请先自行备份并删除该文件。');
    return;
  }

  let example;
  try {
    example = JSON.parse(fs.readFileSync(EXAMPLE_PATH, 'utf8'));
  } catch (error) {
    fail(`读取示例配置失败 ${EXAMPLE_PATH}: ${error.message}`);
    return;
  }

  example.gateway = example.gateway || {};
  example.gateway.apiKey = generateApiKey();
  example.gateway.adminToken = generateAdminToken();
  // 凭据先于归一化写入：归一化会补齐其余网关默认值，但不会覆盖已有的非空凭据。
  const config = normalizeConfig(example);
  config.schemaVersion = CONFIG_SCHEMA_VERSION;

  const inspection = inspectConfig(config);
  if (!inspection.valid) {
    fail(`示例配置未通过校验:\n- ${inspection.errors.join('\n- ')}`);
    return;
  }

  atomicWriteJson(TARGET_PATH, example, { windowsAcl: true });

  process.stdout.write(`已生成配置: ${TARGET_PATH}\n`);
  process.stdout.write('网关主 Key 与管理 Token 已随机生成，保存在该文件的 gateway.apiKey / gateway.adminToken。\n');
  process.stdout.write('下一步：\n');
  process.stdout.write('  1. 在 config.json 填供应商 apiKey（或设置环境变量 MODEL_GATEWAY_KEY_<PROVIDER_NAME>）并启用该渠道\n');
  process.stdout.write('  2. npm start，然后访问 http://127.0.0.1:8787/admin 用 adminToken 登录\n');
}

if (require.main === module) main();

module.exports = { TARGET_PATH, EXAMPLE_PATH, main };
