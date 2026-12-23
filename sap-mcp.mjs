import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { getAllowedClients, getReadOnlyFlag, loadConfig } from './sap-config.mjs';
import { readConnection } from './sap-credentials.mjs';
import { callWorkflow, getWorkflowTools } from './sap-workflows.mjs';
import { WorkflowError } from './sap-webgui.mjs';

const launcher = fileURLToPath(new URL('launch.mjs', import.meta.url));
const startupTimeout = 10_000;
const toolTimeout = 90_000;

function createUpstreamTransport(client, catalogOnly) {
  return new StdioClientTransport({
    command: process.execPath,
    args: [launcher, '--client', client, ...(catalogOnly ? ['--catalog-only'] : [])],
    env: {
      ...process.env,
      ...(process.env.ARC_WORKFLOWS_CONFIG && { ARC_WORKFLOWS_CONFIG: process.env.ARC_WORKFLOWS_CONFIG }),
      ...(process.env.ARC_CREDENTIALS_PATH && { ARC_CREDENTIALS_PATH: process.env.ARC_CREDENTIALS_PATH }),
    },
    stderr: 'ignore',
  });
}

async function readCatalog(upstream) {
  const tools = new Map();
  let cursor;
  do {
    const page = await upstream.listTools({ cursor }, { timeout: startupTimeout });
    for (const tool of page.tools) {
      if (Object.hasOwn(tool.inputSchema.properties ?? {}, 'client')) {
        throw new Error(`ARC-1 tool ${tool.name} conflicts with the client routing parameter.`);
      }
      tools.set(tool.name, tool);
    }
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

function clientParameter(allowed) {
  return { type: 'string', enum: allowed, description: 'SAP client for this call.' };
}

function routeInput(schema, allowed) {
  return {
    ...schema,
    properties: { client: clientParameter(allowed), ...schema.properties },
    required: ['client', ...(schema.required ?? [])],
  };
}

function combineCatalogs(catalogs) {
  const tools = new Map();
  for (const [client, catalog] of catalogs) {
    for (const [name, tool] of catalog) {
      if (!tools.has(name)) tools.set(name, []);
      tools.get(name).push({ client, tool });
    }
  }
  return [...tools.values()].map(entries => {
    const first = entries[0].tool;
    const allowed = entries.map(entry => entry.client);
    const variants = [];
    for (const { client, tool } of entries) {
      const variant = variants.find(item => isDeepStrictEqual(item.schema, tool.inputSchema));
      if (variant) variant.clients.push(client);
      else variants.push({ schema: tool.inputSchema, clients: [client] });
    }
    const inputSchema = variants.length === 1
      ? routeInput(first.inputSchema, allowed)
      : {
          type: 'object',
          properties: { client: clientParameter(allowed) },
          required: ['client'],
          anyOf: variants.map(variant => routeInput(variant.schema, variant.clients)),
        };
    const result = { ...first, inputSchema };
    if (entries.some(({ tool }) => !isDeepStrictEqual(tool.outputSchema, first.outputSchema))) {
      delete result.outputSchema;
    }
    return result;
  });
}

export function createSapMcp(createTransport = createUpstreamTransport, connection = readConnection, config = loadConfig({ allowExample: true })) {
  const readOnly = getReadOnlyFlag();
  const readOnlyTools = new Set(config.tools?.readOnlyAllowlist ?? ['SAPRead', 'SAPSearch', 'SAPNavigate', 'SAPQuery', 'SAPContext']);
  const metaNamespace = config.metaNamespace ?? 'sap.arc-workflows';
  const clients = getAllowedClients(config);
  const workflowTools = getWorkflowTools(config);
  const clientListText = clients.join(', ');

  function callError(text, client) {
    return {
      isError: true,
      content: [{ type: 'text', text }],
      ...(client && { _meta: { [`${metaNamespace}/client`]: client } }),
    };
  }

  const server = new Server(
    {
      name: readOnly ? (config.readOnlyServerName ?? 'arc1-sap-workflows-ro') : (config.serverName ?? 'arc1-sap-workflows'),
      version: '1.0.0',
    },
    {
      capabilities: { tools: {} },
      instructions: `${config.brand ?? 'SAP ARC Workflows'}. Supply the SAP client (${clientListText}) on every tool call.`,
    },
  );
  const catalogs = new Map();
  const sessions = new Map();

  function getAdvertisedCatalog(client) {
    if (catalogs.has(client)) return catalogs.get(client);
    const request = (async () => {
      const upstream = new Client({ name: 'sap-arc-catalog', version: '1.0.0' });
      try {
        await upstream.connect(createTransport(client, true), { timeout: startupTimeout });
        return await readCatalog(upstream);
      } finally {
        await upstream.close();
      }
    })().catch(error => {
      catalogs.delete(client);
      throw error;
    });
    catalogs.set(client, request);
    return request;
  }

  async function getSession(client) {
    const previous = sessions.get(client);
    let settings;
    try {
      settings = connection(client);
      if (previous && isDeepStrictEqual(previous.settings, settings)) return previous.ready;
    } finally {
      if (previous && !isDeepStrictEqual(previous.settings, settings)) {
        sessions.delete(client);
        previous.retired = true;
        if (!previous.active) previous.ready.then(s => s.upstream.close()).catch(() => {});
      }
    }
    const upstream = new Client({ name: 'sap-arc-mcp', version: '1.0.0' });
    const session = { upstream, settings, active: 0 };
    const forgetSession = () => {
      if (sessions.get(client) === session) sessions.delete(client);
    };
    upstream.onclose = forgetSession;
    upstream.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      session.catalog = undefined;
    });
    sessions.set(client, session);
    session.ready = Promise.resolve().then(async () => {
      try {
        await upstream.connect(createTransport(client, false), { timeout: startupTimeout });
        return session;
      } catch (error) {
        forgetSession();
        await upstream.close();
        throw error;
      }
    });
    return session.ready;
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const results = await Promise.allSettled(clients.map(getAdvertisedCatalog));
    const available = [];
    const unavailable = [];
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') available.push([clients[index], result.value]);
      else unavailable.push(clients[index]);
    }
    if (available.length === 0) throw new Error('ARC-1 tool catalog is unavailable for all configured clients.');
    const upstreamTools = combineCatalogs(available).filter(tool => !readOnly || readOnlyTools.has(tool.name));
    return {
      tools: readOnly ? upstreamTools : [...upstreamTools, ...workflowTools],
      ...(unavailable.length && { _meta: { [`${metaNamespace}/unavailableClients`]: unavailable } }),
    };
  });

  async function forward(client, name, parameters, signal) {
    let session;
    try {
      session = await getSession(client);
      if (session.retired) return callError('ARC connection changed before use.', client);
      session.active++;
      try {
        return await invoke(session, client, name, parameters, signal);
      } finally {
        if (--session.active === 0 && session.retired) await session.upstream.close().catch(() => {});
      }
    } catch {
      return callError(`Could not open the ARC-1 session for SAP client ${client}.`, client);
    }
  }

  async function invoke(session, client, name, parameters, signal) {
    try {
      session.catalog ??= readCatalog(session.upstream).catch(error => {
        session.catalog = undefined;
        throw error;
      });
      const catalog = await session.catalog;
      if (!catalog.has(name)) return callError(`SAP client ${client} does not offer tool ${name}.`, client);
    } catch {
      return callError(`Could not open the ARC-1 session or tool catalog for SAP client ${client}.`, client);
    }

    try {
      const result = await session.upstream.callTool({ name, arguments: parameters }, undefined, {
        signal,
        timeout: toolTimeout,
      });
      return { ...result, _meta: { ...result._meta, [`${metaNamespace}/client`]: client } };
    } catch {
      return callError(`ARC-1 call interrupted for SAP client ${client}. Verify the outcome before retrying any write.`, client);
    }
  }

  server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
    const { name, arguments: args = {} } = request.params;
    const { client, ...parameters } = args;
    if (readOnly && !readOnlyTools.has(name)) return callError('Tool is unavailable in the read-only profile.');
    if (!clients.includes(client)) return callError(`Set client to one of: ${clientListText}.`);
    if (workflowTools.some(tool => tool.name === name)) {
      const arc = async (target, upstreamName, upstreamArgs) => {
        const reconcile = name === 'SAPTestData' && upstreamName === 'SAPQuery' && signal.aborted;
        const result = await forward(target, upstreamName, upstreamArgs, reconcile ? undefined : signal);
        const text = result.content.find(block => block.type === 'text')?.text;
        if (result.isError) {
          const summary = (text ?? '').replace(/https?:\/\/[^\s"]+/g, '[URL]').replace(/\b\d{11}\b/g, '[user]');
          throw new WorkflowError(summary.slice(0, 1600) || `ARC ${target} operation failed.`);
        }
        try { return result.structuredContent ?? JSON.parse(text); }
        catch { throw new WorkflowError(`ARC ${target} returned an unreadable ${upstreamName} result.`); }
      };
      const result = await callWorkflow(name, args, { arc, signal, config });
      return { ...result, _meta: { [`${metaNamespace}/client`]: client } };
    }
    return forward(client, name, parameters, signal);
  });

  return {
    server,
    close: async () => {
      await Promise.allSettled([...sessions.values()].map(async ({ ready }) => {
        const { upstream } = await ready;
        await upstream.close();
      }));
      await server.close();
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { server, close } = createSapMcp();
  await server.connect(new StdioServerTransport());
  process.stdin.once('end', close);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}
