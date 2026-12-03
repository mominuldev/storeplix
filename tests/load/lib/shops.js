import { api, errorCode, json } from './http.js';
import { SHOPS } from './config.js';

/**
 * Finds the 20 seeded shops through the public storefront API (the same calls the storefront makes) and returns only
 * what the scripts need. Nothing is hard-coded apart from the hosts `load-NN.localhost` (PHASE-9C §5.1), so a seeder
 * change shows up here as a clear error instead of as a run full of empty pages.
 *
 * Runs in `setup()` before the first metrics scrape, so these calls are not part of the measured API p95.
 */
export function discoverShops(count = SHOPS) {
  const shops = [];
  for (let n = 1; n <= count; n++) {
    const host = `load-${String(n).padStart(2, '0')}.localhost`;
    const get = (path, name) => {
      const res = api('GET', host, path, { name: `setup_${name}` });
      const body = json(res);
      if (res.status !== 200 || !body || body.data === undefined) {
        throw new Error(`${host}: ${name} answered ${res.status} (${errorCode(res)}). Run load:seed against this stack first.`);
      }
      return body;
    };
    const cfg = get('/storefront/config', 'config').data;
    if (!cfg || !cfg.store || cfg.store.status !== 'active') throw new Error(`${host} is not an active (published) shop`);
    if (cfg.store.redirect_host) throw new Error(`${host} redirects to another host, so its pages would answer 308`);
    const cards = get('/storefront/products?page=1&per_page=24', 'products').data;
    if (!Array.isArray(cards) || cards.length < 5) throw new Error(`${host} has fewer than 5 products`);
    const tree = get('/storefront/categories', 'categories').data;
    if (!Array.isArray(tree) || tree.length === 0) throw new Error(`${host} has no category`);

    // Only categories that list products: an empty collection page would pass the 200 check and prove nothing.
    const categories = [];
    for (const c of tree.slice(0, 5)) {
      const listed = get(`/storefront/products?page=1&per_page=1&category=${encodeURIComponent(c.slug)}`, 'category_products').data;
      if (Array.isArray(listed) && listed.length > 0) categories.push(c.slug);
    }
    if (categories.length === 0) throw new Error(`${host}: no category lists a product`);

    const buyable = [];
    for (const card of cards.slice(0, 5)) {
      const product = get(`/storefront/products/${card.slug}`, 'product').data;
      const variant = (product.variants || [])[0];
      if (variant && typeof variant.id === 'string') buyable.push({ slug: product.slug, name: product.name, variantId: variant.id });
    }
    if (buyable.length === 0) throw new Error(`${host} has nothing to buy`);
    shops.push({
      host,
      name: cfg.store.name,
      categories,
      products: cards.map((c) => ({ slug: c.slug, name: c.name })),
      buyable,
    });
  }
  // Every page is checked for its own shop's name and for no other shop's name, so no name may contain another.
  for (const a of shops) {
    for (const b of shops) {
      if (a !== b && a.name.indexOf(b.name) !== -1) {
        throw new Error(`shop names must not contain each other (${a.host}, ${b.host}): a page from the wrong shop would pass`);
      }
    }
  }
  return shops;
}

/** Product and shop names appear HTML-escaped in a page (React escapes &, <, >, " and '). */
export function inHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
}
