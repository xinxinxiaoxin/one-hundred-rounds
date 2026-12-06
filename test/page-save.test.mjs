import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const app = await readFile(new URL('../ui/app.js', import.meta.url), 'utf8');

class Element {
  children = [];
  dataset = {};
  value = '';
  textContent = '';
  listeners = {};
  addEventListener(type, callback) { this.listeners[type] = callback; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  querySelectorAll() { return []; }
  setAttribute() {}
}

async function settings() {
  const controls = new Map();
  const element = id => {
    if (!controls.has(id)) controls.set(id, new Element());
    return controls.get(id);
  };
  let options = { enabled: true, providers: ['existing'], backupModel: 'saved/model' };
  let writes = 0;
  const active = {
    providers: ['new', 'other'].map(id => ({ id, name: id })),
    models: [{ id: 'new/model', name: 'Model', provider: 'new' }],
  };
  let catalog = active;
  await vm.runInNewContext(app, {
    document: { querySelector: element, createElement: () => new Element() },
    Option: Element,
    magpie: { ready: Promise.resolve(), options: { get: async () => structuredClone(options) } },
    initializeCatalog: async () => false,
    requestCatalog: async () => { if (!catalog) throw new Error('offline'); return catalog; },
    updateOptions: async merge => { writes++; options = structuredClone(merge(options)); return options; },
  });
  function chooseProvider(id) { return element('#providers').listeners.change({ target: { value: id, checked: true } }); }
  function chooseModel(id) { element('#backup-model').value = id; element('#backup-model').listeners.change(); }
  return {
    active, chooseProvider, chooseModel, element,
    save: () => element('#save').listeners.click(), refresh: () => element('#refresh-models').listeners.click(),
    directory: value => { catalog = value; },
    get options() { return options; }, get writes() { return writes; }, get status() { return element('#status').textContent; },
  };
}

test('saving from an old page drops newly disabled selections and keeps the other edits pending', async () => {
  const page = await settings();
  page.chooseProvider('new');
  page.chooseProvider('other');
  page.chooseModel('new/model');
  page.directory({ providers: [page.active.providers[1]], models: [] });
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
  page.chooseModel('new/model');
  page.directory(null);
  await page.refresh();
  await page.save();
  assert.equal(page.writes, 0);
  assert.match(page.status, /选择未保存/);
  page.element('#enabled').checked = false;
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
