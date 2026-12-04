import {countryForEntry,countryNodeLabel,parseCountryEntry,countryFlag} from './geo.js';
/**
 * NIGHTLINES — Multi-core Subscription & Press Pass Generator.
 *
 * Supports:
 *   - Standard Base64 & Raw URI subscriptions (VLESS + Trojan × Clean IPs × Ports)
 *   - Xray-core Full JSON array with Fragment (`sockopt.dialerProxy = "fragment"`) & Routing
 *   - Sing-box / Hiddify JSON profile (universal rule syntax, zero external SRS dependency)
 *   - Clash Meta / Mihomo / FlClash YAML profile
 *   - Bilingual (FA/EN) 1950s Newsprint HTML Subscriber Press Pass (`/sub/<token>` in browsers)
 *   - 1950s New York Midnight Gazette stealth front page (`rootMode === 'gazette'`)
 */

import { utf8ToBase64 } from './crypto.js';
import { enrichUserView, MLBB_DOMAINS, MLBB_PORT_RANGES, PANEL_BRAND, PANEL_VERSION } from './storage.js';
import { parseEndpoint } from './protocols.js';
import { buildTgProxyLinks } from './tgproxy.js';
import { parseExternalVpsNodes, toClashProxyLines, toSingboxOutbounds } from './hybrid-nodes.js';
import { resolveUrlTestIntervalSec } from './quota-guard.js';

export const FREE_NOTICE_ID = '[GRATIS] Layanan ini 100% gratis dan tidak untuk diperjualbelikan';
export const FREE_NOTICE_FULL =
  '[FREE] Layanan ini 100% gratis dan sumber terbuka — dilarang memperjualbelikannya.\nThis service is 100% free & open-source — strictly not for sale.';

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

function parseCleanEntry(raw) {
  const str = String(raw || '').trim();
  if (!str) return null;
  const hashIdx = str.indexOf('#');
  const addrPart = (hashIdx >= 0 ? str.slice(0, hashIdx) : str).trim();
  const remark = (hashIdx >= 0 ? str.slice(hashIdx + 1) : '').trim();
  const ep = parseEndpoint(addrPart, 0);
  if (!ep || !ep.host) return null;
  const hostClean = ep.host.replace(/^\[|\]$/g, '');
  return {
    geoRaw: str,
    address: hostClean,
    portOverride: ep.explicitPort ? ep.port : 0,
    remark: remark.replace(/^manual:/,'') || hostClean,
  };
}

// Scanner stores an approximate GeoIP ISO-2 tag after #, e.g. 172.67.73.163#NL|Scan.
// The flag is intentionally confined to subscription NODE NAMES; no connection field changes.
function cleanIpNodeLabel(entry,settings){return countryNodeLabel(entry.geoRaw||entry.address,settings);}

export function buildWsPath(settings) {
  const base = (settings.wsPath || '/').split('?')[0] || '/';
  if (settings.earlyData && Number(settings.earlyData) > 0) {
    return `${base}?ed=${Number(settings.earlyData)}`;
  }
  return base;
}

export function buildXhttpPath(settings) {
  let p = String(settings.xhttpPath || '/xhttp').trim().split('?')[0].replace(/\/+$/, '');
  if (!p || p === '/' || !p.startsWith('/')) p = '/xhttp';
  return p;
}

export function resolveEchConfig(settings = {}, sni = '') {
  if (!settings || settings.enableECH !== true) {
    return { enabled: false, echConfigList: '', queryServer: '', isBase64: false };
  }
  const queryServer = String(settings.echQueryServer || 'https://1.1.1.1/dns-query').trim() || 'https://1.1.1.1/dns-query';
  const custom = String(settings.echConfigList || '').trim();
  if (custom) {
    const isBase64 = !custom.includes('+https://') && !custom.startsWith('https://');
    return { enabled: true, echConfigList: custom, queryServer, isBase64 };
  }
  const outerDomain = String(sni || 'cloudflare-ech.com').trim() || 'cloudflare-ech.com';
  return {
    enabled: true,
    echConfigList: `${outerDomain}+${queryServer}`,
    queryServer,
    isBase64: false,
  };
}

export function buildXhttpXmux(settings = {}) {
  return {
    maxConcurrency: String(settings.xhttpXmuxMaxConcurrency || '16-32'),
    maxConnections: 0,
    cMaxReuseTimes: '64-128',
    hMaxRequestTimes: String(settings.xhttpXmuxHMaxRequestTimes || '600-900'),
    hMaxReusableSecs: String(settings.xhttpXmuxHMaxReusableSecs || '1800-3000'),
  };
}

export function buildXhttpExtra(node, settings = {}) {
  const xmux = buildXhttpXmux(settings);
  const extra = { xmux };
  const rawDl = String(settings.xhttpDownloadHost || '').trim();
  if (rawDl) {
    const ep = parseEndpoint(rawDl, node.port || 443);
    if (ep && ep.host) {
      const dlHost = ep.host.replace(/^\[|\]$/g, '');
      const dlPort = ep.explicitPort ? ep.port : (node.port || 443);
      const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(dlHost) || dlHost.includes(':');
      const dlSni = isIp ? node.sni : dlHost;
      const dlPath = String(settings.xhttpDownloadPath || '').trim() || node.xhttpPath || buildXhttpPath(settings);
      const ech = resolveEchConfig(settings, dlSni);
      extra.downloadSettings = {
        address: dlHost,
        port: dlPort,
        network: 'xhttp',
        security: 'tls',
        tlsSettings: {
          serverName: dlSni,
          alpn: ['h2', 'http/1.1'],
          fingerprint: node.fingerprint || settings.fingerprint || 'chrome',
          allowInsecure: false,
          ...(ech.enabled ? { echConfigList: ech.echConfigList } : {}),
        },
        xhttpSettings: {
          host: dlSni,
          path: dlPath,
          mode: node.xhttpMode || settings.xhttpMode || 'stream-one',
        },
        xmux: buildXhttpXmux(settings),
      };
    }
  }
  return extra;
}

/**
 * Fast O(1) node-count & primary URI summary for `/api/bootstrap` so admin API calls
 * stay well under 2ms CPU even with dozens of subscribers and Clean IPs.
 */
export function computeQuickUserNodeMeta(user, settings, requestHost) {
  const hostOnly = String(requestHost || 'localhost').split(':')[0];
  const wsPath = buildWsPath(settings);
  const allTlsPorts = settings.tlsPorts?.length ? [...new Set(settings.tlsPorts.map(Number))] : [443];
  const allHttpPorts = settings.httpPorts?.length ? [...new Set(settings.httpPorts.map(Number))] : [80];
  const firstPort = allTlsPorts[0] || 443;

  let tlsPortSlots = allTlsPorts.length;
  let httpEndpointCount = 1;

  if (settings.gamingPreset && settings.gamingCloudfrontDomain && settings.gamingCloudfrontDomain.toLowerCase() !== hostOnly.toLowerCase()) {
    tlsPortSlots += allTlsPorts.length;
  }

  for (const d of settings.customDomains || []) {
    const parsed = parseCleanEntry(d);
    if (!parsed || parsed.address.toLowerCase() === hostOnly.toLowerCase()) continue;
    tlsPortSlots += parsed.portOverride ? 1 : allTlsPorts.length;
    httpEndpointCount += 1;
  }
  for (const item of settings.cleanIPs || []) {
    const parsed = parseCleanEntry(item);
    if (!parsed) continue;
    tlsPortSlots += parsed.portOverride ? 1 : allTlsPorts.length;
    httpEndpointCount += 1;
  }

  const httpPortSlots = settings.enableHttpPorts ? httpEndpointCount * allHttpPorts.length : 0;
  const rawCount =
    (settings.enableVless ? tlsPortSlots + httpPortSlots : 0) +
    (settings.enableVmess !== false ? tlsPortSlots + httpPortSlots : 0) +
    (settings.enableTrojan ? tlsPortSlots : 0);
  const nodeCount = Math.min(200, rawCount);

  const encPath = encodeURIComponent(wsPath);
  const fp = encodeURIComponent(settings.fingerprint || 'chrome');
  const alpn = encodeURIComponent(settings.alpn || 'http/1.1');
  const showPort = allTlsPorts.length > 1 || firstPort !== 443;

  const vName = `VLESS · ${hostOnly}${showPort ? ':' + firstPort : ''}`;
  const primaryVless = settings.enableVless
    ? `vless://${user.uuid}@${hostOnly}:${firstPort}?encryption=none&security=tls&sni=${hostOnly}&fp=${fp}&alpn=${alpn}&type=ws&host=${hostOnly}&path=${encPath}#${encodeURIComponent(vName)}`
    : '';

  const vmName = `VMess · ${hostOnly}${showPort ? ':' + firstPort : ''}`;
  const primaryVmess = settings.enableVmess !== false
    ? makeVmessUri(user.uuid, { address: hostOnly, sni: hostOnly, hostHeader: hostOnly, tls: true }, firstPort, wsPath, settings, vmName)
    : '';

  const tName = `Trojan · ${hostOnly}${showPort ? ':' + firstPort : ''}`;
  const primaryTrojan = settings.enableTrojan
    ? `trojan://${encodeURIComponent(user.trojanPassword)}@${hostOnly}:${firstPort}?security=tls&sni=${hostOnly}&fp=${fp}&alpn=${alpn}&type=ws&host=${hostOnly}&path=${encPath}#${encodeURIComponent(tName)}`
    : '';

  return { nodeCount, primaryVless, primaryVmess, primaryTrojan };
}

/**
 * Expand Clean IPs × Custom Domains × ALL Selected Ports × Enabled Protocols into clean node objects.
 */
export function buildNodeDescriptors(user, settings, requestHost) {
  const hostOnly = String(requestHost || 'localhost').split(':')[0];
  const wsPath = buildWsPath(settings);
  const cleanWsPath = (settings.wsPath || '/').split('?')[0] || '/';
  const alpnList = String(settings.alpn || 'http/1.1').split(',').map((s) => s.trim()).filter(Boolean);
  const allTlsPorts = settings.tlsPorts?.length ? [...new Set(settings.tlsPorts.map(Number))] : [443];
  const allHttpPorts = settings.httpPorts?.length ? [...new Set(settings.httpPorts.map(Number))] : [80];

  const targets = [];

  // 1) Primary Worker/Pages domain across ALL selected TLS ports
  targets.push({
    address: hostOnly,
    sni: hostOnly,
    hostHeader: hostOnly,
    tagLabel: hostOnly,
    ports: allTlsPorts,
    tls: true,
  });

  // 1b) Optional CloudFront fronting domain when Gaming/DPI-bypass preset is enabled
  const cfFront = String(settings.gamingCloudfrontDomain || '').trim();
  if (settings.gamingPreset && cfFront && cfFront.toLowerCase() !== hostOnly.toLowerCase()) {
    targets.push({
      address: cfFront,
      sni: cfFront,
      hostHeader: cfFront,
      tagLabel: `Gaming CF · ${cfFront}`,
      ports: allTlsPorts,
      tls: true,
    });
  }

  // 2) Custom domains across ALL selected TLS ports (unless explicit :port specified)
  const parsedCustomDomains = [];
  for (const d of settings.customDomains || []) {
    const parsed = parseCleanEntry(d);
    if (!parsed || parsed.address.toLowerCase() === hostOnly.toLowerCase()) continue;
    parsedCustomDomains.push(parsed);
    targets.push({
      address: parsed.address,
      sni: parsed.address,
      hostHeader: parsed.address,
      tagLabel: cleanIpNodeLabel(parsed,settings),
      geoRaw: parsed.geoRaw,
      ports: parsed.portOverride ? [parsed.portOverride] : allTlsPorts,
      tls: true,
    });
  }

  // 3) Clean IPs / Clean Domains across ALL selected TLS ports (unless explicit :port specified)
  const parsedCleanEntries = [];
  for (const item of settings.cleanIPs || []) {
    const parsed = parseCleanEntry(item);
    if (!parsed) continue;
    parsedCleanEntries.push(parsed);
    targets.push({
      address: parsed.address,
      sni: hostOnly,
      hostHeader: hostOnly,
      tagLabel: cleanIpNodeLabel(parsed,settings),
      geoRaw: parsed.geoRaw,
      ports: parsed.portOverride ? [parsed.portOverride] : allTlsPorts,
      tls: true,
    });
  }

  // 4) Non-TLS Cloudflare HTTP ports across Primary + Custom Domains + Clean IPs when enabled
  if (settings.enableHttpPorts && allHttpPorts.length) {
    targets.push({
      address: hostOnly,
      sni: '',
      hostHeader: hostOnly,
      tagLabel: hostOnly,
      ports: allHttpPorts,
      tls: false,
    });
    for (const parsed of parsedCustomDomains) {
      targets.push({
        address: parsed.address,
        sni: '',
        hostHeader: parsed.address,
        tagLabel: cleanIpNodeLabel(parsed,settings),
      geoRaw: parsed.geoRaw,
        ports: parsed.portOverride ? [parsed.portOverride] : allHttpPorts,
        tls: false,
      });
    }
    for (const parsed of parsedCleanEntries) {
      targets.push({
        address: parsed.address,
        sni: '',
        hostHeader: hostOnly,
        tagLabel: cleanIpNodeLabel(parsed,settings),
      geoRaw: parsed.geoRaw,
        ports: parsed.portOverride ? [parsed.portOverride] : allHttpPorts,
        tls: false,
      });
    }
  }

  const nodes = [];
  let idx = 1;
  const alwaysShowTlsPort = allTlsPorts.length > 1;

  for (const t of targets) {
    const geo=countryForEntry(parseCountryEntry(t.geoRaw||t.address),settings);
    for (const port of t.ports) {
      const portSuffix = !t.tls || alwaysShowTlsPort || port !== 443 ? `:${port}` : '';
      const protoMid = t.tls ? '' : 'HTTP · ';

      if (settings.enableVless) {
        const name = `VLESS · ${protoMid}${t.tagLabel}${portSuffix}`;
        nodes.push({
          index: idx++,
          name,
          countryCode:geo.countryCode||null,
          countryConfidence:geo.confidence,
          countryScope:geo.scope,
          protocol: 'vless',
          transport: 'ws',
          address: t.address,
          port,
          tls: t.tls,
          sni: t.sni,
          hostHeader: t.hostHeader,
          wsPath,
          cleanWsPath,
          earlyData: Number(settings.earlyData) || 0,
          fingerprint: settings.fingerprint || 'chrome',
          alpn: alpnList,
          uuid: user.uuid,
          uri: makeVlessUri(user.uuid, t, port, wsPath, settings, name),
        });
      }

      if (settings.enableVless && settings.enableXhttp && t.tls) {
        const xhttpPath = buildXhttpPath(settings);
        const xhttpMode = ['auto', 'stream-one', 'packet-up'].includes(settings.xhttpMode) ? settings.xhttpMode : 'stream-one';
        const name = `VLESS XHTTP · ${t.tagLabel}${portSuffix}`;
        const xNode = {
          index: idx++,
          name,
          countryCode: geo.countryCode || null,
          countryConfidence: geo.confidence,
          countryScope: geo.scope,
          protocol: 'vless',
          transport: 'xhttp',
          address: t.address,
          port,
          tls: true,
          sni: t.sni,
          hostHeader: t.hostHeader,
          xhttpPath,
          xhttpMode,
          wsPath,
          cleanWsPath,
          earlyData: 0,
          fingerprint: settings.fingerprint || 'chrome',
          alpn: ['h2', 'http/1.1'],
          uuid: user.uuid,
        };
        xNode.xhttpExtra = buildXhttpExtra(xNode, settings);
        xNode.uri = makeVlessXhttpUri(user.uuid, xNode, settings);
        nodes.push(xNode);
      }

      if (settings.enableVmess !== false) {
        const name = `VMess · ${protoMid}${t.tagLabel}${portSuffix}`;
        const security = settings.vmessSecurity || 'auto';
        nodes.push({
          index: idx++,
          name,
          countryCode:geo.countryCode||null,
          countryConfidence:geo.confidence,
          countryScope:geo.scope,
          protocol: 'vmess',
          address: t.address,
          port,
          tls: t.tls,
          sni: t.sni,
          hostHeader: t.hostHeader,
          wsPath,
          cleanWsPath,
          earlyData: Number(settings.earlyData) || 0,
          fingerprint: settings.fingerprint || 'chrome',
          alpn: alpnList,
          uuid: user.uuid,
          security,
          uri: makeVmessUri(user.uuid, t, port, wsPath, settings, name),
        });
      }

      if (settings.enableTrojan && t.tls) {
        const name = `Trojan · ${t.tagLabel}${portSuffix}`;
        nodes.push({
          index: idx++,
          name,
          countryCode:geo.countryCode||null,
          countryConfidence:geo.confidence,
          countryScope:geo.scope,
          protocol: 'trojan',
          address: t.address,
          port,
          tls: true,
          sni: t.sni,
          hostHeader: t.hostHeader,
          wsPath,
          cleanWsPath,
          earlyData: Number(settings.earlyData) || 0,
          fingerprint: settings.fingerprint || 'chrome',
          alpn: alpnList,
          password: user.trojanPassword,
          uri: makeTrojanUri(user.trojanPassword, t, port, wsPath, settings, name),
        });
      }

      if (settings.enableShadowsocks && t.tls) {
        const ssMethod = settings.ssMethod === 'none' ? 'none' : 'aes-128-gcm';
        const ssBase = String(settings.ssPath || '/ss').replace(/\/+$/, '') || '/ss';
        const ssFullPath = `${ssBase}/${user.subToken || user.uuid}`;
        const ssPassword = user.uuid || user.subToken;
        const name = `SS-WS · ${t.tagLabel}${portSuffix}`;
        nodes.push({
          index: idx++,
          name,
          countryCode: geo.countryCode || null,
          countryConfidence: geo.confidence,
          countryScope: geo.scope,
          protocol: 'shadowsocks',
          transport: 'ws',
          address: t.address,
          port,
          tls: true,
          sni: t.sni,
          hostHeader: t.hostHeader,
          wsPath: ssFullPath,
          cleanWsPath: ssFullPath,
          method: ssMethod,
          password: ssPassword,
          fingerprint: settings.fingerprint || 'chrome',
          alpn: alpnList,
          uri: makeShadowsocksWsUri(ssMethod, ssPassword, t, port, ssFullPath, name),
        });
      }

      if (settings.enableGrpc && settings.enableVless !== false && t.tls) {
        const grpcSvc = String(settings.grpcServiceName || 'NightlinesTun').replace(/^\/+|\/+$/g, '') || 'NightlinesTun';
        const name = `VLESS-gRPC · ${t.tagLabel}${portSuffix}`;
        nodes.push({
          index: idx++,
          name,
          countryCode: geo.countryCode || null,
          countryConfidence: geo.confidence,
          countryScope: geo.scope,
          protocol: 'vless',
          transport: 'grpc',
          address: t.address,
          port,
          tls: true,
          sni: t.sni,
          hostHeader: t.hostHeader,
          grpcServiceName: grpcSvc,
          fingerprint: settings.fingerprint || 'chrome',
          alpn: ['h2'],
          uuid: user.uuid,
          uri: makeVlessGrpcUri(user.uuid, t, port, grpcSvc, settings, name),
        });
      }

      if (nodes.length >= 200) break;
    }
    if (nodes.length >= 200) break;
  }

  return nodes;
}

function formatHostForUri(addr) {
  return addr.includes(':') && !addr.startsWith('[') ? `[${addr}]` : addr;
}

function makeVlessUri(uuid, target, port, wsPath, settings, name) {
  const params = new URLSearchParams({
    encryption: 'none',
    type: 'ws',
    host: target.hostHeader,
    path: wsPath,
  });
  if (target.tls) {
    params.set('security', 'tls');
    params.set('sni', target.sni);
    params.set('fp', settings.fingerprint || 'chrome');
    if (settings.alpn) params.set('alpn', settings.alpn);
    const ech = resolveEchConfig(settings, target.sni);
    if (ech.enabled) params.set('ech', ech.echConfigList);
  } else {
    params.set('security', 'none');
  }
  if (settings.gamingPreset && settings.gamingUdpOverTcp) {
    params.set('packetEncoding', 'xudp');
  }
  return `vless://${uuid}@${formatHostForUri(target.address)}:${port}?${params.toString()}#${encodeURIComponent(name)}`;
}

function makeVlessXhttpUri(uuid, node, settings) {
  const params = new URLSearchParams({
    encryption: 'none',
    security: 'tls',
    sni: node.sni,
    fp: node.fingerprint || settings.fingerprint || 'chrome',
    alpn: 'h2,http/1.1',
    type: 'xhttp',
    host: node.hostHeader,
    path: node.xhttpPath,
    mode: node.xhttpMode,
  });
  if (node.xhttpExtra) {
    params.set('extra', JSON.stringify(node.xhttpExtra));
  }
  const ech = resolveEchConfig(settings, node.sni);
  if (ech.enabled) params.set('ech', ech.echConfigList);
  if (settings.gamingPreset && settings.gamingUdpOverTcp) {
    params.set('packetEncoding', 'xudp');
  }
  return `vless://${uuid}@${formatHostForUri(node.address)}:${node.port}?${params.toString()}#${encodeURIComponent(node.name)}`;
}

function makeTrojanUri(password, target, port, wsPath, settings, name) {
  const params = new URLSearchParams({
    security: 'tls',
    sni: target.sni,
    fp: settings.fingerprint || 'chrome',
    type: 'ws',
    host: target.hostHeader,
    path: wsPath,
  });
  if (settings.alpn) params.set('alpn', settings.alpn);
  const ech = resolveEchConfig(settings, target.sni);
  if (ech.enabled) params.set('ech', ech.echConfigList);
  return `trojan://${encodeURIComponent(password)}@${formatHostForUri(target.address)}:${port}?${params.toString()}#${encodeURIComponent(name)}`;
}

export function makeShadowsocksWsUri(method, password, target, port, ssPath, name) {
  const userInfo = utf8ToBase64(`${method}:${password}`).replace(/=+$/, '');
  const pluginOpts = `v2ray-plugin;mode=websocket;tls;host=${target.hostHeader};path=${ssPath}`;
  return `ss://${userInfo}@${formatHostForUri(target.address)}:${port}/?plugin=${encodeURIComponent(pluginOpts)}#${encodeURIComponent(name)}`;
}

export function makeVlessGrpcUri(uuid, target, port, serviceName, settings, name) {
  const params = new URLSearchParams({
    encryption: 'none',
    security: 'tls',
    sni: target.sni,
    fp: settings.fingerprint || 'chrome',
    type: 'grpc',
    serviceName,
    mode: 'gun',
  });
  const ech = resolveEchConfig(settings, target.sni);
  if (ech.enabled) params.set('ech', ech.echConfigList);
  return `vless://${uuid}@${formatHostForUri(target.address)}:${port}?${params.toString()}#${encodeURIComponent(name)}`;
}

export function makeVmessUri(uuid, target, port, wsPath, settings, name) {
  const obj = {
    v: '2',
    ps: name,
    add: target.address,
    port: String(port),
    id: uuid,
    aid: '0',
    scy: settings.vmessSecurity || 'auto',
    net: 'ws',
    type: 'none',
    host: target.hostHeader,
    path: wsPath,
    tls: target.tls ? 'tls' : '',
    sni: target.tls ? target.sni : '',
    alpn: target.tls ? (settings.alpn || 'http/1.1') : '',
    fp: target.tls ? (settings.fingerprint || 'chrome') : '',
  };
  return `vmess://${utf8ToBase64(JSON.stringify(obj))}`;
}

export function buildUriLines(userView, settings, requestHost) {
  const lines = [];

  // Always declare non-commercial free open-source status inside subscription lists
  lines.push(
    `vless://00000000-0000-0000-0000-000000000000@127.0.0.1:443?encryption=none&type=tcp#${encodeURIComponent('[Info; bukan node koneksi] '+FREE_NOTICE_ID)}`
  );

  { // Mandatory subscription usage/expiry notices; never user-configurable.
    const used = formatBytes(userView.usedBytes);
    const total = userView.limitBytes > 0 ? formatBytes(userView.limitBytes) : '∞ Tanpa Batas';
    const expLabel = userView.effectiveExpiresAt > 0
      ? `${userView.remainingDays} hari tersisa`
      : (userView.startOnFirstUse && userView.expiryDays > 0
          ? `${userView.expiryDays} hari (mulai saat koneksi pertama)`
          : 'Tanpa kedaluwarsa');
    const info1 = `${userView.name} · Kuota: ${used} / ${total}`;
    const info2 = `Masa berlaku: ${expLabel}`;
    lines.push(`vless://00000000-0000-0000-0000-000000000000@127.0.0.1:443?encryption=none&type=tcp#${encodeURIComponent('[Info; bukan node koneksi] '+info1)}`);
    lines.push(`vless://00000000-0000-0000-0000-000000000000@127.0.0.1:443?encryption=none&type=tcp#${encodeURIComponent('[Info; bukan node koneksi] '+info2)}`);
  }

  const nodes = buildNodeDescriptors(userView, settings, requestHost);
  for (const n of nodes) lines.push(n.uri);
  const { nodes: externalNodes } = parseExternalVpsNodes(settings?.externalVpsNodes);
  for (const ext of externalNodes) lines.push(ext.uri);
  return lines;
}

export function resolveRemoteDoHUrl(user, settings, requestHost) {
  if (settings.remoteDnsMode === 'private-doh') {
    return `https://${requestHost}/dns-query/${encodeURIComponent(user.subToken)}`;
  }
  if (settings.remoteDnsMode === 'google') return 'https://dns.google/dns-query';
  if (settings.remoteDnsMode === 'quad9') return 'https://dns.quad9.net/dns-query';
  return 'https://1.1.1.1/dns-query';
}

/* ------------------------------------------- Xray Full JSON (Fragment-ready) */

export function buildXrayConfigs(userView, settings, requestHost) {
  const nodes = buildNodeDescriptors(userView, settings, requestHost).filter((n) => n.tls);
  const remoteDoH = resolveRemoteDoHUrl(userView, settings, requestHost);
  const hostOnly = String(requestHost || '').split(':')[0];

  // Collect all server/clean domains that MUST resolve via direct DNS to prevent bootstrap loops
  const bootstrapDomains = new Set([`full:${hostOnly}`]);
  for (const n of nodes) {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(n.address) && !n.address.includes(':')) {
      bootstrapDomains.add(`full:${n.address}`);
    }
  }

  return nodes.map((node) => {
    const useFrag = Boolean(settings.enableFragment);
    const isXhttp = node.transport === 'xhttp';
    const isGrpc = node.transport === 'grpc';
    const ech = resolveEchConfig(settings, node.sni);
    const remarks = useFrag ? `${node.name} [Fragment]` : (ech.enabled ? `${node.name} [ECH]` : node.name);

    const streamSettings = {
      network: isGrpc ? 'grpc' : isXhttp ? 'xhttp' : 'ws',
      security: 'tls',
      tlsSettings: {
        serverName: node.sni,
        alpn: isXhttp ? ['h2', 'http/1.1'] : node.alpn,
        fingerprint: node.fingerprint,
        allowInsecure: false,
        ...(ech.enabled ? { echConfigList: ech.echConfigList } : {}),
      },
      ...(isGrpc
        ? {
            grpcSettings: {
              serviceName: node.grpcServiceName || 'NightlinesTun',
              multiMode: false,
            },
          }
        : isXhttp
        ? {
            xhttpSettings: {
              host: node.hostHeader,
              path: node.xhttpPath || buildXhttpPath(settings),
              mode: node.xhttpMode || settings.xhttpMode || 'stream-one',
              extra: node.xhttpExtra || buildXhttpExtra(node, settings),
            },
          }
        : {
            wsSettings: {
              path: node.wsPath,
              headers: { Host: node.hostHeader },
            },
          }),
      sockopt: {
        tcpKeepAliveIdle: Number(settings.tcpKeepAliveIdle) || (settings.gamingPreset ? 30 : 100),
        ...(settings.gamingPreset ? { tcpKeepAliveInterval: 15 } : {}),
        tcpNoDelay: true,
        ...(useFrag ? { dialerProxy: 'fragment' } : {}),
      },
    };

    const proxyOutbound = {
      tag: 'proxy',
      protocol: node.protocol,
      settings: node.protocol === 'vless'
        ? {
            vnext: [
              {
                address: node.address,
                port: node.port,
                users: [{ id: node.uuid, encryption: 'none' }],
              },
            ],
          }
        : node.protocol === 'vmess'
        ? {
            vnext: [
              {
                address: node.address,
                port: node.port,
                users: [{ id: node.uuid, alterId: 0, security: node.security || 'auto' }],
              },
            ],
          }
        : {
            servers: [
              {
                address: node.address,
                port: node.port,
                password: node.password,
                // Xray requires the cipher method on every Shadowsocks server entry.
                method: node.method || settings.ssMethod || 'aes-128-gcm',
              },
            ],
          },
      streamSettings,
    };

    const outbounds = [proxyOutbound];

    if (useFrag) {
      const fragSettings = {
        domainStrategy: 'UseIP',
        fragment: {
          packets: settings.fragmentPackets || 'tlshello',
          length: settings.fragmentLength || '10-20',
          interval: settings.fragmentInterval || '10-20',
        },
      };
      if (settings.enableNoise) {
        fragSettings.noises = [
          { type: 'rand', packet: '10-20', delay: '10-16' },
        ];
      }
      outbounds.push({
        tag: 'fragment',
        protocol: 'freedom',
        settings: fragSettings,
        streamSettings: {
          sockopt: {
            tcpKeepAliveIdle: Number(settings.tcpKeepAliveIdle) || (settings.gamingPreset ? 30 : 100),
            tcpNoDelay: true,
          },
        },
      });
    }

    outbounds.push(
      { tag: 'direct', protocol: 'freedom', settings: { domainStrategy: 'UseIP' } },
      { tag: 'block', protocol: 'blackhole', settings: { response: { type: 'none' } } }
    );

    // IMPORTANT: Keep bootstrapDomains strictly in `dns.servers[1].domains` so Xray resolves
    // clean addresses (e.g. www.speedtest.net) without routing browser traffic over DIRECT!
    const directDomains = [];
    if (settings.gamingPreset && settings.gamingBypassMlbb !== false) {
      for (const d of MLBB_DOMAINS) directDomains.push(`domain:${d}`);
    }
    if (settings.bypassIran) directDomains.push('geosite:category-ir', 'regexp:.*\\.ir$');
    if (settings.bypassChina) directDomains.push('geosite:cn');
    if (settings.bypassRussia) directDomains.push('geosite:category-ru');
    for (const d of settings.customDirectDomains || []) directDomains.push(d);

    const rules = [];
    if (settings.blockQuic) {
      rules.push({ type: 'field', network: 'udp', port: '443', outboundTag: 'block' });
    }
    const blockedDomains = [];
    if (settings.blockAds) blockedDomains.push('geosite:category-ads-all');
    if (settings.blockAdult) blockedDomains.push('geosite:category-porn');
    for (const d of settings.customBlockDomains || []) blockedDomains.push(d);
    if (blockedDomains.length) {
      rules.push({ type: 'field', domain: blockedDomains, outboundTag: 'block' });
    }

    if (settings.sanctionBypass && settings.customProxyDomains?.length) {
      rules.push({
        type: 'field',
        domain: settings.customProxyDomains,
        outboundTag: 'proxy',
      });
    }

    if (settings.bypassLAN) {
      rules.push({ type: 'field', ip: ['10.0.0.0/8','172.16.0.0/12','192.168.0.0/16','127.0.0.0/8','169.254.0.0/16','::1/128','fc00::/7','fe80::/10'], outboundTag: 'direct' });
    }
    if (settings.gamingPreset && settings.gamingBypassMlbb !== false) {
      rules.push({
        type: 'field',
        network: 'tcp,udp',
        port: MLBB_PORT_RANGES.join(','),
        outboundTag: 'direct',
      });
    }
    if (settings.udpBypassDirect) {
      rules.push({
        type: 'field',
        network: 'udp',
        port: '1-52,54-65535',
        outboundTag: 'direct',
      });
    }
    const directIps = [];
    if (settings.bypassIran) directIps.push('geoip:ir');
    if (settings.bypassChina) directIps.push('geoip:cn');
    if (settings.bypassRussia) directIps.push('geoip:ru');
    if (directDomains.length) {
      rules.push({ type: 'field', domain: directDomains, outboundTag: 'direct' });
    }
    if (directIps.length) {
      rules.push({ type: 'field', ip: directIps, outboundTag: 'direct' });
    }

    return {
      remarks,
      log: { loglevel: 'warning' },
      dns: {
        servers: [
          remoteDoH,
          {
            address: settings.directDns || '8.8.8.8',
            port: 53,
            domains: [...bootstrapDomains, ...directDomains],
          },
        ],
        queryStrategy: 'UseIP',
      },
      inbounds: [
        {
          tag: 'socks-in',
          port: 10808,
          listen: '127.0.0.1',
          protocol: 'socks',
          sniffing: { enabled: true, destOverride: ['http', 'tls'], routeOnly: false },
          settings: { auth: 'noauth', udp: true },
        },
        {
          tag: 'http-in',
          port: 10809,
          listen: '127.0.0.1',
          protocol: 'http',
          sniffing: { enabled: true, destOverride: ['http', 'tls'], routeOnly: false },
        },
      ],
      outbounds,
      routing: {
        domainStrategy: 'IPIfNonMatch',
        rules,
      },
    };
  });
}

/* ------------------------------------------- Sing-box / Hiddify JSON Config */

export function buildSingboxConfig(userView, settings, requestHost, options = {}) {
  // Sing-box does not natively implement Xray's XHTTP+XMUX wire protocol; filter to WS nodes only.
  const nodes = buildNodeDescriptors(userView, settings, requestHost).filter((n) => n.transport !== 'xhttp');
  const remoteDoH = resolveRemoteDoHUrl(userView, settings, requestHost);

  const nodeTags = [];
  const nodeOutbounds = nodes.map((n) => {
    nodeTags.push(n.name);
    if (n.protocol === 'shadowsocks') {
      return {
        type: 'shadowsocks',
        tag: n.name,
        server: n.address,
        server_port: n.port,
        method: n.method || 'aes-128-gcm',
        password: n.password,
        plugin: 'v2ray-plugin',
        plugin_opts: `mode=websocket;tls;host=${n.hostHeader};path=${n.cleanWsPath}`,
        ...(settings.gamingPreset ? { connect_timeout: '4s', tcp_fast_open: true } : {}),
      };
    }
    const out = {
      type: n.protocol,
      tag: n.name,
      server: n.address,
      server_port: n.port,
      transport: n.transport === 'grpc'
        ? { type: 'grpc', service_name: n.grpcServiceName || 'NightlinesTun' }
        : {
            type: 'ws',
            path: n.cleanWsPath,
            headers: { Host: n.hostHeader },
            ...(n.earlyData > 0
              ? { max_early_data: n.earlyData, early_data_header_name: 'Sec-WebSocket-Protocol' }
              : {}),
          },
    };
    if (n.protocol === 'vless') {
      // Every VLESS transport authenticates with the UUID (WS, XHTTP and gRPC alike).
      out.uuid = n.uuid;
      if (settings.gamingPreset && settings.gamingUdpOverTcp) out.packet_encoding = 'xudp';
    } else if (n.protocol === 'vmess') {
      out.uuid = n.uuid;
      out.security = n.security || 'auto';
      out.alter_id = 0;
    } else out.password = n.password;

    if (settings.gamingPreset) {
      out.connect_timeout = '4s';
      out.tcp_fast_open = true;
    }

    if (n.tls) {
      const ech = resolveEchConfig(settings, n.sni);
      out.tls = {
        enabled: true,
        server_name: n.sni,
        alpn: n.alpn,
        utls: { enabled: true, fingerprint: n.fingerprint },
        ...(settings.enableFragment ? { record_fragment: true } : {}),
        ...(ech.enabled
          ? {
              ech: {
                enabled: true,
                ...(ech.isBase64 ? { config: [ech.echConfigList] } : { query_server_name: n.sni }),
              },
            }
          : {}),
      };
    }
    return out;
  });

  const directSuffixes = [];
  if (settings.gamingPreset && settings.gamingBypassMlbb !== false) {
    for (const d of MLBB_DOMAINS) directSuffixes.push(`.${d}`);
  }
  if (settings.bypassIran) directSuffixes.push('.ir', '.xn--mgba3a4f16a');
  if (settings.bypassChina) directSuffixes.push('.cn');
  if (settings.bypassRussia) directSuffixes.push('.ru');
  for (const d of settings.customDirectDomains || []) {
    directSuffixes.push(d.replace(/^domain:/, '.'));
  }

  const routeRules = [
    { protocol: 'dns', outbound: 'dns-out' },
  ];
  if (settings.bypassLAN) {
    routeRules.push({ ip_is_private: true, outbound: 'direct' });
  }
  if (settings.gamingPreset && settings.gamingBypassMlbb !== false) {
    routeRules.push({
      network: ['tcp', 'udp'],
      port_range: MLBB_PORT_RANGES.map((r) => r.replace('-', ':')),
      outbound: 'direct',
    });
  }
  if (settings.blockQuic) {
    routeRules.push({ network: 'udp', port: 443, outbound: 'block' });
  }
  if (settings.customBlockDomains?.length) {
    routeRules.push({ domain_suffix: settings.customBlockDomains, outbound: 'block' });
  }
  if (settings.sanctionBypass && settings.customProxyDomains?.length) {
    routeRules.push({ domain_suffix: settings.customProxyDomains, outbound: 'NIGHTLINES' });
  }
  if (directSuffixes.length) {
    routeRules.push({ domain_suffix: directSuffixes, outbound: 'direct' });
  }
  if (settings.udpBypassDirect) {
    routeRules.push({ network: 'udp', port_range: ['1:52', '54:65535'], outbound: 'direct' });
  }

  return {
    log: { level: 'warn', timestamp: true },
    dns: {
      servers: [
        {
          tag: 'dns-remote',
          address: remoteDoH,
          address_resolver: 'dns-direct',
          detour: 'NIGHTLINES',
        },
        {
          tag: 'dns-direct',
          address: settings.directDns || '8.8.8.8',
          detour: 'direct',
        },
      ],
      rules: [
        { outbound: 'any', server: 'dns-direct' },
        ...(directSuffixes.length ? [{ domain_suffix: directSuffixes, server: 'dns-direct' }] : []),
      ],
      final: 'dns-remote',
    },
    inbounds: [
      {
        type: 'mixed',
        tag: 'mixed-in',
        listen: options?.tun ? '0.0.0.0' : '127.0.0.1',
        listen_port: 10808,
        sniff: true,
      },
      ...(options?.tun
        ? [
            {
              type: 'tun',
              tag: 'tun-in',
              interface_name: 'tun0',
              inet4_address: '172.19.0.1/30',
              mtu: settings.gamingPreset ? 1280 : 1500,
              auto_route: true,
              strict_route: true,
              stack: 'system',
              sniff: true,
            },
          ]
        : []),
    ],
    outbounds: (() => {
      const { nodes: externalNodes } = parseExternalVpsNodes(settings?.externalVpsNodes);
      const extOutbounds = externalNodes.flatMap((ext) => toSingboxOutbounds(ext));
      const extTcpTags = externalNodes.filter((ext) => ext.plane === 'tcp').map((ext) => ext.tag);
      const extUdpTags = externalNodes.filter((ext) => ext.plane === 'udp').map((ext) => ext.tag);
      const allTags = [...nodeTags, ...externalNodes.map((ext) => ext.tag)];
      const tcpTags = [...nodeTags, ...extTcpTags];
      const intervalSec = resolveUrlTestIntervalSec(settings);
      const interval = `${Math.max(1, Math.round(intervalSec / 60))}m`;
      const tolerance = settings.gamingPreset ? 50 : 80;
      const dualGroups = [];
      const selectorChoices = ['Auto Best'];
      if (externalNodes.length > 0 && tcpTags.length > 0) {
        selectorChoices.push('Auto-TCP');
        dualGroups.push({
          type: 'urltest',
          tag: 'Auto-TCP',
          outbounds: tcpTags,
          url: 'https://www.gstatic.com/generate_204',
          interval,
          tolerance,
          idle_timeout: '30m',
        });
      }
      if (extUdpTags.length > 0) {
        selectorChoices.push('Auto-UDP');
        dualGroups.push({
          type: 'urltest',
          tag: 'Auto-UDP',
          outbounds: extUdpTags,
          url: 'https://www.gstatic.com/generate_204',
          interval,
          tolerance,
          idle_timeout: '30m',
        });
      }
      return [
        {
          type: 'selector',
          tag: 'NIGHTLINES',
          outbounds: [...selectorChoices, ...allTags, 'direct'],
          default: 'Auto Best',
        },
        {
          type: 'urltest',
          tag: 'Auto Best',
          outbounds: allTags,
          url: 'https://www.gstatic.com/generate_204',
          interval,
          tolerance,
          idle_timeout: '30m',
        },
        ...dualGroups,
        ...nodeOutbounds,
        ...extOutbounds,
        { type: 'direct', tag: 'direct' },
        { type: 'block', tag: 'block' },
        { type: 'dns', tag: 'dns-out' },
      ];
    })(),
    route: {
      auto_detect_interface: true,
      rules: routeRules,
      final: 'NIGHTLINES',
    },
  };
}

/* ------------------------------------------- Clash Meta / Mihomo YAML Config */

export const yamlStr = (v) => JSON.stringify(String(v ?? ''));

export function buildClashYaml(userView, settings, requestHost, options = {}) {
  // Clash Meta / Mihomo uses WS transport; Xray XHTTP+XMUX is exported via Xray JSON & VLESS URI.
  const nodes = buildNodeDescriptors(userView, settings, requestHost).filter((n) => n.transport !== 'xhttp');
  const proxyLines = [];
  const names = [];

  for (const n of nodes) {
    const qName = yamlStr(n.name);
    const ech = n.tls ? resolveEchConfig(settings, n.sni) : { enabled: false };
    const echLines = ech.enabled
      ? [
          `    ech-opts:`,
          `      enable: true`,
          ...(ech.isBase64 ? [`      config: ${yamlStr(ech.echConfigList)}`] : []),
        ]
      : [];
    names.push(`      - ${qName}`);
    if (n.protocol === 'vless' && n.transport !== 'grpc') {
      proxyLines.push(
        `  - name: ${qName}`,
        `    type: vless`,
        `    server: ${yamlStr(n.address)}`,
        `    port: ${Number(n.port) || 443}`,
        `    uuid: ${yamlStr(n.uuid)}`,
        `    udp: true`,
        ...(settings.gamingPreset && settings.gamingUdpOverTcp
          ? [`    packet-encoding: xudp`, `    xudp: true`]
          : []),
        ...(settings.gamingPreset ? [`    tfo: true`] : []),
        `    tls: ${n.tls ? 'true' : 'false'}`,
        ...(n.tls
          ? [
              `    servername: ${yamlStr(n.sni)}`,
              `    client-fingerprint: ${yamlStr(n.fingerprint)}`,
              `    alpn: [${(n.alpn || []).map((a) => yamlStr(a)).join(', ')}]`,
              ...echLines,
            ]
          : []),
        `    network: ws`,
        `    ws-opts:`,
        `      path: ${yamlStr(n.cleanWsPath)}`,
        `      headers:`,
        `        Host: ${yamlStr(n.hostHeader)}`,
        ...(n.earlyData > 0
          ? [
              `      max-early-data: ${Number(n.earlyData)}`,
              `      early-data-header-name: Sec-WebSocket-Protocol`,
            ]
          : [])
      );
    } else if (n.protocol === 'shadowsocks') {
      proxyLines.push(
        `  - name: ${qName}`,
        `    type: ss`,
        `    server: ${yamlStr(n.address)}`,
        `    port: ${Number(n.port) || 443}`,
        `    cipher: ${yamlStr(n.method || 'aes-128-gcm')}`,
        `    password: ${yamlStr(n.password)}`,
        `    udp: false`,
        `    plugin: v2ray-plugin`,
        `    plugin-opts:`,
        `      mode: websocket`,
        `      tls: true`,
        `      host: ${yamlStr(n.hostHeader)}`,
        `      path: ${yamlStr(n.cleanWsPath)}`
      );
    } else if (n.protocol === 'vless' && n.transport === 'grpc') {
      proxyLines.push(
        `  - name: ${qName}`,
        `    type: vless`,
        `    server: ${yamlStr(n.address)}`,
        `    port: ${Number(n.port) || 443}`,
        `    uuid: ${yamlStr(n.uuid)}`,
        `    udp: true`,
        `    tls: true`,
        `    servername: ${yamlStr(n.sni)}`,
        `    client-fingerprint: ${yamlStr(n.fingerprint)}`,
        `    alpn: ["h2"]`,
        ...echLines,
        `    network: grpc`,
        `    grpc-opts:`,
        `      grpc-service-name: ${yamlStr(n.grpcServiceName || 'NightlinesTun')}`
      );
    } else if (n.protocol === 'vmess') {
      proxyLines.push(
        `  - name: ${qName}`,
        `    type: vmess`,
        `    server: ${yamlStr(n.address)}`,
        `    port: ${Number(n.port) || 443}`,
        `    uuid: ${yamlStr(n.uuid)}`,
        `    alterId: 0`,
        `    cipher: ${yamlStr(n.security || 'auto')}`,
        `    udp: true`,
        `    tls: ${n.tls ? 'true' : 'false'}`,
        ...(n.tls
          ? [
              `    servername: ${yamlStr(n.sni)}`,
              `    client-fingerprint: ${yamlStr(n.fingerprint)}`,
              `    alpn: [${(n.alpn || []).map((a) => yamlStr(a)).join(', ')}]`,
              ...echLines,
            ]
          : []),
        `    network: ws`,
        `    ws-opts:`,
        `      path: ${yamlStr(n.cleanWsPath)}`,
        `      headers:`,
        `        Host: ${yamlStr(n.hostHeader)}`,
        ...(n.earlyData > 0
          ? [
              `      max-early-data: ${Number(n.earlyData)}`,
              `      early-data-header-name: Sec-WebSocket-Protocol`,
            ]
          : [])
      );
    } else {
      proxyLines.push(
        `  - name: ${qName}`,
        `    type: trojan`,
        `    server: ${yamlStr(n.address)}`,
        `    port: ${Number(n.port) || 443}`,
        `    password: ${yamlStr(n.password)}`,
        `    udp: true`,
        `    sni: ${yamlStr(n.sni)}`,
        `    client-fingerprint: ${yamlStr(n.fingerprint)}`,
        `    alpn: [${(n.alpn || []).map((a) => yamlStr(a)).join(', ')}]`,
        ...echLines,
        `    network: ws`,
        `    ws-opts:`,
        `      path: ${yamlStr(n.cleanWsPath)}`,
        `      headers:`,
        `        Host: ${yamlStr(n.hostHeader)}`,
        ...(n.earlyData > 0
          ? [
              `      max-early-data: ${Number(n.earlyData)}`,
              `      early-data-header-name: Sec-WebSocket-Protocol`,
            ]
          : [])
      );
    }
  }

  const { nodes: externalNodes } = parseExternalVpsNodes(settings?.externalVpsNodes);
  const extTcpNames = [];
  const extUdpNames = [];
  const workerNames = [...names];
  for (const ext of externalNodes) {
    const qName = yamlStr(ext.tag);
    proxyLines.push(...toClashProxyLines(ext, yamlStr));
    names.push(`      - ${qName}`);
    if (ext.plane === 'udp') extUdpNames.push(`      - ${qName}`);
    else extTcpNames.push(`      - ${qName}`);
  }
  const hasExternalNodes = externalNodes.length > 0;
  const tcpGroupNames = [...workerNames, ...extTcpNames];
  const clashInterval = resolveUrlTestIntervalSec(settings);
  const clashTolerance = settings.gamingPreset ? 50 : 80;
  const dualGroupChoices = [
    ...(hasExternalNodes && tcpGroupNames.length ? ['      - "Auto-TCP"'] : []),
    ...(extUdpNames.length ? ['      - "Auto-UDP"'] : []),
  ];
  const dualGroupBlocks = [
    ...(hasExternalNodes && tcpGroupNames.length
      ? [
          '  - name: "Auto-TCP"',
          '    type: url-test',
          '    url: https://www.gstatic.com/generate_204',
          `    interval: ${clashInterval}`,
          `    tolerance: ${clashTolerance}`,
          '    lazy: true',
          '    proxies:',
          ...tcpGroupNames,
        ]
      : []),
    ...(extUdpNames.length
      ? [
          '  - name: "Auto-UDP"',
          '    type: url-test',
          '    url: https://www.gstatic.com/generate_204',
          `    interval: ${clashInterval}`,
          `    tolerance: ${clashTolerance}`,
          '    lazy: true',
          '    proxies:',
          ...extUdpNames,
        ]
      : []),
  ];

  const rules = [];
  if (settings.bypassLAN) rules.push('  - GEOIP,PRIVATE,DIRECT,no-resolve');
  if (settings.gamingPreset && settings.gamingBypassMlbb !== false) {
    for (const d of MLBB_DOMAINS) {
      rules.push(`  - ${yamlStr(`DOMAIN-SUFFIX,${d},DIRECT`)}`);
    }
    for (const pr of MLBB_PORT_RANGES) {
      rules.push(`  - AND,((NETWORK,UDP),(DST-PORT,${pr})),DIRECT`);
      rules.push(`  - AND,((NETWORK,TCP),(DST-PORT,${pr})),DIRECT`);
    }
  }
  if (settings.blockQuic) rules.push('  - AND,((NETWORK,UDP),(DST-PORT,443)),REJECT');
  for (const d of settings.customBlockDomains || []) {
    rules.push(`  - ${yamlStr(`DOMAIN-SUFFIX,${String(d).replace(/^\./, '')},REJECT`)}`);
  }
  if (settings.sanctionBypass) {
    for (const d of settings.customProxyDomains || []) {
      rules.push(`  - ${yamlStr(`DOMAIN-SUFFIX,${String(d).replace(/^\./, '')},NIGHTLINES`)}`);
    }
  }
  for (const d of settings.customDirectDomains || []) {
    rules.push(`  - ${yamlStr(`DOMAIN-SUFFIX,${String(d).replace(/^\./, '')},DIRECT`)}`);
  }
  if (settings.bypassIran) {
    rules.push('  - DOMAIN-SUFFIX,ir,DIRECT');
    rules.push('  - GEOIP,IR,DIRECT,no-resolve');
  }
  if (settings.bypassChina) rules.push('  - GEOIP,CN,DIRECT,no-resolve');
  if (settings.bypassRussia) rules.push('  - GEOIP,RU,DIRECT,no-resolve');
  if (settings.udpBypassDirect) {
    rules.push('  - AND,((NETWORK,UDP),(NOT,((DST-PORT,53)))),DIRECT');
  }
  rules.push('  - MATCH,NIGHTLINES');

  const routerTun = Boolean(options?.tun);
  const fakeIpFilters = [
    ...(routerTun ? ['*.lan', '*.local', '+.ntp.org', '+.msftconnecttest.com'] : []),
    ...(settings.gamingPreset && settings.gamingBypassMlbb !== false ? MLBB_DOMAINS.map((d) => `+.${d}`) : []),
  ];
  return [
    'mixed-port: 7890',
    `allow-lan: ${routerTun ? 'true' : 'false'}`,
    ...(routerTun ? ['bind-address: "*"'] : []),
    'mode: rule',
    'log-level: warning',
    'ipv6: true',
    'unified-delay: true',
    'tcp-concurrent: true',
    `global-client-fingerprint: ${yamlStr(settings.fingerprint || 'chrome')}`,
    'dns:',
    '  enable: true',
    '  ipv6: true',
    '  enhanced-mode: fake-ip',
    '  fake-ip-range: 198.18.0.1/16',
    ...(fakeIpFilters.length
      ? [
          '  fake-ip-filter:',
          ...fakeIpFilters.map((d) => `    - ${yamlStr(d)}`),
        ]
      : []),
    '  default-nameserver:',
    `    - ${yamlStr(settings.directDns || '8.8.8.8')}`,
    '    - 1.1.1.1',
    '  nameserver:',
    '    - https://1.1.1.1/dns-query',
    '    - https://dns.google/dns-query',
    ...(routerTun
      ? [
          'tun:',
          '  enable: true',
          '  stack: system',
          '  auto-route: true',
          '  auto-detect-interface: true',
          '  dns-hijack:',
          '    - "any:53"',
          '    - "tcp://any:53"',
        ]
      : []),
    'proxies:',
    ...proxyLines,
    'proxy-groups:',
    '  - name: "NIGHTLINES"',
    '    type: select',
    '    proxies:',
    '      - "Auto Best"',
    ...dualGroupChoices,
    ...names,
    '      - DIRECT',
    '  - name: "Auto Best"',
    '    type: url-test',
    '    url: https://www.gstatic.com/generate_204',
    `    interval: ${clashInterval}`,
    `    tolerance: ${clashTolerance}`,
    '    lazy: true',
    '    proxies:',
    ...names,
    ...dualGroupBlocks,
    'rules:',
    ...rules,
    '',
  ].join('\n');
}

/* ------------------------------------------- Subscription HTTP Dispatcher */

export function buildSubscriptionTitle(userView,settings,requestHost){
 const nodes=buildNodeDescriptors(userView,settings,requestHost),codes=[...new Set(nodes.map(n=>n.countryCode).filter(Boolean))];
 const label=codes.length?codes.slice(0,8).map(cc=>countryFlag(cc)+' '+cc).join(' / ')+(codes.length>8?' +'+(codes.length-8):''):'';
 return `${PANEL_BRAND} · ${userView.name}${label?' · '+label:''}`;
}
export function buildSubscriptionLinks(origin,userView,settings,requestHost=new URL(origin).host){
 const title=buildSubscriptionTitle(userView,settings,requestHost),links={};for(const format of ['b64','raw','xray','singbox','clash']){const u=new URL('/sub/'+encodeURIComponent(userView.subToken),origin);u.searchParams.set('format',format);u.hash=title;links[format]=u.toString();}return links;
}
export function buildSubscriptionHeaders(userView, settings, requestHost) {
  const titleB64 = utf8ToBase64(buildSubscriptionTitle(userView,settings,requestHost));
  const announceB64 = utf8ToBase64(FREE_NOTICE_FULL);
  const expSec = userView.effectiveExpiresAt > 0 ? Math.floor(userView.effectiveExpiresAt / 1000) : 0;
  return {
    'cache-control': 'no-store, no-cache, must-revalidate, private',
    'profile-title': `base64:${titleB64}`,
    'announce': `base64:${announceB64}`,
    'profile-update-interval': String(settings.subUpdateHours || 6),
    'subscription-userinfo': `upload=${userView.usedUpBytes}; download=${userView.usedDownBytes}; total=${userView.limitBytes}; expire=${expSec}`,
    'profile-web-page-url': `https://${requestHost}/sub/${encodeURIComponent(userView.subToken)}`,
    'access-control-allow-origin': '*',
    'access-control-expose-headers':'profile-title, subscription-userinfo, profile-update-interval',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-robots-tag': 'noindex, nofollow, noarchive',
  };
}

export function detectSubscriptionFormat(request) {
  const url = new URL(request.url);
  const explicit = (url.searchParams.get('format') || url.searchParams.get('target') || '').toLowerCase();
  if (explicit) {
    if(explicit==='html')return 'html';
    if (['xray', 'fragment', 'frag'].includes(explicit)) return 'xray';
    if (['singbox', 'sing-box', 'sfa', 'hiddify'].includes(explicit)) return 'singbox';
    if (['clash', 'mihomo', 'yaml'].includes(explicit)) return 'clash';
    if (['raw', 'txt', 'plain', 'v2ray'].includes(explicit)) return 'raw';
    if (['b64', 'base64'].includes(explicit)) return 'b64';
    if (explicit === 'json') return 'json';
  }

  const ua = (request.headers.get('user-agent') || '').toLowerCase();
  const accept = (request.headers.get('accept') || '').toLowerCase();

  // Known VPN client user-agents take priority over Accept
  if (/clash|mihomo|flclash|verge|stash/.test(ua)) return 'clash';
  if (/sing-box|sfa|sfi|sft|hiddify/.test(ua)) return 'singbox';
  if (/v2ray|mahsa|streisand|nekobox|nekoray|shadowrocket|v2box|foxray|happ/.test(ua)) return 'b64';

  if (accept.includes('text/html') && /mozilla|chrome|safari|firefox|edg/i.test(ua)) {
    return 'html';
  }
  if (accept.includes('application/json')) return 'json';
  return 'b64';
}

// Explicit, per-download profiles. Stored settings and existing subscriptions are unchanged.
export function connectionProfile(settings,profile){
  if (profile === 'ech-on') {
    return { ...settings, enableECH: true, enableFragment: false };
  }
  if (profile === 'ech-off-frag') {
    return {
      ...settings,
      enableECH: false,
      enableFragment: true,
      fragmentMode: 'tlshello',
      fragmentPackets: 'tlshello',
      fragmentLength: '10-20',
      fragmentInterval: '10-20',
    };
  }
  if (profile === 'xhttp') {
    return { ...settings, enableVless: true, enableXhttp: true, xhttpMode: settings.xhttpMode || 'stream-one' };
  }
  if (profile === 'xhttp-split') {
    return { ...settings, enableVless: true, enableXhttp: true, xhttpMode: 'packet-up' };
  }
  if(!['baseline','tlshello-small','fragment-lab','auto'].includes(profile))return settings;
  return {...settings,tlsPorts:[443],enableHttpPorts:false,earlyData:0,alpn:'http/1.1',enableECH:false,
    customDomains:[],cleanIPs:['tlshello-small','auto'].includes(profile)?settings.cleanIPs:[],bypassIran:false,bypassChina:false,bypassRussia:false,blockAds:false,blockAdult:false,
    remoteDnsMode:'cloudflare',directDns:'localhost',enableFragment:profile!=='baseline',enableNoise:false,
    fragmentMode:'tlshello',fragmentPackets:'tlshello',fragmentLength:'5-16',fragmentInterval:'2-3'};
}

// Client-side measured selection, inspired by Xray observatory/leastPing architecture.
export function buildAutomaticXray(user,settings,requestHost){
  const safe=connectionProfile(settings,'auto'),protocol=safe.enableVless?'vless':'trojan';
  const selected=[],seen=new Set([String(requestHost).split(':')[0].toLowerCase()+':443']);
  for(const raw of safe.cleanIPs||[]){const entry=parseCleanEntry(raw);if(!entry)continue;const port=entry.portOverride||443;if(![443,2053,2083,2087,2096,8443].includes(port))continue;const key=entry.address.toLowerCase()+':'+port;if(seen.has(key))continue;seen.add(key);selected.push(raw);if(selected.length>=3)break;}
  safe.cleanIPs=selected; // Bound generation before building config objects, not after.
  const variants=[['5-16','2-3'],['10-20','1-3'],['100-200','1-3']];
  const proxies=[],fragments=[];let base=null,addresses=[];
  variants.forEach(([length,interval],index)=>{
    const configs=buildXrayConfigs(user,{...safe,fragmentLength:length,fragmentInterval:interval},requestHost).filter(c=>c.outbounds[0].protocol===protocol);
    if(!base)base=configs[0];
    configs.forEach(c=>{
      const proxy=JSON.parse(JSON.stringify(c.outbounds[0]));
      const endpoint=protocol==='vless'?proxy.settings.vnext[0]:proxy.settings.servers[0];
      const key=endpoint.address+':'+endpoint.port;
      if(!addresses.includes(key)){if(addresses.length>=4)return;addresses.push(key);}
      const fragmentTag='nl-fragment-'+index;
      proxy.tag='nl-probe-'+(proxies.length+1);proxy.streamSettings.sockopt.dialerProxy=fragmentTag;
      proxies.push(proxy);
      if(!fragments.some(f=>f.tag===fragmentTag)){const f=JSON.parse(JSON.stringify(c.outbounds.find(o=>o.tag==='fragment')));f.tag=fragmentTag;fragments.push(f);}
    });
  });
  if(!base)return [];
  const config=JSON.parse(JSON.stringify(base));
  config.remarks='NIGHTLINES · Auto IP / Fragment · measured in Xray client';
  config.outbounds=proxies.concat(fragments,base.outbounds.filter(o=>['direct','block'].includes(o.tag)));
  config.dns={servers:['localhost'],queryStrategy:'UseIP'};
  config.routing.domainStrategy='AsIs';
  config.routing.rules=config.routing.rules.map(r=>{if(r.outboundTag!=='proxy')return r;const copy={...r,balancerTag:'auto-edge'};delete copy.outboundTag;return copy;});
  config.routing.rules.push({type:'field',network:'tcp,udp',balancerTag:'auto-edge'});
  config.routing.balancers=[{tag:'auto-edge',selector:['nl-probe-'],strategy:{type:'leastPing'},fallbackTag:proxies[0].tag}];
  config.observatory={subjectSelector:['nl-probe-'],probeURL:'https://www.gstatic.com/generate_204',probeInterval:'5m',enableConcurrency:true};
  return [config];
}

export function serveSubscription(request, user, settings = {}, assets = {}, options = {}) {
  try {
    const url = new URL(request.url);
    const requestHost = url.host || 'localhost';
    const baseSettings = settings && typeof settings === 'object' ? settings : {};
    const transportParam = (url.searchParams.get('transport') || '').toLowerCase();
    const withTransport = transportParam === 'xhttp' ? { ...baseSettings, enableVless: true, enableXhttp: true } : baseSettings;
    const echParam = (url.searchParams.get('ech') || '').toLowerCase();
    const withEch = echParam === '1' || echParam === 'on' || echParam === 'true'
      ? { ...withTransport, enableECH: true }
      : (echParam === '0' || echParam === 'off' || echParam === 'false' ? { ...withTransport, enableECH: false } : withTransport);
    const safeSettings = connectionProfile(withEch, url.searchParams.get('profile'));
    const userView = enrichUserView(user);
    if (userView.status === 'revoked') {
      return new Response(
        JSON.stringify({ ok: false, error: 'Tautan langganan tidak valid, kedaluwarsa, atau telah dicabut.' }),
        {
          status: 404,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store, private',
            'x-content-type-options': 'nosniff',
          },
        }
      );
    }
    const headers = buildSubscriptionHeaders(userView, safeSettings, requestHost);
    const fmt = detectSubscriptionFormat(request);

    if(url.searchParams.get('profile')==='auto'&&fmt!=='xray')return new Response('Pilihan otomatis hanya didukung dengan format=xray dan konfigurasi JSON lengkap.',{status:400,headers:{...headers,'content-type':'text/plain; charset=utf-8'}});

    if (fmt === 'html') {
      const htmlHeaders = {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store, no-cache, must-revalidate, private',
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'DENY',
        'x-content-type-options': 'nosniff',
        'x-robots-tag': 'noindex, nofollow, noarchive',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      };
      const pressPassAllowed =
        userView.status === 'active' &&
        (options?.pressPassMode === true || safeSettings.allowLegacyPressPass === true);
      const html = pressPassAllowed
        ? renderSubscriberPressPass(userView, safeSettings, requestHost, assets, {
            pressPassMeta: options?.pressPassMeta || null,
          })
        : renderRestrictedPressPassPage(userView, safeSettings, assets);
      return new Response(html, {
        status: 200,
        headers: htmlHeaders,
      });
    }

    if (userView.status !== 'active') {
      if (fmt === 'json') {
        return new Response(
          JSON.stringify({ ok: false, status: userView.status, name: userView.name, nodes: [] }, null, 2),
          { headers: { ...headers, 'content-type': 'application/json; charset=utf-8' } }
        );
      }
      const reasonMap = {
        paused: 'Langganan dijeda sementara (Paused)',
        expired: 'Masa berlaku langganan telah habis (Expired)',
        quota: 'Kuota data langganan telah habis (Quota Reached)',
      };
      const msg = `[!] ${userView.name}: ${reasonMap[userView.status] || 'Tidak aktif'}`;
      const deadUri = `vless://00000000-0000-0000-0000-000000000000@127.0.0.1:443?encryption=none&type=tcp#${encodeURIComponent(msg)}`;
      if (fmt === 'raw') {
        return new Response(deadUri + '\n', { headers: { ...headers, 'content-type': 'text/plain; charset=utf-8' } });
      }
      return new Response(utf8ToBase64(deadUri + '\n'), {
        headers: { ...headers, 'content-type': 'text/plain; charset=utf-8' },
      });
    }

    if (fmt === 'xray') {
      const variants=url.searchParams.get('profile')==='fragment-lab'?[['5-16','2-3'],['10-20','1-3'],['100-200','1-3']]:null;
      const configs=url.searchParams.get('profile')==='auto'?buildAutomaticXray(userView,safeSettings,requestHost):variants?variants.flatMap(([length,interval])=>buildXrayConfigs(userView,{...safeSettings,fragmentLength:length,fragmentInterval:interval},requestHost).map(c=>({...c,remarks:c.remarks+' [TLSHello '+length+' / '+interval+']'}))):buildXrayConfigs(userView,safeSettings,requestHost);
      const body = JSON.stringify(configs, null, 2);
      return new Response(body, {
        headers: { ...headers, 'content-type': 'application/json; charset=utf-8' },
      });
    }

    const tunParam = (url.searchParams.get('tun') || '').toLowerCase();
    const routerTun =
      tunParam === '1' ||
      tunParam === 'true' ||
      (url.searchParams.get('profile') || '').toLowerCase() === 'router';

    if (fmt === 'singbox') {
      const body = JSON.stringify(
        buildSingboxConfig(userView, safeSettings, requestHost, { tun: routerTun }),
        null,
        2
      );
      return new Response(body, {
        headers: { ...headers, 'content-type': 'application/json; charset=utf-8' },
      });
    }

    if (fmt === 'clash') {
      const body = buildClashYaml(userView, safeSettings, requestHost, { tun: routerTun });
      return new Response(body, {
        headers: { ...headers, 'content-type': 'text/yaml; charset=utf-8' },
      });
    }

    const lines = buildUriLines(userView, safeSettings, requestHost);

    if (fmt === 'json') {
      const nodes = buildNodeDescriptors(userView, safeSettings, requestHost);
      return new Response(
        JSON.stringify(
          {
            name: `${PANEL_BRAND} · ${userView.name}`,
            status: userView.status,
            vless: nodes.find((n) => n.protocol === 'vless')?.uri || null,
            vmess: nodes.find((n) => n.protocol === 'vmess')?.uri || null,
            trojan: nodes.find((n) => n.protocol === 'trojan')?.uri || null,
            nodes,
            clash: buildClashYaml(userView, safeSettings, requestHost),
            singbox: buildSingboxConfig(userView, safeSettings, requestHost),
            xray: buildXrayConfigs(userView, safeSettings, requestHost),
          },
          null,
          2
        ),
        { headers: { ...headers, 'content-type': 'application/json; charset=utf-8' } }
      );
    }

    if (fmt === 'raw') {
      return new Response(lines.join('\n') + '\n', {
        headers: { ...headers, 'content-type': 'text/plain; charset=utf-8' },
      });
    }

    return new Response(utf8ToBase64(lines.join('\n')), {
      headers: { ...headers, 'content-type': 'text/plain; charset=utf-8' },
    });
  } catch (err) {
    return new Response(`Subscription generation error: ${err?.message || 'unknown'}`, {
      status: 500,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
}

/* ------------------------------- Bilingual Newsprint Subscriber Press Pass */

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderRestrictedPressPassPage(userView, settings = {}, assets = {}) {
  const usedStr = formatBytes(userView.usedBytes);
  const limitStr = userView.limitBytes > 0 ? formatBytes(userView.limitBytes) : '∞';
  const statusIdMap = { active: 'Aktif', paused: 'Dijeda', expired: 'Kedaluwarsa', quota: 'Kuota Habis', revoked: 'Dicabut' };
  const statusEnMap = { active: 'ACTIVE', paused: 'PAUSED', expired: 'EXPIRED', quota: 'QUOTA FULL', revoked: 'REVOKED' };
  const expId = userView.effectiveExpiresAt > 0
    ? `${userView.remainingDays} hari tersisa (${new Date(userView.effectiveExpiresAt).toISOString().slice(0, 10)})`
    : (userView.startOnFirstUse && userView.expiryDays > 0
        ? `${userView.expiryDays} hari (mulai saat koneksi pertama)`
        : 'Tanpa batas');
  const expEn = userView.effectiveExpiresAt > 0
    ? `${userView.remainingDays} days left (${new Date(userView.effectiveExpiresAt).toISOString().slice(0, 10)})`
    : (userView.startOnFirstUse && userView.expiryDays > 0
        ? `${userView.expiryDays}d (starts on first connect)`
        : 'No expiry');
  return `<!doctype html>
<html lang="id" dir="ltr" data-lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<title>${PANEL_BRAND} — Status Pelanggan · ${esc(userView.name)}</title>
<style>${assets.style || ''}</style>
</head>
<body>
<div class="grain" aria-hidden="true"></div>
<div class="wrap">
  <header class="masthead">
    <div class="topline">
      <span class="tick mono">SUBSCRIBER STATUS · V${PANEL_VERSION}</span>
      <span class="bar"></span>
      <span class="tick mono">HARDENED MODE</span>
    </div>
    <h1 class="mast-title">${PANEL_BRAND}</h1>
    <div class="subline">
      <span>Status Langganan: ${esc(userView.name)}</span>
      <span class="mono sm">${esc(statusEnMap[userView.status] || 'RESTRICTED')}</span>
    </div>
    <div class="doblerule"><i></i><i></i></div>
  </header>
  <section class="card" style="margin-top:20px">
    <p class="kicker">RINGKASAN AKUN / ACCOUNT LEDGER</p>
    <div class="stat-strip">
      <span class="badge ${userView.status === 'active' ? 'ok' : 'bad'}">${esc(statusIdMap[userView.status] || userView.status)} · ${esc(statusEnMap[userView.status] || userView.status)}</span>
      <span class="mono sm">CONNECTIONS: ${userView.connections || 0}</span>
    </div>
    <table class="specs" style="margin-top:12px">
      <tbody>
        <tr><th>Pelanggan / HOLDER</th><td>${esc(userView.name)}</td></tr>
        <tr><th>Pemakaian Data / TRAFFIC</th><td class="mono">${esc(usedStr)} / ${esc(limitStr)}</td></tr>
        <tr><th>Masa Berlaku / VALIDITY</th><td>${esc(expId)} · ${esc(expEn)}</td></tr>
      </tbody>
    </table>
    <p class="hint" style="margin-top:16px">Halaman Press Pass permanen di URL browser dibatasi demi keamanan agar kredensial node, token DoH, dan sandi tidak terbuka pada riwayat browser atau tautan publik. Untuk menyambungkan perangkat, impor tautan langganan langsung ke aplikasi klien (<code>?format=b64</code>, <code>?format=xray</code>, <code>?format=singbox</code>, <code>?format=clash</code>) atau minta tautan <strong>Press Pass sementara sekali pakai</strong> (<code>/sub/pass/&lt;token&gt;</code>) kepada admin.</p>
  </section>
  <footer>
    <div class="doblerule"><i></i><i></i></div>
    <p class="colophon mono sm">NIGHTLINES V${PANEL_VERSION} · FREE &amp; OPEN-SOURCE · NOT FOR SALE</p>
  </footer>
</div>
</body>
</html>`;
}

export function renderSubscriberPressPass(userView, settings, requestHost, assets = {}, options = {}) {
  if (!userView || userView.status !== 'active') {
    return renderRestrictedPressPassPage(userView || { name: 'Subscriber', status: 'paused', usedBytes: 0, limitBytes: 0 }, settings, assets);
  }
  const nodes = buildNodeDescriptors(userView, settings, requestHost);
  const namedLinks=buildSubscriptionLinks('https://'+requestHost,userView,settings);
  const namedSub=(format='b64')=>namedLinks[format]||namedLinks.b64;
  const baseSub = `https://${requestHost}/sub/${encodeURIComponent(userView.subToken)}`;
  const dohUrl = `https://${requestHost}/dns-query/${encodeURIComponent(userView.subToken)}`;
  const usedStr = formatBytes(userView.usedBytes);
  const limitStr = userView.limitBytes > 0 ? formatBytes(userView.limitBytes) : '∞';
  const rawUsed = Math.max(0, Number(userView.usedBytes) || 0);
  const pct =
    rawUsed <= 0
      ? 0
      : userView.limitBytes > 0
        ? Math.min(100, Math.max(1, Math.round((rawUsed / userView.limitBytes) * 100)))
        : Math.min(100, Math.max(1, Math.round((rawUsed / (50 * 1073741824)) * 100)));

  const statusIdMap = { active: 'Aktif · Jalur Terbuka', paused: 'Dijeda', expired: 'Kedaluwarsa', quota: 'Kuota Habis', revoked: 'Dicabut' };
  const statusEnMap = { active: 'ACTIVE · WIRE OPEN', paused: 'PAUSED', expired: 'EXPIRED', quota: 'QUOTA FULL', revoked: 'REVOKED' };

  const expId = userView.effectiveExpiresAt > 0
    ? `${userView.remainingDays} hari tersisa`
    : (userView.startOnFirstUse && userView.expiryDays > 0
        ? `${userView.expiryDays} hari (mulai saat koneksi pertama)`
        : 'Tanpa batas');
  const expEn = userView.effectiveExpiresAt > 0
    ? `${userView.remainingDays} days left`
    : (userView.startOnFirstUse && userView.expiryDays > 0
        ? `${userView.expiryDays}d (starts on first connect)`
        : 'No expiry');
  const passMeta = options?.pressPassMeta || null;
  const passNoticeHtml = passMeta
    ? `<div class="free-ribbon" style="margin-top:10px"><span class="fa"><b>PRESS PASS SEMENTARA (${passMeta.remainingUses <= 0 ? 'PEMAKAIAN TERAKHIR' : `SISA ${passMeta.remainingUses}x`})</b> · Berlaku sampai ${esc(new Date(passMeta.expiresAt).toISOString().replace('T', ' ').slice(0, 19))} UTC · Jangan bagikan atau bookmark tautan ini.</span><span class="en"><b>TEMPORARY PRESS PASS (${passMeta.remainingUses <= 0 ? 'FINAL USE CONSUMED' : `${passMeta.remainingUses} USES LEFT`})</b> · Expires ${esc(new Date(passMeta.expiresAt).toISOString().replace('T', ' ').slice(0, 19))} UTC · Do not bookmark or share.</span></div>`
    : '';

  const tgInfo =
    settings.enableTgProxy !== false && settings.tgProxySecret
      ? buildTgProxyLinks(requestHost, settings.tgProxySecret, settings.tgProxyDomain)
      : { tgUrl: '', tmeUrl: '' };

  const payload = JSON.stringify({
    baseSub,
    fragSub: `${baseSub}?format=xray`,
    sbSub: `${baseSub}?format=singbox`,
    clashSub: `${baseSub}?format=clash`,
    dohUrl,
    tgUrl: tgInfo.tgUrl,
    tmeUrl: tgInfo.tmeUrl,
    nodes: nodes.map((n) => ({ name: n.name, protocol: n.protocol.toUpperCase(), port: n.port, uri: n.uri })),
  }).replace(/</g, '\\u003c');

  const svgSend = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M22 2L11 13"/><path d="M22 2L15 22l-4-9-9-4 20-7z"/></svg>';
  const svgShield = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M9 12l2 2 4-4"/></svg>';
  const svgSun = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>';
  const svgMoon = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';

  const tgHtmlBlock = tgInfo.tgUrl
    ? `
      <p class="kicker" style="margin-top:20px"><span class="fa">Proksi Telegram Resmi (tanpa aplikasi tambahan)</span><span class="en">OFFICIAL TELEGRAM WEB PROXY</span></p>
      <div class="actions" style="margin-top:8px">
        <a class="btn primary sm-btn" href="${esc(tgInfo.tgUrl)}">${svgSend}<span class="fa">Sambungkan sekali klik di Telegram</span><span class="en">CONNECT IN TELEGRAM</span></a>
        <button class="btn ghost sm-btn cp" type="button" data-val="${esc(tgInfo.tmeUrl)}"><span class="fa">Salin tautan t.me Telegram</span><span class="en">COPY t.me LINK</span></button>
        <button class="btn ghost sm-btn qr-pick" type="button" data-q="${esc(tgInfo.tmeUrl)}" data-l="Telegram Web Proxy">Telegram QR</button>
      </div>`
    : '';

  return `<!doctype html>
<html lang="id" dir="ltr" data-lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${PANEL_BRAND} — Kartu Pelanggan · ${esc(userView.name)}</title>
<style>${assets.style || ''}</style>
</head>
<body>
<div class="grain" aria-hidden="true"></div>
<div class="modal-backdrop" id="sub-free-modal" hidden>
  <div class="modal-box" role="dialog" aria-modal="true">
    <p class="kicker">${svgShield} <span class="fa">Pemberitahuan Resmi &amp; Permanen</span><span class="en">OFFICIAL NON-COMMERCIAL NOTICE</span></p>
    <h3 class="card-h" style="margin-top:4px">
      <span class="fa">Layanan ini 100% gratis dan tidak untuk diperjualbelikan</span>
      <span class="en">100% Free &amp; Open-Source — Strictly Not For Sale</span>
    </h3>
    <p class="hint" style="margin-top:10px;font-size:13.5px;line-height:1.9">
      <span class="fa">Panel dan langganan <b>NIGHTLINES</b> adalah proyek bebas, gratis, dan sumber terbuka. Segala bentuk jual beli layanan ini dilarang; jika Anda membayar untuk akses ini, penjual telah menyalahgunakan perangkat lunak gratis.</span>
      <span class="en"><b>NIGHTLINES</b> is a completely free, open-source project. Selling subscriptions or access to this software is strictly prohibited.</span>
    </p>
    <div class="actions" style="margin-top:16px;justify-content:flex-end">
      <button class="btn primary" id="sub-free-ok" type="button"><span class="fa">Saya mengerti — Lihat langganan</span><span class="en">I UNDERSTAND — CONTINUE</span></button>
    </div>
  </div>
</div>
<div class="wrap">
  <header class="masthead">
    <div class="topline">
      <span class="tick mono">PRESS PASS · V${PANEL_VERSION}</span>
      <span class="bar"></span>
      <button class="sw" id="s-free-btn" type="button">${svgShield}<span class="fa">Gratis &amp; Tidak Dijual</span><span class="en">FREE · NOT FOR SALE</span></button>
      <button class="sw" id="s-lang" type="button">EN</button>
      <div class="theme-grp">
        <button class="sw st-pick" data-th="light" type="button" title="Terang">${svgSun}</button>
        <button class="sw st-pick" data-th="dark" type="button" title="Gelap">${svgMoon}</button>
      </div>
    </div>
    <h1 class="mast-title">${PANEL_BRAND}</h1>
    <div class="subline">
      <span class="fa">Kartu Akses Pelanggan: ${esc(userView.name)}</span>
      <span class="en">SUBSCRIBER DISPATCH PASS: ${esc(userView.name)}</span>
      <span class="mono sm">${esc(statusEnMap[userView.status] || 'ACTIVE')}</span>
    </div>
    <div class="doblerule"><i></i><i></i></div>
  </header>

  <div class="free-ribbon">
    ${svgShield}
    <span class="fa"><b>Layanan ini 100% gratis dan tidak untuk diperjualbelikan</b> — Proyek Sumber Terbuka NIGHTLINES</span>
    <span class="en"><b>100% FREE &amp; STRICTLY NOT FOR SALE</b> — Open-Source NIGHTLINES Project</span>
  </div>
  ${passNoticeHtml}

  <div class="cols">
    <section class="card">
      <p class="kicker"><span class="fa">Status Jalur Khusus</span><span class="en">ACCOUNT LEDGER</span></p>
      <div class="stat-strip">
        <span class="badge ${userView.status === 'active' ? 'ok' : 'bad'}">
          <span class="fa">${esc(statusIdMap[userView.status])}</span>
          <span class="en">${esc(statusEnMap[userView.status])}</span>
        </span>
        <span class="mono sm">CONNECTIONS: ${userView.connections || 0}</span>
      </div>

      <table class="specs" style="margin-top:12px">
        <tbody>
          <tr><th><span class="fa">Pelanggan</span><span class="en">HOLDER</span></th><td>${esc(userView.name)}</td></tr>
          <tr><th><span class="fa">Pemakaian Data</span><span class="en">TRAFFIC</span></th><td class="mono">${esc(usedStr)} / ${esc(limitStr)}</td></tr>
          <tr><th><span class="fa">Masa Berlaku</span><span class="en">VALIDITY</span></th><td><span class="fa">${esc(expId)}</span><span class="en">${esc(expEn)}</span></td></tr>
          <tr><th><span class="fa">Jumlah Node</span><span class="en">NODES</span></th><td class="mono">${nodes.length}</td></tr>
        </tbody>
      </table>
      <div class="meter" style="margin-top:12px"><i style="width:${pct}%"></i></div>

      <p class="kicker" style="margin-top:22px"><span class="fa">Tautan Langganan Pintar</span><span class="en">SUBSCRIPTION LINKS</span></p>
      <div class="sub-grid">
        <button class="btn primary sm-btn cp" data-val="${esc(namedSub())}"><span class="fa">Salin Langganan Umum (Base64)</span><span class="en">COPY NORMAL SUB</span></button>
        <button class="btn sm-btn cp" data-val="${esc(namedSub('xray'))}"><span class="fa">Salin Langganan Fragment (Anti-DPI)</span><span class="en">COPY XRAY FRAGMENT</span></button>
        <button class="btn sm-btn cp" data-val="${esc(namedSub('singbox'))}"><span class="fa">Salin Sing-box / Hiddify</span><span class="en">COPY SING-BOX</span></button>
        <button class="btn sm-btn cp" data-val="${esc(namedSub('clash'))}"><span class="fa">Salin Clash / Mihomo</span><span class="en">COPY CLASH YAML</span></button>
        <button class="btn ghost sm-btn cp" data-val="${esc(dohUrl)}"><span class="fa">Salin DoH Pribadi</span><span class="en">COPY PRIVATE DoH</span></button>
      </div>
      <p class="hint" style="margin-top:8px"><span class="fa">Catatan DoH: hanya untuk pemakaian pribadi terbatas pada klien/browser (bukan DNS seluruh rumah/router).</span><span class="en">DoH note: limited personal/client usage only (not for whole-home/router DNS).</span></p>
      ${tgHtmlBlock}

      <p class="kicker" style="margin-top:20px"><span class="fa">Impor Sekali Ketuk ke Aplikasi</span><span class="en">ONE-TAP CLIENT IMPORT</span></p>
      <div class="actions" style="margin-top:8px">
        <a class="btn ghost sm-btn" href="v2rayng://install-config?url=${encodeURIComponent(namedSub())}">v2rayNG</a>
        <a class="btn ghost sm-btn" href="v2rayng://install-config?url=${encodeURIComponent(namedSub('xray'))}">v2rayNG (Frag)</a>
        <a class="btn ghost sm-btn" href="hiddify://import/${encodeURIComponent(namedSub('singbox'))}#NIGHTLINES">Hiddify</a>
        <a class="btn ghost sm-btn" href="sing-box://import-remote-profile?url=${encodeURIComponent(namedSub('singbox'))}#NIGHTLINES">Sing-box</a>
        <a class="btn ghost sm-btn" href="streisand://import/${encodeURIComponent(namedSub())}">Streisand</a>
        <a class="btn ghost sm-btn" href="clash://install-config?url=${encodeURIComponent(namedSub('clash'))}&name=NIGHTLINES">Clash</a>
      </div>
    </section>

    <section class="card">
      <p class="kicker"><span class="fa">Kode QR</span><span class="en">DISPATCH QR</span></p>
      <div class="qr-center">
        <div class="qrbox"><div class="qr" id="s-qr"></div></div>
        <p class="mono sm" id="s-qr-label" style="margin:10px 0 0;word-break:break-all">SUBSCRIPTION URL</p>
      </div>
      <div class="actions" style="justify-content:center;margin-top:12px">
        <button class="btn ghost sm-btn qr-pick" data-q="${esc(namedSub())}" data-l="Normal Sub">Normal QR</button>
        <button class="btn ghost sm-btn qr-pick" data-q="${esc(namedSub('xray'))}" data-l="Fragment Sub">Fragment QR</button>
      </div>
    </section>
  </div>

  <section class="card" style="margin-top:24px">
    <p class="kicker"><span class="fa">Daftar Node Individual (${nodes.length})</span><span class="en">INDIVIDUAL WIRE NODES (${nodes.length})</span></p>
    <div class="node-list" id="s-nodes"></div>
  </section>

  <footer>
    <div class="doblerule"><i></i><i></i></div>
    <p class="colophon mono sm">NIGHTLINES V${PANEL_VERSION} · FREE &amp; OPEN-SOURCE · NOT FOR SALE</p>
  </footer>
</div>
<script>window.SUB_DATA=${payload};</script>
<script>${assets.qr || ''}</script>
<script>
(function(){
  window.addEventListener('unhandledrejection', function(ev){ ev.preventDefault(); });
  var html=document.documentElement, D=window.SUB_DATA||{};
  function lsGet(k,fb){ try{ return localStorage.getItem(k)||fb; }catch(e){ return fb; } }
  function lsSet(k,v){ try{ localStorage.setItem(k,v); }catch(e){} }
  function safeCopy(txt){
    var str=String(txt||'');
    try{
      if(navigator.clipboard&&navigator.clipboard.writeText){
        return navigator.clipboard.writeText(str).catch(function(){ fallbackCopy(str); });
      }
    }catch(e){}
    fallbackCopy(str);
    return Promise.resolve();
  }
  function fallbackCopy(str){
    try{
      var ta=document.createElement('textarea');
      ta.value=str; ta.style.position='fixed'; ta.style.opacity='0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy');
      document.body.removeChild(ta);
    }catch(e){}
  }
  var lang=lsGet('nl.lang','id')==='en'?'en':'id', theme=lsGet('nl.theme','light')==='dark'?'dark':'light';
  var curQr=D.baseSub||location.href;
  function draw(){
    try{
      var box=document.getElementById('s-qr');
      if(!box||typeof qrcode!=='function')return;
      var th=html.getAttribute('data-theme');
      var bg=th==='dark'?'#efeadd':'#ffffff';
      var fg='#15130f';
      var q=qrcode(0,'M'); q.addData(String(curQr||'')); q.make();
      box.innerHTML=q.createSvgTag({cellSize:2,margin:4,scalable:true});
      var svg=box.querySelector('svg');
      if(svg){svg.setAttribute('width','156');svg.setAttribute('height','156');
        svg.querySelectorAll('rect').forEach(function(r){r.setAttribute('fill',bg);});
        svg.querySelectorAll('path').forEach(function(p){p.setAttribute('fill',fg);});
      }
    }catch(e){}
  }
  function sync(){
    html.setAttribute('data-lang',lang); html.setAttribute('lang',lang); html.setAttribute('dir','ltr');
    html.setAttribute('data-theme',theme);
    var lb=document.getElementById('s-lang');
    if(lb) lb.textContent=lang==='id'?'EN':'ID';
    document.querySelectorAll('.st-pick').forEach(function(b){b.classList.toggle('on',b.getAttribute('data-th')===theme);});
    draw();
  }
  var langBtn=document.getElementById('s-lang');
  if(langBtn) langBtn.onclick=function(){lang=lang==='id'?'en':'id';lsSet('nl.lang',lang);sync();};
  document.querySelectorAll('.st-pick').forEach(function(b){b.onclick=function(){theme=b.getAttribute('data-th');lsSet('nl.theme',theme);sync();};});
  document.querySelectorAll('.cp').forEach(function(b){
    b.onclick=function(){
      safeCopy(b.getAttribute('data-val'));
      var old=b.innerHTML; b.textContent=lang==='id'?'Tersalin':'COPIED';
      setTimeout(function(){b.innerHTML=old;},1400);
    };
  });
  document.querySelectorAll('.qr-pick').forEach(function(b){
    b.onclick=function(){curQr=b.getAttribute('data-q');var lbl=document.getElementById('s-qr-label');if(lbl)lbl.textContent=b.getAttribute('data-l');draw();};
  });
  var list=document.getElementById('s-nodes');
  if(list){
    (D.nodes||[]).forEach(function(n){
      var row=document.createElement('div'); row.className='node-row';
      var titleDiv=document.createElement('div'); titleDiv.className='node-title';
      var bdg=document.createElement('span'); bdg.className='badge'; bdg.textContent=String(n.protocol||'');
      var st=document.createElement('strong'); st.textContent=String(n.name||'');
      titleDiv.appendChild(bdg); titleDiv.appendChild(document.createTextNode(' ')); titleDiv.appendChild(st);
      var actsDiv=document.createElement('div'); actsDiv.className='node-acts';
      var btnQr=document.createElement('button'); btnQr.className='btn ghost sm-btn'; btnQr.textContent='QR';
      var btnCp=document.createElement('button'); btnCp.className='btn primary sm-btn'; btnCp.textContent='COPY';
      btnQr.onclick=function(){
        curQr=n.uri;
        var lbl=document.getElementById('s-qr-label'); if(lbl) lbl.textContent=n.name;
        draw();
        var qEl=document.getElementById('s-qr');
        if(qEl&&qEl.scrollIntoView){ try{ qEl.scrollIntoView({behavior:'smooth',block:'center'}); }catch(e){} }
      };
      btnCp.onclick=function(){safeCopy(n.uri);btnCp.textContent='OK';setTimeout(function(){btnCp.textContent='COPY';},1200);};
      actsDiv.appendChild(btnQr); actsDiv.appendChild(btnCp);
      row.appendChild(titleDiv); row.appendChild(actsDiv);
      list.appendChild(row);
    });
  }
  var subModal=document.getElementById('sub-free-modal');
  var subFreeBtn=document.getElementById('s-free-btn');
  var subFreeOk=document.getElementById('sub-free-ok');
  function closeSubModal(){
    if(subModal) subModal.hidden=true;
    try{ sessionStorage.setItem('nl.free.seen','1'); }catch(e){}
  }
  if(subFreeBtn&&subModal) subFreeBtn.onclick=function(){ subModal.hidden=false; };
  if(subFreeOk) subFreeOk.onclick=closeSubModal;
  try{
    if(subModal && !sessionStorage.getItem('nl.free.seen')) subModal.hidden=false;
  }catch(e){}
  sync();
})();
</script>
</body>
</html>`;
}

export function renderDecoyGazette(assets = {}) {
  return `<!doctype html>
<html lang="en" dir="ltr" data-lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>THE MIDNIGHT CHRONICLE — Late City Edition (New York, 1950)</title>
<style>${assets.style || ''}</style>
</head>
<body>
<div class="grain" aria-hidden="true"></div>
<div class="wrap">
  <header class="masthead">
    <div class="topline">
      <span class="tick">VOL. CXII — NO. 38,412</span>
      <span class="bar"></span>
      <span class="tick">NEW YORK, FRIDAY, NOVEMBER 3, 1950</span>
      <span class="bar"></span>
      <span class="tick">FIVE CENTS</span>
    </div>
    <h1 class="mast-title">CHRONICLE</h1>
    <div class="subline">
      <span>LATE CITY EDITION</span>
      <span>WEATHER: CLEAR &amp; BRISK, HARBOR FOG AT DAWN</span>
    </div>
    <div class="doblerule"><i></i><i></i></div>
  </header>
  <section class="lead">
    <p class="kicker">METROPOLITAN DESK</p>
    <h2 class="head">Harbor Tugs Hold Schedule Despite Dense Hudson Fog</h2>
    <p class="dek">Commuter ferries between Hoboken and Barclay Street sounded bells through the midnight watch while linotype rooms along Park Row closed the early morning forms on time.</p>
    <p class="byline">BY THE HARBOR CORRESPONDENT</p>
  </section>
  <figure class="figure">${assets.skyline || ''}<figcaption>Forty-Second Street looking west after the theatre hour — archive plate.</figcaption></figure>
  <div class="cols" style="margin-top:26px">
    <article class="card">
      <p class="kicker">TRANSIT NOTES</p>
      <p style="margin:0;font-size:13.5px;line-height:1.8">Express service on the Eighth Avenue line resumed normal intervals at 1:15 a.m. following signal maintenance north of Columbus Circle. Stationmasters reported light late-evening traffic.</p>
    </article>
    <article class="card">
      <p class="kicker">ALMANAC</p>
      <table class="specs"><tbody>
        <tr><th>HIGH TIDE</th><td>4:18 A.M. (SANDY HOOK)</td></tr>
        <tr><th>SUNRISE</th><td>6:29 A.M.</td></tr>
        <tr><th>BAROMETER</th><td>30.18 IN · STEADY</td></tr>
      </tbody></table>
    </article>
  </div>
  <footer><div class="doblerule"><i></i><i></i></div><p class="colophon mono sm">THE MIDNIGHT CHRONICLE ARCHIVE · MICROFILM SERIES IV</p></footer>
</div>
</body>
</html>`;
}
