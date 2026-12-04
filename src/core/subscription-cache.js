import { sha256 } from './releases.js';

/**
 * Adds a private weak ETag (`304 Not Modified`) to active subscription responses.
 * Call only after resolving the token and verifying active status; never cache invalid or expired subscriptions.
 */
export async function privateSubscriptionResponse(request, response, active, authVersion) {
  if (!active || response.status !== 200) return response;

  const bytes = new Uint8Array(await response.arrayBuffer());
  const suffix = new TextEncoder().encode(String(authVersion));
  const input = new Uint8Array(bytes.length + suffix.length);
  input.set(bytes);
  input.set(suffix, bytes.length);

  const tag = `W/"${await sha256(input)}"`;
  const headers = new Headers(response.headers);
  headers.set('etag', tag);
  headers.set('cache-control', 'private, no-cache');
  headers.set('vary', 'User-Agent, Accept');

  const ifNoneMatch = request.headers.get('if-none-match') || '';
  const matches = ifNoneMatch
    .split(',')
    .some((token) => token.trim() === tag || token.trim() === '*');

  return new Response(matches ? null : bytes, {
    status: matches ? 304 : 200,
    headers,
  });
}
