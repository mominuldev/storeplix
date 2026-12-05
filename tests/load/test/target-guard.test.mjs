// Target guard unit tests (PHASE-9C §5.2, S386). Plain `node --test`, no k6 and no npm dependency:
//   docker run --rm --network none -v "$PWD/tests/load":/load:ro -w /load node:24.22.3-alpine@sha256:… node --test test/
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  LOAD_SERVICES,
  TargetRefused,
  assertAllowedRedirect,
  assertAllowedTarget,
  assertShopHost,
  isForbiddenHost,
  parseAllowedHost,
} from '../lib/target-guard.js';

const refused = (fn, why) => assert.throws(fn, (e) => e instanceof TargetRefused, why);

describe('allowed targets', () => {
  it('accepts localhost and *.localhost on any port, http and https', () => {
    assert.equal(assertAllowedTarget('http://localhost:3020').origin, 'http://localhost:3020');
    assert.equal(assertAllowedTarget('http://localhost').port, 80);
    assert.equal(assertAllowedTarget('https://localhost').port, 443);
    assert.equal(assertAllowedTarget('http://load-01.localhost:3021/products/x?y=1').host, 'load-01.localhost');
    assert.equal(assertAllowedTarget('http://api.load.localhost:8010').host, 'api.load.localhost');
  });

  it('accepts the load profile service names', () => {
    assert.ok(LOAD_SERVICES.length > 0);
    for (const s of LOAD_SERVICES) {
      assert.ok(/^[a-z0-9-]+$/.test(s), `${s} is a single DNS label`);
      assert.equal(assertAllowedTarget(`http://${s}:3000`).host, s);
    }
  });

  it('normalises upper case instead of being fooled by it', () => {
    assert.equal(assertAllowedTarget('HTTP://LOCALHOST:3020').origin, 'http://localhost:3020');
    assert.equal(assertAllowedTarget('http://Load-01.LocalHost:3020').host, 'load-01.localhost');
  });

  it('accepts exactly LOAD_ALLOWED_HOST, and only on its port', () => {
    assert.equal(assertAllowedTarget('https://staging-load.example.net', 'staging-load.example.net').host, 'staging-load.example.net');
    assert.equal(assertAllowedTarget('http://10.0.0.5:8080', '10.0.0.5:8080').port, 8080);
    assert.equal(assertAllowedTarget('http://STAGING.example.net:8080', 'staging.example.net:8080').host, 'staging.example.net');
    refused(() => assertAllowedTarget('https://staging-load.example.net:8443', 'staging-load.example.net'), 'other port than the default');
    refused(() => assertAllowedTarget('http://10.0.0.5:8081', '10.0.0.5:8080'), 'other port');
    refused(() => assertAllowedTarget('http://10.0.0.5', '10.0.0.5:8080'), 'default port when a port is named');
    refused(() => assertAllowedTarget('https://x.staging-load.example.net', 'staging-load.example.net'), 'subdomain of the allowed host');
    refused(() => assertAllowedTarget('https://staging-load.example.net.evil.com', 'staging-load.example.net'), 'suffix on the allowed host');
    refused(() => assertAllowedTarget('https://example.net', 'staging-load.example.net'), 'parent of the allowed host');
  });
});

describe('refused targets', () => {
  it('refuses any other host', () => {
    refused(() => assertAllowedTarget('http://example.com'));
    refused(() => assertAllowedTarget('http://127.0.0.1:3020'), 'loopback IP is not on the list (use localhost)');
    refused(() => assertAllowedTarget('http://10.0.0.5:8080'), 'private IP without LOAD_ALLOWED_HOST');
    refused(() => assertAllowedTarget('http://2130706433:3020'), 'decimal IP');
  });

  it('refuses userinfo tricks', () => {
    refused(() => assertAllowedTarget('http://localhost@evil.com'), 'localhost as userinfo');
    refused(() => assertAllowedTarget('http://localhost:3020@evil.com/'), 'localhost:port as userinfo');
    refused(() => assertAllowedTarget('http://user:pass@localhost:3020'), 'userinfo on an allowed host');
    refused(() => assertAllowedTarget('http://evil.com@localhost'), 'userinfo before localhost');
    refused(() => assertAllowedTarget('http://localhost%40evil.com'), 'encoded @');
    refused(() => assertAllowedTarget('http://localhost\\@evil.com'), 'backslash');
    refused(() => assertAllowedTarget('http://evil.com\\.localhost'), 'backslash before .localhost');
  });

  it('refuses suffix and prefix tricks', () => {
    refused(() => assertAllowedTarget('http://localhost.evil.com'), 'localhost.evil.com');
    refused(() => assertAllowedTarget('http://load-01.localhost.evil.com:3020'));
    refused(() => assertAllowedTarget('http://evillocalhost'), 'no dot before localhost');
    refused(() => assertAllowedTarget('http://evil.com#.localhost'), 'fragment that looks like a suffix');
    refused(() => assertAllowedTarget('http://evil.com/.localhost'), 'path that looks like a suffix');
    refused(() => assertAllowedTarget('http://evil.com?.localhost'), 'query that looks like a suffix');
    refused(() => assertAllowedTarget('http://localhost:3020.evil.com'), 'port that hides a host');
    refused(() => assertAllowedTarget(`http://${LOAD_SERVICES[0]}.evil.com`), 'service name as a prefix');
  });

  it('refuses trailing dots', () => {
    refused(() => assertAllowedTarget('http://localhost.:3020'));
    refused(() => assertAllowedTarget('http://load-01.localhost.'));
    refused(() => assertAllowedTarget('http://staging.example.net.', 'staging.example.net'));
    refused(() => parseAllowedHost('staging.example.net.'));
  });

  it('refuses IPv6 literals, including loopback', () => {
    refused(() => assertAllowedTarget('http://[::1]:3020'));
    refused(() => assertAllowedTarget('http://[::ffff:127.0.0.1]'));
    refused(() => assertAllowedTarget('http://::1:3020'));
    refused(() => parseAllowedHost('[::1]:3020'));
    refused(() => parseAllowedHost('::1'));
  });

  it('refuses bad ports and schemes', () => {
    refused(() => assertAllowedTarget('http://localhost:0'));
    refused(() => assertAllowedTarget('http://localhost:65536'));
    refused(() => assertAllowedTarget('http://localhost:03020'), 'leading zero');
    refused(() => assertAllowedTarget('http://localhost:'), 'empty port');
    refused(() => assertAllowedTarget('http://localhost:80:80'));
    refused(() => assertAllowedTarget('ftp://localhost'));
    refused(() => assertAllowedTarget('ws://localhost:3020'));
    refused(() => assertAllowedTarget('//localhost:3020'), 'scheme-relative');
    refused(() => assertAllowedTarget('localhost:3020'), 'no scheme');
  });

  it('refuses spaces, control and non-ASCII characters', () => {
    refused(() => assertAllowedTarget('http://localhost :3020'));
    refused(() => assertAllowedTarget(' http://localhost:3020'));
    refused(() => assertAllowedTarget('http://localhost:3020\n'));
    refused(() => assertAllowedTarget('http://localhost\t.evil.com'));
    refused(() => assertAllowedTarget('http://lоcalhost:3020'), 'Cyrillic o');
    refused(() => assertAllowedTarget('http://localhost。evil.com'), 'ideographic full stop');
    refused(() => assertAllowedTarget(''));
    refused(() => assertAllowedTarget(undefined));
  });

  it('refuses a LOAD_ALLOWED_HOST that is not one exact host', () => {
    refused(() => parseAllowedHost('*.example.net'));
    refused(() => parseAllowedHost('a.example.net,b.example.net'));
    refused(() => parseAllowedHost('https://a.example.net'));
    refused(() => parseAllowedHost('a.example.net/path'));
    refused(() => parseAllowedHost('user@a.example.net'));
    refused(() => parseAllowedHost('a.example.net:0'));
    assert.equal(parseAllowedHost(''), null);
    assert.equal(parseAllowedHost(undefined), null);
  });
});

describe('storeplix.com is always refused', () => {
  const names = ['storeplix.com', 'www.storeplix.com', 'shop.storeplix.com', 'a.b.storeplix.com', 'STOREPLIX.COM', 'Api.StorePlix.Com',
    'storeplix.com.', 'shop.storeplix.com..'];

  it('even when LOAD_ALLOWED_HOST names it', () => {
    for (const n of names) {
      assert.ok(isForbiddenHost(n), n);
      refused(() => parseAllowedHost(n.replace(/\.+$/, '')), `LOAD_ALLOWED_HOST=${n}`);
      refused(() => parseAllowedHost(`${n.replace(/\.+$/, '')}:443`), `LOAD_ALLOWED_HOST=${n}:443`);
      refused(() => assertAllowedTarget(`https://${n}`), n);
    }
    refused(() => assertAllowedTarget('https://shop.storeplix.com', 'shop.storeplix.com'));
    refused(() => assertAllowedTarget('https://storeplix.com:8443', 'storeplix.com:8443'));
    refused(() => assertAllowedRedirect('http://localhost:3020/', 'https://shop.storeplix.com/', 'shop.storeplix.com'));
  });

  it('does not catch look-alikes that are merely unlisted', () => {
    assert.equal(isForbiddenHost('notstoreplix.com'), false);
    assert.equal(isForbiddenHost('storeplix.com.example.net'), false);
    refused(() => assertAllowedTarget('https://notstoreplix.com'), 'still not allowed');
  });
});

describe('redirects', () => {
  const from = 'http://localhost:3020/products/x';

  it('allows a relative or same-stack Location', () => {
    assert.equal(assertAllowedRedirect(from, '/cart').origin, 'http://localhost:3020');
    assert.equal(assertAllowedRedirect(from, 'cart').origin, 'http://localhost:3020');
    assert.equal(assertAllowedRedirect(from, 'http://load-02.localhost:3021/').host, 'load-02.localhost');
  });

  it('refuses a Location off the stack', () => {
    refused(() => assertAllowedRedirect(from, 'https://evil.com/'));
    refused(() => assertAllowedRedirect(from, '//evil.com/x'), 'scheme-relative');
    refused(() => assertAllowedRedirect(from, 'http://localhost@evil.com/'));
    refused(() => assertAllowedRedirect(from, 'http://localhost.evil.com/'));
    refused(() => assertAllowedRedirect(from, '/\\evil.com'), 'backslash path that browsers read as //');
    refused(() => assertAllowedRedirect(from, 'javascript:alert(1)'));
    refused(() => assertAllowedRedirect(from, ''));
    refused(() => assertAllowedRedirect(from, 'https://staging.example.net/'), 'LOAD_ALLOWED_HOST not set');
  });

  it('refuses when the original URL itself was not allowed', () => {
    refused(() => assertAllowedRedirect('http://evil.com/', '/cart'));
  });
});

describe('shop hosts', () => {
  it('only the seeder hosts load-01 … load-99', () => {
    assert.equal(assertShopHost('load-01.localhost'), 'load-01.localhost');
    assert.equal(assertShopHost('load-20.localhost'), 'load-20.localhost');
    for (const h of ['load-00.localhost', 'load-1.localhost', 'load-100.localhost', 'demo.localhost', 'LOAD-01.localhost',
      'load-01.localhost.', 'load-01.storeplix.com', 'load-01.localhost.evil.com', 'x.load-01.localhost', '']) {
      refused(() => assertShopHost(h), h);
    }
  });
});

describe('messages', () => {
  it('never repeat the URL (it could hold credentials)', () => {
    try {
      assertAllowedTarget('http://secretuser:secretpass@evil.com');
      assert.fail('not refused');
    } catch (e) {
      assert.ok(!/secret/.test(e.message), e.message);
    }
  });
});
