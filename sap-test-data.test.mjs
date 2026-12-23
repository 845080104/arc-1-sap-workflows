import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import puppeteer from 'puppeteer-core';
import { findChromeExecutable } from './sap-config.mjs';
import { parseTestDataReceipt } from './sap-test-data.mjs';
import { runTestData } from './sap-webgui.mjs';
import { callWorkflow, getWorkflowTools } from './sap-workflows.mjs';

const config = JSON.parse(readFileSync(new URL('./config.example.json', import.meta.url), 'utf8'));
const key = { DB_KEY: 'A'.repeat(32), DOC_ID: 'UNIT-ONLY' };
const input = {
  client: '600',
  action: 'execute',
  table: 'Z_SAMPLE_HEAD',
  key,
  field: 'CREATED_BY',
  oldValue: 'UT_FROM',
  newValue: 'UT_TO',
};
const original = {
  MANDT: '600',
  ...key,
  FORM_CODE: 'FORM01',
  STATUS: 'E0001',
  CREATED_BY: input.oldValue,
  CHANGED_BY: 'UT_UNRELATED',
};

const shortInput = { client: '600', action: 'preview', docId: key.DOC_ID, targetSuffix: '42' };
const user = { MANDT: '600', BNAME: 'UT_TO42', UFLAG: '0 ', GLTGV: '00000000', GLTGB: '00000000' };

function fixture({ row = original, docs = [row], users = [user], drafts = [], run, readError = false, truncated = false } = {}) {
  const state = { row: { ...row }, queries: [], attempts: [], pending: false };
  const options = {
    config,
    async pendingMutation(id, submit) {
      assert.equal(id, 'TESTDATA-600-' + key.DB_KEY);
      if (state.pending) throw Error('pending');
      state.pending = true;
      const result = await submit();
      if (result.completed) state.pending = false;
      return result;
    },
    async arc(client, tool, { action, sql, maxRows }) {
      state.queries.push([client, tool, action, sql, maxRows]);
      if (readError && state.attempts.length) throw Error('UT_FROM sensitive data');
      let rows = [{ ...state.row }];
      if (sql.includes('FROM z_sample_head_d ')) rows = drafts;
      if (sql.includes('FROM usr02 ')) rows = users;
      if (sql.includes('FROM z_sample_head WHERE form_code')) rows = docs;
      return { rows, rowsReturned: rows.length, rowLimitReached: truncated || rows.length >= maxRows };
    },
    gui: {
      async testData(values, opts) {
        state.attempts.push({ values, preview: opts.preview });
        if (run) return run(state, opts);
        opts.onSubmit();
        if (opts.preview) return { receipt: ' TDR1 | PREVIEW |\u00a01 | 0 ' };
        state.row.CREATED_BY = values.P_NEW;
        return { receipt: 'TDR1|UPDATED|1|1' };
      },
    },
  };
  async function invoke(changes = {}, base = input) {
    const result = await callWorkflow('SAPTestData', { ...base, ...changes }, options);
    const text = result.content[0].text;
    assert.doesNotMatch(text, /UT_FROM|UT_TO|UT_UNRELATED|UNIT-ONLY|sensitive data/);
    return { error: Boolean(result.isError), ...JSON.parse(text) };
  }
  return { state, invoke, short: changes => invoke(changes, shortInput) };
}

test('short input resolves an exact key, old value and unique user internally, then follows the same path', async () => {
  for (const action of ['preview', 'execute']) {
    const { state, short } = fixture();
    const r = await short({ action });
    assert.equal(r.error, false);
    assert.equal(r.readback.matchesTarget, action === 'execute');
    assert.equal(r.trace.arcCalls, 6);
    assert.equal(r.trace.webGuiCalls, 1);
    assert.equal(state.attempts[0].values.P_KEY, key.DB_KEY);
    assert.equal(state.attempts[0].values.P_OLD, original.CREATED_BY);
    assert.equal(state.attempts[0].values.P_NEW, user.BNAME);
    assert.match(state.queries[1][3], /FROM usr02 WHERE bname LIKE '%42'$/);
  }
});

test('short input refuses ambiguity, invalid target, stale explicit or changed inferred old value', async () => {
  for (const opt of [
    { docs: [] }, { docs: [original, original] }, { users: [] }, { users: [user, user] },
    { row: { ...original, CREATED_BY: 'OTHER' }, docs: [original] },
    ...[{ UFLAG: '64' }, { MANDT: '500' }, { GLTGV: '99991231' }, { GLTGB: '20001231' },
      { BNAME: 'UT_OTHER' }].map(fields => ({ users: [{ ...user, ...fields }] })),
  ]) {
    const { state, short } = fixture(opt);
    assert.equal((await short({ action: 'execute' })).error, true);
    assert.equal(state.attempts.length, 0);
  }
  const { state, short } = fixture();
  assert.equal((await short({ oldValue: 'DIFFERENT' })).error, true);
  assert.equal(state.attempts.length, 0);
  assert.equal((await short({ oldValue: original.CREATED_BY })).error, false);
});

test('short and full requests cannot mix, suffix wildcards never reach SQL', async () => {
  const { state, short, invoke } = fixture();
  for (const bad of [{ targetSuffix: '%' }, { targetSuffix: '_42' }, { targetSuffix: 42 }, { newValue: 'OTHER' },
    { table: input.table }, { key }, { docId: '' }]) assert.equal((await short(bad)).error, true);
  assert.equal((await invoke({ targetSuffix: '42' })).error, true);
  assert.equal(state.queries.length, 0);
});

test('advertise exact 600 scope and reject unknown, raw, truncated or missing inputs before I/O', async () => {
  const schema = getWorkflowTools(config).find(t => t.name === 'SAPTestData').inputSchema;
  assert.deepEqual(schema.properties.client.enum, ['600']);
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.key.additionalProperties, false);
  const { state, invoke } = fixture();
  for (const bad of [
    { client: '500' }, { client: '800' }, { client: 600 }, { action: 'update' },
    { sql: 'UPDATE' }, { where: '1=1' }, { table: 'OTHER' }, { field: 'OTHER' }, { program: 'OTHER' },
    { oldValue: '' }, { newValue: 'A'.repeat(13) }, { oldValue: 'X\nY' }, { newValue: '  ' },
    { key: null }, { key: [] }, { key: { DB_KEY: key.DB_KEY } }, { key: { ...key, extra: true } },
    { key: { ...key, DOC_ID: 'A'.repeat(33) } }, { key: { ...key, DB_KEY: "' OR 1=1" } },
  ]) assert.equal((await invoke(bad)).error, true);
  assert.equal(state.queries.length, 0);
  assert.equal(state.attempts.length, 0);
});

test('preview maps all fields, keeps P_TEST and independently reads exact root and both draft keys', async () => {
  const { state, invoke } = fixture();
  const r = await invoke({ action: 'preview' });
  assert.equal(r.error, false);
  assert.equal(r.affectedRows, 0);
  assert.equal(r.plannedRows, 1);
  assert.deepEqual(r.readback.changedFields, []);
  assert.deepEqual(state.attempts, [{
    preview: true,
    values: {
      P_OP: 'SAMPLE_CREATOR',
      P_KEY: key.DB_KEY,
      P_NO: key.DOC_ID,
      P_OLD: input.oldValue,
      P_NEW: input.newValue,
    },
  }]);
  const root = "SELECT * FROM z_sample_head WHERE db_key = '" + key.DB_KEY + "' AND doc_id = 'UNIT-ONLY'";
  const draft = "SELECT mandt, db_key FROM z_sample_head_d WHERE db_key = '" + key.DB_KEY + "' OR doc_id = 'UNIT-ONLY'";
  assert.deepEqual(state.queries, [root, draft, root, draft].map(sql => ['600', 'SAPQuery', 'sql', sql, 2]));
  assert.equal(state.pending, false);
});

test('unrelated client, key, status, draft, truncation, or third value never starts WebGUI', async () => {
  for (const opt of [
    { drafts: [{}] }, { truncated: true },
    ...[{ MANDT: '500' }, { DB_KEY: 'C'.repeat(32) }, { DOC_ID: 'OTHER' }, { STATUS: 'OTHER' },
      { FORM_CODE: 'OTHER' }, { CREATED_BY: 'THIRD' }].map(fields => ({ row: { ...original, ...fields } })),
  ]) {
    const { state, invoke } = fixture(opt);
    assert.equal((await invoke()).error, true);
    assert.equal(state.attempts.length, 0);
  }
});

test('only the creator changes, and a repeated target reads back without executing', async () => {
  const { state, invoke } = fixture();
  const r = await invoke();
  assert.equal(r.error, false);
  assert.equal(r.status, 'UPDATED');
  assert.equal(r.affectedRows, 1);
  assert.equal(r.readback.matchesTarget, true);
  assert.deepEqual(r.readback.changedFields, ['CREATED_BY']);
  const noop = await invoke();
  assert.equal(noop.status, 'NOOP');
  assert.equal(noop.submitted, false);
  assert.equal(noop.affectedRows, 0);
  assert.equal(state.attempts.length, 1);
  assert.equal(state.pending, false);
});

test('a changed non-authorized field, changed preview, or failed readback is not success', async () => {
  for (const action of ['preview', 'execute']) {
    const { invoke } = fixture({
      run(state, opts) {
        opts.onSubmit();
        if (!opts.preview) state.row.CREATED_BY = input.newValue;
        state.row.CHANGED_BY = 'CONCURRENT';
        return { receipt: opts.preview ? 'TDR1|PREVIEW|1|0' : 'TDR1|UPDATED|1|1' };
      },
    });
    const r = await invoke({ action });
    assert.equal(r.error, true);
    assert.ok(r.readback.changedFields.includes('CHANGED_BY'));
  }
  const { invoke, state } = fixture({ readError: true });
  const failed = await invoke();
  assert.equal(failed.error, true);
  assert.equal(failed.readback, null);
  assert.equal(state.pending, true);
});

test('lost response or uncertain commit reads back once without asserting a committed count or replaying', async () => {
  for (const response of ['timeout', 'TDR1|UNKNOWN|1|1', 'garbled']) {
    const { state, invoke } = fixture({
      run(state, opts) {
        opts.onSubmit();
        if (response === 'timeout') {
          state.row.CREATED_BY = input.newValue;
          throw Error('UT_TO sensitive data');
        }
        return { receipt: response };
      },
    });
    const r = await invoke();
    assert.equal(r.error, true);
    assert.equal(r.status, 'UNKNOWN');
    assert.equal(r.affectedRows, null);
    assert.equal(r.readback.matchesTarget, response === 'timeout');
    assert.equal(state.queries.length, 4);
    assert.equal(state.pending, true);
    await invoke();
    assert.equal(state.attempts.length, 1);
  }
});

test('no stale submission marker on a pre-click failure or a confirmed rollback', async () => {
  const pre = fixture({ run() { throw Error('UT_TO sensitive data'); } });
  assert.equal((await pre.invoke()).error, true);
  assert.equal(pre.state.pending, false);
  const rollback = fixture({ run(_, opts) { opts.onSubmit(); return { receipt: 'TDR1|ROLLBACK|1|0' }; } });
  const r = await rollback.invoke();
  assert.equal(r.error, true);
  assert.equal(r.status, 'ROLLBACK');
  assert.equal(r.affectedRows, 0);
  assert.equal(rollback.state.pending, false);
});

test('receipt parser rejects duplicate, contradictory, or unregistered receipts', () => {
  for (const text of ['TDR1|UPDATED|0|1', 'TDR1|OTHER|0|0', 'TDR1|NOOP|0|0\nTDR1|UPDATED|1|1',
    'TDR1|UPDATED|1|10', 'TDR1|PREVIEW|1|1']) assert.equal(parseTestDataReceipt(text, 'TDR1'), null);
  assert.equal(parseTestDataReceipt('TDR1|TARGET|0|0', 'TDR1').status, 'TARGET');
});

const chrome = findChromeExecutable();
test('offline WebGUI exercises P_TEST and parses SAP graphical separators', { skip: !existsSync(chrome) }, async () => {
  const browser = await puppeteer.launch({ executablePath: chrome, headless: true });
  try {
    const page = await browser.newPage();
    await page.setOfflineMode(true);
    page.setDefaultTimeout(2500);
    const values = {
      P_OP: 'SAMPLE_CREATOR',
      P_KEY: key.DB_KEY,
      P_NO: key.DOC_ID,
      P_OLD: input.oldValue,
      P_NEW: input.newValue,
    };
    const offline = async (client, transaction, run) => {
      assert.deepEqual([client, transaction], ['600', 'SE38']);
      return run(page, 'UT_LOGIN');
    };
    for (const preview of [true, false]) {
      await page.setContent(`
        <input aria-label="程序" id="prog">
        <button onclick="if (prog.value === 'Z_TEST_DATA') {this.hidden=true; sel.hidden=false}">执行</button>
        <section hidden id="sel">
          ${['系统 DEV (600)', '客户端 600', '用户 UT_LOGIN', '事务 SE38', '屏幕 Z_TEST_DATA/1000']
            .map(text => '<span role="menuitemradio">' + text + '</span>').join('')}
          ${Object.keys(values).map(name => '<input aria-label="' + name + '">').join('')}
          <input aria-label="P_TEST" type="checkbox" checked id="trial">
          <button onclick="showResult()">执行</button>
        </section>
        <main role="main"></main>
        <script>
          function showResult() {
            const row = ['TDR1', trial.checked ? 'PREVIEW' : 'UPDATED', '1', trial.checked ? '0' : '1'];
            document.querySelector('main').innerHTML = row.map(text => '<div class="lsAbapList__item">' + text + '</div>')
              .join('<div class="lsAbapList__item lsAbapList__image--tb"></div>');
          }
        </script>`);
      let clicks = 0;
      const result = await runTestData(values, { preview, config, onSubmit() { clicks++; } }, offline);
      assert.equal(clicks, 1);
      assert.equal(parseTestDataReceipt(result.receipt, 'TDR1').status, preview ? 'PREVIEW' : 'UPDATED');
    }
  } finally {
    await browser.close();
  }
});
