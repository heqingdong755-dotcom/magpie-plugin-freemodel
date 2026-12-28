import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

// Arcabox, Wuxiankeneng and Melon API were merged in from a separate plugin
// package. These tests keep their panel/session contracts intact while they
// share the Xingchi provider core.
const directory = process.env.MAGPIE_PLUGIN_UNDER_TEST ?? fileURLToPath(new URL('../', import.meta.url));
const plugins = await import(pathToFileURL(join(directory, 'index.mjs')).href);
const { _internal } = plugins;
const sites = (await import(pathToFileURL(join(directory, 'sites.mjs')).href)).SITES;
const nativeFetch = globalThis.fetch;

const ARCA = 'https://arcabox.org';
const WUXIAN = 'https://api.wuxiankeneng.top';
const MELON = 'https://api.melon.su';

function workspace(name) {
  return { directory: join(tmpdir(), `magpie-merged-${name}`) };
}

async function stub(t, handler) {
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const headers = Object.fromEntries(request.headers);
    const body = request.body ? await request.text() : '';
    calls.push({ method: request.method, path: url.pathname, search: url.search, origin: url.origin, headers, body });
    return handler({ url, method: request.method, headers, body, index: calls.length - 1 });
  };
  t.after(() => { globalThis.fetch = nativeFetch; });
  return calls;
}

const panel = (data, extra = {}) => Response.json({ code: 0, message: 'success', data, ...extra });

test('merged package keeps the standalone site table for the three new providers', () => {
  assert.equal(sites.arcabox.baseUrl, `${ARCA}/v1`);
  assert.equal(sites.arcabox.panelSite, ARCA);
  assert.equal(sites.arcabox.checkin.style, 'arcabox-points');
  assert.equal(sites.arcabox.checkin.statusPath, '/api/v1/user/points');
  assert.equal(sites.wuxiankeneng.baseUrl, `${WUXIAN}/v1`);
  assert.equal(sites.wuxiankeneng.checkin.statusPath, '/api/v1/user/daily-checkin');
  assert.equal(sites.wuxiankeneng.checkin.claimPath, '/api/v1/user/daily-checkin');
  assert.equal(sites.wuxiankeneng.panelTimeoutMs, 30000);
  assert.equal(sites.melon.baseUrl, `${MELON}/v1`);
  assert.equal(sites.melon.toolCall, true);
  assert.equal(sites.melon.checkin, undefined);
});

test('all fourteen merged suppliers expose their own Magpie provider', async () => {
  const factories = {
    xingchi: 'XingchiPlugin', chatflowsai: 'ChatflowsAIPlugin', omniai: 'OmniAIPlugin',
    apifuli: 'ApifuliPlugin', 'apikey-casa': 'ApikeyCasaPlugin', qingxiang: 'QingxiangPlugin',
    openminds: 'OpenMindsPlugin', freegg: 'FreeggPlugin', yonghe: 'YonghePlugin',
    jarvisai: 'JarvisAIPlugin', twelvezx: 'TwelveZXPlugin', arcabox: 'ArcaboxPlugin',
    wuxiankeneng: 'WuxiankenengPlugin', melon: 'MelonPlugin',
  };
  // FreeGG, JarvisAI and 12ZX ship as their own modules, so the shared site
  // table only holds the Xingchi-style gateways.
  const shared = Object.entries(factories).filter(([id]) => id !== 'freegg' && id !== 'jarvisai' && id !== 'twelvezx');
  assert.deepEqual(Object.values(sites).map(site => site.id).sort(), shared.map(([id]) => id).sort());
  for (const [id, name] of Object.entries(factories)) {
    assert.equal(typeof plugins[name], 'function', `${name} export is required`);
    const plugin = await plugins[name](workspace(`provider-${id}`), {});
    assert.equal(plugin.auth.provider, id, `${name} signs into ${id}`);
    const config = {};
    await plugin.config(config);
    assert.ok(config.provider[id]?.name, `${id} registers a provider entry`);
  }
});

test('panel requests to Arcabox and Wuxiankeneng carry the personal UI header only under /api/v1', async t => {
  const calls = await stub(t, () => Response.json({ code: 0, data: {} }));
  const { WuxiankenengPlugin, ArcaboxPlugin } = plugins;
  const wuxian = await WuxiankenengPlugin(workspace('ui-wuxian'), {});
  await wuxian.auth.usage(async () => ({ key: '', metadata: { accessToken: 'wuxian-panel' } }));
  const arcabox = await ArcaboxPlugin(workspace('ui-arcabox'), {});
  await arcabox.auth.usage(async () => ({ key: '', metadata: { accessToken: 'arcabox-panel' } }));
  const api = calls.filter(call => call.path.startsWith('/api/v1/'));
  assert.ok(api.length > 0);
  for (const call of api) assert.equal(call.headers['x-user-ui-request'], '1', `${call.origin}${call.path}`);
  const gateway = calls.filter(call => call.path === '/v1/usage');
  assert.equal(gateway.length, 0, 'token-only accounts never call the model gateway');
  for (const call of calls.filter(item => item.path === '/api/v1/auth/refresh')) {
    assert.equal(call.headers['x-user-ui-request'], undefined, 'session renewal is not a panel UI request');
  }
});

test('Wuxiankeneng web-token sign-in succeeds without an API key', async t => {
  const calls = await stub(t, ({ url }) => {
    if (url.pathname === '/api/v1/auth/me') return panel({ id: 1, email: 'wuxian@example.test', balance: 1 });
    return panel({ items: [], total: 0, page: 1, page_size: 100, pages: 1 });
  });
  const plugin = await plugins.WuxiankenengPlugin(workspace('wuxian-signin'), {});
  const method = plugin.auth.methods.find(item => item.label.includes('网页令牌'));
  const result = await method.authorize({ accessToken: 'wuxian-web-token', refreshToken: 'wuxian-refresh', apiKey: '' });
  assert.equal(result.type, 'success');
  assert.equal(result.key, '');
  assert.equal(result.accountId, 'wuxian@example.test');
  assert.equal(result.metadata.accessToken, 'wuxian-web-token');
  assert.equal(result.metadata.refreshToken, 'wuxian-refresh');
  assert.equal(result.metadata.site, 'wuxiankeneng');
  const me = calls.find(call => call.path === '/api/v1/auth/me');
  assert.equal(me.origin, WUXIAN);
  assert.equal(me.headers.authorization, 'Bearer wuxian-web-token');
  assert.equal(me.headers['x-user-ui-request'], '1');
  assert.equal(calls.some(call => call.method === 'POST'), false, 'sign-in must not create keys');
});

test('Wuxiankeneng token-only accounts list no models and skip the gateway', async t => {
  const calls = await stub(t, ({ url }) => {
    if (url.pathname === '/api/v1/user/daily-checkin') return panel({ state: 'available', amount_cents: 50, days_claimed: 0 });
    if (url.pathname === '/api/v1/user/profile') return panel({ balance: 1 });
    if (url.pathname === '/api/v1/subscriptions/summary') return panel({ active: 0, total: 0 });
    if (url.pathname === '/api/v1/subscriptions/active') return panel([]);
    if (url.pathname === '/api/v1/usage/dashboard/stats') return panel({ today_requests: 0, today_tokens: 0 });
    return Response.json({ error: 'unexpected' }, { status: 404 });
  });
  const plugin = await plugins.WuxiankenengPlugin(workspace('wuxian-token'), {});
  const config = {};
  await plugin.config(config);
  const auth = { key: '', metadata: { accessToken: 'wuxian-panel' } };
  const models = await plugin.provider.models(config.provider.wuxiankeneng, { auth });
  assert.deepEqual(models, {});
  const usage = await plugin.auth.usage(async () => auth);
  assert.equal(usage.balance, '1.00 USD');
  assert.ok(usage.windows.some(window => window.name === '每日签到' && window.display.includes('今日可签到')));
  assert.ok(usage.windows.some(window => window.name === '订阅'));
  assert.equal(calls.some(call => call.path === '/v1/usage' || call.path === '/v1/models'), false);
});

test('Wuxiankeneng check-in submits once and only trusts the website readback', async t => {
  let reads = 0;
  const calls = await stub(t, ({ method }) => {
    if (method === 'POST') return panel({ credited: 0.5 });
    reads += 1;
    return panel(reads === 1
      ? { state: 'available', amount_cents: 50, days_claimed: 0 }
      : { state: 'claimed', amount_cents: 50, days_claimed: 1 });
  });
  const plugin = await plugins.WuxiankenengPlugin(workspace('wuxian-checkin'), {});
  const result = await plugin.auth.checkin(async () => ({ key: '', metadata: { accessToken: 'wuxian-panel' } }), {}, {});
  assert.equal(result.outcome, 'claimed');
  assert.equal(result.streak, 1);
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
  assert.equal(calls.find(call => call.method === 'POST').body, '{}');
  assert.equal(calls.at(-1).method, 'GET');
});

test('Wuxiankeneng check-in reports a pending submission instead of claiming success', async t => {
  const calls = await stub(t, ({ method }) => (method === 'POST'
    ? Response.json({ code: 0, data: {} })
    : panel({ state: 'available', amount_cents: 50, days_claimed: 0 })));
  const plugin = await plugins.WuxiankenengPlugin(workspace('wuxian-pending'), {});
  const result = await plugin.auth.checkin(async () => ({ key: '', metadata: { accessToken: 'wuxian-panel' } }), {}, {});
  assert.equal(result.outcome, 'failed');
  assert.match(result.message, /确认|稍后/);
  assert.equal(calls.filter(call => call.method === 'POST').length, 1, 'never repeat an unconfirmed POST');
});

test('Wuxiankeneng check-in data requires a known website state', () => {
  const success = _internal.wuxiankenengCheckinData({ ok: true, json: true, code: 0,
    data: { state: 'available', amount_cents: 50, days_claimed: 2 } });
  assert.equal(success.valid, true);
  assert.equal(success.canCheckin, true);
  assert.equal(success.amount, 0.5);
  assert.equal(success.streak, 2);
  const unknown = _internal.wuxiankenengCheckinData({ ok: true, json: true, code: 0, data: { state: 'unknown' } });
  assert.equal(unknown.valid, false);
});

test('Arcabox web-token sign-in uses its own identity endpoint', async t => {
  const calls = await stub(t, ({ url }) => {
    if (url.pathname === '/api/v1/auth/me') return panel({ id: 6350, email: 'arca@example.test' });
    return Response.json({ error: 'unexpected' }, { status: 404 });
  });
  const plugin = await plugins.ArcaboxPlugin(workspace('arca-signin'), {});
  const method = plugin.auth.methods.find(item => item.label.includes('网页令牌'));
  const result = await method.authorize({ accessToken: 'arca-web-token', refreshToken: '', apiKey: 'sk-arca' });
  assert.equal(result.type, 'success');
  assert.equal(result.key, 'sk-arca');
  assert.equal(result.accountId, 'arca@example.test');
  assert.equal(result.metadata.site, 'arcabox');
  assert.equal(calls[0].origin, ARCA);
  assert.equal(calls[0].path, '/api/v1/auth/me');
  assert.equal(calls[0].headers['x-user-ui-request'], '1');
});

test('Arcabox balance check-in only submits when the website says eligible', async t => {
  const calls = await stub(t, ({ url }) => url.pathname === '/api/v1/user/points'
    ? panel({ balance: 100, enabled: true, checkin: { enabled: false, today_reward: 0 } })
    : panel({ enabled: true, eligible: false, checked_in: false, recharge_required: 5, qualifying_recharge: 0, next_min: 0.02 }));
  const plugin = await plugins.ArcaboxPlugin(workspace('arca-ineligible'), {});
  const result = await plugin.auth.checkin(async () => ({ key: 'sk-arca', metadata: { accessToken: 'arca-panel' } }), {}, {});
  assert.equal(result.outcome, 'ineligible');
  assert.equal(calls.filter(call => call.method === 'POST').length, 0);
  assert.equal(calls.filter(call => call.method === 'GET').length, 2,
    'both check-in states are read even when balance eligibility is false');
});

test('Arcabox balance check-in confirms the reward by reading the state back', async t => {
  let reads = 0;
  const calls = await stub(t, ({ url, method }) => {
    if (url.pathname === '/api/v1/user/points') {
      return panel({ balance: 100, enabled: true, checkin: { enabled: false, today_reward: 0 } });
    }
    if (method === 'POST') return panel({});
    reads += 1;
    return panel(reads === 1
      ? { enabled: true, eligible: true, checked_in: false, next_min: 0.02 }
      : { enabled: true, eligible: false, checked_in: true, today_reward: 0.02, next_min: 0.02 });
  });
  const plugin = await plugins.ArcaboxPlugin(workspace('arca-claim'), {});
  const result = await plugin.auth.checkin(async () => ({ key: 'sk-arca', metadata: { accessToken: 'arca-panel' } }), {}, {});
  assert.equal(result.outcome, 'claimed');
  assert.equal(result.credit, 0.02);
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
});

test('Arcabox points keep their unit and never imply a check-in', () => {
  const status = _internal.arcaboxPointsData({ ok: true, json: true, code: 0, data: {
    enabled: true, balance: 99.7704,
    checkin: { enabled: false, today_reward: 0, reward_min: 1, resets_at: '2026-12-22T00:00:00+08:00' },
  } });
  assert.equal(status.valid, true);
  assert.equal(status.balance, 99.7704);
  assert.equal(status.enabled, false);
  assert.equal(status.canCheckin, false);
  assert.equal(status.checkedIn, false);
});

test('Arcabox exposes a one-click card action and reports reward plus point balance delta', async t => {
  let used = 99;
  let balance = 20;
  const history = [];
  let savedAuth;
  const initialAuth = { key: 'sk-arca', accountId: 'lottery-user', metadata: { accessToken: 'arca-panel' } };
  const input = { ...workspace('arca-lottery-action'), magpie: { cardActions: true }, client: { auth: {
    async lock(_options, fn) { return fn(savedAuth ?? initialAuth); },
    async set({ body }) { savedAuth = body; },
  } } };
  const plugin = await plugins.ArcaboxPlugin(input, { arboxLotteryDaily: false });
  const calls = await stub(t, ({ url, method, body }) => {
    if (method === 'POST') {
      const request = JSON.parse(body);
      used += 1;
      balance += 2;
      history.unshift({ request_id: request.request_id, reward: 12, cost: 10 });
      return panel({});
    }
    if (url.pathname.endsWith('/user/points/lottery')) {
      return panel({ enabled: true, daily_limit: 100, used, cost: 10, balance, revision: used, history: [...history] });
    }
    return panel({ enabled: true, balance, checkin: { enabled: false, today_reward: 0 } });
  });
  const usage = await plugin.auth.usage(async () => initialAuth);
  assert.ok(usage.actions?.some(action => action.id === 'lottery-max'), 'shows a one-click action while draws remain');
  assert.ok(usage.actions?.some(action => action.id === 'lottery-history'), 'history action remains available');
  const result = await plugin.auth.action(async () => initialAuth, {}, { id: 'lottery-max' });
  assert.match(result.message, /完成 1 次/);
  assert.match(result.message, /抽中奖励 12\.0000 积分/);
  assert.match(result.message, /20\.0000 → 22\.0000，变化 \+2\.0000/);
  assert.equal(savedAuth.metadata.arboxLotteryRuns.length, 1);
  assert.deepEqual(savedAuth.metadata.arboxLotteryRuns[0].tickets, [12]);
  const historyResult = await plugin.auth.action(async () => savedAuth, {}, { id: 'lottery-history' });
  assert.match(historyResult.message, /最近抽奖记录/);
  assert.match(historyResult.message, /奖励 12\.00/);
  used = 100;
  const exhaustedUsage = await plugin.auth.usage(async () => savedAuth);
  assert.ok(exhaustedUsage.actions.some(action => action.id === 'lottery-max'), 'every eligible account keeps the action row even when today is exhausted');
  assert.ok(exhaustedUsage.actions.some(action => action.id === 'lottery-history'), 'history stays visible after the daily cap');
  assert.match(exhaustedUsage.windows.find(window => window.name === '最近抽奖')?.display ?? '', /逐次 12/);
});

test('Arcabox usage reports points and panel stats', async t => {
  const calls = await stub(t, ({ url }) => {
    const data = {
      '/api/v1/user/points': { enabled: true, balance: 99.7704, checkin: { enabled: false, today_reward: 0 } },
      '/api/v1/user/checkin': { enabled: true, eligible: false, checked_in: false, recharge_required: 5 },
      '/api/v1/auth/me': { id: 6350, balance: 0 },
      '/api/v1/usage/dashboard/stats': { today_requests: 3, today_tokens: 9, today_actual_cost: 0.5 },
      '/api/v1/subscriptions/summary': { active: 0, total: 0 },
      '/api/v1/subscriptions/active': [],
    }[url.pathname];
    return data === undefined ? Response.json({}, { status: 404 }) : panel(data);
  });
  const plugin = await plugins.ArcaboxPlugin(workspace('arca-usage'), {});
  const usage = await plugin.auth.usage(async () => ({ key: '', metadata: { accessToken: 'arca-panel' } }));
  assert.equal(usage.balance, '99.77 USD');
  assert.ok(usage.windows.some(window => window.name === '积分余额'));
  assert.ok(usage.windows.some(window => window.name === '余额签到'));
  assert.equal(calls.some(call => call.path === '/v1/usage'), false, 'no key means no gateway call');
});

test('Arcabox check-in submits and confirms both points and balance rewards', async t => {
  let pointsChecked = false;
  let balanceChecked = false;
  const calls = await stub(t, ({ url, method }) => {
    if (url.pathname === '/api/v1/user/points') {
      return panel({ balance: 100, enabled: true, checkin: {
        enabled: true, today_reward: pointsChecked ? 12 : 0, reward_min: 10,
      } });
    }
    if (url.pathname === '/api/v1/user/points/checkin' && method === 'POST') {
      pointsChecked = true;
      return panel({ today_reward: 12 });
    }
    if (url.pathname === '/api/v1/user/checkin') {
      if (method === 'POST') {
        balanceChecked = true;
        return panel({ today_reward: 0.03 });
      }
      return panel({ enabled: true, eligible: true, checked_in: balanceChecked,
        today_reward: balanceChecked ? 0.03 : 0, recharge_required: 5 });
    }
    return Response.json({}, { status: 404 });
  });
  const plugin = await plugins.ArcaboxPlugin(workspace('arca-both-checkins'), {});
  const result = await plugin.auth.checkin(async () => ({
    key: '', metadata: { accessToken: 'arca-panel' },
  }));

  assert.equal(result.outcome, 'claimed');
  assert.match(result.message, /积分签到已确认/);
  assert.match(result.message, /余额签到已确认/);
  assert.deepEqual(calls.filter(call => call.method === 'POST').map(call => call.path), [
    '/api/v1/user/points/checkin', '/api/v1/user/checkin',
  ]);
  assert.equal(calls.filter(call => call.method === 'GET' && call.path === '/api/v1/user/points').length, 2,
    'points status is read before and after the claim');
  assert.equal(calls.filter(call => call.method === 'GET' && call.path === '/api/v1/user/checkin').length, 2,
    'balance status is read before and after the claim');
});

test('Arcabox check-in leaves already completed points and balance rewards untouched', async t => {
  const calls = await stub(t, ({ url }) => {
    if (url.pathname === '/api/v1/user/points') {
      return panel({ balance: 100, enabled: true, checkin: { enabled: true, today_reward: 12 } });
    }
    if (url.pathname === '/api/v1/user/checkin') {
      return panel({ enabled: true, eligible: true, checked_in: true, today_reward: 0.03 });
    }
    return Response.json({}, { status: 404 });
  });
  const plugin = await plugins.ArcaboxPlugin(workspace('arca-checkins-done'), {});
  const result = await plugin.auth.checkin(async () => ({
    key: '', metadata: { accessToken: 'arca-panel' },
  }));

  assert.equal(result.outcome, 'done');
  assert.match(result.message, /今日积分签到已完成/);
  assert.match(result.message, /今日余额签到已完成/);
  assert.equal(calls.some(call => call.method === 'POST'), false);
});

test('Melon API loads its catalog from api.melon.su with the pasted key', async t => {
  const calls = await stub(t, () => Response.json({ data: [{ id: 'melon-chat-model', display_name: 'Melon Chat' }] }));
  const plugin = await plugins.MelonPlugin(workspace('melon-models'), {});
  const method = plugin.auth.methods.find(item => item.label.includes('API key') && !item.label.includes('网页'));
  const auth = await method.authorize({ apiKey: 'melon-test-key' });
  assert.equal(auth.type, 'success');
  assert.equal(auth.key, 'melon-test-key');
  const config = {};
  await plugin.config(config);
  const models = await plugin.provider.models(config.provider.melon, { auth });
  assert.equal(models['melon-chat-model'].name, 'Melon Chat');
  assert.equal(calls[0].origin, MELON);
  assert.equal(calls[0].path, '/v1/models');
  assert.equal(calls[0].headers.authorization, 'Bearer melon-test-key');
});

test('README and package metadata advertise all fourteen suppliers with their addresses', async () => {
  const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  const readme = await readFile(join(directory, 'README.md'), 'utf8');
  assert.equal(pkg.version, '0.16.10');
  assert.match(pkg.magpie.summary.zh, /十四家/);
  for (const id of ['arcabox', 'wuxiankeneng', 'melon']) assert.ok(pkg.keywords.includes(id), id);
  for (const host of [ARCA, WUXIAN, MELON, 'https://apifuli.com', 'https://a.12300.top']) {
    assert.ok(readme.includes(host), `${host} is documented`);
  }
  for (const id of ['arcabox', 'wuxiankeneng', 'melon']) {
    assert.ok(readme.includes(`magpie plugin login ${id}`), `${id} login is documented`);
  }
});
