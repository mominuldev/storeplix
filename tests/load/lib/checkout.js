import { check, fail } from 'k6';
import exec from 'k6/execution';
import { Counter } from 'k6/metrics';
import { config } from './config.js';
import { api, dig, errorCode, json, storefront } from './http.js';
import { idempotencyKey, shopperIp, shopperPhone } from './identity.js';
import { inHtml } from './shops.js';

/** Orders the API says it created (201 without `Idempotent-Replayed`). A replayed answer is counted on its own. */
export const ordersCreated = new Counter('orders_created');
export const unitsSold = new Counter('units_sold');
export const checkoutErrors = new Counter('checkout_errors');
export const replays = new Counter('checkout_replays');

// A real district / thana pair from apps/api/resources/geo/bd.json (the form's selects come from GET /geo/bd).
const ADDRESS = { district_code: 'dhaka', thana_code: 'dhaka-dhanmondi' };
const NAME = 'Load Shopper';
/** One in ten shoppers presses "Place order" twice with the same key (a retry after a lost answer). */
const REPLAY_EVERY = 10;

/**
 * One shopper buying one or two of one product, cash on delivery, in the order the storefront does it:
 *   PDP (page) → availability (route handler) → addToCart (Server Action) → /cart (page) → /checkout (page)
 *   → shipping quote (route handler) → saveCheckoutContact + requestCheckoutOtp (Server Actions)
 *   → placeOrder (Server Action) → /checkout/thank-you (page, from the sp_order cookie).
 *
 * Pages and route handlers go through the storefront. The four Server Actions can't be driven reliably from k6 (their
 * ids are per build and their wire format is internal to Next), so their API calls are made directly with the headers
 * of `buildCommerceRequest()` and the bodies of `app/actions/commerce.ts` / `toCheckoutInput()`. README.md lists what
 * that leaves untested. The cart and order tokens then go back to the storefront as the httpOnly cookies the actions
 * would have set (`sp_cart`, `sp_order`).
 *
 * Every step must succeed. A failed step counts one checkout error and ends the iteration, so a half-done checkout can't
 * create an order. Log lines carry the step, status and API error code only: bodies hold tokens and phone numbers.
 */
export function checkout({ shops, runId, phoneSeed }) {
  const i = exec.scenario.iterationInTest;
  const shop = shops[i % shops.length];
  const base = config.storefronts[Math.floor(i / shops.length) % config.storefronts.length];
  const ip = shopperIp('checkout', i);
  const item = shop.buyable[Math.floor(i / shops.length) % shop.buyable.length];
  const quantity = 1 + (i % 2);
  const phone = shopperPhone(phoneSeed, i);

  const step = (res, name, checks) => {
    if (check(res, checks, { name })) return;
    checkoutErrors.add(1, { name });
    fail(`${name}: status ${res.status}, code ${errorCode(res)}`);
  };
  const page = (path, name, cookie = '') => storefront(base, shop.host, path, { ip, cookie, name });
  const has = (r, text) => r.status === 200 && typeof r.body === 'string' && r.body.indexOf(text) !== -1;

  // 1. Product page, then the availability call its client code makes (product-view.tsx).
  const pdp = page(`/products/${item.slug}`, 'checkout_product');
  step(pdp, 'checkout_product', { 'product page shows the product': (r) => has(r, inHtml(item.name)) });
  const stock = page(`/api/availability/${item.slug}`, 'checkout_availability');
  const variants = dig(json(stock), 'data', 'variants');
  step(stock, 'checkout_availability', {
    'variant is available': (r) => r.status === 200 && Array.isArray(variants) && variants.some((v) => v && v.id === item.variantId && v.available === true),
  });

  // 2. Action addToCart: no cart yet, so the API creates one and returns its token once (meta.cart_token).
  const added = api('POST', shop.host, '/storefront/cart/items', { ip, body: { variant_id: item.variantId, quantity }, name: 'api_cart_add' });
  const addedBody = json(added);
  const cart = dig(addedBody, 'meta', 'cart_token');
  const estimated = dig(addedBody, 'data', 'estimated_total_amount');
  step(added, 'api_cart_add', {
    'cart created': (r) => r.status === 201 && typeof cart === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(cart) && Number.isInteger(estimated),
  });

  // 3. Cart and checkout pages, rendered by the storefront from the shopper's sp_cart cookie.
  const cookie = `sp_cart=${cart}`;
  step(page('/cart', 'checkout_cart', cookie), 'checkout_cart', { 'cart page shows the item': (r) => has(r, inHtml(item.name)) });
  step(page('/checkout', 'checkout_form', cookie), 'checkout_form', {
    'checkout form is open': (r) => has(r, inHtml(item.name)) && r.body.indexOf('data-sp-checkout-blocked') === -1,
  });
  const quote = page(`/api/shipping-quote?district_code=${ADDRESS.district_code}&thana_code=${ADDRESS.thana_code}`, 'checkout_quote', cookie);
  const shipping = dig(json(quote), 'data', 'amount');
  step(quote, 'checkout_quote', { 'delivery quoted': (r) => r.status === 200 && Number.isInteger(shipping) });

  // 4. Actions saveCheckoutContact and requestCheckoutOtp, as the form sends them once the phone is filled in.
  const contact = api('PUT', shop.host, '/storefront/cart/contact', { ip, cart, body: { phone, name: NAME }, name: 'api_cart_contact' });
  step(contact, 'api_cart_contact', { 'contact saved': (r) => r.status === 204 });
  const otp = api('POST', shop.host, '/storefront/checkout/otp', { ip, cart, body: { phone }, name: 'api_checkout_otp' });
  const required = dig(json(otp), 'data', 'required');
  // `required: true` means the shop asks new numbers for a code. load:seed must turn that rule off with the store's own
  // setting (PHASE-8-8 `otp_enabled`); a script that got past it any other way would test a checkout no shopper sees.
  step(otp, 'api_checkout_otp', { 'shop needs no phone code': (r) => r.status === 200 && required === false });

  // 5. Action placeOrder. The total is what the form shows: the cart's estimated total plus the delivery quote.
  const body = {
    contact: { name: NAME, phone, email: null },
    shipping_address: { ...ADDRESS, area: null, address_line: 'House 1, Road 1, Load test', landmark: null, label: null },
    payment_method: 'cod',
    customer_note: null,
    expected_total_amount: estimated + shipping,
  };
  const key = idempotencyKey(runId, i);
  const place = (name) => api('POST', shop.host, '/storefront/checkout', { ip, cart, idempotencyKey: key, body, name });
  const placed = place('api_checkout');
  const placedBody = json(placed);
  const number = dig(placedBody, 'data', 'order', 'number');
  const orderToken = dig(placedBody, 'data', 'confirmation_token');
  // Counted before the checks below, so a malformed answer can't hide an order that exists.
  const fresh = placed.status === 201 && placed.headers['Idempotent-Replayed'] === undefined;
  if (fresh) {
    ordersCreated.add(1);
    unitsSold.add(quantity);
  }
  step(placed, 'api_checkout', {
    'order created, not replayed': () => fresh,
    'order has a number and token': () => typeof number === 'string' && typeof orderToken === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(orderToken),
    'total matches the form': () => dig(placedBody, 'data', 'order', 'total_amount') === body.expected_total_amount,
    'cash on delivery, no payment step': () => dig(placedBody, 'data', 'payment') === null,
  });

  // 6. Thank-you page from the sp_order cookie the action sets.
  step(page('/checkout/thank-you', 'checkout_thank_you', `sp_order=${orderToken}`), 'checkout_thank_you', {
    'thank-you page shows the order': (r) => has(r, inHtml(number)),
  });

  // 7. A retry with the same key must return the same order; the database check proves there is still one row.
  if (i % REPLAY_EVERY === 0) {
    const again = place('api_checkout_replay');
    replays.add(1);
    step(again, 'api_checkout_replay', {
      'same key returns the same order': (r) =>
        r.status === 201 && r.headers['Idempotent-Replayed'] === 'true' && dig(json(r), 'data', 'order', 'number') === number,
    });
  }
}
