'use client'
import { useEffect, useLayoutEffect, useState, useRef, useCallback } from 'react'
import api from '../../../lib/api'
import {
  Plus, Send, X, MessageCircle, Search, AlertTriangle, XCircle,
  Paperclip, Download, FileText, Mic, Loader2, Phone, Mail, AtSign, Users,
  Clock, CheckCircle, ExternalLink, RotateCcw, Inbox, PhoneCall, Check, Bot, Sparkles, Lock,
  Image as ImageIcon, Video, Sticker, User, UserCheck, Smartphone, Megaphone, Plug, Shield,
} from '../../../components/ui/icons'
import { remitenteMensaje, esMensajeMio } from '@/lib/remitente'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Flag, resolveCountry, nationalNumber, CountryPhoneInput, DEFAULT_COUNTRY } from '@/components/ui/phone-input'
import { SelectMenu } from '@/components/ui/select-menu'
import { WhatsAppIcon, SmsIcon, ChannelLogo, ChannelAvatarBadge } from '@/components/ui/channel-icons'
import { cn } from '@/lib/utils'

// ── Utilidades ───────────────────────────────────────────────────────────────
const CHANNEL_LABEL = { whatsapp: 'WhatsApp', sms: 'SMS' }
const CHANNEL_TINT  = {
  whatsapp: 'bg-green-100 text-green-700',
  sms:      'bg-violet-100 text-violet-700',
}

function initials(name, phone) {
  if (name) return name.split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase()
  // Sin nombre: las 2 primeras cifras del número NACIONAL (995 241 264 → "99"),
  // no el primer dígito del código de país (antes salía "5" para todos los +51).
  if (!phone) return '?'
  const natl = nationalNumber(phone, resolveCountry({ phone })).replace(/\D/g, '')
  return natl.slice(0, 2) || '?'
}

// Color de avatar estable por contacto (mismo contacto = mismo color), como en
// WhatsApp/Gmail. El canal ya lo indica la insignia, así que el avatar puede variar.
const AVATAR_COLORS = [
  'bg-navy-100 text-navy-700',
  'bg-sky-100 text-sky-800',
  'bg-emerald-100 text-emerald-800',
  'bg-amber-100 text-amber-800',
  'bg-rose-100 text-rose-800',
  'bg-violet-100 text-violet-800',
  'bg-teal-100 text-teal-800',
  'bg-orange-100 text-orange-800',
]
function avatarColor(seed) {
  const s = String(seed ?? '')
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0
  return AVATAR_COLORS[h % AVATAR_COLORS.length]
}
function formatNational(n) {
  if (!n) return ''
  return String(n).replace(/\D/g, '').replace(/(\d{3})(?=\d)/g, '$1 ').trim()
}
// "+51936109504" → "+51 936 109 504" (código de país separado del número).
function formatPhone(phone) {
  if (!phone) return ''
  const c = resolveCountry({ phone })
  if (!c) return phone
  return `${c.dial} ${formatNational(nationalNumber(phone, c))}`
}
// Teléfono con bandera, código de país y número en bloques. Al pasar el mouse
// muestra el país; con showCountry lo escribe al lado.
function PhoneLabel({ phone, showCountry = false, className }) {
  if (!phone) return null
  const c = resolveCountry({ phone })
  if (!c) return <span className={cn('tabular-nums', className)}>{phone}</span>
  return (
    <span className={cn('inline-flex items-center gap-1.5', className)} title={`${c.name} (${c.dial})`}>
      <Flag code={c.code} className="h-3 w-4" />
      <span className="font-semibold">{c.dial}</span>
      <span className="tabular-nums">{formatNational(nationalNumber(phone, c))}</span>
      {showCountry && <span className="text-muted-foreground">· {c.name}</span>}
    </span>
  )
}
function fullContactPhone(c) {
  if (!c) return null
  if (c.phone) return `${c.phone_dial ?? ''}${c.phone}`
  return null
}
function phoneTypeLabel(ph) {
  if (ph.is_primary) return 'Principal'
  return ph.label && ph.label !== 'Principal' ? ph.label : 'Otro'
}

// Muestra el número (dial + nacional agrupado) resaltando, como un solo bloque
// continuo, el tramo del nacional que coincide con la búsqueda.
function HighlightedNumber({ dial, phone, query }) {
  const d   = dial ?? ''
  const nat = String(phone ?? '')
  const raw = d + nat
  const q   = (query ?? '').replace(/[^\d+]/g, '')

  // Rango coincidente trasladado a coordenadas del número nacional
  let ns = -1, ne = -1
  if (q.length >= 1) {
    const idx = raw.indexOf(q)
    if (idx >= 0) { ns = Math.max(0, idx - d.length); ne = Math.max(0, idx + q.length - d.length) }
  }
  const inMatch = j => j >= ns && j < ne

  let pre = '', mid = '', post = ''
  for (let j = 0; j < nat.length; j++) {
    if (j > 0 && j % 3 === 0) {                 // espacio de agrupación antes del dígito j
      if (inMatch(j - 1) && inMatch(j)) mid += ' '
      else if (j <= ns) pre += ' '
      else post += ' '
    }
    const ch = nat[j]
    if (inMatch(j)) mid += ch
    else if (j < ns) pre += ch
    else post += ch
  }

  return (
    <span className="font-mono text-sm tabular-nums text-foreground">
      <span className="text-muted-foreground">{d}</span>{d && ' '}
      {pre}
      {mid && <span className="rounded bg-jungle-green-100 font-semibold text-jungle-green-800">{mid}</span>}
      {post}
    </span>
  )
}
function timeLabel(dateStr) {
  if (!dateStr) return ''
  const d   = new Date(dateStr)
  const now = new Date()
  const diffH = (now - d) / 3600000
  if (diffH < 24 && d.getDate() === now.getDate())
    return d.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })
  if (diffH < 48) return 'Ayer'
  return d.toLocaleDateString('es', { day: '2-digit', month: '2-digit' })
}

function Avatar({ name, phone, channel, size = 'md' }) {
  const sz  = size === 'sm' ? 'w-9 h-9 text-xs' : size === 'lg' ? 'w-16 h-16 text-2xl' : 'w-11 h-11 text-sm'
  const clr = avatarColor(phone || name)
  return (
    <div className={`${sz} ${clr} rounded-full flex items-center justify-center font-bold shrink-0`}>
      {initials(name, phone)}
    </div>
  )
}

function ChannelBadge({ channel, className }) {
  return (
    <span className={cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium', CHANNEL_TINT[channel] ?? 'bg-muted text-muted-foreground', className)}>
      <ChannelLogo channel={channel} size={13} decorative /> {CHANNEL_LABEL[channel] ?? channel}
    </span>
  )
}

// ── Modal nuevo mensaje ──────────────────────────────────────────────────────
function NewMessageModal({ onClose, onSent, initialChannel, initialPhone, initialAccountId }) {
  const initCountry = initialPhone ? (resolveCountry({ phone: initialPhone }) ?? DEFAULT_COUNTRY) : DEFAULT_COUNTRY
  const [channel, setChannel]         = useState(initialChannel ?? 'whatsapp')
  const [waAccounts, setWaAccounts]   = useState([])
  const [smsAccounts, setSmsAccounts] = useState([])
  // Hereda la "vía" filtrada en el Inbox; si no hay, cae al primero disponible.
  const [accountId, setAccountId]     = useState(initialAccountId ?? '')
  const [mode, setMode]               = useState(initialPhone ? 'manual' : 'search') // 'search' | 'manual'
  const [query, setQuery]             = useState('')
  const [results, setResults]         = useState([])
  const [selected, setSelected]       = useState(null)
  const [manualCountry, setManualCountry] = useState(initCountry)
  const [manualNumber, setManualNumber]   = useState(initialPhone ? nationalNumber(initialPhone, initCountry) : '')
  const [message, setMessage]         = useState('')
  const [sending, setSending]         = useState(false)
  const [error, setError]             = useState(null)
  const searchRef = useRef(null)

  useEffect(() => {
    api.get('/whatsapp/accounts').then(r => {
      setWaAccounts(r.data.filter(a => a.is_connected))
    }).catch(() => {})
    api.get('/sms/accounts').then(r => {
      setSmsAccounts(r.data.filter(a => a.is_online))
    }).catch(() => {})
  }, [])

  // Mantiene la cuenta elegida mientras siga siendo válida para el canal actual
  // (así no se pierde la vía heredada del filtro). Si no hay una válida: con un
  // único número se autoselecciona; con varios se deja vacío para que el usuario
  // elija a conciencia y no se envíe desde un número arbitrario.
  useEffect(() => {
    const list = channel === 'whatsapp' ? waAccounts : smsAccounts
    setAccountId(prev => {
      if (list.some(a => a.id === prev)) return prev
      return list.length === 1 ? list[0].id : ''
    })
  }, [channel, waAccounts, smsAccounts])

  useEffect(() => {
    if (mode !== 'search' || query.length < 1) { setResults([]); return }
    const t = setTimeout(() => {
      api.get(`/contacts/search?q=${encodeURIComponent(query)}&limit=8`)
        .then(r => setResults(r.data)).catch(() => {})
    }, 250)
    return () => clearTimeout(t)
  }, [query, mode])

  const accounts       = channel === 'whatsapp' ? waAccounts : smsAccounts
  const noAccounts     = accounts.length === 0
  const selectedAccount = accounts.find(a => a.id === accountId) ?? null
  const accountOpts = accounts.map(a => ({
    value: a.id,
    label: `${a.name} · ${a.phone_number ?? a.instance_name ?? '—'}`,
    icon: <span className={cn('h-2 w-2 shrink-0 rounded-full', channel === 'sms' ? 'bg-violet-500' : 'bg-green-500')} />,
  }))

  const manualDigits = manualNumber.replace(/\D/g, '')
  const manualFull   = manualDigits.length >= 6 ? `${manualCountry.dial}${manualDigits}` : null
  const selFull      = selected ? fullContactPhone(selected) : null
  const destination  = mode === 'search' ? selFull : manualFull

  function switchMode(m) { setMode(m); setError(null); setSelected(null); setQuery('') }

  async function send(e) {
    e.preventDefault()
    if (!destination) { setError(mode === 'search' ? 'Selecciona un contacto' : 'Ingresa un número válido'); return }
    if (!accountId)   { setError('Elige el número desde el que quieres enviar'); return }
    setSending(true); setError(null)
    try {
      const r = await api.post('/messages/send', {
        channel, account_id: accountId, to: destination, message: message.trim(),
      })
      onSent(r.data.conversation); onClose()
    } catch (err) {
      setError(err.response?.data?.error ?? err.message)
    } finally { setSending(false) }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-md rounded-2xl border bg-card shadow-xl">
        <div className="flex items-center justify-between border-b px-6 py-4">
          <h2 className="flex items-center gap-2 font-semibold text-foreground"><Send size={16} strokeWidth={1.75} /> Nuevo mensaje</h2>
          <Button variant="ghost" size="icon" onClick={onClose} className="h-8 w-8 text-muted-foreground"><X size={18} strokeWidth={1.75} /></Button>
        </div>

        <form onSubmit={send} className="space-y-4 p-5">
          {/* Canal */}
          <div>
            <label className="mb-1.5 block text-xs font-semibold text-muted-foreground">Canal</label>
            <div className="flex gap-2">
              {[{ ch: 'whatsapp', lbl: 'WhatsApp', Icon: WhatsAppIcon }, { ch: 'sms', lbl: 'SMS', Icon: SmsIcon }].map(({ ch, lbl, Icon }) => (
                <button key={ch} type="button" onClick={() => { setChannel(ch); setError(null) }}
                  className={cn('flex flex-1 items-center justify-center gap-2 rounded-xl border-2 py-2.5 text-sm font-medium transition-colors',
                    channel === ch
                      ? ch === 'whatsapp' ? 'border-green-500 bg-green-50 text-green-700' : 'border-violet-500 bg-violet-50 text-violet-700'
                      : 'border-border text-muted-foreground hover:bg-muted/60')}>
                  <Icon size={18} decorative />{lbl}
                </button>
              ))}
            </div>
          </div>

          {/* Enviar desde (cuenta/vía) */}
          <div>
            <label className="mb-1.5 block text-xs font-semibold text-muted-foreground">Enviar desde</label>
            {noAccounts ? (
              <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-700">
                <AlertTriangle size={14} strokeWidth={1.75} /> {channel === 'whatsapp' ? 'Ningún número WhatsApp conectado' : 'Ningún gateway SMS online'}
              </div>
            ) : (
              <>
                <SelectMenu value={accountId} onChange={setAccountId} options={accountOpts}
                  className={cn(!accountId && 'border-amber-400 ring-2 ring-amber-200')}
                  leadingIcon={<PhoneCall size={15} className={cn('shrink-0', accountId ? 'text-muted-foreground' : 'text-amber-600')} />}
                  placeholder="Elegir número..." />
                {selectedAccount ? (
                  <p className="mt-1.5 text-xs text-muted-foreground">
                    {channel === 'sms' ? 'El SMS saldrá desde' : 'El mensaje saldrá desde'}{' '}
                    <span className="font-mono font-medium text-foreground">
                      {selectedAccount.phone_number ?? selectedAccount.instance_name ?? '—'}
                    </span>
                  </p>
                ) : (
                  <p className="mt-1.5 flex items-start gap-1.5 rounded-lg bg-amber-50 px-2.5 py-1.5 text-xs font-medium leading-snug text-amber-700">
                    <AlertTriangle size={14} strokeWidth={1.75} className="mt-px shrink-0" />
                    Tienes {accounts.length} números {channel === 'sms' ? 'SMS' : 'de WhatsApp'}: elige arriba desde cuál enviar para continuar.
                  </p>
                )}
              </>
            )}
          </div>

          {/* Para (destinatario) */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label className="text-xs font-semibold text-muted-foreground">Para</label>
              <div className="flex gap-0.5 rounded-lg bg-muted p-0.5">
                {[{ k: 'search', t: 'Buscar contacto' }, { k: 'manual', t: 'Número nuevo' }].map(({ k, t }) => (
                  <button key={k} type="button" onClick={() => switchMode(k)}
                    className={cn('rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors',
                      mode === k ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}>
                    {t}
                  </button>
                ))}
              </div>
            </div>

            {mode === 'manual' ? (
              <CountryPhoneInput country={manualCountry} setCountry={setManualCountry} number={manualNumber} setNumber={setManualNumber} placeholder="986 095 857" />
            ) : selected ? (
              (() => {
                const selName = [selected.first_name, selected.last_name].filter(Boolean).join(' ')
                const selCt   = selFull ? resolveCountry({ phone_country: selected.phone_country, phone: selFull }) : null
                return (
                  <div className="flex items-center gap-3 rounded-xl border-2 border-jungle-green-500 bg-jungle-green-50 px-3 py-2.5">
                    <Avatar name={selName} phone={selFull} channel={channel} size="sm" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-foreground">{selName || selFull}</p>
                      <p className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">
                        {selCt && <Flag code={selCt.code} className="h-2.5 w-3.5" />}
                        <span className="font-mono">{selFull}</span>
                        {selected.label && <span className="rounded-full bg-jungle-green-100 px-1.5 py-0.5 text-[10px] font-medium text-jungle-green-700">{phoneTypeLabel(selected)}</span>}
                      </p>
                    </div>
                    <button type="button" onClick={() => { setSelected(null); searchRef.current?.focus() }} className="shrink-0 text-muted-foreground hover:text-foreground"><X size={16} strokeWidth={1.75} /></button>
                  </div>
                )
              })()
            ) : (
              <div className="relative">
                <Search className="pointer-events-none absolute left-4 top-1/2 h-[18px] w-[18px] -translate-y-1/2 text-muted-foreground" strokeWidth={1.75} />
                <Input ref={searchRef} autoFocus value={query} onChange={e => setQuery(e.target.value)} placeholder="Nombre, número o correo..."
                  className="h-[52px] rounded-xl border-transparent bg-muted/60 pl-11 text-base shadow-none transition-colors focus-visible:border-ring focus-visible:bg-background focus-visible:ring-0" />
                {results.length > 0 && (
                  <div className="absolute top-full z-10 mt-1 max-h-80 w-full overflow-y-auto rounded-xl border bg-card p-1.5 shadow-lg">
                    {results.map(c => {
                      const fullname = [c.first_name, c.last_name].filter(Boolean).join(' ')
                      const phones   = c.phones ?? []
                      return (
                        <div key={c.id} className="flex gap-2.5 rounded-lg px-2 py-1.5">
                          <Avatar name={fullname} phone={phones[0] ? `${phones[0].phone_dial ?? ''}${phones[0].phone}` : null} channel={channel} size="sm" />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium text-foreground">{fullname || c.email || 'Contacto'}</p>
                            {c.email && fullname && <p className="truncate text-[11px] text-muted-foreground">{c.email}{c.list_name ? ` · ${c.list_name}` : ''}</p>}
                            {phones.length > 0 ? (
                              <div className="mt-1 space-y-0.5">
                                {phones.map((ph, i) => {
                                  const full = `${ph.phone_dial ?? ''}${ph.phone}`
                                  const ct   = resolveCountry({ phone_country: ph.phone_country, phone: full })
                                  return (
                                    <button key={i} type="button"
                                      onClick={() => { setSelected({ first_name: c.first_name, last_name: c.last_name, email: c.email, ...ph }); setResults([]) }}
                                      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-jungle-green-50">
                                      {ct ? <Flag code={ct.code} className="h-3 w-4 shrink-0" /> : <Phone size={13} className="shrink-0 text-muted-foreground" />}
                                      <HighlightedNumber dial={ph.phone_dial} phone={ph.phone} query={query} />
                                      <span className={cn('ml-auto shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium',
                                        ph.is_primary ? 'bg-jungle-green-100 text-jungle-green-700' : 'border text-muted-foreground')}>
                                        {phoneTypeLabel(ph)}
                                      </span>
                                    </button>
                                  )
                                })}
                              </div>
                            ) : (
                              <p className="mt-0.5 text-[11px] text-muted-foreground">Sin teléfono registrado</p>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
                {query.length > 0 && results.length === 0 && (
                  <p className="mt-1.5 text-xs text-muted-foreground">Sin resultados. Usa <button type="button" onClick={() => switchMode('manual')} className="font-medium text-jungle-green-700 hover:underline">Número nuevo</button> para escribir un número.</p>
                )}
              </div>
            )}
          </div>

          {/* Mensaje */}
          <div>
            <label className="mb-1.5 block text-xs font-semibold text-muted-foreground">Mensaje</label>
            <textarea value={message} onChange={e => setMessage(e.target.value)} required rows={3} placeholder="Escribe tu mensaje..."
              className="w-full resize-none rounded-xl border-transparent bg-muted/60 px-3.5 py-2.5 text-sm text-foreground shadow-none transition-colors focus:border-ring focus:bg-background focus:outline-none" />
            <p className="mt-1 text-right text-xs text-muted-foreground">{message.length} caracteres</p>
          </div>

          {error && <div className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"><XCircle size={14} strokeWidth={1.75} /> {error}</div>}

          <div className="flex gap-3">
            <Button type="submit" disabled={sending || noAccounts || !accountId || !message.trim() || !destination} className="flex-1">
              {sending
                ? <><Loader2 size={14} className="animate-spin" /> Enviando...</>
                : !accountId && !noAccounts
                ? <><PhoneCall size={14} strokeWidth={1.75} /> Elige un número</>
                : <><Send size={14} strokeWidth={1.75} /> Enviar</>}
            </Button>
            <Button type="button" variant="outline" onClick={onClose} className="flex-1">Cancelar</Button>
          </div>
        </form>
      </div>
    </div>
  )
}

// ── Modal resumen IA ─────────────────────────────────────────────────────────
function AiSummaryModal({ loading, error, summary, onClose, onRegenerate }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="flex max-h-[80vh] w-full max-w-lg flex-col rounded-2xl border bg-card shadow-xl">
        <div className="flex items-center justify-between border-b px-6 py-4">
          <h2 className="flex items-center gap-2 font-semibold text-foreground"><Bot size={16} strokeWidth={1.75} /> Resumen IA</h2>
          <Button variant="ghost" size="icon" onClick={onClose} className="h-8 w-8 text-muted-foreground"><X size={18} strokeWidth={1.75} /></Button>
        </div>

        <div className="flex-1 overflow-y-auto p-5">
          {loading && (
            <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
              <Loader2 size={16} className="animate-spin" /> Generando resumen…
            </div>
          )}
          {!loading && error && (
            <div className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
              <XCircle size={14} strokeWidth={1.75} /> {error}
            </div>
          )}
          {!loading && !error && summary && (
            <p className="whitespace-pre-wrap text-sm leading-relaxed text-foreground">{summary}</p>
          )}
        </div>

        <div className="flex gap-3 border-t p-4">
          <Button type="button" variant="outline" onClick={onRegenerate} disabled={loading} className="flex-1">
            {loading ? <><Loader2 size={14} className="animate-spin" /> Generando...</> : <><RotateCcw size={14} strokeWidth={1.75} /> Regenerar</>}
          </Button>
          <Button type="button" variant="outline" onClick={onClose} className="flex-1">Cerrar</Button>
        </div>
      </div>
    </div>
  )
}

// ── Panel derecho: detalle del contacto/conversación ─────────────────────────
function PanelRow({ icon: Icon, label, children }) {
  return (
    <div className="flex items-start gap-2.5 text-sm">
      <Icon size={15} className="mt-0.5 shrink-0 text-muted-foreground" />
      <div className="min-w-0">
        <p className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</p>
        <div className="text-foreground">{children}</div>
      </div>
    </div>
  )
}

function ContactPanel({ conversation, messages, onClose }) {
  const [contact, setContact] = useState(null)
  useEffect(() => {
    if (!conversation?.contact_phone) { setContact(null); return }
    api.get(`/contacts/by-phone/${encodeURIComponent(conversation.contact_phone)}`)
      .then(r => setContact(r.data)).catch(() => setContact(null))
  }, [conversation?.contact_phone])

  if (!conversation) return null

  const name = contact
    ? [contact.first_name, contact.last_name].filter(Boolean).join(' ')
    : conversation.contact_name ?? ''
  const convCountry = resolveCountry({ phone: conversation.contact_phone })
  // Totales del servidor: en el cliente solo está la última página de mensajes.
  const inCount  = conversation.received_count ?? messages.filter(m => m.direction === 'inbound').length
  const outCount = conversation.sent_count     ?? messages.filter(m => m.direction === 'outbound').length
  const started  = conversation.created_at
    ? new Date(conversation.created_at).toLocaleDateString('es', { day: '2-digit', month: 'short', year: 'numeric' })
    : null

  return (
    <div className="flex w-80 shrink-0 flex-col overflow-y-auto rounded-2xl bg-card shadow-sm ring-1 ring-slate-200/60">
      {/* Cabecera */}
      <div className="border-b p-5 text-center">
        <div className="mx-auto mb-3 flex h-16 w-16 items-center justify-center rounded-2xl bg-jungle-green-600 text-2xl font-bold text-white shadow-lg shadow-jungle-green-600/20">
          {initials(name, conversation.contact_phone)}
        </div>
        <p className="font-semibold text-foreground">{name || (conversation.is_group ? 'Grupo' : formatPhone(conversation.contact_phone))}</p>
        <div className="mt-1 flex items-center justify-center gap-1.5 text-sm text-muted-foreground">
          {conversation.is_group ? (
            <GrupoLabel />
          ) : (
            <PhoneLabel phone={conversation.contact_phone} showCountry className="text-foreground/80" />
          )}
        </div>
        <div className="mt-2.5 flex items-center justify-center gap-2">
          <ChannelBadge channel={conversation.channel} />
          {contact?.is_subscribed === false
            ? <span className="rounded-full bg-red-100 px-2 py-0.5 text-[11px] font-medium text-red-700">Desuscrito</span>
            : contact && <span className="inline-flex items-center gap-1 rounded-full bg-jungle-green-50 px-2 py-0.5 text-[11px] font-medium text-jungle-green-700"><CheckCircle size={10} /> Suscrito</span>}
        </div>
      </div>

      {/* Datos de la conversación */}
      <div className="space-y-3 border-b p-4">
        <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Conversación</p>
        <PanelRow icon={PhoneCall} label="Cuenta usada">
          {conversation.account_name
            ? <span>{conversation.account_name} {conversation.account_phone && <span className="text-xs tabular-nums text-muted-foreground">· {formatPhone(conversation.account_phone)}</span>}</span>
            : <span className="text-muted-foreground">—</span>}
        </PanelRow>
        {started && <PanelRow icon={Clock} label="Iniciada">{started}</PanelRow>}
        <PanelRow icon={MessageCircle} label="Mensajes">
          <span>{inCount + outCount} <span className="text-xs text-muted-foreground">· {inCount} recibidos · {outCount} enviados</span></span>
        </PanelRow>
      </div>

      {/* Información de contacto */}
      {contact && (contact.phones?.length > 0 || contact.emails?.length > 0) && (
        <div className="space-y-2 border-b p-4">
          <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Información de contacto</p>
          {contact.phones?.map(p => {
            const ct = resolveCountry({ phone_country: p.phone_country, phone: `${p.phone_dial ?? ''}${p.phone}` })
            return (
              <div key={p.id} className="flex items-center gap-2.5">
                <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-muted">
                  {ct ? <Flag code={ct.code} className="h-3.5 w-5" /> : <Phone size={14} className="text-muted-foreground" />}
                </span>
                <span className="flex-1 truncate font-mono text-sm text-foreground">
                  <span className="text-muted-foreground">{p.phone_dial}</span> {formatNational(p.phone)}
                </span>
                {p.is_primary && <span className="rounded-full bg-jungle-green-100 px-1.5 py-0.5 text-[10px] font-semibold text-jungle-green-700">Principal</span>}
              </div>
            )
          })}
          {contact.emails?.map(em => (
            <div key={em.id} className="flex items-center gap-2.5">
              <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-muted text-muted-foreground"><AtSign size={14} /></span>
              <span className="flex-1 truncate text-sm text-foreground">{em.email}</span>
              {em.is_primary && <span className="rounded-full bg-jungle-green-100 px-1.5 py-0.5 text-[10px] font-semibold text-jungle-green-700">Principal</span>}
            </div>
          ))}
        </div>
      )}

      {/* Listas */}
      {contact?.lists?.length > 0 && (
        <div className="border-b p-4">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Listas</p>
          <div className="flex flex-wrap gap-1.5">
            {contact.lists.map(l => (
              <span key={l.id} className="inline-flex items-center gap-1 rounded-full bg-jungle-green-50 px-2 py-1 text-xs font-medium text-jungle-green-700"><Users size={11} /> {l.name}</span>
            ))}
          </div>
        </div>
      )}

      {/* Ver 360 / agregar */}
      <div className="mt-auto border-t p-4">
        {contact ? (
          <Button asChild variant="outline" className="w-full">
            <a href={`/dashboard/contacts/${contact.id}`}><ExternalLink size={14} strokeWidth={1.75} /> Ver perfil 360°</a>
          </Button>
        ) : (
          <div className="rounded-xl border border-amber-100 bg-amber-50 p-3 text-xs text-amber-700">
            Este número no está en tus listas de contactos.
            <a href={`/dashboard/contacts?nuevo=1&telefono=${encodeURIComponent(conversation.contact_phone ?? '')}&nombre=${encodeURIComponent(conversation.contact_name ?? '')}`}
              className="mt-1 block font-medium underline">Agregar a contactos →</a>
          </div>
        )}
      </div>
    </div>
  )
}

// ── Renderizador de media ────────────────────────────────────────────────────
// Aviso limpio (sin emojis) cuando el adjunto no se pudo descargar de WhatsApp.
function MediaNoDisponible({ Icon, texto, isOut }) {
  return (
    <div className={cn('mb-1 flex items-center gap-2 rounded-xl px-3 py-2.5 text-xs',
      isOut ? 'bg-white/10 text-navy-100' : 'bg-slate-100 text-slate-500')}>
      <Icon size={16} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />
      <span>{texto}</span>
    </div>
  )
}

function MediaContent({ msg, isOut }) {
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
const ESTADO_RANK = { sending: 0, sent: 1, delivered: 2, read: 3 }
function mejorEstado(a, b) {
  if (!a) return b
  if (!b) return a
  return (ESTADO_RANK[b] ?? -1) > (ESTADO_RANK[a] ?? -1) ? b : a
}

// Vista previa del último mensaje en la bandeja, estilo WhatsApp Web: si es un
// adjunto, icono fino del tipo + "Foto" / "Audio" / "Video" / "Documento"
// (o el pie de foto si lo tiene). Nunca un emoji (en Windows se ven mal).
const MEDIA_PREVIEW = {
  image:    { Icon: ImageIcon, label: 'Foto' },
  video:    { Icon: Video,     label: 'Video' },
  audio:    { Icon: Mic,       label: 'Audio' },
  document: { Icon: FileText,  label: 'Documento' },
  sticker:  { Icon: Sticker,   label: 'Sticker' },
}
function LastMessagePreview({ body, mediaType, caption }) {
  const texto = (body ?? '').trim() || (caption ?? '').trim()
  const media = mediaType ? (MEDIA_PREVIEW[mediaType] ?? { Icon: FileText, label: 'Archivo' }) : null
  if (!media) return <span className="truncate">{texto || 'Mensaje'}</span>
  return (
    <span className="flex min-w-0 items-center gap-1">
      <media.Icon size={14} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />
      <span className="truncate">{texto || media.label}</span>
    </span>
  )
}

// readColor: color del "visto" (en la burbuja índigo va cian brillante para que
// contraste; en la lista blanca, azul cielo). dimUnread: atenúa ✓ y ✓✓ no leídos
// para que el cambio a "visto" se note de un vistazo.
function MessageStatus({ status, readColor = '#0ea5e9', strokeWidth = 1.6, dimUnread = false, error = null }) {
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

// Etiqueta de presencia tipo WhatsApp ("en línea", "escribiendo...", "últ. vez hoy 14:30").
function PresenceLabel({ presence }) {
  if (!presence) return null
  const { presence: p, last_seen_at } = presence
  if (p === 'composing') return <span className="flex items-center gap-1 text-jungle-green-600"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-jungle-green-600" />escribiendo…</span>
  if (p === 'recording') return <span className="flex items-center gap-1 text-jungle-green-600"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-jungle-green-600" />grabando audio…</span>
  if (p === 'available') return <span className="flex items-center gap-1 text-jungle-green-600"><span className="h-1.5 w-1.5 rounded-full bg-jungle-green-500" />en línea</span>
  if (last_seen_at) {
    const d = new Date(last_seen_at)
    const ahora = new Date()
    const hoy = d.toDateString() === ahora.toDateString()
    const txt = hoy
      ? `hoy ${d.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })}`
      : d.toLocaleDateString('es', { day: '2-digit', month: '2-digit' }) + ` ${d.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })}`
    return <span>últ. vez {txt}</span>
  }
  return null
}

// ── Página principal ─────────────────────────────────────────────────────────
const STATUS_FILTERS = [
  { key: 'open',   label: 'Abiertas' },
  { key: 'closed', label: 'Cerradas' },
  { key: 'all',    label: 'Todas' },
]
// Rol del número: separa el chat 1-a-1 (Individual) de las conversaciones de campaña.
const ROLE_FILTERS = [
  { key: 'advisor',  label: 'Individual' },
  { key: 'campaign', label: 'Campaña' },
  { key: '',         label: 'Todas' },
]
const CHANNEL_FILTERS = [
  { key: '',         label: 'Todos', Icon: null },
  { key: 'whatsapp', label: 'WhatsApp', Icon: WhatsAppIcon },
  { key: 'sms',      label: 'SMS', Icon: SmsIcon },
]

export default function InboxPage() {
  const [conversations, setConversations] = useState([])
  const [selected, setSelected]           = useState(null)
  const [messages, setMessages]           = useState([])
  // Paginación (scroll hacia arriba, como WhatsApp Web)
  const [hasMore, setHasMore]             = useState(false)
  const [loadingOlder, setLoadingOlder]   = useState(false)
  const messagesBoxRef  = useRef(null)
  const restoreScrollRef = useRef(null) // { height, top } para no saltar al anteponer
  const [replyText, setReplyText]         = useState('')
  const [sending, setSending]             = useState(false)
  const [channelFilter, setChannelFilter] = useState('')
  const [statusFilter, setStatusFilter]   = useState('open')
  const [accountFilter, setAccountFilter] = useState('')
  // Filtro por rol del número: '' (Todas) | 'advisor' (Individual) | 'campaign' (Campaña).
  // Por defecto Individual: separa el chat 1-a-1 de las conversaciones de campaña.
  const [roleFilter, setRoleFilter]       = useState('advisor')
  const [unreadOnly, setUnreadOnly]       = useState(false)
  const [search, setSearch]               = useState('')
  const [accounts, setAccounts]           = useState([])
  const [showNew, setShowNew]             = useState(false)
  const [newMsgOpts, setNewMsgOpts]       = useState(null)
  const messagesEndRef  = useRef(null)
  const inputRef        = useRef(null)
  const fileInputRef    = useRef(null)
  const selectedIdRef   = useRef(null)
  const [attachPreview, setAttachPreview] = useState(null)
  const [uploading, setUploading]         = useState(false)
  const [presence, setPresence]           = useState(null) // { presence, last_seen_at }
  const [senderStatus, setSenderStatus]   = useState(null) // { online, message } del número "Desde"
  const [sendError, setSendError]         = useState(null) // error del último envío (en línea, sin alert)
  const [showAiSummary, setShowAiSummary]       = useState(false)
  const [aiSummaryLoading, setAiSummaryLoading] = useState(false)
  const [aiSummaryError, setAiSummaryError]     = useState(null)
  const [aiSummaryText, setAiSummaryText]       = useState(null)
  const [statusActionError, setStatusActionError] = useState(null)
  // Usuario actual (asesor = tiene member_id) y asesor a cargo de cada chat.
  const [me, setMe]                       = useState(null)
  const myMemberId                        = me?.member_id ?? null
  const myMemberIdRef                     = useRef(null)
  const [assignBusy, setAssignBusy]       = useState(false)
  const [aviso, setAviso]                 = useState(null) // p. ej. "Ana tomó el chat que tenías abierto"
  // Último acuse conocido por message_id (✓ / ✓✓ / ✓✓ azul), para no perderlo
  // cuando llega por SSE antes que el mensaje mismo.
  const estadosRef = useRef(new Map())
  const conEstadoConocido = useCallback(msg => {
    const conocido = estadosRef.current.get(msg.id)
    return conocido ? { ...msg, status: mejorEstado(msg.status, conocido) } : msg
  }, [])

  const loadConversations = useCallback(() => {
    const params = new URLSearchParams()
    if (channelFilter) params.set('channel', channelFilter)
    if (accountFilter) params.set('account', accountFilter)
    if (roleFilter)    params.set('role', roleFilter)
    params.set('status', statusFilter)
    api.get(`/conversations?${params.toString()}`).then(r => setConversations(r.data)).catch(() => {})
  }, [channelFilter, statusFilter, accountFilter, roleFilter])

  useEffect(() => { loadConversations() }, [loadConversations])

  useEffect(() => {
    api.get('/auth/me').then(r => setMe(r.data)).catch(() => {})
  }, [])
  useEffect(() => { myMemberIdRef.current = myMemberId }, [myMemberId])

  // Cuentas (números) disponibles para el filtro "vía"
  useEffect(() => {
    Promise.all([
      api.get('/whatsapp/accounts').catch(() => ({ data: [] })),
      api.get('/sms/accounts').catch(() => ({ data: [] })),
    ]).then(([wa, sms]) => {
      setAccounts([
        ...wa.data.map(a => ({ ...a, channel: 'whatsapp' })),
        ...sms.data.map(a => ({ ...a, channel: 'sms' })),
      ])
    })
  }, [])
  // SSE: push del backend en vez de polling. Reconecta solo si la pestaña vuelve
  // a estar visible. Fallback de polling cada 60s por si el stream se rompe.
  useEffect(() => {
    const token = typeof window !== 'undefined' ? localStorage.getItem('kubo_token') : null
    if (!token) return

    const base = (process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001/api/v1').replace(/\/$/, '')
    let es = null
    let pollFallback = null
    let cerrado = false
    let huboCorte = false

    // Trae de la BD la bandeja y los mensajes del chat abierto (sin bajar ningún
    // check que ya se haya pintado en vivo).
    function resincronizar() {
      loadConversations()
      const convId = selectedIdRef.current
      if (!convId) return
      api.get(`/conversations/${convId}`).then(r => {
        if (selectedIdRef.current !== convId) return   // cambió de chat mientras tanto
        const delServidor = (r.data.messages ?? []).map(conEstadoConocido)
        setMessages(prev => {
          const actual = new Map(prev.map(m => [m.id, m.status]))
          const pagina = delServidor.map(m => actual.has(m.id) ? { ...m, status: mejorEstado(m.status, actual.get(m.id)) } : m)
          // El servidor solo devuelve la ÚLTIMA página: se conservan los mensajes más
          // antiguos ya cargados con el scroll (los anteriores al primero de la página).
          const primero = pagina[0]?.created_at
          const idsPagina = new Set(pagina.map(m => m.id))
          const antiguos = primero
            ? prev.filter(m => !idsPagina.has(m.id) && !m.temporal && new Date(m.created_at) < new Date(primero))
            : []
          return [...antiguos, ...pagina]
        })
      }).catch(() => {})
    }

    function aplicarEventoMensajeNuevo(payload) {
      const convId = payload.conversation_id
      // Si su acuse (✓✓) llegó antes que el mensaje, se aplica aquí.
      const msg    = payload.message ? conEstadoConocido(payload.message) : payload.message
      // Si la conv abierta es la del mensaje, lo agrego al stream sin pedir nada.
      if (selectedIdRef.current === convId && msg) {
        setMessages(prev => {
          if (prev.some(m => m.id === msg.id)) {
            return prev.map(m => m.id === msg.id ? { ...m, status: mejorEstado(m.status, msg.status) } : m)
          }
          setTimeout(() => messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 50)
          return [...prev, msg]
        })
      }
      // Actualizar la lista en memoria: mover conv arriba + refrescar preview/unread.
      if (msg) {
        setConversations(prev => {
          const idx = prev.findIndex(c => c.id === convId)
          if (idx < 0) { loadConversations(); return prev } // no la tenemos cargada, fallback
          const c = {
            ...prev[idx],
            last_message_id: msg.id,
            last_body:      msg.body,
            last_media_type: msg.media_type ?? null,
            last_media_caption: msg.media_caption ?? null,
            last_direction: msg.direction,
            last_status:    prev[idx].last_message_id === msg.id ? mejorEstado(prev[idx].last_status, msg.status) : msg.status,
            last_message_at: msg.created_at ?? new Date().toISOString(),
            unread_count:   msg.direction === 'inbound' && selectedIdRef.current !== convId
                              ? (prev[idx].unread_count ?? 0) + 1
                              : prev[idx].unread_count ?? 0,
          }
          const sin = prev.filter((_, i) => i !== idx)
          return [c, ...sin]
        })
      } else {
        loadConversations()
      }
    }

    function aplicarEventoEstado(payload) {
      const { message_id, conversation_id, status, delivered_at, read_at } = payload
      // Se recuerda el último acuse por mensaje: si llega antes que el propio
      // mensaje (SSE o respuesta del POST), se aplica cuando éste aparezca.
      const cache = estadosRef.current
      cache.set(message_id, mejorEstado(cache.get(message_id), status))
      if (cache.size > 1000) cache.delete(cache.keys().next().value)

      setMessages(prev => prev.map(m =>
        m.id === message_id
          ? { ...m, status: mejorEstado(m.status, status), delivered_at: delivered_at ?? m.delivered_at, read_at: read_at ?? m.read_at }
          : m
      ))
      // Sidebar: solo si ESTE mensaje es el último de la conversación (si no, un
      // acuse de un mensaje viejo pintaría ✓✓ sobre el último).
      setConversations(prev => prev.map(c =>
        c.id === conversation_id && c.last_message_id === message_id
          ? { ...c, last_status: mejorEstado(c.last_status, status) }
          : c
      ))
    }

    function aplicarEventoConvLeida(payload) {
      setConversations(prev => prev.map(c =>
        c.id === payload.conversation_id ? { ...c, unread_count: 0 } : c
      ))
    }

    // Cambió el asesor a cargo de un chat (alguien lo tomó, o asignación automática).
    function aplicarAsignacion(p) {
      // Solo cambia la etiqueta "quién lo atiende": el chat sigue abierto y se
      // puede seguir escribiendo.
      if (selectedIdRef.current === p.conversation_id) {
        setSelected(s => s && s.id === p.conversation_id
          ? { ...s, assigned_member_id: p.assigned_member_id, assigned_member_name: p.assigned_member_name }
          : s)
      }
      loadConversations()
    }

    // Cambiaron los asesores de un número: recalcular lo que se ve.
    function aplicarCambioAsesores() {
      loadConversations()
      const convId = selectedIdRef.current
      if (!convId) return
      api.get(`/conversations/${convId}`).catch(err => {
        if (err.response?.status === 404 && selectedIdRef.current === convId) {
          setSelected(null); setMessages([])
          setAviso('Ya no tienes acceso al chat que tenías abierto.')
        }
      })
    }

    function aplicarPresencia(payload) {
      // Filtramos al contacto que esté abierto en el chat
      const selPhone = selectedRef.current?.contact_phone
      if (selPhone && selPhone === payload.contact_phone) {
        setPresence({ presence: payload.presence, last_seen_at: payload.last_seen_at })
      }
    }

    function abrir() {
      if (cerrado) return
      try {
        es = new EventSource(`${base}/events?token=${encodeURIComponent(token)}`)
        es.addEventListener('message:new',     e => aplicarEventoMensajeNuevo(JSON.parse(e.data)))
        es.addEventListener('message:status',  e => aplicarEventoEstado(JSON.parse(e.data)))
        es.addEventListener('conversation:read', e => aplicarEventoConvLeida(JSON.parse(e.data)))
        es.addEventListener('presence:update', e => aplicarPresencia(JSON.parse(e.data)))
        es.addEventListener('conversation:assigned', e => aplicarAsignacion(JSON.parse(e.data)))
        es.addEventListener('account:members', () => aplicarCambioAsesores())
        es.onerror = () => {
          huboCorte = true
          // EventSource reintenta solo. Si lo hace muchas veces, activamos fallback de polling
          // mientras tanto para no quedar a ciegas.
          if (!pollFallback) pollFallback = setInterval(resincronizar, 60000)
        }
        es.onopen = () => {
          if (pollFallback) { clearInterval(pollFallback); pollFallback = null }
          // Tras un corte, lo emitido mientras tanto se perdió → traerlo de la BD.
          if (huboCorte) { huboCorte = false; resincronizar() }
        }
      } catch {}
    }

    abrir()

    function onVisibilityChange() {
      if (document.hidden) {
        es?.close(); es = null
        if (pollFallback) { clearInterval(pollFallback); pollFallback = null }
      } else if (!es) {
        // Mientras la pestaña estuvo oculta el stream estaba cerrado: los acuses
        // (✓✓ / azul) y mensajes de ese lapso se perdieron. Se resincronizan la
        // bandeja Y el chat abierto (antes solo la bandeja → chat desfasado).
        resincronizar()
        abrir()
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      cerrado = true
      document.removeEventListener('visibilitychange', onVisibilityChange)
      es?.close()
      if (pollFallback) clearInterval(pollFallback)
    }
  }, [loadConversations])

  const selectedRef = useRef(null)
  useEffect(() => {
    selectedIdRef.current = selected?.id ?? null
    selectedRef.current = selected ?? null
  }, [selected])

  // Estado REAL del número que responde (el "Desde"): se consulta al abrir el
  // chat y cada 30 s. Si no está conectado, la línea "Desde" se pinta en rojo.
  useEffect(() => {
    const id = selected?.id
    if (!id) { setSenderStatus(null); return }
    let vivo = true
    const consultar = () => api.get(`/conversations/${id}/sender-status`)
      .then(r => { if (vivo && selectedIdRef.current === id) setSenderStatus(r.data) })
      .catch(() => {})
    consultar()
    const t = setInterval(consultar, 30000)
    return () => { vivo = false; clearInterval(t) }
  }, [selected?.id])

  // Tomar el chat abierto: queda a mi cargo (aunque lo tuviera otro asesor). Es
  // solo una marca de quién lo atiende; nadie pierde acceso al chat.
  async function tomarChat() {
    if (!selected) return
    setStatusActionError(null); setAssignBusy(true)
    try {
      const r = await api.post(`/conversations/${selected.id}/take`)
      const nuevo = r.data?.assigned_member_id ?? myMemberId
      setSelected(s => s ? { ...s, assigned_member_id: nuevo, assigned_member_name: me?.name ?? null } : s)
      loadConversations()
    } catch (err) {
      setStatusActionError(err.response?.data?.error ?? err.message)
    } finally {
      setAssignBusy(false)
    }
  }

  // Enlace directo a un chat (?c=<id>), p. ej. desde la ficha 360° del contacto.
  // Se lee de window.location para no exigir un Suspense por useSearchParams.
  useEffect(() => {
    const convId = new URLSearchParams(window.location.search).get('c')
    if (!convId) return
    openConversation({ id: convId }).catch(() => {})
    // Limpia el parámetro para que recargar no vuelva a forzar ese chat.
    window.history.replaceState(null, '', window.location.pathname)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function openConversation(conv) {
    setAviso(null)
    setSelected(conv)
    setSenderStatus(null); setSendError(null)
    setHasMore(false); restoreScrollRef.current = null
    setPresence(null) // reset hasta confirmar
    setShowAiSummary(false); setAiSummaryText(null); setAiSummaryError(null) // reset resumen IA al cambiar de chat
    setStatusActionError(null)
    const r = await api.get(`/conversations/${conv.id}`)
    setSelected(r.data)
    setMessages(r.data.messages ?? [])
    setHasMore(!!r.data.has_more)
    // Marca inbound como leídos POR el operador. El backend además emite
    // conversation:read para sincronizar otras pestañas / agentes.
    api.post(`/conversations/${conv.id}/read`).catch(() => {})
    // Solo WhatsApp tiene presencia. Le decimos a Baileys "avisame de este contacto".
    if (conv.channel === 'whatsapp') {
      api.post(`/conversations/${conv.id}/presence-subscribe`)
        .then(res => setPresence({ presence: res.data?.presence, last_seen_at: res.data?.last_seen_at }))
        .catch(() => {})
    }
    setTimeout(() => { messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' }); inputRef.current?.focus() }, 100)
  }

  // ── Scroll hacia arriba: cargar la página anterior (como WhatsApp Web) ──────
  const cargandoAnterioresRef = useRef(false)
  async function loadOlder() {
    const convId = selectedIdRef.current
    if (!convId || !hasMore || cargandoAnterioresRef.current) return
    const primero = messages.find(m => !m.temporal)
    if (!primero) return
    cargandoAnterioresRef.current = true
    setLoadingOlder(true)
    try {
      const r = await api.get(`/conversations/${convId}/messages`, { params: { before: primero.id, limit: 50 } })
      if (selectedIdRef.current !== convId) return   // cambió de chat mientras tanto
      const el = messagesBoxRef.current
      // Recordar la altura antes de anteponer: así la vista no salta.
      if (el) restoreScrollRef.current = { height: el.scrollHeight, top: el.scrollTop }
      const anteriores = (r.data.messages ?? []).map(conEstadoConocido)
      setMessages(prev => {
        const ids = new Set(prev.map(m => m.id))
        return [...anteriores.filter(m => !ids.has(m.id)), ...prev]
      })
      setHasMore(!!r.data.has_more)
    } catch {
      /* error de red: se reintenta al volver a subir */
    } finally {
      cargandoAnterioresRef.current = false
      setLoadingOlder(false)
    }
  }

  function onMessagesScroll(e) {
    // Cerca del tope → traer los anteriores.
    if (e.currentTarget.scrollTop < 150) loadOlder()
  }

  // Tras anteponer mensajes, mantener a la vista el mismo mensaje que se veía.
  useLayoutEffect(() => {
    const el = messagesBoxRef.current
    const r = restoreScrollRef.current
    if (!el || !r) return
    el.scrollTop = el.scrollHeight - r.height + r.top
    restoreScrollRef.current = null
  }, [messages])

  // Si la primera página no llena la pantalla (no hay scroll posible), seguir
  // cargando anteriores hasta llenarla o hasta el inicio de la conversación.
  useEffect(() => {
    const el = messagesBoxRef.current
    if (el && hasMore && !loadingOlder && el.scrollHeight <= el.clientHeight + 10) loadOlder()
  }, [messages, hasMore, loadingOlder]) // eslint-disable-line react-hooks/exhaustive-deps

  async function handleFileSelect(e) {
    const file = e.target.files?.[0]
    if (!file) return
    const preview = URL.createObjectURL(file)
    const type = file.type.startsWith('image/') ? 'image' : file.type.startsWith('audio/') ? 'audio' : file.type.startsWith('video/') ? 'video' : 'document'
    setAttachPreview({ localUrl: preview, type, file, filename: file.name })
  }
  function clearAttach() { setAttachPreview(null); if (fileInputRef.current) fileInputRef.current.value = '' }

  async function sendReply(e) {
    e.preventDefault()
    if (!replyText.trim() && !attachPreview) return
    if (!selected) return
    if (senderStatus?.online === false) return // número desconectado: no se envía
    setSendError(null)
    setSending(true)
    try {
      let mediaUrl = null, mediaType = null, mediaCaption = null
      if (attachPreview) {
        setUploading(true)
        const fd = new FormData()
        fd.append('file', attachPreview.file, attachPreview.filename)
        const r = await api.post('/media/upload', fd, { headers: { 'Content-Type': 'multipart/form-data' } })
        mediaUrl = r.data.url; mediaType = r.data.type; mediaCaption = replyText.trim() || attachPreview.filename
        setUploading(false)
      }
      const r = await api.post(`/conversations/${selected.id}/reply`, {
        body: attachPreview ? undefined : replyText.trim(),
        media_url: mediaUrl ?? undefined, media_type: mediaType ?? undefined, media_caption: mediaCaption ?? undefined,
      })
      setReplyText(''); clearAttach()
      // Agrega el msg al stream sin esperar el SSE (que igual llegará y se dedupa por id).
      if (r?.data?.id) {
        const nuevo = conEstadoConocido(r.data)
        setMessages(prev => prev.some(m => m.id === nuevo.id)
          ? prev.map(m => m.id === nuevo.id ? { ...m, status: mejorEstado(m.status, nuevo.status) } : m)
          : [...prev, nuevo])
      }
      setTimeout(() => messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 100)
    } catch (err) {
      const d = err.response?.data
      const msg = d?.error ?? err.message
      // El intento fallido NO se guarda en la BD: se muestra solo ahora, como
      // burbuja temporal con "!" (al refrescar desaparece, como en WhatsApp).
      const texto = replyText.trim()
      setMessages(prev => [...prev, {
        id: `tmp-${Date.now()}`, temporal: true,
        direction: 'outbound', channel: selected.channel,
        body: attachPreview ? (texto || attachPreview.filename) : texto,
        status: 'failed', error_message: msg,
        created_at: new Date().toISOString(),
      }])
      setReplyText(''); clearAttach()
      setTimeout(() => messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 50)
      // Teléfono desconectado → la línea "Desde" pasa a rojo de inmediato.
      if (/no est[aá] conectado/i.test(msg)) setSenderStatus({ online: false, reason: 'disconnected', message: msg })
      setSendError(msg)
    } finally { setSending(false); setUploading(false) }
  }

  async function generateAiSummary() {
    if (!selected) return
    setAiSummaryLoading(true); setAiSummaryError(null)
    try {
      const r = await api.post(`/conversations/${selected.id}/summary`)
      setAiSummaryText(r.data.summary)
    } catch (err) {
      setAiSummaryError(err.response?.data?.error ?? err.message)
    } finally {
      setAiSummaryLoading(false)
    }
  }
  function openAiSummary() {
    setShowAiSummary(true)
    generateAiSummary()
  }

  async function setConvStatus(status) {
    setStatusActionError(null)
    try {
      await api.patch(`/conversations/${selected.id}/status`, { status })
      if (status === 'closed' && statusFilter === 'open') { setSelected(null); setMessages([]) }
      else setSelected(s => ({ ...s, status }))
      loadConversations()
    } catch (err) {
      setStatusActionError(err.response?.data?.error ?? err.message)
    }
  }

  const filtered = conversations.filter(c => {
    if (unreadOnly && !(c.unread_count > 0)) return false
    if (!search) return true
    const q = search.toLowerCase()
    return (c.contact_name ?? '').toLowerCase().includes(q) || (c.contact_phone ?? '').includes(q)
  })
  const totalUnread = conversations.reduce((a, c) => a + (c.unread_count > 0 ? 1 : 0), 0)

  // Número activo: filtra la lista Y es el emisor de los mensajes nuevos. La lista
  // `accounts` ya viene filtrada por rol desde la API (un asesor solo ve los suyos,
  // el administrador los ve todos).
  const activeAccount = accounts.find(a => a.id === accountFilter) ?? null

  // Tabs de canal y selector de número se sincronizan para no dejar combinaciones
  // imposibles (p.ej. gateway SMS + tab WhatsApp = 0 chats siempre).
  // También se filtran por rol (Individual/Campaña); los SMS no tienen rol.
  const accountOptions = accounts.filter(a =>
    (!channelFilter || a.channel === channelFilter) &&
    (!roleFilter || a.role === roleFilter)
  )

  function pickAccount(id) {
    setAccountFilter(id)
    const acc = accounts.find(a => a.id === id)
    if (acc) setChannelFilter(acc.channel) // el número define el canal
  }

  // Cambiar el rol (Individual/Campaña/Todas): si el número activo ya no encaja
  // con el rol elegido, se limpia para no quedar con una vía inconsistente.
  function pickRole(key) {
    setRoleFilter(key)
    if (key && activeAccount && activeAccount.role !== key) setAccountFilter('')
  }

  function pickChannel(key) {
    setChannelFilter(key)
    // Si el número activo no es de ese canal, se vuelve a "Todas las vías".
    if (key && activeAccount && activeAccount.channel !== key) setAccountFilter('')
  }

  return (
    <div className="-m-4 flex gap-3 overflow-hidden p-3 sm:-m-6" style={{ height: 'calc(100vh - 64px)' }}>
      {/* Columnas como tarjetas flotantes sobre el fondo gris del layout. */}

      {/* ── Panel izquierdo: lista ── */}
      <div className="flex w-[340px] shrink-0 flex-col overflow-hidden rounded-2xl bg-card shadow-sm ring-1 ring-slate-200/60">
        {/* Título */}
        <div className="flex items-center justify-between px-4 pb-2 pt-4">
          <div className="flex items-center gap-2">
            <h2 className="text-[15px] font-semibold tracking-tight text-foreground">Bandeja de entrada</h2>
            {totalUnread > 0 && <span className="rounded-full bg-navy-100 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-navy-700">{totalUnread}</span>}
          </div>
          <Button size="sm" className="h-8 gap-1.5 bg-navy-600 px-3 hover:bg-navy-700" onClick={() => { setNewMsgOpts(null); setShowNew(true) }}>
            <Plus size={14} strokeWidth={2} /> Nuevo
          </Button>
        </div>

        {/* Rol del número: Individual (chat 1-a-1) vs Campaña. Por defecto Individual. */}
        <div className="px-4 pb-2.5">
          <div className="flex rounded-lg bg-muted p-0.5">
            {ROLE_FILTERS.map(({ key, label }) => (
              <button key={key || 'all'} onClick={() => pickRole(key)}
                className={cn('flex-1 rounded-md px-2 py-1 text-[12px] font-medium transition-colors',
                  roleFilter === key ? 'bg-navy-600 text-white shadow-sm' : 'text-muted-foreground hover:text-foreground')}>
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* Número activo: filtra los chats Y es el emisor de los mensajes nuevos */}
        <div className="px-4 pb-3">
          <SelectMenu
            value={accountFilter}
            onChange={pickAccount}
            className="h-10"
            leadingIcon={<PhoneCall size={15} className="shrink-0 text-muted-foreground" />}
            placeholder="Todas las vías"
            options={[
              { value: '', label: channelFilter ? `Todas las vías de ${CHANNEL_LABEL[channelFilter]}` : 'Todas las vías', icon: <PhoneCall size={14} className="shrink-0 text-muted-foreground" /> },
              ...accountOptions.map(a => ({
                value: a.id,
                // Canal por logo (círculo WhatsApp / cuadrado SMS) Y por nombre escrito.
                label: `${a.name} (${CHANNEL_LABEL[a.channel] ?? a.channel}) · ${a.phone_number ?? a.instance_name ?? '—'}`,
                icon: <ChannelLogo channel={a.channel} size={16} decorative />,
              })),
            ]}
          />
          <p className="mt-1.5 text-[11px] leading-snug text-muted-foreground">
            {activeAccount ? (
              <>Ves solo los chats de este número y escribes desde{' '}
                <span className="font-mono font-medium text-foreground">{activeAccount.phone_number ?? activeAccount.instance_name ?? '—'}</span>.</>
            ) : channelFilter ? (
              <>Ves todos tus chats de {CHANNEL_LABEL[channelFilter]}. Cada uno responde desde su propio número.</>
            ) : (
              <>Ves todos los chats. Cada uno responde desde su propio número.</>
            )}
          </p>
        </div>

        {/* Pestañas de estado */}
        <div className="flex gap-4 border-b px-4">
          {STATUS_FILTERS.map(({ key, label }) => (
            <button key={key} onClick={() => setStatusFilter(key)}
              className={cn('relative -mb-px border-b-2 pb-2.5 pt-0.5 text-[13px] font-medium transition-colors',
                statusFilter === key ? 'border-navy-600 text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground')}>
              {label}
            </button>
          ))}
        </div>

        {/* Filtros */}
        <div className="space-y-2.5 border-b p-3">
          <div className="relative">
            <Search size={16} strokeWidth={1.75} className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input value={search} onChange={e => setSearch(e.target.value)} placeholder="Buscar conversación..."
              className="h-10 rounded-xl border-transparent bg-muted/60 pl-9 text-sm shadow-none transition-colors focus-visible:border-ring focus-visible:bg-background focus-visible:ring-0" />
          </div>

          {/* Canal + no leídos */}
          <div className="flex items-center gap-2">
            <div className="flex flex-1 gap-0.5 rounded-lg bg-muted p-0.5">
              {CHANNEL_FILTERS.map(({ key, label, Icon }) => (
                <button key={key} onClick={() => pickChannel(key)}
                  className={cn('flex flex-1 items-center justify-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium transition-colors',
                    channelFilter === key ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}>
                  {Icon && <Icon size={14} decorative />}{label}
                </button>
              ))}
            </div>
            <button onClick={() => setUnreadOnly(u => !u)}
              className={cn('flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors',
                unreadOnly ? 'border-navy-500 bg-navy-50 text-navy-700' : 'border-border text-muted-foreground hover:bg-muted')}>
              <span className={cn('h-1.5 w-1.5 rounded-full', unreadOnly ? 'bg-navy-500' : 'bg-muted-foreground/50')} /> No leídos
            </button>
          </div>
        </div>

        {/* Lista */}
        <div className="flex-1 space-y-0.5 overflow-y-auto p-2">
          {filtered.length === 0 && (
            <div className="px-6 py-16 text-center text-muted-foreground">
              <span className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-muted"><Inbox size={22} strokeWidth={1.75} /></span>
              <p className="text-sm font-medium text-foreground">{search || unreadOnly || accountFilter ? 'Sin resultados' : 'Sin conversaciones'}</p>
              {!search && !unreadOnly && !accountFilter && <p className="mt-2 text-xs">Usa <strong>Nuevo</strong> para enviar el primer mensaje</p>}
            </div>
          )}
          {filtered.map(conv => {
            const active = selected?.id === conv.id
            const unread = conv.unread_count > 0
            return (
              <button key={conv.id} onClick={() => openConversation(conv)}
                className={cn('flex w-full items-start gap-3 rounded-xl px-2.5 py-2.5 text-left transition-colors',
                  active ? 'bg-navy-50 ring-1 ring-navy-200' : 'hover:bg-muted/60')}>
                <div className="relative shrink-0">
                  <Avatar name={conv.contact_name} phone={conv.contact_phone} channel={conv.channel} />
                  {/* Logo del canal: círculo = WhatsApp, cuadrado = SMS */}
                  <ChannelAvatarBadge channel={conv.channel} size={16}
                    className={active ? 'bg-navy-50' : undefined} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5">
                      {unread && <span className="h-2 w-2 shrink-0 rounded-full bg-navy-500" />}
                      <span className={cn('truncate text-sm text-foreground', unread ? 'font-semibold' : 'font-medium')}>{conv.contact_name ?? formatPhone(conv.contact_phone)}</span>
                    </span>
                    <span className={cn('shrink-0 text-[11px] tabular-nums', unread ? 'font-medium text-navy-700' : 'text-muted-foreground')}>{timeLabel(conv.last_message_at)}</span>
                  </div>
                  <div className="mt-0.5 flex items-center justify-between gap-2">
                    <p className={cn('flex min-w-0 items-center gap-1 truncate text-xs', unread ? 'text-foreground' : 'text-muted-foreground')}>
                      {conv.last_direction === 'outbound' && (
                        <span className={conv.last_status === 'read' ? 'text-sky-500' : 'text-muted-foreground'}>
                          <MessageStatus status={conv.last_status ?? 'sent'} />
                        </span>
                      )}
                      <LastMessagePreview body={conv.last_body} mediaType={conv.last_media_type} caption={conv.last_media_caption} />
                    </p>
                    {unread && <span className="flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-navy-600 px-1 text-[11px] font-semibold text-white">{conv.unread_count}</span>}
                  </div>
                  <div className="mt-1.5 flex items-center gap-1.5">
                    {/* El canal va ESCRITO (no solo por color) + el número que atiende */}
                    <span className="truncate text-[11px] text-muted-foreground">
                      {CHANNEL_LABEL[conv.channel] ?? conv.channel}{conv.account_name ? ` · ${conv.account_name}` : ''}
                    </span>
                    {!conv.is_group && (conv.assigned_member_id
                      ? (conv.assigned_member_id !== myMemberId && (
                          <span title={`A cargo de ${conv.assigned_member_name ?? 'un asesor'}`}
                            className="inline-flex max-w-[110px] shrink-0 items-center gap-0.5 truncate rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                            <User size={10} className="shrink-0" />{conv.assigned_member_name ?? 'Asesor'}
                          </span>))
                      : <span className="shrink-0 rounded-full bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 ring-1 ring-amber-200">Sin asignar</span>)}
                    {conv.status === 'closed' && <span className="ml-auto shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">Cerrada</span>}
                  </div>
                </div>
              </button>
            )
          })}
        </div>
      </div>

      {/* ── Panel central: chat ── */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-2xl bg-navy-50 shadow-sm ring-1 ring-slate-200/60"
        style={{ backgroundImage: 'radial-gradient(circle, rgba(27,36,174,.12) 1px, transparent 1px)', backgroundSize: '20px 20px' }}>
        {!selected ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <div className="rounded-2xl border bg-card p-12 text-center shadow-sm">
              <span className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-navy-50 text-navy-700"><MessageCircle size={30} strokeWidth={1.75} /></span>
              {aviso && <p role="status" className="mb-4 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">{aviso}</p>}
              <p className="text-lg font-semibold text-foreground">Selecciona un chat</p>
              <p className="mb-6 mt-2 text-sm text-muted-foreground">o inicia una nueva conversación</p>
              <Button onClick={() => { setNewMsgOpts(null); setShowNew(true) }}><Plus size={14} strokeWidth={1.75} /> Nuevo mensaje</Button>
            </div>
          </div>
        ) : (
          <>
            {/* Header del chat */}
            {/* Cabecera (prototipo 3B): solo el CLIENTE. El número propio desde el
                que respondes se muestra junto a la caja de respuesta ("Desde"). */}
            <div className="flex shrink-0 items-center gap-3 border-b bg-card px-4 py-3">
              <div className="relative shrink-0">
                <Avatar name={selected.contact_name} phone={selected.contact_phone} channel={selected.channel} />
                <ChannelAvatarBadge channel={selected.channel} size={15} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-2">
                  <p className="truncate text-[15px] font-semibold text-foreground" title={selected.contact_name ?? undefined}>
                    {selected.contact_name ?? (selected.is_group ? 'Grupo' : formatPhone(selected.contact_phone))}
                  </p>
                  {selected.status && (() => {
                    const st = selected.status === 'closed'
                      ? { txt: 'Cerrada', dot: 'bg-slate-400', cls: 'text-slate-500', tip: 'Conversación cerrada. Se reabre sola si el cliente vuelve a escribir.' }
                      : selected.status === 'pending'
                      ? { txt: 'En espera', dot: 'bg-amber-500', cls: 'text-amber-700', tip: 'Conversación en espera.' }
                      : { txt: 'Abierta', dot: 'bg-emerald-500', cls: 'text-emerald-700', tip: 'Conversación en curso. Ciérrala cuando termines de atenderla.' }
                    return (
                      <span title={st.tip} className={cn('inline-flex shrink-0 items-center gap-1 text-[11px] font-semibold', st.cls)}>
                        <span className={cn('h-1.5 w-1.5 rounded-full', st.dot)} />{st.txt}
                      </span>
                    )
                  })()}
                  {selected.channel === 'whatsapp' && <span className="hidden shrink-0 text-[11px] text-muted-foreground lg:inline"><PresenceLabel presence={presence} /></span>}
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground">
                  {selected.is_group ? <GrupoLabel /> : <PhoneLabel phone={selected.contact_phone} className="text-foreground/80" />}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {statusActionError && <span className="text-xs text-red-600">{statusActionError}</span>}
                <button type="button" onClick={openAiSummary} title="Resumen IA" aria-label="Resumen IA"
                  className="flex h-9 w-9 items-center justify-center rounded-xl bg-navy-50 text-navy-600 transition-colors hover:bg-navy-100">
                  <Sparkles size={17} strokeWidth={1.75} />
                </button>
                {selected.status === 'closed'
                  ? <button type="button" onClick={() => setConvStatus('open')}
                      className="flex h-9 items-center gap-1.5 rounded-xl border bg-card px-3 text-[13px] font-medium text-slate-700 transition-colors hover:bg-muted">
                      <RotateCcw size={14} strokeWidth={1.75} /> Reabrir
                    </button>
                  : <button type="button" onClick={() => setConvStatus('closed')}
                      className="flex h-9 items-center rounded-xl border bg-card px-3 text-[13px] font-medium text-slate-700 transition-colors hover:border-red-200 hover:bg-red-50 hover:text-red-600">
                      Cerrar chat
                    </button>}
              </div>
            </div>

            {/* Asesor a cargo del chat: franja propia bajo la cabecera (no le quita
                espacio al nombre del cliente). */}
            {!selected.is_group && (() => {
              const libre   = !selected.assigned_member_id
              const esMio   = !!myMemberId && selected.assigned_member_id === myMemberId
              return (
                <div className={cn('flex shrink-0 items-center gap-2 border-b px-4 py-1.5',
                  libre ? 'bg-amber-50/80' : 'bg-card')}>
                  {libre
                    ? <User size={14} className="shrink-0 text-amber-700" />
                    : <AvatarPersona nombre={esMio ? (me?.name ?? selected.assigned_member_name) : selected.assigned_member_name} mio={esMio} size="sm" />}
                  <p className="min-w-0 flex-1 truncate text-[12.5px]">
                    {libre ? (
                      <><span className="font-semibold text-amber-800">Sin asignar</span>
                        <span className="text-amber-800/80">{myMemberId
                          ? ' · Nadie lo atiende todavía. Tómalo, o quedará a tu cargo al responder.'
                          : ' · Ningún asesor lo atiende todavía.'}</span></>
                    ) : esMio ? (
                      <><span className="font-semibold text-foreground">Tú</span>
                        <span className="text-muted-foreground"> atiendes este chat</span></>
                    ) : (
                      <><span className="font-semibold text-foreground">{selected.assigned_member_name ?? 'Un asesor'}</span>
                        <span className="text-muted-foreground"> atiende este chat{myMemberId ? ' · Igual puedes escribir.' : '.'}</span></>
                    )}
                  </p>
                  {myMemberId && !esMio && (
                    <button type="button" onClick={tomarChat} disabled={assignBusy}
                      title={libre ? 'Marcar que tú atiendes este chat' : `Pasará a tu cargo (ahora lo tiene ${selected.assigned_member_name ?? 'otro asesor'})`}
                      className={cn('flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-3 text-[12.5px] font-medium transition-colors disabled:opacity-60',
                        libre ? 'bg-navy-600 text-white hover:bg-navy-700' : 'border bg-card text-slate-700 hover:bg-muted')}>
                      {assignBusy ? <Loader2 size={13} className="animate-spin" /> : <UserCheck size={13} strokeWidth={1.9} />} Tomar
                    </button>
                  )}
                </div>
              )
            })()}

            {/* Mensajes */}
            <div ref={messagesBoxRef} onScroll={onMessagesScroll} className="flex-1 space-y-1 overflow-y-auto px-4 py-4">
              {/* Arriba: cargando anteriores / inicio de la conversación */}
              {loadingOlder && (
                <div className="flex justify-center py-2" role="status" aria-live="polite">
                  <span className="inline-flex items-center gap-2 rounded-full bg-card px-3 py-1 text-xs text-muted-foreground shadow-sm">
                    <Loader2 size={13} className="animate-spin" /> Cargando mensajes anteriores…
                  </span>
                </div>
              )}
              {!hasMore && !loadingOlder && messages.length > 0 && (
                <div className="flex justify-center py-2">
                  <span className="rounded-full bg-card/80 px-3 py-1 text-[11px] text-muted-foreground">Inicio de la conversación</span>
                </div>
              )}
              {messages.length === 0 && <div className="py-8 text-center text-sm text-muted-foreground">Aún no hay mensajes, escribe el primero 👇</div>}
              {(() => {
                // Nombres y avatares solo si en el chat escribió alguien más que
                // yo (otro asesor, el administrador, la IA…). Si todo lo enviado es
                // mío, el chat se ve limpio, como WhatsApp.
                const conRemitentes = messages.some(m => remitenteMensaje(m) && !esMensajeMio(m, myMemberId))
                const mismoDia = (a, b) => new Date(a.created_at).toDateString() === new Date(b.created_at).toDateString()
                return messages.map((msg, i) => {
                const isOut    = msg.direction === 'outbound'
                const showDate = i === 0 || !mismoDia(msg, messages[i-1])
                // Bloque = mensajes salientes seguidos del mismo remitente: el nombre
                // va arriba del primero y el avatar al lado del último.
                const remit     = conRemitentes && isOut ? remitenteMensaje(msg) : null
                const prev      = messages[i-1], next = messages[i+1]
                const remitPrev = remit && !showDate && prev ? remitenteMensaje(prev) : null
                const remitNext = remit && next && mismoDia(msg, next) ? remitenteMensaje(next) : null
                const inicioBloque = !!remit && remit.clave !== remitPrev?.clave
                const finBloque    = !!remit && remit.clave !== remitNext?.clave
                const mio          = esMensajeMio(msg, myMemberId)
                const conAvatar    = conRemitentes && isOut
                return (
                  <div key={msg.id}>
                    {showDate && (
                      <div className="my-3 flex justify-center">
                        <span className="rounded-full border bg-card px-3 py-1 text-xs text-muted-foreground shadow-sm">
                          {etiquetaDia(msg.created_at)}
                        </span>
                      </div>
                    )}
                    {inicioBloque && <RemitenteNombre r={remit} mio={mio} />}
                    <div className={cn('mb-0.5 flex', isOut ? 'items-end justify-end gap-2' : 'justify-start',
                      !inicioBloque && isOut && prev && prev.direction !== 'outbound' && 'mt-3')}>
                      {/* Sticker: sin burbuja (como WhatsApp); la hora va en una pastilla pequeña. */}
                      {(() => { const esSticker = msg.media_type === 'sticker' && msg.media_url && !msg.body; return (
                      <div className={esSticker
                        ? 'flex flex-col items-end'
                        : cn('max-w-xs rounded-2xl px-3.5 py-2 lg:max-w-sm xl:max-w-md',
                            isOut
                              ? cn('rounded-br-md text-white shadow-[0_1px_2px_rgba(27,36,174,0.18)]', remit?.tipo === 'assistant' ? 'bg-navy-500' : 'bg-navy-600')
                              : 'rounded-bl-md border bg-card text-foreground shadow-[0_1px_1px_rgba(15,23,42,0.04)]')}>
                        <MediaContent msg={msg} isOut={isOut} />
                        {msg.body && <p className="break-words text-sm leading-relaxed">{msg.body}</p>}
                        <div className={esSticker
                          ? `-mt-1 flex items-center gap-1 rounded-full bg-white/90 px-2 py-0.5 shadow-sm ${isOut ? 'text-navy-600' : 'text-muted-foreground'}`
                          : `mt-0.5 flex items-center justify-end gap-1 ${isOut ? 'text-navy-100' : 'text-muted-foreground'}`}>
                          <span className="text-xs">{new Date(msg.created_at).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })}</span>
                          {isOut && <MessageStatus status={msg.status} error={msg.error_message} readColor="#67e8f9" strokeWidth={1.9} dimUnread />}
                        </div>
                      </div>
                      ) })()}
                      {/* Columna de avatares: el del remitente al final de su bloque. */}
                      {conAvatar && (
                        <div className="w-[30px] shrink-0">
                          {finBloque && <AvatarRemitente r={remit} mio={mio} />}
                        </div>
                      )}
                    </div>
                  </div>
                )
              })
              })()}
              <div ref={messagesEndRef} />
            </div>

            {/* Input: una sola "tarjeta" de redacción (Desde + texto + barra de acciones).
                Al enfocarla se marca todo el bloque (borde + halo navy) para que se
                note dónde se escribe. */}
            <div className="shrink-0 border-t bg-card px-4 pb-4 pt-3">
              <form onSubmit={sendReply}
                className={cn('overflow-hidden rounded-2xl border shadow-sm transition-[border-color,box-shadow]',
                  senderStatus?.online === false
                    ? 'border-slate-200 bg-slate-100'
                    : 'border-slate-200 bg-card focus-within:border-navy-400 focus-within:ring-4 focus-within:ring-navy-100')}>
                {/* Desde: número propio por el que sale la respuesta (como el De: de un correo) */}
                {selected.account_name && (() => {
                  const offline = senderStatus?.online === false
                  return (
                    <div role={offline ? 'alert' : undefined}
                      className={cn('flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 border-b px-3.5 py-2 text-xs',
                        offline ? 'border-red-200 bg-red-50 text-red-700' : 'border-slate-100 bg-slate-50/80 text-muted-foreground')}
                      title={offline ? undefined : 'Tus respuestas en este chat salen desde este número'}>
                      {offline
                        ? <AlertTriangle size={14} strokeWidth={2} className="shrink-0" />
                        : <span className="font-medium">Desde</span>}
                      <span className={cn('inline-flex min-w-0 items-center gap-1.5', offline ? 'text-red-800' : 'text-foreground')}>
                        <ChannelLogo channel={selected.channel} size={14} decorative />
                        <span className="truncate font-semibold">{selected.account_name}</span>
                        {selected.account_phone && <span className={cn('shrink-0 tabular-nums', offline ? 'text-red-700' : 'text-slate-600')}>{formatPhone(selected.account_phone)}</span>}
                      </span>
                      <span className={offline ? 'text-red-300' : 'text-slate-300'}>·</span>
                      {offline ? (
                        <>
                          <span className="font-semibold">{senderStatus?.message ?? 'El teléfono no está conectado'}</span>
                          <a href={selected.channel === 'sms' ? '/dashboard/sms-accounts' : '/dashboard/whatsapp-accounts'}
                            className="ml-auto shrink-0 font-semibold text-red-700 underline underline-offset-2 hover:text-red-800">
                            Reconectar →
                          </a>
                        </>
                      ) : (
                        <span>por {CHANNEL_LABEL[selected.channel] ?? selected.channel}</span>
                      )}
                    </div>
                  )
                })()}

                {attachPreview && (
                  <div className="mx-3 mt-3 flex items-center gap-2 rounded-xl border border-navy-100 bg-navy-50 px-3 py-2">
                    {attachPreview.type === 'image'
                      ? <img src={attachPreview.localUrl} alt="" className="h-10 w-10 rounded-lg object-cover" />
                      : attachPreview.type === 'audio'
                      ? <Mic size={18} strokeWidth={1.75} className="shrink-0 text-navy-600" />
                      : <FileText size={18} strokeWidth={1.75} className="shrink-0 text-navy-600" />}
                    <p className="flex-1 truncate text-xs text-foreground">{attachPreview.filename}</p>
                    <button type="button" onClick={clearAttach} aria-label="Quitar adjunto" className="shrink-0 text-muted-foreground hover:text-red-500"><X size={14} strokeWidth={1.75} /></button>
                  </div>
                )}

                <textarea ref={inputRef} value={replyText} onChange={e => setReplyText(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendReply(e) } }}
                  placeholder={attachPreview ? 'Pie de foto o descripción (opcional)...' : `Escribe tu mensaje por ${CHANNEL_LABEL[selected.channel]}…`}
                  aria-label="Mensaje"
                  rows={2} disabled={sending || uploading || senderStatus?.online === false}
                  className="block w-full resize-none border-0 bg-transparent px-3.5 pb-1 pt-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-0 disabled:cursor-not-allowed disabled:text-slate-400 disabled:placeholder:text-slate-400"
                  style={{ maxHeight: '140px', overflowY: 'auto' }} />

                {/* Error del último envío (en línea, sin ventana emergente). El de
                    "teléfono desconectado" ya se muestra en la línea Desde. */}
                {sendError && senderStatus?.online !== false && (
                  <p role="alert" className="mx-3.5 mb-1 flex items-center gap-1.5 text-xs font-medium text-red-600">
                    <XCircle size={13} className="shrink-0" /> No se pudo enviar: {sendError}
                  </p>
                )}

                {/* Barra de acciones */}
                <div className="flex items-center gap-2 px-2 pb-2">
                  {selected.channel === 'whatsapp' && (
                    <>
                      <input ref={fileInputRef} type="file" accept="image/*,audio/*,video/*,.pdf,.doc,.docx,.txt" className="hidden" onChange={handleFileSelect} />
                      <button type="button" onClick={() => fileInputRef.current?.click()} disabled={sending || uploading || senderStatus?.online === false}
                        title="Adjuntar archivo" aria-label="Adjuntar archivo"
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-navy-50 hover:text-navy-700">
                        <Paperclip size={17} strokeWidth={1.75} />
                      </button>
                    </>
                  )}
                  {senderStatus?.online === false ? (
                    <p className="flex min-w-0 flex-1 items-center gap-1.5 truncate px-1 text-[11px] font-medium text-slate-500">
                      <Lock size={12} strokeWidth={2} className="shrink-0" /> Envío bloqueado
                    </p>
                  ) : (
                  <p className="hidden min-w-0 flex-1 truncate px-1 text-[11px] text-muted-foreground sm:block">
                    <kbd className="rounded border bg-muted/60 px-1 font-sans text-[10px]">Enter</kbd> enviar ·{' '}
                    <kbd className="rounded border bg-muted/60 px-1 font-sans text-[10px]">Shift</kbd>+<kbd className="rounded border bg-muted/60 px-1 font-sans text-[10px]">Enter</kbd> nueva línea
                  </p>
                  )}
                  <button type="submit" disabled={sending || uploading || senderStatus?.online === false || (!replyText.trim() && !attachPreview)}
                    className={cn('ml-auto flex h-9 shrink-0 items-center gap-1.5 rounded-xl px-3.5 text-[13px] font-semibold transition-colors',
                      (replyText.trim() || attachPreview) && !sending && !uploading && senderStatus?.online !== false
                        ? 'bg-navy-600 text-white shadow-sm hover:bg-navy-700'
                        : 'bg-slate-100 text-slate-400')}>
                    {(sending || uploading) ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} strokeWidth={1.75} />}
                    Enviar
                  </button>
                </div>
              </form>
            </div>
          </>
        )}
      </div>

      {/* ── Panel derecho ── */}
      {selected && (
        <div className="hidden lg:flex">
          <ContactPanel
            conversation={selected}
            messages={messages}
          />
        </div>
      )}

      {showAiSummary && selected && (
        <AiSummaryModal
          loading={aiSummaryLoading}
          error={aiSummaryError}
          summary={aiSummaryText}
          onClose={() => setShowAiSummary(false)}
          onRegenerate={generateAiSummary}
        />
      )}

      {showNew && (
        <NewMessageModal
          // Hereda la vía filtrada (y su canal) para que el mensaje salga del
          // mismo número que estás viendo. En "Todas las vías" no fuerza nada.
          initialAccountId={accountFilter || undefined}
          initialChannel={newMsgOpts?.channel ?? accounts.find(a => a.id === accountFilter)?.channel}
          initialPhone={newMsgOpts?.phone}
          onClose={() => { setShowNew(false); setNewMsgOpts(null) }}
          onSent={async (conv) => { setShowNew(false); setNewMsgOpts(null); await loadConversations(); if (conv) openConversation(conv) }}
        />
      )}
    </div>
  )
}

// Etiqueta "Grupo" con ícono (en vez del emoji).
function GrupoLabel() {
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600 ring-1 ring-inset ring-slate-200">
      <Users size={11} strokeWidth={2} /> Grupo
    </span>
  )
}

// ── Quién envió cada mensaje ───────────────────────────────────────────────
// Nombre arriba del bloque (nombre + rol en gris) y avatar al lado del último
// mensaje del bloque. Solo se muestra si en el chat escribió alguien más que yo.
const REMITENTE_AVATAR = {
  admin:     { icono: null,       cls: 'bg-violet-100 text-violet-700' },
  api:       { icono: Plug,       cls: 'bg-teal-100 text-teal-700' },
  device:    { icono: Smartphone, cls: 'bg-slate-200 text-slate-600' },
  assistant: { icono: Sparkles,   cls: 'bg-indigo-100 text-indigo-600' },
  campaign:  { icono: Megaphone,  cls: 'bg-amber-100 text-amber-700' },
}
// Colores para los asesores: cada nombre tiene siempre el mismo.
const ASESOR_COLORES = [
  'bg-emerald-100 text-emerald-700', 'bg-sky-100 text-sky-700', 'bg-rose-100 text-rose-700',
  'bg-orange-100 text-orange-700', 'bg-cyan-100 text-cyan-700', 'bg-fuchsia-100 text-fuchsia-700',
]
function colorAsesor(nombre) {
  let h = 0
  for (const ch of String(nombre)) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return ASESOR_COLORES[h % ASESOR_COLORES.length]
}
function inicialesDe(nombre) {
  const p = String(nombre ?? '').trim().split(/\s+/).filter(Boolean)
  return ((p[0]?.[0] ?? '?') + (p.length > 1 ? p[p.length - 1][0] : '')).toUpperCase()
}

// "Hoy", "Ayer" o "lunes, 1 de diciembre".
function etiquetaDia(fecha) {
  const d = new Date(fecha), hoy = new Date()
  const ayer = new Date(hoy); ayer.setDate(hoy.getDate() - 1)
  if (d.toDateString() === hoy.toDateString())  return 'Hoy'
  if (d.toDateString() === ayer.toDateString()) return 'Ayer'
  return d.toLocaleDateString('es', { weekday: 'long', day: 'numeric', month: 'long' })
}

// Avatar redondo de una persona (iniciales). El mío, en azul sólido.
function AvatarPersona({ nombre, mio, cls, size = 'md' }) {
  return (
    <span title={nombre ?? undefined}
      className={cn('flex shrink-0 items-center justify-center rounded-full font-bold ring-2 ring-white',
        size === 'sm' ? 'h-5 w-5 text-[8.5px]' : 'h-[30px] w-[30px] text-[11px]',
        mio ? 'bg-navy-600 text-white' : (cls ?? colorAsesor(nombre)))}>
      {inicialesDe(nombre)}
    </span>
  )
}

function AvatarRemitente({ r, mio }) {
  if (!r) return null
  if (r.tipo === 'member' || r.tipo === 'admin') {
    return <AvatarPersona nombre={r.nombre} mio={mio} cls={r.tipo === 'admin' ? REMITENTE_AVATAR.admin.cls : undefined} />
  }
  const est = REMITENTE_AVATAR[r.tipo]
  const Icono = est?.icono
  return (
    <span title={r.nombre} className={cn('flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full ring-2 ring-white', est?.cls)}>
      {Icono ? <Icono size={14} strokeWidth={2} /> : inicialesDe(r.nombre)}
    </span>
  )
}

function RemitenteNombre({ r, mio }) {
  if (!r) return null
  return (
    <div className="mb-1 mt-4 flex items-baseline justify-end gap-1.5 pr-[38px] text-[11.5px]">
      {mio ? (
        <span className="font-semibold text-navy-600">Tú</span>
      ) : (
        <>
          <span className="truncate font-semibold text-slate-700">{r.nombre}</span>
          {r.rol && <span className="shrink-0 text-slate-500">{r.rol}</span>}
        </>
      )}
    </div>
  )
}
