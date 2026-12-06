const $ = selector => document.querySelector(selector);
const fields = $('#fields');
const providers = $('#providers');
const enabled = $('#enabled');
const backup = $('#backup-model');
const providerSearch = $('#provider-search');
const modelSearch = $('#model-search');
const modelHelp = $('#model-help');
const refresh = $('#refresh-models');
let saved = {};
let catalog;
let selectedModel = '';
const providerChanges = new Map();

function showStatus(text, error = false) {
  const status = $('#status');
  status.textContent = text;
  status.dataset.error = String(error);
}

function selectionPreview() {
  const names = [...providers.querySelectorAll('input:checked')].map(el => el.closest('label').querySelector('strong').textContent);
  $('#provider-count').textContent = catalog ? `已选 ${names.length} / ${catalog.providers.length} 家供应商` : '供应商目录尚未就绪';
  const preview = $('#provider-selection');
  preview.textContent = catalog ? (names.join('、') || '展开后勾选需要保护的供应商') : '保留已保存的保护范围';
  preview.title = names.join('、');
}

function filterProviders() {
  const query = providerSearch.value.trim().toLowerCase();
  let visible = 0;
  for (const label of providers.children) {
    label.hidden = !label.textContent.toLowerCase().includes(query);
    if (!label.hidden) visible++;
  }
  $('#provider-empty').hidden = visible > 0;
  $('#provider-empty').textContent = !catalog ? '请刷新目录后选择供应商。' : catalog.providers.length ? '没有匹配的供应商。' : '喜鹊中暂无已启用的供应商。';
}

function renderProviders() {
  providers.replaceChildren();
  const existing = new Set(saved.providers || []);
  for (const row of catalog?.providers || []) {
    const label = document.createElement('label');
    label.className = 'row';
    const content = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = row.name;
    const id = document.createElement('p');
    id.className = 'muted provider-id';
    id.textContent = row.id;
    content.append(name, id);
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.name = 'provider';
    checkbox.value = row.id;
    checkbox.checked = providerChanges.get(row.id) ?? existing.has(row.id);
    label.append(content, checkbox);
    providers.append(label);
  }
  providerSearch.disabled = !catalog;
  selectionPreview();
  filterProviders();
}

function renderModels() {
  const query = modelSearch.value.trim().toLowerCase();
  const names = new Map((catalog?.providers || []).map(row => [row.id, row.name]));
  const available = catalog?.models || [];
  const current = available.find(model => model.id === selectedModel);
  const matches = available.filter(model => `${names.get(model.provider)} ${model.name} ${model.id}`.toLowerCase().includes(query));
  const matchedCount = matches.length;
  backup.replaceChildren(new Option('跟随主模型', ''));
  if (selectedModel && !current) {
    const unavailable = new Option('保留现有设置', 'keep');
    unavailable.disabled = true;
    unavailable.hidden = true;
    backup.append(unavailable);
  }
  const groups = new Map();
  if (current && !matches.includes(current)) matches.unshift(current);
  for (const model of matches) {
    let group = groups.get(model.provider);
    if (!group) {
      group = document.createElement('optgroup');
      group.label = names.get(model.provider) || model.provider;
      groups.set(model.provider, group);
      backup.append(group);
    }
    group.append(new Option(model.name === model.id ? model.id : `${model.name} · ${model.id}`, model.id));
  }
  backup.value = selectedModel && !current ? 'keep' : selectedModel;
  backup.disabled = !catalog;
  modelSearch.disabled = !catalog;
  const warning = $('#model-warning');
  warning.hidden = !selectedModel || Boolean(current);
  warning.textContent = catalog ? `当前选择 ${selectedModel} 已不在启用目录。可选新模型或“跟随主模型”后保存。` : `当前选择为 ${selectedModel}。`;
  $('#model-disclosure').textContent = selectedModel ? '接近轮次上限时，原生压缩和摘要兜底可能会将会话内容交给所选模型，并产生调用费用。' : '摘要兜底使用当前主模型。';
  if (catalog) modelHelp.textContent = query ? `匹配 ${matchedCount} 个模型。` : `已读取 ${available.length} 个已启用的对话模型。`;
}

let catalogRead;
async function loadCatalog(confirmCurrent = false) {
  if (catalogRead) {
    if (!confirmCurrent) return catalogRead;
    await catalogRead;
  }
  catalogRead = refreshCatalog(confirmCurrent).finally(() => { catalogRead = undefined; });
  return catalogRead;
}

async function refreshCatalog(confirmCurrent) {
  refresh.disabled = true;
  modelHelp.textContent = '正在读取启用目录…';
  modelHelp.dataset.error = 'false';
  try {
    catalog = await requestCatalog(confirmCurrent);
    const active = new Set(catalog.providers.map(row => row.id));
    const inactive = [];
    for (const [id, added] of providerChanges) {
      if (added && !active.has(id)) {
        inactive.push(id);
        providerChanges.delete(id);
      }
    }
    if (selectedModel && selectedModel !== saved.backupModel && !catalog.models.some(model => model.id === selectedModel)) {
      inactive.push(selectedModel);
      selectedModel = saved.backupModel || '';
    }
    if (inactive.length) {
      const problem = `喜鹊已停用 ${inactive.join('、')}，已取消这些待选项。请检查剩余选择后保存。`;
      showStatus(problem, true);
      return problem;
    }
  } catch (error) {
    catalog = undefined;
    const problem = `目录读取失败。${error.message}`;
    modelHelp.textContent = `${problem} 仍可暂停保护并保存。`;
    modelHelp.dataset.error = 'true';
    return problem;
  } finally {
    renderProviders();
    renderModels();
    refresh.disabled = false;
  }
}

providerSearch.addEventListener('input', filterProviders);
providers.addEventListener('change', event => {
  const input = event.target;
  if (input.checked === (saved.providers || []).includes(input.value)) providerChanges.delete(input.value);
  else providerChanges.set(input.value, input.checked);
  selectionPreview();
});
modelSearch.addEventListener('input', renderModels);
backup.addEventListener('change', () => { selectedModel = backup.value; renderModels(); });
refresh.addEventListener('click', () => loadCatalog(true));

$('#save').addEventListener('click', async () => {
  fields.disabled = true;
  enabled.disabled = true;
  showStatus('正在保存…');
  try {
    const changedEnabled = enabled.checked !== (saved.enabled !== false);
    const changedModel = selectedModel !== (saved.backupModel || '');
    const hasChoices = providerChanges.size > 0 || changedModel;
    let problem;
    if (hasChoices) {
      showStatus('正在核对喜鹊当前启用的供应商和模型…');
      problem = await loadCatalog(true);
    }
    if (problem && !changedEnabled) {
      showStatus(`${problem} 供应商和模型选择未保存。`, true);
      return;
    }
    saved = await updateOptions(current => {
      const updated = { ...current };
      if (changedEnabled) updated.enabled = enabled.checked;
      if (problem) return updated;
      if (providerChanges.size) {
        const ids = new Set(current.providers || []);
        for (const [id, checked] of providerChanges) { if (checked) ids.add(id); else ids.delete(id); }
        updated.providers = [...ids];
      }
      if (selectedModel !== (saved.backupModel || '')) updated.backupModel = selectedModel;
      return updated;
    });
    if (!problem) providerChanges.clear();
    if (!problem || !changedModel) selectedModel = saved.backupModel || '';
    enabled.checked = saved.enabled !== false;
    renderProviders();
    renderModels();
    if (problem) showStatus(`保护开关已保存。${problem} 供应商和模型选择未保存。`, true);
    else showStatus(enabled.checked ? '已保存保护设置。' : '已保存，保护已暂停。');
  } catch (error) { showStatus(`保存失败。${error.message}`, true); }
  finally { fields.disabled = false; enabled.disabled = false; }
});

async function load() {
  try {
    await magpie.ready;
    saved = await magpie.options.get();
    if (await initializeCatalog(saved)) return;
    enabled.checked = saved.enabled !== false;
    selectedModel = saved.backupModel || '';
    enabled.disabled = false;
    fields.disabled = false;
    $('#settings').setAttribute('aria-busy', 'false');
    renderProviders();
    renderModels();
    await loadCatalog();
  } catch (error) { showStatus(`读取设置失败，请重新打开此页。${error.message}`, true); }
}
load();
