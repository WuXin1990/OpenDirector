import assert from 'node:assert/strict';
import test from 'node:test';
import { createSkillCenterProxy } from '../src/skill-center-proxy.mjs';

function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, options = {}) => {
    calls.push({ url, options });
    const { status, body } = handler(url, options);
    return { status, json: async () => body };
  };
  return { impl, calls };
}

test('allowlisted catalog call forwards to admin backend without token', async () => {
  const { impl, calls } = fakeFetch(() => ({ status: 200, body: { suites: [], allPriceYuan: 399 } }));
  const proxy = createSkillCenterProxy({ fetchImpl: impl, resolveSavedKey: async () => '' });
  const result = await proxy.request({ method: 'GET', path: '/api/suites' });
  assert.equal(result.status, 200);
  assert.equal(calls[0].url, 'https://xinge-admin.wuxin860960.workers.dev/api/suites');
  assert.equal(calls[0].options.headers.Authorization, undefined);
});

test('non-allowlisted path and wrong query are rejected locally', async () => {
  const { impl, calls } = fakeFetch(() => ({ status: 200, body: {} }));
  const proxy = createSkillCenterProxy({ fetchImpl: impl, resolveSavedKey: async () => '' });
  assert.equal((await proxy.request({ method: 'GET', path: '/admin/stats' })).status, 400);
  assert.equal((await proxy.request({ method: 'GET', path: '/api/announcements?app=film' })).status, 400);
  assert.equal((await proxy.request({ method: 'DELETE', path: '/api/me' })).status, 400);
  assert.equal(calls.length, 0);
});

test('token rides in Authorization header', async () => {
  const { impl, calls } = fakeFetch(() => ({ status: 200, body: { entitlements: [], all: false } }));
  const proxy = createSkillCenterProxy({ fetchImpl: impl, resolveSavedKey: async () => '' });
  await proxy.request({ method: 'GET', path: '/api/entitlements', token: 'tok123' });
  assert.equal(calls[0].options.headers.Authorization, 'Bearer tok123');
});

test('run injects saved key in main process when renderer sends none', async () => {
  const { impl, calls } = fakeFetch(() => ({ status: 201, body: { id: 'run_1', status: 'succeeded' } }));
  const proxy = createSkillCenterProxy({ fetchImpl: impl, resolveSavedKey: async () => 'sk-saved' });
  const result = await proxy.request({
    method: 'POST', path: '/api/skills/short-drama/runs', token: 'tok',
    body: { input: { text: '灵感', suiteId: 'base' } },
  });
  assert.equal(result.status, 201);
  assert.equal(JSON.parse(calls[0].options.body).input.apiKey, 'sk-saved');
});

test('run without any key fails before network', async () => {
  const { impl, calls } = fakeFetch(() => ({ status: 201, body: {} }));
  const proxy = createSkillCenterProxy({ fetchImpl: impl, resolveSavedKey: async () => '' });
  const result = await proxy.request({
    method: 'POST', path: '/api/skills/short-drama/runs', token: 'tok',
    body: { input: { text: '灵感', suiteId: 'base' } },
  });
  assert.equal(result.status, 400);
  assert.equal(result.body.error.code, 'api_key_required');
  assert.equal(calls.length, 0);
});

test('network failure surfaces concrete detail for diagnosis', async () => {
  const impl = async () => {
    const error = new Error('net::ERR_PROXY_CONNECTION_FAILED');
    error.cause = { code: 'ERR_PROXY_CONNECTION_FAILED' };
    throw error;
  };
  const proxy = createSkillCenterProxy({ fetchImpl: impl, resolveSavedKey: async () => '' });
  const result = await proxy.request({ method: 'GET', path: '/api/suites' });
  assert.equal(result.status, 502);
  assert.equal(result.body.error.code, 'network');
  assert.match(result.body.error.message, /ERR_PROXY_CONNECTION_FAILED/);
});

test('channel failover: dead system-proxy falls to direct and is remembered', async () => {
  const remembered = [];
  const proxy = createSkillCenterProxy({
    channels: [
      { name: 'system-proxy:base', base: 'https://a.example', fetchImpl: async () => { throw new Error('proxy dead'); } },
      { name: 'direct:base', base: 'https://a.example', fetchImpl: async () => ({ status: 200, json: async () => ({ suites: [] }) }) },
    ],
    resolveSavedKey: async () => '',
    onChannelSuccess: name => remembered.push(name),
  });
  const result = await proxy.request({ method: 'GET', path: '/api/suites' });
  assert.equal(result.status, 200);
  assert.deepEqual(remembered, ['direct:base']);
});

test('all channels dead: error names every channel tried', async () => {
  const proxy = createSkillCenterProxy({
    channels: [
      { name: 'system-proxy:base', base: 'https://a.example', fetchImpl: async () => { throw new Error('ERR_PROXY'); } },
      { name: 'direct:base', base: 'https://a.example', fetchImpl: async () => { throw new Error('ERR_BLOCKED'); } },
    ],
    resolveSavedKey: async () => '',
  });
  const result = await proxy.request({ method: 'GET', path: '/api/suites' });
  assert.equal(result.status, 502);
  assert.match(result.body.error.message, /system-proxy:base: ERR_PROXY/);
  assert.match(result.body.error.message, /direct:base: ERR_BLOCKED/);
});
