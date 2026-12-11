import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  isJidBroadcast,
  makeCacheableSignalKeyStore,
  downloadMediaMessage,
} from '@whiskeysockets/baileys'
import QRCode from 'qrcode'
import { SocksProxyAgent } from 'socks-proxy-agent'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { mkdirSync, existsSync, rmSync, readFileSync, writeFileSync } from 'fs'
import crypto from 'crypto'
import pino from 'pino'
import { sql } from '../../lib/db.js'
import { env } from '../../config/env.js'
import { processIncoming, processOutgoingFromDevice, updateMessageStatus } from '../channels/message.service.js'
import { bus } from '../../lib/eventBus.js'
import { internalAccountsByPhone, recordWarmupReceived } from './warmup/warmup.service.js'
import { createAlert } from './warmup/alerts.service.js'
import { handleAssistantInbound } from '../assistants/assistant.responder.js'

const __dirname  = dirname(fileURLToPath(import.meta.url))
const SESSIONS_DIR = join(__dirname, '..', '..', '..', 'sessions')
if (!existsSync(SESSIONS_DIR)) mkdirSync(SESSIONS_DIR, { recursive: true })

const UPLOADS_DIR = join(__dirname, '..', '..', '..', 'uploads')
if (!existsSync(UPLOADS_DIR)) mkdirSync(UPLOADS_DIR, { recursive: true })

// Construye el agente de proxy para una sesión a partir de la proxy_url de la
// cuenta (socks5://user:pass@host:port o http(s)://...). Sin proxy → null
// (conexión directa por la IP del servidor, comportamiento anterior).
function proxyAgentFor(proxyUrl) {
  if (!proxyUrl) return null
  try {
    return proxyUrl.startsWith('socks')
      ? new SocksProxyAgent(proxyUrl)
      : new HttpsProxyAgent(proxyUrl)
  } catch (e) {
    console.error('[Baileys] proxy_url inválida, se ignora:', e.message)
    return null
  }
}

const MIME_TO_EXT = {
  'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png',
  'image/gif': '.gif',  'image/webp': '.webp',
  'video/mp4': '.mp4',  'video/quicktime': '.mov',
  'audio/ogg': '.ogg',  'audio/mp4': '.m4a', 'audio/mpeg': '.mp3',
  'application/pdf': '.pdf',
}

async function saveIncomingMedia(m, sock, silentLog) {
  let mediaType = null
  let mimetype  = null

  if      (m.message?.imageMessage)    { mediaType = 'image';    mimetype = m.message.imageMessage.mimetype }
  else if (m.message?.stickerMessage)  { mediaType = 'sticker';  mimetype = m.message.stickerMessage.mimetype ?? 'image/webp' }
  else if (m.message?.videoMessage)    { mediaType = 'video';    mimetype = m.message.videoMessage.mimetype }
  else if (m.message?.audioMessage)    { mediaType = 'audio';    mimetype = m.message.audioMessage.mimetype }
  else if (m.message?.documentMessage) { mediaType = 'document'; mimetype = m.message.documentMessage.mimetype }

  if (!mediaType) return { mediaUrl: null, mediaType: null }

  // La descarga desde el CDN de WhatsApp a veces falla de forma puntual
  // ("fetch failed"): se reintenta antes de rendirse (1 s, 3 s).
  // Además, Baileys arma la URL con el host que trae el propio mensaje; en algunos
  // adjuntos (p. ej. stickers) ese host no sirve el archivo y la descarga falla
  // siempre. Desde el 2.º intento se fuerza el CDN oficial de media de WhatsApp.
  const INTENTOS = [
    { espera: 0,    opts: {} },
    { espera: 1000, opts: { host: 'mmg.whatsapp.net' } },
    { espera: 3000, opts: { host: 'mmg.whatsapp.net' } },
  ]
  let ultimoError = null
  for (const { espera, opts } of INTENTOS) {
    if (espera) await new Promise(r => setTimeout(r, espera))
    try {
      const buffer   = await downloadMediaMessage(m, 'buffer', opts, { logger: silentLog, reuploadRequest: sock.updateMediaMessage })
      const ext      = MIME_TO_EXT[mimetype?.split(';')[0]?.trim()] ?? '.bin'
      const fileName = `${crypto.randomUUID()}${ext}`
      writeFileSync(join(UPLOADS_DIR, fileName), buffer)
      // URL pública desde la configuración central (TRACKING_BASE_URL del .env del
      // servidor); nada fijo en el código. Sin barra final para no duplicar '/'.
      const baseUrl  = env.TRACKING_BASE_URL.replace(/\/+$/, '')
      return { mediaUrl: `${baseUrl}/uploads/${fileName}`, mediaType }
    } catch (err) {
      ultimoError = err
    }
  }
  // "fetch failed" no dice nada por sí solo: se registra la causa real (código de
  // red, host) para poder diagnosticar.
  const causa = ultimoError?.cause
  const contenido = m.message?.[`${mediaType === 'document' ? 'document' : mediaType}Message`]
  let hostMsg = ''
  try { hostMsg = contenido?.url ? new URL(contenido.url).host : '' } catch {}
  console.error('[Baileys] Error descargando media (tras reintentos):', ultimoError?.message,
    causa ? `| causa: ${causa.code ?? ''} ${causa.message ?? ''}`.trim() : '',
    `| tipo: ${mediaType}`, hostMsg ? `| host del mensaje: ${hostMsg}` : '')
  return { mediaUrl: null, mediaType }
}

const silentLogger = pino({ level: 'silent' })

// Navegadores conocidos que WhatsApp acepta bien
const WA_BROWSER = ['Ubuntu', 'Chrome', '22.0.0.75']


// Documentos salientes: tipo MIME por extensión (con application/octet-stream el
// celular del cliente no sabe con qué abrir el PDF) y nombre con su extensión.
const MIME_POR_EXT = {
  pdf: 'application/pdf', doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain', xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}
function extDe(url) {
  const m = String(url ?? '').split('?')[0].match(/\.([a-z0-9]{1,5})$/i)
  return m ? m[1].toLowerCase() : ''
}
function mimeDe(url) { return MIME_POR_EXT[extDe(url)] ?? 'application/octet-stream' }
function nombreArchivo(caption, url) {
  const ext  = extDe(url)
  const base = String(caption ?? '').trim() || 'archivo'
  return ext && !base.toLowerCase().endsWith(`.${ext}`) ? `${base}.${ext}` : base
}

class BaileysManager {
  constructor() {
    this.sessions = new Map()
    // instanceName → pairingCode string temporal
    this.pairingCodes = new Map()
    // IDs de mensajes enviados por el warmup, para NO guardarlos como mensajes
    // del celular en el inbox (el eco fromMe llega por messages.upsert).
    this.warmupSentIds = new Set()
    // Caché de nombres de grupos (jid → asunto) para no pedir metadata cada vez.
    this.groupNames = new Map()
    // Clave de WhatsApp de los mensajes recibidos ("instancia|id" → { remoteJid, participant })
    // para enviar el acuse de LEÍDO (checks azules) cuando el asesor abre el chat.
    this.inboundKeys = new Map()
  }

  _noteInboundKey(name, key) {
    if (!key?.id || !key.remoteJid) return
    this.inboundKeys.set(`${name}|${key.id}`, { remoteJid: key.remoteJid, participant: key.participant })
    if (this.inboundKeys.size > 20000) {
      const it = this.inboundKeys.keys()
      for (let i = 0; i < 4000; i++) this.inboundKeys.delete(it.next().value)
    }
  }

  // Acuse de LEÍDO (checks azules) de mensajes recibidos: items = [{ id, phone }].
  // Si el mensaje llegó antes de reiniciar el servidor (sin clave en memoria) se usa el
  // teléfono del contacto. Respeta la privacidad del número: si tiene desactivadas las
  // confirmaciones de lectura, Baileys solo lo marca leído en los otros dispositivos.
  async markRead(name, items) {
    const s = this.sessions.get(name)
    if (!s?.socket || s.status !== 'connected') return
    const keys = []
    for (const it of items) {
      if (!it?.id) continue
      const k = this.inboundKeys.get(`${name}|${it.id}`)
      if (k) keys.push({ remoteJid: k.remoteJid, id: it.id, participant: k.participant, fromMe: false })
      else if (it.phone) keys.push({ remoteJid: this.toJid(it.phone), id: it.id, fromMe: false })
    }
    if (keys.length) await s.socket.readMessages(keys)
  }

  // Nombre (asunto) de un grupo, cacheado. Fallback si WhatsApp no lo da.
  async groupName(sock, jid) {
    if (this.groupNames.has(jid)) return this.groupNames.get(jid)
    let subject = 'Grupo'
    try {
      const meta = await sock.groupMetadata(jid)
      if (meta?.subject) subject = meta.subject
    } catch {}
    this.groupNames.set(jid, subject)
    return subject
  }

  _noteWarmupId(id) {
    if (!id) return
    this.warmupSentIds.add(id)
    if (this.warmupSentIds.size > 5000) {
      const it = this.warmupSentIds.values()
      for (let i = 0; i < 1000; i++) this.warmupSentIds.delete(it.next().value)
    }
  }

  sessionDir(name) {
    const dir = join(SESSIONS_DIR, name)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    return dir
  }

  toJid(phone) {
    return phone.replace(/\D/g, '') + '@s.whatsapp.net'
  }

  // Resuelve un JID a número de teléfono normalizado (+código)
  // Maneja: 51986095857@s.whatsapp.net, 67993744715995@lid
  resolvePhone(jid, instanceName) {
    if (!jid) return null

    // JID normal: número@s.whatsapp.net
    if (jid.includes('@s.whatsapp.net')) {
      const num = jid.replace('@s.whatsapp.net', '')
      return '+' + num
    }

    // LID: número@lid — buscar en archivo reverse mapping
    if (jid.includes('@lid')) {
      const lid = jid.replace('@lid', '')
      try {
        const file = join(this.sessionDir(instanceName), `lid-mapping-${lid}_reverse.json`)
        if (existsSync(file)) {
          const phone = JSON.parse(readFileSync(file, 'utf8'))
          return '+' + phone
        }
      } catch {}
      // Si no hay mapping, usar el LID como fallback
      return '+' + jid.replace('@lid', '')
    }

    return '+' + jid.replace(/[^0-9]/g, '')
  }

  async startSession(account, { usePairingCode = false } = {}) {
    const name = account.instance_name

    // Si ya hay sesión activa, no duplicar
    if (this.sessions.has(name)) {
      const s = this.sessions.get(name)
      if (s.status === 'connected') return
      // Si estaba en otro estado, reiniciar
      try { s.socket?.end() } catch {}
      this.sessions.delete(name)
    }

    this.sessions.set(name, { status: 'connecting', qrBase64: null, pairingCode: null, account })

    const dir = this.sessionDir(name)
    const { state, saveCreds } = await useMultiFileAuthState(dir)
    const { version } = await fetchLatestBaileysVersion()

    // Proxy por celular: si la cuenta tiene proxy_url, todo el tráfico de esta
    // sesión (socket + descarga/subida de media) sale por ese proxy.
    const proxyAgent = proxyAgentFor(account.proxy_url)
    if (proxyAgent) console.log(`[Baileys][${name}] conectando a través de proxy (${account.proxy_provider ?? 'proxy'})`)

    const sock = makeWASocket({
      version,
      auth: {
        creds: state.creds,
        keys:  makeCacheableSignalKeyStore(state.keys, silentLogger),
      },
      logger:                       silentLogger,
      printQRInTerminal:            false,
      browser:                      WA_BROWSER,
      generateHighQualityLinkPreview: false,
      syncFullHistory:              false,
      markOnlineOnConnect:          false,
      ...(proxyAgent ? { agent: proxyAgent, fetchAgent: proxyAgent } : {}),
      // Usar código de emparejamiento si se solicita
      ...(usePairingCode ? { mobile: false } : {}),
    })

    const session = this.sessions.get(name)
    session.socket = sock

    sock.ev.on('creds.update', saveCreds)

    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      const s = this.sessions.get(name)
      if (!s) return

      // Momento clave: WhatsApp pide autenticación (envía QR)
      // Es aquí donde podemos elegir entre QR o código de emparejamiento
      if (qr) {
        console.log(`[Baileys][${name}] QR recibido, usePairingCode=${usePairingCode}, phone=${account.phone_number}`)

        if (usePairingCode && account.phone_number) {
          s.qrBase64 = await QRCode.toDataURL(qr) // guardar QR como fallback
          try {
            const phone = account.phone_number.replace(/\D/g, '')
            console.log(`[Baileys][${name}] Llamando requestPairingCode(${phone})`)
            const code = await sock.requestPairingCode(phone)
            console.log(`[Baileys][${name}] Resultado requestPairingCode:`, typeof code, JSON.stringify(code))
            if (code) {
              s.pairingCode = code.match(/.{1,4}/g)?.join('-') ?? code
              s.status      = 'awaiting_code'
              console.log(`[Baileys][${name}] Código formateado:`, s.pairingCode)
            } else {
              console.warn(`[Baileys][${name}] requestPairingCode retornó vacío`)
              s.status = 'qr' // mostrar QR si no hay código
            }
          } catch (err) {
            console.error(`[Baileys][${name}] Error requestPairingCode:`, err.message)
            s.error  = err.message
            s.status = 'qr' // fallback a QR
          }
        } else {
          s.qrBase64 = await QRCode.toDataURL(qr)
          s.status   = 'qr'
          await sql`UPDATE whatsapp_accounts SET is_connected = false WHERE instance_name = ${name}`
        }
      }

      if (connection === 'open') {
        s.status      = 'connected'
        s.qrBase64    = null
        s.pairingCode = null
        const phone = sock.user?.id?.split(':')[0] ?? null
        // Al conectar con éxito, limpiar cualquier marca previa de baneo/riesgo:
        // si el chip volvió a vincularse es que NO estaba realmente baneado.
        await sql`
          UPDATE whatsapp_accounts
          SET is_connected = true,
              phone_number = COALESCE(phone_number, ${phone ? '+' + phone : null}),
              banned_at = null, ban_reason = null,
              risk_level = 'green', risk_score = 0
          WHERE instance_name = ${name}
        `
      }

      if (connection === 'close') {
        const code      = lastDisconnect?.error?.output?.statusCode
        const loggedOut = code === DisconnectReason.loggedOut

        console.log(`[Baileys][${name}] Conexión cerrada. Código: ${code}, LoggedOut: ${loggedOut}`)
        console.log(`[Baileys][${name}] Error:`, lastDisconnect?.error?.message)

        s.status = 'disconnected'
        await sql`UPDATE whatsapp_accounts SET is_connected = false WHERE instance_name = ${name}`

        // ── Detección reactiva ───────────────────────────────────────────────
        // 403 = número bloqueado por WhatsApp → BANEO real (marca banned_at, rojo).
        // 401/loggedOut = sesión cerrada/desvinculada → NO es baneo necesariamente;
        //   se pausa el warmup y se pide re-vincular, pero sin marcar baneo.
        if (code === 403) {
          const reason = 'WhatsApp devolvió 403 — número bloqueado (baneo)'
          try {
            await sql`
              UPDATE whatsapp_accounts
              SET banned_at = COALESCE(banned_at, now()), ban_reason = ${reason},
                  risk_level = 'red', risk_score = 100, warmup_enabled = false
              WHERE instance_name = ${name}
            `
            console.warn(`[Baileys][${name}] ⚠️ BANEO (403). Warmup pausado.`)
          } catch (e) {
            console.error(`[Baileys][${name}] Error marcando baneo:`, e.message)
          }
          const [acc] = await sql`SELECT id, client_id FROM whatsapp_accounts WHERE instance_name = ${name}`
          if (acc) await createAlert(acc.client_id, acc.id, 'banned', reason).catch(() => {})
        } else if (code === 401 || loggedOut) {
          const reason = 'Sesión cerrada — vuelve a vincular (escanea el QR). Si el número ya no funciona en WhatsApp, podría ser baneo.'
          try {
            await sql`
              UPDATE whatsapp_accounts
              SET risk_level = 'yellow', warmup_enabled = false
              WHERE instance_name = ${name}
            `
            console.warn(`[Baileys][${name}] ℹ️ Sesión cerrada (401/logout). Warmup pausado; re-vincular.`)
          } catch (e) {
            console.error(`[Baileys][${name}] Error marcando sesión cerrada:`, e.message)
          }
          const [acc] = await sql`SELECT id, client_id FROM whatsapp_accounts WHERE instance_name = ${name}`
          if (acc) await createAlert(acc.client_id, acc.id, 'logout', reason).catch(() => {})
        }

        if (loggedOut) {
          this.sessions.delete(name)
          // Borrar credenciales: la sesión fue revocada desde el teléfono
          try { rmSync(this.sessionDir(name), { recursive: true, force: true }) } catch {}
          console.log(`[Baileys][${name}] Sesión revocada — credenciales eliminadas`)
        } else {
          // Reconectar en 5s
          this.sessions.delete(name)
          console.log(`[Baileys][${name}] Reconectando en 5s...`)
          setTimeout(() => this.startSession(account).catch(e => console.error(`[Baileys][${name}] Error reconexión:`, e.message)), 5000)
        }
      }
    })

    // Mensajes entrantes
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return
      const [acc] = await sql`SELECT * FROM whatsapp_accounts WHERE instance_name = ${name}`
      if (!acc) return

      // Mapa de chips internos del cliente: si el mensaje viene de otro chip del
      // sistema es tráfico de warmup → NO va al inbox, solo se cuenta.
      const internal = await internalAccountsByPhone(acc.client_id).catch(() => new Map())
      const onlyDigits = p => (p ?? '').replace(/\D/g, '')

      const getBody = mm => mm.message?.conversation
                ?? mm.message?.extendedTextMessage?.text
                ?? mm.message?.imageMessage?.caption
                ?? mm.message?.videoMessage?.caption
                ?? mm.message?.documentMessage?.caption
                ?? null

      for (const m of messages) {
        const remoteJid = m.key.remoteJid ?? ''
        // Difusiones/estados y newsletters/canales fuera (no son conversaciones).
        if (isJidBroadcast(remoteJid) || remoteJid.endsWith('@newsletter') || remoteJid.endsWith('@broadcast') || remoteJid === 'status@broadcast') continue

        // Acuse de ENTREGADO (doble check gris) para quien escribió. Con markOnlineOnConnect:false
        // Baileys solo manda el acuse "inactive" y, si el celular del número está apagado o sin
        // internet, el cliente ve un solo check. Esto no pone el número "en línea" ni lo marca leído.
        if (!m.key.fromMe && m.key.id && m.message) {
          sock.sendReceipt(remoteJid, m.key.participant, [m.key.id], undefined)
            .catch(err => console.warn(`[Baileys][${name}] no se pudo enviar el acuse de entregado:`, err?.message))
          this._noteInboundKey(name, m.key)
        }

        const isGroup = remoteJid.endsWith('@g.us')
        let contactPhone, contactName
        if (isGroup) {
          // Grupo: guardar con su NOMBRE (asunto) en vez del JID largo.
          contactPhone = '+' + onlyDigits(remoteJid)
          contactName  = await this.groupName(sock, remoteJid)
        } else {
          // Chats direccionados por LID (@lid): Baileys 7 trae el número real en
          // key.remoteJidAlt. Usarlo evita guardar el LID como si fuera teléfono
          // (el chat quedaría con un número falso y no se podría responder).
          const alt = m.key.remoteJidAlt
          contactPhone = this.resolvePhone(remoteJid.endsWith('@lid') && alt?.endsWith('@s.whatsapp.net') ? alt : remoteJid, name)
          contactName  = m.pushName ?? null
        }
        if (!contactPhone) continue
        const peerInternal = isGroup ? null : internal.get(onlyDigits(contactPhone))

        // ── Salientes (escritos desde el CELULAR o la plataforma) ──────────────
        if (m.key.fromMe) {
          if (this.warmupSentIds.has(m.key.id)) continue               // tráfico de warmup
          if (peerInternal && peerInternal.instance_name !== name) continue  // chip-a-chip interno
          const { mediaUrl, mediaType } = await saveIncomingMedia(m, sock, silentLogger)
          await processOutgoingFromDevice({
            clientId: acc.client_id, channel: 'whatsapp',
            accountId: acc.id, accountType: 'whatsapp',
            contactPhone, contactName: isGroup ? contactName : null, isGroup,
            body: getBody(m), mediaUrl, mediaType, externalId: m.key.id,
          }).catch(e => console.error('[Baileys] processOutgoingFromDevice:', e.message))
          continue
        }

        // ── Entrantes ──────────────────────────────────────────────────────────
        // Tráfico de calentamiento entre chips internos: contar y saltar el inbox.
        if (peerInternal && peerInternal.instance_name !== name) {
          await recordWarmupReceived(acc.id).catch(() => {})
          continue
        }

        const { mediaUrl, mediaType } = await saveIncomingMedia(m, sock, silentLogger)
        const inbound = await processIncoming({
          clientId: acc.client_id, channel: 'whatsapp',
          accountId: acc.id, accountType: 'whatsapp',
          contactPhone, contactName, isGroup,
          body: getBody(m), mediaUrl, mediaType, externalId: m.key.id,
        })

        // Asistente IA (fase 1): si el número tiene un asistente activo, responde
        // al entrante. Best-effort, en segundo plano (no bloquea el handler).
        if (inbound?.conv && !isGroup) {
          handleAssistantInbound({
            instanceName: name, accountId: acc.id, clientId: acc.client_id,
            contactPhone, contactName, conversationId: inbound.conv.id,
            text: getBody(m), isGroup,
          }).catch(e => console.error('[Assistant] inbound:', e.message))
        }
      }
    })

    // Estado de mensajes enviados — Baileys lo emite por DOS vías distintas:
    //   1. messages.update     → trae update.status (enum WAProto: 0=ERROR 1=PENDING 2=SERVER_ACK 3=DELIVERY_ACK 4=READ 5=PLAYED)
    //   2. message-receipt.update → trae receipt con receiptTimestamp / readTimestamp
    // Hay que escuchar ambos porque WhatsApp Web vs WhatsApp móvil disparan
    // distintos; depende también de privacidad del contacto.
    sock.ev.on('messages.update', async (updates) => {
      const [acc] = await sql`SELECT id, client_id FROM whatsapp_accounts WHERE instance_name = ${name}`
      if (!acc) return
      for (const u of updates) {
        const s = u.update?.status
        if (!s || !u.key?.id) continue
        // ✓ = el servidor lo aceptó · ✓✓ = llegó al teléfono · ✓✓ azul = leído/reproducido
        const mapeo = { 2: 'sent', 3: 'delivered', 4: 'read', 5: 'read' }
        const st = mapeo[s]
        if (!st) continue
        try { await updateMessageStatus(acc.client_id, u.key.id, st) }
        catch (e) { console.error('[Baileys] updateMessageStatus error:', e.message) }
      }
    })

    sock.ev.on('message-receipt.update', async (updates) => {
      const [acc] = await sql`SELECT id, client_id FROM whatsapp_accounts WHERE instance_name = ${name}`
      if (!acc) return
      for (const { key, receipt } of updates) {
        if (!key?.id || !receipt) continue
        // Si el receipt trae readTimestamp el contacto LEYÓ el mensaje.
        // Si no, al menos llegó al device (delivered).
        const st = receipt.readTimestamp ? 'read' : 'delivered'
        try { await updateMessageStatus(acc.client_id, key.id, st) }
        catch (e) { console.error('[Baileys] receipt update error:', e.message) }
      }
    })

    // Presencia del contacto (online / escribiendo / grabando / última vez).
    // Solo dispara para JIDs a los que hicimos presenceSubscribe() — eso lo hace
    // el endpoint /conversations/:id/presence-subscribe cuando el operador abre
    // la conversación. Sin suscripción Baileys no emite este evento.
    sock.ev.on('presence.update', async ({ id, presences }) => {
      const [acc] = await sql`SELECT id, client_id FROM whatsapp_accounts WHERE instance_name = ${name}`
      if (!acc || !presences) return
      const contactPhone = id.split('@')[0]
      // presences es { jidParticipante: { lastKnownPresence, lastSeen } }
      const entry = presences[id] ?? Object.values(presences)[0]
      if (!entry) return
      const presence = entry.lastKnownPresence ?? null  // available|unavailable|composing|recording|paused
      const lastSeen = entry.lastSeen ? new Date(entry.lastSeen * 1000) : null
      try {
        await sql`
          UPDATE conversations
          SET presence = ${presence},
              last_seen_at = COALESCE(${lastSeen}, last_seen_at),
              presence_updated_at = now()
          WHERE client_id = ${acc.client_id}
            AND account_id = ${acc.id}
            AND contact_phone = ${contactPhone}
        `
      } catch {}
      bus.emit(acc.client_id, {
        type:           'presence:update',
        contact_phone:  contactPhone,
        account_id:     acc.id,
        presence,
        last_seen_at:   lastSeen,
      })
    })
  }

  async stopSession(name) {
    const s = this.sessions.get(name)
    if (!s) return
    // Cerrar conexión sin logout (logout blacklistea el device key en WA)
    try { s.socket?.end(undefined) } catch {}
    this.sessions.delete(name)
    await sql`UPDATE whatsapp_accounts SET is_connected = false WHERE instance_name = ${name}`
  }

  async deleteSession(name) {
    const s = this.sessions.get(name)
    if (s) {
      try { s.socket?.end(undefined) } catch {}
      this.sessions.delete(name)
    }
    // Borrar archivos de credenciales
    try { rmSync(this.sessionDir(name), { recursive: true, force: true }) } catch {}
    await sql`UPDATE whatsapp_accounts SET is_connected = false WHERE instance_name = ${name}`
  }

  getStatus(name) {
    return this.sessions.get(name)?.status ?? 'not_started'
  }

  getQr(name) {
    return this.sessions.get(name)?.qrBase64 ?? null
  }

  getPairingCode(name) {
    return this.sessions.get(name)?.pairingCode ?? null
  }

  getError(name) {
    return this.sessions.get(name)?.error ?? null
  }

  // Suscribe al monitoreo de presencia de un contacto. Sin esto, sock.ev.on('presence.update')
  // no dispara. Hay que llamarlo cada vez que el operador abre una conversación.
  async subscribePresence(name, phone) {
    const s = this.sessions.get(name)
    if (!s?.socket || s.status !== 'connected') return false
    try {
      await s.socket.presenceSubscribe(this.toJid(phone))
      return true
    } catch { return false }
  }

  // Consulta a los servidores de WhatsApp si el número está registrado.
  // Se usa ANTES de enviar en campañas para no escribir a números sin WhatsApp
  // (una de las señales de baneo). Devuelve true/false.
  // OJO anti-baneo: llamarlo espaciado (inline con los delays de envío), NUNCA
  // como barrido masivo previo — un pico de consultas parece enumeración y
  // puede banear el chip.
  async isOnWhatsApp(name, phone) {
    const s = this.sessions.get(name)
    if (!s?.socket || s.status !== 'connected') throw new Error('WhatsApp no conectado')
    const digits = String(phone ?? '').replace(/\D/g, '')
    if (!digits) return null
    const res = await s.socket.onWhatsApp(digits)
    const hit = Array.isArray(res) ? res[0] : null
    // Devuelve el JID canónico de WhatsApp (puede diferir de digits@s.whatsapp.net);
    // hay que ENVIAR a ese JID para que se entregue. null = el número no tiene WhatsApp.
    return hit?.exists ? (hit.jid ?? null) : null
  }

  async send(name, { to, jid: jidOverride, body, mediaUrl, mediaType, mediaCaption }) {
    const s = this.sessions.get(name)
    if (!s?.socket) throw new Error('Sesión no activa')
    if (s.status !== 'connected') throw new Error('WhatsApp no conectado. Vincula el número primero.')

    // Usa el JID verificado por onWhatsApp si se pasó (evita fallos de entrega cuando
    // el JID real difiere del construido a mano); si no, lo arma desde el número.
    const jid = jidOverride || this.toJid(to)

    if (mediaUrl) {
      const typeMap = {
        image:    { image:    { url: mediaUrl }, caption: mediaCaption ?? '' },
        video:    { video:    { url: mediaUrl }, caption: mediaCaption ?? '' },
        audio:    { audio:    { url: mediaUrl }, mimetype: 'audio/mp4' },
        document: { document: { url: mediaUrl }, fileName: nombreArchivo(mediaCaption, mediaUrl), mimetype: mimeDe(mediaUrl) },
      }
      const sent = await s.socket.sendMessage(jid, typeMap[mediaType] ?? typeMap.image)
      return { id: sent?.key?.id }
    }

    const sent = await s.socket.sendMessage(jid, { text: body })
    return { id: sent?.key?.id }
  }

  // Envío de calentamiento: humaniza con "escribiendo…" y marca leídos.
  // No incrementa sent_today (ese contador es para campañas reales).
  async sendWarmup(name, { to, text, simulateTyping = true, markRead = true }) {
    const s = this.sessions.get(name)
    if (!s?.socket) throw new Error('Sesión no activa')
    if (s.status !== 'connected') throw new Error('WhatsApp no conectado')

    const jid  = this.toJid(to)
    const sock = s.socket

    try {
      if (markRead) {
        // Marcar como en línea antes de "leer"
        await sock.sendPresenceUpdate('available').catch(() => {})
      }
      if (simulateTyping) {
        await sock.presenceSubscribe(jid).catch(() => {})
        await sock.sendPresenceUpdate('composing', jid).catch(() => {})
        // Tiempo de escritura proporcional a la longitud (0.8s–4.5s)
        const typingMs = Math.min(4500, Math.max(800, text.length * 90))
        await new Promise(r => setTimeout(r, typingMs))
        await sock.sendPresenceUpdate('paused', jid).catch(() => {})
      }
    } catch {}

    const sent = await sock.sendMessage(jid, { text })
    this._noteWarmupId(sent?.key?.id)   // excluir del inbox (es tráfico de warmup)
    return { id: sent?.key?.id }
  }

  // onlyLinked: solo cuentas ya vinculadas (con credenciales guardadas en disco).
  // Lo usa el arranque automático en local (BAILEYS_AUTOSTART) para no abrir
  // sesiones de números nunca vinculados. Producción llama sin opciones: igual que antes.
  async initAll({ onlyLinked = false } = {}) {
    let accounts = await sql`
      SELECT * FROM whatsapp_accounts WHERE provider = 'baileys' AND is_active = true
    `
    if (onlyLinked) {
      accounts = accounts.filter(a => existsSync(join(this.sessionDir(a.instance_name), 'creds.json')))
    }
    for (const acc of accounts) {
      this.startSession(acc).catch(e =>
        console.error(`[Baileys] Error iniciando ${acc.instance_name}:`, e.message)
      )
    }
    if (accounts.length) console.log(`[Baileys] ${accounts.length} sesión(es) cargadas`)
  }
}

export const baileysManager = new BaileysManager()
