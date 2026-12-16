// Redirect URI classification (lib/sources/entra/classify.ts): deterministic rules, same answer for the same text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { displayHost, hostEnv, hostKind, parseRedirect } from '../lib/sources/entra/classify.ts';

test('hostKind: front door, platform default names (preview), custom domains, everything else', () => {
  const k = (u: string): string => hostKind(u);
  assert.equal(k('https://shop-abc123.z01.azurefd.net/auth/callback'), 'front-door');
  assert.equal(k('https://app.acme-retail.example/auth/callback'), 'custom-domain');
  assert.equal(k('https://lively-sea-0a1.2.azurestaticapps.net/cb'), 'preview');
  assert.equal(k('https://acme-api-staging.azurewebsites.net/cb'), 'preview');
  assert.equal(k('http://localhost:5173/auth/callback'), 'other');
  assert.equal(k('http://127.0.0.1:3000/cb'), 'other');
  assert.equal(k('https://10.1.2.3/cb'), 'other');
  assert.equal(k('msauth://acme.acme-retail/callback'), 'other');
  assert.equal(k('not a uri'), 'other');
});

test('hostEnv: localhost, other, dev words, qa words, platform names, prod by elimination, in that order', () => {
  const e = (u: string): string => hostEnv(u);
  assert.equal(e('http://localhost:5173/x'), 'localhost');
  assert.equal(e('https://app.localhost/x'), 'localhost');
  assert.equal(e('http://127.0.0.1/x'), 'localhost');
  assert.equal(e('msauth://acme.acme-retail/callback'), 'other');
  assert.equal(e('https://10.0.0.4/x'), 'other');
  assert.equal(e('https://dev.acme.example/x'), 'dev');
  assert.equal(e('https://app-dev.acme.example/x'), 'dev');
  assert.equal(e('https://app.acme-retail-test.example/x'), 'qa');
  assert.equal(e('https://uat.acme.example/x'), 'qa');
  assert.equal(e('https://dev-test.acme.example/x'), 'dev');
  assert.equal(e('https://acme-web.azurestaticapps.net/x'), 'other');
  assert.equal(e('https://acme-web-qa.azurestaticapps.net/x'), 'qa');
  assert.equal(e('https://app.acme-retail.example/x'), 'prod');
  assert.equal(e('::bad'), 'other');
  // a word inside a longer label is not a marker
  assert.equal(e('https://testimonials.acme.example/x'), 'prod');
  assert.equal(e('https://developers.acme.example/x'), 'prod');
});

test('displayHost and parseRedirect: host with a port, custom scheme host, unparsable text cut at 80', () => {
  assert.equal(displayHost('http://localhost:5173/auth/callback'), 'localhost:5173');
  assert.equal(displayHost('https://app.acme.example/x'), 'app.acme.example');
  assert.equal(displayHost('msauth://acme.acme-retail/callback'), 'acme.acme-retail');
  assert.equal(displayHost('x'.repeat(200)).length, 80);
  assert.equal(parseRedirect('nope'), null);
  assert.deepEqual(parseRedirect('https://A.Example:8443/p'), { scheme: 'https', host: 'a.example', port: '8443', web: true });
  assert.equal(parseRedirect('http://[::1]:80/x')?.host, '::1');
});
