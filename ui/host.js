// The service page uses the same parent-frame message protocol as Magpie's
// static-page bridge. Options and provider reads remain scoped by the host.
(() => {
  const waiting = new Map();
  let next = 0;
  function call(method, params) {
    const id = ++next;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        waiting.delete(id);
        reject(new Error('喜鹊未响应，请重新打开此页。'));
      }, 10000);
      waiting.set(id, { resolve, reject, timeout });
      parent.postMessage({ magpie: 1, id, method, params }, '*');
    });
  }
  function theme(value) {
    document.documentElement.dataset.theme = value.dark ? 'dark' : 'light';
    document.documentElement.style.colorScheme = value.dark ? 'dark' : 'light';
    for (const [name, token] of Object.entries(value.tokens || {})) {
      document.documentElement.style.setProperty(`--magpie-${name}`, token);
    }
  }
  addEventListener('message', event => {
    if (event.source !== parent || event.data?.magpie !== 1) return;
    const message = event.data;
    if (message.event === 'theme') { theme(message.data); return; }
    const pending = waiting.get(message.id);
    if (!pending) return;
    waiting.delete(message.id);
    clearTimeout(pending.timeout);
    if (message.error) pending.reject(new Error(message.error));
    else pending.resolve(message.result);
  });
  window.magpie = {
    ready: call('hello').then(value => { theme(value); return value; }),
    options: { get: () => call('options.get'), set: options => call('options.set', { options }) },
    read: (name, params) => call('read', { name, params }),
  };
})();
