import { readFileSync } from 'node:fs';
import { credentialsPath, getAllowedClients, getClientRoutes, loadConfig } from './sap-config.mjs';

export function connectionPath() {
  return credentialsPath();
}

export function getClients(config = loadConfig({ allowExample: true })) {
  return getAllowedClients(config);
}

function load(client, read, config = loadConfig()) {
  const routes = getClientRoutes(config);
  const route = routes.get(client);
  if (!route) throw new Error(`Unsupported SAP client: ${client}`);
  if (/^PRD|^PROD/i.test(route.system)) {
    throw new Error('Production systems are strictly blocked.');
  }
  let source;
  try {
    source = JSON.parse(read(credentialsPath(), 'utf8')).systems?.[route.system];
  } catch {
    throw new Error(`Cannot read local credentials configuration (${credentialsPath()}).`);
  }
  const { sid, url, language, clients } = source ?? {};
  const normalizedUrl = url?.replace?.(/\/$/, '');
  if (!normalizedUrl || !url.startsWith('https://')) {
    throw new Error(`SAP endpoint for ${route.system} must use https://.`);
  }
  if (sid !== route.sid) {
    throw new Error(`Unexpected SAP SID for ${route.system}/${client}.`);
  }
  if (!route.allowedOrigins.length || !route.allowedOrigins.includes(normalizedUrl)) {
    throw new Error(`SAP endpoint origin for ${route.system}/${client} is not in allowedOrigins.`);
  }
  if (!language || !clients?.[client]) {
    throw new Error(`Missing language or client entry for ${route.system}/${client}.`);
  }
  return {
    target: { system: route.system, sid, client, url: normalizedUrl, language },
    accounts: clients[client],
  };
}

export function readTarget(client, read = readFileSync, config = loadConfig()) {
  return load(client, read, config).target;
}

export function readLogin(client, role = 'developer', read = readFileSync, config = loadConfig()) {
  if (!['developer', 'tester'].includes(role)) {
    throw new Error(`Unsupported SAP role: ${role}`);
  }
  const { target, accounts } = load(client, read, config);
  const { username, password } = accounts[role] ?? {};
  if (![username, password].every(v => typeof v === 'string' && v.length && !v.startsWith('{{') && v !== 'USER_HERE' && v !== 'PASSWORD_HERE')) {
    throw new Error(`Missing credentials for ${client}/${role}.`);
  }
  return { ...target, role, username, password };
}

export function readConnection(client, read = readFileSync, config = loadConfig()) {
  const { username, password, url, language } = readLogin(client, 'developer', read, config);
  return {
    SAP_USER: username,
    SAP_PASSWORD: password,
    SAP_CLIENT: client,
    SAP_URL: url,
    SAP_LANGUAGE: language,
  };
}

export function browserUrl(client, entry, read = readFileSync, config = loadConfig()) {
  const { url, language } = readTarget(client, read, config);
  if (!['webgui', 'fiori'].includes(entry)) throw new Error(`Unsupported SAP entry: ${entry}`);
  const result = new URL(entry === 'webgui' ? '/sap/bc/gui/sap/its/webgui' : '/home/index.html', url);
  result.search = new URLSearchParams({
    saml2: 'disabled',
    'sap-client': client,
    'sap-language': language,
  });
  if (entry === 'fiori') result.hash = 'Shell-home';
  return result;
}

export function browserLogin(
  client,
  entry,
  role = entry === 'fiori' ? 'tester' : 'developer',
  read = readFileSync,
  config = loadConfig(),
) {
  return {
    url: browserUrl(client, entry, read, config),
    login: readLogin(client, role, read, config),
  };
}
