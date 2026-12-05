import { check } from 'k6';
import exec from 'k6/execution';
import { config } from './config.js';
import { storefront } from './http.js';
import { shopperIp } from './identity.js';
import { inHtml } from './shops.js';

const pick = (items) => items[Math.floor(Math.random() * items.length)];

/**
 * One page view: home 40 %, collection 25 %, product 30 %, search 5 % (PHASE-9C §5.2). Hosts go round-robin, so each
 * gets exactly 1/20 of the rate (10 rps of its 50 rps limit at full scale). The storefront changes once per round of
 * hosts, so both storefronts serve every host and share one cache.
 *
 * A 200 alone proves little: the storefront answers 200 with an empty grid when the API refuses it (`listProducts()`
 * turns any API error into an empty list). So each page must also show its own shop and its content, and must not show
 * another shop (two hosts sharing a cache entry would fail here).
 */
export function browse(shops) {
  const i = exec.scenario.iterationInTest;
  const shop = shops[i % shops.length];
  const base = config.storefronts[Math.floor(i / shops.length) % config.storefronts.length];
  const roll = Math.random();
  const product = pick(shop.products);

  let name = 'home';
  let path = '/';
  let expected = null;
  if (roll >= 0.95) {
    name = 'search';
    path = `/search?q=${encodeURIComponent(product.name)}`;
    expected = `/products/${product.slug}`;
  } else if (roll >= 0.65) {
    name = 'product';
    path = `/products/${product.slug}`;
    expected = inHtml(product.name);
  } else if (roll >= 0.4) {
    name = 'collection';
    path = `/c/${pick(shop.categories)}`;
    expected = '/products/';
  }

  const res = storefront(base, shop.host, path, { ip: shopperIp('browse', i), name });
  const body = typeof res.body === 'string' ? res.body : '';
  const other = shops[(i + 1 + Math.floor(Math.random() * (shops.length - 1))) % shops.length];
  check(res, {
    'page is 200': (r) => r.status === 200,
    'page shows its own shop': () => body.indexOf(inHtml(shop.name)) !== -1,
    'page shows its content': () => expected === null || body.indexOf(expected) !== -1,
    'page shows no other shop': () => other === shop || body.indexOf(inHtml(other.name)) === -1,
  }, { name });
}
