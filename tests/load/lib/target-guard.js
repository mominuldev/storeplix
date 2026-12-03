/**
 * Target guard (PHASE-9C §5.2, P9C-10, S386). A load test is a DoS when it points at the wrong host, so every URL a
 * script touches goes through this file. Pure: no k6 and no Node imports, so k6 and `node --test` run the same code.
 *
 * k6 has no WHATWG `URL`, and two URL parsers that disagree are how these guards get bypassed. So this file does not
 * try to be a lenient parser: anything it is not sure about (userinfo, `%`, backslashes, spaces, control characters,
 * non-ASCII, trailing dots, empty ports, IPv6 literals) is refused. Refusing a valid URL costs a typo fix; accepting a
 * bad one costs an outage.
 *
 * Allowed: `localhost`, `*.localhost` and the load profile's service names (any port), or a host that equals
 * LOAD_ALLOWED_HOST exactly (and its port). `storeplix.com` and every name under it are refused before any of those
 * are looked at, so LOAD_ALLOWED_HOST can never name them.
 */

/**
 * Compose service names in the `loadtest` profile (docker-compose.yml, PHASE-9C §5.3). Single labels only: no public
 * DNS name can match one. Keep in step with docker-compose.yml.
 */
export const LOAD_SERVICES = Object.freeze(['storefront-load-a', 'storefront-load-b', 'nginx-load']);

/**
 * k6 `hosts` option: `localhost` and `*.localhost` always resolve to loopback, whatever the container's resolver does
 * with them (RFC 6761 asks resolvers to do this; not all do).
 */
export const PINNED_HOSTS = Object.freeze({ localhost: '127.0.0.1', '*.localhost': '127.0.0.1' });

const FORBIDDEN_DOMAIN = 'storeplix.com';
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// The whole URL: printable ASCII only, and no backslash (browsers and some clients read `\` as `/`).
const SAFE_URL = /^[\x21-\x5b\x5d-\x7e]{1,2048}$/;
// Authority characters are limited on purpose: `@` (userinfo), `[`/`]` (IPv6), `%` and `,` never match.
const URL_SHAPE = /^(https?):\/\/([A-Za-z0-9.:-]+)((?:[/?#].*)?)$/i;

export class TargetRefused extends Error {
  constructor(reason) {
    super(`Load target refused: ${reason}`);
    this.name = 'TargetRefused';
  }
}

/** True for storeplix.com and any name under it, in any case and with any number of trailing dots. */
export function isForbiddenHost(host) {
  const h = String(host).toLowerCase().replace(/\.+$/, '');
  return h === FORBIDDEN_DOMAIN || h.endsWith(`.${FORBIDDEN_DOMAIN}`);
}

/** `host` or `host:port` → `{ host, port }` (lower case, port null when absent). Throws on anything else. */
function parseAuthority(authority, what) {
  const parts = authority.split(':');
  if (parts.length > 2) throw new TargetRefused(`${what} is an IPv6 address or has more than one ":"`);
  const host = parts[0].toLowerCase();
  if (host === '') throw new TargetRefused(`${what} has no host`);
  if (isForbiddenHost(host)) throw new TargetRefused(`${FORBIDDEN_DOMAIN} and its subdomains are never a load target`);
  if (host.endsWith('.')) throw new TargetRefused(`${what} host ends with a dot`);
  if (host.length > 253 || !host.split('.').every((label) => LABEL.test(label))) {
    throw new TargetRefused(`${what} host is not a plain DNS name`);
  }
  let port = null;
  if (parts.length === 2) {
    if (!/^[1-9]\d{0,4}$/.test(parts[1]) || Number(parts[1]) > 65535) throw new TargetRefused(`${what} port is not valid`);
    port = Number(parts[1]);
  }
  return { host, port };
}

/**
 * LOAD_ALLOWED_HOST: one exact `host` or `host:port`, or empty. No scheme, path, wildcard or list. Without a port it
 * means the scheme's default port only.
 */
export function parseAllowedHost(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !/^[A-Za-z0-9.:-]+$/.test(raw)) {
    throw new TargetRefused('LOAD_ALLOWED_HOST must be one exact host or host:port');
  }
  return parseAuthority(raw, 'LOAD_ALLOWED_HOST');
}

/** `localhost`, `*.localhost` or a load profile service name. */
export function isLocalTarget(host) {
  return host === 'localhost' || host.endsWith('.localhost') || LOAD_SERVICES.indexOf(host) !== -1;
}

/**
 * Checks one absolute http(s) URL. Returns `{ scheme, host, port, origin, rest }` or throws TargetRefused. Messages
 * never repeat the URL, because it could carry userinfo.
 */
export function assertAllowedTarget(rawUrl, allowedHost = '') {
  const allowed = parseAllowedHost(allowedHost);
  if (typeof rawUrl !== 'string' || rawUrl === '') throw new TargetRefused('the URL is missing');
  if (!SAFE_URL.test(rawUrl)) throw new TargetRefused('the URL has spaces, control, non-ASCII or backslash characters');
  const match = URL_SHAPE.exec(rawUrl);
  if (match === null) {
    throw new TargetRefused('not a plain http(s)://host[:port] URL (userinfo, IPv6 and escapes are not accepted)');
  }
  const scheme = match[1].toLowerCase();
  const { host, port } = parseAuthority(match[2], 'the URL');
  const defaultPort = scheme === 'https' ? 443 : 80;
  const effective = port === null ? defaultPort : port;

  const named = allowed !== null && host === allowed.host && effective === (allowed.port === null ? defaultPort : allowed.port);
  if (!isLocalTarget(host) && !named) {
    throw new TargetRefused('the host is not localhost, *.localhost, a load profile service or LOAD_ALLOWED_HOST');
  }

  return { scheme, host, port: effective, origin: `${scheme}://${host}:${effective}`, rest: match[3] };
}

/**
 * Where a redirect would go. The scripts never follow redirects (`redirects: 0`); this only decides whether a 3xx is an
 * ordinary failure or a pointer off the stack, which aborts the run. Throws TargetRefused when the target is refused.
 */
export function assertAllowedRedirect(fromUrl, location, allowedHost = '') {
  const from = assertAllowedTarget(fromUrl, allowedHost);
  if (typeof location !== 'string' || location === '') throw new TargetRefused('the redirect has no Location');
  if (!SAFE_URL.test(location)) throw new TargetRefused('the redirect has spaces, control, non-ASCII or backslash characters');
  if (location.startsWith('//')) return assertAllowedTarget(`${from.scheme}:${location}`, allowedHost);
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(location)) return assertAllowedTarget(location, allowedHost);
  const path = location.startsWith('/') ? location : `/${location}`;
  return assertAllowedTarget(`${from.origin}${path}`, allowedHost);
}

/**
 * The shop host sent as `Host` / `X-Storefront-Host`. Only the seeder's own names (`load-01.localhost` …
 * `load-99.localhost`) are accepted, so a script can't point at a real shop on an allowed server.
 */
export function assertShopHost(host) {
  if (typeof host !== 'string' || !/^load-(?:0[1-9]|[1-9]\d)\.localhost$/.test(host)) {
    throw new TargetRefused('a shop host must be load-NN.localhost (load:seed)');
  }
  return host;
}
