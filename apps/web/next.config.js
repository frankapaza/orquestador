/** @type {import('next').NextConfig} */

// Quién puede mostrar el orquestador dentro de un iframe.
//   - /embed/*  → solo los sistemas listados en EMBED_FRAME_ANCESTORS (separados
//     por espacio, p. ej. "https://cobranza.miempresa.com"). En desarrollo se
//     agrega localhost. Si no se configura, solo el propio orquestador.
//   - el resto → nadie (protege el panel de clickjacking).
// Se lee al construir (npm run build), por eso en Docker va como build arg.
const origenesEmbed = (process.env.EMBED_FRAME_ANCESTORS ?? '').split(/[\s,]+/).filter(Boolean)
if (process.env.NODE_ENV !== 'production') origenesEmbed.push('http://localhost:*', 'https://localhost:*')
const frameAncestorsEmbed = ["'self'", ...origenesEmbed].join(' ')

const nextConfig = {
  output: 'standalone',
  async headers() {
    return [
      {
        source: '/embed/:path*',
        headers: [{ key: 'Content-Security-Policy', value: `frame-ancestors ${frameAncestorsEmbed}` }],
      },
      {
        source: '/((?!embed/).*)',
        headers: [{ key: 'Content-Security-Policy', value: "frame-ancestors 'self'" }],
      },
    ]
  },
}

export default nextConfig
