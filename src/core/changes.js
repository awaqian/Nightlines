export const INSTALLED_CHANGES = {
  version: '1.2.0',
  edition: '1.2.0',
  items: [
    {
      id: 'Dukungan Workers VPC Networks ([[vpc_networks]] binding NL_VPC) untuk Outbound Chain SOCKS4/4a/5/5h lewat Cloudflare Tunnel tanpa membuka port publik (0 port publik), fail-closed tanpa fallback ke egress publik.',
      en: 'Workers VPC Networks support ([[vpc_networks]] binding NL_VPC) for SOCKS4/4a/5/5h outbound chain over Cloudflare Tunnel with 0 public ports, fail-closed with zero fallback to public egress.',
    },
    {
      id: 'Setting chainViaVpc + chainVpcHost (default mati) di storage/API dengan validasi ketat: hanya untuk Mode +VPS, menolak chain https:// (VPC connect() hanya mendukung TCP plaintext), dan probe /api/test-proxyip sadar VPC.',
      en: 'Added chainViaVpc + chainVpcHost settings (default off) in storage/API with strict validation: +VPS mode only, rejects https:// chains (VPC connect() supports plaintext TCP only), and VPC-aware /api/test-proxyip probe.',
    },
    {
      id: 'Panel Mode +VPS menambahkan toggle Chain via VPC, input Host Internal VPC, dan indikator status binding dari GET /api/routes (vpcBound).',
      en: '+VPS panel adds Chain via VPC toggle, Internal VPC Host input, and live binding status badge from GET /api/routes (vpcBound).',
    },
    {
      id: 'Panduan lengkap Mode +VPS via VPC di README.md dan blok [[vpc_networks]] opsional (dikomentari default) di wrangler.toml.',
      en: 'Step-by-step +VPS via VPC guide in README.md and optional commented [[vpc_networks]] block in wrangler.toml.',
    },
  ],
};
