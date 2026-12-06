import { startPageServer } from './lib/page-server.mjs';

let pageServer;
async function start(options, retryMs = 1000) {
  try { return await startPageServer(options); }
  catch (error) {
    if (error.code !== 'EADDRINUSE') {
      console.warn(`one hundred rounds 页面服务启动失败。${error.message}`);
      return;
    }
    // A previous plugin host can keep serving an in-flight response while the
    // replacement host starts. Bind again after it releases the page port.
    const timer = setTimeout(() => { pageServer = start(options, Math.min(retryMs * 2, 30000)); }, retryMs);
    timer.unref();
  }
}
export default {
  id: 'one-hundred-rounds',
  async server(input, options = {}) {
    pageServer ||= start(options);
    await pageServer;
    return {};
  },
};
