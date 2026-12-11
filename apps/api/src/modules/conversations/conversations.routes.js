import { z } from 'zod'
import { sql } from '../../lib/db.js'
import { env } from '../../config/env.js'
import { EvolutionAdapter } from '../channels/adapters/evolution.adapter.js'
import { AndroidSmsAdapter } from '../channels/adapters/android-sms.adapter.js'
import { baileysManager } from '../whatsapp/baileys.manager.js'
import { canonicalPhone } from '../../lib/phone.js'
import { convScope, accountScope } from '../../lib/member-scope.js'
import { dispatchWebhook } from '../webhook-subscriptions/dispatcher.js'
import { bus } from '../../lib/eventBus.js'
import { applyPendingStatus, emitAssignment } from '../channels/message.service.js'
import { seguirEstadoSms } from '../channels/sms-status.js'
import { resolveAiSettings } from '../whatsapp/warmup/ai.generator.js'
import { join, dirname, extname } from 'path'
import { fileURLToPath } from 'url'
import { createWriteStream } from 'fs'
import { pipeline } from 'stream/promises'
import crypto from 'crypto'

const __dirname = dirname(fileURLToPath(import.meta.url))

// ── Paginación de mensajes (scroll hacia arriba, estilo WhatsApp Web) ─────────
const PAGE_DEFAULT = 50
const PAGE_MAX     = 200
const UUID_RE      = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function clampLimit(raw) {
  const n = parseInt(raw, 10)
  if (!Number.isFinite(n) || n <= 0) return PAGE_DEFAULT
  return Math.min(n, PAGE_MAX)
}

// Devuelve los `limit` mensajes más recientes (o los anteriores a `beforeId`) en
// orden cronológico + has_more. Cursor por (created_at, id): estable aunque dos
// mensajes compartan la misma hora exacta.
async function pageOfMessages(conversationId, { limit, beforeId = null }) {
  let cursor = sql``
  if (beforeId) {
    if (!UUID_RE.test(beforeId)) return { messages: [], has_more: false }
    const [ref] = await sql`SELECT created_at, id FROM messages WHERE id = ${beforeId} AND conversation_id = ${conversationId}`
    if (!ref) return { messages: [], has_more: false }
    cursor = sql`AND (m.created_at, m.id) < (${ref.created_at}, ${ref.id})`
  }
  const rows = await sql`
    SELECT m.*,
           -- Quién lo envió: el asesor, o el nombre del administrador (dueño de la cuenta).
           COALESCE(cm.name, CASE WHEN m.sent_via = 'admin' THEN cl.name END) AS sent_by_name
    FROM messages m
    LEFT JOIN client_members cm ON cm.id = m.sent_by_member_id
    LEFT JOIN clients        cl ON cl.id = m.client_id AND m.sent_via = 'admin'
    WHERE m.conversation_id = ${conversationId}
      -- Un intento que el proveedor RECHAZÓ al enviar no se guarda (y los antiguos,
      -- sin external_id, se ocultan). Un SMS que el gateway aceptó y luego el
      -- operador no entregó (tiene external_id) SÍ se muestra, con su "!" y motivo.
      AND NOT (m.status = 'failed' AND m.external_id IS NULL)
      ${cursor}
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT ${limit + 1}
  `
  const has_more = rows.length > limit
  return { messages: rows.slice(0, limit).reverse(), has_more }
}

// Nombre de quien envió el mensaje recién guardado: el asesor, o el
// administrador (dueño de la cuenta) si lo envió él.
async function nombreRemitente(msg) {
  if (msg.sent_by_member_id) {
    const [m] = await sql`SELECT name FROM client_members WHERE id = ${msg.sent_by_member_id}`
    return m?.name ?? null
  }
  if (msg.sent_via === 'admin') {
    const [c] = await sql`SELECT name FROM clients WHERE id = ${msg.client_id}`
    return c?.name ?? null
  }
  return null
}

// Asesor que ENVÍA el mensaje:
//   * token de asesor → él mismo (no puede enviar a nombre de otro);
//   * administrador o API key (p. ej. MCOB) → opcionalmente `member_id` del body,
//     para registrar qué asesor respondió y respetar quién atiende el chat.
// El asesor debe estar asignado al número (accountType 'whatsapp' | 'sms').
// Devuelve { memberId } (null = envía el administrador/sistema) o { error, code }.
async function asesorQueEnvia(req, bodyMemberId, accountId, accountType) {
  if (req.user.member_id) {
    if (bodyMemberId && bodyMemberId !== req.user.member_id) {
      return { error: 'Un asesor no puede enviar a nombre de otro', code: 403 }
    }
    return { memberId: req.user.member_id }
  }
  if (!bodyMemberId) return { memberId: null }
  const mt = accountType === 'sms' ? 'sms_account_members' : 'whatsapp_account_members'
  const [ok] = await sql`
    SELECT 1 FROM ${sql(mt)} am JOIN client_members cm ON cm.id = am.member_id
     WHERE am.account_id = ${accountId} AND am.member_id = ${bodyMemberId}
       AND cm.client_id = ${req.user.sub} AND cm.is_active = true
  `
  if (!ok) return { error: 'Ese asesor no está asignado a este número', code: 400 }
  return { memberId: bodyMemberId }
}

// Un asesor que responde un chat "Sin asignar" queda como el que lo atiende. Si
// el chat ya lo tiene otro asesor, se responde igual (no bloquea) y sigue a cargo
// de quien lo tenía. Devuelve true si el chat se tomó ahora.
// Origen del mensaje enviado desde la plataforma (messages.sent_via).
function origenEnvio(req, memberId) {
  if (memberId) return 'member'
  return req.user.via_api_key ? 'api' : 'admin'
}

async function tomarSiEstaLibre(conv, memberId) {
  // Los grupos no tienen asesor a cargo: son conversaciones compartidas.
  if (!memberId || conv.assigned_member_id || conv.is_group) return false
  const [upd] = await sql`
    UPDATE conversations SET assigned_member_id = ${memberId}, assigned_at = now()
     WHERE id = ${conv.id} AND assigned_member_id IS NULL
    RETURNING id
  `
  return !!upd
}

// Llama al proveedor (compatible OpenAI: ChatGPT/DeepSeek) y devuelve el texto.
// Mismo patrón que assistant.responder.js (chatComplete local).
async function chatComplete({ baseUrl, model, apiKey }, messages) {
  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages, temperature: 0.3 }),
  })
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`IA respondió ${res.status}: ${detail.slice(0, 160)}`)
  }
  const data = await res.json()
  return (data?.choices?.[0]?.message?.content ?? '').trim()
}

const AI_SUMMARY_SYSTEM = `Eres un asistente que resume conversaciones de WhatsApp/SMS entre un cliente y un asesor/negocio, en español. Genera un resumen conciso y factual con esta estructura exacta (usa estos encabezados en negrita markdown):

**Intención del cliente**
**Estado de la conversación**
**Datos clave**
**Próximos pasos sugeridos**
**Sentimiento**

Reglas:
- Sé breve y directo, sin relleno.
- En "Datos clave" incluye montos, fechas, DNI u otros datos concretos SOLO si aparecen en la conversación.
- No inventes información que no esté en el texto.
- Si una sección no aplica, escribe "No aplica" en esa sección.`

export async function conversationsRoutes(fastify) {
  const pre = [fastify.authenticate]

  // Subir archivo de media (imagen, audio, documento)
  fastify.post('/media/upload', { onRequest: pre }, async (req, reply) => {
    const file = await req.file({ limits: { fileSize: 16 * 1024 * 1024 } }) // 16 MB
    if (!file) return reply.code(400).send({ error: 'No se recibió archivo' })

    const ext      = extname(file.filename || '.bin').toLowerCase()
    const allowed  = ['.jpg','.jpeg','.png','.gif','.webp','.mp4','.mp3','.ogg','.opus','.pdf','.doc','.docx','.txt']
    if (!allowed.includes(ext)) return reply.code(400).send({ error: `Formato no permitido: ${ext}` })

    const fileName = `${crypto.randomUUID()}${ext}`
    const uploadsDir = join(__dirname, '..', '..', '..', 'uploads')
    const filePath   = join(uploadsDir, fileName)

    await pipeline(file.file, createWriteStream(filePath))

    const baseUrl  = env.TRACKING_BASE_URL.replace(/\/+$/, '')  // de la config del servidor, sin URL fija
    const mediaUrl = `${baseUrl}/uploads/${fileName}`

    // Detectar tipo de media
    const imageExts = ['.jpg','.jpeg','.png','.gif','.webp']
    const audioExts = ['.mp3','.ogg','.opus','.m4a']
    const videoExts = ['.mp4','.mov']
    const mediaType = imageExts.includes(ext) ? 'image'
                    : audioExts.includes(ext) ? 'audio'
                    : videoExts.includes(ext) ? 'video'
                    : 'document'

    return { url: mediaUrl, type: mediaType, filename: file.filename }
  })

  // Iniciar o enviar mensaje nuevo (crea conversación si no existe)
  fastify.post('/messages/send', { onRequest: pre }, async (req, reply) => {
    const body = z.object({
      channel:    z.enum(['whatsapp', 'sms']),
      account_id: z.string().uuid(),
      to:         z.string().min(6),
      message:    z.string().min(1),
      media_url:  z.string().url().optional(),
      media_type: z.string().optional(),
      // Solo administrador / API key (MCOB): asesor a nombre de quien se envía.
      member_id:  z.string().uuid().optional(),
    }).parse(req.body)

    // Verificar que la cuenta pertenece al cliente
    const table  = body.channel === 'whatsapp' ? 'whatsapp_accounts' : 'sms_accounts'
    const [account] = await sql`
      SELECT * FROM ${sql(table)}
      WHERE id = ${body.account_id} AND client_id = ${req.user.sub} AND is_active = true
        ${accountScope(req, table)}
    `
    if (!account) return reply.code(404).send({ error: 'Cuenta no encontrada' })

    let externalId = null
    let error      = null
    // Número homologado (+E.164; un celular peruano sin +51 se completa) para
    // enviar y para indexar la conversación.
    const to = canonicalPhone(body.to)
    const quien = await asesorQueEnvia(req, body.member_id, account.id, body.channel)
    if (quien.error) return reply.code(quien.code).send({ error: quien.error })
    const memberId = quien.memberId


    try {
      if (body.channel === 'whatsapp') {
        if (!account.is_connected) return reply.code(400).send({ error: 'Número WhatsApp no conectado. Vincula el número primero.' })

        let result
        if (account.provider === 'baileys') {
          result = await baileysManager.send(account.instance_name, {
            to, body: body.message,
            mediaUrl: body.media_url, mediaType: body.media_type,
          })
        } else {
          const adapter = new EvolutionAdapter(account)
          result = await adapter.send({ to, body: body.message, mediaUrl: body.media_url, mediaType: body.media_type })
        }
        externalId = result?.key?.id ?? result?.id ?? null
        await sql`UPDATE whatsapp_accounts SET last_used_at = now(), sent_today = sent_today + 1 WHERE id = ${account.id}`
      } else {
        const adapter = new AndroidSmsAdapter(account)
        const result  = await adapter.send({ to, body: body.message })
        externalId    = result?.id ?? null
        await sql`UPDATE sms_accounts SET last_used_at = now(), sent_today = sent_today + 1 WHERE id = ${account.id}`
      }
    } catch (err) {
      error = err?.message?.trim() || 'Error desconocido al enviar'
    }

    // Envío fallido: NO se guarda nada (ni conversación ni mensaje). Igual que
    // WhatsApp, un intento fallido no deja basura en el historial; el error se
    // muestra solo en ese momento en la pantalla.
    if (error) {
      req.log.warn({ channel: body.channel, account: account.id, error }, '[Inbox] envío fallido (no se guarda)')
      return reply.code(502).send({ error })
    }

    // Crear o recuperar conversación (teléfono homologado a +E.164 para no duplicar)
    const [conv] = await sql`
      INSERT INTO conversations
        (client_id, channel, contact_phone, account_id, account_type, last_message_at)
      VALUES
        (${req.user.sub}, ${body.channel}, ${to}, ${account.id}, ${body.channel}, now())
      ON CONFLICT (client_id, channel, contact_phone, account_id)
      -- Escribirle a un chat cerrado lo vuelve a abrir (si no, quedaría oculto en "Cerradas").
      DO UPDATE SET last_message_at = now(), status = 'open', closed_reason = NULL, closed_at = NULL
      RETURNING *
    `

    // El asesor que inicia (o retoma) un chat sin dueño se queda con él.
    if (memberId && !conv.assigned_member_id && !conv.is_group) {
      const [upd] = await sql`
        UPDATE conversations SET assigned_member_id = ${memberId}, assigned_at = now()
         WHERE id = ${conv.id} AND assigned_member_id IS NULL
        RETURNING assigned_member_id, assigned_at
      `
      if (upd) {
        Object.assign(conv, upd)
        await emitAssignment(req.user.sub, conv.id, memberId)
      }
    }

    // Guardar mensaje (con el asesor que lo envió)
    const [msg] = await sql`
      INSERT INTO messages
        (client_id, conversation_id, channel, direction, to_number,
         body, media_url, media_type, external_id, status, sent_at, sent_by_member_id, sent_via)
      VALUES
        (${req.user.sub}, ${conv.id}, ${body.channel}, 'outbound', ${conv.contact_phone},
         ${body.message}, ${body.media_url ?? null}, ${body.media_type ?? null},
         ${externalId}, 'sent', now(), ${memberId}, ${origenEnvio(req, memberId)})
      RETURNING *
    `
    msg.sent_by_name = await nombreRemitente(msg)

    // ✓✓ que llegó antes del INSERT + aviso en vivo al Inbox.
    if (externalId) {
      await applyPendingStatus(req.user.sub, externalId).catch(() => {})
      const [fresh] = await sql`SELECT status, delivered_at, read_at FROM messages WHERE id = ${msg.id}`
      if (fresh) Object.assign(msg, fresh)
    }
    bus.emit(req.user.sub, { type: 'message:new', conversation_id: conv.id, message: msg, channel: body.channel })
    // SMS: consultar al gateway si llegó (✓✓) o falló (!).
    if (body.channel === 'sms') seguirEstadoSms({ account, clientId: req.user.sub, externalId })

    await dispatchWebhook(req.user.sub, 'message.sent', {
      channel: body.channel, conversation_id: conv.id, message_id: msg.id,
      contact_phone: to, body: body.message,
    })

    return reply.code(201).send({ message: msg, conversation: conv })
  })

  // Listar conversaciones (inbox)
  fastify.get('/conversations', { onRequest: pre }, async (req) => {
    const { channel, status = 'open', account, role } = req.query
    const limit  = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100)
    const page   = Math.max(parseInt(req.query.page, 10) || 1, 1)
    const offset = (page - 1) * limit

    const channelFilter   = channel ? sql`AND c.channel = ${channel}` : sql``
    const statusFilter    = (status && status !== 'all') ? sql`AND c.status = ${status}` : sql``
    const accountIdFilter = account ? sql`AND c.account_id::text = ${account}` : sql``
    // Filtro por rol del número: 'advisor' (Individual) | 'campaign' (Campaña).
    // Aplica a WhatsApp y SMS (ambos tienen rol; por defecto 'campaign').
    const roleFilter      = (role === 'advisor' || role === 'campaign')
      ? sql`AND COALESCE(wa.role, sa.role, 'campaign') = ${role}` : sql``

    // Asesores: todos los chats de sus números (tomar un chat no lo oculta).
    const accountFilter = convScope(req)

    // Bandeja: mine = los del asesor | unassigned = "Sin asignar" | (vacío) = todo
    // lo visible. Para el administrador 'mine' no aplica (no atiende chats).
    const assigned = req.query.assigned
    const assignedFilter =
        assigned === 'unassigned' ? sql`AND c.assigned_member_id IS NULL AND NOT c.is_group`
      : assigned === 'mine' && req.user.member_id ? sql`AND c.assigned_member_id = ${req.user.member_id}`
      : assigned === 'mine' ? sql`AND false`
      : sql``

    return sql`
      SELECT
        c.*,
        m.id          AS last_message_id,
        m.body        AS last_body,
        m.media_type  AS last_media_type,
        m.media_caption AS last_media_caption,
        m.direction   AS last_direction,
        m.status      AS last_status,
        m.created_at  AS last_message_created_at,
        COALESCE(wa.name, sa.name)                 AS account_name,
        COALESCE(wa.phone_number, sa.phone_number) AS account_phone,
        am.name                                    AS assigned_member_name
      FROM conversations c
      LEFT JOIN client_members am ON am.id = c.assigned_member_id
      LEFT JOIN LATERAL (
        SELECT id, body, media_type, media_caption, direction, status, created_at
        FROM messages
        WHERE conversation_id = c.id
          AND status IS DISTINCT FROM 'failed'  -- un envío fallido no es "último mensaje"
        ORDER BY created_at DESC
        LIMIT 1
      ) m ON true
      LEFT JOIN whatsapp_accounts wa ON wa.id = c.account_id AND c.account_type = 'whatsapp'
      LEFT JOIN sms_accounts      sa ON sa.id = c.account_id AND c.account_type = 'sms'
      WHERE c.client_id = ${req.user.sub}
        ${statusFilter}
        ${channelFilter}
        ${accountIdFilter}
        ${roleFilter}
        ${accountFilter}
        ${assignedFilter}
      ORDER BY c.last_message_at DESC NULLS LAST
      LIMIT ${limit} OFFSET ${offset}
    `
  })

  // Detalle de una conversación + sus mensajes
  fastify.get('/conversations/:id', { onRequest: pre }, async (req, reply) => {
    const [conv] = await sql`
      SELECT c.*,
        COALESCE(wa.name, sa.name)                 AS account_name,
        COALESCE(wa.phone_number, sa.phone_number) AS account_phone,
        am.name                                    AS assigned_member_name
      FROM conversations c
      LEFT JOIN client_members am ON am.id = c.assigned_member_id
      LEFT JOIN whatsapp_accounts wa ON wa.id = c.account_id AND c.account_type = 'whatsapp'
      LEFT JOIN sms_accounts      sa ON sa.id = c.account_id AND c.account_type = 'sms'
      WHERE c.id = ${req.params.id} AND c.client_id = ${req.user.sub} ${convScope(req)}
    `
    if (!conv) return reply.code(404).send({ error: 'Conversación no encontrada' })

    // Solo la ÚLTIMA página de mensajes (como WhatsApp Web); los anteriores se
    // piden al subir con el scroll (GET /conversations/:id/messages?before=...).
    const limit = clampLimit(req.query?.limit)
    const { messages, has_more } = await pageOfMessages(req.params.id, { limit })

    // Totales para el panel del contacto (ya no se pueden contar en el cliente,
    // porque solo tiene la última página).
    const [tot] = await sql`
      SELECT
        COUNT(*) FILTER (WHERE direction = 'inbound')::int  AS received_count,
        COUNT(*) FILTER (WHERE direction = 'outbound')::int AS sent_count
      FROM messages
      WHERE conversation_id = ${req.params.id} AND status IS DISTINCT FROM 'failed'
    `

    // Marcar como leídos
    await sql`
      UPDATE conversations SET unread_count = 0
      WHERE id = ${req.params.id}
    `

    return { ...conv, messages, has_more, received_count: tot.received_count, sent_count: tot.sent_count }
  })

  // Página de mensajes ANTERIORES a uno dado (scroll hacia arriba).
  // ?before=<message_id>&limit=50 → { messages (orden cronológico), has_more }
  fastify.get('/conversations/:id/messages', { onRequest: pre }, async (req, reply) => {
    const [conv] = await sql`
      SELECT id FROM conversations c WHERE c.id = ${req.params.id} AND c.client_id = ${req.user.sub} ${convScope(req)}
    `
    if (!conv) return reply.code(404).send({ error: 'Conversación no encontrada' })
    const limit = clampLimit(req.query?.limit)
    return pageOfMessages(req.params.id, { limit, beforeId: req.query?.before ?? null })
  })

  // Responder en una conversación
  fastify.post('/conversations/:id/reply', { onRequest: pre }, async (req, reply) => {
    const body = z.object({
      body:         z.string().optional(),
      media_url:    z.string().url().optional(),
      media_type:   z.string().optional(),
      media_caption: z.string().optional(),
      // Solo administrador / API key (MCOB): asesor a nombre de quien se responde.
      member_id:    z.string().uuid().optional(),
    }).refine(d => d.body || d.media_url, { message: 'Debe enviar body o media_url' })
     .parse(req.body)

    const [conv] = await sql`
      SELECT * FROM conversations c
      WHERE c.id = ${req.params.id} AND c.client_id = ${req.user.sub} ${convScope(req)}
    `
    if (!conv) return reply.code(404).send({ error: 'Conversación no encontrada' })
    if (conv.channel === 'sms' && !body.body?.trim()) {
      return reply.code(400).send({ error: 'El SMS no puede ir vacío (los SMS no admiten adjuntos)' })
    }

    // Quién responde (asesor, o el que indique MCOB/administrador).
    const quien = await asesorQueEnvia(req, body.member_id, conv.account_id, conv.account_type)
    if (quien.error) return reply.code(quien.code).send({ error: quien.error })
    const memberId = quien.memberId

    let externalId = null
    let error = null
    let smsAccount = null

    try {
      if (conv.channel === 'whatsapp') {
        const [account] = await sql`SELECT * FROM whatsapp_accounts WHERE id = ${conv.account_id}`
        if (!account) throw new Error('El número de WhatsApp de esta conversación ya no existe')
        let result
        if (account.provider === 'baileys') {
          result = await baileysManager.send(account.instance_name, {
            to:           conv.contact_phone,
            body:         body.body,
            mediaUrl:     body.media_url,
            mediaType:    body.media_type,
            mediaCaption: body.media_caption,
          })
        } else {
          const adapter = new EvolutionAdapter(account)
          // El adaptador espera camelCase (antes recibía media_url y mandaba los
          // adjuntos como texto vacío).
          result = await adapter.send({
            to: conv.contact_phone, body: body.body,
            mediaUrl: body.media_url, mediaType: body.media_type, mediaCaption: body.media_caption,
          })
        }
        externalId = result?.key?.id ?? result?.id ?? null
        await sql`UPDATE whatsapp_accounts SET last_used_at = now(), sent_today = sent_today + 1 WHERE id = ${account.id}`
      } else if (conv.channel === 'sms') {
        const [account] = await sql`SELECT * FROM sms_accounts WHERE id = ${conv.account_id}`
        if (!account) throw new Error('El gateway SMS de esta conversación ya no existe')
        if (!body.body?.trim()) throw new Error('El SMS no puede ir vacío')
        smsAccount = account
        const adapter = new AndroidSmsAdapter(account)
        const result = await adapter.send({ to: conv.contact_phone, body: body.body })
        externalId = result?.id ?? null
        await sql`UPDATE sms_accounts SET last_used_at = now(), sent_today = sent_today + 1 WHERE id = ${account.id}`
      }
    } catch (err) {
      // Nunca dejar el error vacío: aguas abajo `error ? 'failed' : 'sent'` tomaría
      // un string vacío como envío exitoso y el mensaje quedaría marcado como enviado.
      error = err?.message?.trim() || 'Error desconocido al enviar'
      // Sesión de WhatsApp caída: dejar la cuenta como desconectada (la UI lo muestra en rojo).
      if (conv.channel === 'whatsapp' && /sesi[oó]n no activa/i.test(error)) {
        await sql`UPDATE whatsapp_accounts SET is_connected = false WHERE id = ${conv.account_id}`.catch(() => {})
        error = 'El teléfono no está conectado'
      }
    }

    // Envío fallido: NO se guarda el mensaje ni se actualiza la conversación (no
    // queda un "!" permanente en el historial). La pantalla lo muestra solo en ese momento.
    if (error) {
      req.log.warn({ conversation: conv.id, channel: conv.channel, error }, '[Inbox] respuesta fallida (no se guarda)')
      return reply.code(502).send({ error })
    }
    // Salió el mensaje: si nadie atendía el chat, queda a cargo de quien respondió.
    if (await tomarSiEstaLibre(conv, memberId)) await emitAssignment(conv.client_id, conv.id, memberId)

    const [msg] = await sql`
      INSERT INTO messages
        (client_id, conversation_id, channel, direction, from_number, to_number,
         body, media_url, media_type, media_caption, external_id, status, sent_at, sent_by_member_id, sent_via)
      VALUES
        (${conv.client_id}, ${conv.id}, ${conv.channel}, 'outbound',
         NULL, ${conv.contact_phone},
         ${body.body ?? null}, ${body.media_url ?? null}, ${body.media_type ?? null},
         ${body.media_caption ?? null}, ${externalId}, 'sent', now(), ${memberId}, ${origenEnvio(req, memberId)})
      RETURNING *
    `
    msg.sent_by_name = await nombreRemitente(msg)

    // Responder en un chat cerrado lo vuelve a abrir.
    await sql`
      UPDATE conversations
      SET last_message_at = now(), status = 'open', closed_reason = NULL, closed_at = NULL
      WHERE id = ${conv.id}
    `

    // Si el ✓✓ de WhatsApp llegó antes que este INSERT, aplicarlo y devolver el estado real.
    if (!error && externalId) {
      await applyPendingStatus(conv.client_id, externalId).catch(() => {})
      const [fresh] = await sql`SELECT status, delivered_at, read_at FROM messages WHERE id = ${msg.id}`
      if (fresh) Object.assign(msg, fresh)
    }

    // Push en vivo a todas las pestañas/agentes del mismo cliente. Va ANTES del
    // webhook: si el webhook tarda, el frontend no debe recibir el acuse (✓✓)
    // antes que el propio mensaje.
    bus.emit(conv.client_id, {
      type:            'message:new',
      conversation_id: conv.id,
      message:         msg,
      channel:         conv.channel,
    })

    // SMS: consultar al gateway si llegó (✓✓) o falló (!).
    if (!error && smsAccount) seguirEstadoSms({ account: smsAccount, clientId: conv.client_id, externalId })

    if (!error) {
      await dispatchWebhook(conv.client_id, 'message.sent', {
        channel:         conv.channel,
        conversation_id: conv.id,
        message_id:      msg.id,
        contact_phone:   conv.contact_phone,
        body:            body.body,
      })
    }

    return reply.code(201).send(msg)
  })

  // Estado REAL del número propio que atiende la conversación (el "Desde").
  // WhatsApp/Baileys: se consulta la sesión viva (la columna is_connected puede
  // quedar desfasada si la API se reinició o la sesión se cayó). SMS: is_online.
  fastify.get('/conversations/:id/sender-status', { onRequest: pre }, async (req, reply) => {
    const [conv] = await sql`
      SELECT id, channel, account_id FROM conversations c
      WHERE c.id = ${req.params.id} AND c.client_id = ${req.user.sub} ${convScope(req)}
    `
    if (!conv) return reply.code(404).send({ error: 'Conversación no encontrada' })

    if (conv.channel === 'whatsapp') {
      const [acc] = await sql`SELECT id, provider, instance_name, is_connected, banned_at FROM whatsapp_accounts WHERE id = ${conv.account_id}`
      if (!acc) return { online: false, reason: 'missing', message: 'El número de esta conversación ya no existe' }
      if (acc.banned_at) return { online: false, reason: 'banned', message: 'El número fue bloqueado por WhatsApp' }
      if (acc.provider === 'baileys') {
        const status = baileysManager.getStatus(acc.instance_name)
        const online = status === 'connected'
        // Sincroniza la columna para que la pantalla de WhatsApp no muestre "Conectado" en falso.
        if (online !== acc.is_connected) {
          await sql`UPDATE whatsapp_accounts SET is_connected = ${online} WHERE id = ${acc.id}`
        }
        return {
          online, status, account_id: acc.id,
          reason: online ? null : 'disconnected',
          message: online ? null : 'El teléfono no está conectado',
        }
      }
      return { online: !!acc.is_connected, account_id: acc.id, reason: acc.is_connected ? null : 'disconnected', message: acc.is_connected ? null : 'El teléfono no está conectado' }
    }

    if (conv.channel === 'sms') {
      const [acc] = await sql`SELECT id, is_online FROM sms_accounts WHERE id = ${conv.account_id}`
      if (!acc) return { online: false, reason: 'missing', message: 'El gateway SMS de esta conversación ya no existe' }
      return { online: !!acc.is_online, account_id: acc.id, reason: acc.is_online ? null : 'disconnected', message: acc.is_online ? null : 'El teléfono SMS no está conectado' }
    }

    return { online: true }
  })

  // Suscribe al monitoreo de presencia del contacto de esta conversación.
  // Lo dispara el frontend al abrir la conv (una sola vez). Devuelve el último
  // estado conocido para mostrarlo de inmediato.
  fastify.post('/conversations/:id/presence-subscribe', { onRequest: pre }, async (req, reply) => {
    const [conv] = await sql`
      SELECT c.id, c.contact_phone, c.presence, c.last_seen_at, c.presence_updated_at,
             wa.instance_name, wa.provider
      FROM conversations c
      LEFT JOIN whatsapp_accounts wa ON wa.id = c.account_id AND c.channel = 'whatsapp'
      WHERE c.id = ${req.params.id} AND c.client_id = ${req.user.sub} ${convScope(req)}
    `
    if (!conv) return reply.code(404).send({ error: 'Conversación no encontrada' })

    if (conv.provider === 'baileys' && conv.instance_name) {
      try {
        await baileysManager.subscribePresence(conv.instance_name, conv.contact_phone)
      } catch {}
    }

    return {
      contact_phone: conv.contact_phone,
      presence:      conv.presence,
      last_seen_at:  conv.last_seen_at,
      updated_at:    conv.presence_updated_at,
    }
  })

  // Marcar los mensajes inbound de una conversación como leídos POR el operador
  // del Inbox. NO confundir con el "read" del webhook (que es cuando el cliente
  // del cliente lee nuestro outbound).
  fastify.post('/conversations/:id/read', { onRequest: pre }, async (req, reply) => {
    const [conv] = await sql`
      SELECT c.id, c.client_id, c.contact_phone, c.is_group, wa.instance_name, wa.provider
      FROM conversations c
      LEFT JOIN whatsapp_accounts wa ON wa.id = c.account_id AND c.channel = 'whatsapp'
      WHERE c.id = ${req.params.id} AND c.client_id = ${req.user.sub} ${convScope(req)}
    `
    if (!conv) return reply.code(404).send({ error: 'Conversación no encontrada' })

    const leidos = await sql`
      UPDATE messages SET read_at = COALESCE(read_at, now())
      WHERE conversation_id = ${conv.id}
        AND direction = 'inbound'
        AND read_at IS NULL
      RETURNING external_id
    `
    await sql`UPDATE conversations SET unread_count = 0 WHERE id = ${conv.id}`

    // Checks azules en el celular del cliente (WhatsApp por Baileys, chats 1 a 1).
    if (conv.provider === 'baileys' && conv.instance_name && !conv.is_group) {
      const items = leidos.filter(m => m.external_id).map(m => ({ id: m.external_id, phone: conv.contact_phone }))
      if (items.length) {
        baileysManager.markRead(conv.instance_name, items)
          .catch(err => req.log.warn({ err: err?.message }, '[Baileys] no se pudo enviar el acuse de leído'))
      }
    }

    bus.emit(conv.client_id, {
      type:            'conversation:read',
      conversation_id: conv.id,
    })

    return { ok: true }
  })

  // Cambiar estado de conversación
  fastify.patch('/conversations/:id/status', { onRequest: pre }, async (req, reply) => {
    const { status } = z.object({
      status: z.enum(['open', 'closed', 'pending'])
    }).parse(req.body)

    // Cierre manual guarda motivo/fecha; reapertura los limpia.
    const closedReason = status === 'closed' ? 'manual' : null
    const closedAt     = status === 'closed' ? sql`now()` : sql`null`

    const [conv] = await sql`
      UPDATE conversations c
      SET status = ${status}, closed_reason = ${closedReason}, closed_at = ${closedAt}
      WHERE c.id = ${req.params.id} AND c.client_id = ${req.user.sub} ${convScope(req)}
      RETURNING c.id, c.status, c.closed_reason, c.closed_at
    `
    if (!conv) return reply.code(404).send({ error: 'Conversación no encontrada' })
    return conv
  })

  // ── Tomar un chat ───────────────────────────────────────────────────────────
  // Marca qué asesor lo atiende. Es INFORMATIVO: no bloquea a los demás asesores
  // del número (ven el chat y pueden escribir). Se puede tomar aunque lo tenga
  // otro; la marca pasa a quien lo tomó último.
  fastify.post('/conversations/:id/take', { onRequest: pre }, async (req, reply) => {
    const memberId = req.user.member_id
    if (!memberId) return reply.code(400).send({ error: 'Solo un asesor puede tomar un chat' })
    const [conv] = await sql`
      SELECT c.id, c.client_id, c.assigned_member_id, c.is_group FROM conversations c
      WHERE c.id = ${req.params.id} AND c.client_id = ${req.user.sub} ${convScope(req)}
    `
    if (!conv) return reply.code(404).send({ error: 'Conversación no encontrada' })
    if (conv.is_group) return reply.code(400).send({ error: 'Los grupos no se toman: todos los asesores del número los atienden' })
    if (conv.assigned_member_id === memberId) return { id: conv.id, assigned_member_id: memberId }
    const [upd] = await sql`
      UPDATE conversations SET assigned_member_id = ${memberId}, assigned_at = now()
       WHERE id = ${conv.id}
      RETURNING id, assigned_member_id, assigned_at
    `
    await emitAssignment(conv.client_id, conv.id, memberId, { action: 'take' })
    return upd
  })

  // Resumen de conversación generado con IA (on-the-fly, sin persistencia).
  fastify.post('/conversations/:id/summary', { onRequest: pre }, async (req, reply) => {
    const [conv] = await sql`
      SELECT * FROM conversations c
      WHERE c.id = ${req.params.id} AND c.client_id = ${req.user.sub} ${convScope(req)}
    `
    if (!conv) return reply.code(404).send({ error: 'Conversación no encontrada' })

    const messages = await sql`
      SELECT body, direction, created_at FROM messages
      WHERE conversation_id = ${req.params.id}
        AND status IS DISTINCT FROM 'failed'
      ORDER BY created_at ASC
    `
    const withBody = messages.filter(m => m.body && m.body.trim())
    if (withBody.length === 0) {
      return { summary: 'No hay mensajes suficientes para resumir.' }
    }

    const [cfg] = await sql`SELECT * FROM warmup_config WHERE client_id = ${req.user.sub}`
    const settings = resolveAiSettings(cfg ?? {})
    if (!settings.apiKey || !settings.baseUrl || !settings.model) {
      return reply.code(400).send({ error: 'La IA (Agente IA) no está configurada. Configúrala en Calentamiento → Agente IA.' })
    }

    const transcript = withBody
      .slice(-60)
      .map(m => `${m.direction === 'inbound' ? 'Cliente' : 'Asistente'}: ${m.body.trim()}`)
      .join('\n')

    let summary
    try {
      summary = await chatComplete(settings, [
        { role: 'system', content: AI_SUMMARY_SYSTEM },
        { role: 'user', content: transcript },
      ])
    } catch (e) {
      return reply.code(502).send({ error: 'No se pudo generar el resumen: ' + e.message })
    }

    return { summary }
  })
}
