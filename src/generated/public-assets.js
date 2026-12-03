// Generated immutable, content-addressed public assets (single-pass XOR-encoded gzip pack).
import { Buffer } from "node:buffer";
import { gunzipSync } from "node:zlib";
const PUB_K = [65,218,165,60,116,75,131,143,143,246,142,3,77,242,47,120];
const PUB_RAW = "__NL_PUB_PLACEHOLDER__";
const PUB_META = {"/assets/JetBrainsMono-Regular.woff2.3497c8411bc0e6d6":{"t":"font/woff2","e":"\"3497c8411bc0e6d60bc6b0c42fab1be85ad11ac39e1fbe155fc82eada994e840\"","o":0,"l":19364},"/assets/JetBrainsMono-Bold.woff2.29d4843c2cf40a71":{"t":"font/woff2","e":"\"29d4843c2cf40a71824f8462ac80cdf8e0ac3b30850e85fed1d7e41810a40fd4\"","o":19364,"l":20052},"/assets/Vazirmatn-Regular.woff2.e6b83f3337e4f898":{"t":"font/woff2","e":"\"e6b83f3337e4f898df78f232e424ae98409412241fd834ff671608a5e8002ffa\"","o":39416,"l":12431},"/assets/Vazirmatn-Bold.woff2.e0fdbfc15299a220":{"t":"font/woff2","e":"\"e0fdbfc15299a2204a92fac1a63bd56c58a602c00c2541c3056a50c756707ac7\"","o":51847,"l":12415},"/assets/panel.css.76e80cd7c75e59bc":{"t":"text/css; charset=utf-8","e":"\"76e80cd7c75e59bca2f6791e6e49b896720a7afe403fc5106bf2bc6dd185fe99\"","o":64262,"l":9327},"/assets/panel.js.b2dec20f4d249f8a":{"t":"text/javascript; charset=utf-8","e":"\"b2dec20f4d249f8ab33a9367f62e440660b284786d5ea083056cf09cb5ffab61\"","o":73589,"l":66806}};
const CSS_URL = "/assets/panel.css.76e80cd7c75e59bc";
const JS_URL = "/assets/panel.js.b2dec20f4d249f8a";
const QR_LEN = 21335;
let pubBuf = null;
let _inlinePub = null;
function getPubBuf() {
  if (pubBuf) return pubBuf;
  const out = Buffer.from(PUB_RAW.join(""), "base64");
  for (let i = 0; i < out.length; i++) out[i] ^= PUB_K[i & 15];
  pubBuf = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  return pubBuf;
}
export function getInlinePublicAssets() {
  if (_inlinePub) return _inlinePub;
  const buf = getPubBuf();
  const cm = PUB_META[CSS_URL];
  const jm = PUB_META[JS_URL];
  const style = cm ? gunzipSync(buf.subarray(cm.o, cm.o + cm.l)).toString("utf8") : "";
  const js = jm ? gunzipSync(buf.subarray(jm.o, jm.o + jm.l)).toString("utf8") : "";
  _inlinePub = { style, qr: js.slice(0, QR_LEN) };
  return _inlinePub;
}
export const PANEL_ETAG = "\"6b19ba023ee5bdb3a52ed3151517dc5adac0bd2ada1b657e1afe6287fc52dad4\"";
export function servePublicAsset(request, url) {
  const m = PUB_META[url.pathname];
  if (!m) return new Response("Not found", { status: 404 });
  const headers = {
    "content-type": m.t,
    "cache-control": "public, max-age=31536000, immutable",
    etag: m.e,
    "x-content-type-options": "nosniff",
    "content-encoding": "gzip",
  };
  if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
  if (request.headers.get("if-none-match") === m.e) return new Response(null, { status: 304, headers });
  const slice = getPubBuf().subarray(m.o, m.o + m.l);
  return new Response(request.method === "HEAD" ? null : slice, { encodeBody: "manual", headers });
}
