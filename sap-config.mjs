import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('.', import.meta.url));
const defaultConfigFile = join(repoRoot, 'config.local.json');
const exampleConfigFile = join(repoRoot, 'config.example.json');
const defaultCredentialsFile = join(repoRoot, 'credentials.local.json');

let configOverride = null;

export function getRepoRoot() {
  return repoRoot;
}

export function configPath() {
  return process.env.ARC_WORKFLOWS_CONFIG
    ? resolve(process.env.ARC_WORKFLOWS_CONFIG)
    : defaultConfigFile;
}

export function credentialsPath() {
  return process.env.ARC_CREDENTIALS_PATH
    ? resolve(process.env.ARC_CREDENTIALS_PATH)
    : defaultCredentialsFile;
}

export function setConfigOverride(config) {
  configOverride = config;
}

export function loadConfig({ allowExample = false } = {}) {
  if (configOverride) return configOverride;
  const target = configPath();
  if (existsSync(target)) {
    return JSON.parse(readFileSync(target, 'utf8'));
  }
  if (allowExample && existsSync(exampleConfigFile)) {
    return JSON.parse(readFileSync(exampleConfigFile, 'utf8'));
  }
  throw new Error(
    `Missing configuration file: ${target}. Copy config.example.json to config.local.json or set ARC_WORKFLOWS_CONFIG.`,
  );
}

export function getClientRoutes(config = loadConfig({ allowExample: true })) {
  const routes = new Map();
  for (const [systemKey, systemDef] of Object.entries(config.systems ?? {})) {
    if (/^PRD|^PROD/i.test(systemKey)) {
      throw new Error(`Production system "${systemKey}" is forbidden in configuration.`);
    }
    for (const client of Object.keys(systemDef.clients ?? {})) {
      routes.set(client, {
        system: systemKey,
        sid: systemDef.sid,
        roleLabel: systemDef.clients[client],
        allowedOrigins: (systemDef.allowedOrigins ?? []).map(origin => origin.replace(/\/$/, '')),
      });
    }
  }
  return routes;
}

export function getAllowedClients(config = loadConfig({ allowExample: true })) {
  return [...getClientRoutes(config).keys()];
}

export function getReadOnlyFlag() {
  return process.env.ARC_MCP_READONLY === '1' || process.env.SAP_MCP_READONLY === '1';
}

export function getRequestRegex(config = loadConfig({ allowExample: true })) {
  const pattern = config.transport?.requestPattern ?? '^[A-Z0-9]{3}K[0-9]{6}$';
  return new RegExp(pattern);
}

export function getRequestBodyRegex(config = loadConfig({ allowExample: true })) {
  const raw = (config.transport?.requestPattern ?? '^[A-Z0-9]{3}K[0-9]{6}$')
    .replace(/^\^/, '')
    .replace(/\$$/, '');
  return new RegExp(raw);
}

export function getWorkflowStateDir(config = loadConfig({ allowExample: true })) {
  if (config.workflowStateDir) return resolve(config.workflowStateDir);
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'SAP ARC Workflows');
  }
  if (process.platform === 'win32') {
    return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'SAP ARC Workflows');
  }
  return join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'sap-arc-workflows');
}

export function findChromeExecutable() {
  if (process.env.CHROME_EXECUTABLE_PATH) return process.env.CHROME_EXECUTABLE_PATH;
  const candidates = process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    : process.platform === 'win32'
      ? [
          join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
          join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
          join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
        ];
  return candidates.find(candidate => candidate && existsSync(candidate)) ?? candidates[0];
}

export function findOrcaExecutable() {
  if (process.env.ORCA_CLI_COMMAND) return process.env.ORCA_CLI_COMMAND;
  const candidates = process.platform === 'darwin'
    ? ['/Applications/Orca.app/Contents/Resources/bin/orca']
    : process.platform === 'win32'
      ? [join(process.env.LOCALAPPDATA || '', 'Programs\\Orca\\resources\\bin\\orca.exe')]
      : ['/usr/local/bin/orca', '/usr/bin/orca'];
  return candidates.find(candidate => candidate && existsSync(candidate)) ?? 'orca';
}
