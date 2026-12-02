export const INSTALLED_CHANGES = {
  version: '1.1.0',
  edition: '1.1.0',
  items: [
    {
      id: 'Toggle Mode Panel: Mode Standalone vs Mode +VPS (Cloady) di panel admin, tersimpan persisten (outboundDeployMode, default Standalone).',
      en: 'Panel mode toggle: Standalone Mode vs +VPS Mode (Cloady) in the admin panel, persisted (outboundDeployMode, default Standalone).',
    },
    {
      id: 'Mode +VPS: form cepat Cloady (host cloady.io, username, password) + tombol Test Koneksi Chain; chain aktif sebagai primary outbound fail-closed tanpa fallback Direct/ProxyIP/NAT64.',
      en: '+VPS Mode: quick Cloady form (cloady.io host, username, password) + Test Chain Connection button; the chain runs as fail-closed primary outbound with no Direct/ProxyIP/NAT64 fallback.',
    },
    {
      id: 'Mode Standalone: form Cloady disembunyikan dan Outbound Chain dikosongkan otomatis; trafik memakai rute standar Direct -> ProxyIP -> NAT64.',
      en: 'Standalone Mode: the Cloady form is hidden and the Outbound Chain is cleared automatically; traffic follows the standard Direct -> ProxyIP -> NAT64 route.',
    },
    {
      id: 'Panduan VPS step-by-step di README.md (Mode Standalone vs Mode +VPS, Cloady Bridge 3 mode, alternatif Oracle AMD 1 GB) + paket docker-bridges/.',
      en: 'Step-by-step VPS guide in README.md (Standalone vs +VPS Mode, 3-mode Cloady Bridge, Oracle AMD 1 GB alternative) plus the docker-bridges/ package.',
    },
  ],
};
