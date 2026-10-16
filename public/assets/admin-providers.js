'use strict';

// ---- 渠道操作 ----
let PROVIDER_EDITING = null;
let PROVIDER_KEYS_TOUCHED = false;

// 各供应商 API Key 获取/管理页（编辑渠道时按 name 匹配；未匹配时隐藏入口）
const API_KEY_MANAGEMENT_URLS = {
  deepseek: 'https://platform.deepseek.com/api_keys',
  moonshot: 'https://platform.kimi.com/console/api-keys',
  stepfun: 'https://platform.stepfun.com/interface-key',
  minimax: 'https://platform.minimax.cn/console',
  together: 'https://api.together.ai/settings/projects/~current/api-keys',
  novita: 'https://novita.ai/console',
  groq: 'https://console.groq.com/keys',
  fireworks: 'https://app.fireworks.ai/settings/users/api-keys',
  deepinfra: 'https://deepinfra.com/dash/api_keys',
  agnes: 'https://platform.agnes-ai.com/login',
  openrouter: 'https://openrouter.ai/settings/keys',
  zenmux: 'https://zenmux.ai/platform/management',
  aihubmix: 'https://console.aihubmix.com/',
  orcarouter: 'https://www.orcarouter.ai/console',
  tokenrouter: 'https://tokenrouter.com/console/api-keys',
  bai: 'https://b.ai/',
  google: 'https://aistudio.google.com/app/apikey',
  nvidia: 'https://org.ngc.nvidia.com/setup/api-key',
  huggingface: 'https://huggingface.co/settings/tokens',
  unisound: 'https://maas.unisound.com/docs/api/text/openai-compatible',
  cavoti: 'https://cavoti.com/zh-cn/',
  atria: 'https://atria-asi.ai/',
  dots: 'https://www.askdiandian.com/',
  sensenova: 'https://platform.sensenova.cn/',
  zai: 'https://open.bigmodel.cn/usercenter/apikeys',
  bigmodel: 'https://open.bigmodel.cn/usercenter/apikeys',
  siliconflow: 'https://cloud.siliconflow.cn/account/ak',
  modelscope: 'https://modelscope.cn/',
  bailian: 'https://bailian.console.aliyun.com/?apiKey=1',
};

function updateKeyLink(name) {
  const link = document.getElementById('f_key_link');
  if (!link) return;
  const url = API_KEY_MANAGEMENT_URLS[name];
  if (url) {
    link.href = url;
    link.style.display = 'inline';
    link.textContent = '获取 API Key ↗';
    link.title = '前往 ' + (name || '该供应商') + ' 官网获取/管理 API Key';
  } else {
    link.href = '#';
    link.style.display = 'none';
  }
}

function openAdd() {
  PROVIDER_EDITING = null;
  PROVIDER_KEYS_TOUCHED = false;
  $('#provider_dialog_title').textContent = '新增渠道';
  $('#f_name').disabled = false;
  $('#f_name').value = ''; $('#f_display').value = ''; $('#f_base').value = ''; $('#f_key').value = '';
  $('#f_keys').value = ''; $('#f_weight').value = 1; $('#f_limit').value = ''; $('#f_interval').value = 300;
  $('#f_tpm').value = ''; $('#f_tpd').value = '';
  $('#f_models').value = '[{"id":"model-id","free":true,"context":128000,"output":8192,"vision":false,"tags":["general"]}]';
  updateKeyLink(null);
  $('#dlgAdd').showModal();
}
function editProvider(name) {
  const p = LAST.providers.find((item) => item.name === name);
  if (!p) return;
  PROVIDER_EDITING = p.name;
  PROVIDER_KEYS_TOUCHED = false;
  $('#provider_dialog_title').textContent = '更新渠道：' + p.displayName;
  $('#f_name').disabled = true;
  $('#f_name').value = p.name;
  $('#f_display').value = p.displayName;
  $('#f_base').value = p.baseURL;
  $('#f_key').value = '';
  // 管理 API 仅返回主 Key 脱敏值和 Key 数量；不伪造脱敏池内容，未触碰时保存会省略 keys。
  $('#f_keys').value = '';
  $('#f_keys').placeholder = `未触碰将保留现有 ${Math.max(0, (p.keyCount || 1) - 1)} 把附加 Key；清空后保存才会清空`;
  $('#f_weight').value = p.weight || 1;
  $('#f_limit').value = p.dailyLimit || '';
  $('#f_interval').value = p.minIntervalMs || 300;
  $('#f_tpm').value = p.tpmLimit || '';
  $('#f_tpd').value = p.tpdLimit || '';
  $('#f_models').value = JSON.stringify(p.models.map((model) => ({ id: model.id, free: model.free, context: model.context, output: model.output, vision: model.vision, type: model.type, tags: model.tags,
    ...(model.priceIn != null || model.priceOut != null ? { priceIn: model.priceIn ?? null, priceOut: model.priceOut ?? null } : {}),
    ...(model.priceSource ? { priceSource: model.priceSource } : {}),
    ...(model.releasedAt ? { releasedAt: model.releasedAt } : {}),
    ...(model.releasedAtStatus ? { releasedAtStatus: model.releasedAtStatus } : {}),
    ...(model.releasedAtSource ? { releasedAtSource: model.releasedAtSource } : {}),
    ...(model.releasedAtURL ? { releasedAtURL: model.releasedAtURL } : {}),
    ...(model.datePrecision ? { datePrecision: model.datePrecision } : {}),
    ...(model.dateNote ? { dateNote: model.dateNote } : {}),
    ...(model.unverifiedReleasedAt ? { unverifiedReleasedAt: model.unverifiedReleasedAt } : {}),
    ...(model.promoFree ? { promoFree: true } : {}), ...(model.promoDiscount ? { promoDiscount: model.promoDiscount } : {}), ...(model.promoText ? { promoText: model.promoText } : {}),
  })), null, 2);
  updateKeyLink(p.name);
  $('#dlgAdd').showModal();
}
async function saveProvider() {
  let models;
  try { models = JSON.parse($('#f_models').value); }
  catch (error) { return toast('模型列表 JSON 错误: ' + error.message, false); }
  if (!Array.isArray(models)) return toast('模型列表必须是 JSON 数组', false);
  const rawBaseURL = $('#f_base').value.trim();
  const baseURL = safeHttpUrl(rawBaseURL);
  if (rawBaseURL && !baseURL) return toast('Base URL 仅允许 http/https', false);
  const body = {
    name: $('#f_name').value.trim(),
    displayName: $('#f_display').value.trim(),
    baseURL,
    weight: Number($('#f_weight').value) || 1,
    dailyLimit: $('#f_limit').value ? Number($('#f_limit').value) : null,
    minIntervalMs: Number($('#f_interval').value) || 300,
    tpmLimit: $('#f_tpm').value ? Number($('#f_tpm').value) : null,
    tpdLimit: $('#f_tpd').value ? Number($('#f_tpd').value) : null,
    models,
    enabled: PROVIDER_EDITING ? !!LAST.providers.find((provider) => provider.name === PROVIDER_EDITING)?.enabled : true,
  };
  const apiKey = $('#f_key').value.trim();
  if (apiKey) body.apiKey = apiKey;
  applyProviderKeys(body, PROVIDER_KEYS_TOUCHED, $('#f_keys').value);
  if (!body.name || !body.baseURL) return toast('name 与 baseURL 必填', false);
  const result = await api('/admin/api/providers', { method: 'POST', body: JSON.stringify(body) });
  assertMutationOk(result, '保存渠道');
  $('#dlgAdd').close();
  toast('渠道已保存');
  await loadState();
}
async function delProvider(name) {
  if (!confirm(`确定删除渠道 ${name}？`)) return;
  const result = await api('/admin/api/providers/delete/' + encodeURIComponent(name), { method: 'POST' });
  assertMutationOk(result, '删除渠道');
  toast('已删除');
  await loadState();
}
async function toggleProvider(name) {
  const result = await api('/admin/api/providers/toggle/' + encodeURIComponent(name), { method: 'POST' });
  assertMutationOk(result, '切换渠道');
  await loadState();
}
async function testProvider(name, btn) {
  if (btn) { btn.disabled = true; btn.textContent = '测试中…'; }
  const card = btn ? btn.closest('.prov-card')?.querySelector('.test-result') : null;
  try {
    const result = await api('/admin/api/test/' + encodeURIComponent(name), { method: 'POST', timeoutMs: 35000 });
    const message = result.ok
      ? `<span class="ok">✓ 连通（${esc(result.latencyMs)}ms，模型 ${esc(result.model)}）</span>`
      : `<span class="bad">✗ 失败</span> <span class="muted">${esc(result.status || '')} ${esc(result.detail || result.error || '')}</span>`;
    if (card) card.innerHTML = message;
    toast(result.ok ? `${name} 连通正常` : `${name} 测试失败`, result.ok);
  } catch (error) {
    if (card) card.innerHTML = `<span class="bad">✗ 请求失败</span> <span class="muted">${esc(error.message)}</span>`;
    throw error;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '测试'; }
  }
}
async function testAll() {
  for (const provider of LAST.providers) {
    const button = document.querySelector(`[data-action="test-provider"][data-provider="${CSS.escape(provider.name)}"]`);
    await testProvider(provider.name, button);
  }
}

async function syncModels(btn) {
  if (btn) { btn.disabled = true; btn.textContent = '⟳ 同步中…'; }
  try {
    const result = await api('/admin/api/sync-models', { method: 'POST', body: '{}' });
    assertMutationOk(result, '同步上游模型');
    const lines = (result.results || []).map((item) => item.ok ? `${item.provider} +${item.added?.length || 0}/-${item.removed || 0}` : `${item.provider} ✗ ${item.error || '失败'}`).join('，');
    toast(`同步完成：共新增 ${result.totalAdded || 0}、移除 ${result.totalRemoved || 0}（${lines}）`);
    await loadState();
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '⟳ 同步上游模型'; }
  }
}

async function refreshQuota(name, btn) {
  if (btn) { btn.disabled = true; btn.textContent = '查询中…'; }
  try {
    const result = await api('/admin/api/quota/refresh/' + encodeURIComponent(name), { method: 'POST' });
    assertMutationOk(result, '刷新额度');
    if (!result.result) throw new AdminApiError('额度响应缺少 result');
    const quota = result.result;
    toast(quota.ok ? `${name}：${quota.note || '查询完成'}` : `${name}：${quota.note || '无官方接口'}`, quota.ok);
    await loadState();
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '额度'; }
  }
}
