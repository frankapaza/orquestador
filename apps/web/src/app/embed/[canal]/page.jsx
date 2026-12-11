'use client'

// Chat embebido: el orquestador dentro de un iframe de otro sistema (p. ej. la
// pantalla de gestión del cliente en MCOB).
//
//   /embed/whatsapp?codigo=...   (el código lo pide el servidor del otro sistema
//                                 con su clave de integración, vale 2 min y 1 uso)
//
// El código se canjea por la sesión del asesor vinculado. La sesión vive solo en
// memoria (sin cookies ni localStorage: el iframe es de otro dominio y no debe
// pisar la sesión del orquestador si el asesor también lo tiene abierto).

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useParams, useSearchParams } from 'next/navigation'
import axios from 'axios'
import { Send, Paperclip, Loader2, X, AlertTriangle, Smartphone, MessageCircle, Lock, WifiOff } from '@/components/ui/icons'
import { WhatsAppIcon, SmsIcon } from '@/components/ui/channel-icons'
import { MediaContent, MessageStatus, mejorEstado } from '@/components/chat/message-parts'
import { cn } from '@/lib/utils'

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001/api/v1'
const NOMBRE_CANAL = { whatsapp: 'WhatsApp', sms: 'SMS' }

function formatearTelefono(tel) {
  if (!tel) return ''
  const m = /^\+51(9\d{2})(\d{3})(\d{3})$/.exec(tel)
  return m ? `+51 ${m[1]} ${m[2]} ${m[3]}` : tel
}

// Origen del sistema que abrió el chat en un iframe (p. ej. MCOB). null si no está embebido.
function origenContenedor() {
  if (typeof window === 'undefined' || window.parent === window) return null
  try {
    const ancestros = window.location.ancestorOrigins
    if (ancestros?.length) return ancestros[0]
    if (document.referrer) return new URL(document.referrer).origin
  } catch { /* sin origen conocido */ }
  return null
}

// Avisa al sistema contenedor que el asesor envió un mensaje, para que lo
// registre de su lado (MCOB lo guarda como gestión). Solo va el id: el otro
// sistema lo confirma con el Orquestador desde su servidor. Se envía solo a ese
// origen, nunca a '*'.
function avisarEnvio(canal, mensajeId) {
  const origen = origenContenedor()
  if (!origen || origen === 'null' || !mensajeId) return
  try {
    window.parent.postMessage({ origen: 'kubo-orquestador', tipo: 'mensaje-enviado', canal, mensaje_id: mensajeId }, origen)
  } catch { /* el contenedor no está disponible */ }
}

function mensajeError(err, porDefecto) {
  return err?.response?.data?.error ?? porDefecto ?? err?.message ?? 'Ocurrió un error'
}

function etiquetaDia(fecha) {
  const d = new Date(fecha)
  const hoy = new Date()
  const ayer = new Date(); ayer.setDate(hoy.getDate() - 1)
  if (d.toDateString() === hoy.toDateString()) return 'Hoy'
  if (d.toDateString() === ayer.toDateString()) return 'Ayer'
  return d.toLocaleDateString('es', { day: 'numeric', month: 'short', year: d.getFullYear() === hoy.getFullYear() ? undefined : 'numeric' })
}

function Pantalla({ icono: Icono, titulo, texto, tono = 'neutral' }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div className={cn('flex h-12 w-12 items-center justify-center rounded-full',
        tono === 'error' ? 'bg-red-50 text-red-600' : 'bg-navy-50 text-navy-600')}>
        <Icono size={22} strokeWidth={1.75} className={Icono === Loader2 ? 'animate-spin' : undefined} />
      </div>
      <p className="text-sm font-semibold text-foreground">{titulo}</p>
      {texto && <p className="max-w-sm text-xs text-muted-foreground">{texto}</p>}
    </div>
  )
}

export default function EmbedChatPage() {
  const { canal: canalRuta } = useParams()
  const searchParams = useSearchParams()
  const canal = canalRuta === 'sms' ? 'sms' : canalRuta === 'whatsapp' ? 'whatsapp' : null

  const tokenRef = useRef(null)
  const canjeRef = useRef(null)
  const api = useMemo(() => {
    const instancia = axios.create({ baseURL: API_URL })
    instancia.interceptors.request.use(config => {
      if (tokenRef.current) config.headers.Authorization = `Bearer ${tokenRef.current}`
      return config
    })
    return instancia
  }, [])

  const [fase, setFase] = useState('cargando') // cargando | error | sesion_vencida | listo
  const [error, setError] = useState(null)
  const [contexto, setContexto] = useState(null)
  const [cuentaId, setCuentaId] = useState(null)
  const [conversacion, setConversacion] = useState(null)
  const [mensajes, setMensajes] = useState([])
  const [hayMas, setHayMas] = useState(false)
  const [cargandoChat, setCargandoChat] = useState(false)
  const [cargandoAnteriores, setCargandoAnteriores] = useState(false)
  const [estadoEmisor, setEstadoEmisor] = useState(null)
  const [texto, setTexto] = useState('')
  const [adjunto, setAdjunto] = useState(null)
  const [enviando, setEnviando] = useState(false)
  const [errorEnvio, setErrorEnvio] = useState(null)

  const conversacionIdRef = useRef(null)
  const estadosRef = useRef(new Map()) // acuses que llegaron antes que su mensaje
  const cajaRef = useRef(null)
  const finRef = useRef(null)
  const restaurarScrollRef = useRef(null)
  const archivoRef = useRef(null)
  const inputRef = useRef(null)

  useEffect(() => { conversacionIdRef.current = conversacion?.id ?? null }, [conversacion])

  const conEstadoConocido = useCallback(msg => {
    const conocido = estadosRef.current.get(msg.id)
    return conocido ? { ...msg, status: mejorEstado(msg.status, conocido) } : msg
  }, [])

  const bajar = useCallback((suave = true) => {
    setTimeout(() => finRef.current?.scrollIntoView({ behavior: suave ? 'smooth' : 'auto' }), 60)
  }, [])

  // Sesión vencida (8 h) o revocada: no hay login aquí, se vuelve a abrir desde el otro sistema.
  useEffect(() => {
    const id = api.interceptors.response.use(r => r, err => {
      if (err.response?.status === 401 && tokenRef.current) {
        tokenRef.current = null
        setFase('sesion_vencida')
      }
      return Promise.reject(err)
    })
    return () => api.interceptors.response.eject(id)
  }, [api])

  const cargarContexto = useCallback(async (telefono) => {
    const r = await api.get('/embed/contexto', { params: { canal, telefono: telefono ?? undefined } })
    setContexto(r.data)
    return r.data
  }, [api, canal])

  // 1) Canjear el código (una sola vez) y traer el contexto.
  useEffect(() => {
    if (!canal) { setFase('error'); setError('Canal no válido.'); return }
    const codigo = searchParams.get('codigo')
    if (!codigo) {
      setFase('error'); setError('Falta el código de acceso. Vuelve a abrir la pestaña desde el sistema.')
      return
    }
    let cancelado = false
    // El código sirve UNA vez: si el efecto corre de nuevo (React lo monta dos
    // veces en desarrollo), se reutiliza el mismo canje en vez de repetirlo.
    canjeRef.current ??= api.post('/embed/canje', { codigo })
    ;(async () => {
      try {
        const r = await canjeRef.current
        if (cancelado) return
        tokenRef.current = r.data.token
        // El código ya no sirve: se quita de la URL para que no quede a la vista.
        window.history.replaceState(null, '', window.location.pathname)
        const ctx = await cargarContexto(r.data.telefono)
        if (cancelado) return
        const conChat = ctx.cuentas.find(c => ctx.conversaciones.some(v => v.account_id === c.id))
        setCuentaId((conChat ?? ctx.cuentas[0])?.id ?? null)
        setFase('listo')
      } catch (err) {
        if (cancelado) return
        setFase('error')
        setError(mensajeError(err, 'No se pudo abrir el chat.'))
      }
    })()
    return () => { cancelado = true }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const cuenta = contexto?.cuentas.find(c => c.id === cuentaId) ?? null
  const telefono = contexto?.telefono ?? null

  // 2) Al cambiar el número "Desde": abrir su chat con el cliente (si ya existe).
  const abrirChat = useCallback(async (conversacionId) => {
    setCargandoChat(true)
    try {
      const r = await api.get(`/conversations/${conversacionId}`)
      setConversacion(r.data)
      setMensajes((r.data.messages ?? []).map(conEstadoConocido))
      setHayMas(!!r.data.has_more)
      api.post(`/conversations/${conversacionId}/read`).catch(() => {})
      bajar(false)
    } catch (err) {
      setErrorEnvio(mensajeError(err, 'No se pudo cargar el chat.'))
    } finally {
      setCargandoChat(false)
    }
  }, [api, bajar, conEstadoConocido])

  useEffect(() => {
    if (fase !== 'listo' || !cuentaId) return
    setConversacion(null); setMensajes([]); setHayMas(false); setErrorEnvio(null); setEstadoEmisor(null)
    const existente = contexto?.conversaciones.find(v => v.account_id === cuentaId)
    if (existente) abrirChat(existente.id)
  }, [fase, cuentaId]) // eslint-disable-line react-hooks/exhaustive-deps

  // Estado real del número que envía (solo cuando ya hay chat).
  useEffect(() => {
    const id = conversacion?.id
    if (!id) return
    let vivo = true
    const consultar = () => api.get(`/conversations/${id}/sender-status`)
      .then(r => { if (vivo) setEstadoEmisor(r.data) })
      .catch(() => {})
    consultar()
    const t = setInterval(consultar, 60000)
    return () => { vivo = false; clearInterval(t) }
  }, [api, conversacion?.id])

  // 3) Tiempo real (SSE): mensajes nuevos y acuses de lectura.
  useEffect(() => {
    if (fase !== 'listo' || !tokenRef.current) return
    let es = null
    let cerrado = false

    function alNuevo(payload) {
      const msg = payload.message ? conEstadoConocido(payload.message) : null
      if (!msg) return
      if (payload.conversation_id === conversacionIdRef.current) {
        setMensajes(prev => prev.some(m => m.id === msg.id)
          ? prev.map(m => m.id === msg.id ? { ...m, status: mejorEstado(m.status, msg.status) } : m)
          : [...prev, msg])
        bajar()
        if (msg.direction === 'inbound') {
          api.post(`/conversations/${payload.conversation_id}/read`).catch(() => {})
        }
      } else if (!conversacionIdRef.current && msg.direction === 'inbound') {
        // Aún no había chat y el cliente escribió: puede ser el suyo → refrescar.
        cargarContexto(telefono).catch(() => {})
      }
    }

    function alEstado({ message_id, status, delivered_at, read_at }) {
      const cache = estadosRef.current
      cache.set(message_id, mejorEstado(cache.get(message_id), status))
      if (cache.size > 1000) cache.delete(cache.keys().next().value)
      setMensajes(prev => prev.map(m => m.id === message_id
        ? { ...m, status: mejorEstado(m.status, status), delivered_at: delivered_at ?? m.delivered_at, read_at: read_at ?? m.read_at }
        : m))
    }

    function abrir() {
      if (cerrado || !tokenRef.current) return
      es = new EventSource(`${API_URL}/events?token=${encodeURIComponent(tokenRef.current)}`)
      es.addEventListener('message:new', e => alNuevo(JSON.parse(e.data)))
      es.addEventListener('message:status', e => alEstado(JSON.parse(e.data)))
    }
    abrir()

    // Mientras el iframe está oculto (otra pestaña del sistema) se cierra el stream;
    // al volver se recarga el chat para no perder lo que llegó entretanto.
    function alCambiarVisibilidad() {
      if (document.hidden) { es?.close(); es = null; return }
      if (!es) {
        abrir()
        if (conversacionIdRef.current) abrirChat(conversacionIdRef.current)
      }
    }
    document.addEventListener('visibilitychange', alCambiarVisibilidad)
    return () => {
      cerrado = true
      document.removeEventListener('visibilitychange', alCambiarVisibilidad)
      es?.close()
    }
  }, [fase]) // eslint-disable-line react-hooks/exhaustive-deps

  // Si llegó el primer mensaje del cliente sin chat abierto, abrirlo.
  useEffect(() => {
    if (fase !== 'listo' || conversacion || !cuentaId) return
    const existente = contexto?.conversaciones.find(v => v.account_id === cuentaId)
    if (existente) abrirChat(existente.id)
  }, [contexto]) // eslint-disable-line react-hooks/exhaustive-deps

  // Scroll hacia arriba → mensajes anteriores.
  async function cargarAnteriores() {
    const convId = conversacionIdRef.current
    const primero = mensajes.find(m => !m.temporal)
    if (!convId || !hayMas || cargandoAnteriores || !primero) return
    setCargandoAnteriores(true)
    try {
      const r = await api.get(`/conversations/${convId}/messages`, { params: { before: primero.id, limit: 50 } })
      if (conversacionIdRef.current !== convId) return
      const el = cajaRef.current
      if (el) restaurarScrollRef.current = { height: el.scrollHeight, top: el.scrollTop }
      const anteriores = (r.data.messages ?? []).map(conEstadoConocido)
      setMensajes(prev => {
        const ids = new Set(prev.map(m => m.id))
        return [...anteriores.filter(m => !ids.has(m.id)), ...prev]
      })
      setHayMas(!!r.data.has_more)
    } catch { /* se reintenta al volver a subir */ } finally {
      setCargandoAnteriores(false)
    }
  }

  useLayoutEffect(() => {
    const el = cajaRef.current
    const r = restaurarScrollRef.current
    if (!el || !r) return
    el.scrollTop = el.scrollHeight - r.height + r.top
    restaurarScrollRef.current = null
  }, [mensajes])

  function elegirArchivo(e) {
    const file = e.target.files?.[0]
    if (!file) return
    setAdjunto({ file, nombre: file.name })
  }
  function quitarAdjunto() { setAdjunto(null); if (archivoRef.current) archivoRef.current.value = '' }

  const desconectado = conversacion
    ? estadoEmisor?.online === false
    : cuenta ? !cuenta.conectado : false

  async function enviar(e) {
    e.preventDefault()
    const cuerpo = texto.trim()
    if ((!cuerpo && !adjunto) || !cuenta || !telefono || enviando || desconectado) return
    setEnviando(true); setErrorEnvio(null)
    try {
      if (conversacion) {
        let media = {}
        if (adjunto) {
          const fd = new FormData()
          fd.append('file', adjunto.file, adjunto.nombre)
          const up = await api.post('/media/upload', fd, { headers: { 'Content-Type': 'multipart/form-data' } })
          // Solo el texto escrito va como pie de foto; el nombre del archivo solo en documentos
          // (WhatsApp lo muestra como nombre del archivo, no como texto).
          media = { media_url: up.data.url, media_type: up.data.type, media_caption: cuerpo || (up.data.type === 'document' ? adjunto.nombre : undefined) }
        }
        const r = await api.post(`/conversations/${conversacion.id}/reply`, {
          body: adjunto ? undefined : cuerpo, ...media,
        })
        if (r?.data?.id) {
          avisarEnvio(canal, r.data.id)
          const nuevo = conEstadoConocido(r.data)
          setMensajes(prev => prev.some(m => m.id === nuevo.id)
            ? prev.map(m => m.id === nuevo.id ? { ...m, status: mejorEstado(m.status, nuevo.status) } : m)
            : [...prev, nuevo])
        }
      } else {
        // Primer mensaje a este cliente desde este número: se crea el chat.
        const r = await api.post('/messages/send', {
          channel: canal, account_id: cuenta.id, to: telefono, message: cuerpo,
        })
        const conv = r.data.conversation
        avisarEnvio(canal, r.data.message?.id)
        setContexto(prev => prev && conv
          ? { ...prev, conversaciones: [{ id: conv.id, account_id: cuenta.id, status: conv.status }, ...prev.conversaciones] }
          : prev)
        if (conv?.id) await abrirChat(conv.id)
      }
      setTexto(''); quitarAdjunto()
      bajar()
    } catch (err) {
      const msg = mensajeError(err, 'No se pudo enviar el mensaje.')
      if (conversacion) {
        // Igual que en el Inbox: el intento fallido se muestra como burbuja temporal con "!".
        setMensajes(prev => [...prev, {
          id: `tmp-${Date.now()}`, temporal: true, direction: 'outbound', channel: canal,
          body: adjunto ? (cuerpo || adjunto.nombre) : cuerpo,
          status: 'failed', error_message: msg, created_at: new Date().toISOString(),
        }])
        setTexto(''); quitarAdjunto()
        bajar()
      }
      if (/no est[aá] conectado/i.test(msg)) setEstadoEmisor({ online: false, message: msg })
      setErrorEnvio(msg)
    } finally {
      setEnviando(false)
      inputRef.current?.focus()
    }
  }

  // ── Pantallas de estado ──────────────────────────────────────────────────────
  const nombreCanal = NOMBRE_CANAL[canal] ?? 'chat'
  const IconoCanal = canal === 'sms' ? SmsIcon : WhatsAppIcon

  let contenido
  if (fase === 'cargando') {
    contenido = <Pantalla icono={Loader2} titulo={`Abriendo ${nombreCanal}…`} />
  } else if (fase === 'error') {
    contenido = <Pantalla icono={AlertTriangle} tono="error" titulo="No se pudo abrir el chat" texto={error} />
  } else if (fase === 'sesion_vencida') {
    contenido = <Pantalla icono={Lock} titulo="La sesión del chat terminó" texto="Vuelve a abrir la pestaña para continuar." />
  } else if (!contexto?.cuentas.length) {
    contenido = <Pantalla icono={Smartphone} titulo={`Sin teléfonos de ${nombreCanal} configurados`}
      texto={`El asesor ${contexto?.asesor?.nombre ?? ''} no tiene números de ${nombreCanal} asignados en el orquestador.`} />
  } else if (!telefono) {
    contenido = <Pantalla icono={MessageCircle} titulo="Selecciona un teléfono del cliente" texto="Elige el número al que quieres escribir." />
  }

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background text-foreground">
      {contenido ?? (
        <>
          {/* Cabecera: cliente + número desde el que se escribe */}
          <div className="flex shrink-0 flex-wrap items-center gap-3 border-b bg-card px-4 py-2.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-navy-50">
                <IconoCanal size={18} decorative />
              </div>
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold">{formatearTelefono(telefono)}</p>
                <p className="truncate text-xs text-muted-foreground">Asesor: {contexto.asesor?.nombre ?? '—'}</p>
              </div>
            </div>
            <label className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
              Desde
              <select
                value={cuentaId ?? ''}
                onChange={e => setCuentaId(e.target.value)}
                disabled={enviando}
                className="h-8 max-w-[220px] rounded-lg border bg-background px-2 text-xs font-medium text-foreground focus:outline-none focus:ring-2 focus:ring-navy-200"
              >
                {contexto.cuentas.map(c => (
                  <option key={c.id} value={c.id}>
                    {c.nombre}{c.telefono ? ` · ${formatearTelefono(c.telefono)}` : ''}{c.conectado ? '' : ' (desconectado)'}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {desconectado && (
            <div className="flex shrink-0 items-center gap-2 border-b border-red-100 bg-red-50 px-4 py-2 text-xs text-red-700">
              <WifiOff size={14} strokeWidth={1.9} />
              {estadoEmisor?.message ?? 'Este número no está conectado. No se pueden enviar mensajes desde él.'}
            </div>
          )}

          {/* Mensajes */}
          <div ref={cajaRef} onScroll={e => { if (e.currentTarget.scrollTop < 150) cargarAnteriores() }}
            className="flex-1 overflow-y-auto bg-muted/30 px-4 py-3">
            {cargandoChat ? (
              <Pantalla icono={Loader2} titulo="Cargando chat…" />
            ) : !conversacion ? (
              <Pantalla icono={MessageCircle} titulo="Aún no hay mensajes con este cliente"
                texto={`Escribe abajo para iniciar el chat desde ${cuenta?.nombre ?? 'este número'}.`} />
            ) : (
              <>
                {cargandoAnteriores && (
                  <div className="flex justify-center py-2"><Loader2 size={16} className="animate-spin text-muted-foreground" /></div>
                )}
                {mensajes.map((msg, i) => {
                  const prev = mensajes[i - 1]
                  const nuevoDia = !prev || new Date(prev.created_at).toDateString() !== new Date(msg.created_at).toDateString()
                  const isOut = msg.direction === 'outbound'
                  const esSticker = msg.media_type === 'sticker' && msg.media_url && !msg.body
                  return (
                    <div key={msg.id}>
                      {nuevoDia && (
                        <div className="my-3 flex justify-center">
                          <span className="rounded-full border bg-card px-3 py-1 text-xs text-muted-foreground shadow-sm">{etiquetaDia(msg.created_at)}</span>
                        </div>
                      )}
                      <div className={cn('mb-1 flex', isOut ? 'justify-end' : 'justify-start')}>
                        <div className={esSticker
                          ? 'flex flex-col items-end'
                          : cn('max-w-[80%] rounded-2xl px-3.5 py-2',
                              isOut
                                ? 'rounded-br-md bg-navy-600 text-white shadow-[0_1px_2px_rgba(27,36,174,0.18)]'
                                : 'rounded-bl-md border bg-card text-foreground shadow-[0_1px_1px_rgba(15,23,42,0.04)]')}>
                          <MediaContent msg={msg} isOut={isOut} />
                          {msg.body && <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{msg.body}</p>}
                          <div className={esSticker
                            ? `-mt-1 flex items-center gap-1 rounded-full bg-white/90 px-2 py-0.5 shadow-sm ${isOut ? 'text-navy-600' : 'text-muted-foreground'}`
                            : `mt-0.5 flex items-center justify-end gap-1 ${isOut ? 'text-navy-100' : 'text-muted-foreground'}`}>
                            <span className="text-xs">{new Date(msg.created_at).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })}</span>
                            {isOut && <MessageStatus status={msg.status} error={msg.error_message} readColor="#67e8f9" strokeWidth={1.9} dimUnread />}
                          </div>
                        </div>
                      </div>
                    </div>
                  )
                })}
              </>
            )}
            <div ref={finRef} />
          </div>

          {/* Redacción */}
          <form onSubmit={enviar} className="shrink-0 border-t bg-card px-4 pb-3 pt-2.5">
            {errorEnvio && (
              <p className="mb-2 flex items-center gap-1.5 text-xs text-red-600">
                <AlertTriangle size={13} strokeWidth={1.9} /> {errorEnvio}
              </p>
            )}
            {adjunto && (
              <div className="mb-2 flex items-center gap-2 rounded-lg border bg-muted/40 px-3 py-1.5 text-xs">
                <Paperclip size={13} className="text-muted-foreground" />
                <span className="truncate">{adjunto.nombre}</span>
                <button type="button" onClick={quitarAdjunto} className="ml-auto text-muted-foreground hover:text-foreground" aria-label="Quitar adjunto">
                  <X size={14} />
                </button>
              </div>
            )}
            <div className="flex items-end gap-2">
              {canal === 'whatsapp' && conversacion && (
                <>
                  <input ref={archivoRef} type="file" className="hidden" onChange={elegirArchivo} />
                  <button type="button" onClick={() => archivoRef.current?.click()} disabled={enviando || desconectado}
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-muted-foreground hover:bg-muted disabled:opacity-50"
                    aria-label="Adjuntar archivo">
                    <Paperclip size={18} strokeWidth={1.75} />
                  </button>
                </>
              )}
              <textarea
                ref={inputRef}
                value={texto}
                onChange={e => setTexto(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); enviar(e) } }}
                rows={1}
                disabled={desconectado}
                placeholder={desconectado ? 'Número desconectado' : 'Escribe un mensaje'}
                className="max-h-32 min-h-[40px] flex-1 resize-none rounded-xl border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy-200 disabled:opacity-60"
              />
              <button type="submit" disabled={enviando || desconectado || (!texto.trim() && !adjunto)}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-navy-600 text-white hover:bg-navy-700 disabled:opacity-50"
                aria-label="Enviar">
                {enviando ? <Loader2 size={17} className="animate-spin" /> : <Send size={17} strokeWidth={1.9} />}
              </button>
            </div>
          </form>
        </>
      )}
    </div>
  )
}
