const form = document.querySelector('#settings');
const fields = document.querySelector('#fields');
const providers = document.querySelector('#providers');
const enabled = document.querySelector('#enabled');
const backup = document.querySelector('#backup-model');
const status = document.querySelector('#status');
const save = document.querySelector('#save');
const providerSearch = document.querySelector('#provider-search');
const modelSearch = document.querySelector('#model-search');
const modelHelp = document.querySelector('#model-help');
const refreshModels = document.querySelector('#refresh-models');
let options = {};
let providerRows = [];
let models = [];

function disclosure() {
  document.querySelector('#model-disclosure').textContent = backup.value.trim()
    ? '接近轮次上限时，原生压缩和摘要兜底会将待压缩的会话内容交给这个模型，并产生调用费用。后续对话继续使用原模型。'
    : '摘要兜底使用当前主模型，压缩完成后继续当前任务。';
}
backup.addEventListener('change', disclosure);

function filterProviders() {
  const query = providerSearch.value.trim().toLowerCase();
  let visible = 0;
  for (const label of providers.children) {
    label.hidden = !label.textContent.toLowerCase().includes(query);
    if (!label.hidden) visible++;
  }
  const empty = document.querySelector('#provider-empty');
  empty.hidden = visible > 0;
  empty.textContent = providerRows.length ? '没有匹配的供应商。' : '喜鹊里还没有供应商。添加供应商后重新打开此页。';
}

function selectionPreview() {
  const checked = [...providers.querySelectorAll('input:checked')];
  const names = checked.map(input => input.closest('label').querySelector('strong').textContent);
  document.querySelector('#provider-count').textContent = `已选 ${checked.length} / ${providerRows.length} 家供应商`;
  const preview = document.querySelector('#provider-selection');
  preview.textContent = names.length ? names.join('、') : '展开后勾选需要保护的供应商';
  preview.title = names.join('、');
}
providerSearch.addEventListener('input', filterProviders);
providers.addEventListener('change', selectionPreview);

function renderModels() {
  const selected = backup.value;
  const query = modelSearch.value.trim().toLowerCase();
  const names = new Map(providerRows.map(row => [row.id, row.name || row.id]));
  const groups = new Map();
  const matches = models.filter(model => `${names.get(model.provider) || ''} ${model.name} ${model.id}`.toLowerCase().includes(query));
  backup.replaceChildren(new Option('跟随主模型', ''));
  if (selected && !matches.some(model => model.id === selected)) {
    const current = document.createElement('optgroup');
    current.label = '当前选择';
    current.append(new Option(selected, selected));
    backup.append(current);
  }
  for (const model of matches) {
    let group = groups.get(model.provider);
    if (!group) {
      group = document.createElement('optgroup');
      group.label = names.get(model.provider) || model.provider;
      groups.set(model.provider, group);
      backup.append(group);
    }
    const label = model.name === model.id ? model.id : `${model.name} · ${model.id}`;
    group.append(new Option(label, model.id));
  }
  backup.value = selected;
  if (query) modelHelp.textContent = `找到 ${matches.length} 个模型。`;
  else modelHelp.textContent = models.length ? `已读取 ${models.length} 个模型，按供应商分组。选择“跟随主模型”可使用当前对话模型。` : '本地暂无可选模型。可先在喜鹊中配置模型，再刷新列表。';
}
modelSearch.addEventListener('input', renderModels);

async function loadModels() {
  refreshModels.disabled = true;
  modelHelp.textContent = '正在读取本地模型…';
  modelHelp.dataset.error = 'false';
  try {
    const token = document.querySelector('meta[name="round-guard-token"]').content;
    const response = await fetch('api/models', {
      headers: { 'x-round-guard-token': token }, signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(response.status === 401 ? '页面已更新，请重新打开此页。' : `读取失败 (${response.status})，请重试。`);
    models = (await response.json()).models;
    renderModels();
    backup.disabled = false;
    modelSearch.disabled = false;
  } catch (error) {
    modelHelp.textContent = `本地模型读取失败。${error.message}`;
    modelHelp.dataset.error = 'true';
  } finally { refreshModels.disabled = false; }
}
refreshModels.addEventListener('click', loadModels);

function showStatus(text, error = false) {
  status.textContent = text;
  status.dataset.error = String(error);
}

async function load() {
  try {
    await magpie.ready;
    options = await magpie.options.get();
    // The host's static-page bridge lists provider names only. Its page-service
    // route lets this UI read the local model catalog while keeping host options.
    if (!document.querySelector('meta[name="round-guard-token"]')) {
      const configuredPort = Number(options.pagePort);
      const port = Number.isInteger(configuredPort) && configuredPort >= 1 && configuredPort <= 65535 ? configuredPort : 3496;
      const target = magpie.service || `http://127.0.0.1:${port}/`;
      location.replace(target);
      return;
    }
    const response = await magpie.read('providers:list');
    const rows = Array.isArray(response) ? response : response.providers || [];
    providerRows = rows;
    providers.replaceChildren();
    const selected = new Set(options.providers || []);
    for (const row of rows) {
      const label = document.createElement('label');
      label.className = 'row';
      const content = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = row.name || row.id;
      const id = document.createElement('p');
      id.className = 'muted provider-id';
      id.textContent = row.id;
      content.append(name, id);
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.name = 'provider';
      checkbox.value = row.id;
      checkbox.checked = selected.has(row.id);
      label.append(content, checkbox);
      providers.append(label);
    }
    selectionPreview();
    filterProviders();
    enabled.checked = options.enabled !== false;
    if (options.backupModel) {
      backup.append(new Option(options.backupModel, options.backupModel));
      backup.value = options.backupModel;
    }
    backup.disabled = false;
    disclosure();
    fields.disabled = false;
    form.setAttribute('aria-busy', 'false');
    await loadModels();
  } catch (error) { showStatus(`读取设置失败，请重新打开此页。${error.message}`, true); }
}

save.addEventListener('click', async event => {
  event.preventDefault();
  const backupModel = backup.value.trim();
  save.disabled = true;
  showStatus('正在保存…');
  try {
    options = await magpie.options.set({
      ...options,
      enabled: enabled.checked,
      providers: Array.from(document.querySelectorAll('input[name="provider"]:checked'), element => element.value),
      backupModel, roundLimit: 95, fallbackAt: 97, gatewayTimeoutMs: 30000,
    });
    showStatus(enabled.checked ? `已保存，保护 ${options.providers.length} 家供应商。` : '已保存，保护已暂停。');
  } catch (error) { showStatus(`保存失败。${error.message}`, true); }
  finally { save.disabled = false; }
});

load();
