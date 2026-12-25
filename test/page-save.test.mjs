import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { optionsOf } from '../lib/policy.js';

const app = await readFile(new URL('../ui/app.js', import.meta.url), 'utf8');
const catalogScript = await readFile(new URL('../ui/catalog.js', import.meta.url), 'utf8');

class Element {
  children = [];
  dataset = {};
  listeners = {};
  constructor(text = '', value = '') {
    this.textContent = text;
    this.value = value;
  }
  addEventListener(type, callback) { this.listeners[type] = callback; }
  append(...children) {
    for (const child of children) {
      if (child instanceof Fragment) this.children.push(...child.children.splice(0));
      else this.children.push(child);
    }
  }
  replaceChildren(...children) {
    this.children = [];
    this.append(...children);
  }
  change(value) {
    this.value = value;
    return this.listeners.change({ target: this });
  }
  input(value) {
    this.value = String(value);
    this.listeners.input();
  }
  setAttribute() {}
}

class Fragment extends Element {}

async function settings(backupModel = 'saved/model', unavailableProvider, savedOptions = {}) {
  const controls = new Map();
  const element = id => {
    if (!controls.has(id)) controls.set(id, new Element());
    return controls.get(id);
  };
  let options = { enabled: true, providers: ['existing'], backupModel, ...savedOptions };
  let writes = 0;
  let concurrentWrite;
  const bridge = {
    get: async () => structuredClone(options),
    async set(next) {
      if (concurrentWrite) {
        options = { ...options, ...concurrentWrite };
        concurrentWrite = undefined;
        throw new Error('a page sets its options once a second at most');
      }
      writes++;
      options = structuredClone(next);
      return structuredClone(options);
    },
  };
  const modelReads = [];
  const catalogReads = [];
  let onVisibility;
  const active = {
    id: 'a'.repeat(32),
    revision: 1,
    providers: ['new', 'other', 'existing', 'saved'].map(id => ({ id, name: id, modelCount: 1 })),
  };
  let catalog = active;
  await vm.runInNewContext(app, {
    document: {
      querySelector: element,
      createElement: () => new Element(),
      createDocumentFragment: () => new Fragment(),
    },
    Option: Element,
    magpie: {
      ready: Promise.resolve(),
      onVisibility: handler => { onVisibility = handler; },
      options: bridge,
    },
    initializeCatalog: async () => false,
    requestCatalog: async confirmCurrent => {
      catalogReads.push(confirmCurrent);
      if (!catalog) throw new Error('offline');
      return catalog;
    },
    requestModels: async (directory, provider) => {
      modelReads.push(provider);
      if (provider === unavailableProvider) throw new Error('模型列表已变化，请刷新列表。');
      if (!directory.providers.some(row => row.id === provider)) return [];
      return [{ id: `${provider}/model`, name: 'Model', provider }];
    },
    updateOptions: vm.runInNewContext(catalogScript + '\nupdateOptions', {
      magpie: { options: bridge }, setTimeout: callback => callback(),
    }),
  });
  return {
    active, element, modelReads, catalogReads,
    visibility: visible => onVisibility(visible),
    onNextWrite: change => { concurrentWrite = change; },
    openProviders(prefix = '') {
      const picker = element('#' + prefix + 'provider-picker');
      if (picker.open) {
        picker.open = false;
        picker.listeners.toggle();
      }
      picker.open = true;
      picker.listeners.toggle();
    },
    chooseProvider(id, checked = true) {
      return element('#providers').listeners.change({ target: { value: id, checked } });
    },
    chooseLocal(id, checked = true) {
      return element('#local-providers').listeners.change({ target: { value: id, checked } });
    },
    openModels() {
      const picker = element('#model-picker');
      picker.open = true;
      return picker.listeners.toggle();
    },
    browse: id => element('#model-provider').change(id),
    chooseModel: id => element('#backup-model').change(id),
    pause() {
      element('#enabled').checked = false;
      element('#paused').checked = true;
      return element('#paused').listeners.change();
    },
    save: () => element('#save').listeners.click(),
    refresh: () => element('#refresh-models').listeners.click(),
    directory: value => { catalog = value; },
    get modelChoices() {
      return element('#backup-model').children.map(option => option.value).filter(id => id.includes('/'));
    },
    get options() { return options; },
    get writes() { return writes; },
    get status() { return element('#status').textContent; },
  };
}

test('old fallback settings show round 100 immediately and migrate on the next save', async () => {
  const page = await settings('', undefined, { roundLimit: 90, fallbackAt: 97 });
  assert.equal(page.element('#round-limit').value, '90');
  assert.equal(page.element('#fallback-at').value, '100');
  assert.equal(page.element('#native-summary').value, 'current');
  assert.match(page.element('#native-summary-help').textContent, /当前对话/);
  assert.equal(page.writes, 0);
  await page.openModels();
  await page.browse('new');
  await page.chooseModel('new/model');
  assert.equal(page.element('#native-summary').value, 'current');
  page.element('#native-summary').change('backup');
  assert.match(page.element('#native-summary-help').textContent, /new\/model/);
  await page.save();
  assert.equal(page.options.fallbackAt, 100);
  assert.equal(page.options.roundLimit, 90);
  assert.equal(page.options.backupModel, 'new/model');
  assert.equal(page.options.nativeSummary, 'backup');
  assert.equal(page.element('#local-summary').value, 'current');
});

test('summary user agents save independently, merge across pages and can be cleared', async () => {
  const page = await settings('saved/model');
  assert.equal(page.element('#native-summary').value, 'backup');
  page.element('#native-summary').change('current');
  page.element('#ua-codex').input('bad\r\nvalue');
  assert.equal(page.element('#save').disabled, true);
  page.element('#ua-codex').input('  fixture-codex/1.2 (desktop)  ');
  page.onNextWrite({ summaryUserAgents: { claude: 'fixture-claude/2.0' } });
  await page.save();
  const reopened = await settings('', undefined, page.options);
  assert.equal(reopened.element('#native-summary').value, 'current');
  assert.equal(reopened.element('#ua-codex').value, 'fixture-codex/1.2 (desktop)');
  assert.equal(reopened.element('#ua-claude').value, 'fixture-claude/2.0');
  reopened.element('#ua-codex').input('');
  await reopened.save();
  assert.deepEqual(reopened.options.summaryUserAgents, { claude: 'fixture-claude/2.0' });
});

test('timing edits survive refresh and reopen, including an explicit 97, and can be reset separately', async () => {
  const page = await settings('', undefined, { gatewayTimeoutMs: 1500, fallbackAt: 97 });
  page.element('#round-limit').input(96);
  page.element('#fallback-at').input(97);
  await page.visibility(true);
  assert.equal(page.element('#save').disabled, false);
  assert.match(page.element('#round-help').textContent, /第 96 轮/);
  await page.save();
  assert.equal(page.writes, 1);
  assert.equal(page.element('#save').disabled, true);
  assert.equal(optionsOf(page.options).roundLimit, 96);
  assert.equal(optionsOf(page.options).fallbackAt, 97);
  assert.deepEqual(page.catalogReads, [false, false]);
  const reopened = await settings('', undefined, page.options);
  assert.equal(reopened.element('#round-limit').value, '96');
  assert.equal(reopened.element('#fallback-at').value, '97');
  reopened.element('#reset-timing').listeners.click();
  assert.match(reopened.element('#round-help').textContent, /第 95 至 99 轮/);
  await reopened.save();
  assert.equal(reopened.options.roundLimit, 95);
  assert.equal(reopened.options.fallbackAt, 100);
  assert.equal(reopened.options.gatewayTimeoutMs, 1500);
  assert.deepEqual(reopened.options.providers, ['existing']);
});

test('empty, fractional or unordered timings block saving until corrected', async () => {
  const page = await settings('');
  for (const [start, end] of [['', 90], [1, 90], [7.5, 90], [7, ''], [7, 9.5], [9, 8], [8, 8]]) {
    page.element('#round-limit').input(start);
    page.element('#fallback-at').input(end);
    assert.equal(page.element('#timing-error').hidden, false);
    assert.equal(page.element('#save').disabled, true);
    await page.save();
  }
  assert.equal(page.writes, 0);
  page.element('#round-limit').input(105);
  page.element('#fallback-at').input(110);
  assert.equal(page.element('#timing-error').hidden, true);
  assert.equal(page.element('#timing-warning').hidden, false);
  await page.save();
  assert.equal(optionsOf(page.options).roundLimit, 105);
  assert.equal(optionsOf(page.options).fallbackAt, 110);
});

test('a save retry merges only edited timing fields and rejects a conflicting pair', async () => {
  const page = await settings('');
  page.element('#round-limit').input(80);
  page.onNextWrite({ timingVersion: 1, roundLimit: 85, fallbackAt: 90 });
  await page.save();
  assert.equal(page.options.roundLimit, 80);
  assert.equal(page.options.fallbackAt, 90);
  assert.equal(page.element('#fallback-at').value, '90');
  page.element('#fallback-at').input(83);
  page.onNextWrite({ roundLimit: 85 });
  await page.save();
  assert.match(page.status, /轮次.*冲突/);
  assert.equal(page.writes, 1);
  assert.equal(page.options.fallbackAt, 90);
});

test('a provider can move between modes, reopen as local only and resume with an inactive backup', async () => {
  const page = await settings('disabled/model');
  assert.equal(page.element('#local-at').value, '95');
  assert.equal(page.element('#local-providers').children.length, 0);
  page.openProviders();
  page.openProviders('local-');
  const checked = id => page.element(id).children.filter(label => label.children[0].checked).map(label => label.children[0].value);
  page.chooseLocal('existing');
  assert.deepEqual(checked('#providers'), []);
  assert.deepEqual(checked('#local-providers'), ['existing']);
  assert.equal(page.element('#model-warning').hidden, true);
  page.chooseProvider('existing');
  assert.deepEqual(checked('#local-providers'), []);
  assert.equal(page.element('#save').disabled, true);
  page.chooseLocal('existing');
  page.element('#local-at').input(17);
  await page.refresh();
  await page.save();
  assert.deepEqual(page.options.providers, []);
  assert.deepEqual(page.options.localProviders, ['existing']);
  assert.equal(page.options.localAt, 17);
  assert.equal(page.options.backupModel, 'disabled/model');
  const reopened = await settings('', undefined, page.options);
  assert.equal(reopened.element('#local-at').value, '17');
  assert.equal(reopened.element('#local-provider-selection').textContent, 'existing');
  assert.match(reopened.element('#switch-hint').textContent, /子代理/);
  await reopened.pause();
  await reopened.save();
  reopened.element('#enabled').checked = true;
  await reopened.save();
  assert.equal(reopened.options.enabled, true);
  assert.deepEqual(reopened.modelReads, []);
  reopened.chooseLocal('existing', false);
  await reopened.save();
  assert.deepEqual(reopened.options.localProviders, []);
});

test('local timing is validated and reset independently of native timing', async () => {
  const page = await settings('', undefined, { providers: [], localAt: 2 });
  assert.equal(page.element('#local-at').value, '95');
  page.chooseLocal('new');
  for (const invalid of ['', 2, 6.4]) {
    page.element('#local-at').input(invalid);
    assert.equal(page.element('#local-error').hidden, false);
    assert.equal(page.element('#save').disabled, true);
    await page.save();
  }
  assert.equal(page.writes, 0);
  page.element('#local-at').input(120);
  assert.equal(page.element('#local-warning').hidden, false);
  page.element('#round-limit').input(9);
  page.element('#reset-timing').listeners.click();
  assert.equal(page.element('#local-at').value, '120');
  page.element('#round-limit').input(8);
  page.element('#reset-local').listeners.click();
  assert.equal(page.element('#local-at').value, '95');
  page.element('#local-at').input(3);
  await page.save();
  assert.equal(page.options.roundLimit, 8);
  assert.equal(page.options.localAt, 3);
  assert.deepEqual(page.options.localProviders, ['new']);
  assert.deepEqual(page.options.providers, []);
});

test('Pirten displays local-only behavior while other providers keep their saved summary method', async () => {
  const page = await settings('', undefined, { localProviders: ['pirten'], localSummary: 'current' });
  assert.equal(page.element('#pirten-note').hidden, false);
  assert.equal(page.element('#local-at-label').textContent, '交接轮次');
  assert.match(page.element('#pirten-note').textContent, /第 1 次重新计数/);
  assert.match(page.element('#pirten-note').textContent, /240K.*16K.*24K.*第 95 次/);
  page.element('#local-at').input(92);
  page.element('#local-context-k').input(230);
  assert.match(page.element('#pirten-note').textContent, /230K.*16K.*24K.*第 92 次/);
  await page.save();
  assert.equal(page.options.localAt, 92);
  assert.equal(page.options.localContextK, 230);
  const reopened = await settings('', undefined, page.options);
  assert.match(reopened.element('#pirten-note').textContent, /230K.*第 92 次/);
  reopened.element('#local-context-k').input(8);
  assert.match(reopened.element('#pirten-note').textContent, /8K.*3.2K.*4K/);
  reopened.element('#local-context-k').input(0);
  assert.match(reopened.element('#pirten-note').textContent, /已关闭.*第 92 次/);
  reopened.element('#reset-local').listeners.click();
  assert.match(reopened.element('#pirten-note').textContent, /240K.*第 95 次/);
  assert.equal(page.element('#local-summary').hidden, true);
  assert.match(page.element('#local-summary-help').textContent, /额外请求为零/);
  page.chooseLocal('new');
  assert.equal(page.element('#local-at-label').textContent, '折叠轮次');
  assert.equal(page.element('#local-summary').hidden, false);
  assert.equal(page.element('#local-summary').value, 'current');
  await page.save();
  assert.deepEqual(page.options.localProviders, ['pirten', 'new']);
});

test('a visible backup selection needs a model even before adding providers, Pirten alone skips it', async () => {
  const empty = await settings('', undefined, { providers: [] });
  await empty.element('#local-summary').change('backup');
  await empty.save();
  assert.equal(empty.writes, 0);
  assert.match(empty.status, /请先选择备用摘要模型/);
  const only = await settings('disabled/model', undefined, { providers: [], localProviders: ['pirten'], localSummary: 'backup' });
  assert.deepEqual(only.modelReads, []);
  assert.equal(only.element('#model-warning').hidden, true);
  only.chooseLocal('new');
  await only.save();
  assert.match(only.status, /已停用/);
  assert.equal(only.writes, 0);
});

test('plugin folding defaults to current even with a saved backup and keeps the custom timing', async () => {
  const page = await settings('saved/model', undefined, { providers: [], localProviders: ['existing'], localAt: 92 });
  assert.equal(page.element('#local-summary').value, 'current');
  assert.match(page.element('#local-summary-help').textContent, /额外请求一次/);
  await page.element('#local-summary').change('backup');
  assert.match(page.element('#local-summary-help').textContent, /saved\/model/);
  await page.save();
  assert.equal(page.options.localSummary, 'backup');
  assert.equal(page.options.localAt, 92);
  assert.equal(page.options.localContextK, 245);
  const reopened = await settings('saved/model', undefined, page.options);
  assert.equal(reopened.element('#local-summary').value, 'backup');
  await reopened.element('#local-summary').change('code');
  await reopened.save();
  assert.equal(reopened.options.localSummary, 'code');
  reopened.element('#reset-local').listeners.click();
  await reopened.save();
  assert.equal(reopened.options.localSummary, 'current');
  assert.equal(reopened.options.backupModel, 'saved/model');
  for (const id of ['', 'disabled/model']) {
    const unavailable = await settings(id, undefined, { providers: [], localProviders: ['existing'] });
    await unavailable.element('#local-summary').change('backup');
    await unavailable.save();
    assert.equal(unavailable.options.localSummary, undefined);
    assert.match(unavailable.element('#status').textContent, /未保存/);
  }
});

test('the local context threshold defaults to 245K and can be adjusted, disabled and reset', async () => {
  const page = await settings('', undefined, { localProviders: ['new'], localAt: 67 });
  const field = page.element('#local-context-k');
  assert.equal(field.value, '245');
  for (const value of ['', -1, 1.5]) {
    field.input(value);
    assert.equal(page.element('#save').disabled, true);
    assert.equal(page.element('#local-error').hidden, false);
  }
  field.input(200);
  page.onNextWrite({ localAt: 60 });
  await page.save();
  assert.equal(page.options.localAt, 60);
  assert.equal(optionsOf(page.options).localContextK, 200);
  const reopened = await settings('', undefined, page.options);
  assert.equal(reopened.element('#local-context-k').value, '200');
  reopened.element('#local-context-k').input(0);
  await reopened.save();
  assert.equal(optionsOf(reopened.options).localContextK, 0);
  reopened.element('#reset-local').listeners.click();
  await reopened.save();
  assert.equal(reopened.options.localContextK, 245);
  assert.equal(reopened.options.localAt, 95);
});

test('local edits merge with concurrent timing and provider edits without creating duplicate selections', async () => {
  const page = await settings('');
  page.chooseLocal('new');
  page.onNextWrite({ localAt: 21, providers: ['existing', 'new', 'saved'], localProviders: ['other'] });
  await page.save();
  assert.deepEqual(page.options.providers, ['existing', 'saved']);
  assert.deepEqual(page.options.localProviders.sort(), ['new', 'other']);
  assert.equal(page.element('#local-at').value, '21');
  page.chooseProvider('other');
  page.element('#local-at').input(44);
  page.onNextWrite({ timingVersion: 1, roundLimit: 11, fallbackAt: 12 });
  await page.save();
  assert.deepEqual(page.options.providers, ['existing', 'saved', 'other']);
  assert.deepEqual(page.options.localProviders, ['new']);
  assert.equal(page.options.roundLimit, 11);
  assert.equal(page.options.fallbackAt, 12);
  assert.equal(page.options.localAt, 44);
});

test('the model picker loads only the browsed provider and saves a fully qualified choice', async () => {
  const page = await settings('');
  await page.openModels();
  assert.deepEqual(page.modelReads, []);
  assert.deepEqual(page.modelChoices, []);
  await page.browse('new');
  assert.deepEqual(page.modelReads, ['new']);
  assert.deepEqual(page.modelChoices, ['new/model']);
  assert.equal(page.element('#save').disabled, true);
  await page.chooseModel('new/model');
  await page.browse('other');
  assert.deepEqual(page.modelChoices, ['other/model']);
  await page.save();
  assert.equal(page.options.backupModel, 'new/model');
  assert.deepEqual(page.options.providers, ['existing']);
});

test('reopening promotes checked providers without moving rows during edits or keeping a stale search', async () => {
  const page = await settings('');
  const extra = ['one', 'two', 'three'].map(id => ({ id, name: id, modelCount: 1 }));
  page.directory({ ...page.active, revision: 2, providers: [...page.active.providers, ...extra] });
  await page.refresh();
  page.openProviders();
  const list = page.element('#providers');
  const ids = () => list.children.map(label => label.children[0].value);
  const initial = ids();
  assert.equal(initial[0], 'existing');
  const row = list.children.at(-1);
  page.chooseProvider('three');
  assert.deepEqual(ids(), initial);
  const search = page.element('#provider-search');
  search.value = 'new';
  search.listeners.input();
  assert.equal(row.hidden, true);
  assert.match(page.element('#provider-empty').textContent, /2 家已选/);
  page.openProviders();
  assert.equal(search.value, '');
  assert.equal(list.children[1], row);
  assert.equal(row.hidden, false);
  assert.deepEqual(ids().slice(0, 2), ['existing', 'three']);
  page.chooseProvider('existing', false);
  await page.save();
  page.openProviders();
  assert.equal(list.children[0], row);
  assert.deepEqual(page.options.providers, ['three']);
});

test('a resumed page validates the backup introduced by a competing write and can switch to local folding', async () => {
  const page = await settings('');
  await page.pause();
  await page.save();
  await page.openModels();
  page.element('#enabled').checked = true;
  page.onNextWrite({ backupModel: 'disabled/model' });
  await page.save();
  assert.equal(page.options.enabled, false);
  assert.equal(page.options.backupModel, 'disabled/model');
  assert.equal(page.writes, 1);
  assert.match(page.status, /disabled\/model 已停用.*未保存/);
  assert.equal(page.element('#model-provider').selectedIndex, -1);
  assert.deepEqual(page.catalogReads, [false, true]);
  await page.browse('');
  await page.save();
  assert.equal(page.options.enabled, true);
  assert.equal(page.options.backupModel, '');
});

test('clearing a backup cannot leave another page using an empty native backup', async () => {
  const page = await settings('saved/model', undefined, { nativeSummary: 'current' });
  await page.openModels();
  await page.browse('');
  page.onNextWrite({ nativeSummary: 'backup' });
  await page.save();
  assert.match(page.status, /未保存/);
  assert.equal(page.options.nativeSummary, 'backup');
  assert.equal(page.options.backupModel, 'saved/model');
});

test('adding protection checks the latest backup before writing and preserves the draft while replacing it', async () => {
  const page = await settings('');
  page.options.backupModel = 'disabled/model';
  page.chooseProvider('new');
  await page.save();
  assert.equal(page.writes, 0);
  assert.match(page.element('#model-warning').textContent, /disabled\/model 已停用/);
  assert.equal(page.element('#provider-count').textContent, '已选 2 / 4 家');
  await page.openModels();
  await page.browse('other');
  await page.chooseModel('other/model');
  await page.save();
  assert.deepEqual(page.options.providers, ['existing', 'new']);
  assert.equal(page.options.backupModel, 'other/model');
});

test('returning to the page refreshes the published index and preserves valid drafts', async () => {
  const page = await settings();
  page.chooseProvider('new');
  await page.openModels();
  await page.browse('new');
  await page.chooseModel('new/model');
  await page.visibility(false);
  assert.deepEqual(page.catalogReads, [false]);

  page.directory({ ...page.active, revision: 2, providers: page.active.providers.filter(row => row.id !== 'other') });
  await page.visibility(true);
  assert.deepEqual(page.catalogReads, [false, false]);
  assert.equal(page.element('#provider-count').textContent, '已选 2 / 3 家');
  assert.equal(page.writes, 0);
  assert.match(page.element('#model-selection').textContent, /new/);
  await page.save();
  assert.equal(page.catalogReads.at(-1), true);
  assert.deepEqual(page.options.providers, ['existing', 'new']);
  assert.equal(page.options.backupModel, 'new/model');
});

test('returning to a disabled backup keeps a warning until a replacement is chosen', async () => {
  const page = await settings();
  page.directory({ ...page.active, revision: 2, providers: page.active.providers.filter(row => row.id !== 'saved') });
  await page.visibility(true);
  assert.match(page.element('#model-warning').textContent, /saved\/model 已停用/);
  await page.refresh();
  assert.equal(page.catalogReads.at(-1), true);
  assert.equal(page.status, '');
  assert.equal(page.element('#model-warning').hidden, false);
  await page.browse('');
  assert.equal(page.element('#model-warning').hidden, true);
});

test('browsing another provider keeps the saved backup until a model is chosen', async () => {
  const page = await settings();
  await page.openModels();
  await page.browse('other');
  assert.deepEqual(page.modelChoices, ['other/model']);
  assert.equal(page.element('#save').disabled, true);
  await page.pause();
  await page.save();
  assert.equal(page.options.enabled, false);
  assert.equal(page.options.backupModel, 'saved/model');
});

test('saving from an old page drops newly disabled selections and keeps the other edits pending', async () => {
  const page = await settings();
  page.chooseProvider('new');
  page.chooseProvider('other');
  await page.chooseModel('new/model');
  page.directory({ ...page.active, revision: 2, providers: page.active.providers.filter(row => row.id !== 'new') });
  await page.save();
  assert.equal(page.writes, 0);
  assert.match(page.status, /new、new\/model/);
  await page.save();
  assert.deepEqual(page.options.providers, ['existing', 'other']);
  assert.equal(page.options.backupModel, 'saved/model');
});

test('a failed refresh preserves the draft through a pause-only save and a later retry', async () => {
  const page = await settings();
  page.chooseProvider('new');
  await page.chooseModel('new/model');
  page.directory(null);
  await page.refresh();
  await page.save();
  assert.equal(page.writes, 0);
  assert.match(page.status, /更改未保存/);
  await page.pause();
  await page.save();
  assert.equal(page.options.enabled, false);
  assert.deepEqual(page.options.providers, ['existing']);
  assert.equal(page.options.backupModel, 'saved/model');
  assert.match(page.status, /开关已保存.*选择未保存/);
  page.directory(page.active);
  await page.save();
  assert.deepEqual(page.options.providers, ['existing', 'new']);
  assert.equal(page.options.backupModel, 'new/model');
});

test('pausing offline keeps unchecking a provider and following the main model pending', async () => {
  const page = await settings();
  page.chooseProvider('existing', false);
  await page.openModels();
  await page.browse('');
  await page.element('#local-summary').change('code');
  page.directory(null);
  await page.refresh();
  await page.pause();
  await page.save();
  assert.equal(page.options.enabled, false);
  assert.deepEqual(page.options.providers, ['existing']);
  assert.equal(page.options.backupModel, 'saved/model');
  assert.equal(page.element('#native-summary').value, 'current');
  assert.equal(page.element('#local-summary').value, 'code');
  page.directory(page.active);
  await page.refresh();
  assert.equal(page.element('#save').disabled, false);
  await page.save();
  assert.deepEqual(page.options.providers, []);
  assert.equal(page.options.backupModel, '');
  assert.equal(page.options.nativeSummary, 'current');
  assert.equal(page.options.localSummary, 'code');
});

test('turning protection back on waits for a valid backup selection', async () => {
  const page = await settings();
  await page.pause();
  await page.save();
  page.element('#enabled').checked = true;
  await page.chooseModel('new/model');
  page.directory({ ...page.active, revision: 2, providers: [page.active.providers[1]] });
  await page.save();
  assert.equal(page.options.enabled, false);
  assert.equal(page.options.backupModel, 'saved/model');
  assert.match(page.status, /更改未保存/);
});

test('resuming with a disabled saved backup requires choosing a replacement or local folding', async () => {
  const page = await settings();
  await page.pause();
  await page.save();
  page.directory({ ...page.active, revision: 2, providers: page.active.providers.filter(row => row.id !== 'saved') });
  page.element('#enabled').checked = true;
  await page.save();
  assert.equal(page.writes, 1);
  assert.equal(page.options.enabled, false);
  assert.equal(page.options.backupModel, 'saved/model');
  await page.openModels();
  await page.browse('');
  await page.save();
  assert.equal(page.options.enabled, true);
  assert.equal(page.options.backupModel, '');
});

test('an unreadable saved model list still allows picking providers and local folding', async () => {
  const page = await settings('saved/model', 'saved');
  const picker = page.element('#provider-picker');
  picker.open = true;
  await picker.listeners.toggle();
  assert.ok(page.element('#providers').children.length);
  page.chooseProvider('new');
  await page.openModels();
  assert.equal(page.element('#model-provider').disabled, false);
  await page.browse('');
  assert.equal(page.element('#model-selection').textContent, '未指定');
  assert.equal(page.element('#native-summary').value, 'current');
  await page.save();
  assert.deepEqual(page.options.providers, ['existing', 'new']);
  assert.equal(page.options.backupModel, '');
});
