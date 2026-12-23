import { execFile } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { findOrcaExecutable, getRepoRoot, getRequestBodyRegex, loadConfig } from './sap-config.mjs';
import { browserUrl } from './sap-credentials.mjs';
import { WorkflowError, readWebGuiCredentials, runCopyReportGui } from './sap-webgui.mjs';

const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function orca(args, signal, input) {
  const executable = findOrcaExecutable();
  return new Promise((resolve, reject) => {
    const child = execFile(executable, [...args, '--json'], {
      cwd: getRepoRoot(),
      signal,
      timeout: 32_000,
      maxBuffer: 2_000_000,
    }, (error, output) => {
      let result;
      try {
        result = JSON.parse(output.replace(/^(?:Warning:[^\n]*\n)*/, ''));
      } catch {
        reject(new WorkflowError(`Orca SE38 ${args[0]} 无有效响应（${error?.code ?? 'invalid_response'}）。`));
        return;
      }
      if (result.ok) resolve(result.result);
      else reject(new WorkflowError(`Orca SE38 ${args[0]} 未完成（${result.error?.code ?? 'unknown'}）。`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function control(snapshot, pattern) {
  const matches = snapshot.split('\n').filter(line => pattern.test(line) && !line.includes('[disabled'));
  const ref = matches.length === 1 && matches[0].match(/\bref=(e\d+)(?=[,\]])/)?.[1];
  return ref ? '@' + ref : undefined;
}

export async function runOrcaCopyReport(request, { signal, submit, verifyOnly = false, config = loadConfig() } = {}) {
  const devClient = config.devClient ?? '500';
  const devSid = config.systems?.DEV?.sid ?? 'DEV';
  const report = config.copyReport ?? {};
  const program = report.program ?? 'Z_COPY_REPORT';
  const screen = report.screen ?? `${program}/1000`;
  const requestFieldName = report.requestField ?? 'P_TRKORR';
  const bodyPattern = getRequestBodyRegex(config).source;

  const systemButton = new RegExp(`button "${escape(devSid)} \\(${escape(devClient)}\\)"`);
  const programField = /textbox "(?:程序|Program)"/;
  const requestField = new RegExp(`textbox "${escape(requestFieldName)}"`);
  const executeButton = /button "(?:执行|Execute)(?:\s+(?:加重|Emphasized|\(F8\)))?\s*"/;
  const selectScreen = new RegExp(`menuitemradio "(?:屏幕|Screen) ${escape(screen)}"`);
  const transaction = /menuitemradio "(?:事务|Transaction) SE38"/;
  const loginButton = /button "(?:登录|Log On)(?:\s+(?:强调|Emphasized))?\s*"/;
  const loginClient = new RegExp(`textbox "(?:集团|客户端|Client)[^"]*"[^\\n]*: ${escape(devClient)}\\s*$`, 'm');

  const url = browserUrl(devClient, 'webgui', undefined, config);
  url.searchParams.set('~transaction', 'SE38');
  const start = performance.now();
  const { profile } = await orca(['tab', 'profile', 'create', '--label', `ARC ${program} ${devClient}`, '--scope', 'isolated'], signal);
  let page;
  let actions = 0;
  let snapshots = 0;
  let login = 'current session';
  let submissionAttempted = false;
  let receiptObserved = false;
  const call = (args, input) => orca([...args, '--page', page], signal, input);
  const wait = async (find, label, timeout = 42_000) => {
    const until = performance.now() + timeout;
    do {
      const capture = await call(['snapshot', '--full']);
      snapshots++;
      const current = new URL(capture.url);
      if (current.origin !== url.origin || current.pathname !== url.pathname
          || (current.searchParams.has('sap-client') && current.searchParams.get('sap-client') !== devClient)) {
        throw new WorkflowError(`Orca SE38 页面偏离已核对的 ${devSid}/${devClient} WebGUI。`);
      }
      const text = typeof capture.snapshot === 'string' ? capture.snapshot : capture.snapshot?.tree;
      if (typeof text !== 'string') throw new WorkflowError('Orca SE38 未返回完整的可访问性快照。');
      const outcome = find(text);
      if (outcome) return { value: outcome, url: current.href };
      await delay(400, undefined, { signal });
    } while (performance.now() < until);
    throw new WorkflowError(`Orca SE38 未确认「${label}」。`);
  };
  const act = (verb, target, args = [], input) => {
    actions++;
    return call([verb, '--element', target.value, '--expect-url', target.url, ...args], input);
  };
  try {
    ({ browserPageId: page } = await orca(['tab', 'create', '--url', url.href, '--profile', profile.id], signal));
    const entry = await wait(text => {
      if (control(text, loginButton)) {
        if (!loginClient.test(text)) throw new WorkflowError(`Orca SE38 未回读到登录客户端 ${devClient}。`);
        return 'login';
      }
      return systemButton.test(text) && transaction.test(text) && !!control(text, programField);
    }, `登录表单或 ${devSid}/${devClient} 的 SE38`);
    if (entry.value === 'login') {
      const local = await readWebGuiCredentials(devClient, 'developer', config);
      await act('fill', { ...entry, value: '#sap-user' }, ['--value-stdin'], local.username);
      await act('fill', { ...entry, value: '#sap-password' }, ['--value-stdin'], local.password);
      await act('click', await wait(text => control(text, loginButton), '登录按钮'));
      login = 'login form submitted';
    }
    const editor = await wait(text => systemButton.test(text) && transaction.test(text) && control(text, programField), `${devSid}/${devClient} SE38 程序输入框`);
    await act('fill', editor, ['--value', program]);
    await act('click', await wait(text => systemButton.test(text) && transaction.test(text)
      && new RegExp(`textbox "(?:程序|Program)"[^\\n]*: ${escape(program)}\\s*$`, 'm').test(text)
      && control(text, executeButton), `SE38 中已输入 ${program}`));
    const selection = await wait(text => systemButton.test(text) && selectScreen.test(text)
      && control(text, requestField), `${devSid}/${devClient} ${screen} 和 ${requestFieldName}`);
    if (verifyOnly) {
      return {
        driver: 'orca',
        login,
        screen,
        field: requestFieldName,
        actions,
        snapshots,
        webGuiMs: Math.round(performance.now() - start),
      };
    }
    await act('fill', selection, ['--value', request]);
    const confirmedRequest = new RegExp(`textbox "${escape(requestFieldName)}"[^\\n]*: ${escape(request)}\\s*$`, 'm');
    const run = async () => {
      const execute = await wait(text => systemButton.test(text) && selectScreen.test(text)
        && confirmedRequest.test(text) && control(text, executeButton), '提交前回读原请求号');
      submissionAttempted = true;
      await act('click', execute);
      const idLineRegex = new RegExp(`^\\s*- StaticText "(${bodyPattern})\\s*"`, 'gm');
      const receipt = await wait(text => {
        if (/dialog "(?:对象检查|Object Check)"/.test(text)) {
          throw new WorkflowError(`${program} 已提交，SAP 停在对象检查确认，请按原请求核对实际副本。`);
        }
        const ids = [...new Set([...text.matchAll(idLineRegex)].map(match => match[1]))]
          .filter(id => id !== request);
        if (ids.length === 1) return ids[0];
        if (/menuitemradio "(?:事务|Transaction) S000"/.test(text)) {
          throw new WorkflowError(`${program} 执行后返回 S000，页面无副本号。`);
        }
        return false;
      }, `${program} 列表回执`, 35_000);
      receiptObserved = true;
      return { copyRequest: receipt.value, source: `Orca SE38 / ${program} ABAP list` };
    };
    const result = submit ? await submit(run) : await run();
    return { ...result, login, actions, snapshots, webGuiMs: Math.round(performance.now() - start) };
  } finally {
    if (!submissionAttempted || receiptObserved) {
      if (page) await orca(['tab', 'close', '--page', page]).catch(() => {});
      await orca(['tab', 'profile', 'delete', '--profile', profile.id]).catch(() => {});
    }
  }
}

export async function runCopyReportWithRecovery(request, options = {}) {
  let guarded = false;
  const submit = run => {
    if (guarded) throw new WorkflowError('副本报表已进入提交阶段，请核对实际副本。');
    guarded = true;
    return options.submit ? options.submit(run) : run();
  };
  const start = performance.now();
  const attempts = [];
  try {
    const result = await runCopyReportGui(request, { ...options, submit });
    return { ...result, driver: 'chrome', driverAttempts: [{ driver: 'chrome', wallMs: Math.round(performance.now() - start) }] };
  } catch (error) {
    if (guarded || options.signal?.aborted) throw error;
    attempts.push({
      driver: 'chrome',
      wallMs: Math.round(performance.now() - start),
      issue: error instanceof WorkflowError ? error.message : 'SE38 导航或装载失败',
    });
  }
  const fallbackStarted = performance.now();
  try {
    const result = await runOrcaCopyReport(request, { ...options, submit });
    attempts.push({ driver: 'orca', wallMs: Math.round(performance.now() - fallbackStarted) });
    return { ...result, driver: 'orca', driverAttempts: attempts };
  } catch (error) {
    if (guarded || options.signal?.aborted) throw error;
    throw new WorkflowError(`Chrome 和 Orca 均未在提交前打开副本报表选择屏。Chrome ${attempts[0].issue} Orca ${error instanceof WorkflowError ? error.message : 'SE38 导航或装载失败。'}`);
  }
}
