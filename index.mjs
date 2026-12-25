import { watchCatalog } from './lib/page-catalog.mjs';

let catalog;

export default {
  id: 'one-hundred-rounds',
  async server(input, options = {}) {
    // The gateway must finish starting before it can serve the catalog request.
    catalog?.close();
    catalog = watchCatalog(options.catalogId, { uaLookupAt: options.uaLookupAt });
    return {};
  },
};
