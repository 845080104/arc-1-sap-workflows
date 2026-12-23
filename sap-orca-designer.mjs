import { execFile } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { findOrcaExecutable, getRepoRoot, loadConfig } from './sap-config.mjs';
import { readTarget } from './sap-credentials.mjs';
import { WorkflowError, readWebGuiCredentials } from './sap-webgui.mjs';

const path = '/sap/bc/ui5_ui5/sap/arsrvc_upb_admn/main.html';
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function orca(args, signal, input) {
  const exe = findOrcaExecutable();
  return new Promise((resolve, reject) => {
    const child = execFile(exe, [...args, '--json'], { cwd: getRepoRoot(), signal, timeout: 18_000, maxBuffer: 2_000_000 }, (_error, output) => {
      try {
        const envelope = JSON.parse(output);
        if (envelope.ok) resolve(envelope.result);
        else reject(new WorkflowError(`Orca Designer ${args[0]} 未完成（${envelope.error?.code ?? '状态未知'}）。`));
      } catch {
        reject(new WorkflowError(`Orca Designer ${args[0]} 未返回有效结果。`));
      }
    });
    child.stdin.end(input);
  });
}

function refs(text, pattern) {
  return text.split('\n').flatMap(line => {
    const ref = line.match(/\bref=(e\d+)(?=[,\]])/)?.[1];
    return ref && pattern.test(line) ? ['@' + ref] : [];
  });
}

async function withDesigner(scope, spec, { signal, config = loadConfig() } = {}, run) {
  const devClient = config.devClient ?? '500';
  const target = readTarget(devClient, undefined, config);
  const { origin } = new URL(target.url);
  const url = new URL(origin + path);
  url.search = new URLSearchParams({ saml2: 'disabled', scope, 'sap-client': devClient, 'sap-language': target.language });
  url.hash = '/Catalog/X-SAP-UI2-CATALOGPAGE:' + spec.technicalCatalog;
  const opened = await orca(['tab', 'create', '--url', url.href], signal);
  const id = opened.browserPageId;
  const call = (args, input) => orca([...args, '--page', id], signal, input);
  const read = async () => {
    const current = await call(['snapshot', '--full']);
    const text = typeof current.snapshot === 'string' ? current.snapshot : current.snapshot?.tree;
    if (typeof text !== 'string') throw new WorkflowError('Designer 未返回完整的可访问性快照。');
    return { ...current, snapshot: text };
  };
  const click = ref => call(['click', '--element', ref]);
  async function wait(find, label) {
    const until = performance.now() + 42_000;
    do {
      const observed = await read();
      const current = new URL(observed.url);
      if (current.origin !== origin || current.pathname !== path || current.searchParams.get('scope') !== scope
        || current.searchParams.get('sap-client') !== devClient) throw new WorkflowError('Designer 页面偏离已核对的客户端或范围。');
      const outcome = find(observed.snapshot);
      if (outcome) return outcome;
      await delay(320, undefined, { signal });
    } while (performance.now() < until);
    throw new WorkflowError(`Designer 未定位到「${label}」。`);
  }
  const one = (pattern, label, index) => wait(text => {
    const matches = refs(text, pattern);
    return index === undefined ? (matches.length === 1 && matches[0]) : matches[index];
  }, label);
  const tap = async (pattern, label, index) => click(await one(pattern, label, index));
  const fill = async (pattern, label, value, index) =>
    call(['fill', '--element', await one(pattern, label, index), '--value', value]);
  const key = name => call(['keypress', '--key', name]);
  const snapshot = async () => (await read()).snapshot;
  try {
    const initial = await wait(text => {
      if (/textbox "密码/.test(text)) return 'logon';
      if (/客户端[：:]/.test(text)) return 'authenticated';
      return false;
    }, 'SAP 登录或 Designer 页头');
    if (initial === 'logon') {
      const local = await readWebGuiCredentials(devClient, 'developer', config);
      const clientPattern = new RegExp(`textbox "集团[^"]*"[^\\n]*: ${escape(devClient)}\\b`);
      await wait(text => clientPattern.test(text), `登录客户端 ${devClient}`);
      for (const [field, input] of [['用户', local?.username], ['密码', local?.password]]) {
        if (!input) throw new WorkflowError(`本机未配置 Designer ${devClient} 登录。`);
        const ref = await one(new RegExp('textbox "' + field), field);
        await call(['fill', '--element', ref, '--value-stdin'], input);
      }
      await tap(/button "登录/, '登录');
      await wait(text => /客户端[：:]/.test(text), 'Designer 登录完成');
    }
    const label = scope === 'CONF' ? '全部' : devClient;
    await wait(text => new RegExp('客户端\\s*[：:]\\s*' + escape(label)).test(text) &&
      text.includes('标识 : X-SAP-UI2-CATALOGPAGE:' + spec.technicalCatalog), '技术目录及客户端');
    await tap(/button "设置"/, '设置');
    const request = scope === 'CONF' ? spec.workbench : spec.customizing;
    const combo = await one(/combobox.*\[expanded=/, '传输请求选择框');
    if (!(await snapshot()).split('\n').some(line => line.includes('combobox') && line.includes(': ' + request + ' '))) {
      try {
        await call(['click', '--selector', '[role="dialog"] [id$="-arrow"]']);
      } catch {
        await call(['focus', '--element', combo]);
        await key('Alt+ArrowDown');
      }
      await tap(new RegExp('option ".*\\b' + escape(request) + '\\b'), request);
    }
    await wait(text => text.split('\n').some(line => line.includes('combobox') &&
      line.includes(': ' + request + ' ')), '已选原 CTS 请求');
    await tap(/button "确定"/, '确认请求');
    await wait(text => !text.includes('dialog "分配传输请求"'), '请求对话框已关闭');
    return await run({ wait, one, tap, fill, key, call, snapshot });
  } finally {
    await orca(['tab', 'close', '--page', id]).catch(() => {});
  }
}

function controlFor(name) {
  return new RegExp('textbox "' + escape(name) + '"');
}

const tabs = /tab "\d+\s*磁贴"/;
const mappings = /tab "\d+\s*目标映射"/;

async function search(ui, value) {
  await ui.fill(/searchbox "搜索"/, '目录中的搜索', value);
  await ui.key('Enter');
}

export async function maintainOrcaDesigner(spec, changes, options = {}) {
  const started = performance.now();
  const labels = [];
  for (const [change, label] of [
    ['mapping', 'CONF mapping'], ['tile', 'CONF tile'], ['referenceMapping', 'CUST mapping reference'],
    ['referenceTile', 'CUST tile reference'], ['group', 'CUST group membership'],
  ]) {
    if (!changes[change]) continue;
    await withDesigner(label.startsWith('CONF') ? 'CONF' : 'CUST', spec, options, async ui => {
      const verifyOnly = options.verifyOnly === true;
      const save = async () => {
        const ref = await ui.one(/button "保存"/, '保存');
        if (verifyOnly) return;
        await ui.call(['click', '--element', ref]);
        await ui.wait(text => !refs(text, /button "保存"/).length, '编辑器保存后返回目录');
      };
      const reference = async () => {
        await ui.tap(/button "创建引用" (?!\[disabled)/, '创建引用');
        const target = await ui.one(new RegExp('option ".*X-SAP-UI2-CATALOGPAGE:' + escape(spec.businessCatalog) + '"'), '目标业务目录');
        if (!verifyOnly) {
          await ui.call(['click', '--element', target]);
          await ui.wait(text => !text.includes('dialog "选择目录"'), '引用目录已选择');
        }
      };
      if (change === 'mapping' || change === 'referenceMapping') {
        await ui.tap(mappings, '目标映射');
        await search(ui, spec.semanticObject);
        const cell = () => ui.wait(text => {
          const lines = text.split('\n');
          const index = lines.findIndex((line, i) => line.includes('gridcell "语义对象"')
            && lines[i + 1]?.includes('StaticText "' + spec.semanticObject + '"')
            && lines.slice(i + 2, i + 7).some(next => next.includes('StaticText "' + spec.action + '"')));
          return index >= 0 && refs(lines[index], /gridcell/)[0];
        }, '目标映射行');
        if (change === 'referenceMapping') {
          await ui.call(['click', '--element', await cell()]);
          await reference();
        } else {
          if (!verifyOnly) await ui.wait(text => text.includes('gridcell "无数据"'), '目标映射尚未存在');
          await ui.tap(/button "创建目标映射"/, '创建目标映射');
          for (const [name, value] of [
            ['语义对象', spec.semanticObject], ['操作', spec.action], ['标题', spec.title],
            ['URL', spec.url], ['标识', spec.component],
          ]) await ui.fill(controlFor(name), name, value);
          const checkbox = /checkbox "允许附加参数"/;
          if (refs(await ui.snapshot(), /checkbox "允许附加参数" \[checked=true/).length) {
            await ui.tap(checkbox, '关闭附加参数');
          }
          await ui.wait(text => refs(text, /checkbox "允许附加参数" \[checked=false/).length, '附加参数关闭');
          await save();
        }
        return;
      }
      if (change === 'tile' || change === 'referenceTile') {
        await ui.tap(tabs, '磁帖表视图', 1);
        await search(ui, spec.title);
        if (change === 'referenceTile') {
          const title = await ui.wait(text => {
            const lines = text.split('\n');
            const index = lines.findIndex((line, i) => line.includes('gridcell "标题"')
              && lines[i + 1]?.includes('StaticText "' + spec.title + '"')
              && lines.slice(i + 2, i + 10).some(next => next.includes('StaticText "' + spec.semanticObject + '"'))
              && lines.slice(i + 2, i + 12).some(next => next.includes('StaticText "' + spec.action + '"')));
            return index >= 0 && refs(lines[index], /gridcell/)[0];
          }, '正式磁帖');
          await ui.call(['click', '--element', title]);
          await reference();
        } else {
          if (!verifyOnly) await ui.wait(text => text.includes('gridcell "无数据"'), '正式磁帖尚未存在');
          await ui.tap(tabs, '磁帖模板视图', 0);
          await ui.tap(/listitem "添加磁贴"/, '添加磁帖');
          const template = await ui.wait(text => {
            const lines = text.split('\n');
            const i = lines.findIndex(line => line.includes('StaticText "应用程序启动器 - 静态"'));
            return i >= 0 && refs(lines.slice(Math.max(0, i - 4), i).join('\n'), /generic.*clickable/).at(-1);
          }, '静态应用启动器模板');
          await ui.call(['click', '--element', template]);
          for (const [name, value] of [
            ['标题', spec.title], ['副标题', ''], ['语义对象', spec.semanticObject], ['操作', spec.action],
          ]) await ui.fill(controlFor(name), name, value, name === '操作' ? 0 : undefined);
          await save();
        }
        return;
      }
      await ui.tap(/button "组"/, '组');
      await ui.tap(new RegExp('option ".*' + escape(spec.group) + '\\b'), '目标分组');
      await ui.wait(text => text.includes('标识 : ' + spec.group), '目标分组已经打开');
      await ui.tap(/listitem "添加磁贴"/, '显示为磁帖的添加入口', 0);
      await ui.call(['click', '--selector', '[id$="-vhi"]']);
      await ui.fill(/searchbox "搜索"/, '目录值帮助', spec.businessCatalog);
      await ui.key('Enter');
      await ui.tap(new RegExp('option ".*X-SAP-UI2-CATALOGPAGE:' + escape(spec.businessCatalog) + '"'), '业务目录');
      const target = await ui.wait(text => {
        const lines = text.split('\n');
        const index = lines.findIndex((line, i) => line.includes('button "编辑磁贴配置"')
          && lines[i + 1]?.includes('StaticText "' + spec.title + '"'));
        return index >= 0 && refs(lines[index], /button/)[0];
      }, '正式分组磁帖');
      if (!verifyOnly) await ui.call(['click', '--element', target]);
    });
    labels.push(label);
  }
  return { ...(options.verifyOnly ? { verifiedForms: labels } : { saved: labels }), webGuiMs: Math.round(performance.now() - started) };
}
