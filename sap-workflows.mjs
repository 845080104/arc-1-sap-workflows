import { mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getRequestRegex, getWorkflowStateDir, loadConfig } from './sap-config.mjs';
import { maintainOrcaDesigner } from './sap-orca-designer.mjs';
import { orcaPageSchema, readOrcaStmsLog } from './sap-orca-log.mjs';
import { runCopyReportWithRecovery } from './sap-orca-report.mjs';
import { getTestDataTool, testDataWorkflow } from './sap-test-data.mjs';
import { WorkflowError, runScc1, runStms, runTestData } from './sap-webgui.mjs';

const planSnapshot = { type: 'string', maxLength: 120_000 };

function definition(name, description, required, properties, devClient) {
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['client', ...required],
      properties: { client: { type: 'string', enum: [devClient] }, ...properties },
    },
  };
}

export function getWorkflowTools(config = loadConfig({ allowExample: true })) {
  const devClient = config.devClient ?? '500';
  const testClient = config.testClient ?? '600';
  const qasClient = config.qasClient ?? '800';
  const devSid = config.systems?.DEV?.sid ?? 'DEV';
  const qasSid = config.systems?.QAS?.sid ?? 'QAS';
  const requestSchema = { type: 'string', pattern: getRequestRegex(config).source };
  const copyProgram = config.copyReport?.program ?? 'Z_COPY_REPORT';
  const tileSpec = config.fioriTile ?? {};
  const tools = [];

  if (config.testData?.enabled !== false) {
    tools.push(getTestDataTool(config));
  }

  if (tileSpec.enabled) {
    tools.push(
      definition(
        'SAPFioriTile',
        `Inspect ${tileSpec.semanticObject}-${tileSpec.action} in CONF/${devClient}, CUST/${devClient} and CUST/${testClient}. Use the original CTS requests to create missing links and run SCC1 after verifying its scope.`,
        ['action'],
        {
          action: { type: 'string', enum: ['inspect', 'maintain_500', 'ensure_to_600', 'trial_copy_600', 'copy_to_600'] },
          expectedPlan: planSnapshot,
          copyRequest: requestSchema,
        },
        devClient,
      ),
    );
  }

  tools.push(
    definition(
      'SAPTransportImport',
      `Preview an exact original ${devSid} CTS request. Release its tasks and parent, then import that single request to ${qasSid}/${qasClient} and read its final log. Requires QAS authorization for the supplied request.`,
      ['action', 'request'],
      {
        action: { type: 'string', enum: ['plan', 'status', 'execute'] },
        request: requestSchema,
        expectedPlan: planSnapshot,
        targetClient: { type: 'string', enum: [qasClient] },
        logBrowserPage: { ...orcaPageSchema, description: `Optional existing Orca tab showing the precise ${qasSid}/${qasClient} STMS request log.` },
      },
      devClient,
    ),
    definition(
      'SAPRunReport',
      `Run a registered ${devSid}/${devClient} report. ${copyProgram} accepts an original CTS request and verifies the exact linked type-T released copy. Status follows verified SAP records.`,
      ['action', 'program', 'request'],
      {
        action: { type: 'string', enum: ['status', 'execute'] },
        program: { type: 'string', enum: [copyProgram] },
        request: requestSchema,
        copyRequest: requestSchema,
      },
      devClient,
    ),
  );

  return tools;
}

function fail(message) {
  throw new WorkflowError(message);
}

function validate(toolDef, args) {
  if (!toolDef) fail('当前配置未启用该工作流工具。');
  const schema = toolDef.inputSchema;
  for (const key of schema.required) {
    if (!Object.hasOwn(args, key)) fail(`缺少参数 ${key}。`);
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) fail(`未知参数 ${key}。`);
    const rule = schema.properties[key];
    if (typeof value !== rule.type || (rule.enum && !rule.enum.includes(value))
        || (rule.pattern && !new RegExp(rule.pattern).test(value))
        || (rule.maxLength && value.length > rule.maxLength)) {
      fail(`参数 ${key} 不符合工具定义。`);
    }
  }
}

const quote = value => "'" + value.replaceAll("'", "''") + "'";
const sqlList = values => values.map(quote).join(', ');
const distinct = values => [...new Set(values)].sort();
const snapshot = value => JSON.stringify(value);

async function query(ctx, client, sql, maxRows = 500) {
  const result = await ctx.arc(client, 'SAPQuery', { action: 'sql', sql, maxRows });
  if (!Array.isArray(result.rows) || result.rowLimitReached || result.rows.length >= maxRows) {
    fail(`SAP ${client} 查询结果未完整返回。`);
  }
  return result.rows;
}

async function readRequest(ctx, id) {
  const devClient = ctx.config.devClient ?? '500';
  const detail = await ctx.arc(devClient, 'SAPTransport', { action: 'get', id, resultFormat: 'structured' });
  if (detail.id !== id || !Array.isArray(detail.tasks)) fail(`无法核对 CTS 父请求 ${id}。`);
  const tasks = detail.tasks.map(task => ({ id: task.id, status: task.status })).sort((a, b) => a.id.localeCompare(b.id));
  const selected = sqlList([id, ...tasks.map(task => task.id)]);
  const [objects, keys] = await Promise.all([
    query(ctx, devClient, `SELECT trkorr, pgmid, object, obj_name FROM e071 WHERE trkorr IN (${selected}) AND pgmid <> 'CORR'`),
    query(ctx, devClient, `SELECT trkorr, pgmid, object, objname, tabkey FROM e071k WHERE trkorr IN (${selected})`),
  ]);
  const objectIds = distinct(objects.map(({ PGMID, OBJECT, OBJ_NAME }) => `${PGMID} ${OBJECT} ${OBJ_NAME}`));
  const keyIds = distinct(keys.map(({ PGMID, OBJECT, OBJNAME, TABKEY }) => JSON.stringify([PGMID, OBJECT, OBJNAME, TABKEY])));
  return {
    request: id,
    type: detail.type,
    target: detail.target,
    status: detail.status,
    description: detail.description,
    tasks,
    objects: objectIds,
    keys: keyIds,
    expectedPlan: snapshot([id, detail.type, detail.target, objectIds, keyIds]),
  };
}

async function assertPlan(ctx, original) {
  const current = await readRequest(ctx, original.request);
  if (current.expectedPlan !== original.expectedPlan) fail('CTS 对象或键已变化，请重新核对计划。');
  return current;
}

async function readTileRows(ctx, client, table, parentId) {
  const rows = [];
  let cursor = '';
  for (;;) {
    const result = await ctx.arc(client, 'SAPQuery', {
      action: 'sql',
      maxRows: 85,
      sql: `SELECT id, configuration, url, basechipid, referencechipid FROM ${table} WHERE parentid = ${quote(parentId)} AND id > ${quote(cursor)} ORDER BY id`,
    });
    if (!Array.isArray(result.rows) || (result.rowLimitReached && result.rows.length === 0)) fail('磁贴缓存查询未完整返回。');
    rows.push(...result.rows);
    if (!result.rowLimitReached && result.rows.length < 85) return rows;
    const next = result.rows.at(-1)?.ID;
    if (!next || next <= cursor || rows.length > 1500) fail('磁贴缓存分页未完成。');
    cursor = next;
  }
}

function tileFields(row) {
  try {
    const fields = JSON.parse(row.CONFIGURATION);
    return typeof fields.tileConfiguration === 'string' ? JSON.parse(fields.tileConfiguration) : fields;
  } catch {
    return {};
  }
}

async function inspectTile(ctx) {
  const tileSpec = ctx.config.fioriTile;
  const semantic = tileSpec.semanticObject;
  const devClient = ctx.config.devClient ?? '500';
  const testClient = ctx.config.testClient ?? '600';
  const catalog = id => 'X-SAP-UI2-CATALOGPAGE:' + id;
  const [semantics, original, fromBusiness, fromGroup, toBusiness, toGroup, workbench, customizing] = await Promise.all([
    query(ctx, devClient, `SELECT sem_obj FROM /ui2/semobjc WHERE sem_obj = ${quote(semantic)}`, 2),
    readTileRows(ctx, devClient, '/ui2/pb_c_chip', catalog(tileSpec.technicalCatalog)),
    readTileRows(ctx, devClient, '/ui2/pb_c_chipm', catalog(tileSpec.businessCatalog)),
    readTileRows(ctx, devClient, '/ui2/pb_c_chipm', tileSpec.group),
    readTileRows(ctx, testClient, '/ui2/pb_c_chipm', catalog(tileSpec.businessCatalog)),
    readTileRows(ctx, testClient, '/ui2/pb_c_chipm', tileSpec.group),
    readRequest(ctx, tileSpec.workbench),
    readRequest(ctx, tileSpec.customizing),
  ]);
  const matchesIntent = row => {
    const config = tileFields(row);
    return (config.semantic_object === semantic && config.semantic_action === tileSpec.action)
      || (config.navigation_semantic_object === semantic && config.navigation_semantic_action === tileSpec.action)
      || (row.URL ?? '').endsWith('#' + semantic + '-' + tileSpec.action);
  };
  const originals = original.filter(matchesIntent).map(row => {
    const config = tileFields(row);
    return { id: row.ID, kind: row.BASECHIPID?.endsWith(':/UI2/ACTION') ? 'mapping' : 'tile', url: config.url, component: config.ui5_component };
  });
  const inspectClient = (business, group) => {
    const references = business.filter(row => originals.some(chip => chip.id === row.REFERENCECHIPID) || matchesIntent(row))
      .map(row => ({ id: row.ID, reference: row.REFERENCECHIPID }));
    return {
      references,
      memberships: group.filter(row => references.some(ref => ref.id === row.BASECHIPID))
        .map(row => ({ id: row.ID, base: row.BASECHIPID })),
    };
  };
  const source = inspectClient(fromBusiness, fromGroup);
  const target = inspectClient(toBusiness, toGroup);
  const problems = [];
  const scopeProblems = [];
  if (semantics.length !== 1) scopeProblems.push(`${devClient} 没有唯一语义对象。`);
  if (originals.filter(o => o.kind === 'tile').length !== 1 || originals.filter(o => o.kind === 'mapping').length !== 1) {
    problems.push('CONF 未回读唯一磁贴和唯一映射。');
  }
  if (!originals.some(o => o.kind === 'mapping' && o.component === tileSpec.component
      && o.url?.toLowerCase() === tileSpec.url)) problems.push('CONF 目标映射未核对到实际组件和 URL。');
  if (source.references.length !== 2 || source.memberships.length !== 1
      || !originals.every(item => source.references.filter(ref => ref.reference === item.id).length === 1)) {
    problems.push(`${devClient} CUST 未回读完整且唯一的目录引用链。`);
  }
  if (!workbench.tasks.some(t => t.id === tileSpec.workbenchTask) || !customizing.tasks.some(t => t.id === tileSpec.customizingTask)
      || workbench.type !== 'K' || customizing.type !== 'W'
      || !(tileSpec.technicalConfigs ?? []).every(id => workbench.objects.includes('R3TR WDCC ' + id))
      || !workbench.keys.some(entry => {
        const [, , table, key] = JSON.parse(entry);
        return table === '/UI2/SEMOBJC' && key.trim() === semantic;
      })
      || !customizing.keys.some(k => k.includes(tileSpec.businessConfig))
      || !customizing.keys.some(k => k.includes(tileSpec.groupConfig))) scopeProblems.push('原请求的子任务或目录/分组键已变化。');
  const relevantTables = new Set(['WDY_CONF_UDEF', 'WDY_CONF_USER', 'WDY_CONF_USERT', 'WDY_CONF_USERT2']);
  const outOfScopeKeys = customizing.keys.filter(entry => {
    const [, , table, key] = JSON.parse(entry);
    return !relevantTables.has(table) || ![tileSpec.businessConfig, tileSpec.groupConfig].some(id => key.includes(id));
  });
  if (outOfScopeKeys.length || customizing.objects.some(o => o !== 'R3TR TDAT WDY_CONF_USER')) {
    scopeProblems.push('原定制请求含磁贴目录和分组之外的对象或键，SCC1 不能把这些内容限定为本磁贴。');
  }
  const otherRows = (rows, excluded) => rows.filter(row => !excluded.some(item => item.id === row.ID));
  const fromOther = [otherRows(fromBusiness, source.references), otherRows(fromGroup, source.memberships)];
  const toOther = [otherRows(toBusiness, target.references), otherRows(toGroup, target.memberships)];
  if (snapshot(fromOther) !== snapshot(toOther)) scopeProblems.push(`${devClient}/${testClient} 的目录或组还存在本意图之外的差异。`);
  const duplicate = ['tile', 'mapping'].some(kind => originals.filter(o => o.kind === kind).length > 1)
    || source.memberships.length > 1 || target.memberships.length > 1 || source.references.length > 2 || target.references.length > 2;
  if (duplicate) scopeProblems.push('当前有重复磁贴、映射或引用，需先核对实例。');
  const readyToCopy = problems.length === 0;
  return {
    specification: tileSpec,
    semanticObjectExists: semantics.length === 1,
    originals,
    source,
    target,
    workbench,
    customizing,
    outOfScopeKeys,
    scopeProblems,
    problems: [...problems, ...scopeProblems],
    readyToCopy,
    expectedPlan: snapshot([workbench.expectedPlan, customizing.expectedPlan, originals, source, target, scopeProblems]),
    alreadyIn600: readyToCopy
      && target.references.length === 2 && target.memberships.length === 1
      && snapshot(source) === snapshot(target),
  };
}

async function pendingMutation(key, run, stateDir) {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, key + '.json');
  let handle;
  try {
    handle = await open(path, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') fail('既有 SAP 提交待核对，请先读实际状态再续办。');
    throw error;
  }
  try {
    await handle.writeFile(JSON.stringify({ startedAt: new Date().toISOString() }));
    await handle.sync();
  } finally {
    await handle.close();
  }
  const result = await run();
  if (result.completed) await unlink(path);
  return result;
}

async function clearPending(key, stateDir) {
  try {
    await unlink(join(stateDir, key + '.json'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function tileWorkflow(args, ctx) {
  const tileSpec = ctx.config.fioriTile;
  const devClient = ctx.config.devClient ?? '500';
  const testClient = ctx.config.testClient ?? '600';
  const stateDir = getWorkflowStateDir(ctx.config);
  const track = ctx.pendingMutation ?? ((key, run) => pendingMutation(key, run, stateDir));
  let state = await inspectTile(ctx);
  const isolatedRequest = args.copyRequest ? await readRequest(ctx, args.copyRequest) : undefined;
  const plan = current => isolatedRequest ? snapshot([current.expectedPlan, isolatedRequest.expectedPlan]) : current.expectedPlan;
  const result = current => ({ ...current, expectedPlan: plan(current), ...(isolatedRequest && { isolatedRequest }) });
  if (args.action === 'inspect') return result(state);
  if (plan(state) !== args.expectedPlan) fail('请先读取磁帖计划并核对 expectedPlan。');
  const maintainOnly = args.action === 'maintain_500';
  const broadRequest = message => message.startsWith('原定制请求含');
  const clientScope = message => message.startsWith(`${devClient}/${testClient} 的目录`);
  const blocking = current => current.scopeProblems.filter(problem =>
    !(maintainOnly && (broadRequest(problem) || clientScope(problem))) && !(isolatedRequest && broadRequest(problem)));
  const checkIsolatedRequest = current => {
    if (!isolatedRequest) return;
    const keys = current.customizing.keys.filter(key => !current.outOfScopeKeys.includes(key));
    if (isolatedRequest.type !== 'W' || isolatedRequest.request === current.customizing.request
        || isolatedRequest.objects.length !== 1 || isolatedRequest.objects[0] !== 'R3TR TDAT WDY_CONF_USER'
        || snapshot(isolatedRequest.keys) !== snapshot(keys)) fail('隔离定制请求的对象或键与原请求的目标目录、分组键不一致。');
  };
  if (state.alreadyIn600) {
    if (isolatedRequest) {
      checkIsolatedRequest(state);
      await clearPending('SCC1-' + isolatedRequest.request, stateDir);
    }
    return { ...result(state), completed: true };
  }
  if (blocking(state).length) return { ...result(state), blocked: true };
  if (!maintainOnly) checkIsolatedRequest(state);
  const changes = [];
  if ((args.action === 'ensure_to_600' || maintainOnly) && !state.readyToCopy) {
    if (state.workbench.status !== 'D' || state.customizing.status !== 'D'
        || !state.workbench.tasks.some(t => t.id === tileSpec.workbenchTask && t.status === 'D')
        || !state.customizing.tasks.some(t => t.id === tileSpec.customizingTask && t.status === 'D')) {
      fail('原 CTS 父请求及子任务须保持可修改才可保存磁贴。');
    }
    const mapping = state.originals.find(o => o.kind === 'mapping');
    if (mapping && (mapping.component !== tileSpec.component || mapping.url?.toLowerCase() !== tileSpec.url)) {
      fail('已有目标映射的组件或 URL 不匹配，请核对现有条目。');
    }
    const originalTile = state.originals.find(o => o.kind === 'tile');
    if (!mapping || !originalTile) {
      changes.push(await ctx.gui.designer(tileSpec, { mapping: !mapping, tile: !originalTile }, ctx));
      state = await inspectTile(ctx);
    }
    if (blocking(state).length) return { ...result(state), changes, blocked: true };
    const references = state.originals.map(o => ({
      kind: o.kind,
      count: state.source.references.filter(ref => ref.reference === o.id).length,
    }));
    if (references.length !== 2 || references.some(ref => ref.count > 1)
        || state.source.references.some(ref => !state.originals.some(item => item.id === ref.reference))) {
      return { ...result(state), changes, blocked: true };
    }
    const referenceMapping = references.some(ref => ref.kind === 'mapping' && !ref.count);
    const referenceTile = references.some(ref => ref.kind === 'tile' && !ref.count);
    if (referenceMapping || referenceTile || !state.source.memberships.length) {
      changes.push(await ctx.gui.designer(tileSpec, { referenceMapping, referenceTile, group: !state.source.memberships.length }, ctx));
      state = await inspectTile(ctx);
    }
  }
  if (maintainOnly) return { ...result(state), changes, completed: state.readyToCopy };
  if (!state.readyToCopy || blocking(state).length) return { ...result(state), changes, blocked: true };
  checkIsolatedRequest(state);
  const copy = isolatedRequest ?? state.customizing;
  if (args.action === 'trial_copy_600') {
    const receipt = await ctx.gui.scc1(copy.request, copy.tasks.some(t => t.status !== 'R'), { ...ctx, testRun: true });
    return { ...result(state), receipt };
  }
  return ctx.gui.scc1(copy.request, copy.tasks.some(t => t.status !== 'R'), {
    ...ctx,
    submit: run => track('SCC1-' + copy.request, async () => {
      const current = await inspectTile(ctx);
      if (current.expectedPlan !== state.expectedPlan || !current.readyToCopy || blocking(current).length) {
        fail('SCC1 确认前配置或请求范围已变化。');
      }
      if (isolatedRequest) await assertPlan(ctx, isolatedRequest);
      const receipt = await run();
      const after = await inspectTile(ctx);
      return { ...result(after), changes, receipt, completed: after.alreadyIn600 };
    }),
  });
}

async function transportWorkflow(args, ctx) {
  const devClient = ctx.config.devClient ?? '500';
  const qasClient = ctx.config.qasClient ?? '800';
  const qasSid = ctx.config.systems?.QAS?.sid ?? 'QAS';
  const excluded = ctx.config.copyReport?.excludedRequests ?? [];
  const state = await readRequest(ctx, args.request);
  if (args.action === 'plan') return state;
  if (args.targetClient !== qasClient) fail(`导入及其状态查询须显式选择 targetClient=${qasClient}。`);
  if (state.target !== qasSid || !['K', 'W'].includes(state.type) || !state.objects.length) {
    fail(`该请求不是有对象且目标为 ${qasSid} 的原始 CTS 请求。`);
  }
  if (excluded.includes(state.request)) fail(`该请求已被配置排除在本次 ${qasClient} 导入范围之外。`);
  const log = args.logBrowserPage ? code => readOrcaStmsLog(args.logBrowserPage, args.request, code, ctx.config) : undefined;
  const gui = { ...ctx, description: state.description, readLog: log };
  if (args.action === 'status') {
    if (state.status !== 'R') return { ...state, completed: false };
    return { ...state, import: await ctx.gui.stms(state.request, false, gui) };
  }
  if (args.expectedPlan !== state.expectedPlan) fail(`请核对 ${devClient} CTS 对象、键及 expectedPlan。`);
  const release = [];
  if (state.status !== 'R' || state.tasks.some(t => t.status !== 'R')) {
    const beforeRelease = await assertPlan(ctx, state);
    for (const task of beforeRelease.tasks.filter(t => t.status !== 'R')) {
      release.push(await ctx.arc(devClient, 'SAPTransport', { action: 'release', id: task.id, resultFormat: 'structured', timeoutSeconds: 30 }));
    }
    const afterTasks = await assertPlan(ctx, state);
    if (afterTasks.tasks.some(t => t.status !== 'R')) fail('至少一个子任务未回读为 R。');
    if (afterTasks.status !== 'R') release.push(await ctx.arc(devClient, 'SAPTransport', {
      action: 'release', id: state.request, resultFormat: 'structured', timeoutSeconds: 45,
    }));
  }
  const after = await assertPlan(ctx, state);
  if (after.status !== 'R' || after.tasks.some(t => t.status !== 'R')) fail('父请求及子任务未全部回读为 R。');
  return { ...after, release, import: await ctx.gui.stms(after.request, true, { ...gui, description: after.description }) };
}

async function copyCandidates(ctx, original) {
  const devClient = ctx.config.devClient ?? '500';
  const prefix = ctx.config.transport?.copyDescriptionPrefix ?? '副本: ';
  return query(
    ctx,
    devClient,
    `SELECT DISTINCT a~trkorr, a~trstatus, a~tarsystem FROM e070 AS a INNER JOIN e07t AS t ON t~trkorr = a~trkorr WHERE a~trfunction = 'T' AND t~as4text LIKE ${quote(prefix + original + ' -%')}`,
    100,
  );
}

async function verifyCopy(ctx, original, candidate) {
  const copy = await readRequest(ctx, candidate);
  if (copy.type !== 'T' || copy.target !== original.target
      || snapshot(copy.objects) !== snapshot(original.objects) || snapshot(copy.keys) !== snapshot(original.keys)) {
    fail(`副本 ${candidate} 的类型、目标、对象或键与原请求不一致。`);
  }
  return { copy, completed: copy.status === 'R', original: original.request };
}

async function runCopyReport(args, ctx) {
  const stateDir = getWorkflowStateDir(ctx.config);
  const track = ctx.pendingMutation ?? ((key, run) => pendingMutation(key, run, stateDir));
  const copyProgram = ctx.config.copyReport?.program ?? 'Z_COPY_REPORT';
  const original = await readRequest(ctx, args.request);
  if (!['K', 'W'].includes(original.type) || !original.target || !original.objects.length) {
    fail(`${copyProgram} 需要有目标和对象的原始 CTS 父请求。`);
  }
  const linked = await copyCandidates(ctx, original.request);
  if (args.copyRequest) {
    if (!linked.some(row => row.TRKORR === args.copyRequest)) fail('所给副本号未核对到对应原请求。');
    return verifyCopy(ctx, original, args.copyRequest);
  }
  if (linked.length === 1) return verifyCopy(ctx, original, linked[0].TRKORR);
  if (linked.length > 1) return { original: original.request, candidates: linked, completed: false, ambiguous: true };
  if (args.action === 'status') return { original: original.request, candidates: [], completed: false };
  return ctx.gui.copyReport(original.request, {
    ...ctx,
    submit: run => track(`${copyProgram}-${original.request}`, async () => {
      await assertPlan(ctx, original);
      if ((await copyCandidates(ctx, original.request)).length) fail('已存在相关副本，请从实际状态继续。');
      let receipt;
      try {
        receipt = await run();
      } catch (error) {
        const matches = await copyCandidates(ctx, original.request);
        if (matches.length > 1) return { original: original.request, candidates: matches, completed: false, ambiguous: true };
        if (matches.length !== 1) throw error;
        receipt = { copyRequest: matches[0].TRKORR, source: 'E070/E07T exact original linkage after interrupted WebGUI' };
      }
      let observed;
      for (let attempt = 0; attempt < 8; attempt++) {
        const matches = await copyCandidates(ctx, original.request);
        if (matches.length > 1) return { original: original.request, candidates: matches, receipt, completed: false, ambiguous: true };
        if (matches[0]?.TRKORR === receipt.copyRequest) {
          observed = await verifyCopy(ctx, original, receipt.copyRequest);
          if (observed.completed) return { ...observed, receipt };
        }
        if (attempt < 7) await delay(1200, undefined, { signal: ctx.signal });
      }
      return { original: original.request, ...observed, receipt, completed: false };
    }),
  });
}

function createDefaultGui(config) {
  const stateDir = getWorkflowStateDir(config);
  const qasClient = config.qasClient ?? '800';
  return {
    testData: runTestData,
    designer: maintainOrcaDesigner,
    copyReport: runCopyReportWithRecovery,
    scc1: runScc1,
    async stms(id, execute, ctx) {
      const key = `STMS-${qasClient}-${id}`;
      const result = await runStms(id, execute, { ...ctx, submit: run => pendingMutation(key, run, stateDir) });
      if (result.completed) await clearPending(key, stateDir);
      return result;
    },
  };
}

export async function callWorkflow(name, args, options) {
  const config = options.config ?? loadConfig({ allowExample: true });
  const stateDir = getWorkflowStateDir(config);
  const workflows = new Map([
    ['SAPTestData', (input, ctx) => testDataWorkflow(input, ctx, ctx.pendingMutation ?? ((key, run) => pendingMutation(key, run, stateDir)))],
    ['SAPFioriTile', tileWorkflow],
    ['SAPTransportImport', transportWorkflow],
    ['SAPRunReport', runCopyReport],
  ]);
  const startedAt = new Date().toISOString();
  const start = performance.now();
  let sapWaitMs = 0;
  let arcWaitMs = 0;
  let webGuiWaitMs = 0;
  let webGuiCalls = 0;
  let sapCalls = 0;
  let callsRunning = 0;
  let firstRequestStart = 0;
  const ctx = {
    ...options,
    config,
    gui: Object.fromEntries(Object.entries(options.gui ?? createDefaultGui(config)).map(([fnName, run]) => [fnName, async (...params) => {
      const started = performance.now();
      webGuiCalls++;
      try {
        return await run(...params);
      } finally {
        webGuiWaitMs += performance.now() - started;
      }
    }])),
    arc: async (...params) => {
      const started = performance.now();
      sapCalls++;
      if (callsRunning++ === 0) firstRequestStart = started;
      try {
        return await options.arc(...params);
      } finally {
        const end = performance.now();
        sapWaitMs += end - started;
        if (--callsRunning === 0) arcWaitMs += end - firstRequestStart;
      }
    },
  };
  let output;
  let isError = false;
  try {
    const toolDefs = getWorkflowTools(config);
    validate(toolDefs.find(tool => tool.name === name), args);
    const handler = workflows.get(name);
    if (!handler) fail(`未知工作流工具：${name}。`);
    output = await handler(args, ctx);
    if (name === 'SAPTestData' && !output.completed) isError = true;
  } catch (error) {
    isError = true;
    output = { message: error instanceof WorkflowError ? error.message : 'MCP 流程中断，请先核对实际 SAP 状态。' };
  }
  const result = {
    ...output,
    trace: {
      startedAt,
      endedAt: new Date().toISOString(),
      wallMs: Math.round(performance.now() - start),
      arcWaitMs: Math.round(arcWaitMs),
      arcWaitMsTotal: Math.round(sapWaitMs),
      arcCalls: sapCalls,
      webGuiWaitMs: Math.round(webGuiWaitMs),
      webGuiCalls,
    },
  };
  return { ...(isError && { isError }), content: [{ type: 'text', text: JSON.stringify(result) }] };
}
