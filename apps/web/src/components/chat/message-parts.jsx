'use client'
// Piezas de una burbuja de mensaje (adjuntos y acuses ✓ / ✓✓ / visto), compartidas
// por el Inbox y el chat embebido (/embed/*).
import { Sticker, Image as ImageIcon, Mic, Video, FileText, Download, Clock } from '@/components/ui/icons'
import { cn } from '@/lib/utils'

function MediaNoDisponible({ Icon, texto, isOut }) {
  return (
    <div className={cn('mb-1 flex items-center gap-2 rounded-xl px-3 py-2.5 text-xs',
      isOut ? 'bg-white/10 text-navy-100' : 'bg-slate-100 text-slate-500')}>
      <Icon size={16} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />
      <span>{texto}</span>
    </div>
  )
}

export function MediaContent({ msg, isOut }) {
  if (!msg.media_url && !msg.media_type) return null
  const url  = msg.media_url
  const type = msg.media_type ?? 'image'

  // Sticker: como en WhatsApp, sin burbuja ni recorte (fondo transparente).
  if (type === 'sticker') {
    return url
      ? <img src={url} alt="Sticker" loading="lazy" className="h-36 w-36 object-contain" />
      : <MediaNoDisponible Icon={Sticker} texto="Sticker no disponible" isOut={isOut} />
  }
  if (type === 'image') {
    return url
      ? <img src={url} alt="Foto" loading="lazy" className="mb-1 max-h-[300px] max-w-[240px] cursor-pointer rounded-xl object-cover" onClick={() => window.open(url, '_blank')} />
      : <MediaNoDisponible Icon={ImageIcon} texto="Foto no disponible" isOut={isOut} />
  }
  if (type === 'audio') {
    return url
      ? <audio controls preload="none" src={url} className="mb-1 max-w-[240px]" style={{ height: 36 }} />
      : <MediaNoDisponible Icon={Mic} texto="Audio no disponible" isOut={isOut} />
  }
  if (type === 'video') {
    return url
      ? <video controls preload="metadata" src={url} className="mb-1 max-h-[200px] max-w-[240px] rounded-xl" />
      : <MediaNoDisponible Icon={Video} texto="Video no disponible" isOut={isOut} />
  }
  if (type === 'document') {
    return (
      <a href={url ?? '#'} target="_blank" rel="noreferrer"
        className={cn('mb-1 flex items-center gap-2 rounded-xl px-3 py-2 no-underline', isOut ? 'bg-white/10' : 'bg-muted')}>
        <FileText size={16} strokeWidth={1.75} className={isOut ? 'text-white' : 'text-muted-foreground'} />
        <span className={cn('max-w-[160px] truncate text-xs font-medium', isOut ? 'text-white' : 'text-foreground')}>{msg.media_caption || 'Documento'}</span>
        {url && <Download size={13} strokeWidth={1.75} className={isOut ? 'text-navy-100' : 'text-muted-foreground'} />}
      </a>
    )
  }
  return null
}

// Indicador de estado del mensaje saliente, idéntico al de WhatsApp.
//   sending (optimista, sin ACK)  →  reloj
//   sent     (server lo aceptó)   →  ✓ gris
//   delivered (llegó al device)   →  ✓✓ gris
//   read     (el contacto lo leyó)→  ✓✓ azul, un poco más juntas
//   failed   (rebote)             →  ! rojo
// Orden de los acuses: nunca se retrocede (un ✓ tardío no pisa un ✓✓ azul).
export const ESTADO_RANK = { sending: 0, sent: 1, delivered: 2, read: 3 }
export function mejorEstado(a, b) {
  if (!a) return b
  if (!b) return a
  return (ESTADO_RANK[b] ?? -1) > (ESTADO_RANK[a] ?? -1) ? b : a
}

// readColor: color del "visto" (en la burbuja índigo va cian brillante para que
// contraste; en la lista blanca, azul cielo). dimUnread: atenúa ✓ y ✓✓ no leídos
// para que el cambio a "visto" se note de un vistazo.
export function MessageStatus({ status, readColor = '#0ea5e9', strokeWidth = 1.6, dimUnread = false, error = null }) {
  // El color se hereda del contenedor (text-navy-100 dentro de la burbuja
  // índigo, text-muted-foreground en la lista). Solo el 'read' fuerza su color.
  const atenuado = dimUnread && status !== 'read' ? 'opacity-60' : ''
  if (status === 'failed') {
    return <span className="text-xs font-bold text-red-400" title={error ? `No se entregó: ${error}` : 'Error al enviar'}>!</span>
  }
  if (status === 'sending' || !status) {
    return <Clock size={13} strokeWidth={1.75} className="opacity-70" title="Enviando…" />
  }
  // Trazo fino y redondeado (estilo WhatsApp). El doble check lleva el segundo
  // check desplazado ~6px y solo con la punta del brazo corto, para que se lean
  // como dos checks separados y no como una sola marca gruesa.
  const trazo = { fill: 'none', stroke: 'currentColor', strokeWidth, strokeLinecap: 'round', strokeLinejoin: 'round' }
  if (status === 'sent') {
    return (
      <svg viewBox="0 0 14 11" width="14" height="11" className={cn('shrink-0', atenuado)} role="img" aria-label="Enviado">
        <title>Enviado</title>
        <path {...trazo} d="M1.5 5.8 4.6 8.9 12.2 1.6" />
      </svg>
    )
  }
  if (status === 'delivered' || status === 'read') {
    // En 'read' forzamos el azul de "visto".
    const sty = status === 'read' ? { color: readColor } : undefined
    const etiqueta = status === 'read' ? 'Visto' : 'Entregado'
    return (
      <svg viewBox="0 0 20 11" width="19" height="11" style={sty} className={cn('shrink-0', atenuado)} role="img" aria-label={etiqueta}>
        <title>{etiqueta}</title>
        <path {...trazo} d="M1.5 5.8 4.6 8.9 12.2 1.6" />
        <path {...trazo} d="M9.5 8.1 10.3 8.9 17.9 1.6" />
      </svg>
    )
  }
  return null
}
