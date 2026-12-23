import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import puppeteer from 'puppeteer-core';
import { findChromeExecutable, getRequestRegex, loadConfig } from './sap-config.mjs';
import { browserUrl, readLogin, readTarget } from './sap-credentials.mjs';

export class WorkflowError extends Error {}

export async function readWebGuiCredentials(client, role = 'developer', config = loadConfig()) {
  try {
    return readLogin(client, role, undefined, config);
  } catch {
    throw new WorkflowError('本机缺少对应的 WebGUI 目标或角色凭据。');
  }
}

async function withSapPage(client, url, run, { signal, role = 'developer', headless = true, waitUntil = 'networkidle0', config = loadConfig() } = {}) {
  const credentials = await readWebGuiCredentials(client, role, config);
  const chrome = findChromeExecutable();
  const browser = await puppeteer.launch({ executablePath: chrome, headless, dumpio: false, signal });
  const started = performance.now();
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 960 });
    page.setDefaultTimeout(20_000);
    const version = (await browser.version()).split('/').at(-1);
    await page.setUserAgent({
      userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`,
    });
    await page.goto(url, { waitUntil, timeout: 30_000 });
    if (new URL(page.url()).origin !== url.origin) throw new WorkflowError('WebGUI 页面来源与 SAP 目标不符。');
    const login = await page.$('input[type=password]');
    if (login) {
      const displayed = await page.$eval('#sap-client', field => field.value);
      if (displayed !== client) throw new WorkflowError('登录表单客户端与工具目标不符。');
      await fill(page, '#sap-user', credentials.username);
      await fill(page, '#sap-password', credentials.password);
      await page.click('#LOGON_BUTTON');
    }
    const result = await run(page, credentials.username);
    return { ...result, webGuiMs: Math.round(performance.now() - started) };
  } finally {
    await browser.close().catch(() => {});
  }
}

export async function withWebGui(client, transaction, run, options = {}) {
  const config = options.config ?? loadConfig();
  const profile = readTarget(client, undefined, config);
  const url = browserUrl(client, 'webgui', undefined, config);
  if (transaction) url.searchParams.set('~transaction', transaction);
  const reportEditor = transaction === 'SE38';
  return withSapPage(client, url, async (page, username) => {
    try {
      await page.waitForFunction((target, transaction) => {
        if (!document.title || document.title === '登录') return false;
        const system = document.body.innerText.includes(target) || (transaction === 'SE38'
          && [...document.querySelectorAll('button,[role=button]')].some(element =>
            element.getClientRects().length && [element.title, element.getAttribute('aria-label')].includes(target)));
        return system && [...document.querySelectorAll('[role=menuitemradio]')].some(element =>
          element.innerText.trim().endsWith(transaction));
      }, { timeout: reportEditor ? 25_000 : 50_000 }, `${profile.sid} (${client})`, transaction);
    } catch {
      if (reportEditor) {
        const state = await page.evaluate(() => {
          if (document.querySelector('input[type=password]')?.getClientRects().length) return '仍显示登录表单';
          if (/ABAP 编辑器|ABAP Editor/.test(document.title)) return '已显示编辑器标题但未核对到系统和事务';
          return '当前页未显示已核对的编辑器或登录表单';
        }).catch(() => '当前页正在导航或不可读');
        throw new WorkflowError(`WebGUI 未确认 ${profile.sid}/${client} 的 SE38 会话，${state}。`);
      }
      throw new WorkflowError(`WebGUI 未确认 ${profile.sid}/${client} 的 ${transaction} 会话。`);
    }
    try {
      return await run(page, username);
    } catch (error) {
      if (error.name === 'TimeoutError') {
        throw new WorkflowError(`WebGUI ${profile.sid}/${client} ${transaction} 步骤等待超时，请核对本次 SAP 提交状态。`);
      }
      throw error;
    }
  }, reportEditor ? { waitUntil: 'domcontentloaded', ...options, config } : { ...options, config });
}

async function fill(page, selector, value) {
  const field = await page.waitForSelector(selector, { visible: true });
  await field.click({ count: 3 });
  await page.keyboard.press('Backspace');
  await field.type(value);
}

const clean = text => text?.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim() ?? '';

async function control(page, names, roles, within) {
  const handle = await page.waitForFunction((names, roles, within) => {
    const normalize = text => (text ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    const scopes = [...document.querySelectorAll('[role=dialog]'), ...document.querySelectorAll('[role=form],form')];
    const scope = within ? scopes.find(element =>
      element.getClientRects().length && [element.innerText, element.getAttribute('aria-label'),
        document.getElementById(element.getAttribute('aria-labelledby'))?.textContent]
        .some(text => text?.includes(within))) : document;
    if (!scope) return false;
    const matches = [...scope.querySelectorAll(roles)].filter(element => {
      if (!element.getClientRects().length || element.getAttribute('aria-disabled') === 'true' || element.disabled) return false;
      const labelled = (element.getAttribute('aria-labelledby') ?? '').split(/\s+/)
        .map(id => document.getElementById(id)?.textContent ?? '').join(' ');
      return [element.getAttribute('aria-label'), element.title, element.innerText, labelled, element.labels?.[0]?.innerText]
        .some(name => names.includes(normalize(name)));
    });
    return matches.length === 1 ? matches[0] : false;
  }, {}, names, roles, within);
  return handle.asElement();
}

const button = (page, names, within) => control(page, names, '[role=button],button', within);
const textbox = (page, names, within) => control(page, names, 'input:not([type=hidden])', within);

async function step(label, run) {
  try {
    return await run();
  } catch (error) {
    if (error.name !== 'TimeoutError') throw error;
    throw new WorkflowError(`WebGUI 等待「${label}」超时，请核对已提交步骤。`);
  }
}

async function setField(page, field, value) {
  await field.click({ count: 3 });
  await page.keyboard.press('Backspace');
  if (value) await field.type(value);
  if (clean(await field.evaluate(e => e.value)) !== value) throw new WorkflowError('WebGUI 输入值回读不符。');
}

async function checked(page, label, value) {
  const role = '[role=checkbox],input[type=checkbox]';
  const box = await control(page, [label], role);
  const state = () => box.evaluate(e => e.checked ?? (e.getAttribute('aria-checked') === 'true'));
  if (await state() !== value) await box.click();
  if (await state() !== value) throw new WorkflowError(`复选框「${label}」回读不符。`);
}

async function exactText(page, value, within) {
  const handle = await page.waitForFunction((value, within) => {
    const root = within ? document.querySelector(within) : document.body;
    if (!root) return false;
    const matches = [...root.querySelectorAll('span,td,div')].filter(e =>
      !e.childElementCount && e.getClientRects().length && e.textContent.trim() === value);
    return matches.length === 1 ? matches[0] : false;
  }, {}, value, within);
  return handle.asElement();
}

export async function runCopyReportGui(request, { signal, headless, submit, config = loadConfig() } = {}) {
  const devClient = config.devClient ?? '500';
  const report = config.copyReport ?? {};
  const program = report.program;
  const screen = report.screen ?? `${program}/1000`;
  const requestLabels = report.requestFieldLabels ?? ['单个显示的请求号的输入字段', report.requestField ?? 'P_TRKORR', '请求/任务', '请求', '传输请求'];
  const requestSource = getRequestRegex(config).source;
  return withWebGui(devClient, 'SE38', async page => {
    await setField(page, await textbox(page, ['程序', 'ABAP 程序名称']), program);
    await (await button(page, ['执行', '执行 (F8)'])).click();
    await page.waitForFunction(expectedScreen => [...document.querySelectorAll('[role=menuitemradio]')].some(e =>
      e.innerText.includes(expectedScreen)), {}, screen);
    await setField(page, await textbox(page, requestLabels), request);
    const execute = await button(page, ['执行', '执行 加重', '执行 (F8)']);
    const run = async () => {
      await execute.click();
      const output = await page.waitForFunction((original, patternSource) => {
        const re = new RegExp(patternSource);
        const main = document.querySelector('[role=main]') ?? document.body;
        const ids = [...new Set([...main.querySelectorAll('[role=region] .lsAbapList__item')]
          .map(element => element.textContent.trim()).filter(text => re.test(text) && text !== original))];
        if (ids.length === 1) return { copyRequest: ids[0] };
        if (/事务\s+S000\b/.test(main.innerText)) return { screen: 'S000' };
        return false;
      }, { timeout: 35_000 }, request, requestSource);
      const receipt = await output.jsonValue();
      if (receipt.screen) throw new WorkflowError(`${program} 执行后返回 SAP 工作台 S000，页面无副本号。`);
      return { ...receipt, source: `SE38 / ${program} ABAP list` };
    };
    return submit ? submit(run) : run();
  }, { signal, headless, config });
}

// Evaluated inside WebGUI: a classic list renders each "|" as a vertical line image.
export function readTestDataList(prefix = 'TDR1') {
  const main = document.querySelector('[role=main]') ?? document.body;
  const text = [...main.querySelectorAll('.lsAbapList__item')]
    .filter(e => e.getClientRects().length)
    .map(e => e.classList.contains('lsAbapList__image--tb') ? '|' : e.textContent)
    .join(' ').trim();
  const re = new RegExp(`${prefix}\\s*\\|\\s*[A-Z_]+\\s*\\|\\s*\\d+\\s*\\|\\s*\\d+`);
  return re.test(text) && text;
}

export async function runTestData(values, { signal, preview, onSubmit, config = loadConfig() }, webGui = withWebGui) {
  const td = config.testData ?? {};
  const client = td.client ?? config.testClient ?? '600';
  const devSid = config.systems?.DEV?.sid ?? 'DEV';
  const program = td.program ?? 'Z_TEST_DATA';
  const screen = td.screen ?? `${program}/1000`;
  const receiptPrefix = td.receiptPrefix ?? 'TDR1';
  return webGui(client, 'SE38', async (page, username) => {
    const session = (user, expectedScreen, expectedSid, expectedClient) => {
      const menu = [...document.querySelectorAll('[role=menuitemradio]')]
        .map(e => e.innerText.trim().replace(/\s+/g, ' '));
      return [`系统 ${expectedSid} (${expectedClient})`, `客户端 ${expectedClient}`, '用户 ' + user, '事务 SE38', '屏幕 ' + expectedScreen]
        .every(value => menu.includes(value));
    };
    await setField(page, await textbox(page, ['程序', 'ABAP 程序名称']), program);
    await (await button(page, ['执行', '执行 (F8)'])).click();
    await page.waitForFunction(session, {}, username, screen, devSid, client);
    const fields = [];
    for (const [name, value] of Object.entries(values)) {
      const field = await textbox(page, [name]);
      await setField(page, field, value);
      fields.push([field, value]);
    }
    const box = await control(page, ['P_TEST'], '[role=checkbox],input[type=checkbox]');
    const getTest = () => box.evaluate(e => {
      if (typeof e.checked === 'boolean') return e.checked;
      const state = e.getAttribute('aria-checked');
      return state === 'true' ? true : state === 'false' ? false : null;
    });
    if (!await getTest()) throw new WorkflowError('选择屏未默认试算。');
    if (!preview) await box.click();
    const execute = await button(page, ['执行', '执行 加重', '执行 (F8)']);
    for (const [field, value] of fields) {
      if (!await field.evaluate((e, expected) => e.value === expected, value)) {
        throw new WorkflowError('选择屏参数回读不符。');
      }
    }
    if (await getTest() !== preview || !await page.evaluate(session, username, screen, devSid, client)) {
      throw new WorkflowError('选择屏会话或试算状态回读不符。');
    }
    signal?.throwIfAborted();
    onSubmit();
    await execute.click();
    const result = await page.waitForFunction(readTestDataList, { timeout: 10_000 }, receiptPrefix);
    return { receipt: await result.jsonValue() };
  }, { signal, waitUntil: 'networkidle0', config });
}

export async function runScc1(request, includeTasks, { signal, headless, submit, testRun = false, config = loadConfig() } = {}) {
  const sourceClient = config.devClient ?? '500';
  const targetClient = config.testClient ?? '600';
  return withWebGui(targetClient, 'SCC1', async page => {
    await setField(page, await textbox(page, ['源集团', '客户端复制的源客户端']), sourceClient);
    await setField(page, await textbox(page, ['传输请求', '请求/任务']), request);
    await checked(page, '将任务包含在请求中', includeTasks);
    await checked(page, '测试运行', testRun);
    const readReceipt = async () => {
      const receipt = await page.waitForFunction(() => {
        const main = document.querySelector('[role=main]') ?? document.body;
        const match = main.innerText.match(/程序运行成功|复制已完成|复制已结束|复制失败|复制取消/);
        return match?.[0] ?? false;
      }, { timeout: 55_000 });
      return { statusText: await receipt.jsonValue(), testRun };
    };
    await (await button(page, ['立即启动', '立即启动 (F8)'])).click();
    if (testRun) return readReceipt();
    const confirmation = await page.waitForFunction((src, dst) => {
      const dialog = [...document.querySelectorAll('[role=dialog]')].find(element =>
        element.getClientRects().length && element.innerText.includes('复制确认'));
      if (!dialog) return false;
      const text = [dialog.innerText, ...[...dialog.querySelectorAll('iframe')].map(f => f.contentDocument?.body?.innerText)]
        .filter(Boolean).join(' ');
      return [src, dst].every(client => new RegExp('\\b' + client + '\\b').test(text));
    }, {}, sourceClient, targetClient);
    await confirmation.dispose();
    const confirm = await button(page, ['是', '是 加重', '继续', '继续复制', '确定', '确定 加重'], '复制确认');
    const run = async () => {
      await confirm.click();
      await page.waitForFunction(element => !element.isConnected || !element.getClientRects().length, {}, confirm);
      return readReceipt();
    };
    return submit ? submit(run) : run();
  }, { signal, headless, config });
}

async function stmsFilter(page, request, qasSid) {
  const filters = await page.$$('[role=region] [role=button]');
  for (const candidate of filters) {
    const match = await candidate.evaluate(e => e.getClientRects().length
      && (e.title === '筛选' || e.getAttribute('aria-label') === '筛选' || /s_b_filt/.test(e.innerHTML)));
    if (match) {
      await candidate.click();
      await setField(page, await textbox(page, ['请求', '请求/任务'], '设置过滤器'), request);
      await (await button(page, ['复制 (Enter)', '复制'], '设置过滤器')).click();
      await page.waitForFunction(request => {
        const queue = document.querySelector('[role=region]');
        return queue?.innerText.includes(request) && ![...document.querySelectorAll('[role=dialog]')].some(e =>
          e.getClientRects().length && e.innerText.includes('设置过滤器'));
      }, {}, request);
      return;
    }
  }
  throw new WorkflowError(`未找到 ${qasSid} 导入队列的请求筛选。`);
}

async function stmsRow(page, request, description, timeout) {
  if (!description) throw new WorkflowError('STMS 需要源系统 CTS 回读的原请求短文本。');
  const resolved = await page.waitForFunction((request, description) => {
    const matches = [...document.querySelectorAll('[role=region] .lsAbapList__item')].filter(e =>
      e.getClientRects().length && (e.title.trim() === description || e.textContent.trim() === description));
    if (matches.length !== 1) return false;
    const cell = matches[0];
    const line = cell.id.match(/^(.*:::)[0-9]+:/)?.[0];
    if (!line) return false;
    const siblings = [...cell.parentElement.children].filter(e => e.id.startsWith(line));
    if (!siblings.some(e => e.textContent.trim() === request)) return false;
    return cell;
  }, timeout ? { timeout } : {}, request, description);
  const cell = resolved.asElement();
  const evidence = await cell.evaluate(element => {
    const line = element.id.match(/^(.*:::)[0-9]+:/)[0];
    return [...element.parentElement.children].filter(e => e.id.startsWith(line)).flatMap(e =>
      [e, ...e.querySelectorAll('[title],[aria-label],img')].flatMap(n =>
        [n.title, n.getAttribute('aria-label'), n.getAttribute('alt')].filter(Boolean)));
  });
  return {
    cell,
    running: evidence.some(text => /导入运行|正在导入|导入已启动/.test(text)),
    awaiting: evidence.some(text => /请求等待导入|尚未执行任何导入步骤/.test(text)),
    code: evidence.map(text => text.match(/返回码\s*=\s*(\d+)/)?.[1]).find(x => x !== undefined),
  };
}

async function stmsLog(page, request, code, description, qasSid, qasClient) {
  const row = await step('选择已完成的队列行', () => stmsRow(page, request, description));
  const startedAt = new Date().toISOString();
  const logStarted = performance.now();
  let browserActions = 0;
  const status = await row.cell.evaluateHandle(element => {
    const line = element.id.match(/^(.*:::)[0-9]+:/)?.[0];
    return [...element.parentElement.children].find(e => e.id.startsWith(line ?? '-') &&
      e.getAttribute('role') === 'img' && /返回码\s*=\s*\d+/.test(e.title)) ?? null;
  });
  if (status.asElement()) {
    await step('双击指定请求的返回码打开日志', () => status.asElement().click({ count: 2 }));
    browserActions++;
  } else {
    await step('点中已完成请求短文本', () => row.cell.click());
    await step('打开请求菜单', async () => (await button(page, ['更多'])).click());
    await step('打开请求的日志', async () =>
      (await control(page, ['日志日志 (Cmd 4)', '日志 (Cmd 4)', '日志'], '[role=menuitem]')).click());
    browserActions += 3;
  }
  const handle = await step('打开指定请求的传输日志概览', () => page.waitForFunction((req, sid) => {
    const text = document.body.innerText;
    return text.includes(req + ' 的日志概览') && text.includes('限制显示到目标系统 ' + sid)
      && /传输日志的概览/.test(document.title + text);
  }, {}, request, qasSid));
  await handle.dispose();
  for (const label of [request, qasSid]) {
    const treeNode = await page.evaluateHandle(label => {
      const cells = [...document.querySelectorAll('[role=region] .lsAbapList__item')];
      const cell = cells.find(e => e.getClientRects().length && e.textContent.trim() === label);
      const line = cell?.id.match(/^(.*:::)[0-9]+:/)?.[0];
      if (!line) return null;
      return [...cell.parentElement.children].find(e => e.id.startsWith(line) && e.getClientRects().length
        && e.innerHTML.includes('sym_plus_folder')) ?? null;
    }, label);
    const expand = treeNode.asElement();
    if (expand) {
      await expand.click();
      browserActions++;
      await page.waitForFunction(node => !node.isConnected || !node.innerHTML.includes('sym_plus_folder'), {}, expand);
    }
  }
  const returnCode = Number(code);
  const stepsHandle = await step('等待指定请求的日志步骤', () => page.waitForFunction(expectedCode => {
    const lines = new Map();
    for (const cell of document.querySelectorAll('[role=region] .lsAbapList__item')) {
      const row = cell.id.match(/^(.*:::)[0-9]+:/)?.[0];
      const value = cell.textContent.replace(/\s+/g, ' ').trim();
      if (!row || !value) continue;
      if (!lines.has(row)) lines.set(row, []);
      lines.get(row).push(value);
    }
    const steps = [...lines.values()].flatMap(cells => {
      const status = cells.find(value => /^\(\d+\)\s*\S/.test(value));
      const time = cells.find(value => /^\d{4}\.\d\d\.\d\d \d\d:\d\d:\d\d$/.test(value));
      const step = cells.slice(0, cells.indexOf(time)).reverse().find(value => /[\u4e00-\u9fffA-Za-z]/.test(value));
      return status && time && step ? [{ step, time, status, returnCode: Number(status.match(/\d+/)[0]) }] : [];
    });
    const hasImport = steps.some(row => row.step === '导入');
    const failedBeforeImport = expectedCode >= 8 && steps.some(row => row.returnCode === expectedCode);
    return (hasImport || failedBeforeImport) ? steps : false;
  }, {}, returnCode));
  const steps = await stepsHandle.jsonValue();
  if (Math.max(...steps.map(row => row.returnCode)) !== returnCode) {
    throw new WorkflowError('指定请求的日志阶段与队列返回码暂未一致。');
  }
  return {
    completed: true, request, system: qasSid, client: qasClient, returnCode, steps,
    outcome: returnCode === 0 ? 'success' : returnCode === 4 ? 'warning' : 'failed',
    warnings: steps.filter(step => step.returnCode === 4),
    logSource: 'STMS WebGUI transfer log',
    logTrace: { startedAt, endedAt: new Date().toISOString(), wallMs: Math.round(performance.now() - logStarted), browserActions },
  };
}

export async function runStms(request, execute, { signal, headless, submit, description, readLog, config = loadConfig() } = {}) {
  const qasSid = config.systems?.QAS?.sid ?? 'QAS';
  const qasClient = config.qasClient ?? '800';
  return withWebGui(qasClient, 'STMS', async page => {
    const readTerminal = async code => {
      if (!readLog) return stmsLog(page, request, code, description, qasSid, qasClient);
      const log = await readLog(code);
      const returnCode = Number(code);
      return {
        completed: true, request, system: qasSid, client: qasClient, returnCode, ...log,
        outcome: returnCode === 0 ? 'success' : returnCode === 4 ? 'warning' : 'failed',
        warnings: log.steps.filter(step => step.returnCode === 4),
      };
    };
    await step('STMS 导入概览', async () => (await button(page, ['导入概览', '导入概览 (F5)'])).click());
    await step(`打开 ${qasSid} 队列`, async () => {
      await (await exactText(page, qasSid, '[role=region]')).click({ count: 2 });
      await page.waitForFunction(sid => document.title.includes('导入队列') && document.title.includes(sid), {}, qasSid);
    });
    await step('仅筛选请求 ' + request, () => stmsFilter(page, request, qasSid));
    async function refresh() {
      const refreshBtn = await button(page, ['刷新']);
      const queue = await page.$('[role=region]');
      const before = queue ? await queue.evaluate(element => element.innerText) : '';
      await refreshBtn.click();
      await page.waitForFunction((oldQueue, before) => {
        const current = document.querySelector('[role=region]');
        return current && (current !== oldQueue || current.innerText !== before);
      }, {}, queue, before);
    }
    if (!execute) {
      const row = await stmsRow(page, request, description, 2500).catch(error => {
        if (error.name !== 'TimeoutError') throw error;
        return undefined;
      });
      if (row && !row.running && row.code !== undefined && !row.awaiting) return readTerminal(row.code);
    }
    await step(`刷新 ${qasSid} 队列中的指定请求`, refresh);
    let row;
    try {
      row = await step('读取指定 STMS 请求 ' + request, () => stmsRow(page, request, description));
    } catch (error) {
      const observed = await page.evaluate((request, description) => {
        const items = [...document.querySelectorAll('[role=region] .lsAbapList__item')];
        return {
          requestOccurrences: items.filter(e => e.textContent.trim() === request).length,
          descriptionOccurrences: items.filter(e => e.title.trim() === description || e.textContent.trim() === description).length,
          absent: document.body.innerText.includes('针对指定过滤器不存在任何请求'),
        };
      }, request, description);
      if (!(error instanceof WorkflowError)) throw error;
      throw new WorkflowError(`${error.message} SAP 证据 ${JSON.stringify(observed)}`);
    }
    if (!row.running && row.code !== undefined && !row.awaiting) return readTerminal(row.code);
    let initiated = false;
    if (execute && row.awaiting && !row.running) {
      await step('选择单条导入', async () => {
        await row.cell.click();
        await (await button(page, ['更多'])).click();
        await (await control(page, ['导入请求导入请求 (Cmd F11)', '导入请求 (Cmd F11)', '导入请求'], '[role=menuitem]')).click();
      });
      const dialog = '导入传输请求';
      const verifyForm = () => page.waitForFunction((title, request, sid) => {
        const modal = [...document.querySelectorAll('[role=dialog]')].find(e =>
          e.getClientRects().length && e.innerText.includes(title));
        if (!modal) return false;
        const text = element => [element.value, element.textContent, element.getAttribute('aria-label')].filter(Boolean).map(v => v.trim());
        const values = [...modal.querySelectorAll('input:not([type=hidden]),[role=textbox]')].filter(e => e.getClientRects().length).flatMap(text);
        return values.includes(request) && values.includes(sid);
      }, {}, dialog, request, qasSid);
      try {
        await step('核对表单传输请求及目标系统', verifyForm);
      } catch (error) {
        if (!(error instanceof WorkflowError)) throw error;
        const headings = await page.evaluate(() => [...document.querySelectorAll('[role=dialog]')]
          .filter(e => e.getClientRects().length)
          .map(e => e.querySelector('h1,[role=heading]')?.innerText?.trim())
          .filter(name => name && !/\d{6,}/.test(name)).slice(0, 6));
        throw new WorkflowError(error.message + ' 当前对话框：' + (headings.join('、') || '无'));
      }
      await step(`设置目标 ${qasClient}`, async () => {
        await setField(page, await textbox(page, ['目标客户端'], dialog), qasClient);
        await (await button(page, ['继续 (Enter)', '继续'], dialog)).click();
      });
      const title = '开始导入';
      await step('核对最终导入确认框', () => page.waitForFunction((request, title, sid, client) => {
        const dialog = [...document.querySelectorAll('[role=dialog]')].find(e =>
          e.getClientRects().length && e.querySelector('h1,[role=heading]')?.textContent.trim() === title);
        if (!dialog) return false;
        const details = [dialog.innerText, ...[...dialog.querySelectorAll('iframe')]
          .map(frame => frame.contentDocument?.body?.innerText ?? '')].join(' ');
        return details.includes(request) && details.includes(sid) && new RegExp('\\b' + client + '\\b').test(details) && /是否.*导入/.test(details);
      }, {}, request, title, qasSid, qasClient));
      const finalize = async () => {
        await step('确认提交指定请求', async () => (await button(page, ['是', '是 加重', '确定', '确定 加重', '确认'], title)).click());
        initiated = true;
        return await poll();
      };
      return submit ? submit(finalize) : finalize();
    }
    return execute || row.running ? poll() : { request, system: qasSid, client: qasClient, completed: false, status: row.awaiting ? 'waiting' : 'unknown' };

    async function poll() {
      for (let attempt = 0; attempt < 16; attempt++) {
        await delay(3000, undefined, { signal });
        await refresh();
        const state = await stmsRow(page, request, description);
        if (!state.running && !state.awaiting && state.code !== undefined) return readTerminal(state.code);
      }
      return { request, system: qasSid, client: qasClient, completed: false, status: initiated ? 'submitted' : 'in_progress' };
    }
  }, { signal, headless, config });
}
