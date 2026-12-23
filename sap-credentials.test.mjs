import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { getClientRoutes, setConfigOverride } from './sap-config.mjs';
import { browserLogin, getClients, readConnection, readLogin } from './sap-credentials.mjs';
import { createSapMcp } from './sap-mcp.mjs';

function makeConfig() {
  return JSON.parse(readFileSync(new URL('./config.example.json', import.meta.url), 'utf8'));
}

function fixture() {
  const config = makeConfig();
  const clients = getClients(config);
  const systems = {
    DEV: { sid: 'DEV', url: 'https://sap-dev.example.invalid:50000', language: 'ZH', clients: {} },
    QAS: { sid: 'QAS', url: 'https://sap-qas.example.invalid:50001', language: 'ZH', clients: {} },
    PRD: {},
  };
  for (const c of clients) {
    const accounts = systems[c === config.qasClient ? 'QAS' : 'DEV'].clients[c] = {};
    for (const r of ['developer', 'tester']) {
      accounts[r] = { username: `FAKE_${c}_${r.toUpperCase()}`, password: `PLACEHOLDER_${c}_${r}` };
    }
  }
  return { config, clients, systems, read: () => JSON.stringify({ systems }) };
}

test('routes, role defaults and live password reads', () => {
  const { config, clients, systems, read } = fixture();
  for (const c of clients) {
    const target = systems[c === config.qasClient ? 'QAS' : 'DEV'];
    const a = target.clients[c];
    for (const entry of ['webgui', 'fiori']) {
      assert.equal(
        browserLogin(c, entry, undefined, read, config).login.role,
        entry === 'webgui' ? 'developer' : 'tester',
      );
      for (const r of ['developer', 'tester']) {
        const { url, login } = browserLogin(c, entry, r, read, config);
        assert.equal(url.origin, target.url);
        assert.equal(url.searchParams.get('sap-client'), c);
        assert.ok(!url.searchParams.has('~transaction'));
        assert.equal(login.username, a[r].username);
        assert.equal(login.password, a[r].password);
        a[r].password += '!';
        assert.equal(readLogin(c, r, read, config).password, a[r].password);
      }
    }
    assert.deepEqual(readConnection(c, read, config), {
      SAP_CLIENT: c,
      SAP_USER: a.developer.username,
      SAP_PASSWORD: a.developer.password,
      SAP_LANGUAGE: target.language,
      SAP_URL: target.url,
    });
  }
});

test('no fallback for missing roles, malformed source, unapproved origins or production', () => {
  const { config, systems, read } = fixture();
  systems.DEV.clients['500'].tester.password = '';
  assert.throws(() => readLogin('500', 'tester', read, config));
  systems.DEV.clients['500'].tester.password = 'PASSWORD_HERE';
  assert.throws(() => readLogin('500', 'tester', read, config));
  delete systems.DEV.clients['600'].developer;
  assert.throws(() => readConnection('600', read, config));
  assert.throws(() => readLogin('800', 'other', read, config));
  assert.throws(() => readConnection('PRD', read, config));
  assert.throws(() => readConnection('500', () => '{invalid', config), /Cannot read/);
  systems.QAS.url = 'https://unapproved.example.invalid:59999';
  assert.throws(() => readConnection('800', read, config), /allowedOrigins/);
  const prodConfig = structuredClone(config);
  prodConfig.systems.PRD = { sid: 'PRD', allowedOrigins: ['https://prd.example.invalid'], clients: { '900': 'prod' } };
  assert.throws(() => getClientRoutes(prodConfig), /Production/);
});

test('MCP reuses unchanged settings, retires stale sessions, does not connect on missing developer', async () => {
  const { config, systems, read } = fixture();
  setConfigOverride(config);
  let starts = 0;
  const app = createSapMcp(
    () => {
      const [a, b] = InMemoryTransport.createLinkedPair();
      const remote = new Server({ name: 'fake', version: '1' }, { capabilities: { tools: {} } });
      const id = String(++starts);
      remote.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'SAPRead', inputSchema: { type: 'object' } }] }));
      remote.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: id }] }));
      void remote.connect(b);
      return a;
    },
    c => readConnection(c, read, config),
    config,
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  const caller = new Client({ name: 'test', version: '1' });
  await app.server.connect(a);
  await caller.connect(b);
  const call = () => caller.callTool({ name: 'SAPRead', arguments: { client: '600' } });
  try {
    assert.equal((await call()).content[0].text, '1');
    const client = systems.DEV.clients['600'];
    client.tester.password = 'NEW_FAKE_TESTER';
    assert.equal((await call()).content[0].text, '1');
    client.developer.password = 'CHANGED_FAKE_DEV';
    assert.equal((await call()).content[0].text, '2');
    client.developer.password = '';
    assert.ok((await call()).isError);
    assert.equal(starts, 2);
    client.developer.password = 'CHANGED_FAKE_DEV';
    assert.equal((await call()).content[0].text, '3');
  } finally {
    setConfigOverride(null);
    await caller.close();
    await app.close();
  }
});

test('launcher injects only the five connection fields from developer, never inherited login values', () => {
  const { config, clients, systems, read } = fixture();
  const launcher = new URL('launch.mjs', import.meta.url);
  const code = readFileSync(launcher, 'utf8').replace(/^import .*$/gm, '').replaceAll('import.meta.url', 'moduleUrl');
  function capture(args) {
    let env;
    runInNewContext(code, {
      moduleUrl: launcher.href,
      URL,
      join,
      fileURLToPath,
      getClientRoutes,
      loadConfig: () => config,
      connectionPath: () => '/fixture/credentials.local.json',
      readConnection: c => readConnection(c, read, config),
      process: {
        argv: ['node', 'fixture', ...args],
        env: { SAP_USER: 'stale', SAP_PASSWORD: 'stale', SAP_CLIENT: '999', PATH: '/usr/bin:/bin' },
        on() {},
      },
      spawn: (_exe, _args, opts) => {
        env = opts.env;
        return { on() {} };
      },
    });
    return env;
  }
  for (const c of clients) {
    const env = capture(['--client', c]);
    for (const [key, value] of Object.entries(readConnection(c, read, config))) assert.equal(env[key], value);
    assert.equal(env.SAP_COOKIE_FILE, '');
    assert.equal(env.SAP_COOKIE_STRING, '');
    const catalog = capture(['--client', c, '--catalog-only']);
    for (const key of Object.keys(readConnection(c, read, config))) assert.equal(catalog[key], '');
  }
  systems.DEV.clients['600'].developer.password = '';
  assert.throws(() => capture(['--client', '600']));
  assert.throws(() => capture(['--client', 'PRD']));
  assert.throws(() => capture([]));
});
