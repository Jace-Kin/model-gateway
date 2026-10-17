'use strict';

const ACTION_HANDLERS = {
  'switch-page': (element) => activatePage(element.dataset.page),
  'refresh-runtime': (element) => refreshRuntimeStatus(element),
  'open-recent-models': () => openRecentModels(),
  'copy-key-help': () => copyKey(),
  'clear-stats': (element) => clearStats(element),
  'open-provider': () => openAdd(),
  'sync-models': (element) => syncModels(element),
  'test-all': () => testAll(),
  'refresh-state': () => loadState(),
  'sync-all-models': (element) => syncAllModels(element),
  'open-token': () => openTokenDlg(),
  'load-logs': () => loadLogs(),
  'run-playground': (element) => runPlayground(element),
  'open-route-group': (element) => openRouteGroupDlg(element.dataset.groupId || null),
  'open-defaults': () => openDefaultsDlg(),
  'defaults-tab': (element) => switchDefaultsTab(element.dataset.tab),
  'save-chains': () => saveVisualChains(),
  'reload-state': async () => {
    DEFAULTS_CHAINS_DIRTY = false;
    DEFAULTS_ALIASES_DIRTY = false;
    $('#dlgDefaults').close();
    await loadState();
  },
  'add-alias': () => addAliasRow(),
  'save-aliases': () => saveVisualAliases(),
  'vc-move': (element) => vcMove(element.dataset.task, Number(element.dataset.index), Number(element.dataset.delta)),
  'vc-remove': (element) => vcRemove(element.dataset.task, Number(element.dataset.index)),
  'vc-add': (element) => vcAdd(element.dataset.task),
  'vc-delete-alias': (element) => vcDelAlias(Number(element.dataset.index)),
  'activate-route-group': (element) => activateRouteGroup(element.dataset.groupId || null),
  'delete-route-group': (element) => delRouteGroup(element.dataset.groupId),
  'rg-move': (element) => rgMove(Number(element.dataset.index), Number(element.dataset.delta)),
  'rg-remove-model': (element) => rgToggle(element.dataset.model, false),
  'rg-add-key': (element) => rgAddKey(element.dataset.provider),
  'rg-clear-keys': (element) => rgClearKeys(element.dataset.provider),
  'save-route-group': () => saveRouteGroup(),
  'save-settings': () => saveSettings(),
  'regenerate-key': () => regenKey(),
  'export-config': () => exportCfg(),
  'save-admin-token': () => saveAdminToken(),
  'load-admin-token-status': () => loadAdminTokenStatus(),
  // 用户账户池
  'load-users': (element) => loadUsers(element),
  'open-user-dialog': () => openUserDialog(),
  'create-user': () => createUser(),
  'toggle-user': (element) => toggleUser(element.dataset.userId, element.dataset.userEnabled === 'true'),
  'promote-user': (element) => promoteUser(element.dataset.userId, element.dataset.userRole),
  'reset-user-password': (element) => resetUserPassword(element.dataset.userId, element.dataset.userName),
  'delete-user': (element) => deleteUser(element.dataset.userId, element.dataset.userName),
  'logout': () => logoutAdmin(),
  'close-dialog': (element) => $('#' + element.dataset.dialog)?.close(),
  'save-provider': () => saveProvider(),
  'save-token': () => saveToken(),
  'test-provider': (element) => testProvider(element.dataset.provider, element),
  'refresh-quota': (element) => refreshQuota(element.dataset.provider, element),
  'edit-provider': (element) => editProvider(element.dataset.provider),
  'toggle-provider': (element) => toggleProvider(element.dataset.provider),
  'delete-provider': (element) => delProvider(element.dataset.provider),
  'edit-token': (element) => editToken(element.dataset.tokenId),
  'toggle-token': (element) => toggleToken(element.dataset.tokenId, element.dataset.enable === 'true'),
  'delete-token': (element) => delToken(element.dataset.tokenId),
  'open-replay': (element) => openReplay(Number(element.dataset.timestamp)),
  'copy-text': (element) => copyText(element.dataset.value),
  'token-copy-help': () => toast('现有令牌仅显示脱敏值；复制完整 Key 需重新认证或后端一次性接口', false),
  'catalog-page': (element) => {
    const totalPages = Math.max(1, Number(element.dataset.lastPage) || 1);
    if (element.dataset.page === 'first') CATALOG_PAGE = 1;
    else if (element.dataset.page === 'prev') CATALOG_PAGE = Math.max(1, CATALOG_PAGE - 1);
    else if (element.dataset.page === 'next') CATALOG_PAGE = Math.min(totalPages, CATALOG_PAGE + 1);
    else CATALOG_PAGE = totalPages;
    renderCatalog();
  },
  // 活动中心
  'promo-filter': () => renderPromotions(),
  'promo-refresh': () => loadPromotions(),
  'promo-open-add': () => openPromoAdd(),
  'promo-save': () => savePromo(),
  'promo-delete': (element) => deletePromo(element.dataset.promoId, element.dataset.promoTitle),
  'promo-toggle': (element) => togglePromo(element.dataset.promoId, element.dataset.promoEnabled !== 'true'),
  'promo-goto-model': (element) => gotoPromoModel(element.dataset.provider, element.dataset.model),
};

document.addEventListener('click', (event) => {
  const element = event.target instanceof Element ? event.target.closest('[data-action]') : null;
  if (!element || element.disabled) return;
  const action = element.dataset.action;
  if (!ACTION_HANDLERS[action] || ['filter-logs', 'filter-rg-picker', 'import-config'].includes(action)) return;
  event.preventDefault();
  Promise.resolve(ACTION_HANDLERS[action](element)).catch(handleUiError);
});

document.addEventListener('input', (event) => {
  const element = event.target instanceof Element ? event.target : null;
  if (!element) return;
  if (element.id === 'cat_q') return applyCatalogFilterChange();
  if (element.id === 'promo_q') return renderPromotions();
  if (element.id === 'rg_search') return renderRgPicker();
  if (element.matches('[data-action="preview-admin-token"]')) return previewTokenStrength();
  if (element.id === 'f_keys') PROVIDER_KEYS_TOUCHED = true;
  if (element.matches('[data-action="defaults-alias-input"]')) DEFAULTS_ALIASES_DIRTY = true;
  if (element.matches('[data-setting-field]')) {
    markSettingsDirty();
    // 网络防护字段变化时即时刷新风险提示（远程开放但无 TLS/白名单要立刻可见）
    if (typeof renderNetGuardHint === 'function'
      && ['s_remote', 's_ipallow', 's_tls_cert', 's_tls_key'].includes(element.id)) {
      renderNetGuardHint();
    }
  }
});

document.addEventListener('change', (event) => {
  const element = event.target instanceof Element ? event.target : null;
  if (!element) return;
  if (element.matches('[data-catalog-filter]')) return applyCatalogFilterChange();
  if (element.dataset.action === 'filter-logs') return Promise.resolve(loadLogs()).catch(handleUiError);
  if (element.dataset.action === 'filter-rg-picker') return renderRgPicker();
  if (element.dataset.action === 'promo-filter') return renderPromotions();
  if (element.id === 'promo_provider') return renderPromotions();
  if (element.dataset.action === 'rg-toggle-model') return rgToggle(element.dataset.model, element.checked);
  if (element.dataset.action === 'import-config') return Promise.resolve(importCfg(element)).catch(handleUiError);
  if (element.id === 'f_keys') PROVIDER_KEYS_TOUCHED = true;
  if (element.matches('[data-setting-field]')) markSettingsDirty();
});

let statePollTimer = null;
let statePollController = null;
let statePollGeneration = 0;

function scheduleStatePoll(delay = 30000) {
  clearTimeout(statePollTimer);
  if (document.hidden) return;
  const generation = ++statePollGeneration;
  statePollTimer = setTimeout(() => runStatePoll(generation), delay);
}

async function runStatePoll(generation) {
  if (document.hidden || generation !== statePollGeneration) return;
  statePollController?.abort();
  statePollController = new AbortController();
  try {
    if (!$('#page-logs').classList.contains('active')) await loadState({ silent: true, signal: statePollController.signal });
  } finally {
    if (generation === statePollGeneration) scheduleStatePoll();
  }
}

document.addEventListener('keydown', (event) => {
  const tab = event.target instanceof Element ? event.target.closest('[role="tab"]') : null;
  if (!tab || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
  event.preventDefault();
  const nextTab = tab.id === 'tab_chains_btn' ? $('#tab_alias_btn') : $('#tab_chains_btn');
  switchDefaultsTab(nextTab.dataset.tab);
  nextTab.focus();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    statePollGeneration++;
    clearTimeout(statePollTimer);
    statePollController?.abort();
  } else {
    scheduleStatePoll(0);
  }
});
window.addEventListener('pagehide', () => {
  statePollGeneration++;
  clearTimeout(statePollTimer);
  statePollController?.abort();
});

// 先确定身份再加载数据：只读用户需要据此禁用写控件
loadIdentity()
  .then(() => loadState())
  .catch(() => $('#live_led').classList.add('off'))
  .finally(() => scheduleStatePoll());
