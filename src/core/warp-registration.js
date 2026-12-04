/**
 * Public-key-only Cloudflare WARP registration adapter (WireGuard & MASQUE).
 * Talks only to official Cloudflare registration endpoints; never accepts private keys or CF API tokens.
 */

const ALLOWED_FIELDS = new Set([
  'kind',
  'consent',
  'wireguardPublicKey',
  'masquePublicKey',
  'apiHost',
  'apiVersion',
  'deviceType',
  'locale',
]);

const DEVICE_TYPE_MAP = {
  linux: 'Linux',
  windows: 'Windows',
  mac: 'Mac',
  ios: 'iOS',
  android: 'Android',
};

const PRECONNECT_ERROR_CODES = new Set([
  'ENOTFOUND',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

async function upstreamOnce(url, method, payload, token, fetcher) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);

  try {
    const response = await fetcher(url, {
      method,
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        'user-agent': 'WARP for Android',
        'CF-Client-Version': 'a-6.35-4471',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });

    if (!response.ok) {
      const rateLimited = response.status === 429;
      const err = Error(
        `Cloudflare HTTP ${response.status}` +
          (rateLimited
            ? '; batas laju pendaftaran tercapai; tunggu beberapa menit. / Registration rate limit.'
            : '')
      );
      err.upstreamStatus = response.status;
      err.retryAfter = Math.max(60, Math.min(1800, Number(response.headers.get('retry-after')) || 300));
      err.status = rateLimited ? 429 : 502;
      throw err;
    }

    if (method === 'DELETE') return {};

    const reader = response.body.getReader();
    let totalBytes = 0;
    const chunks = [];
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        totalBytes += next.value.length;
        if (totalBytes > 65536) {
          await reader.cancel();
          throw Error('Respons layanan terlalu besar');
        }
        chunks.push(next.value);
      }
    } finally {
      reader.releaseLock();
    }

    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return JSON.parse(new TextDecoder().decode(merged));
  } finally {
    clearTimeout(timer);
  }
}

async function upstream(url, method, payload, token, fetcher) {
  try {
    return await upstreamOnce(url, method, payload, token, fetcher);
  } catch (err) {
    const status = err.upstreamStatus;
    const isPreconnectError = PRECONNECT_ERROR_CODES.has(err.cause?.code);
    if ((status >= 500 && method !== 'POST') || isPreconnectError) {
      try {
        const fallbackUrl = url.replace('api.cloudflareclient.com', 'api.devices.cloudflare.com');
        return await upstreamOnce(fallbackUrl, method, payload, token, fetcher);
      } catch (other) {
        if (other.status === 429) {
          other.retryAfter = Math.max(err.retryAfter || 0, other.retryAfter || 0);
        }
        throw other;
      }
    }
    throw err;
  }
}

function decodePublicKey(encoded, expectedLength) {
  if (typeof encoded !== 'string' || encoded.length > 256 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw Error('Kunci publik tidak valid / Invalid public key');
  }
  const bytes = Uint8Array.from(atob(encoded), (ch) => ch.charCodeAt(0));
  if ((expectedLength && bytes.length !== expectedLength) || bytes.every((b) => b === 0)) {
    throw Error('Kunci publik tidak valid / Invalid public key');
  }
  return bytes;
}

function stripPemHeaders(pem) {
  return String(pem || '').replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s/g, '');
}

export async function registerWarp(body, fetcher = fetch) {
  if (body?.consent !== true || !['wireguard', 'masque'].includes(body.kind)) {
    throw Error('Persetujuan ketentuan Cloudflare dan pilihan jenis akun diperlukan / Consent required');
  }
  if (Object.keys(body).some((field) => !ALLOWED_FIELDS.has(field))) {
    throw Error('Hanya kunci publik yang diterima / Public keys only');
  }
  if (body.apiHost && !['primary', 'devices'].includes(body.apiHost)) {
    throw Error('Invalid API host');
  }
  if (body.deviceType && !Object.prototype.hasOwnProperty.call(DEVICE_TYPE_MAP, body.deviceType)) {
    throw Error('Invalid device type');
  }
  if (body.locale && !/^[a-z]{2}_[A-Z]{2}$/.test(body.locale)) {
    throw Error('Invalid locale');
  }
  if (body.apiVersion && !['v0a737', 'v0a4471'].includes(body.apiVersion)) {
    throw Error('Invalid API version');
  }

  decodePublicKey(body.wireguardPublicKey, 32);
  if (body.kind === 'masque') {
    await crypto.subtle.importKey(
      'spki',
      decodePublicKey(body.masquePublicKey),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
  }

  const host = body.apiHost === 'devices' ? 'api.devices.cloudflare.com' : 'api.cloudflareclient.com';
  const apiBase = `https://${host}/${body.apiVersion || 'v0a4471'}/reg`;
  let first;

  try {
    first = await upstream(
      apiBase,
      'POST',
      {
        key: body.wireguardPublicKey,
        install_id: '',
        fcm_token: '',
        tos: new Date().toISOString(),
        type: DEVICE_TYPE_MAP[body.deviceType] || 'Android',
        model: 'PC',
        serial_number: crypto.randomUUID().replace(/-/g, '').slice(0, 16),
        os_version: '',
        locale: body.locale || 'en_US',
        key_type: 'curve25519',
        tunnel_type: 'wireguard',
        warp_enabled: true,
      },
      null,
      fetcher
    );

    if (
      !/^[a-zA-Z0-9-]{1,128}$/.test(first?.id || '') ||
      typeof first.token !== 'string' ||
      !first.token ||
      first.token.length > 2048
    ) {
      throw Error('Pendaftaran belum selesai; ID atau token valid tidak diterima / Incomplete registration');
    }

    const updatePayload =
      body.kind === 'masque'
        ? {
            key: body.masquePublicKey,
            key_type: 'secp256r1',
            tunnel_type: 'masque',
            warp_enabled: true,
            name: 'Nightlines Free',
          }
        : { warp_enabled: true };

    const enrolled = await upstream(
      `${apiBase}/${encodeURIComponent(first.id)}`,
      'PATCH',
      updatePayload,
      first.token,
      fetcher
    );

    const expectedKey = body.kind === 'masque' ? body.masquePublicKey : body.wireguardPublicKey;
    if (enrolled.key !== expectedKey) {
      throw Error('Kunci terdaftar tidak cocok dengan kunci browser / Registered public key mismatch');
    }
    if (enrolled.warp_enabled !== true) {
      throw Error('Aktivasi WARP tidak terkonfirmasi / WARP was not activated');
    }

    const peer = enrolled.config?.peers?.[0];
    const addresses = enrolled.config?.interface?.addresses;
    if (!peer?.public_key || (!addresses?.v4 && !addresses?.v6)) {
      throw Error(
        'Akun tidak lengkap; kunci endpoint atau alamat tunnel tidak tersedia / Incomplete device configuration'
      );
    }

    if (body.kind === 'wireguard') {
      decodePublicKey(peer.public_key, 32);
    } else {
      await crypto.subtle.importKey(
        'spki',
        decodePublicKey(stripPemHeaders(peer.public_key)),
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify']
      );
    }

    let reserved;
    const clientId = enrolled.config?.client_id || first.config?.client_id;
    if (clientId) {
      try {
        reserved = [...decodePublicKey(clientId, 3)];
      } catch {
        throw Error('Invalid registration client_id');
      }
    }

    return {
      ok: true,
      kind: body.kind,
      ...(reserved ? { reserved } : {}),
      peer_public_key: body.kind === 'masque' ? stripPemHeaders(peer.public_key) : peer.public_key,
      addresses: [addresses.v4, addresses.v6].filter(Boolean),
      endpoint:
        body.kind === 'wireguard'
          ? peer.endpoint?.host || peer.endpoint?.v4 || ''
          : '162.159.198.2:443',
      id: first.id,
      account: {
        id: String(enrolled.account?.id || first.account?.id || ''),
        type: String(enrolled.account?.account_type || first.account?.account_type || ''),
        license: String(enrolled.account?.license || first.account?.license || ''),
        created: String(
          enrolled.account?.created ||
            first.account?.created ||
            enrolled.created ||
            first.created ||
            ''
        ),
        ttl: enrolled.ttl ?? first.ttl ?? null,
      },
      access_token: first.token,
      registrationVerified: true,
      connectionVerified: false,
    };
  } catch (err) {
    if (first?.id && first?.token && /^[a-zA-Z0-9-]{1,128}$/.test(first.id)) {
      try {
        await upstream(`${apiBase}/${encodeURIComponent(first.id)}`, 'DELETE', null, first.token, fetcher);
      } catch {
        err.message += '; pembersihan perangkat gagal tidak terkonfirmasi / Incomplete device cleanup not confirmed';
      }
    }
    throw err;
  }
}
