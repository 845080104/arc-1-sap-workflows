import { loadConfig } from './sap-config.mjs';
import { WorkflowError } from './sap-webgui.mjs';

const exactText = maxLength => ({ type: 'string', maxLength, pattern: '^[^\\x00-\\x1f\\x7f]+$' });
const account = { ...exactText(12), description: 'Exact full account, never a suffix.' };
const shortFields = ['docId', 'targetSuffix'];
const exactFields = ['table', 'key', 'field', 'newValue'];

function settings(config = loadConfig({ allowExample: true })) {
  const td = config.testData ?? {};
  const keyField = td.keyField ?? 'DB_KEY';
  const docNumberField = td.docNumberField ?? 'DOC_ID';
  return {
    enabled: td.enabled !== false,
    client: td.client ?? config.testClient ?? '600',
    sid: config.systems?.DEV?.sid ?? 'DEV',
    program: td.program ?? 'Z_TEST_DATA',
    operation: td.operation ?? 'SAMPLE_CREATOR',
    receiptPrefix: td.receiptPrefix ?? 'TDR1',
    table: td.table ?? 'Z_SAMPLE_HEAD',
    draftTable: td.draftTable ?? 'Z_SAMPLE_HEAD_D',
    formCode: td.formCode ?? 'FORM01',
    allowedStatus: td.allowedStatus ?? 'E0001',
    targetField: td.targetField ?? 'CREATED_BY',
    keyField,
    docNumberField,
    timezone: td.timezone ?? 'Asia/Shanghai',
  };
}

export function getTestDataTool(config = loadConfig({ allowExample: true })) {
  const cfg = settings(config);
  const keyFields = {
    [cfg.keyField]: { type: 'string', pattern: '^[A-F0-9]{32}$' },
    [cfg.docNumberField]: exactText(32),
  };
  return {
    name: 'SAPTestData',
    description: `${cfg.sid}/${cfg.client} only. Preview or execute one authorized ${cfg.formCode} creator change and read it back. Use docId + targetSuffix (optional exact oldValue), or table + key + field + oldValue + newValue. Never repeat an uncertain execution.`,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['client', 'action'],
      properties: {
        client: { type: 'string', enum: [cfg.client] },
        action: { type: 'string', enum: ['preview', 'execute'] },
        docId: { ...keyFields[cfg.docNumberField], description: `Full ${cfg.formCode} document number.` },
        targetSuffix: { type: 'string', pattern: '^[0-9]{1,12}$', description: 'Exact numeric suffix of the target user.' },
        table: { type: 'string', enum: [cfg.table] },
        key: { type: 'object', additionalProperties: false, required: Object.keys(keyFields), properties: keyFields },
        field: { type: 'string', enum: [cfg.targetField] },
        oldValue: account,
        newValue: account,
      },
    },
  };
}

const literal = value => "'" + value.replaceAll("'", "''") + "'";
const sqlName = value => value.toLowerCase();

async function query(ctx, client, sql, message) {
  const data = await ctx.arc(client, 'SAPQuery', { action: 'sql', sql, maxRows: 2 }).catch(() => null);
  if (!Array.isArray(data?.rows) || data.rowsReturned !== data.rows.length || data.rowLimitReached !== false
      || data.rows.length > 1) throw new WorkflowError(message);
  return data.rows;
}

async function resolveInput(args, ctx, cfg) {
  const supplied = name => Object.hasOwn(args, name);
  if (!shortFields.some(supplied)) {
    if (![...exactFields, 'oldValue'].every(supplied)) throw new WorkflowError('精确模式参数不完整。');
    return args;
  }
  if (!shortFields.every(supplied) || exactFields.some(supplied) || args.docId !== args.docId.trim()) {
    throw new WorkflowError('简例只传完整 docId、targetSuffix 和可选的完整 oldValue，不混用两套参数。');
  }
  const docError = `未能按完整单号定位唯一的 ${cfg.client} ${cfg.formCode} 单据，未执行。`;
  const accountError = '账号尾号未唯一命中或目标锁定、超出有效期，未执行。';
  const tbl = sqlName(cfg.table);
  const keyCol = sqlName(cfg.keyField);
  const docCol = sqlName(cfg.docNumberField);
  const tgtCol = sqlName(cfg.targetField);
  const [[doc], [user]] = await Promise.all([
    query(ctx, cfg.client, `SELECT mandt, ${keyCol}, ${docCol}, form_code, ${tgtCol} FROM ${tbl} WHERE form_code = ${literal(cfg.formCode)} AND ${docCol} = ${literal(args.docId)}`, docError),
    query(ctx, cfg.client, 'SELECT mandt, bname, uflag, gltgv, gltgb FROM usr02 WHERE bname LIKE ' + literal('%' + args.targetSuffix), accountError),
  ]);
  if (doc?.MANDT !== cfg.client || doc.FORM_CODE !== cfg.formCode || doc[cfg.docNumberField] !== args.docId) {
    throw new WorkflowError(docError);
  }
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: cfg.timezone }).format().replaceAll('-', '');
  if (user?.MANDT !== cfg.client || !user.BNAME?.endsWith(args.targetSuffix) || String(user.UFLAG).trim() !== '0'
      || !/^\d{8}$/.test(user.GLTGV) || !/^\d{8}$/.test(user.GLTGB)
      || user.GLTGV > today || (user.GLTGB !== '00000000' && user.GLTGB < today)) {
    throw new WorkflowError(accountError);
  }
  return {
    client: cfg.client,
    action: args.action,
    table: cfg.table,
    field: cfg.targetField,
    key: { [cfg.keyField]: doc[cfg.keyField], [cfg.docNumberField]: doc[cfg.docNumberField] },
    oldValue: args.oldValue ?? doc[cfg.targetField],
    newValue: user.BNAME,
  };
}

async function snapshot(ctx, key, cfg) {
  const keyCol = sqlName(cfg.keyField);
  const docCol = sqlName(cfg.docNumberField);
  const whereKey = `${keyCol} = ${literal(key[cfg.keyField])}`;
  const whereNumber = `${docCol} = ${literal(key[cfg.docNumberField])}`;
  const [rows, drafts] = await Promise.all([
    query(ctx, cfg.client, `SELECT * FROM ${sqlName(cfg.table)} WHERE ${whereKey} AND ${whereNumber}`, `${cfg.client} 实表查询不完整。`),
    query(ctx, cfg.client, `SELECT mandt, ${keyCol} FROM ${sqlName(cfg.draftTable)} WHERE ${whereKey} OR ${whereNumber}`, `${cfg.client} 草稿查询不完整。`),
  ]);
  const [row] = rows;
  if (rows.length !== 1 || row.MANDT !== cfg.client || row[cfg.keyField] !== key[cfg.keyField]
      || row[cfg.docNumberField] !== key[cfg.docNumberField]
      || typeof row[cfg.targetField] !== 'string' || !row.FORM_CODE || !row.STATUS) {
    throw new WorkflowError(`未能按精确键核对唯一的 ${cfg.client} 实表行。`);
  }
  return { row, drafts: drafts.length };
}

const rejected = ['CLIENT', 'INPUT', 'NO_ROW', 'DRAFT', 'TARGET', 'CONFLICT', 'DB_ERROR', 'ROLLBACK'];

export function parseTestDataReceipt(text, prefix = loadConfig({ allowExample: true }).testData?.receiptPrefix ?? 'TDR1') {
  const value = text?.trim().replace(/\s*\|\s*/g, '|');
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^${escaped}\\|([A-Z_]+)\\|([01])\\|([01])$`).exec(value);
  if (!match) return null;
  const [, status, planned, affected] = match;
  if (['PREVIEW', 'ROLLBACK'].includes(status) && planned === '1' && affected === '0'
      || ['UPDATED', 'UNKNOWN'].includes(status) && planned === '1' && affected === '1'
      || ['NOOP', ...rejected].includes(status) && status !== 'ROLLBACK' && planned === '0' && affected === '0') {
    return { status, plannedRows: Number(planned), affectedRows: status === 'UNKNOWN' ? null : Number(affected) };
  }
  return null;
}

function compare(before, after, args, cfg) {
  const fields = new Set([...Object.keys(before), ...Object.keys(after.row)]);
  return {
    rows: 1,
    drafts: after.drafts,
    fieldsCompared: fields.size,
    matchesOld: after.row[cfg.targetField] === args.oldValue,
    matchesTarget: after.row[cfg.targetField] === args.newValue,
    changedFields: [...fields].filter(field => before[field] !== after.row[field]),
  };
}

async function runOnce(args, ctx, before, cfg) {
  const preview = args.action === 'preview';
  let submitted = false;
  let receipt;
  if (before[cfg.targetField] === args.newValue) {
    receipt = { status: 'NOOP', plannedRows: 0, affectedRows: 0 };
  } else {
    try {
      const result = await ctx.gui.testData({
        P_OP: cfg.operation,
        P_KEY: args.key[cfg.keyField],
        P_NO: args.key[cfg.docNumberField],
        P_OLD: args.oldValue,
        P_NEW: args.newValue,
      }, { signal: ctx.signal, preview, config: ctx.config, onSubmit() { submitted = true; } });
      receipt = parseTestDataReceipt(result.receipt, cfg.receiptPrefix);
    } catch {
      if (!submitted) throw new WorkflowError(`${cfg.client} SE38 未完成登录或选择屏核对，未提交执行。`);
    }
  }
  const readback = await snapshot(ctx, args.key, cfg).then(after => compare(before, after, args, cfg)).catch(() => null);
  const result = {
    action: args.action,
    submitted,
    completed: false,
    ...(receipt ?? { status: 'UNKNOWN', plannedRows: null, affectedRows: null }),
    readback,
  };
  const unchanged = readback?.changedFields.length === 0;
  const targetOnly = readback?.matchesTarget && readback.changedFields.every(field => field === cfg.targetField);
  if (readback?.drafts === 0) {
    if (result.status === 'PREVIEW') result.completed = preview && unchanged && readback.matchesOld;
    if (result.status === 'UPDATED') result.completed = !preview && targetOnly;
    if (result.status === 'NOOP') result.completed = targetOnly && (!preview || unchanged);
  }
  if (!result.completed) {
    result.pending = !preview && submitted && !rejected.includes(result.status);
    result.message = result.pending
      ? '正式执行结果待核对，禁止重发。请按原键只读核实事务及实表。'
      : '报表拒绝、回执不符或未能核对回读，请按原键只读检查。';
  }
  return result;
}

export async function testDataWorkflow(input, ctx, pendingMutation) {
  const cfg = settings(ctx.config);
  const keyFields = {
    [cfg.keyField]: { pattern: '^[A-F0-9]{32}$' },
    [cfg.docNumberField]: { pattern: '^[^\\x00-\\x1f\\x7f]+$', maxLength: 32 },
  };
  const args = await resolveInput(input, ctx, cfg);
  const { key } = args;
  if (!key || Array.isArray(key) || Object.keys(key).length !== 2
      || !Object.entries(keyFields).every(([name, rule]) => Object.hasOwn(key, name)
        && typeof key[name] === 'string' && new RegExp(rule.pattern).test(key[name])
        && (!rule.maxLength || key[name].length <= rule.maxLength))
      || key[cfg.docNumberField] !== key[cfg.docNumberField].trim()
      || [args.oldValue, args.newValue].some(value => typeof value !== 'string' || value !== value.trim()
        || value.length > account.maxLength || !new RegExp(account.pattern).test(value))) {
    throw new WorkflowError(`请传入完整精确的 ${cfg.keyField}、${cfg.docNumberField} 和账号。`);
  }
  const baseline = await snapshot(ctx, key, cfg).catch(() => null);
  if (!baseline) throw new WorkflowError(`无法核对唯一的 ${cfg.client} 实表行及草稿基线，未执行。`);
  const { row, drafts } = baseline;
  if (row.FORM_CODE !== cfg.formCode || row.STATUS !== cfg.allowedStatus || drafts) {
    throw new WorkflowError(`实表与 ${cfg.formCode}/${cfg.allowedStatus} 无草稿范围不符，未执行。`);
  }
  if (row[cfg.targetField] !== args.oldValue && row[cfg.targetField] !== args.newValue) {
    throw new WorkflowError('当前创建人与原值及目标均不符，未执行。');
  }
  if (args.action === 'preview' || row[cfg.targetField] === args.newValue) return runOnce(args, ctx, row, cfg);
  const outcome = await pendingMutation(`TESTDATA-${cfg.client}-${key[cfg.keyField]}`, async () => {
    try {
      const result = await runOnce(args, ctx, row, cfg);
      return { completed: !result.pending, result };
    } catch (error) {
      if (error instanceof WorkflowError) return { completed: true, error };
      throw error;
    }
  });
  if (outcome.error) throw outcome.error;
  return outcome.result;
}
