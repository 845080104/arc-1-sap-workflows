// Generic ARC-1 CLI helper. Listing schemas never invokes a business tool.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { getAllowedClients, loadConfig } from './sap-config.mjs';

const config = loadConfig({ allowExample: true });
const allowedClients = getAllowedClients(config);
const args = process.argv.slice(2);
let target = args[0] === '--schema' ? (config.devClient ?? allowedClients[0]) : undefined;
if (args[0] === '--client') {
  args.shift();
  target = args.shift();
}
if (!allowedClients.includes(target)) {
  throw new Error(`SAP client must be one of: ${allowedClients.join(', ')}`);
}
const [tool, input, ...extra] = args;
if (!tool || extra.length || (tool !== '--schema' && !input)) {
  throw new Error(`Usage: call.mjs [--client ${allowedClients.join('|')}] --schema [Tool1,Tool2] OR --client ${allowedClients.join('|')} Tool /path/to/args.json`);
}

const parameters = tool === '--schema' ? undefined : JSON.parse(fs.readFileSync(input, 'utf8'));
const client = new Client({ name: `sap-arc-${target}`, version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('sap-mcp.mjs', import.meta.url))],
  env: {
    ...getDefaultEnvironment(),
    ARC_MCP_READONLY: process.env.ARC_MCP_READONLY ?? process.env.SAP_MCP_READONLY ?? '0',
    ...(process.env.ARC_WORKFLOWS_CONFIG && { ARC_WORKFLOWS_CONFIG: process.env.ARC_WORKFLOWS_CONFIG }),
    ...(process.env.ARC_CREDENTIALS_PATH && { ARC_CREDENTIALS_PATH: process.env.ARC_CREDENTIALS_PATH }),
  },
  stderr: 'pipe',
});

try {
  await client.connect(transport);
  const catalog = await client.listTools();
  const eligible = catalog.tools.filter(t => t.inputSchema.properties?.client?.enum?.includes(target));
  if (tool === '--schema') {
    const names = input?.split(',');
    if (names?.some(name => !eligible.some(t => t.name === name))) {
      throw new Error('Requested tool is unavailable in current ARC-1 catalog.');
    }
    console.log(JSON.stringify(names ? eligible.filter(t => names.includes(t.name)) : eligible));
  } else {
    if (!eligible.some(t => t.name === tool)) throw new Error(`Tool is unavailable: ${tool}`);
    if (parameters.client !== undefined && parameters.client !== target) {
      throw new Error('Input client differs from --client.');
    }
    const result = await client.callTool({ name: tool, arguments: { ...parameters, client: target } }, undefined, { timeout: 300_000 });
    console.log(JSON.stringify(result));
    if (result.isError) process.exitCode = 1;
  }
} finally {
  await client.close();
}
