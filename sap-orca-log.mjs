import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { findOrcaExecutable, loadConfig } from './sap-config.mjs';
import { readTarget } from './sap-credentials.mjs';
import { WorkflowError } from './sap-webgui.mjs';

const run = promisify(execFile);
const pageIdPattern = '^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|popup-[0-9]+)$';
export const orcaPageSchema = { type: 'string', pattern: pageIdPattern };

export async function readOrcaStmsLog(pageId, request, expectedCode, config = loadConfig()) {
  const qasSid = config.systems?.QAS?.sid ?? 'QAS';
  const qasClient = config.qasClient ?? '800';
  let capture;
  try {
    const executable = findOrcaExecutable();
    const { stdout } = await run(executable, ['snapshot', '--page', pageId, '--json'], {
      timeout: 12_000,
      maxBuffer: 1_500_000,
    });
    capture = JSON.parse(stdout).result;
    const url = new URL(capture.url);
    if (url.origin !== new URL(readTarget(qasClient, undefined, config).url).origin
        || url.pathname !== '/sap/bc/gui/sap/its/webgui'
        || url.searchParams.get('sap-client') !== qasClient
        || url.searchParams.get('~transaction') !== 'STMS') {
      throw new Error('Wrong browser context');
    }
  } catch {
    throw new WorkflowError(`无法从所选 Orca 页面读取 ${qasSid}/${qasClient} STMS。`);
  }
  const text = capture.snapshot;
  if (capture.title !== '传输日志的概览' || !text.includes(`限制显示到目标系统 ${qasSid}`)
      || !text.includes(request + ' 的日志概览') || !text.includes(`系统 ${qasSid} (${qasClient})`)) {
    throw new WorkflowError(`所选 Orca 页面未显示该请求在 ${qasSid}/${qasClient} 的传输日志概览。`);
  }
  const lines = text.split('\n').flatMap(line => {
    const match = line.match(/^\s+- StaticText "(.*)"(?: \[ref=[^\]]+\])?\s*$/);
    return match ? [match[1].trim()] : [];
  });
  const steps = lines.flatMap((status, index) => {
    const rc = status.match(/^\((\d+)\)\s*\S/);
    const time = lines[index - 1];
    const step = lines[index - 2];
    if (!rc || !step || !/^\d{4}\.\d\d\.\d\d\s+\d\d:\d\d:\d\d$/.test(time ?? '')) return [];
    return [{ step, time, status, returnCode: Number(rc[1]) }];
  });
  if (!steps.some(row => row.step === '导入') || Math.max(...steps.map(row => row.returnCode)) !== Number(expectedCode)) {
    throw new WorkflowError('Orca 日志步骤与指定请求的队列返回码无法对上。');
  }
  return { steps, logSource: 'Orca STMS accessibility log' };
}
