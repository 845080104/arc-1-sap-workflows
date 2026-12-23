import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { callWorkflow } from './sap-workflows.mjs';

const config = JSON.parse(readFileSync(new URL('./config.example.json', import.meta.url), 'utf8'));
const original = 'DEVK900101';
const task = 'DEVK900102';
const copy = 'DEVK900103';
const otherCopy = 'DEVK900104';
const object = { PGMID: 'R3TR', OBJECT: 'PROG', OBJ_NAME: 'Z_TEST_FIXTURE' };

function fixture({ copies = [], copyObject = object, copyStatus = 'R' } = {}) {
  const status = new Map([[original, 'D'], [task, 'D'], ...copies.map(id => [id, copyStatus])]);
  const calls = [];
  const opts = {
    config,
    async arc(client, name, args) {
      assert.equal(client, '500');
      calls.push([name, args.action, args.id]);
      if (name === 'SAPTransport' && args.action === 'get') {
        const isOriginal = args.id === original;
        return {
          id: args.id,
          target: 'QAS',
          type: isOriginal ? 'K' : 'T',
          status: status.get(args.id) ?? 'R',
          tasks: isOriginal ? [{ id: task, status: status.get(task) }] : [],
        };
      }
      if (name === 'SAPTransport' && args.action === 'release') {
        status.set(args.id, 'R');
        return { verified: true };
      }
      assert.equal(name, 'SAPQuery');
      if (args.sql.includes('FROM e071k')) return { rows: [] };
      if (args.sql.includes('FROM e071')) return { rows: [args.sql.includes(original) ? object : copyObject] };
      assert.match(args.sql, /^SELECT DISTINCT.*副本: DEVK900101 -/);
      return { rows: copies.map(TRKORR => ({ TRKORR, TRSTATUS: status.get(TRKORR), TARSYSTEM: 'QAS' })) };
    },
    gui: {
      async stms(id, execute) {
        assert.equal(id, original);
        assert.equal(status.get(original), 'R');
        assert.equal(status.get(task), 'R');
        calls.push(['STMS', execute, id]);
        return { completed: true, client: '800', returnCode: 4, warnings: [{ step: 'fixture' }] };
      },
      async copyReport() {
        assert.fail('Report must not be executed for an existing or ambiguous copy.');
      },
    },
  };
  return { calls, opts };
}

async function invoke(name, args, options) {
  const result = await callWorkflow(name, { client: '500', ...args }, options);
  return { error: result.isError === true, result: JSON.parse(result.content[0].text) };
}

test('the original request must be checked and released before its exact STMS import', async () => {
  const { calls, opts } = fixture();
  const args = { request: original, targetClient: '800' };
  const planned = await invoke('SAPTransportImport', { ...args, action: 'plan' }, opts);
  assert.deepEqual(planned.result.objects, ['R3TR PROG Z_TEST_FIXTURE']);
  assert.equal((await invoke('SAPTransportImport', { ...args, action: 'execute' }, opts)).error, true);
  assert.equal(calls.some(([name, action]) => name === 'STMS' || action === 'release'), false);
  const input = { ...args, action: 'execute', expectedPlan: planned.result.expectedPlan };
  const execution = await invoke('SAPTransportImport', input, opts);
  assert.equal(execution.result.import.returnCode, 4);
  await invoke('SAPTransportImport', input, opts);
  assert.deepEqual(calls.filter(([, action]) => action === 'release'), [
    ['SAPTransport', 'release', task],
    ['SAPTransport', 'release', original],
  ]);
});

test('duplicate copy candidates are reported and an explicitly identified copy is verified', async () => {
  const { opts } = fixture({ copies: [copy, otherCopy] });
  const args = { request: original, program: 'Z_COPY_REPORT', action: 'execute' };
  const result = await invoke('SAPRunReport', args, opts);
  assert.equal(result.result.ambiguous, true);
  const known = await invoke('SAPRunReport', { ...args, copyRequest: copy }, opts);
  assert.equal(known.result.copy.request, copy);
  assert.equal(known.result.completed, true);
});

test('a linked copy with different objects cannot be treated as complete', async () => {
  const { opts } = fixture({ copies: [copy], copyObject: { ...object, OBJ_NAME: 'Z_OTHER_PROGRAM' } });
  const result = await invoke('SAPRunReport', { request: original, program: 'Z_COPY_REPORT', action: 'status' }, opts);
  assert.equal(result.error, true);
});

test('an execute retry only verifies an existing unreleased copy', async () => {
  const { opts, calls } = fixture({ copies: [copy], copyStatus: 'D' });
  const result = await invoke('SAPRunReport', { request: original, program: 'Z_COPY_REPORT', action: 'execute' }, opts);
  assert.equal(result.error, false);
  assert.equal(result.result.copy.request, copy);
  assert.equal(result.result.copy.status, 'D');
  assert.equal(result.result.completed, false);
  assert.equal(calls.some(([, action]) => action === 'release'), false);
});
