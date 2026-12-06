const form = document.querySelector('#settings');
const fields = document.querySelector('#fields');
const providers = document.querySelector('#providers');
const enabled = document.querySelector('#enabled');
const backup = document.querySelector('#backup-model');
const status = document.querySelector('#status');
const save = document.querySelector('#save');
let options = {};

function disclosure() {
  document.querySelector('#model-disclosure').textContent = backup.value.trim()
    ? '接近轮次上限时，原生压缩和摘要兜底会将待压缩的会话内容交给这个模型，并产生调用费用。后续对话继续使用原模型。'
    : '摘要兜底使用当前主模型，压缩完成后继续当前任务。';
}
backup.addEventListener('input', disclosure);

function showStatus(text, error = false) {
  status.textContent = text;
  status.dataset.error = String(error);
}

async function load() {
  try {
    await magpie.ready;
    options = await magpie.options.get();
    const response = await magpie.read('providers:list');
    const rows = Array.isArray(response) ? response : response.providers || [];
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
      checkbox.setAttribute('role', 'switch');
      label.append(content, checkbox);
      providers.append(label);
    }
    if (!rows.length) {
      const empty = document.createElement('p');
      empty.className = 'empty';
      empty.textContent = '喜鹊里还没有供应商。添加供应商后重新打开此页。';
      providers.append(empty);
    }
    enabled.checked = options.enabled !== false;
    backup.value = options.backupModel || '';
    disclosure();
    fields.disabled = false;
    form.setAttribute('aria-busy', 'false');
  } catch (error) { showStatus(`读取设置失败，请重新打开此页。${error.message}`, true); }
}

save.addEventListener('click', async event => {
  event.preventDefault();
  const backupModel = backup.value.trim();
  if (backupModel && (!backupModel.includes('/') || /\s/.test(backupModel))) {
    showStatus('请填写喜鹊中的完整模型 ID，格式为 provider/model。', true);
    backup.focus();
    return;
  }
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

backup.addEventListener('keydown', event => {
  if (event.key === 'Enter') { event.preventDefault(); save.click(); }
});

load();
