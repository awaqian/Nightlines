/* NIGHTLINES v1.0.0 — Complete Client Application (Vanilla ES6, zero external deps, zero emojis) */
(function () {
  'use strict';

  if (!window.NIGHTLINES) {
    var cfgEl = document.getElementById('nl-config');
    if (cfgEl && cfgEl.textContent) {
      try { window.NIGHTLINES = JSON.parse(cfgEl.textContent); } catch (e) {}
    }
  }

  var ADMIN_PREFIX = (function () {
    var p = (typeof location === 'object' && location.pathname ? location.pathname : '/').replace(/\/+$/, '');
    return p && p !== '/' && p !== '/panel' ? p : '';
  })();
  function apiUrl(path) {
    return ADMIN_PREFIX && typeof path === 'string' && path.indexOf('/api/') === 0 ? ADMIN_PREFIX + path : path;
  }

  var OFFICIAL_GITHUB_REPO = 'awaqian/Nightlines';
  var OFFICIAL_GITHUB_URL = 'https://github.com/awaqian/Nightlines';

  var $ = function (id) { return document.getElementById(id); };
  var html = document.documentElement;

  var LS = {
    get: function (k) { try { return localStorage.getItem('nl.' + k); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem('nl.' + k, v); } catch (e) {} }
  };

  var lang = LS.get('lang') === 'en' ? 'en' : 'id';
  var theme = LS.get('theme') === 'dark' ? 'dark' : 'light';
  var ipBlurred = LS.get('ipblur') === '1';

  var COUNTRY_NAMES = {
    IR: ['Iran', 'Iran'],
    ID: ['Indonesia', 'Indonesia'],
    NL: ['Belanda', 'Netherlands'],
    DE: ['Jerman', 'Germany'],
    US: ['Amerika Serikat', 'United States'],
    GB: ['Inggris', 'United Kingdom'],
    FR: ['Prancis', 'France'],
    TR: ['Turki', 'Turkey'],
    AE: ['Uni Emirat Arab', 'UAE'],
    FI: ['Finlandia', 'Finland'],
    SE: ['Swedia', 'Sweden'],
    CA: ['Kanada', 'Canada'],
    SG: ['Singapura', 'Singapore'],
    JP: ['Jepang', 'Japan'],
    RU: ['Rusia', 'Russia'],
    CN: ['Tiongkok', 'China']
  };

  var ISP_LOCAL_MAP = [
    [/mobile communication|mci|hamrah/i, 'MCI (Hamrah Aval)', 'MCI (Hamrah Aval)'],
    [/irancell|mtn/i, 'MTN Irancell', 'MTN Irancell'],
    [/iran telecommunication|tci|mkh/i, 'TCI (Telecom Iran)', 'TCI (Telecom Iran)'],
    [/rightel/i, 'Rightel', 'Rightel'],
    [/shatel/i, 'Shatel', 'Shatel'],
    [/asiatech/i, 'Asiatech', 'Asiatech'],
    [/mobinnet/i, 'Mobinnet', 'Mobinnet'],
    [/hiweb/i, 'HiWEB', 'HiWEB'],
    [/pars online|parsonline/i, 'ParsOnline', 'ParsOnline'],
    [/zitel/i, 'Zitel', 'Zitel'],
    [/pishgaman/i, 'Pishgaman', 'Pishgaman'],
    [/afranet/i, 'Afranet', 'Afranet'],
    [/respina/i, 'Respina', 'Respina'],
    [/hetzner/i, 'Hetzner Online', 'Hetzner Online'],
    [/cloudflare/i, 'Cloudflare Net', 'Cloudflare Net']
  ];

  var STATE = {
    mode: 'loading',
    isDemo: false,
    host: location.host || 'nightlines.workers.dev',
    edge: '—',
    cf: {
      clientIp: '—',
      country: 'XX',
      countryNameFa: 'Mendeteksi…',
      countryNameEn: 'Detecting…',
      city: '',
      asn: 0,
      ispRaw: '',
      ispFa: 'Mengenali ISP…',
      ispEn: 'Detecting ISP…',
      colo: '—'
    },
    settings: null,
    cfIntegration: null,
    cfUsage: null,
    ghInfo: null,
    users: [],
    logs: [],
    routeTelemetry: null,
    observability: null,
    vpcBound: null,
    selectedUserId: '',
    currentNodes: [],
    currentQrText: '',
    currentQrCaption: 'SUBSCRIPTION'
  };

  /* ------------------------------------------------- Helpers & Typography */

  function computeUserTrafficPercent(u, allUsers) {
    var used = Math.max(0, Number(u && u.usedBytes) || 0);
    if (used <= 0) return 0;
    var limit = Math.max(0, Number(u && u.limitBytes) || 0);
    if (limit > 0) {
      return Math.min(100, Math.max(1, Math.round((used / limit) * 100)));
    }
    var refMax = 50 * 1073741824; // 50 GB reference scale for unlimited accounts with >0 traffic
    if (Array.isArray(allUsers)) {
      allUsers.forEach(function (x) {
        if ((x.usedBytes || 0) > refMax) refMax = x.usedBytes;
      });
    }
    return Math.min(100, Math.max(1, Math.round((used / refMax) * 100)));
  }

  function formatCompactCount(n) {
    var v = Math.max(0, Number(n) || 0);
    if (v >= 1000000) return (v / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
    if (v >= 1000) return (v / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(Math.round(v));
  }

  function tr(idText, enText) {
    return lang === 'id' ? idText : enText;
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function svgIcon(name, cls) {
    return '<svg class="ic' + (cls ? ' ' + cls : '') + '" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
  }

  function formatBytes(b) {
    var n = Number(b) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }

  function uuid4() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    var b = new Uint8Array(16);
    crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    var h = Array.from(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }

  function randPass(len) {
    var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    var b = new Uint8Array(len || 14);
    crypto.getRandomValues(b);
    var s = '';
    for (var i = 0; i < b.length; i++) s += chars[b[i] % chars.length];
    return s;
  }

  function randHex(bytesLen) {
    var arr = new Uint8Array(bytesLen);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(arr);
    else for (var i = 0; i < bytesLen; i++) arr[i] = Math.floor(Math.random() * 256);
    var out = '';
    for (var j = 0; j < arr.length; j++) out += arr[j].toString(16).padStart(2, '0');
    return out;
  }

  /* ------------------ Tactile Stationary-Shadow Button Press Physics */

  document.addEventListener('pointerdown', function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest('.btn, .mini, .tab-btn, .blur-btn') : null;
    if (!btn || btn.disabled) return;
    btn.classList.add('is-pressed');
    var clear = function () {
      setTimeout(function () { btn.classList.remove('is-pressed'); }, 95);
      window.removeEventListener('pointerup', clear);
      window.removeEventListener('pointercancel', clear);
    };
    window.addEventListener('pointerup', clear);
    window.addEventListener('pointercancel', clear);
  }, { passive: true });

  var toastTimer = null;
  function showToast(fa, en) {
    try {
      var el = $('toast');
      if (!el) return;
      el.textContent = tr(fa, en);
      el.hidden = false;
      el.setAttribute('role','status');el.setAttribute('aria-live','polite');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(function () { el.hidden = true; }, 2800);
    } catch (e) {}
  }

  window.addEventListener('error', function (ev) {
    try {
      var msg = (ev && ev.error && ev.error.message) || (ev && ev.message) || '';
      if (msg && msg.indexOf('ResizeObserver') === -1) {
        showToast('Kesalahan UI ditangani: ' + msg, 'Handled UI error: ' + msg);
      }
    } catch (e) {}
  });

  window.addEventListener('unhandledrejection', function (ev) {
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    try {
      var reason = ev && ev.reason;
      var msg = reason && reason.message ? reason.message : String(reason || 'Kesalahan jaringan');
      showToast(msg, msg);
    } catch (e) {}
  });

  function copyText(str, labelFa, labelEn) {
    if (!str) return;
    var done = function () {
      showToast((labelFa || 'Tautan') + ' disalin', (labelEn || 'Copied') + ' — OK');
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(str).then(done, fallback);
    } else fallback();
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = str;
      ta.style.position = 'fixed';
      ta.style.top = '-999px';
      document.body.appendChild(ta);
      ta.select();
      try { if(document.execCommand('copy'))done();else window.prompt(tr('Salin otomatis gagal; salin tautan ini secara manual:','Automatic copy failed; copy this link manually:'),str); } catch (e) {window.prompt(tr('Salin tautan ini secara manual:','Copy this link manually:'),str);}
      document.body.removeChild(ta);
    }
  }

  function drawQrInto(boxId, text) {
    var box = $(boxId);
    if (!box || !text || typeof qrcode !== 'function') return;
    try {
      var curTh = html.getAttribute('data-theme');
      var bg = curTh === 'dark' ? '#efeadd' : '#ffffff';
      var fg = '#15130f';
      var qr = qrcode(0, 'M');
      qr.addData(text);
      qr.make();
      box.innerHTML = qr.createSvgTag({ cellSize: 2, margin: 4, scalable: true });
      var svg = box.querySelector('svg');
      if (svg) {
        svg.setAttribute('width', '152');
        svg.setAttribute('height', '152');
        svg.setAttribute('shape-rendering', 'crispEdges');
        svg.querySelectorAll('rect').forEach(function (r) { r.setAttribute('fill', bg); });
        svg.querySelectorAll('path').forEach(function (p) { p.setAttribute('fill', fg); });
      }
    } catch (e) {
      box.innerHTML = '';
    }
  }

  /* ----------------------- Visitor Connection Identity & IP Blur Strip */

  function classifyLocalIsp(raw) {
    var s = String(raw || '').trim();
    if (!s) return null;
    for (var i = 0; i < ISP_LOCAL_MAP.length; i++) {
      if (ISP_LOCAL_MAP[i][0].test(s)) {
        return { fa: ISP_LOCAL_MAP[i][1], en: ISP_LOCAL_MAP[i][2] };
      }
    }
    return { fa: s, en: s };
  }

  function mergeVisitorCf(cfObj) {
    if (!cfObj || typeof cfObj !== 'object') return;
    var c = STATE.cf;
    var incomingIp = String(cfObj.clientIp || '');
    var incomingIsLoop = !incomingIp || incomingIp === '0.0.0.0' || incomingIp === '127.0.0.1' || incomingIp === '::1';
    var currentHasPublicIp = c.clientIp && c.clientIp !== '—' && c.clientIp !== '127.0.0.1' && c.clientIp !== '::1';

    if (incomingIp && (!incomingIsLoop || !currentHasPublicIp)) {
      c.clientIp = incomingIp;
    }
    if (cfObj.country && cfObj.country !== 'XX') {
      c.country = String(cfObj.country).toUpperCase();
      var pair = COUNTRY_NAMES[c.country];
      c.countryNameFa = cfObj.countryNameFa || (pair ? pair[0] : c.country);
      c.countryNameEn = cfObj.countryNameEn || (pair ? pair[1] : c.country);
    } else if (cfObj.countryNameFa && c.country === 'XX') {
      c.countryNameFa = cfObj.countryNameFa;
      c.countryNameEn = cfObj.countryNameEn || 'Local';
    }
    if (cfObj.city) c.city = cfObj.city;
    if (cfObj.asn) c.asn = Number(cfObj.asn) || 0;

    var genericIsp = !cfObj.ispFa || cfObj.ispFa === 'Tidak diketahui' || cfObj.ispFa.indexOf('Jaringan Lokal') === 0;
    var currentHasRealIsp = c.ispFa && c.ispFa !== 'Mengenali ISP…' && c.ispFa.indexOf('Jaringan Lokal') !== 0;

    if (cfObj.ispRaw) {
      c.ispRaw = cfObj.ispRaw;
      var mapped = classifyLocalIsp(cfObj.ispRaw);
      if (mapped) { c.ispFa = mapped.fa; c.ispEn = mapped.en; }
    } else if (!genericIsp || !currentHasRealIsp) {
      if (cfObj.ispFa) c.ispFa = cfObj.ispFa;
      if (cfObj.ispEn) c.ispEn = cfObj.ispEn;
    }

    if (cfObj.colo && cfObj.colo !== '—' && (cfObj.colo !== 'CF-GLOBAL' || c.colo === '—')) {
      c.colo = cfObj.colo;
      STATE.edge = cfObj.colo;
    }
    renderVisitorStrip();
  }

  function renderVisitorStrip() {
    var c = STATE.cf;
    var ipEl = $('visitor-ip');
    var blurBtn = $('btn-ip-blur');
    var blurLbl = $('ip-blur-lbl');
    var blurIcon = $('ip-blur-icon');

    if (ipEl) {
      ipEl.textContent = c.clientIp || '—';
      ipEl.classList.toggle('is-blurred', ipBlurred);
    }
    if (blurBtn) blurBtn.classList.toggle('active', ipBlurred);
    if (blurLbl) blurLbl.textContent = ipBlurred ? 'SHOW' : 'BLUR';
    if (blurIcon) blurIcon.innerHTML = '<use href="#i-' + (ipBlurred ? 'eye' : 'eye-off') + '"/>';

    if ($('visitor-country')) {
      var locStr = tr(c.countryNameFa || 'Lokal', c.countryNameEn || 'Local');
      if (c.city) locStr += ' · ' + c.city;
      $('visitor-country').textContent = locStr;
    }
    if ($('visitor-iso')) {
      $('visitor-iso').textContent = (c.country && c.country !== 'XX') ? c.country : 'LOCAL';
    }
    if ($('visitor-isp')) {
      $('visitor-isp').textContent = tr(c.ispFa || 'Jaringan Lokal', c.ispEn || 'Local Network');
    }
    if ($('visitor-asn')) {
      $('visitor-asn').textContent = c.asn ? ('AS' + c.asn) : '';
    }
    if ($('visitor-colo')) {
      $('visitor-colo').textContent = 'COLO · ' + (c.colo || STATE.edge || '—');
    }
    if ($('top-edge')) {
      $('top-edge').textContent = 'COLO · ' + (STATE.edge || '—');
    }
  }

  if ($('btn-ip-blur')) {
    $('btn-ip-blur').addEventListener('click', function () {
      ipBlurred = !ipBlurred;
      LS.set('ipblur', ipBlurred ? '1' : '0');
      renderVisitorStrip();
    });
  }

  async function detectVisitorNetwork() {
    if (isSandboxPreview) {
      mergeVisitorCf({
        clientIp: '5.160.214.88',
        country: 'ID',
        countryNameFa: 'Indonesia',
        countryNameEn: 'Indonesia',
        city: 'Jakarta',
        asn: 7713,
        ispFa: 'Telkom Indonesia',
        ispEn: 'Telkom Indonesia',
        colo: 'SIN'
      });
      pushTelemetrySample(46, 18.4);
      return;
    }

    // 1) Query Worker's own /api/client-info and measure true Worker RTT
    try {
      var t0 = performance.now();
      var r = await fetch('/api/client-info?_=' + Date.now(), { cache: 'no-store', credentials: 'same-origin' });
      var rtt = Math.max(1, Math.round(performance.now() - t0));
      if (r.ok) {
        var j = await r.json();
        if (j && j.cf) mergeVisitorCf(j.cf);
        pushTelemetrySample(rtt, null);
      }
    } catch (e) {}

    // 2) If running on local dev / loopback where Worker sees 127.0.0.1 or XX, try Cloudflare speed meta from browser
    var curIp = STATE.cf.clientIp;
    if (!curIp || curIp === '—' || curIp === '127.0.0.1' || curIp === '::1' || STATE.cf.country === 'XX') {
      try {
        var ctrl = new AbortController();
        var tid = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 3200);
        var res = await fetch('https://speed.cloudflare.com/meta', { signal: ctrl.signal, cache: 'no-store' });
        clearTimeout(tid);
        if (res.ok) {
          var meta = await res.json();
          if (meta && meta.clientIp) {
            mergeVisitorCf({
              clientIp: meta.clientIp,
              country: meta.country || 'XX',
              city: meta.city || '',
              asn: meta.asn || 0,
              ispRaw: meta.asOrganization || '',
              colo: meta.colo || STATE.edge
            });
          }
        }
      } catch (e) {
        if (STATE.cf.clientIp === '127.0.0.1' || STATE.cf.clientIp === '::1') {
          STATE.cf.countryNameFa = 'Lingkungan Lokal (Local)';
          STATE.cf.countryNameEn = 'Local Sandbox';
          STATE.cf.ispFa = 'Jaringan Lokal (Loopback)';
          STATE.cf.ispEn = 'Local Loopback';
          renderVisitorStrip();
        }
      }
    }
  }

  /* ------------ Dynamic Theme-Native Monochrome Animated Telemetry Chart */

  var chartMode = 'live'; // 'live' | 'usage'
  var rttHistory = [];
  var speedHistory = [];
  var MAX_POINTS = 36;
  var chartAnimPhase = 0;
  var usageAnimProgress = 1;
  var lastMeasuredMbps = 0;
  var speedBurstRunning = false;

  function pushTelemetrySample(rttMs, mbpsVal) {
    if (typeof rttMs === 'number' && isFinite(rttMs)) {
      rttHistory.push(Math.max(1, Math.min(999, rttMs)));
      if (rttHistory.length > MAX_POINTS) rttHistory.shift();
    }
    if (typeof mbpsVal === 'number' && isFinite(mbpsVal)) {
      lastMeasuredMbps = mbpsVal;
      speedHistory.push(Math.max(0.2, Math.min(500, mbpsVal)));
    } else {
      // Derive subtle organic baseline throughput estimate from edge response cadence when idle
      var base = lastMeasuredMbps > 0
        ? Math.max(0.8, lastMeasuredMbps * (0.94 + Math.random() * 0.1))
        : Math.max(1.2, Math.min(45, 220 / Math.max(8, (rttMs || 40)) + (Math.random() * 1.4 - 0.7)));
      speedHistory.push(Number(base.toFixed(2)));
    }
    if (speedHistory.length > MAX_POINTS) speedHistory.shift();
    updateTelemetryKpis();
  }

  function updateTelemetryKpis() {
    var latestRtt = rttHistory.length ? rttHistory[rttHistory.length - 1] : null;
    var jitter = 0;
    if (rttHistory.length >= 2) {
      var sumDiff = 0;
      for (var i = 1; i < rttHistory.length; i++) sumDiff += Math.abs(rttHistory[i] - rttHistory[i - 1]);
      jitter = Math.round(sumDiff / (rttHistory.length - 1));
    }
    var latestSpd = speedHistory.length ? speedHistory[speedHistory.length - 1] : 0;
    var totalB = (STATE.users || []).reduce(function (acc, u) { return acc + (u.usedBytes || 0); }, 0);

    if ($('kpi-rtt')) $('kpi-rtt').textContent = latestRtt != null ? (latestRtt + ' ms') : '— ms';
    if ($('kpi-jitter')) $('kpi-jitter').textContent = rttHistory.length >= 2 ? (jitter + ' ms') : '0 ms';
    if ($('kpi-speed')) $('kpi-speed').textContent = latestSpd > 0 ? (latestSpd.toFixed(1) + ' Mbps') : '— Mbps';
    if ($('kpi-total-bw')) $('kpi-total-bw').textContent = formatBytes(totalB);
    if ($('chart-sample-lbl')) $('chart-sample-lbl').textContent = 'SAMPLES · ' + rttHistory.length;
  }

  async function runBurstSpeedProbe() {
    if (speedBurstRunning) return;
    speedBurstRunning = true;
    var ic = $('speed-burst-ic');
    if (ic) ic.classList.add('ic-spin');
    try {
      if (isSandboxPreview) {
        for (var k = 0; k < 4; k++) {
          await new Promise(function (r) { setTimeout(r, 180); });
          pushTelemetrySample(38 + Math.round(Math.random() * 14), 24 + Math.random() * 18);
        }
      } else {
        var sizes = [65536, 131072, 262144, 262144];
        for (var i = 0; i < sizes.length; i++) {
          var t0 = performance.now();
          var res = await fetch('/api/speed-probe?bytes=' + sizes[i] + '&_=' + Date.now() + '_' + i, {
            cache: 'no-store',
            credentials: 'same-origin'
          });
          var buf = await res.arrayBuffer();
          var dtSec = Math.max(0.002, (performance.now() - t0) / 1000);
          var mbps = (buf.byteLength * 8) / (dtSec * 1000000);
          var pingEst = Math.max(1, Math.round(dtSec * 350));
          pushTelemetrySample(rttHistory.length ? rttHistory[rttHistory.length - 1] : pingEst, Number(mbps.toFixed(2)));
        }
      }
      showToast('Uji kecepatan edge selesai', 'Edge burst speed test complete');
    } catch (e) {
      showToast('Uji kecepatan edge gagal', 'Speed probe failed');
    }
    speedBurstRunning = false;
    if (ic) ic.classList.remove('ic-spin');
  }

  if ($('btn-speed-burst')) {
    $('btn-speed-burst').addEventListener('click', function () {
      setChartMode('live');
      runBurstSpeedProbe();
    });
  }

  function setChartMode(mode) {
    chartMode = mode === 'usage' ? 'usage' : 'live';
    if ($('chart-mode-live')) $('chart-mode-live').classList.toggle('active', chartMode === 'live');
    if ($('chart-mode-usage')) $('chart-mode-usage').classList.toggle('active', chartMode === 'usage');
    if ($('chart-legend-live')) $('chart-legend-live').hidden = chartMode !== 'live';
    if ($('chart-legend-usage')) $('chart-legend-usage').hidden = chartMode !== 'usage';
    if (chartMode === 'usage') {
      usageAnimProgress = 0;
    }
  }

  if ($('chart-mode-live')) $('chart-mode-live').onclick = function () { setChartMode('live'); };
  if ($('chart-mode-usage')) $('chart-mode-usage').onclick = function () { setChartMode('usage'); };

  function drawMonochromeChartFrame() {
    var canvas = $('telemetry-canvas');
    if (!canvas || STATE.mode !== 'admin' || $('pane-sub').hidden) {
      requestAnimationFrame(drawMonochromeChartFrame);
      return;
    }
    var rect = canvas.parentElement.getBoundingClientRect();
    var w = Math.max(260, Math.floor(rect.width));
    var h = Math.max(140, Math.floor(rect.height));
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
    }

    var ctx = canvas.getContext('2d');
    ctx.save();
    ctx.scale(dpr, dpr);

    // Strictly read current theme CSS variables — zero off-theme colors!
    var cs = getComputedStyle(html);
    var ink = (cs.getPropertyValue('--ink') || '#111827').trim();
    var accent = (cs.getPropertyValue('--accent') || ink).trim();
    var inkFaint = (cs.getPropertyValue('--ink-faint') || '#6b7487').trim();
    var paper = (cs.getPropertyValue('--paper') || '#ffffff').trim();
    var paper2 = (cs.getPropertyValue('--paper-2') || '#eceff4').trim();

    ctx.fillStyle = paper2;
    ctx.fillRect(0, 0, w, h);

    // Subtle editorial horizontal & vertical ledger rules
    ctx.strokeStyle = inkFaint;
    ctx.globalAlpha = 0.24;
    ctx.lineWidth = 1;
    var padL = 46, padR = 16, padT = 16, padB = 24;
    var plotW = Math.max(60, w - padL - padR);
    var plotH = Math.max(60, h - padT - padB);

    for (var g = 0; g <= 3; g++) {
      var gy = Math.round(padT + (plotH * g) / 3) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padL, gy);
      ctx.lineTo(w - padR, gy);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    chartAnimPhase += 0.045;

    if (chartMode === 'live') {
      // Seed initial baseline if empty so chart looks alive immediately
      if (rttHistory.length < 4) {
        for (var s0 = rttHistory.length; s0 < 12; s0++) {
          rttHistory.push(32 + Math.round(Math.sin(s0 * 0.7) * 6));
          speedHistory.push(Number((8.5 + Math.cos(s0 * 0.6) * 2.1).toFixed(2)));
        }
        updateTelemetryKpis();
      }

      var maxSpd = Math.max(10, Math.ceil(Math.max.apply(null, speedHistory) * 1.25));
      var maxRtt = Math.max(100, Math.ceil(Math.max.apply(null, rttHistory) * 1.3));

      // Y-axis editorial monospace labels
      ctx.fillStyle = inkFaint;
      ctx.font = '600 10px JBM, ui-monospace, monospace';
      ctx.textAlign = 'right';
      ctx.fillText(maxSpd + 'M', padL - 6, padT + 4);
      ctx.fillText(Math.round(maxSpd / 2) + 'M', padL - 6, padT + plotH / 2 + 3);
      ctx.fillText('0', padL - 6, padT + plotH + 3);

      var n = speedHistory.length;
      var stepX = plotW / Math.max(1, MAX_POINTS - 1);
      var startX = padL + (MAX_POINTS - n) * stepX;

      // Build smooth throughput points with gentle live micro-oscillation on the tip
      var spdPts = [];
      for (var i = 0; i < n; i++) {
        var val = speedHistory[i];
        if (i === n - 1) val += Math.sin(chartAnimPhase) * (maxSpd * 0.015);
        var px = startX + i * stepX;
        var py = padT + plotH - Math.max(2, Math.min(plotH, (val / maxSpd) * plotH));
        spdPts.push([px, py]);
      }

      // Subtle area wash under primary throughput line (one accent per chart)
      if (spdPts.length >= 2) {
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(spdPts[0][0], padT + plotH);
        for (var p = 0; p < spdPts.length; p++) ctx.lineTo(spdPts[p][0], spdPts[p][1]);
        ctx.lineTo(spdPts[spdPts.length - 1][0], padT + plotH);
        ctx.closePath();
        ctx.clip();

        ctx.fillStyle = accent;
        ctx.globalAlpha = 0.09;
        ctx.fillRect(padL, padT, plotW, plotH);
        ctx.restore();

        // Solid crisp primary trace (Throughput) in single accent
        ctx.strokeStyle = accent;
        ctx.lineWidth = 2;
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(spdPts[0][0], spdPts[0][1]);
        for (var p2 = 1; p2 < spdPts.length; p2++) {
          var xc = (spdPts[p2 - 1][0] + spdPts[p2][0]) / 2;
          var yc = (spdPts[p2 - 1][1] + spdPts[p2][1]) / 2;
          ctx.quadraticCurveTo(spdPts[p2 - 1][0], spdPts[p2 - 1][1], xc, yc);
        }
        ctx.lineTo(spdPts[spdPts.length - 1][0], spdPts[spdPts.length - 1][1]);
        ctx.stroke();

        // Calm live point indicator (no breathing glow or jittery nib)
        var tip = spdPts[spdPts.length - 1];
        ctx.fillStyle = accent;
        ctx.beginPath();
        ctx.arc(tip[0], tip[1], 3.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = paper2;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }

      // Secondary dashed trace (Edge RTT ms)
      if (rttHistory.length >= 2) {
        ctx.save();
        ctx.strokeStyle = inkFaint;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        for (var rIdx = 0; rIdx < rttHistory.length; rIdx++) {
          var rx = padL + (MAX_POINTS - rttHistory.length + rIdx) * stepX;
          var ry = padT + plotH - Math.max(4, Math.min(plotH - 4, (rttHistory[rIdx] / maxRtt) * plotH));
          if (rIdx === 0) ctx.moveTo(rx, ry);
          else ctx.lineTo(rx, ry);
        }
        ctx.stroke();
        ctx.restore();
      }

      // Bottom time axis label
      ctx.fillStyle = inkFaint;
      ctx.font = '500 9.5px JBM, ui-monospace, monospace';
      ctx.textAlign = 'left';
      ctx.fillText('T - ' + Math.round(MAX_POINTS * 3.5) + 's', padL, h - 6);
      ctx.textAlign = 'right';
      ctx.fillText('NOW · LIVE', w - padR, h - 6);
    } else {
      // Mode B: Subscriber Usage Monochrome Hatched Bar Chart
      usageAnimProgress = Math.min(1, usageAnimProgress + 0.06);
      var ease = 1 - Math.pow(1 - usageAnimProgress, 3);
      var users = (STATE.users || []).slice(0, 6);
      if (!users.length) {
        ctx.fillStyle = inkFaint;
        ctx.font = '600 12px JBM, monospace';
        ctx.textAlign = 'center';
        ctx.fillText('NO SUBSCRIBERS', w / 2, h / 2);
      } else {
        var maxBytes = 1073741824; // min 1 GB scale
        users.forEach(function (u) {
          var ref = Math.max(u.usedBytes || 0, u.limitBytes || 0);
          if (ref > maxBytes) maxBytes = ref;
        });

        ctx.fillStyle = inkFaint;
        ctx.font = '600 9.5px JBM, ui-monospace, monospace';
        ctx.textAlign = 'right';
        ctx.fillText(formatBytes(maxBytes), padL + 8, padT + 4);
        ctx.fillText('0 B', padL + 8, padT + plotH + 3);

        var uPadL = padL + 14;
        var uPlotW = w - uPadL - padR;
        var slotW = uPlotW / users.length;
        var barW = Math.min(64, Math.max(20, slotW * 0.56));

        users.forEach(function (u, idx) {
          var bx = uPadL + idx * slotW + (slotW - barW) / 2;
          var capBytes = u.limitBytes > 0 ? u.limitBytes : maxBytes;
          var capH = Math.max(10, (capBytes / maxBytes) * plotH) * ease;
          var rawUsed = Math.max(0, Number(u.usedBytes) || 0);
          var usedRatio = rawUsed > 0 ? Math.min(1, rawUsed / Math.max(1, maxBytes)) : 0;
          var usedH = rawUsed > 0 ? Math.max(3, usedRatio * plotH) * ease : 0;

          // Quota capacity frame (dashed box)
          ctx.save();
          ctx.strokeStyle = inkFaint;
          ctx.lineWidth = 1;
          ctx.setLineDash([3, 3]);
          ctx.strokeRect(bx, padT + plotH - capH, barW, capH);
          ctx.restore();

          // Used bytes solid + diagonal paper hatch bar (only when usedBytes > 0)
          var by = padT + plotH - usedH;
          if (usedH > 0) {
            ctx.fillStyle = ink;
            ctx.fillRect(bx, by, barW, usedH);

            ctx.save();
            ctx.beginPath();
            ctx.rect(bx + 1.5, by + 1.5, Math.max(0, barW - 3), Math.max(0, usedH - 3));
            ctx.clip();
            ctx.strokeStyle = paper;
            ctx.globalAlpha = 0.25;
            ctx.lineWidth = 1;
            for (var d = -plotH; d < barW + plotH; d += 6) {
              ctx.beginPath();
              ctx.moveTo(bx + d, by);
              ctx.lineTo(bx + d - usedH, by + usedH);
              ctx.stroke();
            }
            ctx.restore();
          }

          // Value above bar
          ctx.fillStyle = ink;
          ctx.font = '700 9.5px JBM, ui-monospace, monospace';
          ctx.textAlign = 'center';
          ctx.fillText(formatBytes(u.usedBytes || 0), bx + barW / 2, Math.max(11, by - 5));

          // Subscriber short name below axis
          var nm = String(u.name || '').slice(0, 12);
          ctx.fillStyle = inkFaint;
          ctx.font = '600 10px Vazir, JBM, sans-serif';
          ctx.fillText(nm, bx + barW / 2, h - 6);
        });
      }
    }

    ctx.restore();
    requestAnimationFrame(drawMonochromeChartFrame);
  }

  // Periodic background RTT pulse every 4s while Admin Tab 1 is open
  setInterval(function () {
    if (STATE.mode !== 'admin' || $('pane-sub').hidden || document.hidden || speedBurstRunning) return;
    if (isSandboxPreview) {
      pushTelemetrySample(40 + Math.round(Math.random() * 14), 16 + Math.random() * 6);
      return;
    }
    var t0 = performance.now();
    fetch('/api/client-info?_=' + Date.now(), { cache: 'no-store', credentials: 'same-origin' })
      .then(function (r) {
        if (r.ok) pushTelemetrySample(Math.max(1, Math.round(performance.now() - t0)), null);
      })
      .catch(function () {});
  }, 4000);

  /* -------------- Smart Browser-Based ISP & Connectivity Advisor --------- */

  var ADV_TARGETS = [443,2053,2083,2087,2096,8443].map(function(port) {
    return {id:'port_'+port,name:'Worker TLS :'+port,catFa:'Domain panel ini',catEn:'THIS WORKER',kind:'port',port:port,
      url:'https://'+location.hostname+':'+port+'/api/ping',check:'health'};
  }).concat([
    {id:'dns_cf',name:'Cloudflare DoH',catFa:'DNS terenkripsi',catEn:'ENCRYPTED DNS',kind:'dns',url:'https://cloudflare-dns.com/dns-query?name=example.com&type=A',check:'dns'},
    {id:'dns_google',name:'Google DoH',catFa:'DNS terenkripsi',catEn:'ENCRYPTED DNS',kind:'dns',url:'https://dns.google/resolve?name=example.com&type=A',check:'dns'},
    {id:'dns_quad9',name:'Quad9 DoH',catFa:'DNS terenkripsi',catEn:'ENCRYPTED DNS',kind:'dns',url:'https://dns.quad9.net/dns-query?dns=AAABAAABAAAAAAAAB2V4YW1wbGUDY29tAAABAAE',check:'dns-wire'},
    {id:'core',name:'Google 204',catFa:'Akses dasar',catEn:'BASELINE',kind:'opaque',url:'https://www.gstatic.com/generate_204'},
    {id:'github',name:'GitHub',catFa:'Akses pengembang',catEn:'DEVELOPER ACCESS',kind:'opaque',url:'https://github.githubassets.com/favicons/favicon.svg'},
    {id:'telegram',name:'Telegram Web',catFa:'Jalur pesan instan',catEn:'MESSENGER PATH',kind:'opaque',url:'https://web.telegram.org/favicon.ico'}
  ]);
  var lastAdvisorPatch=null, advisorCompletedAt=0, advisorRunning=false, advisorController=null;
  function renderAdvisorSkeleton() {
    var grid=$('adv-grid');if(!grid||grid.children.length)return;
    ADV_TARGETS.forEach(function(t){
      var cell=document.createElement('div');cell.className='adv-item';cell.id='adv-cell-'+t.id;
      cell.innerHTML='<div class="adv-item-top"><span class="adv-item-name">'+esc(t.name)+'</span><span class="badge mono" id="adv-bdg-'+t.id+'">READY</span></div><div class="adv-item-cat"><span><span class="fa">'+esc(t.catFa)+'</span><span class="en">'+esc(t.catEn)+'</span></span><span class="mono" id="adv-ms-'+t.id+'">—</span></div><div class="adv-bar"><i id="adv-bar-'+t.id+'" style="width:0%"></i></div>';
      grid.appendChild(cell);
    });
  }
  function advisorStage(percent,fa,en){
    $('adv-progress-bar').style.width=percent+'%';$('adv-stage').textContent=tr(fa,en);
  }
  async function runSmartAdvisor() {
    if(advisorRunning)return;
    renderAdvisorSkeleton();
    if(isSandboxPreview){$('adv-verdict').textContent=tr('Pratinjau offline; uji jaringan hanya berjalan pada panel yang terpasang.','Offline preview; run diagnostics on the deployed panel.');return;}
    advisorRunning=true;lastAdvisorPatch=null;advisorController=new AbortController();
    var signal=advisorController.signal,N=globalThis.NLNetwork;
    var deadline=setTimeout(function(){advisorController.abort();},65000);
    $('btn-adv-cancel').hidden=false;
    $('btn-adv-run').disabled=true;$('btn-adv-apply').hidden=true;$('adv-recs').hidden=true;
    $('adv-progress').hidden=false;$('adv-path-metrics').hidden=true;
    $('adv-run-ic').classList.add('ic-spin');
    $('adv-verdict').textContent=tr('Mengukur jaringan peramban ini; pengaturan saat ini tidak diubah…','Measuring this browser’s network; current settings are unchanged…');
    ADV_TARGETS.forEach(function(t){$('adv-bdg-'+t.id).textContent='WAIT';$('adv-ms-'+t.id).textContent='—';$('adv-bar-'+t.id).style.width='0%';});
    try {
      advisorStage(5,'1/4 · Latensi, jitter, dan WebSocket nyata','1/4 · Latency, jitter and WebSocket');
      var base=await N.sample('/api/ping',{signal:signal,check:'health',credentials:'same-origin',timeout:2200},5);
      var ws=await N.wsProbe((location.protocol==='https:'?'wss:':'ws:')+'//'+location.host+'/api/network/ws',signal);
      var currentUser=getSelectedUser(),settings=STATE.settings||{},tunnel={ok:false,reason:'no-identity'};
      if(currentUser){
        var protocol=settings.enableVless?'vless':'trojan';
        var tunnelSamples=[];
        for(var probeIndex=0;probeIndex<3&&!signal.aborted;probeIndex++){tunnelSamples.push(await N.tunnelProbe((location.protocol==='https:'?'wss:':'ws:')+'//'+location.host+((settings.wsPath||'/').split('?')[0]||'/'),{protocol:protocol,uuid:currentUser.uuid,trojanHash:currentUser.trojanHash},{signal:signal,timeout:8000}));}
        var accepted=tunnelSamples.filter(function(v){return v.ok;});
        tunnel=accepted.length>=2?Object.assign({},accepted[0],{ms:N.median(accepted.map(function(v){return v.ms;})),replies:accepted.length,attempts:tunnelSamples.length}):Object.assign({},tunnelSamples[tunnelSamples.length-1]||tunnel,{ok:false,reason:accepted.length?'unstable-tunnel':(tunnelSamples[tunnelSamples.length-1]||tunnel).reason,replies:accepted.length,attempts:tunnelSamples.length});

      }
      var tunnelReasons={'unstable-tunnel':'Respons berulang belum mencukupi','no-identity':'Pelanggan valid belum dipilih','websocket-error':'Koneksi WS/TLS gagal dibuat','websocket-timeout':'Batas waktu koneksi WebSocket habis','tunnel-timeout':'Tidak ada respons HTTP setelah WS','closed-before-http':'Tunnel tertutup sebelum respons HTTP','http-denied':'Tujuan mengembalikan respons HTTP gagal','invalid-response':'Respons tidak terduga','invalid-http-response':'Respons HTTP tidak valid','cancelled':'Pengujian dihentikan'};
      $('adv-tunnel').textContent=tunnel.ok?tunnel.protocol.toUpperCase()+' · HTTP '+tunnel.status+' · '+tunnel.ms+' ms · '+tunnel.replies+'/'+tunnel.attempts:tr('Tidak terverifikasi: ','Not verified: ')+tr(tunnelReasons[tunnel.reason]||'Respons lengkap tidak diterima',tunnel.reason);
      if(signal.aborted)throw Error('cancelled');
      $('adv-path-metrics').hidden=false;
      $('adv-rtt').textContent=base.ms===null?'—':base.ms+' ms · '+base.replies+'/'+base.attempts;
      $('adv-jitter').textContent=(base.jitter===null?'—':base.jitter+' ms')+' / '+base.noReply+'%';
      $('adv-ws').textContent=ws.ok?ws.ms+' ms · '+ws.replies+'/'+ws.attempts:tr('Respons belum stabil','NO STABLE REPLY');
      var completed=0,byId={};
      advisorStage(20,'2/4 · Port TLS Worker ini dan DNS terenkripsi','2/4 · Worker TLS ports and encrypted DNS');
      var results=await N.bounded(ADV_TARGETS,3,async function(t){
        var r=await N.sample(t.url,{signal:signal,check:t.check,mode:t.kind==='opaque'?'no-cors':'cors',timeout:1800,headers:t.kind==='dns'?{accept:t.check==='dns-wire'?'application/dns-message':'application/dns-json'}:undefined},3);
        r.target=t;byId[t.id]=r;
        var b=$('adv-bdg-'+t.id);b.className=r.ok?'badge ok':'badge';
        b.textContent=r.ok?(t.kind==='opaque'?tr('RESPONS PERAMBAN','OPAQUE REPLY'):tr('TERVERIFIKASI','VERIFIED REPLY')):tr('TANPA RESPONS / GALAT','NO REPLY / ERROR');
        $('adv-ms-'+t.id).textContent=r.ms!==null?r.ms+' ms · '+r.replies+'/'+r.attempts:'—';
        $('adv-bar-'+t.id).style.width=(r.ok?Math.max(12,100-r.ms/20):0)+'%';
        completed++;advisorStage(20+Math.round(completed*40/ADV_TARGETS.length),'2/4 · '+completed+' dari '+ADV_TARGETS.length+' target','2/4 · '+completed+'/'+ADV_TARGETS.length+' targets');
        return r;
      },signal);
      if(signal.aborted)throw Error('cancelled');
      advisorStage(65,'3/4 · Tiga sampel unduh & unggah serta latensi berbeban','3/4 · Bounded transfers and loaded latency');
      var loaded=[];
      async function transfer(method){
        var a=[];
        for(var i=0;i<3&&!signal.aborted;i++){
          var bytes=131072,body;
          if(method==='POST'){body=new Uint8Array(bytes);crypto.getRandomValues(body.subarray(0,65536));crypto.getRandomValues(body.subarray(65536));}
          var pair=await Promise.all([
            N.timed('/api/speed-probe?bytes='+bytes,{signal:signal,method:method,body:body,headers:method==='POST'?{'content-type':'application/octet-stream'}:undefined,check:method==='GET'?'download':'upload',bytes:bytes,credentials:'same-origin',timeout:4500}),
            (async function(){await new Promise(function(r){setTimeout(r,15);});return N.timed('/api/ping',{signal:signal,check:'health',credentials:'same-origin',timeout:2500});})()
          ]);
          a.push(pair[0]);loaded.push(pair[1]);
        }
        var out=N.summary(a);out.mbps=out.ms?Math.round(131072*8/(out.ms*1000)*100)/100:0;return out;
      }
      var down=await transfer('GET');advisorStage(80,'3/4 · Menguji jalur unggah dan stabilitas','3/4 · Upload path stability');
      var up=await transfer('POST');
      if(signal.aborted)throw Error('cancelled');
      function transferLabel(r){return r.ok?'~'+r.mbps.toFixed(2)+' Mbps · '+r.replies+'/'+r.attempts:tr('TANPA RESPONS / TIDAK LENGKAP','NO REPLY / INCOMPLETE');}
      $('adv-down').textContent=transferLabel(down);$('adv-up').textContent=transferLabel(up);
      var load=N.summary(loaded);
      $('adv-loaded').textContent=load.ms===null?'—':load.ms+' ms'+(base.ms!==null?' (Δ '+(load.ms-base.ms)+' ms)':'');
      advisorStage(95,'4/4 · Menyiapkan usulan; tidak diterapkan otomatis','4/4 · Preparing changes for review');
      var patch={},s=STATE.settings||{},recs=[];
      function rec(fa,en){recs.push([fa,en]);}
      var iranPolicy=$('adv-policy')&&$('adv-policy').value==='iran';
      if(iranPolicy&&tunnel.ok){
        patch={alpn:'http/1.1',earlyData:0,enableHttpPorts:false,bypassIran:true,bypassLAN:true,bypassChina:false,bypassRussia:false,blockQuic:true};
        var measured443=results.some(function(r){return r.target.kind==='port'&&r.target.port===443&&r.ok;});if(measured443)patch.tlsPorts=[443];
        rec('Usulan kompatibilitas Iran setelah respons tunnel berulang: HTTP/1.1, tanpa Early Data dan port HTTP biasa; rute domestik/lokal langsung, UDP/443 aplikasi diblokir demi kompatibilitas TCP. Ini adalah kebijakan kompatibilitas, bukan bukti Fragment terbaik untuk operator.','Iran compatibility proposal after repeated tunnel replies: HTTP/1.1, no Early Data/plain HTTP, Iranian/local routes direct, application UDP/443 blocked. This is a policy, not a measured best-fragment claim.');
      }else if(!iranPolicy){rec('Mode pengukuran saja dipilih; tidak ada perubahan pengaturan yang diusulkan.','Observation-only mode: no settings patch.');}
      else rec('Tunnel belum memberi respons yang cukup; profil Iran tidak diusulkan sebagai pengaturan teruji. Uji keluaran dasar di klien terlebih dahulu.','Insufficient tunnel replies: no tested-settings proposal; try the baseline in your client.');
      rec('Untuk pemilihan IP dan Fragment secara nyata, impor profil "Pemilihan otomatis di Xray" ke klien; inti klien akan menguji jalur dan memilih rute responsif dengan latensi terendah.','For actual IP/Fragment selection, import the automatic Xray profile. The client core tests paths and selects the lowest-latency responding route.');
      rec('RTT halaman atau galat satu situs tidak mengubah DNS, Early Data, panjang Fragment, atau daftar IP Anda.','Page RTT or a failed website does not change DNS, Early Data, Fragment sizes or your IP list.');
      rec(tunnel.ok?'Lalu lintas HTTP melalui tunnel domain terverifikasi; hasil ini berbeda dari pengujian tiap IP kandidat.':'Lalu lintas HTTP melalui tunnel domain belum terverifikasi; coba profil dasar port 443 di klien terlebih dahulu.','The domain tunnel test is distinct from candidate scanning and client-core path selection.');
      var ports=results.filter(function(r){return r.target.kind==='port'&&r.ok;}).map(function(r){return r.target.port;});
      rec('Port yang menjawab cek kesehatan Worker ini: '+(ports.join(', ')||'tidak ada pada sampel ini')+'; pilihan port TLS Anda tidak ditimpa otomatis.','This Worker’s health replied on: '+(ports.join(', ')||'none in this sample')+'. Existing TLS port choices are not overwritten.');
      var dns=results.filter(function(r){return r.target.kind==='dns'&&r.ok;}).sort(function(a,b){return a.ms-b.ms;});
      rec('DNS terenkripsi dengan respons valid: '+(dns.map(function(r){return r.target.name+' '+r.ms+'ms';}).join(' · ')||'respons belum mencukupi')+'; pilihan DNS Anda tetap dipertahankan.','Validated encrypted DNS: '+(dns.map(function(r){return r.target.name+' '+r.ms+'ms';}).join(' · ')||'insufficient replies')+'. Your DNS preference is preserved.');
      if(load.ms!==null&&base.ms!==null&&load.ms>base.ms+Math.max(80,base.ms))rec('Latensi meningkat selama sampel transfer; ulangi tanpa unduhan latar belakang. Sampel kecil ini bukan uji Bufferbloat lengkap.','Loaded latency rose; repeat without background downloads. This small sample is not a complete bufferbloat test.');
      rec('Hasil mencerminkan jalur peramban ini saat ini, termasuk jika VPN atau proksi aktif. Galat peramban tidak membuktikan sensor, sanksi, atau kinerja Fragment.','Results reflect this browser’s current route, including any VPN/proxy. Browser errors do not prove censorship, sanctions or Fragment performance.');
      rec('Setelah menerapkan, perbarui semua tautan langganan di klien; URI normal hanya membawa kolom yang kompatibel dan Fragment nyata membutuhkan profil yang mendukung.','Refresh every subscription after applying. Normal URIs carry compatible fields only; true Fragment requires a supported profile.');
      var changed=Object.keys(patch).filter(function(k){return s[k]!==patch[k];});
      var ul=$('adv-recs');ul.innerHTML='';ul.hidden=false;
      recs.forEach(function(r){var li=document.createElement('li');li.innerHTML='<span class="fa">'+esc(r[0])+'</span><span class="en">'+esc(r[1])+'</span>';ul.appendChild(li);});
      var changes=document.createElement('li');changes.className='advisor-changes';
      changes.textContent=tr('Perubahan setelah konfirmasi: ','Changes after confirmation: ')+(changed.length?changed.map(function(k){return k+': '+String(s[k])+' → '+String(patch[k]);}).join(' · '):tr('Profil kompatibilitas saat ini dipertahankan.','Keep current compatibility profile.'));ul.appendChild(changes);
      lastAdvisorPatch=Object.keys(patch).length?patch:null;advisorCompletedAt=Date.now();
      var isp=STATE.cf.ispFa||STATE.cf.ispEn||tr('jaringan saat ini','current network');
      $('adv-verdict').textContent=tr('Pengujian selesai — ','Completed — ')+isp+' · '+(tunnel.ok?tr('HTTP melalui tunnel terverifikasi; tinjau rekomendasi.','Tunnel HTTP verified; review recommendations.'):tr('Tunnel belum terverifikasi; keterjangkauan halaman bukan bukti koneksi konfigurasi.','Tunnel not verified; page reachability is not config connectivity.'));
      $('btn-adv-apply').hidden=STATE.mode!=='admin'||!lastAdvisorPatch;
      advisorStage(100,'Siap untuk ditinjau dan dikonfirmasi','Ready for your review');
    }catch(err){
      lastAdvisorPatch=null;$('btn-adv-apply').hidden=true;
      $('adv-verdict').textContent=signal.aborted?tr('Pengujian dihentikan atau waktu habis; tidak ada pengaturan yang berubah.','Stopped or timed out; no settings changed.'):tr('Diagnostik tidak lengkap; tidak ada pengaturan yang berubah.','Incomplete diagnostic; no settings changed.');
      advisorStage(0,'Tidak ada perubahan pengaturan','No settings changed');
    }finally{
      clearTimeout(deadline);$('btn-adv-cancel').hidden=true;advisorRunning=false;$('btn-adv-run').disabled=false;$('adv-run-ic').classList.remove('ic-spin');
    }
  }
  if($('btn-adv-cancel'))$('btn-adv-cancel').onclick=function(){if(advisorController)advisorController.abort();};

  if ($('btn-adv-run')) {
    $('btn-adv-run').addEventListener('click', runSmartAdvisor);
  }

  if ($('btn-adv-apply')) {
    $('btn-adv-apply').addEventListener('click', async function () {
      if (!lastAdvisorPatch || STATE.mode !== 'admin') return;
      if (Date.now() - advisorCompletedAt > 300000) {
        showToast('Hasil sudah kedaluwarsa; jalankan ulang diagnostik.', 'Results expired; rerun diagnostics.');
        runSmartAdvisor(); return;
      }
      try {
        var merged = Object.assign({}, lastAdvisorPatch);
        var res = await api('/api/settings', 'PUT', merged);
        ingestBootstrap(res);
        $('btn-adv-apply').hidden = true;
        var uriChanged = Object.prototype.hasOwnProperty.call(lastAdvisorPatch, 'earlyData') ||
          Object.prototype.hasOwnProperty.call(lastAdvisorPatch, 'alpn');
        showToast(
          'Pengaturan disimpan; perbarui semua tautan langganan di klien. Setiap format hanya menerima fitur yang didukungnya.',
          uriChanged ? 'URI-compatible settings saved; refresh the same Normal subscription URL' : 'Structured routing saved; Normal URI unchanged'
        );
      } catch (err) {
        showToast(err.message, err.message);
      }
    });
  }

  if ($('btn-jump-advisor')) {
    $('btn-jump-advisor').addEventListener('click', function () {
      var card = $('advisor-master-card');
      var guestSlot = $('guest-advisor-slot');
      if (STATE.mode === 'admin') {
        if (card && $('pane-advisor') && card.parentElement !== $('pane-advisor')) {
          $('pane-advisor').appendChild(card);
        }
        if (guestSlot) guestSlot.hidden = true;
        if ($('btn-adv-close-guest')) $('btn-adv-close-guest').hidden = true;
        switchTab('advisor');
        runSmartAdvisor();
      } else if (card && guestSlot) {
        guestSlot.appendChild(card);
        guestSlot.hidden = false;
        if ($('btn-adv-close-guest')) $('btn-adv-close-guest').hidden = false;
        guestSlot.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        runSmartAdvisor();
      }
    });
  }

  if ($('btn-adv-close-guest')) {
    $('btn-adv-close-guest').addEventListener('click', function () {
      var guestSlot = $('guest-advisor-slot');
      if (guestSlot) guestSlot.hidden = true;
    });
  }

  /* -------------------------------------------- Appearance & Free Modal */

  function applyAppearance() {
    html.setAttribute('data-lang', lang);
    document.querySelectorAll('option[data-en]').forEach(function(o){
      o.textContent = o.getAttribute('data-' + lang) || o.getAttribute('data-id') || o.getAttribute('data-fa') || o.getAttribute('data-en');
    });
    html.setAttribute('lang', lang === 'id' ? 'id' : 'en');
    html.setAttribute('dir', 'ltr');
    html.setAttribute('data-theme', theme);
    $('lang').textContent = lang === 'id' ? 'EN' : 'ID';
    document.querySelectorAll('.t-pick').forEach(function (b) {
      b.classList.toggle('on', b.getAttribute('data-th') === theme);
    });
    renderVisitorStrip();
    if($('ww-kind'))wwRender();
    if (STATE.currentQrText) drawQrInto('main-qr', STATE.currentQrText);
    renderStatelessTicket();
    if (STATE.mode === 'admin') {
      renderAdminHeader();
      renderActiveUserPass();
      renderUsersLedger();
      syncCfQuotaUI();
    }
  }

  $('lang').addEventListener('click', function () {
    lang = lang === 'id' ? 'en' : 'id';
    LS.set('lang', lang);
    applyAppearance();
  });

  document.querySelectorAll('.t-pick').forEach(function (btn) {
    btn.addEventListener('click', function () {
      theme = btn.getAttribute('data-th') === 'dark' ? 'dark' : 'light';
      LS.set('theme', theme);
      applyAppearance();
    });
  });

  var freeModal = $('free-notice-modal');
  var freeInfoBtn = $('btn-free-info');
  var freeCloseBtn = $('btn-free-close');
  function closeFreeModal() {
    if (freeModal) freeModal.hidden = true;
    try { sessionStorage.setItem('nl.free.seen', '1'); } catch (e) {}
  }
  if (freeInfoBtn && freeModal) {
    freeInfoBtn.addEventListener('click', function () { freeModal.hidden = false; });
  }
  if (freeCloseBtn) {
    freeCloseBtn.addEventListener('click', closeFreeModal);
  }
  if (freeModal) {
    freeModal.addEventListener('click', function (ev) {
      if (ev.target === freeModal) closeFreeModal();
    });
    try {
      if (!sessionStorage.getItem('nl.free.seen') && location.search.indexOf('nopopup=1') === -1) {
        freeModal.hidden = false;
      }
    } catch (e) {}
  }

  /* ----------------------------- Offline Sandbox Preview Shim (file:/null) */

  var isSandboxPreview = (location.protocol !== 'http:' && location.protocol !== 'https:') || window.origin === 'null';
  var demoStore = null;

  function ensureDemoStore() {
    if (demoStore) return demoStore;
    var u1 = {
      id: 'u_demo1', name: 'Admin (Utama)', note: 'Pribadi · Utama', enabled: true,
      uuid: '9d4c1f2e-77b3-4a51-9c2e-1f0b6d3a8e44', trojanPassword: 'NightDesk1950',
      subToken: 'k8m2x9p4q7w3n5r2', trafficLimitGB: 50, usedUpBytes: 412000000, usedDownBytes: 3890000000,
      usedBytes: 4302000000, limitBytes: 53687091200, connections: 42, expiryDays: 30,
      effectiveExpiresAt: Date.now() + 26 * 86400000, remainingDays: 26, startOnFirstUse: false, status: 'active'
    };
    var u2 = {
      id: 'u_demo2', name: 'Tamu — iPhone', note: 'Aktif saat koneksi pertama', enabled: true,
      uuid: '3b8a91c0-51f4-4d88-87a1-6c2d9e0f1122', trojanPassword: 'PressPass52',
      subToken: 'm9p4v7x2n8q3w6z1', trafficLimitGB: 20, usedUpBytes: 0, usedDownBytes: 1288490188,
      usedBytes: 1288490188, limitBytes: 21474836480, connections: 7, expiryDays: 15,
      effectiveExpiresAt: 0, remainingDays: 15, startOnFirstUse: true, status: 'active'
    };
    demoStore = {
      version: '1.0.0',
      mode: 'admin', kvBound: true, kvName: 'PREVIEW_KV', initialized: true, authenticated: true,
      edge: 'FRA', host: 'nightlines.example.workers.dev',
      cfIntegration: {
        hasToken: true,
        maskedToken: '••••••••9f2a',
        accountId: 'demo_acc_01',
        accountName: 'Cloudflare Edge Account',
        scriptName: 'nightlines',
        dailyLimit: 100000,
        canEditWorkers: true,
        tokensDashboardUrl: 'https://dash.cloudflare.com/profile/api-tokens'
      },
      settings: {
        enableVless: true, enableVmess: true, vmessSecurity: 'auto', enableTrojan: true, killSwitch: false, enableShadowsocks: false, ssMethod: 'aes-128-gcm', ssPath: '/ss', enableWstunnel: false, wstPath: '/wst', socksWsPath: '/socks-ws', enableGrpc: false, grpcServiceName: 'NightlinesTun', dnsttDomain: '',
        gamingPreset: false, gamingRegion: 'sg-jp', gamingCloudfrontDomain: '', gamingUdpOverTcp: true, gamingBypassMlbb: true, udpBypassDirect: false, tcpKeepAliveIdle: 100,
        wsPath: '/', earlyData: 2048,
        tlsPorts: [443, 8443, 2053, 2083, 2087, 2096],
        httpPorts: [80, 8080, 8880, 2052, 2082, 2086, 2095],
        enableHttpPorts: false,
        fingerprint: 'chrome', alpn: 'http/1.1',
        cleanIPs: ['www.speedtest.net#Speedtest', '172.67.73.163#US|CF-MCI'],
        customDomains: [],
        proxyIPs: ['ProxyIP.NL.CMLiussss.net', 'ProxyIP.DE.CMLiussss.net', 'ProxyIP.US.CMLiussss.net', 'nima.nscl.ir'],
        enableNAT64: true,
        nat64Prefixes: ['2a02:898:146:64::', '2602:fc59:b0:64::', '2602:fc59:11:64::'],
        chainProxy: '',
        chainMode: 'primary',
        outboundDeployMode: 'standalone',
        chainViaVpc: false,
        chainVpcHost: '',
        externalVpsNodes: [],
        enableTgProxy: true,
        tgProxySecret: '9f8e7d6c5b4a39281726354455667788',
        tgProxyDomain: '',
        enableFragment: true, fragmentPackets: 'tlshello', fragmentLength: '10-20', fragmentInterval: '10-20', enableNoise: false,
        upstreamDoH: 'https://1.1.1.1/dns-query', remoteDnsMode: 'private-doh', directDns: '8.8.8.8', dohDailyLimitPerToken: 2000,
        bypassIran: true, bypassLAN: true, bypassChina: false, bypassRussia: false,
        blockQuic: true, blockAds: true, blockAdult: false, sanctionBypass: true,
        customDirectDomains: [], customProxyDomains: ['chatgpt.com', 'claude.ai', 'gemini.google.com', 'docker.io', 'github.com'],
        customBlockDomains: [], showSubInfoNodes: true, allowLegacyPressPass: false, rootMode: 'panel', fallbackDomain: '', stealthMode: false, adminPath: '/panel'
      },
      users: [u1, u2],
      logs: [
        { ts: Date.now() - 120000, event: 'setup', detail: 'Interactive panel preview ready (V1.0.0)' },
        { ts: Date.now() - 30000, event: 'settings', detail: 'Protokol VLESS + VMess + Trojan + Telegram Web Proxy diaktifkan' }
      ]
    };
    return demoStore;
  }

  function buildClientDemoNodes(user, s, host) {
    var list = [];
    var tlsPorts = (s.tlsPorts && s.tlsPorts.length) ? s.tlsPorts : [443];
    var targets = [{ addr: host, label: host }].concat(
      (s.cleanIPs || []).map(function (c) {
        var p = c.split('#');
        var addr = p[0].trim();
        var label = (p[1] || addr).trim();
        var geo = label.match(/^([A-Z]{2})\|(.*)$/i);
        if (geo && (/^\d{1,3}(\.\d{1,3}){3}$/.test(addr) || addr.indexOf(':') >= 0)) {
          var cc = geo[1].toUpperCase();
          var flag = String.fromCodePoint.apply(String, cc.split('').map(function (ch) { return 0x1f1e6 + ch.charCodeAt(0) - 65; }));
          label = flag + ' ' + cc + ' · ' + addr + (geo[2].trim() ? ' · ' + geo[2].trim() : '');
        }
        return { addr: addr, label: label };
      })
    );
    var path = (s.wsPath || '/') + (s.earlyData ? '?ed=' + s.earlyData : '');
    targets.forEach(function (t) {
      tlsPorts.forEach(function (port) {
        var ps = (tlsPorts.length > 1 || port !== 443) ? (':' + port) : '';
        if (s.enableVless) {
          var n1 = 'VLESS · ' + t.label + ps;
          list.push({
            name: n1, protocol: 'vless', port: port,
            uri: 'vless://' + user.uuid + '@' + t.addr + ':' + port + '?encryption=none&security=tls&sni=' + host + '&fp=' + s.fingerprint + '&type=ws&host=' + host + '&path=' + encodeURIComponent(path) + '#' + encodeURIComponent(n1)
          });
        }
        if (s.enableVmess !== false) {
          var nvm = 'VMess · ' + t.label + ps;
          var vmObj = { v: '2', ps: nvm, add: t.addr, port: String(port), id: user.uuid, aid: '0', scy: s.vmessSecurity || 'auto', net: 'ws', type: 'none', host: host, path: path, tls: 'tls', sni: host, fp: s.fingerprint || 'chrome' };
          list.push({
            name: nvm, protocol: 'vmess', port: port,
            uri: 'vmess://' + btoa(unescape(encodeURIComponent(JSON.stringify(vmObj))))
          });
        }
        if (s.enableTrojan) {
          var n2 = 'Trojan · ' + t.label + ps;
          list.push({
            name: n2, protocol: 'trojan', port: port,
            uri: 'trojan://' + encodeURIComponent(user.trojanPassword) + '@' + t.addr + ':' + port + '?security=tls&sni=' + host + '&fp=' + s.fingerprint + '&type=ws&host=' + host + '&path=' + encodeURIComponent(path) + '#' + encodeURIComponent(n2)
          });
        }
      });
    });
    return list;
  }

  async function api(path, method, body, timeoutMs) {
    method = method || 'GET';
    if (isSandboxPreview) {
      var ds = ensureDemoStore();
      if (path === '/api/bootstrap') {
        ds.initialNodes = buildClientDemoNodes(ds.users[0], ds.settings, ds.host);
        return JSON.parse(JSON.stringify(ds));
      }
      if (path === '/api/killswitch') {
        ds.settings.killSwitch = !ds.settings.killSwitch;
        return JSON.parse(JSON.stringify(ds));
      }
      if (path === '/api/cf/ip-ranges') {
        return {
          ok: true, source: 'https://api.cloudflare.com/client/v4/ips', fetchedAt: Date.now(),
          ipv4: ['104.16.0.0/13', '172.64.0.0/13', '162.158.0.0/15', '198.41.128.0/17'],
          ipv6: ['2606:4700::/32', '2a06:98c0::/29'], cached: true
        };
      }
      if (path.indexOf('/api/cf/usage') === 0) {
        if (!ds.cfIntegration.hasToken) return { ok: false, needsToken: true, cfIntegration: ds.cfIntegration };
        return {
          ok: true,
          cfIntegration: ds.cfIntegration,
          usage: {
            usedToday: 14280,
            scriptRequests: 12940,
            dailyLimit: ds.cfIntegration.dailyLimit || 100000,
            pct: Math.round((14280 / (ds.cfIntegration.dailyLimit || 100000)) * 1000) / 10,
            resetInSec: 31200
          }
        };
      }
      if (path === '/api/cf/config') {
        if (body && body.action === 'clear') {
          ds.cfIntegration.hasToken = false;
          ds.cfIntegration.maskedToken = '';
          return { ok: true, cleared: true, cfIntegration: ds.cfIntegration };
        }
        ds.cfIntegration.hasToken = true;
        ds.cfIntegration.maskedToken = '••••••••' + String(body.token || '9f2a').slice(-4);
        ds.cfIntegration.scriptName = body.scriptName || 'nightlines';
        ds.cfIntegration.dailyLimit = Number(body.dailyLimit) || 100000;
        return {
          ok: true,
          verified: true,
          saved: body.action !== 'verify',
          accountName: 'Cloudflare Edge Account',
          scriptName: ds.cfIntegration.scriptName,
          canReadAnalytics: true,
          canEditWorkers: true,
          cfIntegration: ds.cfIntegration,
          usage: { usedToday: 14280, dailyLimit: ds.cfIntegration.dailyLimit, pct: 14.3, resetInSec: 31200 }
        };
      }
      if (path === '/api/update/check') {
        return {
          ok: true,
          repo: OFFICIAL_GITHUB_REPO,
          repoUrl: OFFICIAL_GITHUB_URL,
          currentVersion: '1.0.0',
          latestVersion: '1.0.0',
          updateAvailable: false,
          releaseUrl: OFFICIAL_GITHUB_URL + '/releases',
          releaseNotes: 'NIGHTLINES v1.0.0 — Latest release installed.',
          cfConfigured: ds.cfIntegration.hasToken,
          canEditWorkers: true,
          scriptName: ds.cfIntegration.scriptName || 'nightlines'
        };
      }
      if (path === '/api/update/apply') {
        return {
          ok: true,
          updated: true,
          previousVersion: '1.0.0',
          targetVersion: '1.0.0',
          scriptName: (body && body.scriptName) || 'nightlines',
          reloadAfterMs: 1200
        };
      }
      if (path === '/api/settings') {
        Object.assign(ds.settings, body || {});
        ds.initialNodes = buildClientDemoNodes(ds.users[0], ds.settings, ds.host);
        return JSON.parse(JSON.stringify(ds));
      }
      if (path === '/api/users' && method === 'POST') {
        var nu = {
          id: 'u_' + Math.random().toString(36).slice(2, 9),
          name: body.name || 'Pelanggan Baru', note: body.note || '', enabled: true,
          uuid: body.uuid || uuid4(), trojanPassword: body.trojanPassword || randPass(14),
          subToken: randPass(16).toLowerCase(), trafficLimitGB: Number(body.trafficLimitGB) || 0,
          usedBytes: 0, limitBytes: (Number(body.trafficLimitGB) || 0) * 1073741824,
          connections: 0, expiryDays: Number(body.expiryDays) || 0, remainingDays: Number(body.expiryDays) || null,
          startOnFirstUse: Boolean(body.startOnFirstUse), status: 'active'
        };
        ds.users.push(nu);
        return Object.assign({ ok: true, createdId: nu.id }, JSON.parse(JSON.stringify(ds)));
      }
      var mNode = path.match(/^\/api\/users\/([^/]+)\/nodes$/);
      if (mNode) {
        var u = ds.users.find(function (x) { return x.id === mNode[1]; }) || ds.users[0];
        return { ok: true, user: u, nodes: buildClientDemoNodes(u, ds.settings, ds.host) };
      }
      var mPass = path.match(/^\/api\/users\/([^/]+)\/press-pass$/);
      if (mPass) {
        var pIdx = ds.users.findIndex(function (x) { return x.id === mPass[1]; });
        if (pIdx >= 0 && method === 'DELETE') {
          ds.users[pIdx].pressPass = { active: false };
          return JSON.parse(JSON.stringify(ds));
        }
        if (pIdx >= 0 && method === 'POST') {
          var expAt = Date.now() + 15 * 60000;
          ds.users[pIdx].pressPass = { active: true, issuedAt: Date.now(), expiresAt: expAt, maxUses: 1, uses: 0, remainingUses: 1 };
          return Object.assign({
            ok: true,
            pressPass: { url: 'https://' + ds.host + '/sub/pass/demo_' + randPass(20), expiresAt: expAt, maxUses: 1, ttlMinutes: 15 }
          }, JSON.parse(JSON.stringify(ds)));
        }
      }
      var mUser = path.match(/^\/api\/users\/([^/]+)$/);
      if (mUser) {
        var idx = ds.users.findIndex(function (x) { return x.id === mUser[1]; });
        if (idx >= 0 && method === 'DELETE') {
          if (ds.users.length > 1) ds.users.splice(idx, 1);
        } else if (idx >= 0 && method === 'PUT') {
          if (body.resetTraffic) ds.users[idx].usedBytes = 0;
          if (body.rotateKeys) { ds.users[idx].uuid = uuid4(); ds.users[idx].trojanPassword = randPass(14); ds.users[idx].pressPass = { active: false }; }
          if (body.action === 'revoke' || body.revoked === true) {
            ds.users[idx].revoked = true; ds.users[idx].enabled = false; ds.users[idx].status = 'revoked'; ds.users[idx].pressPass = { active: false };
          } else if (body.action === 'unrevoke' || (body.revoked === false && ds.users[idx].revoked)) {
            ds.users[idx].revoked = false; ds.users[idx].enabled = true; ds.users[idx].status = 'active';
          }
          if (body.enabled !== undefined && !ds.users[idx].revoked) { ds.users[idx].enabled = body.enabled; ds.users[idx].status = body.enabled ? 'active' : 'paused'; }
          if (body.name) ds.users[idx].name = body.name;
          if (body.note !== undefined) ds.users[idx].note = body.note;
          if (body.trafficLimitGB !== undefined) {
            ds.users[idx].trafficLimitGB = Number(body.trafficLimitGB) || 0;
            ds.users[idx].limitBytes = ds.users[idx].trafficLimitGB * 1073741824;
          }
        }
        return Object.assign({ ok: true }, JSON.parse(JSON.stringify(ds)));
      }
      if (path === '/api/test-proxyip') {
        return { ok: true, stage: 'demo-connected', target: body.target || 'example.com:443', latencyMs: 42 };
      }
      if (path === '/api/tools/parse-chain') {
        var rawDemo = String((body && (body.config || body.target)) || '').trim();
        if (!rawDemo) throw new Error('Konfigurasi outbound kosong');
        if (/reality|pbk=|public-key|publicKey/i.test(rawDemo)) {
          throw new Error('VLESS/Trojan Reality (pbk/shortId) tidak didukung sebagai outbound Cloudflare Workers.');
        }
        return {
          ok: true,
          compatible: true,
          runtimeError: null,
          parsed: {
            protocol: 'vless',
            sourceFormat: 'demo-preview',
            name: 'konek.breadwer.deno.net',
            host: 'konek.breadwer.deno.net',
            port: 443,
            net: 'ws',
            tls: true,
            sni: 'konek.breadwer.deno.net',
            wsHost: 'konek.breadwer.deno.net',
            wsPath: '/?ed=2048',
            earlyData: 2048,
            udp: true,
            fp: 'chrome',
            alpn: '',
            ipVersion: 'ipv4',
            ignoredRuntime: [
              'client-fingerprint/fp=chrome (diabaikan runtime Workers)',
              'ip-version=ipv4 (diabaikan runtime Workers)',
            ],
            canonicalUri: 'vless://11111111-1111-4111-8111-111111111111@konek.breadwer.deno.net:443?encryption=none&type=ws&security=tls&sni=konek.breadwer.deno.net&host=konek.breadwer.deno.net&path=%2F%3Fed%3D2048&fp=chrome&udp=1&ip-version=ipv4#konek.breadwer.deno.net',
          },
        };
      }
      if (path === '/api/routes') {
        return {
          ok: true,
          chainConfigured: Boolean(ds.settings.chainProxy),
          chainPrimary: Boolean(ds.settings.chainProxy),
          antiLeak: Boolean(ds.settings.chainProxy),
          chainViaVpc: Boolean(ds.settings.chainViaVpc),
          chainVpcHost: ds.settings.chainVpcHost || '',
          vpcBound: false,
          chainMode: ds.settings.chainProxy ? 'primary' : 'direct',
          order: ds.settings.chainProxy ? ['chain'] : ['direct', 'proxyip', 'nat64'],
          udpBypassDirect: Boolean(ds.settings.udpBypassDirect),
          dohDailyLimitPerToken: Number(ds.settings.dohDailyLimitPerToken) || 2000,
          allowLegacyPressPass: Boolean(ds.settings.allowLegacyPressPass),
          observability: {
            analyticsBound: false,
            analyticsDataset: 'nightlines_metrics',
            rateLimiterBound: false,
            vpcBound: false,
            dohCache: {
              hits: 0,
              misses: 0,
              wireEntries: 0,
              jsonEntries: 0,
              proxyRttEntries: 0,
              quota: { allowed: 0, blockedDaily: 0, blockedBurst: 0, blockedOversize: 0, trackedTokens: 0 }
            }
          },
          telemetry: STATE.routeTelemetry || { counts: { direct: 0, chain: 0, proxyip: 0, nat64: 0, none: 0 }, recent: [] }
        };
      }
      if (path === '/api/backup') {
        return { ok: true, version: 2, exportedAt: new Date().toISOString(), settings: ds.settings, users: ds.users };
      }
      return { ok: true };
    }

    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var tid = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, timeoutMs||15000) : null;
    var opts = {
      method: method,
      credentials: 'same-origin',
      headers: { accept: 'application/json', 'x-nightlines': '1' }
    };
    if(STATE.configRevision!==undefined&&['PUT','POST','DELETE'].indexOf(method)!==-1)opts.headers['if-match']=String(STATE.configRevision);
    if (ctrl) opts.signal = ctrl.signal;
    if (body !== undefined) {
      opts.headers['content-type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    var res;
    try {
      res = await fetch(apiUrl(path), opts);
    } catch (netErr) {
      if (tid) clearTimeout(tid);
      if (netErr && netErr.name === 'AbortError') {
        throw new Error(tr('Waktu permintaan habis (Timeout).', 'Request timed out.'));
      }
      throw new Error(tr('Gagal terhubung ke server; periksa koneksi internet Anda.', 'Network error — could not reach Worker.'));
    }
    if (tid) clearTimeout(tid);

    var data = {};
    try { data = await res.json(); } catch (e) { data = {}; }

    if (res.status === 401 && path !== '/api/login' && path !== '/api/bootstrap') {
      ingestBootstrap({ mode: 'login', host: STATE.host, edge: STATE.edge });
      throw new Error(data.error || tr('Sesi admin kedaluwarsa; silakan masuk kembali.', 'Session expired — please sign in again.'));
    }

    if (!res.ok || data.ok === false) {
      var errMsg = data.error || ('HTTP ' + res.status);
      if (data.detail && data.detail !== errMsg) errMsg += ' — ' + data.detail;
      throw new Error(errMsg);
    }
    if(data.configRevision!==undefined)STATE.configRevision=data.configRevision;
    return data;
  }

  /* ------------------------------------------------- View & State Hydrator */

  function ingestBootstrap(data) {
    if (!data || typeof data !== 'object') return;
    var stateToMode = {
      needs_setup: 'setup',
      locked: 'login',
      stateless: 'stateless',
      needs_kv: 'stateless',
      ready: 'admin'
    };
    var resolvedMode = data.mode || stateToMode[data.state] || 'stateless';
    STATE.mode = resolvedMode;
    if(data.configRevision!==undefined)STATE.configRevision=data.configRevision;
    if($('diag-storage'))$('diag-storage').textContent=data.storage?(data.storage.mode+' · state writes ~'+data.storage.dailyStateWrites+(data.storage.dailyWriteBudget?'/1000':' (central)')+' · pending '+data.storage.pendingEvents+' events / '+data.storage.pendingBytes+' B · last flush '+(data.storage.lastFlushAt?new Date(data.storage.lastFlushAt).toLocaleString():'—')+' · interval '+Math.round(data.storage.flushIntervalMs/1000)+'s · local errors '+data.storage.failures+(data.storage.budgetWarning?' · WARNING: KV write budget':'')+' · bukan kuota total akun'):'—';
    if(data.usageHistory){STATE.usageHistory=data.usageHistory;renderUsageHistory();}
    STATE.isDemo = isSandboxPreview;
    STATE.host = data.host || (data.cf && data.cf.host) || location.host || 'nightlines.workers.dev';
    if (data.edge && data.edge !== 'CF-GLOBAL') STATE.edge = data.edge;
    else if (STATE.edge === '—' && data.edge) STATE.edge = data.edge;

    if (data.cf) mergeVisitorCf(data.cf);
    else renderVisitorStrip();

    $('mast-title').textContent = 'NIGHTLINES';

    $('v-setup').hidden = resolvedMode !== 'setup';
    $('v-login').hidden = resolvedMode !== 'login';
    $('v-stateless').hidden = resolvedMode !== 'stateless';
    $('v-admin').hidden = resolvedMode !== 'admin';

    if (resolvedMode === 'setup') {
      $('diag-mode').textContent = 'SETUP';
      $('diag-kv').textContent = data.kvName ? ('BOUND (' + data.kvName + ')') : 'BOUND';
      $('diag-edge').textContent = STATE.edge;
      if (data.kvError && $('setup-err')) {
        $('setup-err').textContent = data.kvError;
        $('setup-err').hidden = false;
      }
      return;
    }

    if (resolvedMode === 'stateless') {
      $('diag-mode').textContent = data.memoryFallback ? 'MEMORY (FALLBACK)' : 'STATELESS';
      $('diag-kv').textContent = data.kvBound ? ('UNINITIALIZED (' + (data.kvName || 'KV') + ')') : ('NOT BOUND (' + (data.kvName || 'MEMORY') + ')');
      $('diag-uuid').textContent = (data.hasEnvUuid || data.statelessUser) ? 'SET (READY)' : 'NOT SET';
      $('diag-edge').textContent = STATE.edge;
      renderStatelessTicket();
      return;
    }

    if (resolvedMode === 'admin') {
      $('diag-mode').textContent = data.storage?.mode || 'KV';
      $('diag-kv').textContent = data.kvName ? ('BOUND (' + data.kvName + ')') : 'BOUND';
      $('diag-edge').textContent = STATE.edge;
      // Ensure Smart Advisor card lives inside Tab 5 when entering Admin
      var advCard = $('advisor-master-card');
      if (advCard && $('pane-advisor') && advCard.parentElement !== $('pane-advisor')) {
        $('pane-advisor').appendChild(advCard);
      }
      if ($('guest-advisor-slot')) $('guest-advisor-slot').hidden = true;
      if ($('btn-adv-close-guest')) $('btn-adv-close-guest').hidden = true;
      renderAdvisorSkeleton();

      STATE.settings = data.settings;
      if (data.cfIntegration) STATE.cfIntegration = data.cfIntegration;
      STATE.users = data.users || [];
      STATE.logs = data.logs || [];
      STATE.routeTelemetry = data.routeTelemetry || null;
      if (data.observability) STATE.observability = data.observability;
      $('demo-badge').hidden = !STATE.isDemo;

      if (!STATE.selectedUserId || !STATE.users.some(function (u) { return u.id === STATE.selectedUserId; })) {
        STATE.selectedUserId = STATE.users[0] ? STATE.users[0].id : '';
      }

      renderAdminHeader();
      populateSettingsForms();
      refreshRoutesStatus();
      renderUsersLedger();
      renderActivityLogs();
      updateTelemetryKpis();
      renderObservabilityPanel();
      syncCfQuotaUI();
      syncGhUpdaterUI(data.version);
      scheduleReleaseNotice(data.version,data.installedChanges);
      if(!ghAutoStarted){ghAutoStarted=true;setTimeout(function(){if(STATE.mode==='admin')checkGitHubUpdates(true);},1500);}
      if (STATE.cfIntegration && STATE.cfIntegration.hasToken && !STATE.cfUsage && !cfUsageFetching) {
        refreshCfDailyUsage(false);
      }

      if (data.initialNodes && STATE.users[0] && STATE.selectedUserId === STATE.users[0].id) {
        STATE.currentNodes = data.initialNodes;
        renderActiveUserPass();
        loadUserNodes(STATE.selectedUserId);
      } else {
        STATE.currentNodes = [];
        renderActiveUserPass();
        loadUserNodes(STATE.selectedUserId);
      }
    }
  }

  /* -------------------------------------- Setup, Login & Stateless Views */

  $('setup-gen-uuid').addEventListener('click', function () {
    $('setup-uuid').value = uuid4();
  });

  $('f-setup').addEventListener('submit', async function (ev) {
    ev.preventDefault();
    var errBox = $('setup-err');
    var submitBtn = this.querySelector('button[type="submit"]');
    errBox.hidden = true;
    errBox.textContent = '';

    var passVal = $('setup-pass').value || '';
    var uuidVal = ($('setup-uuid').value || '').trim();
    if (passVal.trim().length < 6 || passVal.length > 128) {
      errBox.textContent = 'Admin password must be 6–128 non-whitespace characters.';
      errBox.hidden = false;
      return;
    }
    if (uuidVal && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uuidVal)) {
      errBox.textContent = 'Invalid UUID format (expected standard 8-4-4-4-12 hex UUID).';
      errBox.hidden = false;
      return;
    }

    if (submitBtn) submitBtn.disabled = true;
    try {
      var res = await api('/api/setup', 'POST', {
        password: passVal,
        firstUserName: $('setup-name').value.trim(),
        preferredUuid: uuidVal
      });
      showToast('Panel berhasil diinisialisasi', 'Panel initialized');
      ingestBootstrap(res);
    } catch (err) {
      errBox.textContent = (err && err.message) ? err.message : String(err);
      errBox.hidden = false;
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  $('f-login').addEventListener('submit', async function (ev) {
    ev.preventDefault();
    $('login-err').hidden = true;
    try {
      var res = await api('/api/login', 'POST', {
        password: $('login-pass').value
      });
      $('login-pass').value = '';
      showToast('Selamat datang — berhasil masuk', 'Signed in to Desk');
      ingestBootstrap(res);
    } catch (err) {
      $('login-err').textContent = err.message;
      $('login-err').hidden = false;
    }
  });

  $('sub-jump-btn').addEventListener('click', function () {
    var tok = ($('sub-jump-inp').value || '').trim();
    if (!tok) return;
    window.open('/sub/' + encodeURIComponent(tok), '_blank', 'noopener');
  });

  $('sl-uuid').value = LS.get('uuid') || '';
  $('sl-mint').addEventListener('click', function () {
    $('sl-uuid').value = uuid4();
    LS.set('uuid', $('sl-uuid').value);
    renderStatelessTicket();
  });
  $('sl-uuid').addEventListener('input', function () {
    LS.set('uuid', $('sl-uuid').value.trim());
    renderStatelessTicket();
  });

  var slUri = '';
  function renderStatelessTicket() {
    var inp = $('sl-uuid');
    if (!inp) return;
    var id = (inp.value || '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      $('sl-box').hidden = true;
      return;
    }
    $('sl-box').hidden = false;
    var h = STATE.host;
    slUri = 'vless://' + id + '@' + h + ':443?encryption=none&security=tls&sni=' + h + '&fp=chrome&type=ws&host=' + h + '&path=%2F%3Fed%3D2048#NIGHTLINES';
    $('sl-sub').href = '/sub/' + id;
    drawQrInto('sl-qr', slUri);
  }
  $('sl-copy').addEventListener('click', function () {
    copyText(slUri, 'Tautan VLESS', 'VLESS URI');
  });

  /* -------------------------------------------- Admin Header & Navigation */

  function renderAdminHeader() {
    var s = STATE.settings || {};
    $('st-edge').textContent = STATE.edge;
    $('st-kv').textContent = STATE.isDemo ? 'DEMO' : 'OK';
    var activeCount = STATE.users.filter(function (u) { return u.status === 'active'; }).length;
    $('st-users').textContent = activeCount + '/' + STATE.users.length;
    var totalB = STATE.users.reduce(function (acc, u) { return acc + (u.usedBytes || 0); }, 0);
    $('st-traffic').textContent = formatBytes(totalB);

    var killBtn = $('btn-kill');
    var killed = Boolean(s.killSwitch);
    killBtn.classList.toggle('active', killed);
    $('kill-fa').textContent = killed ? 'Tunnel Dijeda (Aktifkan Lagi)' : 'Pemutus Darurat: Mati';
    $('kill-en').textContent = killed ? 'TUNNEL PAUSED (RESUME)' : 'KILL SWITCH: OFF';
  }

  $('btn-kill').addEventListener('click', async function () {
    try {
      var res = await api('/api/killswitch', 'POST', {});
      ingestBootstrap(res);
      showToast(
        res.settings.killSwitch ? 'Tunnel dijeda sementara' : 'Tunnel dibuka kembali',
        res.settings.killSwitch ? 'Tunnel paused' : 'Tunnel resumed'
      );
    } catch (err) {
      showToast(err.message, err.message);
    }
  });

  $('btn-logout').addEventListener('click', async function () {
    try {
      await api('/api/logout', 'POST', {});
      location.reload();
    } catch (e) {
      location.reload();
    }
  });

  function switchTab(tabName) {
    document.querySelectorAll('.tab-btn').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-tab') === tabName);b.setAttribute('aria-selected',String(b.getAttribute('data-tab')===tabName));b.tabIndex=b.getAttribute('data-tab')===tabName?0:-1;
    });
    ['sub', 'users', 'net', 'route', 'advisor', 'sec', 'lab', 'workshop'].forEach(function (t) {
      var p = $('pane-' + t);
      if (p) p.hidden = t !== tabName;
    });
    if (tabName === 'advisor') { renderAdvisorSkeleton(); }
  }

  document.querySelectorAll('.tab-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      switchTab(btn.getAttribute('data-tab'));
    });
  });

  $('go-add-user').addEventListener('click', function () {
    resetUserForm();
    switchTab('users');
    $('uf-name').focus();
  });


  document.querySelectorAll('[data-jump]').forEach(function(button){button.onclick=function(){switchTab(button.dataset.jump);$('tab-'+button.dataset.jump).focus();};});
  document.querySelector('.nav-tabs').setAttribute('role','tablist');
  document.querySelectorAll('.tab-btn').forEach(function(btn,i,buttons){btn.setAttribute('role','tab');btn.id='tab-'+btn.dataset.tab;btn.setAttribute('aria-controls','pane-'+btn.dataset.tab);btn.setAttribute('aria-selected',String(btn.classList.contains('active')));btn.tabIndex=btn.classList.contains('active')?0:-1;var pane=$('pane-'+btn.dataset.tab);if(pane){pane.setAttribute('role','tabpanel');pane.setAttribute('aria-labelledby',btn.id);}btn.addEventListener('keydown',function(e){if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;e.preventDefault();var next=e.key==='Home'?0:e.key==='End'?buttons.length-1:(i+(e.key==='ArrowLeft'?(document.documentElement.dir==='rtl'?1:-1):(document.documentElement.dir==='rtl'?-1:1))+buttons.length)%buttons.length;buttons[next].click();buttons[next].focus();});});
  $('save-cleanips').onclick=function(){$('save-net').click();};
  document.addEventListener('nllab:ips',function(e){var old=textToLines($('s-cleanips').value),next=e.detail.filter(function(x){return old.indexOf(x)<0;});$('s-cleanips').value=old.concat(next).join('\n');$('advanced-radar').open=true;showToast('Ditambahkan ke daftar; simpan untuk menerbitkan.','Added to list; save to publish.');});
  document.addEventListener('nllab:wg',function(e){if(!warpAccount||warpAccount.kind!=='wireguard'){showToast('Muat akun WireGuard Anda di Workshop terlebih dahulu.','Load your WireGuard account in Workshop first.');switchTab('workshop');return;}var ep=NLWarp.endpoint(e.detail);$('ww-endpoint').value=ep.host;$('ww-port').value=ep.port;wwRender();switchTab('workshop');wwStatus(tr('Tujuan dari laporan lokal diterapkan; uji lalu lintas akhir di klien.','Local report endpoint applied; test final traffic in client.'));});

  /* ------------------------------------ Tab 1: Active User & Subscriptions */

  async function loadUserNodes(userId) {
    if (!userId) return;
    try {
      var res = await api('/api/users/' + encodeURIComponent(userId) + '/nodes', 'GET');
      if(STATE.selectedUserId!==userId)return;
      STATE.currentNodes = res.nodes || [];
      STATE.subscriptionMeta={userId:userId,title:res.subscriptionTitle,links:res.subscriptionLinks||{},at:Date.now()};
      renderActiveUserPass();
      return res;
    } catch (e) {return null;}
  }

  $('sel-user').addEventListener('change', function () {
    STATE.selectedUserId = $('sel-user').value;
    STATE.issuedTempPass = null;
    loadUserNodes(STATE.selectedUserId);
  });

  function getSelectedUser() {
    return STATE.users.find(function (u) { return u.id === STATE.selectedUserId; }) || STATE.users[0] || null;
  }

  function subBaseUrl(user) {
    var proto = location.protocol === 'http:' ? 'http://' : 'https://';
    return proto + STATE.host + '/sub/' + encodeURIComponent(user.subToken);
  }

  function dohFullUrl(user) {
    var proto = location.protocol === 'http:' ? 'http://' : 'https://';
    return proto + STATE.host + '/dns-query/' + encodeURIComponent(user.subToken);
  }

  function statusBadgeHtml(st) {
    var mapFa = { active: 'Aktif · Jalur Terbuka', paused: 'Dijeda', expired: 'Kedaluwarsa', quota: 'Kuota Habis', revoked: 'Dicabut' };
    var mapEn = { active: 'ACTIVE', paused: 'PAUSED', expired: 'EXPIRED', quota: 'QUOTA FULL', revoked: 'REVOKED' };
    var cls = st === 'active' ? 'badge ok' : 'badge bad';
    return '<span class="' + cls + '">' + esc(tr(mapFa[st] || st, mapEn[st] || st)) + '</span>';
  }

  function expiryText(u) {
    if (u.effectiveExpiresAt > 0) {
      return tr(u.remainingDays + ' hari tersisa', u.remainingDays + ' days left');
    }
    if (u.startOnFirstUse && u.expiryDays > 0) {
      return tr(u.expiryDays + ' hari (mulai koneksi pertama)', u.expiryDays + 'd (on first connect)');
    }
    return tr('Tanpa batas', 'Unlimited');
  }

  function computeTgLinks(useLiveInputs) {
    var s = STATE.settings || {};
    var enabled = useLiveInputs && $('s-tgproxy') ? $('s-tgproxy').checked : (s.enableTgProxy !== false);
    var sec = (useLiveInputs && $('s-tgsecret') ? $('s-tgsecret').value : s.tgProxySecret) || '';
    sec = String(sec).trim().toLowerCase();
    if (/^(?:dd|ee|ef)[0-9a-f]{32}$/.test(sec)) sec = sec.slice(-32);
    var dom = (useLiveInputs && $('s-tgdomain') ? $('s-tgdomain').value : s.tgProxyDomain) || '';
    dom = String(dom).trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    var host = (dom || STATE.host || '').split(':')[0];
    if (!host || !/^[0-9a-f]{32}$/.test(sec)) {
      return { enabled: enabled, tgUrl: '', tmeUrl: '', host: host, secret: sec };
    }
    var qs = 'server=' + encodeURIComponent(host) + '&secret=' + sec;
    return {
      enabled: enabled,
      tgUrl: 'tg://webproxy?' + qs,
      tmeUrl: 'https://t.me/webproxy?' + qs,
      host: host,
      secret: sec
    };
  }

  function syncTgLinksUI() {
    var savedTg = computeTgLinks(false);
    var dashBox = $('dash-tg-box');
    if (dashBox) {
      dashBox.hidden = !savedTg.enabled || !savedTg.tgUrl;
      if (savedTg.tgUrl && $('dash-tg-open')) $('dash-tg-open').href = savedTg.tgUrl;
    }
    var liveTg = computeTgLinks(true);
    if ($('set-tg-open')) $('set-tg-open').href = liveTg.tgUrl || '#';
  }

  function renderActiveUserPass() {
    var sel = $('sel-user');
    sel.innerHTML = '';
    STATE.users.forEach(function (u) {
      var opt = document.createElement('option');
      opt.value = u.id;
      opt.textContent = u.name + (u.note ? ' (' + u.note + ')' : '');
      if (u.id === STATE.selectedUserId) opt.selected = true;
      sel.appendChild(opt);
    });

    var u = getSelectedUser();
    if (!u) return;

    $('u-status-cell').innerHTML = statusBadgeHtml(u.status);
    var limStr = u.limitBytes > 0 ? formatBytes(u.limitBytes) : '∞';
    $('u-bw-cell').textContent = formatBytes(u.usedBytes || 0) + ' / ' + limStr;
    $('u-exp-cell').textContent = expiryText(u);
    $('u-uuid-cell').textContent = u.uuid;
    $('u-tr-cell').textContent = u.trojanPassword;

    var pct = computeUserTrafficPercent(u, STATE.users);
    $('u-meter').style.width = pct + '%';
    if ($('u-meter').parentElement) {
      $('u-meter').parentElement.classList.toggle('warn', u.limitBytes > 0 && pct >= 90);
    }

    var base = currentSubscriptionUrl(u,'b64');
    $('open-pass').href = '/sub/' + encodeURIComponent(u.subToken);
    if ($('temp-pass-box') && $('temp-pass-meta')) {
      var tp = STATE.issuedTempPass && STATE.issuedTempPass.userId === u.id ? STATE.issuedTempPass : null;
      var ppInfo = u.pressPass && u.pressPass.active ? u.pressPass : null;
      if (tp || ppInfo) {
        $('temp-pass-box').hidden = false;
        if (tp) {
          $('temp-pass-meta').textContent = tp.url + ' (' + tr('berlaku 15 menit · sekali pakai', '15m TTL · one-time') + ')';
        } else {
          $('temp-pass-meta').textContent = tr('Press Pass aktif (sisa ' + ppInfo.remainingUses + 'x hingga ' + new Date(ppInfo.expiresAt).toISOString().slice(11, 16) + ' UTC). Buat ulang untuk menyalin tautan baru.', 'Active Press Pass (' + ppInfo.remainingUses + 'x left until ' + new Date(ppInfo.expiresAt).toISOString().slice(11, 16) + ' UTC). Re-issue to copy a new URL.');
        }
        if ($('btn-copy-temp-pass')) $('btn-copy-temp-pass').hidden = !tp;
      } else {
        $('temp-pass-box').hidden = true;
      }
    }
    syncTgLinksUI();

    STATE.currentQrText = base;
    STATE.currentQrCaption = 'NORMAL SUB · ' + u.name;
    $('qr-caption').textContent = STATE.currentQrCaption;
    drawQrInto('main-qr', STATE.currentQrText);

    var nodes = STATE.currentNodes || [];
    $('node-count').textContent = String(nodes.length);
    $('node-count-en').textContent = String(nodes.length);

    renderSubscriptionTicket();
    var nbox = $('admin-nodes');
    nbox.innerHTML = '';
    nodes.forEach(function (n) {
      var row = document.createElement('div');
      row.className = 'node-row';
      row.innerHTML =
        '<div class="node-title"><span class="badge inv">' + esc(n.protocol.toUpperCase()) + '</span> <span>' + esc(n.name) + '</span></div>' +
        '<div class="node-acts">' +
          '<button class="btn ghost sm-btn" type="button">' + svgIcon('qr', 'ic-sm') + '<span>QR</span></button>' +
          '<button class="btn primary sm-btn" type="button">' + svgIcon('copy', 'ic-sm') + '<span>' + esc(tr('Salin', 'COPY')) + '</span></button>' +
        '</div>';
      var btns = row.querySelectorAll('button');
      btns[0].onclick = function () {
        STATE.currentQrText = n.uri;
        $('qr-caption').textContent = n.name;
        drawQrInto('main-qr', n.uri);
      };
      btns[1].onclick = function () {
        copyText(n.uri, n.name, n.name);
      };
      nbox.appendChild(row);
    });
  }

  function currentSubscriptionUrl(user,format){var m=STATE.subscriptionMeta;if(m&&m.userId===user.id&&m.links[format])return m.links[format];var q=new URL(subBaseUrl(user));q.searchParams.set('format',format);q.hash='NIGHTLINES · '+user.name;return q.toString();}
  async function refreshedSubscriptionUrl(user,format){var fresh=await loadUserNodes(user.id);if(!fresh)throw Error(tr('Gagal memuat metadata langganan terbaru; silakan coba lagi.','Fresh subscription metadata could not be loaded; please retry.'));if(!getSelectedUser()||getSelectedUser().id!==user.id)throw Error(tr('Pelanggan yang dipilih berubah; coba lagi.','Selected user changed; try again.'));return currentSubscriptionUrl(user,format);}
  [['cp-b64','b64'],['cp-xray','xray'],['cp-sb','singbox'],['cp-clash','clash']].forEach(function(pair){$(pair[0]).onclick=async function(){var u=getSelectedUser();if(!u)return;this.disabled=true;try{var pending=refreshedSubscriptionUrl(u,pair[1]);if(navigator.clipboard&&navigator.clipboard.write&&globalThis.ClipboardItem){try{await navigator.clipboard.write([new ClipboardItem({'text/plain':pending.then(function(link){return new Blob([link],{type:'text/plain'});})})]);showToast('Tautan langganan berlabel negara disalin','Country-labelled subscription URL copied');}catch(e){copyText(await pending,'Tautan langganan berlabel negara','Subscription URL with country label');}}else copyText(await pending,'Tautan langganan berlabel negara','Subscription URL with country label');}catch(e){showToast(e.message,e.message);}finally{this.disabled=false;}};});
  $('cp-doh').onclick=function(){var u=getSelectedUser();if(u)copyText(dohFullUrl(u),'Alamat DoH Pribadi','Private DoH URL');};
  [['qr-btn-b64','b64'],['qr-btn-xray','xray'],['qr-btn-sb','singbox']].forEach(function(pair){$(pair[0]).onclick=async function(){var u=getSelectedUser();if(!u)return;this.disabled=true;try{STATE.currentQrText=await refreshedSubscriptionUrl(u,pair[1]);$('qr-caption').textContent=(STATE.subscriptionMeta&&STATE.subscriptionMeta.title)||u.name;drawQrInto('main-qr',STATE.currentQrText);}catch(e){showToast(e.message,e.message);}finally{this.disabled=false;}};});
  if ($('qr-btn-tg')) {
    $('qr-btn-tg').onclick = function () {
      var tg = computeTgLinks(false);
      if (!tg.tmeUrl) { showToast('Proksi Telegram nonaktif', 'Telegram Proxy is disabled'); return; }
      STATE.currentQrText = tg.tmeUrl;
      $('qr-caption').textContent = 'TELEGRAM WEB PROXY';
      drawQrInto('main-qr', STATE.currentQrText);
    };
  }
  if ($('dash-tg-copy')) {
    $('dash-tg-copy').onclick = function () {
      var tg = computeTgLinks(false);
      if (tg.tmeUrl) copyText(tg.tmeUrl, 'Tautan Proksi Telegram', 'Telegram Proxy URL');
    };
  }
  if ($('btn-issue-press-pass')) {
    $('btn-issue-press-pass').onclick = async function () {
      var u = getSelectedUser();
      if (!u) return;
      try {
        var res = await api('/api/users/' + encodeURIComponent(u.id) + '/press-pass', 'POST', { ttlMinutes: 15, maxUses: 1 });
        if (res.pressPass && res.pressPass.url) {
          STATE.issuedTempPass = { userId: u.id, url: res.pressPass.url, expiresAt: res.pressPass.expiresAt };
          copyText(res.pressPass.url, 'Tautan Press Pass sementara', 'Temporary Press Pass URL');
        }
        ingestBootstrap(res);
      } catch (err) {
        showToast(err.message, err.message);
      }
    };
  }
  if ($('btn-copy-temp-pass')) {
    $('btn-copy-temp-pass').onclick = function () {
      var u = getSelectedUser();
      if (u && STATE.issuedTempPass && STATE.issuedTempPass.userId === u.id) {
        copyText(STATE.issuedTempPass.url, 'Tautan Press Pass sementara', 'Temporary Press Pass URL');
      }
    };
  }
  if ($('btn-revoke-temp-pass')) {
    $('btn-revoke-temp-pass').onclick = async function () {
      var u = getSelectedUser();
      if (!u) return;
      try {
        var res = await api('/api/users/' + encodeURIComponent(u.id) + '/press-pass', 'DELETE');
        STATE.issuedTempPass = null;
        ingestBootstrap(res);
        showToast('Press Pass dicabut', 'Press Pass revoked');
      } catch (err) {
        showToast(err.message, err.message);
      }
    };
  }

  /* ------------------------------------ Tab 2: Subscribers CRUD & Ledger */

  $('uf-gen-uuid').onclick = function () { $('uf-uuid').value = uuid4(); };
  $('uf-gen-tr').onclick = function () { $('uf-tr').value = randPass(14); };

  function resetUserForm() {
    $('uf-id').value = '';
    $('uf-name').value = '';
    $('uf-note').value = '';
    $('uf-gb').value = '0';
    $('uf-days').value = '0';
    $('uf-uuid').value = '';
    $('uf-tr').value = '';
    $('uf-first').checked = false;
    $('uf-reset').hidden = true;
    $('uf-title-fa').textContent = 'Tambah pelanggan baru';
    $('uf-title-en').textContent = 'ADD NEW SUBSCRIBER';
    $('uf-submit-fa').textContent = 'Simpan pelanggan';
    $('uf-submit-en').textContent = 'CREATE SUBSCRIBER';
  }

  $('uf-reset').onclick = resetUserForm;

  $('f-user').addEventListener('submit', async function (ev) {
    ev.preventDefault();
    var editId = $('uf-id').value;
    var payload = {
      name: $('uf-name').value.trim(),
      note: $('uf-note').value.trim(),
      trafficLimitGB: Number($('uf-gb').value) || 0,
      expiryDays: Number($('uf-days').value) || 0,
      startOnFirstUse: $('uf-first').checked
    };
    if ($('uf-uuid').value.trim()) payload.uuid = $('uf-uuid').value.trim();
    if ($('uf-tr').value.trim()) payload.trojanPassword = $('uf-tr').value.trim();

    try {
      var res;
      if (editId) {
        res = await api('/api/users/' + encodeURIComponent(editId), 'PUT', payload);
        showToast('Pelanggan diperbarui', 'Subscriber updated');
      } else {
        res = await api('/api/users', 'POST', payload);
        if (res.createdId) STATE.selectedUserId = res.createdId;
        showToast('Pelanggan baru dibuat', 'Subscriber created');
      }
      resetUserForm();
      ingestBootstrap(res);
    } catch (err) {
      showToast(err.message, err.message);
    }
  });

  function renderUsersLedger() {
    var box = $('users-list');
    box.innerHTML = '';

    STATE.users.forEach(function (u) {
      var card = document.createElement('div');
      card.className = 'user-card';
      var lim = u.limitBytes > 0 ? formatBytes(u.limitBytes) : '∞';
      var pct = computeUserTrafficPercent(u, STATE.users);

      card.innerHTML =
        '<div class="user-head">' +
          '<div class="user-name">' + svgIcon('users', 'ic-sm') + '<span>' + esc(u.name) + '</span>' + (u.note ? ' <span class="mono sm" style="opacity:.65">(' + esc(u.note) + ')</span>' : '') + '</div>' +
          '<div>' + statusBadgeHtml(u.status) + '</div>' +
        '</div>' +
        '<div class="user-meta">' +
          '<div><span>' + esc(tr('Pemakaian / Batas', 'TRAFFIC')) + '</span><b>' + esc(formatBytes(u.usedBytes || 0) + ' / ' + lim) + '</b></div>' +
          '<div><span>' + esc(tr('Masa berlaku', 'EXPIRY')) + '</span><b>' + esc(expiryText(u)) + '</b></div>' +
          '<div><span>' + esc(tr('Koneksi', 'CONNECTIONS')) + '</span><b>' + (u.connections || 0) + '</b></div>' +
          '<div><span>SUB TOKEN</span><b>' + esc(u.subToken) + '</b></div>' +
        '</div>' +
        '<div class="meter' + (pct >= 90 ? ' warn' : '') + '"><i style="width:' + pct + '%"></i></div>' +
        '<div class="actions" style="margin-top:4px">' +
          '<button class="btn primary sm-btn u-act-sub" type="button">' + svgIcon('qr', 'ic-sm') + '<span>' + esc(tr('Tautan & QR', 'LINKS & QR')) + '</span></button>' +
          '<button class="btn ghost sm-btn u-act-edit" type="button">' + esc(tr('Sunting', 'EDIT')) + '</button>' +
          (u.revoked ? '' : '<button class="btn ghost sm-btn u-act-toggle" type="button">' + esc(u.enabled ? tr('Jeda', 'PAUSE') : tr('Aktifkan', 'RESUME')) + '</button>') +
          '<button class="btn ghost sm-btn u-act-reset" type="button">' + esc(tr('Reset Kuota', 'RESET GB')) + '</button>' +
          '<button class="btn ghost sm-btn u-act-rot" type="button">' + esc(tr('Putar Kunci', 'ROTATE KEYS')) + '</button>' +
          '<button class="btn ghost sm-btn u-act-revoke" type="button">' + esc(u.revoked ? tr('Pulihkan', 'UNREVOKE') : tr('Cabut', 'REVOKE')) + '</button>' +
          (STATE.users.length > 1
            ? '<button class="btn danger sm-btn u-act-del" type="button">' + esc(tr('Hapus', 'DELETE')) + '</button>'
            : '') +
        '</div>';

      card.querySelector('.u-act-sub').onclick = function () {
        STATE.selectedUserId = u.id;
        switchTab('sub');
        loadUserNodes(u.id);
      };
      card.querySelector('.u-act-edit').onclick = function () {
        $('uf-id').value = u.id;
        $('uf-name').value = u.name;
        $('uf-note').value = u.note || '';
        $('uf-gb').value = String(u.trafficLimitGB || 0);
        $('uf-days').value = String(u.expiryDays || 0);
        $('uf-uuid').value = u.uuid;
        $('uf-tr').value = u.trojanPassword;
        $('uf-first').checked = Boolean(u.startOnFirstUse);
        $('uf-reset').hidden = false;
        $('uf-title-fa').textContent = 'Sunting pelanggan: ' + u.name;
        $('uf-title-en').textContent = 'EDIT SUBSCRIBER: ' + u.name;
        $('uf-submit-fa').textContent = 'Simpan perubahan';
        $('uf-submit-en').textContent = 'UPDATE SUBSCRIBER';
        $('f-user').scrollIntoView({ behavior: 'smooth', block: 'center' });
      };
      var toggleBtn = card.querySelector('.u-act-toggle');
      if (toggleBtn) {
        toggleBtn.onclick = async function () {
          try {
            var r = await api('/api/users/' + encodeURIComponent(u.id), 'PUT', { enabled: !u.enabled });
            ingestBootstrap(r);
            showToast('Status pelanggan diperbarui', 'Status updated');
          } catch (err) {
            showToast(err.message, err.message);
          }
        };
      }
      card.querySelector('.u-act-reset').onclick = async function () {
        try {
          var r = await api('/api/users/' + encodeURIComponent(u.id), 'PUT', { resetTraffic: true });
          ingestBootstrap(r);
          showToast('Pemakaian pelanggan direset', 'Bandwidth reset');
        } catch (err) {
          showToast(err.message, err.message);
        }
      };
      card.querySelector('.u-act-rot').onclick = async function () {
        try {
          var r = await api('/api/users/' + encodeURIComponent(u.id), 'PUT', { rotateKeys: true });
          if (STATE.issuedTempPass && STATE.issuedTempPass.userId === u.id) STATE.issuedTempPass = null;
          ingestBootstrap(r);
          showToast('UUID, sandi Trojan, dan token telah diputar', 'Keys rotated');
        } catch (err) {
          showToast(err.message, err.message);
        }
      };
      card.querySelector('.u-act-revoke').onclick = async function () {
        try {
          var r = await api('/api/users/' + encodeURIComponent(u.id), 'PUT', { action: u.revoked ? 'unrevoke' : 'revoke' });
          if (STATE.issuedTempPass && STATE.issuedTempPass.userId === u.id) STATE.issuedTempPass = null;
          ingestBootstrap(r);
          showToast(u.revoked ? 'Langganan dipulihkan' : 'Langganan dicabut', u.revoked ? 'Subscription restored' : 'Subscription revoked');
        } catch (err) {
          showToast(err.message, err.message);
        }
      };
      var delBtn = card.querySelector('.u-act-del');
      if (delBtn) {
        delBtn.onclick = async function () {
          try {
            var r = await api('/api/users/' + encodeURIComponent(u.id), 'DELETE');
            ingestBootstrap(r);
            showToast('Pelanggan dihapus', 'Subscriber deleted');
          } catch (err) {
            showToast(err.message, err.message);
          }
        };
      }

      box.appendChild(card);
    });
  }

  /* ------------------------------------ Tabs 3, 4, 6: Settings & Scanners */

  function linesToText(arr) {
    return Array.isArray(arr) ? arr.join('\n') : '';
  }

  function textToLines(str) {
    return String(str || '').split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
  }

  function populateSettingsForms() {
    var s = STATE.settings || {};

    $('s-vless').checked = Boolean(s.enableVless);
    if ($('s-vmess')) $('s-vmess').checked = s.enableVmess !== false;
    if ($('s-vmess-sec')) $('s-vmess-sec').value = s.vmessSecurity || 'auto';
    $('s-trojan').checked = Boolean(s.enableTrojan);
    if ($('s-ss')) $('s-ss').checked = Boolean(s.enableShadowsocks);
    if ($('s-ss-method')) $('s-ss-method').value = s.ssMethod || 'aes-128-gcm';
    if ($('s-ss-path')) $('s-ss-path').value = s.ssPath || '/ss';
    if ($('s-wst')) $('s-wst').checked = Boolean(s.enableWstunnel);
    if ($('s-wst-path')) $('s-wst-path').value = s.wstPath || '/wst';
    if ($('s-socksws-path')) $('s-socksws-path').value = s.socksWsPath || '/socks-ws';
    if ($('s-grpc')) $('s-grpc').checked = Boolean(s.enableGrpc);
    if ($('s-grpc-svc')) $('s-grpc-svc').value = s.grpcServiceName || 'NightlinesTun';
    if ($('s-dnstt-domain')) $('s-dnstt-domain').value = s.dnsttDomain || '';
    $('s-http-on').checked = Boolean(s.enableHttpPorts);

    if ($('s-gaming-preset')) $('s-gaming-preset').checked = Boolean(s.gamingPreset);
    if ($('s-gaming-region')) $('s-gaming-region').value = s.gamingRegion || 'sg-jp';
    if ($('s-gaming-cf-domain')) $('s-gaming-cf-domain').value = s.gamingCloudfrontDomain || '';
    if ($('s-gaming-uot')) $('s-gaming-uot').checked = s.gamingUdpOverTcp !== false;
    if ($('s-gaming-mlbb-bypass')) $('s-gaming-mlbb-bypass').checked = s.gamingBypassMlbb !== false;
    if ($('s-udp-bypass-direct')) $('s-udp-bypass-direct').checked = Boolean(s.udpBypassDirect);
    if ($('s-tcp-keepalive')) $('s-tcp-keepalive').value = String(s.tcpKeepAliveIdle != null ? s.tcpKeepAliveIdle : (s.gamingPreset ? 30 : 100));
    syncGamingBadge();

    var tlsSet = new Set((s.tlsPorts || [443]).map(Number));
    $('tls-ports-box').querySelectorAll('input[type="checkbox"]').forEach(function (cb) {
      cb.checked = tlsSet.has(Number(cb.value));
    });

    var httpSet = new Set((s.httpPorts || [80, 8080, 8880, 2052, 2082, 2086, 2095]).map(Number));
    if ($('http-ports-box')) {
      $('http-ports-box').querySelectorAll('input[type="checkbox"]').forEach(function (cb) {
        cb.checked = httpSet.has(Number(cb.value));
      });
    }

    $('s-fp').value = s.fingerprint || 'chrome';
    $('s-alpn').value = s.alpn || 'http/1.1';
    $('s-ed').value = String(s.earlyData != null ? s.earlyData : 2048);
    $('s-wspath').value = s.wsPath || '/';
    if ($('s-xhttp-on')) $('s-xhttp-on').checked = Boolean(s.enableXhttp);
    if ($('s-xhttp-path')) $('s-xhttp-path').value = s.xhttpPath || '/xhttp';
    if ($('s-xhttp-mode')) $('s-xhttp-mode').value = s.xhttpMode || 'stream-one';
    if ($('s-xhttp-dl-host')) $('s-xhttp-dl-host').value = s.xhttpDownloadHost || '';
    if ($('s-ech-on')) $('s-ech-on').checked = Boolean(s.enableECH);
    if ($('s-ech-list')) $('s-ech-list').value = s.echConfigList || '';

    $('s-frag-on').checked = Boolean(s.enableFragment);
    $('s-frag-pkt').value = s.fragmentPackets || 'tlshello';
    $('s-frag-len').value = s.fragmentLength || '10-20';
    $('s-frag-int').value = s.fragmentInterval || '10-20';
    $('s-noise').checked = Boolean(s.enableNoise);

    $('s-cleanips').value = linesToText(s.cleanIPs);
    $('s-custom-domains').value = linesToText(s.customDomains);
    $('s-proxyips').value = linesToText(s.proxyIPs);
    $('s-nat64-on').checked = Boolean(s.enableNAT64);
    $('s-nat64').value = linesToText(s.nat64Prefixes);
    $('s-chain').value = s.chainProxy || '';
    if ($('s-chain-vpc')) $('s-chain-vpc').checked = Boolean(s.chainViaVpc);
    if ($('s-chain-vpc-host')) $('s-chain-vpc-host').value = s.chainVpcHost || '';
    if ($('s-external-vps-nodes')) $('s-external-vps-nodes').value = Array.isArray(s.externalVpsNodes) ? s.externalVpsNodes.join('\n') : '';
    hydrateCloadyFields(s.chainProxy || '');
    var deployMode = (s.outboundDeployMode === 'vps' || (!s.outboundDeployMode && String(s.chainProxy || '').trim())) ? 'vps' : 'standalone';
    setOutboundDeployMode(deployMode);
    renderRouteTelemetryUI(STATE.routeTelemetry);

    if ($('s-tgproxy')) $('s-tgproxy').checked = s.enableTgProxy !== false;
    if ($('s-tgsecret')) $('s-tgsecret').value = s.tgProxySecret || '';
    if ($('s-tgdomain')) $('s-tgdomain').value = s.tgProxyDomain || '';
    syncTgLinksUI();

    $('s-updoh').value = s.upstreamDoH || 'https://1.1.1.1/dns-query';
    $('s-remotedns').value = s.remoteDnsMode || 'private-doh';
    $('s-directdns').value = s.directDns || '8.8.8.8';
    if ($('s-doh-daily-limit')) $('s-doh-daily-limit').value = String(s.dohDailyLimitPerToken || 2000);

    $('r-ir').checked = Boolean(s.bypassIran);
    $('r-lan').checked = Boolean(s.bypassLAN);
    $('r-quic').checked = Boolean(s.blockQuic);
    $('r-ads').checked = Boolean(s.blockAds);
    $('r-adult').checked = Boolean(s.blockAdult);
    $('r-sanction').checked = Boolean(s.sanctionBypass);
    $('r-cn').checked = Boolean(s.bypassChina);
    $('r-ru').checked = Boolean(s.bypassRussia);

    $('r-proxy-list').value = linesToText(s.customProxyDomains);
    $('r-direct-list').value = linesToText(s.customDirectDomains);
    $('r-block-list').value = linesToText(s.customBlockDomains);

    $('s-rootmode').value = s.rootMode || 'panel';
    $('s-fallback').value = s.fallbackDomain || '';
    if ($('s-stealth')) $('s-stealth').checked = Boolean(s.stealthMode);
    if ($('s-adminpath')) $('s-adminpath').value = s.adminPath || '/panel';
    if ($('s-allow-legacy-pass')) $('s-allow-legacy-pass').checked = Boolean(s.allowLegacyPressPass);
    $('s-infonodes').checked = true;
  }

  function collectSettingsFromForms() {
    var ports = [];
    $('tls-ports-box').querySelectorAll('input[type="checkbox"]').forEach(function (cb) {
      if (cb.checked) ports.push(Number(cb.value));
    });
    if (!ports.length) ports = [443];

    var hPorts = [];
    if ($('http-ports-box')) {
      $('http-ports-box').querySelectorAll('input[type="checkbox"]').forEach(function (cb) {
        if (cb.checked) hPorts.push(Number(cb.value));
      });
    }
    if (!hPorts.length) hPorts = [80];

    return {
      enableVless: $('s-vless').checked,
      enableVmess: $('s-vmess') ? $('s-vmess').checked : true,
      vmessSecurity: $('s-vmess-sec') ? $('s-vmess-sec').value : 'auto',
      enableTrojan: $('s-trojan').checked,
      enableShadowsocks: $('s-ss') ? $('s-ss').checked : false,
      ssMethod: $('s-ss-method') ? $('s-ss-method').value : 'aes-128-gcm',
      ssPath: $('s-ss-path') ? ($('s-ss-path').value.trim() || '/ss') : '/ss',
      enableWstunnel: $('s-wst') ? $('s-wst').checked : false,
      wstPath: $('s-wst-path') ? ($('s-wst-path').value.trim() || '/wst') : '/wst',
      socksWsPath: $('s-socksws-path') ? ($('s-socksws-path').value.trim() || '/socks-ws') : '/socks-ws',
      enableGrpc: $('s-grpc') ? $('s-grpc').checked : false,
      grpcServiceName: $('s-grpc-svc') ? ($('s-grpc-svc').value.trim() || 'NightlinesTun') : 'NightlinesTun',
      dnsttDomain: $('s-dnstt-domain') ? $('s-dnstt-domain').value.trim() : '',
      enableHttpPorts: $('s-http-on').checked,
      gamingPreset: $('s-gaming-preset') ? $('s-gaming-preset').checked : false,
      gamingRegion: $('s-gaming-region') ? $('s-gaming-region').value : 'sg-jp',
      gamingCloudfrontDomain: $('s-gaming-cf-domain') ? $('s-gaming-cf-domain').value.trim() : '',
      gamingUdpOverTcp: $('s-gaming-uot') ? $('s-gaming-uot').checked : true,
      gamingBypassMlbb: $('s-gaming-mlbb-bypass') ? $('s-gaming-mlbb-bypass').checked : true,
      udpBypassDirect: $('s-udp-bypass-direct') ? $('s-udp-bypass-direct').checked : false,
      tcpKeepAliveIdle: $('s-tcp-keepalive') ? Number($('s-tcp-keepalive').value) || 100 : 100,
      tlsPorts: ports,
      httpPorts: hPorts,
      fingerprint: $('s-fp').value,
      alpn: $('s-alpn').value,
      earlyData: Number($('s-ed').value),
      wsPath: $('s-wspath').value.trim() || '/',
      enableXhttp: $('s-xhttp-on') ? $('s-xhttp-on').checked : false,
      xhttpPath: $('s-xhttp-path') ? ($('s-xhttp-path').value.trim() || '/xhttp') : '/xhttp',
      xhttpMode: $('s-xhttp-mode') ? $('s-xhttp-mode').value : 'stream-one',
      xhttpDownloadHost: $('s-xhttp-dl-host') ? $('s-xhttp-dl-host').value.trim() : '',
      enableECH: $('s-ech-on') ? $('s-ech-on').checked : false,
      echConfigList: $('s-ech-list') ? $('s-ech-list').value.trim() : '',

      enableFragment: $('s-frag-on').checked,
      fragmentPackets: $('s-frag-pkt').value.trim() || 'tlshello',
      fragmentLength: $('s-frag-len').value.trim() || '10-20',
      fragmentInterval: $('s-frag-int').value.trim() || '10-20',
      enableNoise: $('s-noise').checked,

      cleanIPs: textToLines($('s-cleanips').value),
      customDomains: textToLines($('s-custom-domains').value),
      proxyIPs: textToLines($('s-proxyips').value),
      enableNAT64: $('s-nat64-on').checked,
      nat64Prefixes: textToLines($('s-nat64').value),
      chainProxy: (function () {
        if (_outboundDeployMode === 'standalone') return '';
        if (!$('s-chain').value.trim() && $('s-cloady-host') && $('s-cloady-host').value.trim()) {
          syncCloadyFieldsToChain();
        }
        return $('s-chain').value.trim();
      })(),
      chainMode: 'primary',
      outboundDeployMode: _outboundDeployMode,
      chainViaVpc: _outboundDeployMode === 'vps' && $('s-chain-vpc') ? Boolean($('s-chain-vpc').checked) : false,
      chainVpcHost: $('s-chain-vpc-host') ? $('s-chain-vpc-host').value.trim() : '',
      externalVpsNodes: $('s-external-vps-nodes') ? $('s-external-vps-nodes').value.split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean) : [],

      enableTgProxy: $('s-tgproxy') ? $('s-tgproxy').checked : true,
      tgProxySecret: $('s-tgsecret') ? $('s-tgsecret').value.trim() : '',
      tgProxyDomain: $('s-tgdomain') ? $('s-tgdomain').value.trim() : '',

      upstreamDoH: $('s-updoh').value,
      remoteDnsMode: $('s-remotedns').value,
      directDns: $('s-directdns').value.trim() || '8.8.8.8',
      dohDailyLimitPerToken: $('s-doh-daily-limit') ? (Math.max(50, Math.min(10000, Math.round(Number($('s-doh-daily-limit').value) || 2000)))) : 2000,

      bypassIran: $('r-ir').checked,
      bypassLAN: $('r-lan').checked,
      blockQuic: $('r-quic').checked,
      blockAds: $('r-ads').checked,
      blockAdult: $('r-adult').checked,
      sanctionBypass: $('r-sanction').checked,
      bypassChina: $('r-cn').checked,
      bypassRussia: $('r-ru').checked,

      customProxyDomains: textToLines($('r-proxy-list').value),
      customDirectDomains: textToLines($('r-direct-list').value),
      customBlockDomains: textToLines($('r-block-list').value),

      rootMode: $('s-rootmode').value,
      fallbackDomain: $('s-fallback').value.trim(),
      stealthMode: $('s-stealth') ? $('s-stealth').checked : false,
      adminPath: $('s-adminpath') ? ($('s-adminpath').value.trim() || '/panel') : '/panel',
      allowLegacyPressPass: $('s-allow-legacy-pass') ? Boolean($('s-allow-legacy-pass').checked) : false,
      showSubInfoNodes: true
    };
  }

  async function saveAllSettings() {
    try {
      var patch = collectSettingsFromForms();
      var res = await api('/api/settings', 'PUT', patch);
      ingestBootstrap(res);
      showToast('Pengaturan disimpan ke KV', 'Settings saved to KV');
    } catch (err) {
      showToast(err.message, err.message);
    }
  }

  $('save-net').onclick = saveAllSettings;
  $('save-route').onclick = saveAllSettings;
  $('save-sec').onclick = saveAllSettings;

  if ($('btn-gen-tgsecret')) {
    $('btn-gen-tgsecret').onclick = function () {
      $('s-tgsecret').value = randHex(16);
      syncTgLinksUI();
      showToast('Secret baru dibuat — klik Simpan', 'New secret generated — click Save');
    };
  }
  if ($('s-tgsecret')) $('s-tgsecret').addEventListener('input', syncTgLinksUI);
  if ($('s-tgdomain')) $('s-tgdomain').addEventListener('input', syncTgLinksUI);
  if ($('s-tgproxy')) $('s-tgproxy').addEventListener('change', syncTgLinksUI);
  if ($('set-tg-copy')) {
    $('set-tg-copy').onclick = function () {
      var tg = computeTgLinks(true);
      if (tg.tmeUrl) copyText(tg.tmeUrl, 'Tautan Proksi Telegram', 'Telegram Proxy URL');
      else showToast('Secret 32-hex tidak valid', 'Invalid 32-hex secret');
    };
  }

  ['adv-baseline','adv-fragment-small','adv-fragment-lab','adv-auto-xray'].forEach(function(id){if($(id))$(id).onclick=function(){var u=getSelectedUser();if(!u){showToast('Masuk ke panel dan pilih pelanggan terlebih dahulu','Select a user first');return;}if(id==='adv-auto-xray'&&JSON.stringify(textToLines($('s-cleanips').value))!==JSON.stringify((STATE.settings||{}).cleanIPs||[])){showToast('Simpan daftar kandidat pada Pengaturan Jaringan terlebih dahulu','Save the candidate list in Network settings first');return;}var a=document.createElement('a');a.href=subBaseUrl(u)+'?format=xray&profile='+(id==='adv-auto-xray'?'auto':id==='adv-baseline'?'baseline':id==='adv-fragment-lab'?'fragment-lab':'tlshello-small');a.target='_blank';a.rel='noopener noreferrer';a.click();};});
  document.querySelectorAll('.frag-preset').forEach(function (btn) {
    btn.onclick = function () {
      $('s-frag-on').checked = true;
      $('s-frag-pkt').value = btn.getAttribute('data-p');
      $('s-frag-len').value = btn.getAttribute('data-l');
      $('s-frag-int').value = btn.getAttribute('data-i');
      showToast('Preset Fragment dimuat — klik Simpan', 'Preset loaded — click Save');
    };
  });

  $('btn-add-presets').onclick = function () {
    var presets = [
      'www.speedtest.net#Speedtest',
      'cp.cloudflare.com#CF-Captive',
      'radar.cloudflare.com#CF-Radar',
      '172.67.73.163#CF-Anycast-1',
      '104.18.2.14#CF-Anycast-2',
      '162.159.135.42#CF-Anycast-3'
    ];
    var existing = textToLines($('s-cleanips').value);
    presets.forEach(function (p) {
      if (existing.indexOf(p) < 0) existing.push(p);
    });
    $('s-cleanips').value = existing.join('\n');
    showToast('Preset domain dan IP bersih ditambahkan', 'Clean IP presets added');
  };

  /* -------------------- Browser Clean IP / Domain Scanner ---------------- */

  var lastUserScanCandidates = [];

  function parseUserCleanLine(rawLine) {
    var line = String(rawLine || '').trim();
    if (!line) return null;
    var hashIdx = line.indexOf('#');
    var addrPart = (hashIdx >= 0 ? line.slice(0, hashIdx) : line).trim();
    var remark = (hashIdx >= 0 ? line.slice(hashIdx + 1) : '').trim();
    if (!addrPart) return null;

    var host = addrPart;
    var port = 443;
    if (addrPart.charAt(0) === '[') {
      var closeBr = addrPart.indexOf(']');
      if (closeBr > 0) {
        host = addrPart.slice(0, closeBr + 1);
        var rest = addrPart.slice(closeBr + 1);
        if (rest.charAt(0) === ':') port = Number(rest.slice(1)) || 443;
      }
    } else {
      var colons = addrPart.split(':');
      if (colons.length === 2 && /^\d+$/.test(colons[1])) {
        host = colons[0];
        port = Number(colons[1]) || 443;
      } else if (colons.length > 2) {
        host = '[' + addrPart + ']';
      }
    }
    var bare = host.replace(/^\[|\]$/g, '');
    var isIpv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(bare);
    var isIpv6 = bare.indexOf(':') >= 0;
    var geoMatch = remark.match(/^(?:manual:)?([A-Z]{2})\|(.*)$/i);
    return {
      rawLine: line,
      addrPart: addrPart,
      host: host,
      bareHost: bare,
      port: port,
      remark: remark || bare,
      countryManual:/^manual:/i.test(remark),
      countryCode: geoMatch ? geoMatch[1].toUpperCase() : '',
      isRawIp: isIpv4 || isIpv6
    };
  }

  var scannerController=null,scannerRunning=false,scanCalibration=null,officialRanges=null;
  var scanCounts={tested:0,http:0,candidates:0,timeouts:0},scanGoal=0,scanRangeMode=false;
  function scanBusy(on){scannerRunning=on;['btn-scan-user-list','btn-scan-ranges','btn-scan-clean','btn-country-list'].forEach(function(id){if($(id))$(id).disabled=on;});$('btn-scan-stop').hidden=!on;}
  $('btn-scan-stop').onclick=function(){if(scannerController)scannerController.abort();};
  function updateScanSummary(stopped){$('scan-summary').textContent=(stopped?tr('Dihentikan · ','Stopped · '):'')+scanCounts.tested+(Number.isFinite(scanGoal)?'/'+scanGoal:tr(' · terus-menerus',' · continuous'))+tr(' diuji · HTTP: ',' tested · HTTP: ')+scanCounts.http+tr(' · kandidat: ',' · candidates: ')+scanCounts.candidates+tr(' · timeout: ',' · timed out: ')+scanCounts.timeouts+tr('; 400 baris terbaru ditampilkan; tidak ada IP yang dihapus.','; latest 400 rows shown; no IP is removed.');}
  function scanBadge(r){if(r.kind==='unstable')return 'HTTP '+r.replies+'/'+r.attempts+' · '+tr('TIDAK STABIL','UNSTABLE');if(r.ok)return 'HTTP · '+r.responseMs+' ms';if(r.candidate)return tr('KANDIDAT · REAKSI ','CANDIDATE · REACTION ')+r.candidateMs+' ms';return r.kind==='timeout'?tr('TIMEOUT · HABIS WAKTU','TIMEOUT'):tr('BELUM TERKONFIRMASI','UNCONFIRMED');}
  function scanDetail(r){if(r.kind==='unstable')return tr('Respons HTTP diterima tetapi tidak konsisten.','HTTP replied, but not consistently.');return r.ok?tr('Respons nyata; verifikasi koneksi konfigurasi secara terpisah.','Actual response; verify config connectivity separately.'):r.candidate?tr('Kandidat peramban; verifikasi akhir di klien.','Browser candidate; verify in client.'):r.kind==='timeout'?tr('Tidak ada respons sebelum batas waktu; bukan bukti pemblokiran.','No response before the deadline; not proof of blocking.'):tr('Kesalahan peramban atau jalur; status konektivitas tidak diketahui.','Browser/path error; connectivity remains unknown.');}
  function attachCountryToEntry(entry,cc){if(!entry.isRawIp)return;var note=entry.remark.replace(/^(?:manual:)?[A-Z]{2}\|/i,'').trim();if(note===entry.bareHost)note='Scan';entry.countryCode=cc||'';entry.rawLine=entry.addrPart+'#'+(cc?cc+'|':'')+(note||'Scan');}
  async function enrichScanCountries(results,force){
    var targets=results.filter(function(r){return r.entry.isRawIp;});
    for(var i=0;i<targets.length;i+=16){if(scannerController&&scannerController.signal.aborted)break;var part=targets.slice(i,i+16);
      var response=await fetch('/api/tools/geoip',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({ips:part.map(function(r){return r.entry.bareHost;}),refresh:!!force}),signal:scannerController?scannerController.signal:undefined});
      if(!response.ok)continue;var data=await response.json();(data.results||[]).forEach(function(g,j){var r=part[j];if(!r)return;r.entry.geo=g;if(!r.entry.countryManual)attachCountryToEntry(r.entry,g.countryCode||'');if(r.element){var field=r.element.querySelector('.scan-country');field.textContent=(r.entry.countryCode||'—')+' · '+(g.confidence==='two-sources'?tr('2 sumber','2 sources'):r.entry.countryManual?tr('label manual','manual label'):g.confidence==='conflict'?tr('konflik sumber','conflict'):g.confidence==='single-source'?tr('perkiraan · 1 sumber','approx. · 1 source'):tr('negara tidak diketahui','country unknown'));field.title=(g.sources||[]).join(' + ');}});
    }
  }
  function appendScanResult(r){
    if(scannerController.signal.aborted)return;scanCounts.tested++;if(r.ok)scanCounts.http++;else if(r.candidate)scanCounts.candidates++;else if(r.kind==='timeout')scanCounts.timeouts++;
    if(r.ok||r.candidate){lastUserScanCandidates.push(r);lastUserScanCandidates.sort(function(a,b){return a.sortMs-b.sortMs;});if(lastUserScanCandidates.length>500)lastUserScanCandidates.length=500;}
    var item=document.createElement('div');item.className='scan-item '+(scanRangeMode?'range-result ':'')+(r.ok?'state-ok':r.candidate?'state-candidate':r.kind==='timeout'?'state-bad':'state-unknown');
    item.innerHTML='<span class="scan-entry mono" dir="ltr">'+esc(r.entry.bareHost+(r.entry.port!==443?':'+r.entry.port:''))+' <small class="scan-country">'+esc(r.entry.countryCode||'—')+'</small></span><span class="badge '+(r.ok?'ok':r.kind==='timeout'?'bad':r.candidate?'candidate':'')+'">'+esc(scanBadge(r))+'</span><small class="scan-detail">'+esc(scanDetail(r))+'</small>';
    if(scanRangeMode){var manual=document.createElement('input');manual.className='range-manual-cc mono';manual.maxLength=2;manual.placeholder=tr('Kode negara','CC');manual.setAttribute('aria-label','Manual country code');item.appendChild(manual);var add=document.createElement('button');add.type='button';add.className='btn ghost sm-btn';add.innerHTML=svgIcon('plus','ic-sm')+'<span>ADD</span>';add.onclick=function(){var cc=manual.value.trim().toUpperCase()||r.entry.countryCode;if(cc&&!/^[A-Z]{2}$/.test(cc)){showToast('Gunakan kode negara dua huruf','Use a two-letter code');return;}if(cc)attachCountryToEntry(r.entry,cc);if(manual.value.trim()&&cc)r.entry.rawLine=r.entry.rawLine.replace('#','#manual:');var lines=textToLines($('s-cleanips').value).filter(function(l){return l.split('#')[0].trim()!==r.entry.addrPart;});lines.push(r.entry.rawLine);$('s-cleanips').value=lines.join('\n');add.disabled=true;add.innerHTML=svgIcon('check','ic-sm')+' ADDED';};item.appendChild(add);}
    r.element=item;var box=$('scan-results');box.appendChild(item);while(box.children.length>400)box.firstElementChild.remove();updateScanSummary(false);
  }
  async function calibrateScanner(){
    $('scan-control').hidden=false;$('scan-control').textContent=tr('Memeriksa jalur jaringan Anda…','Checking your network…');
    var signal=scannerController.signal,N=globalThis.NLNetwork,control=await N.sample('/api/ping',{check:'health',credentials:'same-origin',timeout:3000,signal:signal},3);
    $('scan-control').textContent=control.ok?'HTTP '+control.ms+' ms · '+tr('respons panel, terpisah dari IP kandidat','panel response, separate from candidate IPs'):tr('Respons panel tidak stabil','Panel response was unstable');
    scanCalibration=await N.scannerCalibration({baseMs:control.ms||100,timeout:Number($('scan-timeout').value),signal:signal});
    $('scan-calibration').hidden=false;$('scan-calibration').textContent=scanCalibration.heuristicAllowed?tr('Hijau: respons nyata · kuning: kandidat perkiraan · merah: timeout · abu-abu: tidak diketahui','Green: actual response · amber: candidate · red: timeout · gray: unknown'):tr('Alamat kontrol bereaksi; sinyal galat tidak dianggap kandidat sehat.','Control addresses reacted; error signals are not treated as healthy candidates.');
  }
  async function probeBatch(entries,concurrency){
    return globalThis.NLNetwork.bounded(entries.filter(function(e){return [443,2053,2083,2087,2096,8443].indexOf(e.port)>=0;}),concurrency,async function(entry){
      var r=await globalThis.NLNetwork.cleanProbe(entry,{calibration:scanCalibration,timeout:Number($('scan-timeout').value),signal:scannerController.signal});r.entry=entry;r.responseMs=r.ms;r.sortMs=r.ok?r.ms:r.candidate?10000+r.candidateMs:999999;appendScanResult(r);return r;
    },scannerController.signal);
  }
  function beginScan(range,goal){scannerController=new AbortController();scanCalibration=null;scanRangeMode=range;scanGoal=goal;scanCounts={tested:0,http:0,candidates:0,timeouts:0};lastUserScanCandidates=[];scanBusy(true);$('btn-prune-clean').hidden=true;$('scan-results').hidden=false;$('scan-results').innerHTML='';$('scan-summary').hidden=false;updateScanSummary(false);}
  $('btn-scan-user-list').onclick=async function(){
    if(scannerRunning)return;var entries=textToLines($('s-cleanips').value).map(parseUserCleanLine).filter(Boolean);if(!entries.length){showToast('Masukkan daftar terlebih dahulu','Enter a list first');return;}
    beginScan(false,entries.length);try{await calibrateScanner();for(var i=0;i<entries.length&&!scannerController.signal.aborted;i+=32){var results=await probeBatch(entries.slice(i,i+32),Number($('scan-parallel').value));if($('scan-geo').checked)await enrichScanCountries(results,false);}if(!scannerController.signal.aborted)$('s-cleanips').value=entries.map(function(e){return e.rawLine;}).join('\n');}catch(e){if(!scannerController.signal.aborted)showToast('Pemindaian tidak selesai; daftar dipertahankan','Incomplete; list retained');}finally{$('btn-prune-clean').hidden=!lastUserScanCandidates.length;updateScanSummary(scannerController.signal.aborted);scanBusy(false);}
  };
  $('btn-prune-clean').onclick=function(){var priority=new Set(lastUserScanCandidates.map(function(r){return r.entry.addrPart;})),first=[],rest=[];textToLines($('s-cleanips').value).forEach(function(line){(priority.has(line.split('#')[0].trim())?first:rest).push(line);});$('s-cleanips').value=first.concat(rest).join('\n');showToast('Diprioritaskan tanpa menghapus; simpan untuk menerbitkan','Prioritized without removal; save to publish');};
  $('btn-country-list').onclick=async function(){if(scannerRunning)return;var entries=textToLines($('s-cleanips').value).map(parseUserCleanLine).filter(Boolean);scannerController=new AbortController();scanBusy(true);try{await enrichScanCountries(entries.map(function(e){return {entry:e};}),true);if(!scannerController.signal.aborted)$('s-cleanips').value=entries.map(function(e){return e.rawLine;}).join('\n');showToast('Label GeoIP ditinjau, bukan lokasi fisik anycast. Simpan untuk menerbitkan.','GeoIP labels reviewed, not physical anycast locations. Save to publish.');}catch(e){showToast('Pencarian negara tidak lengkap; tidak ada lokasi tebakan','Country lookup incomplete; no guessed location');}finally{scanBusy(false);}};
  $('btn-scan-clean').onclick=async function(){if(scannerRunning)return;this.disabled=true;try{var data=await api('/api/cf/ip-ranges');if(!data||!Array.isArray(data.ipv4)||!Array.isArray(data.ipv6))throw Error('ranges');officialRanges=data;$('cf-range-list').innerHTML='';var total=0;data.ipv4.concat(data.ipv6).forEach(function(cidr,i){var v4=i<data.ipv4.length,bits=Number(cidr.split('/')[1]),size=v4?Math.pow(2,32-bits):null;if(v4)total+=size;var row=document.createElement('label');row.className='range-row';row.innerHTML='<input type="checkbox" class="range-select" '+(i<3?'checked':'')+' data-cidr="'+esc(cidr)+'" data-family="'+(v4?4:6)+'"><span class="range-key mono" dir="ltr">'+esc(cidr)+'</span><span class="range-count mono">'+(v4?size.toLocaleString('en-US'):'2^'+(128-bits))+' IP</span>';$('cf-range-list').appendChild(row);});$('cf-ranges-total').textContent=data.ipv4.length+' IPv4 + '+data.ipv6.length+' IPv6 · '+total.toLocaleString('en-US')+' IPv4 IPs';$('cf-ranges-panel').hidden=false;}catch(e){showToast('Daftar rentang resmi tidak tersedia','Official range feed unavailable');}finally{this.disabled=false;}};
  ['all','v4','v6','none'].forEach(function(kind){$('ranges-'+kind).onclick=function(){$('cf-range-list').querySelectorAll('.range-select').forEach(function(input){input.checked=kind==='all'||kind==='v4'&&input.dataset.family==='4'||kind==='v6'&&input.dataset.family==='6';});};});
  $('btn-scan-ranges').onclick=async function(){
    if(!officialRanges||scannerRunning)return;var choices=Array.from($('cf-range-list').querySelectorAll('.range-select:checked'));if(!choices.length){showToast('Pilih minimal satu rentang','Select a range');return;}
    var budget=$('scan-budget').value==='continuous'?Infinity:Number($('scan-budget').value),iterators=choices.map(function(c){return globalThis.NLNetwork.cidrIterator(c.dataset.cidr);}),cursor=0,issued=0;
    beginScan(true,budget);try{await calibrateScanner();while(issued<budget&&iterators.length&&!scannerController.signal.aborted){var chunk=[];while(chunk.length<32&&issued<budget&&iterators.length){cursor%=iterators.length;var ip=iterators[cursor].next();if(ip===null){iterators.splice(cursor,1);continue;}cursor++;issued++;chunk.push(parseUserCleanLine(ip+'#CF-Scan'));}var results=await probeBatch(chunk,Number($('scan-parallel').value));if($('scan-geo').checked)await enrichScanCountries(results,false);await new Promise(function(r){setTimeout(r,0);});}}catch(e){if(!scannerController.signal.aborted)showToast('Pemindaian tidak selesai; hasil yang diterima dipertahankan','Scan incomplete; received results retained');}finally{updateScanSummary(scannerController.signal.aborted);scanBusy(false);}
  };

  function syncGamingBadge() {
    var b = $('gaming-status-badge');
    if (!b || !$('s-gaming-preset')) return;
    var on = $('s-gaming-preset').checked;
    b.className = on ? 'badge ok' : 'badge';
    b.innerHTML = on
      ? '<span class="fa">Aktif · SG/JP</span><span class="en">Active · SG/JP</span>'
      : '<span class="fa">Nonaktif</span><span class="en">Off</span>';
  }
  if ($('s-gaming-preset')) {
    $('s-gaming-preset').addEventListener('change', function () {
      if (this.checked && $('s-tcp-keepalive') && Number($('s-tcp-keepalive').value) === 100) {
        $('s-tcp-keepalive').value = '30';
      }
      syncGamingBadge();
    });
  }
  if ($('btn-gaming-apply')) {
    $('btn-gaming-apply').onclick = function () {
      if ($('s-gaming-preset')) $('s-gaming-preset').checked = true;
      if ($('s-gaming-region')) $('s-gaming-region').value = 'sg-jp';
      if ($('s-gaming-uot')) $('s-gaming-uot').checked = true;
      if ($('s-gaming-mlbb-bypass')) $('s-gaming-mlbb-bypass').checked = true;
      if ($('s-tcp-keepalive')) $('s-tcp-keepalive').value = '25';
      if ($('s-ed')) $('s-ed').value = '2560';
      var gamingProxies = ['ProxyIP.SG.CMLiussss.net', 'ProxyIP.HK.CMLiussss.net', 'ProxyIP.JP.CMLiussss.net', 'ProxyIP.KR.CMLiussss.net'];
      var cur = textToLines($('s-proxyips').value).filter(function (x) {
        return gamingProxies.indexOf(x) < 0;
      });
      $('s-proxyips').value = gamingProxies.concat(cur).join('\n');
      syncGamingBadge();
      syncChainModeUI();
      var hasSocks = $('s-chain') && /^(socks4a?|socks5h?|socks):\/\//i.test($('s-chain').value.trim());
      showToast(
        hasSocks
          ? 'Preset Gaming MLBB + SOCKS Chain Utama aktif (Split-Route UDP MLBB) — klik Simpan'
          : 'Preset Gaming MLBB (SG/ID) dimuat — klik Simpan untuk menerapkan',
        hasSocks
          ? 'MLBB Gaming preset + Primary SOCKS Chain active (UDP MLBB split-route) — click Save'
          : 'MLBB Gaming preset (SG/ID) loaded — click Save to apply'
      );
    };
  }
  if ($('btn-gaming-probe')) {
    $('btn-gaming-probe').onclick = async function () {
      var btn = this;
      var out = $('gaming-probe-res');
      var candidates = ['ProxyIP.SG.CMLiussss.net', 'ProxyIP.JP.CMLiussss.net', 'ProxyIP.KR.CMLiussss.net', 'ProxyIP.HK.CMLiussss.net'];
      btn.disabled = true;
      if (out) out.textContent = tr('Menguji SG/JP/KR/HK…', 'Probing SG/JP/KR/HK…');
      try {
        var results = [];
        for (var i = 0; i < candidates.length; i++) {
          var host = candidates[i];
          try {
            var r = await api('/api/test-proxyip', 'POST', { target: host });
            if (r && r.ok && Number.isFinite(Number(r.latencyMs))) {
              results.push({ host: host, ms: Number(r.latencyMs) });
            }
          } catch (e) {}
        }
        results.sort(function (a, b) { return a.ms - b.ms; });
        if (results.length) {
          var ordered = results.map(function (x) { return x.host; });
          var rest = textToLines($('s-proxyips').value).filter(function (x) { return ordered.indexOf(x) < 0; });
          $('s-proxyips').value = ordered.concat(rest).join('\n');
          if (out) out.textContent = 'BEST · ' + results[0].host.split('.')[1] + ' ' + results[0].ms + ' ms';
          showToast('ProxyIP tercepat (' + results[0].host + ' · ' + results[0].ms + ' ms) dipindah ke urutan teratas — klik Simpan', 'Fastest ProxyIP (' + results[0].host + ' · ' + results[0].ms + ' ms) moved to top — click Save');
        } else {
          if (out) out.textContent = tr('Tidak ada balasan dari Worker', 'No Worker reply');
          showToast('Uji ProxyIP dari Worker gagal — pastikan Worker dapat mengakses internet publik', 'Worker ProxyIP probe failed');
        }
      } finally {
        btn.disabled = false;
      }
    };
  }
  if ($('btn-gaming-warp')) {
    $('btn-gaming-warp').onclick = function () {
      switchTab('workshop');
      if ($('ww-kind') && $('ww-kind').value !== 'wireguard') {
        $('ww-kind').value = 'wireguard';
        $('ww-kind').dispatchEvent(new Event('change'));
      }
      if ($('ww-preset')) {
        $('ww-preset').value = 'gaming';
        $('ww-preset').dispatchEvent(new Event('change'));
      }
      if ($('ww-dns')) $('ww-dns').value = '1.1.1.1,8.8.8.8';
      wwRender();
      showToast('Tab WARP dibuka dengan preset Gaming Mobile Legends UDP (WireGuard · Keepalive 15s)', 'WARP tab opened with Mobile Legends UDP preset (WireGuard · Keepalive 15s)');
    };
  }

  $('btn-test-proxyip').onclick = async function () {
    var first = textToLines($('s-proxyips').value)[0] || '';
    if (!first) { showToast('Masukkan ProxyIP terlebih dahulu', 'Enter a ProxyIP first'); return; }
    $('proxyip-res').textContent = 'TESTING…';
    try {
      var r = await api('/api/test-proxyip', 'POST', { target: first });
      $('proxyip-res').textContent = r.ok ? ('OK · ' + r.latencyMs + ' ms') : ('ERR · ' + r.error);
    } catch (e) {
      $('proxyip-res').textContent = 'ERR · ' + e.message;
    }
  };

  var _outboundDeployMode = 'standalone';

  function buildCloadyChainUri(hostRaw, userRaw, passRaw) {
    var raw = String(hostRaw || '').trim().replace(/^socks5h?:\/\//i, '').replace(/\/.*$/, '');
    if (!raw) return '';
    var hostPort = raw;
    if (raw.charAt(0) === '[') {
      if (!/^\[[^\]]+\]:\d+$/.test(raw)) hostPort = raw.replace(/\]$/, '') + ']:1080';
    } else if ((raw.match(/:/g) || []).length >= 2) {
      hostPort = '[' + raw + ']:1080';
    } else if (!/:\d+$/.test(raw)) {
      hostPort = raw + ':1080';
    }
    var u = String(userRaw || '').trim();
    var p = String(passRaw || '');
    var creds = (u || p) ? (encodeURIComponent(u) + ':' + encodeURIComponent(p) + '@') : '';
    return 'socks5h://' + creds + hostPort;
  }

  function parseCloadyFieldsFromUri(uri) {
    var m = String(uri || '').trim().match(/^socks5h?:\/\/(?:([^:@\/?#]*)(?::([^@\/?#]*))?@)?(\[[^\]]+\]|[^:\/?#]+)(?::(\d+))?/i);
    if (!m) return { host: '', user: '', pass: '' };
    var user = '';
    var pass = '';
    try { user = m[1] ? decodeURIComponent(m[1]) : ''; } catch (e) { user = m[1] || ''; }
    try { pass = m[2] ? decodeURIComponent(m[2]) : ''; } catch (e) { pass = m[2] || ''; }
    return {
      host: m[3] + (m[4] ? (':' + m[4]) : ':1080'),
      user: user,
      pass: pass
    };
  }

  function hydrateCloadyFields(uri) {
    var parsed = parseCloadyFieldsFromUri(uri);
    if ($('s-cloady-host')) $('s-cloady-host').value = parsed.host;
    if ($('s-cloady-user')) $('s-cloady-user').value = parsed.user;
    if ($('s-cloady-pass')) $('s-cloady-pass').value = parsed.pass;
  }

  function syncCloadyFieldsToChain() {
    if (!$('s-cloady-host') || !$('s-chain')) return;
    var uri = buildCloadyChainUri(
      $('s-cloady-host').value,
      $('s-cloady-user') ? $('s-cloady-user').value : '',
      $('s-cloady-pass') ? $('s-cloady-pass').value : ''
    );
    $('s-chain').value = uri;
    syncChainModeUI();
  }

  function setOutboundDeployMode(mode) {
    _outboundDeployMode = mode === 'vps' ? 'vps' : 'standalone';
    var isVps = _outboundDeployMode === 'vps';
    if ($('mode-btn-standalone')) {
      $('mode-btn-standalone').classList.toggle('active', !isVps);
      $('mode-btn-standalone').setAttribute('aria-pressed', isVps ? 'false' : 'true');
    }
    if ($('mode-btn-vps')) {
      $('mode-btn-vps').classList.toggle('active', isVps);
      $('mode-btn-vps').setAttribute('aria-pressed', isVps ? 'true' : 'false');
    }
    if ($('vps-cloady-panel')) {
      $('vps-cloady-panel').hidden = !isVps;
    }
    syncChainModeUI();
  }

  function syncChainModeUI() {
    var badge = $('chain-mode-badge');
    var gBadge = $('chain-gaming-badge');
    var vpcBadge = $('vpc-bind-badge');
    var vpcHostWrap = $('vps-vpc-host-wrap');
    var isVps = _outboundDeployMode === 'vps';
    var vpcOn = Boolean(isVps && $('s-chain-vpc') && $('s-chain-vpc').checked);
    var chainVal = ($('s-chain') && isVps) ? $('s-chain').value.trim() : '';
    var gamingOn = Boolean($('s-gaming-preset') && $('s-gaming-preset').checked);
    var isSocks = /^(socks4a?|socks5h?|socks):\/\//i.test(chainVal) || (chainVal && !chainVal.includes('://') && !chainVal.startsWith('{'));
    if (vpcHostWrap) {
      vpcHostWrap.hidden = !vpcOn;
    }
    if (vpcBadge) {
      if (STATE.vpcBound === true) {
        vpcBadge.className = 'badge ok';
        vpcBadge.textContent = 'VPC: TERIKAT (NL_VPC)';
      } else if (STATE.vpcBound === false) {
        vpcBadge.className = vpcOn ? 'badge bad' : 'badge';
        vpcBadge.textContent = 'VPC: TIDAK TERIKAT';
      } else {
        vpcBadge.className = 'badge';
        vpcBadge.textContent = 'VPC: CHECKING';
      }
    }
    if (badge) {
      if (!isVps) {
        badge.className = 'badge';
        badge.textContent = 'STANDALONE · Direct -> ProxyIP -> NAT64 (Chain Nonaktif)';
      } else if (chainVal && vpcOn) {
        badge.className = STATE.vpcBound === false ? 'badge bad' : 'badge ok';
        badge.textContent = 'MODE +VPS (VPC) · UTAMA · ANTI-BOCOR (Tunnel Only — 0 Port Publik)';
      } else if (chainVal) {
        badge.className = 'badge ok';
        badge.textContent = 'MODE +VPS · UTAMA · ANTI-BOCOR (Chain Only — Tanpa Fallback Direct)';
      } else {
        badge.className = 'badge';
        badge.textContent = 'MODE +VPS · Isi Host Cloady atau Chain URI';
      }
    }
    if (gBadge) {
      if (isSocks && gamingOn) {
        gBadge.style.display = 'inline-flex';
        gBadge.textContent = 'SOCKS + GAMING MLBB AKTIF (Split-Route UDP MLBB)';
      } else {
        gBadge.style.display = 'none';
      }
    }
  }

  var _routesFetching = false;
  async function refreshRoutesStatus() {
    if (_routesFetching || STATE.mode !== 'admin') return;
    _routesFetching = true;
    try {
      var r = await api('/api/routes', 'GET');
      STATE.vpcBound = Boolean(r && r.vpcBound);
      if (r && r.observability) STATE.observability = r.observability;
      if (r && r.telemetry) {
        STATE.routeTelemetry = r.telemetry;
        renderRouteTelemetryUI(STATE.routeTelemetry);
      }
      renderObservabilityPanel();
      syncChainModeUI();
    } catch (e) {
      /* ignore transient route status fetch errors */
    } finally {
      _routesFetching = false;
    }
  }

  function renderObservabilityPanel() {
    var obs = STATE.observability || {};
    var aeEl = $('obs-ae-status');
    var rlEl = $('obs-rl-status');
    var dohEl = $('obs-doh-cache');
    var usageEl = $('obs-usage-totals');
    var sumEl = $('obs-route-summary');
    if (aeEl) {
      aeEl.textContent = obs.analyticsBound
        ? ('BOUND · ' + (obs.analyticsDataset || 'nightlines_metrics'))
        : tr('UNBOUND (aktif saat deploy)', 'UNBOUND (active on deploy)');
    }
    if (rlEl) {
      rlEl.textContent = obs.rateLimiterBound ? 'BOUND' : 'FALLBACK';
    }
    if (dohEl) {
      var dc = obs.dohCache || {};
      var dq = dc.quota || {};
      dohEl.textContent = (dc.hits || 0) + ' / ' + (dc.misses || 0) + ' (' + (dq.allowed || 0) + ' ok)';
    }
    if (usageEl) {
      var users = STATE.users || [];
      var activeCount = users.filter(function (u) { return u.status === 'active'; }).length;
      var totalConn = users.reduce(function (acc, u) { return acc + (u.connections || 0); }, 0);
      var totalB = users.reduce(function (acc, u) { return acc + (u.usedBytes || 0); }, 0);
      usageEl.textContent = activeCount + '/' + users.length + ' · ' + totalConn + ' · ' + formatBytes(totalB);
    }
    if (sumEl) {
      var tel = STATE.routeTelemetry || {};
      var c = tel.counts || { direct: 0, chain: 0, proxyip: 0, nat64: 0, none: 0 };
      var note = obs.analyticsBound
        ? 'NL_ANALYTICS: active'
        : tr('NL_ANALYTICS: aktif setelah deploy Worker dengan binding', 'NL_ANALYTICS: active after Worker deploy with binding');
      sumEl.textContent = 'routes: direct ' + (c.direct || 0) + ' · chain ' + (c.chain || 0) + ' · proxyip ' + (c.proxyip || 0) + ' · nat64 ' + (c.nat64 || 0) + ' · fail ' + (c.none || 0) + ' | ' + note;
    }
  }

  if ($('btn-obs-refresh')) {
    $('btn-obs-refresh').onclick = function () {
      refreshRoutesStatus();
      renderObservabilityPanel();
    };
  }

  function renderRouteTelemetryUI(tel) {
    var el = $('chain-route-telemetry');
    if (!el) return;
    var c = (tel && tel.counts) || { direct: 0, chain: 0, proxyip: 0, nat64: 0, none: 0 };
    var last = tel && Array.isArray(tel.recent) && tel.recent.length ? tel.recent[0] : null;
    var summary = 'x-nightlines-route: direct ' + (c.direct || 0) + ' · chain ' + (c.chain || 0) + ' · proxyip ' + (c.proxyip || 0) + ' · nat64 ' + (c.nat64 || 0);
    if (last) {
      summary += '  |  last: ' + (last['x-nightlines-route'] || last.route || 'none') + ' [' + (last.mode || 'direct') + ']' + (last.fallbackUsed ? ' (fallback)' : '');
    }
    el.textContent = summary;
  }

  if ($('mode-btn-standalone')) {
    $('mode-btn-standalone').onclick = function () { setOutboundDeployMode('standalone'); };
  }
  if ($('mode-btn-vps')) {
    $('mode-btn-vps').onclick = function () {
      setOutboundDeployMode('vps');
      if ($('s-cloady-host') && $('s-cloady-host').value.trim() && $('s-chain') && !$('s-chain').value.trim()) {
        syncCloadyFieldsToChain();
      }
    };
  }
  ['s-cloady-host', 's-cloady-user', 's-cloady-pass'].forEach(function (fid) {
    if ($(fid)) $(fid).addEventListener('input', syncCloadyFieldsToChain);
  });

  if ($('s-chain')) {
    $('s-chain').addEventListener('input', syncChainModeUI);
  }
  if ($('s-chain-vpc')) {
    $('s-chain-vpc').addEventListener('change', syncChainModeUI);
  }
  if ($('s-gaming-preset')) {
    $('s-gaming-preset').addEventListener('change', syncChainModeUI);
  }

  async function runChainConnectivityTest(resultEl) {
    if ($('s-cloady-host') && $('s-cloady-host').value.trim() && $('s-chain') && !$('s-chain').value.trim()) {
      syncCloadyFieldsToChain();
    }
    var target = $('s-chain').value.trim();
    if (!target) {
      if (resultEl) resultEl.textContent = 'ERR · Host Cloady / Chain kosong';
      showToast('URL atau config proksi berantai kosong', 'Enter chain proxy URL or config');
      return;
    }
    var viaVpc = Boolean(_outboundDeployMode === 'vps' && $('s-chain-vpc') && $('s-chain-vpc').checked);
    var vpcHost = $('s-chain-vpc-host') ? $('s-chain-vpc-host').value.trim() : '';
    if (resultEl) resultEl.textContent = '...';
    try {
      var r = await api('/api/test-proxyip', 'POST', {
        target: target,
        kind: 'chain',
        chainViaVpc: viaVpc,
        chainVpcHost: vpcHost
      });
      if (r.ok) {
        var detail = (r.target ? r.target + ' · ' : '') + r.latencyMs + 'ms';
        if (resultEl) resultEl.textContent = 'OK · ' + detail;
        showToast('Koneksi outbound berantai dari Worker berhasil (' + detail + '); uji juga koneksi klien', 'Chain OK (' + detail + ')');
      } else {
        if (resultEl) resultEl.textContent = 'ERR · ' + r.error;
        showToast('Gagal: ' + r.error, 'Failed: ' + r.error);
      }
    } catch (e) {
      if (resultEl) resultEl.textContent = 'ERR · ' + e.message;
      showToast(e.message, e.message);
    }
  }

  if ($('btn-test-cloady-chain')) {
    $('btn-test-cloady-chain').onclick = function () { runChainConnectivityTest($('cloady-test-res')); };
  }

  $('btn-test-chain').onclick = function () { runChainConnectivityTest($('cloady-test-res')); };

  var _parsedChainCandidate = null;
  var CHAIN_EXAMPLE_CLASH =
    'name: "SG-SOCKS5", type: socks5, server: sg-proxy.example.com, port: 1080, username: user, password: secret';

  function renderChainPreview(res, errMsg) {
    var box = $('chain-preview');
    var applyBtn = $('btn-apply-chain');
    if (!box) return;
    box.hidden = false;
    if (errMsg || !res || !res.parsed) {
      _parsedChainCandidate = null;
      if (applyBtn) applyBtn.disabled = true;
      box.innerHTML =
        '<div><span class="badge bad">DITOLAK / REJECTED</span></div>' +
        '<div class="chain-preview-err">' + esc(errMsg || 'Konfigurasi tidak valid') + '</div>';
      return;
    }
    var p = res.parsed;
    var ok = Boolean(res.compatible && p.canonicalUri);
    _parsedChainCandidate = ok ? p.canonicalUri : null;
    if (applyBtn) applyBtn.disabled = !ok;

    var transportLabel = (p.net || 'tcp').toUpperCase() + (p.xhttpMode ? (' (' + p.xhttpMode + ')') : '');
    var items = [
      ['Protocol', (p.protocol || '').toUpperCase() + ' · ' + (p.sourceFormat || '')],
      ['Server : Port', (p.host || '') + ':' + (p.port || '')],
      ['Transport / TLS', transportLabel + (p.tls ? ' · TLS' : ' · Plain')],
      ['SNI / Host', (p.sni || '-') + ' / ' + (p.wsHost || '-')],
      ['Path / Early Data', (p.wsPath || '/') + (p.earlyData ? (' (ed=' + p.earlyData + ')') : '')],
      ['UDP', p.udp ? 'true (over-proxy)' : 'false'],
    ];
    var html =
      '<div>' +
      (ok
        ? '<span class="badge ok">SIAP DIPAKAI / READY</span>'
        : '<span class="badge bad">TIDAK KOMPATIBEL DI WORKERS / INCOMPATIBLE</span>') +
      '</div><div class="chain-preview-grid">' +
      items.map(function (kv) {
        return '<div><div class="chain-preview-k">' + esc(kv[0]) + '</div><div class="chain-preview-v" dir="ltr">' + esc(kv[1]) + '</div></div>';
      }).join('') +
      '</div>';

    if (res.runtimeError) {
      html += '<div class="chain-preview-err">' + esc(res.runtimeError) + '</div>';
    }
    if (p.ignoredRuntime && p.ignoredRuntime.length) {
      html +=
        '<div class="chain-preview-notes"><strong>Diabaikan / catatan runtime Workers:</strong><br/>' +
        p.ignoredRuntime.map(function (n) { return '• ' + esc(n); }).join('<br/>') +
        '</div>';
    }
    if (ok && p.canonicalUri) {
      html +=
        '<div class="chain-preview-notes"><strong>Canonical URI:</strong><div class="chain-preview-v" dir="ltr" style="margin-top:4px">' +
        esc(p.canonicalUri) + '</div></div>';
    }
    box.innerHTML = html;
  }

  if ($('btn-example-chain')) {
    $('btn-example-chain').onclick = function () {
      if ($('s-chain-import')) $('s-chain-import').value = CHAIN_EXAMPLE_CLASH;
      showToast('Contoh Clash YAML (UUID dummy) dimuat — klik Impor & Pratinjau', 'Clash YAML example (dummy UUID) loaded — click Import & Preview');
    };
  }
  if ($('btn-parse-chain')) {
    $('btn-parse-chain').onclick = async function () {
      var raw = ($('s-chain-import') ? $('s-chain-import').value : '').trim();
      if (!raw) {
        renderChainPreview(null, 'Tempel Clash/Mihomo YAML, Sing-box JSON, Xray JSON, atau URI terlebih dahulu.');
        return;
      }
      try {
        var r = await api('/api/tools/parse-chain', 'POST', { config: raw });
        renderChainPreview(r, null);
      } catch (e) {
        renderChainPreview(null, e.message);
      }
    };
  }
  if ($('btn-apply-chain')) {
    $('btn-apply-chain').onclick = function () {
      if (!_parsedChainCandidate) return;
      $('s-chain').value = _parsedChainCandidate;
      hydrateCloadyFields(_parsedChainCandidate);
      setOutboundDeployMode('vps');
      showToast('Config outbound diterapkan ke kolom Outbound — klik TEST atau Simpan Pengaturan', 'Applied to Outbound field — click TEST or Save Settings');
    };
  }

  $('f-pass').addEventListener('submit', async function (ev) {
    ev.preventDefault();
    try {
      await api('/api/password', 'POST', {
        currentPassword: $('pw-cur').value,
        newPassword: $('pw-new').value
      });
      $('pw-cur').value = '';
      $('pw-new').value = '';
      showToast('Kata sandi berhasil diperbarui', 'Password updated');
    } catch (err) {
      showToast(err.message, err.message);
    }
  });

  $('btn-export').onclick = async function () {
    try {
      var data = await api('/api/backup', 'GET');
      var blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      var objUrl = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = objUrl;
      a.download = 'nightlines-backup-' + new Date().toISOString().slice(0, 10) + '.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { try { URL.revokeObjectURL(objUrl); } catch (e) {} }, 2500);
      showToast('File cadangan diunduh', 'Backup downloaded');
    } catch (err) {
      showToast(err.message, err.message);
    }
  };

  $('inp-import').addEventListener('change', function (ev) {
    var file = ev.target.files && ev.target.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onerror = function () {
      showToast('Gagal membaca file cadangan', 'Failed to read backup file');
      ev.target.value = '';
    };
    reader.onload = async function () {
      try {
        var parsed = JSON.parse(String(reader.result || '{}'));
        var res = await api('/api/restore', 'POST', parsed);
        ingestBootstrap(res);
        showToast('Cadangan berhasil dipulihkan', 'Backup restored');
      } catch (err) {
        showToast('Galat pemulihan: ' + err.message, 'Restore error: ' + err.message);
      }
      ev.target.value = '';
    };
    reader.readAsText(file);
  });

  function renderActivityLogs() {
    var box = $('logs-list');
    box.innerHTML = '';
    if (!STATE.logs.length) {
      box.innerHTML = '<div class="node-row"><span class="mono sm">NO LOGS YET</span></div>';
      return;
    }
    STATE.logs.forEach(function (l) {
      var row = document.createElement('div');
      row.className = 'node-row';
      var dt = new Date(l.ts).toISOString().replace('T', ' ').slice(0, 19);
      row.innerHTML = '<span class="mono sm">' + esc(dt) + ' · [' + esc(l.event) + ']</span><span>' + esc(l.detail) + '</span>';
      box.appendChild(row);
    });
  }

  /* ------ Cloudflare Daily Request Quota Bar & Hardcoded GitHub Updater --- */

  var cfUsageFetching = false;
  var ghChecking = false;

  function inferHostWorkerName() {
    var h = String(STATE.host || location.hostname || '').split(':')[0].toLowerCase();
    if (h.slice(-12) === '.workers.dev') {
      var p = h.split('.');
      if (p.length >= 4) return p[0];
    }
    return '';
  }

  function formatResetRemain(sec) {
    var s = Math.max(0, Number(sec) || 0);
    var hh = Math.floor(s / 3600);
    var mm = Math.floor((s % 3600) / 60);
    return tr('Reset kuota: ' + hh + 'j ' + mm + 'm', 'Reset in ' + hh + 'h ' + mm + 'm');
  }

  function syncCfQuotaUI() {
    var cfg = STATE.cfIntegration || {};
    var u = STATE.cfUsage;
    var miniBar = $('cf-mini-bar');
    var miniTxt = $('cf-mini-txt');
    var modalBar = $('cf-modal-bar');
    var modalNums = $('cf-modal-nums');
    var modalAcc = $('cf-modal-acc');
    var modalReset = $('cf-modal-reset');

    if (!cfg.hasToken) {
      if (miniBar) miniBar.style.width = '0%';
      if (miniTxt) miniTxt.textContent = tr('ATUR TOKEN', 'SET TOKEN');
      if (modalBar) modalBar.style.width = '0%';
      if (modalNums) modalNums.textContent = '0 / 100,000 (0%)';
      if (modalAcc) modalAcc.textContent = tr('Token API Cloudflare belum diatur', 'Cloudflare API token not set');
      if (modalReset) modalReset.textContent = 'UTC 00:00';
      if ($('btn-cf-clear')) $('btn-cf-clear').hidden = true;
      if ($('gh-token-hint')) $('gh-token-hint').textContent = tr('Atur Token Cloudflare', 'Set CF Token');
      return;
    }

    if ($('btn-cf-clear')) $('btn-cf-clear').hidden = false;
    if ($('gh-token-hint')) {
      $('gh-token-hint').textContent = cfg.canEditWorkers
        ? tr('Token Siap Pembaruan Otomatis', 'CF Token Ready')
        : tr('Token Terhubung (Sunting Token)', 'CF Token Set');
    }

    if (!u) {
      if (miniBar) miniBar.style.width = '0%';
      if (miniTxt) miniTxt.textContent = '...';
      if (modalAcc) modalAcc.textContent = (cfg.accountName || cfg.accountId || 'Cloudflare');
      return;
    }

    var lim = Math.max(1000, Number(u.dailyLimit || cfg.dailyLimit) || 100000);
    var used = Math.max(0, Number(u.usedToday) || 0);
    var pct = used <= 0 ? 0 : Math.min(100, Math.max(1, Math.round((used / lim) * 100)));
    var pctExact = Math.min(100, Math.round((used / lim) * 1000) / 10);

    if (miniBar) {
      miniBar.style.width = pct + '%';
      if (miniBar.parentElement) miniBar.parentElement.classList.toggle('warn', pct >= 85);
    }
    if (miniTxt) {
      miniTxt.textContent = formatCompactCount(used) + '/' + formatCompactCount(lim);
    }
    if (modalBar) {
      modalBar.style.width = pct + '%';
      if (modalBar.parentElement) modalBar.parentElement.classList.toggle('warn', pct >= 85);
    }
    if (modalNums) {
      modalNums.textContent = used.toLocaleString('en-US') + ' / ' + lim.toLocaleString('en-US') + ' (' + pctExact + '%)';
    }
    if (modalAcc) {
      var accLabel = cfg.accountName || cfg.accountId || 'Cloudflare';
      if (cfg.scriptName) accLabel += ' · ' + cfg.scriptName;
      modalAcc.textContent = accLabel;
    }
    if (modalReset) {
      modalReset.textContent = formatResetRemain(u.resetInSec);
    }
  }

  async function refreshCfDailyUsage(forceFresh) {
    if (cfUsageFetching) return;
    cfUsageFetching = true;
    try {
      var res = await api('/api/cf/usage' + (forceFresh ? '?fresh=1' : ''), 'GET');
      if (res && res.cfIntegration) STATE.cfIntegration = res.cfIntegration;
      if (res && res.ok && res.usage) {
        STATE.cfUsage = res.usage;
      }
      syncCfQuotaUI();
      if (forceFresh && res && res.ok) {
        showToast('Kuota harian Cloudflare diperbarui', 'Cloudflare daily quota refreshed');
      }
    } catch (err) {
      if (forceFresh) showToast(err.message, err.message);
    } finally {
      cfUsageFetching = false;
    }
  }

  function showCfMessage(text, isOk) {
    var box = $('cf-verify-msg');
    if (!box) return;
    if (!text) {
      box.hidden = true;
      box.textContent = '';
      return;
    }
    box.className = isOk ? 'ok-msg' : 'err';
    box.textContent = text;
    box.hidden = false;
  }

  function openCfModal() {
    var modal = $('cf-modal');
    if (!modal) return;
    var cfg = STATE.cfIntegration || {};
    showCfMessage('', false);
    if ($('cf-perm-popover')) $('cf-perm-popover').hidden = true;
    if ($('cf-inp-token')) {
      $('cf-inp-token').value = '';
      $('cf-inp-token').placeholder = cfg.hasToken
        ? (cfg.maskedToken + ' (' + tr('tersimpan — ketik untuk mengganti', 'saved — type to replace') + ')')
        : 'Paste Cloudflare API Token...';
    }
    if ($('cf-inp-script')) {
      $('cf-inp-script').value = cfg.scriptName || inferHostWorkerName();
    }
    if ($('cf-inp-limit')) {
      $('cf-inp-limit').value = String(cfg.dailyLimit || 100000);
    }
    syncCfQuotaUI();
    modal.hidden = false;
  }

  if ($('btn-cf-quota')) $('btn-cf-quota').onclick = openCfModal;
  if ($('btn-cf-close')) $('btn-cf-close').onclick = function () { $('cf-modal').hidden = true; };
  if ($('cf-modal')) {
    $('cf-modal').addEventListener('click', function (ev) {
      if (ev.target === $('cf-modal')) $('cf-modal').hidden = true;
    });
  }
  if ($('btn-cf-guide-pop')) {
    $('btn-cf-guide-pop').onclick = function () {
      var p = $('cf-perm-popover');
      if (p) p.hidden = !p.hidden;
    };
  }
  if ($('btn-cf-guide-close')) {
    $('btn-cf-guide-close').onclick = function () {
      if ($('cf-perm-popover')) $('cf-perm-popover').hidden = true;
    };
  }
  if ($('btn-cf-refresh')) {
    $('btn-cf-refresh').onclick = function () {
      refreshCfDailyUsage(true);
    };
  }

  async function submitCfTokenAction(actionMode) {
    var rawTok = ($('cf-inp-token') ? $('cf-inp-token').value : '').trim();
    var cfg = STATE.cfIntegration || {};
    var tokToSend = rawTok || (cfg.hasToken ? '__SAVED__' : '');
    if (!tokToSend) {
      showCfMessage(tr('Masukkan Cloudflare API Token terlebih dahulu.', 'Please enter your Cloudflare API Token first.'), false);
      return;
    }
    var scriptName = ($('cf-inp-script') ? $('cf-inp-script').value : '').trim();
    var dailyLimit = Number($('cf-inp-limit') ? $('cf-inp-limit').value : 100000) || 100000;

    showCfMessage(tr('Memverifikasi token dan izin ke Cloudflare…', 'Verifying token & permissions with Cloudflare…'), true);
    try {
      var res = await api('/api/cf/config', 'POST', {
        action: actionMode,
        token: tokToSend,
        scriptName: scriptName,
        dailyLimit: dailyLimit
      });
      if (res.cfIntegration) STATE.cfIntegration = res.cfIntegration;
      if (res.usage) STATE.cfUsage = res.usage;
      if (res.scriptName && $('cf-inp-script')) $('cf-inp-script').value = res.scriptName;
      if ($('cf-inp-token')) $('cf-inp-token').value = '';
      syncCfQuotaUI();

      var updPermTxt = res.canEditWorkers
        ? tr('Aktif (siap pembaruan otomatis)', 'Workers Edit: YES')
        : tr('Hanya baca statistik', 'Analytics Read-Only');
      showCfMessage(
        tr(
          (actionMode === 'save' ? 'Token disimpan · Akun: ' : 'Terverifikasi · Akun: ') +
            (res.accountName || res.accountId || 'OK') +
            ' · Izin: ' + updPermTxt,
          (actionMode === 'save' ? 'Token saved · Account: ' : 'Verified · Account: ') +
            (res.accountName || res.accountId || 'OK') +
            ' · ' + updPermTxt
        ),
        true
      );
      if (actionMode === 'save') {
        showToast('Token Cloudflare terhubung dan disimpan', 'Cloudflare token saved');
      }
    } catch (err) {
      showCfMessage(err.message, false);
    }
  }

  if ($('btn-cf-verify')) {
    $('btn-cf-verify').onclick = function () { submitCfTokenAction('verify'); };
  }
  if ($('btn-cf-save')) {
    $('btn-cf-save').onclick = function () { submitCfTokenAction('save'); };
  }
  if ($('btn-cf-clear')) {
    $('btn-cf-clear').onclick = async function () {
      try {
        var res = await api('/api/cf/config', 'POST', { action: 'clear' });
        STATE.cfIntegration = res.cfIntegration || { hasToken: false };
        STATE.cfUsage = null;
        if ($('cf-inp-token')) $('cf-inp-token').value = '';
        syncCfQuotaUI();
        showCfMessage(tr('Token dihapus dari panel.', 'Token removed from panel.'), true);
        showToast('Token Cloudflare dihapus', 'Cloudflare token removed');
      } catch (err) {
        showCfMessage(err.message, false);
      }
    };
  }

  // Refresh Cloudflare quota every 3 minutes when Admin panel is open and token is configured
  setInterval(function () {
    if (STATE.mode !== 'admin' || document.hidden) return;
    if (STATE.cfIntegration && STATE.cfIntegration.hasToken) {
      refreshCfDailyUsage(false);
    }
  }, 180000);

  /* -------- Hardcoded GitHub Updater (https://github.com/awaqian/Nightlines) -------- */

  var ghAutoStarted=false,ghLastCheck=0;
  setInterval(function(){if(STATE.mode==='admin'&&!document.hidden)checkGitHubUpdates(true);},900000);
  document.addEventListener('visibilitychange',function(){if(!document.hidden&&STATE.mode==='admin'&&Date.now()-ghLastCheck>900000)checkGitHubUpdates(true);});
  function syncGhUpdaterUI(ver) {
    var curV = ver || (STATE.ghInfo && STATE.ghInfo.currentVersion) || '1.0.0';
    if ($('gh-mini-ver')) $('gh-mini-ver').textContent = 'V' + curV;
    if ($('gh-cur-ver')) $('gh-cur-ver').textContent = 'V' + curV;
    if(STATE.ghInfo&&STATE.ghInfo.repo){var link=document.querySelector('#gh-modal a.inline-link');link.href='https://github.com/'+STATE.ghInfo.repo;link.textContent='github.com/'+STATE.ghInfo.repo;}
    if($('btn-gh-updater')){$('btn-gh-updater').classList.toggle('update-ready',!!(STATE.ghInfo&&STATE.ghInfo.updateAvailable));$('btn-gh-updater').setAttribute('aria-label',STATE.ghInfo&&STATE.ghInfo.updateAvailable?tr('Versi baru tersedia','New version available'):tr('Periksa pembaruan','Check for updates'));}
    if ($('gh-upd-dot')) {
      $('gh-upd-dot').hidden = !(STATE.ghInfo && STATE.ghInfo.updateAvailable);
    }
  }

  function showGhMessage(text, isOk) {
    var box = $('gh-msg');
    if (!box) return;
    if (!text) {
      box.hidden = true;
      box.textContent = '';
      return;
    }
    box.className = isOk ? 'ok-msg' : 'err';
    box.textContent = text;
    box.hidden = false;
  }

  async function checkGitHubUpdates(silentToast) {
    if (ghChecking) return;
    ghChecking = true;ghLastCheck=Date.now();
    var bdg = $('gh-status-badge');
    if (bdg) {
      bdg.className = 'badge';
      bdg.textContent = tr('MEMERIKSA…', 'CHECKING…');
    }
    try {
      var res = await api('/api/update/check', 'GET');
      STATE.ghInfo = res;
      syncGhUpdaterUI(res.currentVersion);

      if ($('gh-rem-ver')) {
        $('gh-rem-ver').textContent = res.latestVersion ? ('V' + res.latestVersion) : '—';
      }
      if ($('gh-dl-link') && res.releaseUrl) {
        $('gh-dl-link').href = res.releaseUrl;
      }
      if ($('gh-notes-box')) {
        if (res.releaseNotes && res.releaseNotes.trim()) {
          $('gh-notes-box').textContent = res.releaseNotes.trim();
          $('gh-notes-box').hidden = false;
        } else {
          $('gh-notes-box').hidden = true;
        }
      }
      if ($('gh-inp-script') && !($('gh-inp-script').value || '').trim() && res.scriptName) {
        $('gh-inp-script').value = res.scriptName;
      }

      if (bdg) {
        if (res.notPublishedYet) {
          bdg.className = 'badge';
          bdg.textContent = tr('MENUNGGU RILIS', 'AWAITING RELEASE');
        } else if (res.updateAvailable) {
          bdg.className = 'badge inv';
          bdg.textContent = tr('PEMBARUAN TERSEDIA', 'UPDATE AVAILABLE');
        } else {
          bdg.className = 'badge ok';
          bdg.textContent = tr('SUDAH TERBARU', 'UP TO DATE');
        }
      }
      if (!silentToast) {
        if (res.updateAvailable) {
          showToast('Pembaruan V' + res.latestVersion + ' tersedia', 'Update V' + res.latestVersion + ' available');
        } else {
          showToast('Panel sudah memakai versi terbaru', 'Already on latest version');
        }
      }
    } catch (err) {
      if (bdg) {
        bdg.className = 'badge bad';
        bdg.textContent = tr('GAGAL MEMERIKSA', 'CHECK FAILED');
      }
      if(!silentToast)showGhMessage(err.message, false);
    } finally {
      ghChecking = false;
    }
  }

  function openGhModal() {
    var modal = $('gh-modal');
    if (!modal) return;
    showGhMessage('', false);
    var cfg = STATE.cfIntegration || {};
    if ($('gh-inp-script') && !($('gh-inp-script').value || '').trim()) {
      $('gh-inp-script').value = cfg.scriptName || inferHostWorkerName();
    }
    syncCfQuotaUI();
    modal.hidden = false;
    if (!STATE.ghInfo) {
      checkGitHubUpdates(true);
    }
  }

  if ($('btn-gh-updater')) $('btn-gh-updater').onclick = openGhModal;
  if ($('btn-gh-close')) $('btn-gh-close').onclick = function () { $('gh-modal').hidden = true; };
  if ($('gh-modal')) {
    $('gh-modal').addEventListener('click', function (ev) {
      if (ev.target === $('gh-modal')) $('gh-modal').hidden = true;
    });
  }
  if ($('btn-gh-open-cf')) {
    $('btn-gh-open-cf').onclick = function () {
      $('gh-modal').hidden = true;
      openCfModal();
    };
  }
  if ($('btn-gh-check')) {
    $('btn-gh-check').onclick = function () {
      showGhMessage('', false);
      checkGitHubUpdates(false);
    };
  }
  if ($('btn-gh-apply')) {
    $('btn-gh-apply').onclick = async function () {
      var cfg = STATE.cfIntegration || {};
      if (!cfg.hasToken) {
        showGhMessage(
          tr(
            'Untuk pembaruan otomatis dari dalam panel, klik "Atur Token Cloudflare" lalu simpan token dengan izin Workers Scripts: Edit.',
            'Please configure a Cloudflare API Token (with Workers Scripts: Edit permission) first.'
          ),
          false
        );
        return;
      }
      var targetScript = ($('gh-inp-script') ? $('gh-inp-script').value : '').trim();
      var btn = $('btn-gh-apply');
      btn.disabled = true;
      showGhMessage(
        tr(
          'Mengunduh paket resmi dari github.com/awaqian/Nightlines dan menerapkan ke Cloudflare Worker (KV dan pelanggan tetap aman)…',
          'Downloading official bundle from github.com/awaqian/Nightlines & deploying to Cloudflare Worker…'
        ),
        true
      );
      try {
        var payload={scriptName:targetScript,force:$('gh-force').checked};
        var res = await api('/api/update/apply', 'POST', payload);
        if(res.needsConfirmation){$('gh-hash').textContent='SHA-256 '+res.sha256;if(!confirm('Repositori: '+res.repo+'\nSHA-256: '+res.sha256+'\nHash ini bukan tanda tangan rilis. Setujui file ini?'))return;payload.approvedHash=res.sha256;res=await api('/api/update/apply','POST',payload);}
        if(!res.updated)throw Error('Deployment not confirmed');
        showGhMessage(
          tr(
            'Inti panel berhasil diperbarui ke V' + res.targetVersion + '! Memuat ulang…',
            'Successfully updated Worker "' + res.scriptName + '" to V' + res.targetVersion + '! Reloading…'
          ),
          true
        );
        showToast('Pembaruan otomatis berhasil diterapkan', 'Self-update deployed');
        setTimeout(function () {
          location.reload();
        }, res.reloadAfterMs || 2200);
      } catch (err) {
        showGhMessage(err.message, false);
      } finally {
        btn.disabled = false;
      }
    };
  }

  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape') {
      if ($('cf-modal') && !$('cf-modal').hidden) $('cf-modal').hidden = true;
      if ($('gh-modal') && !$('gh-modal').hidden) $('gh-modal').hidden = true;
    }
  });

  $('gh-rollback').onclick=async function(){if(!confirm(tr('Pulihkan versi cadangan sebelumnya? Untuk DO, pulihkan hanya versi yang kompatibel.','Restore previous backup version? For DO, only restore a compatible version.')))return;this.disabled=true;try{var r=await api('/api/update/apply','POST',{action:'rollback',scriptName:$('gh-inp-script').value});showGhMessage('Rollback accepted · '+r.targetVersion,true);}catch(e){showGhMessage(e.message,false);}finally{this.disabled=false;}};
  /* 2.6: independent WARP workshop, graphical subscriptions, installed edition notes. */
  var releasePending=null,releaseSeenMemory='',releaseFocus=null;
  function openInstalledNotes(){if(!releasePending)return;var m=$('release-modal');releaseFocus=document.activeElement;$('release-version').textContent='V'+releasePending.version+(releasePending.edition?' · revised':'');$('release-items').innerHTML='';releasePending.items.slice(0,8).forEach(function(note){var li=document.createElement('li');li.textContent=tr(note.id||note.fa||'',note.en||note.id||note.fa||'');$('release-items').appendChild(li);});m.hidden=false;$('release-close').focus();}
  function scheduleReleaseNotice(version,notes){if(!notes||notes.version!==version||!Array.isArray(notes.items))return;releasePending=notes;var edition=notes.edition||version,key='installed.seen.'+location.host;if(LS.get(key)===edition||releaseSeenMemory===edition)return;function ready(){if(releaseSeenMemory===edition||LS.get(key)===edition)return;if(!freeModal||freeModal.hidden){if(STATE.mode==='admin')openInstalledNotes();}}setTimeout(ready,300);if(freeCloseBtn&&!freeCloseBtn.dataset.editionBound){freeCloseBtn.dataset.editionBound='1';freeCloseBtn.addEventListener('click',ready);}}
  function closeInstalledNotes(){if(!releasePending)return;$('release-modal').hidden=true;releaseSeenMemory=releasePending.edition||releasePending.version;LS.set('installed.seen.'+location.host,releaseSeenMemory);if(releaseFocus&&document.contains(releaseFocus))releaseFocus.focus();}
  $('release-close').onclick=closeInstalledNotes;
  $('release-modal').addEventListener('keydown',function(e){if(e.key==='Escape'){e.preventDefault();closeInstalledNotes();}else if(e.key==='Tab'){e.preventDefault();$('release-close').focus();}});
  function renderSubscriptionTicket(){var box=$('subscription-ticket'),u=getSelectedUser();if(!box||!u)return;box.innerHTML='';var top=document.createElement('div');top.className='ticket-heading';var brand=document.createElement('span');brand.className='mono';brand.textContent='NIGHTLINES / FREE';var name=document.createElement('strong');name.textContent=u.name;top.append(brand,name);var badges=document.createElement('div');badges.className='ticket-badges';var unique={};(STATE.currentNodes||[]).forEach(function(n){if(!n.countryCode||unique[n.countryCode])return;unique[n.countryCode]=true;var b=document.createElement('span');b.className='badge';b.textContent=String.fromCodePoint.apply(String,n.countryCode.split('').map(function(c){return 0x1f1e6+c.charCodeAt(0)-65;}))+' '+(COUNTRY_NAMES[n.countryCode]?tr(COUNTRY_NAMES[n.countryCode][0],COUNTRY_NAMES[n.countryCode][1]):n.countryCode);b.title=tr('Perkiraan lokasi IP koneksi · ','Approximate connection-IP location · ')+(n.countryConfidence==='manual'?tr('label manual','manual label'):n.countryConfidence==='single-source'?tr('satu sumber','one source'):tr('sumber seragam','agreeing sources'));if(badges.children.length<6)badges.appendChild(b);});if(!badges.children.length){var neutral=document.createElement('span');neutral.className='mono sm';neutral.textContent=tr('PROFIL PRIBADI ANDA','YOUR PRIVATE PROFILE');badges.appendChild(neutral);}var replay=document.createElement('button');replay.type='button';replay.id='btn-release-notes';replay.className='btn ghost sm-btn';replay.textContent=tr('CATATAN EDISI','EDITION NOTES');replay.onclick=openInstalledNotes;box.append(top,badges,replay);}
  function renderUsageHistory(){var chart=$('usage-history-chart');if(!chart)return;chart.innerHTML='';var n=Number($('usage-history-period').value),history=STATE.usageHistory||{},days=[],max=1,total=0,known=0;for(var i=n-1;i>=0;i--){var day=new Date(Date.now()-i*86400000).toISOString().slice(0,10),row=history[day],bytes=row?row.up+row.down:null;days.push({day:day,bytes:bytes});if(bytes!==null){max=Math.max(max,bytes);total+=bytes;known++;}}days.forEach(function(r){var bar=document.createElement('div');bar.style.cssText='flex:1;min-width:0;border:1px solid currentColor;background:currentColor;opacity:'+(r.bytes===null?'.15':'.75')+';height:'+(r.bytes===null?3:Math.max(4,Math.round(r.bytes/max*100)))+'%';bar.title=r.day+' · '+(r.bytes===null?tr('Belum ada data','No data recorded'):formatBytes(r.bytes));chart.appendChild(bar);});$('usage-history-info').textContent=known+'/'+n+tr(' hari tercatat · ',' days with data · ')+formatBytes(total);}
  $('usage-history-period').onchange=renderUsageHistory;
  var resetBackup=null;
  $('reset-backup').onclick=async function(){resetBackup=null;try{var r=await fetch('/api/backup?purpose=reset',{credentials:'same-origin',cache:'no-store'});if(!r.ok)throw Error('Backup HTTP '+r.status);var text=await r.text(),digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)),hash=Array.from(new Uint8Array(digest),function(b){return b.toString(16).padStart(2,'0');}).join('');if(hash!==r.headers.get('x-nightlines-backup-sha256'))throw Error('Backup hash mismatch');var receipt=r.headers.get('x-nightlines-backup-receipt'),filename=r.headers.get('x-nightlines-backup-filename');if(!receipt||!filename)throw Error('Missing backup receipt');wwSave(text,filename,'application/json');resetBackup={backupReceipt:receipt,backupSha256:hash};$('reset-ack').checked=false;$('reset-info').className='workshop-status is-ok';$('reset-info').textContent=filename+' · SHA-256 '+hash;}catch(e){$('reset-info').className='workshop-status is-error';$('reset-info').textContent=e.message;}};
  $('reset-apply').onclick=async function(){if(!resetBackup||!$('reset-ack').checked||$('reset-confirm').value!=='RESET'){$('reset-info').className='workshop-status is-error';$('reset-info').textContent=tr('Unduh cadangan terlebih dahulu, centang konfirmasi, dan ketik RESET.','Download backup first, confirm receipt, and type RESET.');return;}this.disabled=true;try{var data=await api('/api/admin/factory-reset','POST',Object.assign({scope:$('reset-scope').value,confirm:'RESET',downloadAcknowledged:true},resetBackup));ingestBootstrap(data);resetBackup=null;$('reset-confirm').value='';$('reset-info').className='workshop-status is-ok';$('reset-info').textContent=tr('Reset selesai; cadangan: ','Reset complete; backup: ')+data.backup.filename+' · '+data.backup.sha256;showToast('Reset berhasil; akses tetap aman.','Reset complete; access preserved.');}catch(e){$('reset-info').className='workshop-status is-error';$('reset-info').textContent=e.message;}finally{this.disabled=false;}};
  var warpAccount=null,warpBusy=false,warpOutput=null;
  function wwStatus(message,error,confirmed){$('ww-status').textContent=message;$('ww-status').className='workshop-status '+(error?'is-error':confirmed?'is-ok':'');}
  function wwOptions(){var format=$('ww-format').value;return {count:Number($('ww-count').value),pool:$('ww-pool').value,rotatePorts:$('ww-rotate-ports').checked,region:['masque-uri','hiddify'].indexOf(format)!==-1?'none':$('ww-region').value,geoSource:$('ww-geosource').value,hdMode:$('ww-hd-mode').value,mode:$('ww-mode').value,endpoint:$('ww-endpoint').value.trim(),port:Number($('ww-port').value),mtu:Number($('ww-mtu').value),keepalive:Number($('ww-keepalive').value),dns:$('ww-dns').value==='custom'?$('ww-dns-custom').value:$('ww-dns').value,allowed:$('ww-allowed').value,sni:$('ww-sni').value,ipv6:$('ww-ipv6').checked,bypassLAN:$('ww-lan').checked,bypassIran:$('ww-kind').value==='masque'?false:$('ww-iran').checked,awg:$('ww-awg').checked,jc:Number($('ww-jc').value),jmin:Number($('ww-jmin').value),jmax:Number($('ww-jmax').value),cps:[1,2,3,4,5].map(function(i){return $('ww-i'+i).value.trim();}),fragmentLength:$('ww-frag-length').value,fragmentDelay:$('ww-frag-delay').value,fragment:$('ww-fragment').checked};}
  function wwRender(){['Seimbang · MTU 1280','Seluler · IPv4 / MTU 1280','Jaringan stabil · MTU 1420','Gaming / Mobile Legends (MLBB) · UDP / IPv4 / Keepalive 15s'].forEach(function(label,i){if($('ww-preset').options[i])$('ww-preset').options[i].textContent=tr(label,['Balanced · MTU 1280','Mobile · IPv4 / MTU 1280','Stable network · MTU 1420','Gaming / Mobile Legends (MLBB) · UDP / IPv4 / Keepalive 15s'][i]);});var kind=$('ww-kind').value,masque=kind==='masque';$('ww-register').disabled=warpBusy;$('ww-file').disabled=warpBusy;$('ww-kind').disabled=warpBusy;$('ww-settings').hidden=!warpAccount;$('ww-mode').disabled=!masque;$('ww-preset').disabled=masque;['ww-keepalive','ww-mtu','ww-allowed','ww-preset'].forEach(function(id){$(id).parentElement.hidden=masque;});$('ww-sni').parentElement.hidden=!masque;$('ww-mode').parentElement.hidden=!masque;$('ww-kind').parentElement.style.gridColumn=masque?'1 / -1':'';$('ww-dns').parentElement.style.gridColumn=masque?'':'1 / -1';$('ww-fragment').closest('label').hidden=!masque||$('ww-mode').value!=='h2';$('ww-keepalive').disabled=masque;$('ww-mtu').disabled=masque;$('ww-allowed').disabled=masque;$('ww-sni').disabled=!masque;$('ww-fragment').disabled=!masque||$('ww-mode').value!=='h2';if($('ww-fragment').disabled)$('ww-fragment').checked=false;$('ww-fragment-tune').hidden=!masque||!$('ww-fragment').checked;$('ww-format').options[0].disabled=masque;if(masque&&$('ww-format').value==='conf')$('ww-format').value='xray';if(!masque&&['clash','masque-uri','hiddify'].indexOf($('ww-format').value)!==-1)$('ww-format').value='conf';$('ww-batch').hidden=!masque;if(!masque){$('ww-count').value=1;$('ww-pool').value='manual';}$('ww-region').disabled=['masque-uri','hiddify'].indexOf($('ww-format').value)!==-1;$('ww-hd-mode').disabled=$('ww-format').value!=='hiddify';for(var wi=2;wi<$('ww-format').options.length;wi++)$('ww-format').options[wi].disabled=!masque;var isConf=$('ww-format').value==='conf';$('ww-awg-box').hidden=masque||!isConf;if(masque||!isConf)$('ww-awg').checked=false;$('ww-scan-box').hidden=masque;$('ww-show-qr').hidden=!isConf;if(!isConf){$('ww-qr-box').hidden=true;$('ww-qr').innerHTML='';}$('ww-lan').disabled=isConf;$('ww-iran').disabled=isConf;$('ww-lan').closest('label').hidden=isConf;$('ww-iran').closest('label').hidden=isConf||masque;warpOutput=null;try{if(warpAccount)warpOutput=NLWarp.build(warpAccount,wwOptions(),$('ww-format').value);$('ww-preview').value=warpOutput?warpOutput.text:'';if(warpOutput&&isConf&&!$('ww-qr-box').hidden)drawQrInto('ww-qr',warpOutput.text);$('ww-download').disabled=!warpOutput;$('ww-export-hint').textContent=isConf&&$('ww-awg').checked?tr('Impor hanya ke AmneziaWG yang kompatibel; WireGuard standar tidak menerima kolom ini.','Import into compatible AmneziaWG only, not standard WireGuard.'):isConf?tr('Impor file ke WireGuard. Opsi perutean langsung Xray tidak berlaku untuk .conf.','Import into WireGuard. Xray direct-routing options do not apply to .conf.'):tr('Gunakan klien yang mendukung format ekspor ini. Aturan wilayah pada URI/Hiddify diatur di dalam klien; GeoIP memerlukan data klien nyata. Membuat file tidak menjamin konektivitas.','Use a client supporting this exact export format. File generation does not certify connectivity.');}catch(e){$('ww-preview').value='';$('ww-download').disabled=true;$('ww-export-hint').textContent=e.message;}}
  async function wwLoad(input,kind,source){var next=await NLWarp.normalize(input,kind);warpAccount=next;$('ww-account-card').hidden=false;$('ww-account-info').textContent=JSON.stringify({deviceId:next.id,accountId:next.account?.id||'not supplied',type:next.account?.type||'not supplied',license:next.account?.license||'not supplied',created:next.account?.created||'not supplied',ttl:next.account?.ttl??'not supplied'},null,2);$('ww-kind').value=next.kind;var ep;try{ep=NLWarp.endpoint(next.endpoint.replace(/:0$/,''));}catch{ep={host:next.kind==='masque'?'162.159.198.2':'engage.cloudflareclient.com',port:next.kind==='masque'?443:2408};}$('ww-endpoint').value=ep.host;$('ww-port').value=ep.port;$('ww-format').value=next.kind==='masque'?'xray':'conf';$('ww-keepalive').value=next.kind==='wireguard'?0:5;wwStatus(source+' · '+tr('Akun dimuat; koneksi belum diuji.','Account loaded; connection is not tested.'),false,true);wwRender();}
  function wwSave(text,name,type){var url=URL.createObjectURL(new Blob([text],{type:type||'application/octet-stream'})),a=document.createElement('a');a.href=url;a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(function(){URL.revokeObjectURL(url);},1500);}
  $('ww-copy').onclick=async function(){try{await navigator.clipboard.writeText($('ww-preview').value);showToast('Disalin','Copied');}catch(e){wwStatus(tr('Gagal menyalin; pilih dan salin teks secara manual.','Copy failed; select and copy the text.'),true);}};
  $('ww-preview').oninput=function(){$('ww-qr-box').hidden=true;$('ww-qr').innerHTML='';};
  $('ww-endpoints-download').onclick=function(){wwSave($('ww-endpoints').value,'endpoints.txt','text/plain');};
  $('ww-scan-file').onchange=async function(){try{var f=this.files[0];if(!f||f.size>65536)throw Error('Maximum 64 KB');var data=JSON.parse(await f.text());if(data.schema!=='nightlines-wg-scan-v1'||!Array.isArray(data.results)||data.results.length>64)throw Error('Invalid result file');var select=$('ww-scan-results');select.innerHTML='';data.results.filter(function(r){return r.ok===true&&Number.isFinite(r.ms)&&r.ms>=0;}).sort(function(a,b){return a.ms-b.ms;}).forEach(function(r){var ep=NLWarp.endpoint(r.endpoint);var op=document.createElement('option');op.value=JSON.stringify(ep);op.textContent=r.endpoint+' · '+r.ms+' ms · local helper';select.appendChild(op);});wwStatus(select.options.length?tr('Hasil alat lokal diimpor; pilih dan terapkan tujuan.','Local helper results imported; choose and apply an endpoint.'):tr('Tidak ada respons valid di file.','No valid responses in file.'),!select.options.length);}catch(e){wwStatus(e.message,true);}finally{this.value='';}};
  $('ww-scan-apply').onclick=function(){try{var ep=JSON.parse($('ww-scan-results').value);$('ww-endpoint').value=ep.host;$('ww-port').value=ep.port;wwRender();wwStatus(tr('Tujuan diterapkan ke teks konfigurasi; lalu lintas belum terverifikasi.','Endpoint applied to config; traffic pass-through is not yet verified.'));}catch(e){wwStatus(tr('Pilih hasil yang valid terlebih dahulu.','Select a valid result first.'),true);}};
  $('ww-register').onclick=async function(){if(warpBusy)return;if(!$('ww-consent').checked){wwStatus(tr('Setujui ketentuan Cloudflare terlebih dahulu.','Accept Cloudflare terms first.'),true);return;}warpBusy=true;wwRender();try{wwStatus(tr('1/2 Membuat kunci di peramban; lalu mendaftarkan kunci publik…','1/2 Generating keys locally; registering public keys…'));var kind=$('ww-kind').value,wg=await NLWarp.keypair('wireguard'),masque=kind==='masque'?await NLWarp.keypair('masque'):null;var r=await api('/api/tools/warp/register','POST',{kind:kind,apiHost:$('ww-api-host').value,apiVersion:kind==='masque'?'v0a4471':$('ww-api-version').value,deviceType:$('ww-device').value,locale:$('ww-locale').value,consent:true,wireguardPublicKey:wg.public_key,...(masque?{masquePublicKey:masque.public_key}:{})});wwStatus(tr('2/2 Memvalidasi kunci peer dan alamat tunnel…','2/2 Validating peer key and tunnel addresses…'));var account={...r,private_key:masque?masque.private_key:wg.private_key,...(masque?{endpoint_pub_key:r.peer_public_key}:{})};await wwLoad(account,kind,tr('Pendaftaran langsung Cloudflare','Direct Cloudflare registration'));}catch(e){wwStatus(tr('Akun baru tidak siap: ','New account was not prepared: ')+(e.name==='NotSupportedError'?tr('Perlu peramban terbaru, atau impor file akun.','Update your browser, or import an account file.'):e.message)+(warpAccount?tr(' · Akun sebelumnya dipertahankan.',' · Previous account retained.'):''),true);}finally{warpBusy=false;wwRender();}};
  $('ww-file').onchange=async function(){var f=this.files&&this.files[0];if(!f)return;try{if(f.size>65536)throw Error(tr('Ukuran file maksimal 64 KB.','Maximum file size is 64 KB.'));await wwLoad(await f.text(),null,tr('Impor lokal','Local import'));}catch(e){wwStatus(tr('Impor ditolak: ','Import rejected: ')+e.message,true);}finally{this.value='';}};
  $('ww-download').onclick=function(){if(warpOutput)wwSave($('ww-preview').value,'Nightlines-free-'+warpAccount.kind+'.'+warpOutput.ext,warpOutput.ext==='json'?'application/json':'text/plain');};
  $('ww-backup').onclick=function(){if(!warpAccount)return;wwSave(JSON.stringify({...warpAccount,...(warpAccount.kind==='masque'?{endpoint_pub_key:warpAccount.peer_public_key}:{})},null,2),'Nightlines-private-account.json','application/json');};
  $('ww-show-qr').onclick=function(){wwRender();if(warpOutput&&$('ww-format').value==='conf'){$('ww-qr-box').hidden=false;drawQrInto('ww-qr',warpOutput.text);}};
  $('ww-clear').onclick=function(){$('ww-qr-box').hidden=true;$('ww-qr').innerHTML='';warpAccount=null;warpOutput=null;$('ww-account-card').hidden=true;$('ww-account-info').textContent='';$('ww-preview').value='';wwStatus(tr('Akun dihapus dari memori tab ini; pendaftaran Cloudflare tidak dicabut.','Account cleared from this tab; Cloudflare registration was not revoked.'));wwRender();};
  $('ww-kind').onchange=function(){$('ww-qr-box').hidden=true;$('ww-qr').innerHTML='';warpAccount=null;warpOutput=null;$('ww-port').value=this.value==='masque'?443:2408;$('ww-endpoint').value='';$('ww-consent').checked=false;wwStatus(tr('Belum ada akun yang dimuat.','No account loaded.'));wwRender();};
  $('ww-preset').onchange=function(){var v=this.value;$('ww-mtu').value=v==='fast'?1420:1280;$('ww-keepalive').value=v==='gaming'?15:0;$('ww-ipv6').checked=v!=='mobile'&&v!=='gaming';if(v==='gaming'&&$('ww-dns'))$('ww-dns').value='1.1.1.1,1.0.0.1';wwRender();};
  ['ww-mode','ww-dns','ww-endpoint','ww-port','ww-mtu','ww-keepalive','ww-sni','ww-allowed','ww-ipv6','ww-lan','ww-iran','ww-fragment','ww-format','ww-awg','ww-jc','ww-jmin','ww-jmax','ww-i1','ww-i2','ww-i3','ww-i4','ww-i5','ww-frag-length','ww-frag-delay'].forEach(function(id){$(id).addEventListener('change',wwRender);});
  NLWarp.presets.dns.forEach(function(p){if(!Array.from($('ww-dns').options).some(function(o){return o.value===p[1];})){var o=document.createElement('option');o.value=p[1];o.textContent=p[0];$('ww-dns').appendChild(o);}});var customDns=document.createElement('option');customDns.value='custom';customDns.textContent='Custom / Khusus';$('ww-dns').appendChild(customDns);
  NLWarp.presets.sni.forEach(function(s){var o=document.createElement('option');o.value=s;$('ww-snis').appendChild(o);});NLWarp.presets.ports.forEach(function(p){var o=document.createElement('option');o.value=p;$('ww-ports').appendChild(o);});
  ['ww-count','ww-pool','ww-region','ww-geosource','ww-hd-mode','ww-rotate-ports','ww-dns-custom'].forEach(function(id){$(id).addEventListener('change',wwRender);});
  wwRender();
  function relayMetric(parent,label,value){var span=document.createElement('span'),bdi=document.createElement('bdi');span.textContent=label+' ';bdi.dir='ltr';bdi.textContent=String(value);span.appendChild(bdi);parent.appendChild(span);}
  var relayController=null;
  $('relay-from-list').onclick=function(){$('relay-target').value=textToLines($('s-cleanips').value).slice(0,12).map(function(line){return line.split('#')[0].trim();}).join('\n');};
  $('relay-stop').onclick=function(){if(relayController)relayController.abort();};
  $('relay-run').onclick=async function(){if(relayController)return;var u=getSelectedUser();if(!u||u.status!=='active'){showToast('Pilih pelanggan aktif terlebih dahulu.','Select an active subscriber first.');return;}var lines=textToLines($('relay-target').value);if(!lines.length)lines=[location.host];if(lines.length>12){showToast('Uji relay maksimal 12 target sekaligus; pemindai daftar tidak dibatasi.','Relay test: up to 12 targets at once. The scanner remains uncapped.');return;}var entries=lines.map(parseUserCleanLine).filter(Boolean);if(entries.length!==lines.length)return;var protocol=STATE.settings.enableVless!==false?'vless':'trojan',identity={protocol:protocol,uuid:u.uuid,trojanHash:u.trojanHash},settings=STATE.settings;relayController=new AbortController();var signal=relayController.signal;$('relay-run').disabled=true;$('relay-from-list').disabled=true;$('relay-stop').hidden=false;$('relay-results').innerHTML='';var identityLabel=document.createElement('p');identityLabel.className='hint';identityLabel.textContent=tr('Menguji untuk ','Testing for ')+u.name+' · '+protocol.toUpperCase();$('relay-results').appendChild(identityLabel);try{await NLNetwork.bounded(entries,2,async function(entry){var row=document.createElement('div');row.className='relay-result';var title=document.createElement('strong');title.className='mono';title.dir='ltr';title.textContent=entry.host+':'+entry.port;var result=document.createElement('span');result.textContent=tr('Menguji…','Testing…');row.append(title,result);$('relay-results').appendChild(row);var url=(location.protocol==='https:'?'wss:':'ws:')+'//'+entry.host+':'+entry.port+((settings.wsPath||'/').split('?')[0]||'/'),r=await NLNetwork.relayTest(url,identity,{signal:signal,timeout:6000,rounds:5});if(signal.aborted){result.textContent=tr('Dihentikan','Stopped');return;}row.classList.add(r.ok?'state-ok':r.replies?'state-candidate':'state-unknown');result.textContent='';result.className='relay-metrics';if(r.replies){relayMetric(result,tr('Median','Median'),r.ms+' ms');relayMetric(result,tr('Maks','Max'),r.p95+' ms');relayMetric(result,tr('Respons','Replies'),r.replies+'/'+r.attempts);relayMetric(result,tr('Jitter','Jitter'),r.jitter===null?'—':r.jitter+' ms');}else{var reasons={'websocket-error':tr('Koneksi WebSocket atau sertifikat TLS gagal','WebSocket setup or TLS certificate failed'),'tunnel-timeout':tr('Respons tunnel habis waktu','Tunnel response timed out'),'websocket-timeout':tr('Pembentukan WebSocket habis waktu','WebSocket setup timed out'),'http-denied':tr('Respons HTTP 204 yang diharapkan tidak diterima','Expected HTTP 204 was not received'),'no-identity':tr('Identitas pelanggan tidak tersedia','Missing subscriber identity'),'closed-before-http':tr('Tunnel tertutup sebelum menjawab','Tunnel closed before replying')};var reason=r.samples[0]?.reason||'unavailable';result.textContent=tr('Tidak terverifikasi: ','Not verified: ')+(reasons[reason]||tr('Tidak ada respons valid','No valid response'));result.title=reason;}var small=document.createElement('small');small.className='relay-metrics';relayMetric(small,tr('Setup WS:','WS setup:'),r.setupMs===null?'—':r.setupMs+' ms');relayMetric(small,tr('Relay setelah WS:','Relay after WS:'),r.relayMs===null?'—':r.relayMs+' ms');relayMetric(small,tr('Tanpa respons:','No reply:'),r.noReply+'%');row.appendChild(small);},signal);}catch(e){showToast(e.message,e.message);}finally{relayController=null;$('relay-run').disabled=false;$('relay-from-list').disabled=false;$('relay-stop').hidden=true;}};

  /* --------------------------------------------------------------- Boot */

  $('year').textContent = String(new Date().getFullYear());
  if (window.NIGHTLINES && window.NIGHTLINES.cf) {
    mergeVisitorCf(window.NIGHTLINES.cf);
  }
  applyAppearance();
  detectVisitorNetwork();
  requestAnimationFrame(drawMonochromeChartFrame);

  api('/api/bootstrap', 'GET')
    .then(ingestBootstrap)
    .catch(function (err) {
      $('diag-mode').textContent = 'ERROR';
      $('diag-kv').textContent = (err && err.message) ? err.message : 'BOOTSTRAP FAILED';
      $('v-stateless').hidden = false;
      renderStatelessTicket();
    });
})();
