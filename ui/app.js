const $ = selector => document.querySelector(selector);
const fields = $('#fields');
const enabled = $('#enabled');
const backup = $('#backup-model');
const modelProvider = $('#model-provider');
const nativePicker = providerPicker('providers', '');
const localPicker = providerPicker('localProviders', 'local-');
const providerPickers = [nativePicker, localPicker];
const modelPicker = $('#model-picker');
const modelSearch = $('#model-search');
const modelHelp = $('#model-help');
const modelCount = $('#model-count');
const refresh = $('#refresh-models');
const catalogError = $('#catalog-error');
const save = $('#save');
const nativeInput = $('#round-limit');
const fallbackInput = $('#fallback-at');
const nativeSummary = $('#native-summary');
const localInput = $('#local-at');
const localSummary = $('#local-summary');
const contextInput = $('#local-context-k');
const resetTiming = $('#reset-timing');
const resetLocal = $('#reset-local');
const timingError = $('#timing-error');
const localError = $('#local-error');
const agentInputs = ['codex', 'claude', 'antigravity'].map(agent => [agent, $('#ua-' + agent)]);
const agentError = $('#ua-error');
const agentResult = $('#ua-result');
const defaults = { roundLimit: 95, fallbackAt: 100, localAt: 95, localContextK: 245 };
const providerChanges = new Map();
let saved = {};
let catalog;
let selectedModel = '';
let modelOptions = [];
let selectedEntry;
let modelValidationError = '';
let reading = false;

function validContext(value) {
  return Number.isSafeInteger(value) && value >= 0 && Number.isSafeInteger(value * 1000);
}

function timingOf(options) {
  const { roundLimit, fallbackAt } = options;
  const localAt = Number.isSafeInteger(options.localAt) && options.localAt >= 3 ? options.localAt : defaults.localAt;
  const localContextK = validContext(options.localContextK) ? options.localContextK : defaults.localContextK;
  if (!Number.isSafeInteger(roundLimit) || roundLimit < 2) return { ...defaults, localAt, localContextK };
  if (options.timingVersion === 1 && Number.isSafeInteger(fallbackAt) && fallbackAt > roundLimit) {
    return { roundLimit, fallbackAt, localAt, localContextK };
  }
  return { ...defaults, roundLimit: Math.min(roundLimit, defaults.roundLimit), localAt, localContextK };
}

function summaryMode(options) {
  return ['code', 'backup'].includes(options.localSummary) ? options.localSummary : 'current';
}

function nativeMode(options) {
  if (['current', 'backup', 'code'].includes(options.nativeSummary)) return options.nativeSummary;
  return options.backupModel ? 'backup' : 'current';
}

function savedUA(agent) {
  const value = saved.summaryUserAgents?.[agent];
  return typeof value === 'string' ? value.trim() : '';
}

function displayAgents() {
  for (const [agent, input] of agentInputs) input.value = savedUA(agent);
  previewAgents();
}

function previewAgents() {
  let count = 0;
  agentError.hidden = true;
  for (const [, input] of agentInputs) {
    const value = input.value.trim();
    const invalid = !/^[\x20-\x7e]{0,1024}$/.test(value) || /^user-agent\s*:/i.test(value);
    if (invalid) agentError.hidden = false;
    if (value) count++;
    input.setAttribute('aria-invalid', String(invalid));
  }
  $('#agent-count').textContent = count ? '已填 ' + count + ' 项' : '自动';
}

function agentEdits() {
  return agentInputs.filter(([agent, input]) => input.value.trim() !== savedUA(agent));
}

function displayThresholds({ keepNativeMethod, keepLocalMethod } = {}) {
  const timing = timingOf(saved);
  nativeInput.value = String(timing.roundLimit);
  fallbackInput.value = String(timing.fallbackAt);
  if (!keepNativeMethod) nativeSummary.value = nativeMode(saved);
  localInput.value = String(timing.localAt);
  contextInput.value = String(timing.localContextK);
  if (!keepLocalMethod) localSummary.value = summaryMode(saved);
  previewTiming();
}

function previewTiming() {
  const start = Number(nativeInput.value);
  const fallback = Number(fallbackInput.value);
  const invalidStart = !Number.isSafeInteger(start) || start < 2;
  const invalidFallback = !Number.isSafeInteger(fallback) || fallback < 3;
  const reversed = !invalidStart && !invalidFallback && start >= fallback;
  nativeInput.setAttribute('aria-invalid', String(invalidStart || reversed));
  fallbackInput.setAttribute('aria-invalid', String(invalidFallback || reversed));
  timingError.hidden = !invalidStart && !invalidFallback && !reversed;
  timingError.textContent = invalidStart ? '原生压缩提醒请填写从 2 开始的整数。'
    : invalidFallback ? '兜底轮次请填写从 3 开始的整数。'
    : reversed ? '兜底轮次要晚于原生压缩提醒，至少相差一轮。' : '';
  const range = fallback === start + 1 ? `第 ${start} 轮` : `第 ${start} 至 ${fallback - 1} 轮`;
  $('#round-help').textContent = timingError.hidden
    ? `${range}，每次成功回复后提醒客户端。具体压缩时间由客户端决定。`
    : '客户端收到提醒后决定何时压缩。';
  $('#timing-warning').hidden = !timingError.hidden || fallback <= 100;
  resetTiming.disabled = start === defaults.roundLimit && fallback === defaults.fallbackAt && nativeSummary.value === 'current';
  const local = Number(localInput.value);
  const contextK = Number(contextInput.value);
  const invalidLocal = !Number.isSafeInteger(local) || local < 3;
  const invalidContext = !contextInput.value || !validContext(contextK);
  localError.hidden = !invalidLocal && !invalidContext;
  localError.textContent = invalidLocal ? '折叠轮次请填写从 3 开始的整数。'
    : invalidContext ? '上下文阈值请填写非负整数，填 0 关闭。' : '';
  localInput.setAttribute('aria-invalid', String(invalidLocal));
  contextInput.setAttribute('aria-invalid', String(invalidContext));
  $('#local-warning').hidden = !localError.hidden || local <= 100;
  previewPirten(providerModes(saved));
  resetLocal.disabled = local === defaults.localAt && contextK === defaults.localContextK && localSummary.value === 'current';
}

function timingChanges() {
  const original = timingOf(saved);
  const changes = {};
  if (Number(nativeInput.value) !== original.roundLimit) changes.roundLimit = Number(nativeInput.value);
  if (Number(fallbackInput.value) !== original.fallbackAt) changes.fallbackAt = Number(fallbackInput.value);
  if (Number(localInput.value) !== original.localAt) changes.localAt = Number(localInput.value);
  if (Number(contextInput.value) !== original.localContextK) changes.localContextK = Number(contextInput.value);
  return changes;
}

function showStatus(text, error = false) {
  const status = $('#status');
  status.textContent = text;
  status.dataset.error = String(error);
}

function choicesChanged() {
  return providerChanges.size > 0 || selectedModel !== (saved.backupModel || '')
    || localSummary.value !== summaryMode(saved) || nativeSummary.value !== nativeMode(saved);
}

function hasChanges() {
  return enabled.checked !== (saved.enabled !== false) || choicesChanged() || agentEdits().length > 0 || Object.keys(timingChanges()).length > 0;
}

function updateSaveButton() {
  save.disabled = !timingError.hidden || !localError.hidden || !agentError.hidden || !hasChanges() || (reading && (enabled.checked || choicesChanged()));
  const hint = $('#switch-hint');
  if (!enabled.checked) hint.textContent = '暂停期间，保留已选供应商和模型。';
  else if (catalog && !providerPickers.some(picker => picker.count)) {
    hint.textContent = '选择至少一家供应商后，保护才会生效。';
  } else hint.textContent = '主会话和可识别的子代理分别计数。';
}

function edited() {
  showStatus(hasChanges() ? '有未保存的更改' : '');
  updateSaveButton();
}

function providerPicker(key, prefix) {
  return {
    key,
    panel: $(`#${prefix}provider-picker`),
    list: $(`#${prefix}providers`),
    search: $(`#${prefix}provider-search`),
    empty: $(`#${prefix}provider-empty`),
    preview: $(`#${prefix}provider-selection`),
    counter: $(`#${prefix}provider-count`),
    count: 0,
  };
}

function isPirten(id) {
  return typeof id === 'string' && id.toLowerCase() === 'pirten';
}

function providerModes(options, changes = providerChanges) {
  const modes = new Map();
  for (const { key } of providerPickers) {
    if (Array.isArray(options[key])) {
      for (const id of options[key]) modes.set(id, isPirten(id) ? localPicker.key : key);
    }
  }
  for (const [id, mode] of changes) {
    if (mode) modes.set(id, mode);
    else modes.delete(id);
  }
  return modes;
}

function previewPirten(modes) {
  const note = $('#pirten-note');
  note.hidden = !localError.hidden || ![...modes.keys()].some(isPirten);
  if (note.hidden) return;
  const contextK = Number(contextInput.value);
  const threshold = Math.min(contextK, 240);
  const target = Math.min(16, threshold * 4 / 10);
  const flexible = Math.min(24, threshold / 2);
  const context = contextK ? '输入达到 ' + threshold + 'K 时交接，折后参考 ' + target + 'K～' + flexible + 'K。' : '已关闭按上下文大小折叠。';
  const handoff = Number(localInput.value) > 100 ? '交接轮次晚于 100 次上限，可能无法触发。'
    : '第 ' + localInput.value + ' 次请求前交接。';
  note.textContent = 'Pirten 自动交接。' + context + handoff + '任一条件满足时，用一条本地摘要接着干。插件从第 1 次重新计数，客户端保留原对话。';
}

function selectionPreview() {
  const modes = providerModes(saved);
  previewPirten(modes);
  for (const picker of providerPickers) {
    const names = [];
    for (const row of catalog?.providers || []) {
      const selected = modes.get(row.id) === picker.key;
      if (selected) names.push(row.name);
      const checkbox = picker.rows?.get(row.id)?.checkbox;
      if (checkbox && checkbox.checked !== selected) checkbox.checked = selected;
    }
    picker.count = names.length;
    picker.counter.textContent = catalog ? `已选 ${names.length} / ${catalog.providers.length} 家` : '暂不可用';
    picker.preview.title = names.join('、');
    picker.preview.textContent = catalog ? (picker.preview.title || '展开选择供应商') : '保留已保存的保护范围';
    if (picker.panel.open && picker.rows && picker.search.value) filterProviders(picker);
  }
}

function filterProviders({ search: input, rows, empty }) {
  const query = input.value.trim().toLowerCase();
  let visible = 0;
  let hiddenSelected = 0;
  for (const { label, search, checkbox } of rows.values()) {
    label.hidden = !search.includes(query);
    if (!label.hidden) visible++;
    else if (checkbox.checked) hiddenSelected++;
  }
  empty.hidden = visible > 0 && !hiddenSelected;
  let message = visible ? '' : '没有匹配的供应商。';
  if (!rows.size) message = '喜鹊中暂无已启用的供应商。';
  if (hiddenSelected) message += `另有 ${hiddenSelected} 家已选供应商未显示，清空搜索可查看。`;
  empty.textContent = message;
}

function createProviderRows(picker) {
  picker.rows = new Map();
  for (const row of catalog.providers) {
    const label = document.createElement('label');
    label.className = 'row';
    const content = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = isPirten(row.id) ? row.name + ' · 仅本地折叠' : row.name;
    content.append(name);
    if (row.name !== row.id) {
      const id = document.createElement('span');
      id.className = 'hint';
      id.textContent = row.id;
      content.append(id);
    }
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.name = picker.key;
    checkbox.value = row.id;
    if (isPirten(row.id) && picker === nativePicker) {
      checkbox.disabled = true;
      name.textContent = row.name + ' · 请在插件折叠中选择';
    }
    label.append(checkbox, content);
    picker.rows.set(row.id, { label, checkbox, search: `${row.name} ${row.id}`.toLowerCase() });
  }
  selectionPreview();
}

function renderProviders(picker) {
  if (!catalog || !picker.panel.open) return;
  if (!picker.rows) createProviderRows(picker);
  const checked = [];
  const unchecked = [];
  for (const { label, checkbox } of picker.rows.values()) {
    if (checkbox.checked) checked.push(label);
    else unchecked.push(label);
  }
  const rows = checked.concat(unchecked);
  if (rows.some((row, index) => row !== picker.list.children[index])) picker.list.replaceChildren(...rows);
  picker.list.scrollTop = 0;
  filterProviders(picker);
}

function summaryHelp(method) {
  if (method === 'code') return '按规则摘录原文，无需额外请求。';
  if (method === 'backup' && !selectedModel) return '请在「备用摘要模型」选择已启用的模型。';
  const target = method === 'backup' ? selectedModel : '当前对话的模型';
  return '由' + target + '生成交接摘要。每次摘要额外请求一次，可能计费。';
}

function onlyPirtenLocal(modes) {
  const local = [...modes].filter(([, mode]) => mode === localPicker.key);
  return local.length > 0 && local.every(([id]) => isPirten(id));
}

function usingBackup() {
  return (!localSummary.hidden && localSummary.value === 'backup') || (nativeSummary.value === 'backup' && nativePicker.count > 0);
}

function modelPreview() {
  const pirtenOnly = onlyPirtenLocal(providerModes(saved));
  localSummary.hidden = pirtenOnly;
  $('#local-at-label').textContent = pirtenOnly ? '交接轮次' : '折叠轮次';
  $('#local-help').textContent = pirtenOnly ? '每次工具执行后继续请求也计一次。仅收到服务端续接引用时，提醒模型整理交接文件。'
    : '发送前整理旧历史，保留用户指令和最近的工具调用。适用于拒绝原生压缩的供应商。';
  $('#context-help').textContent = pirtenOnly ? 'Pirten 实际阈值最高 240K，填 0 仅按轮次触发。1K 为 1,000 tokens。'
    : '发送前估算输入，含子代理继承的历史。轮次和上下文先到哪项就折叠。1K 为 1,000 tokens，填 0 关闭此项。';
  $('#native-rejection-note').hidden = pirtenOnly;
  $('#local-summary-help').textContent = pirtenOnly ? 'Pirten 仅在本地摘录，额外请求为零。' : summaryHelp(localSummary.value);
  $('#native-summary-help').textContent = summaryHelp(nativeSummary.value);
  $('#summary-note').hidden = (pirtenOnly || localSummary.value === 'code') && (nativePicker.count === 0 || nativeSummary.value === 'code');
  const preview = $('#model-selection');
  const [provider, ...id] = selectedModel.split('/');
  const name = catalog?.providers.find(row => row.id === provider)?.name;
  const modelName = selectedEntry?.name || id.join('/');
  preview.textContent = name ? `${name} / ${modelName}` : selectedModel || '未指定';
  preview.title = selectedModel || preview.textContent;
  const warning = $('#model-warning');
  warning.hidden = !catalog || !modelValidationError || (!usingBackup() && selectedModel === saved.backupModel);
  warning.textContent = warning.hidden ? '' : modelValidationError;
  $('#model-disclosure').hidden = nativeSummary.value !== 'backup';
  modelHelp.textContent = catalog ? '两种模式可分别选用。' : '目录暂不可用';
}

function filterModels() {
  const query = modelSearch.value.trim().toLowerCase();
  let count = 0;
  for (const { option, search } of modelOptions) {
    const match = search.includes(query);
    if (match) count++;
    option.hidden = !match && option.value !== selectedModel;
  }
  modelCount.hidden = false;
  modelCount.textContent = query ? `匹配 ${count} 个模型` : `这家供应商已启用 ${count} 个对话模型`;
}

async function renderModels() {
  modelPreview();
  if (!catalog || !modelPicker.open) return;
  if (!modelProvider.children.length) setupModelProviders();
  const directory = catalog;
  const provider = modelProvider.value;
  modelCount.hidden = true;
  modelSearch.value = '';
  modelSearch.hidden = true;
  modelOptions = [];
  backup.disabled = true;
  if (!provider) {
    backup.replaceChildren(new Option(selectedModel ? '保留现有设置' : '无需选择模型', ''));
    return;
  }
  backup.replaceChildren(new Option('正在读取…', ''));
  try {
    const models = await requestModels(directory, provider);
    if (directory !== catalog || provider !== modelProvider.value) return;
    const placeholder = new Option('请选择模型', '');
    placeholder.disabled = true;
    const choices = document.createDocumentFragment();
    choices.append(placeholder);
    const options = [];
    for (const model of models) {
      const option = new Option(model.name, model.id);
      option.title = model.id.slice(provider.length + 1);
      options.push({ option, model, search: `${model.name} ${model.id}`.toLowerCase() });
      choices.append(option);
    }
    modelOptions = options;
    backup.replaceChildren(choices);
    backup.value = models.some(model => model.id === selectedModel) ? selectedModel : '';
    backup.disabled = false;
    modelSearch.hidden = models.length <= 12;
    filterModels();
  } catch (error) {
    if (directory !== catalog || provider !== modelProvider.value) return;
    backup.replaceChildren(new Option('暂不可用', ''));
    modelCount.hidden = false;
    modelCount.textContent = error.message;
  }
}

function setupModelProviders() {
  const choices = document.createDocumentFragment();
  choices.append(new Option('未指定', ''));
  const selectedProvider = selectedModel.split('/', 1)[0];
  let found = false;
  for (const row of catalog.providers) {
    if (!row.modelCount || isPirten(row.id)) continue;
    const label = row.name === row.id ? row.name : `${row.name} · ${row.id}`;
    const option = new Option(label, row.id);
    option.title = row.id;
    choices.append(option);
    if (row.id === selectedProvider) found = true;
  }
  modelProvider.replaceChildren(choices);
  if (found) modelProvider.value = selectedProvider;
  else if (selectedModel) modelProvider.selectedIndex = -1;
  else modelProvider.value = '';
}

function applyCatalog(next) {
  const changed = !next || next.revision !== catalog?.revision;
  catalog = next;
  if (changed) {
    for (const picker of providerPickers) {
      picker.rows = undefined;
      picker.list.replaceChildren();
      picker.empty.hidden = true;
    }
    backup.replaceChildren();
    backup.disabled = true;
    modelSearch.hidden = true;
    modelCount.hidden = true;
    modelProvider.replaceChildren();
  }
  modelProvider.disabled = !catalog;
  for (const { search } of providerPickers) {
    search.disabled = !catalog;
    search.hidden = !catalog || catalog.providers.length <= 6;
    if (search.hidden) search.value = '';
  }
  selectionPreview();
  if (changed) providerPickers.forEach(renderProviders);
  modelPreview();
  if (modelPicker.open && (changed || (modelProvider.value && backup.disabled))) renderModels();
}

async function findModel(directory, id) {
  if (!id) return;
  const provider = id.split('/', 1)[0];
  const models = await requestModels(directory, provider);
  return models.find(row => row.id === id);
}

function discardInactive(next) {
  const active = new Set(next.providers.map(row => row.id));
  const inactive = [];
  for (const [id, added] of providerChanges) {
    if (added && !active.has(id)) {
      inactive.push(id);
      providerChanges.delete(id);
    }
  }
  return inactive;
}

function restoreSavedModel() {
  selectedModel = saved.backupModel || '';
  selectedEntry = undefined;
  modelValidationError = '';
  modelProvider.replaceChildren();
  renderModels();
}

async function checkSelectedModel(directory, inactive) {
  const model = selectedModel;
  if (!model || !directory) return;
  if (isPirten(model.split('/')[0])) {
    modelValidationError = 'Pirten 仅支持本地折叠，请更换备用摘要模型。';
    modelPreview();
    return;
  }
  try {
    const entry = await findModel(directory, model);
    if (directory !== catalog || model !== selectedModel) return;
    if (!entry && model !== saved.backupModel) {
      inactive.push(model);
      restoreSavedModel();
      return checkSelectedModel(directory, inactive);
    }
    selectedEntry = entry;
    modelValidationError = entry ? '' : `${model} 已停用。请选择其他模型或改用当前模型。`;
  } catch (error) {
    if (directory !== catalog || model !== selectedModel) return;
    modelValidationError = `备用模型暂时无法核对。${error.message}`;
  }
  modelPreview();
}

function lockPickers(locked) {
  modelPicker.inert = locked;
  for (const picker of providerPickers) picker.panel.inert = locked;
}

async function loadCatalog({ confirmCurrent = false, saving = false, validateModel = false } = {}) {
  reading = true;
  lockPickers(!catalog || saving);
  refresh.disabled = true;
  refresh.textContent = confirmCurrent && !saving ? '刷新中…' : '刷新列表';
  updateSaveButton();
  try {
    let next = await requestCatalog(confirmCurrent, saving);
    if (catalog?.revision === next.revision) next = catalog;
    const inactive = discardInactive(next);
    catalogError.hidden = true;
    applyCatalog(next);
    lockPickers(saving);
    if (validateModel || usingBackup() || selectedModel !== saved.backupModel) await checkSelectedModel(next, inactive);
    if (inactive.length) return `喜鹊已停用 ${inactive.join('、')}，已取消这些待选项。请检查剩余选择后保存。`;
  } catch (error) {
    applyCatalog(undefined);
    const problem = `目录读取失败。${error.message}`;
    catalogError.textContent = `${problem} 仍可暂停保护并保存。`;
    catalogError.hidden = false;
    return problem;
  } finally {
    lockPickers(false);
    refresh.disabled = reading = false;
    refresh.textContent = '刷新列表';
    updateSaveButton();
  }
}

for (const picker of providerPickers) {
  picker.panel.addEventListener('toggle', () => {
    if (!picker.panel.open) return;
    picker.search.value = '';
    renderProviders(picker);
  });
  picker.search.addEventListener('input', () => filterProviders(picker));
  picker.list.addEventListener('change', event => {
    const input = event.target;
    const previous = providerModes(saved, []).get(input.value) || '';
    const mode = input.checked ? picker.key : '';
    if (mode === previous) providerChanges.delete(input.value);
    else providerChanges.set(input.value, mode);
    selectionPreview();
    modelPreview();
    edited();
  });
}
modelPicker.addEventListener('toggle', renderModels);
modelSearch.addEventListener('input', filterModels);
modelProvider.addEventListener('change', () => {
  if (!modelProvider.value) {
    modelValidationError = '';
    selectedModel = '';
    selectedEntry = undefined;
    if (nativeSummary.value === 'backup') nativeSummary.value = 'current';
    previewTiming();
    edited();
  }
  return renderModels();
});
backup.addEventListener('change', () => {
  modelValidationError = '';
  selectedModel = backup.value;
  selectedEntry = modelOptions.find(row => row.option.value === selectedModel)?.model;
  modelPreview();
  if (modelSearch.value) filterModels();
  edited();
});
enabled.addEventListener('change', edited);
$('#read-agents').addEventListener('click', async () => {
  fields.disabled = true;
  save.disabled = true;
  agentResult.hidden = false;
  agentResult.textContent = '正在查找最近的本机请求…';
  try {
    const values = await requestUserAgents();
    const found = [];
    for (const [agent, input] of agentInputs) {
      if (!values[agent] || input.value.trim() !== savedUA(agent)) continue;
      input.value = values[agent];
      found.push(agent);
    }
    previewAgents();
    edited();
    agentResult.textContent = found.length ? '已填入 ' + found.join('、') + '。核对后保存即可。'
      : '暂无可填入的 UA。请确认请求已在本机存档，手动编辑中的值会保留。';
  } catch (error) { agentResult.textContent = error.message; }
  finally {
    fields.disabled = false;
    updateSaveButton();
  }
});
for (const [, input] of agentInputs) {
  input.addEventListener('input', () => {
    agentResult.hidden = true;
    previewAgents();
    edited();
  });
}
for (const picker of [nativeSummary, localSummary]) {
  picker.addEventListener('change', () => {
    previewTiming();
    modelPreview();
    edited();
  });
}
$('#paused').addEventListener('change', edited);
for (const input of [nativeInput, fallbackInput, localInput, contextInput]) {
  input.addEventListener('input', () => {
    previewTiming();
    edited();
  });
}
resetTiming.addEventListener('click', () => {
  nativeSummary.value = 'current';
  modelPreview();
  nativeInput.value = String(defaults.roundLimit);
  fallbackInput.value = String(defaults.fallbackAt);
  previewTiming();
  edited();
});
resetLocal.addEventListener('click', () => {
  localSummary.value = 'current';
  modelPreview();
  localInput.value = String(defaults.localAt);
  contextInput.value = String(defaults.localContextK);
  previewTiming();
  edited();
});
refresh.addEventListener('click', () => refreshCatalog(true));

async function refreshCatalog(manual) {
  if (reading || fields.disabled) return;
  showStatus('');
  const problem = await loadCatalog({ confirmCurrent: manual });
  if ($('#status').textContent) return;
  if (problem) showStatus(catalog ? problem : '', true);
  else if (hasChanges()) edited();
  else if (manual && !modelValidationError) showStatus('列表已刷新。');
}

save.addEventListener('click', async () => {
  if (!timingError.hidden || !localError.hidden || !agentError.hidden) return;
  fields.disabled = true;
  showStatus('正在保存…');
  try {
    const changedEnabled = enabled.checked !== (saved.enabled !== false);
    const changedModel = selectedModel !== (saved.backupModel || '');
    const changedSummary = localSummary.value !== summaryMode(saved);
    const changedNativeSummary = nativeSummary.value !== nativeMode(saved);
    const timingEdits = timingChanges();
    const changedAgents = agentEdits();
    const additions = new Set(providerChanges.values());
    additions.delete('');
    let problem;
    const result = await updateOptions(async current => {
      const timing = { ...timingOf(current), ...timingEdits };
      if (timing.roundLimit >= timing.fallbackAt) {
        problem = '其他页面已更改轮次，合并后提醒与兜底的顺序冲突。请重新打开页面再调整。';
        return;
      }
      const updated = { ...current, ...timing, timingVersion: 1 };
      if (updated.uaLookupAt && Date.now() - updated.uaLookupAt >= 12000) delete updated.uaLookupAt;
      if (changedAgents.length) {
        updated.summaryUserAgents = { ...current.summaryUserAgents };
        for (const [agent, input] of changedAgents) {
          if (input.value.trim()) updated.summaryUserAgents[agent] = input.value.trim();
          else delete updated.summaryUserAgents[agent];
        }
      }
      if (changedEnabled) updated.enabled = enabled.checked;
      if (problem) return updated; // Retry a pause-only write without applying rejected edits.
      const modes = providerModes(current);
      const method = changedSummary ? localSummary.value : summaryMode(current);
      const nativeMethod = changedNativeSummary ? nativeSummary.value : nativeMode(current);
      const needsBackup = (mode, changed, providerKey) => mode === 'backup' && (changed || changedModel || additions.has(providerKey)
        || (changedEnabled && enabled.checked && [...modes.values()].includes(providerKey)));
      const enablingBackup = !onlyPirtenLocal(modes) && needsBackup(method, changedSummary, localPicker.key);
      const enablingNative = needsBackup(nativeMethod, changedNativeSummary, nativePicker.key);
      // A second page may have changed the backup during the bridge cooldown.
      if ((enablingNative || enablingBackup) && !changedModel && selectedModel !== (current.backupModel || '')) {
        if (enablingBackup || changedNativeSummary) {
          problem = '其他页面修改了备用摘要模型，请重新打开页面核对。';
          return;
        }
        saved = { ...saved, backupModel: current.backupModel };
        nativeSummary.value = nativeMethod;
        previewTiming();
        restoreSavedModel();
      }
      const needsValidModel = selectedModel && (changedModel || enablingNative || enablingBackup);
      if ((enablingBackup || enablingNative) && !selectedModel) {
        problem = '请先选择备用摘要模型，或改用当前模型。';
      } else if (!catalog && changedEnabled && choicesChanged()) {
        problem = '目录暂不可用。';
      } else if ((!catalog && choicesChanged()) || additions.size || needsValidModel) {
        showStatus('正在核对已启用的供应商和模型…');
        problem = await loadCatalog({ confirmCurrent: true, saving: true, validateModel: needsValidModel });
        if (!problem && needsValidModel && (changedModel || changedNativeSummary || enablingBackup || catalog.providers.some(row => modes.get(row.id) === nativePicker.key))) {
          problem = modelValidationError;
        }
      }
      if (problem && (!changedEnabled || enabled.checked)) return;
      showStatus('正在保存…');
      if (problem) return updated;
      if (providerChanges.size) {
        updated.providers = [];
        updated.localProviders = [];
        for (const [id, mode] of modes) updated[mode].push(id);
      }
      if (changedModel) updated.backupModel = selectedModel;
      if (changedNativeSummary || changedModel) updated.nativeSummary = nativeMethod;
      if (changedSummary) updated.localSummary = method;
      return updated;
    });
    if (!result) {
      showStatus(`${problem} 更改未保存。`, true);
      return;
    }
    saved = result;
    agentResult.hidden = true;
    displayAgents();
    if (!problem) providerChanges.clear();
    if ((!problem || !changedModel) && selectedModel !== (saved.backupModel || '')) {
      restoreSavedModel();
      await checkSelectedModel(catalog, []);
    }
    enabled.checked = saved.enabled !== false;
    $('#paused').checked = !enabled.checked;
    displayThresholds({ keepNativeMethod: problem && changedNativeSummary, keepLocalMethod: problem && changedSummary });
    selectionPreview();
    modelPreview();
    if (problem) showStatus(`保护开关已保存，压缩时机已保留。${problem} 供应商和模型选择未保存。`, true);
    else showStatus(enabled.checked ? '已保存保护设置。' : '已保存，保护已暂停。');
  } catch (error) { showStatus(`保存失败。${error.message}`, true); }
  finally {
    fields.disabled = false;
    updateSaveButton();
  }
});

async function load() {
  try {
    await magpie.ready;
    saved = await magpie.options.get();
    displayAgents();
    await initializeCatalog(saved);
    displayThresholds();
    magpie.onVisibility?.(visible => {
      if (visible) return refreshCatalog(false);
    });
    enabled.checked = saved.enabled !== false;
    $('#paused').checked = !enabled.checked;
    selectedModel = saved.backupModel || '';
    fields.disabled = false;
    $('#settings').setAttribute('aria-busy', 'false');
    await loadCatalog();
  } catch (error) { showStatus(`读取设置失败，请重新打开此页。${error.message}`, true); }
}
load();
