import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forgetHandle, rememberHandle } from '../src/rules/addresses.js';
import { createApi } from '../src/rules/api.js';
import { isProfileUrl, isProjectUrl, permanentProfileUrl, permanentProjectUrl, profileUrl, projectUrl } from '../src/pageUrls.js';

const DID = 'did:plc:abcdefghijklmnopqrstuvwx';
const OTHER = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
const KEY = '3mwcj3b6uak4a';
const ENCODED = encodeURIComponent(DID);

test('page links use the DID when no handle is known', () => {
  assert.equal(projectUrl(DID, KEY), `https://app.itfti.org/project/${ENCODED}/${KEY}`);
  assert.equal(profileUrl(DID), `https://app.itfti.org/profile/${ENCODED}`);
  // An unverified or malformed handle is no address.
  for (const handle of ['handle.invalid', '', 'not a handle', DID, undefined]) {
    assert.equal(projectUrl(DID, KEY, handle), `https://app.itfti.org/project/${ENCODED}/${KEY}`, String(handle));
  }
});

test('page links use a handle the caller holds, in its address form', () => {
  assert.equal(projectUrl(DID, KEY, 'Citizen-Infra.org'), `https://app.itfti.org/project/citizen-infra.org/${KEY}`);
  assert.equal(profileUrl(DID, '@citizen-infra.org'), 'https://app.itfti.org/profile/citizen-infra.org');
});

test('a handle the vendored API verified comes first, and is dropped when the account no longer shows one', async () => {
  const replies = { [DID]: 'fresh.example.test', [OTHER]: 'handle.invalid' };
  const api = createApi(async (url) => {
    const actor = new URL(url).searchParams.get('actor');
    return { ok: true, status: 200, json: async () => ({ did: actor, handle: replies[actor] }) };
  });
  await api.readIdentity(DID);
  assert.equal(projectUrl(DID, KEY), `https://app.itfti.org/project/fresh.example.test/${KEY}`);
  assert.equal(projectUrl(DID, KEY, 'old.example.test'), `https://app.itfti.org/project/fresh.example.test/${KEY}`);
  assert.equal(profileUrl(DID), 'https://app.itfti.org/profile/fresh.example.test');
  rememberHandle(OTHER, 'other.example.test');
  await api.readIdentity(OTHER);
  assert.equal(profileUrl(OTHER), `https://app.itfti.org/profile/${encodeURIComponent(OTHER)}`);
  forgetHandle(DID);
});

test('permanent links always use the DID', () => {
  rememberHandle(DID, 'known.example.test');
  try {
    assert.equal(permanentProjectUrl(DID, KEY), `https://app.itfti.org/project/${ENCODED}/${KEY}`);
    assert.equal(permanentProfileUrl(DID), `https://app.itfti.org/profile/${ENCODED}`);
  } finally {
    forgetHandle(DID);
  }
});

test('page address checks accept both forms and nothing else', () => {
  assert.ok(isProjectUrl(projectUrl(DID, KEY)));
  assert.ok(isProjectUrl(projectUrl(DID, KEY, 'citizen-infra.org')));
  assert.ok(isProfileUrl(profileUrl(DID)));
  assert.ok(isProfileUrl(profileUrl(DID, 'citizen-infra.org')));
  for (const url of [`https://app.itfti.org/project/a.example/${KEY}?x=1`, `https://app.itfti.org/project/a.example/${KEY}/toc/t1`,
    'https://app.itfti.org/project/a.example', 'https://app.itfti.org.example/project/a.example/k', 'javascript:alert(1)', null]) {
    assert.equal(isProjectUrl(url), false, String(url));
  }
  assert.equal(isProfileUrl('https://app.itfti.org/profile/a.example/x'), false);
  assert.equal(isProfileUrl(projectUrl(DID, KEY)), false);
});
