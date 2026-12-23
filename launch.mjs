// Local ARC-1 launcher driven by external configuration; upstream arc-1 package is unmodified.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getClientRoutes, loadConfig } from './sap-config.mjs';
import { connectionPath, readConnection } from './sap-credentials.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const args = process.argv.slice(2);
const config = loadConfig();
const routes = getClientRoutes(config);
const aliases = config.clientAliases ?? {};
const targets = [];
let checkConfig = false;
let catalogOnly = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--check-config') checkConfig = true;
  else if (arg === '--catalog-only') catalogOnly = true;
  else if (arg === '--client') targets.push(args[++i]);
  else if (arg in aliases) targets.push(aliases[arg]);
  else throw new Error(`Unsupported launch option: ${arg}`);
}

if (targets.length > 1) throw new Error('Select only one SAP client.');
const client = targets[0];
const route = routes.get(client);
if (!route) {
  throw new Error(`SAP client must be one of: ${[...routes.keys()].join(', ')}`);
}

const credsFile = connectionPath();
const env = {
  PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
  HOME: process.env.HOME,
  TMPDIR: process.env.TMPDIR || '/tmp',
};

Object.assign(env, {
  SAP_ALLOW_WRITES: 'true',
  SAP_ALLOW_DATA_PREVIEW: 'true',
  SAP_ALLOW_FREE_SQL: 'true',
  SAP_ALLOW_TRANSPORT_WRITES: 'true',
  SAP_ALLOW_GIT_WRITES: 'true',
  SAP_ALLOW_PLUGIN_EXECUTE: 'true',
  SAP_ALLOW_PLUGIN_RAW_WRITES: 'true',
  SAP_ALLOWED_PACKAGES: '*',
  SAP_ALLOWED_TRANSPORTS: '',
  SAP_DENY_ACTIONS: '',
  SAP_BLOCKED_DATA_SOURCES: '',
  SAP_INSECURE: 'false',
  SAP_COOKIE_FILE: '',
  SAP_COOKIE_STRING: '',
  SAP_BTP_DESTINATION: '',
  SAP_BTP_SERVICE_KEY: '',
  SAP_BTP_SERVICE_KEY_FILE: '',
  ARC1_MULTI_TARGET_ENDPOINTS: 'false',
  ARC1_UI: 'off',
  DOTENV_CONFIG_QUIET: 'true',
});

if (catalogOnly) {
  Object.assign(env, {
    SAP_URL: '',
    SAP_USER: '',
    SAP_PASSWORD: '',
    SAP_CLIENT: '',
    SAP_LANGUAGE: '',
  });
} else {
  const credentials = readConnection(client);
  for (const key of ['SAP_URL', 'SAP_USER', 'SAP_PASSWORD', 'SAP_CLIENT', 'SAP_LANGUAGE']) {
    if (!credentials[key]) throw new Error(`Missing connection setting: ${key}`);
    env[key] = credentials[key];
  }
  const url = new URL(env.SAP_URL);
  const origin = url.origin;
  if (env.SAP_CLIENT !== client || url.protocol !== 'https:' || !route.allowedOrigins.includes(origin)) {
    throw new Error('Unexpected SAP target; review configuration allowedOrigins.');
  }
  env.ARC1_PLUGINS = '';
  if (checkConfig) {
    console.log(JSON.stringify({
      credentialsPath: credsFile,
      system: route.system,
      sid: route.sid,
      client,
      host: url.hostname,
      port: url.port,
      language: env.SAP_LANGUAGE,
      userConfigured: Boolean(env.SAP_USER),
      passwordConfigured: Boolean(env.SAP_PASSWORD),
      dataPreview: env.SAP_ALLOW_DATA_PREVIEW,
      writes: env.SAP_ALLOW_WRITES,
      freeSQL: env.SAP_ALLOW_FREE_SQL,
      transportWrites: env.SAP_ALLOW_TRANSPORT_WRITES,
      gitWrites: env.SAP_ALLOW_GIT_WRITES,
      pluginExecute: env.SAP_ALLOW_PLUGIN_EXECUTE,
      pluginRawWrites: env.SAP_ALLOW_PLUGIN_RAW_WRITES,
      allowedPackages: env.SAP_ALLOWED_PACKAGES.split(','),
      allowedTransports: [],
      denyActions: [],
      tlsVerification: true,
    }));
    process.exit(0);
  }
}

const brand = config.brand ?? 'SAP ARC Workflows';
const child = spawn(
  process.execPath,
  [
    join(root, 'node_modules', 'arc-1', 'bin', 'arc1.js'),
    '--transport', 'stdio',
    '--cache', 'memory',
    '--ui', 'off',
    '--log-level', 'error',
    '--system-label', `${brand} ${route.sid}/${client} ${route.roleLabel}`,
  ],
  { cwd: root, env, stdio: 'inherit' },
);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.on('error', () => {
  console.error('ARC-1 failed to start');
  process.exit(1);
});
child.on('exit', code => process.exit(code ?? 1));
