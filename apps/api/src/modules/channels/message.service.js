import { sql } from '../../lib/db.js'
import { dispatchWebhook } from '../webhook-subscriptions/dispatcher.js'
import { bus } from '../../lib/eventBus.js'
import { canonicalPhone } from '../../lib/phone.js'

export async function upsertConversation({ clientId, channel, contactPhone, contactName, accountId, accountType, isGroup = false }) {
  // Homologar el teléfono a +E.164 para no duplicar la conversación por formato
  // (+51... vs 51...). Los grupos no llevan teléfono, se dejan tal cual.
  const cp = isGroup ? contactPhone : canonicalPhone(contactPhone)
  const [conv] = await sql`
    INSERT INTO conversations
      (client_id, channel, contact_phone, contact_name, account_id, account_type, is_group, last_message_at, unread_count)
    VALUES
      -- Conversación NUEVA por un entrante: ya nace con 1 sin leer.
      (${clientId}, ${channel}, ${cp}, ${contactName ?? null}, ${accountId}, ${accountType}, ${isGroup}, now(), 1)
    ON CONFLICT (client_id, channel, contact_phone, account_id)
    DO UPDATE SET
      last_message_at = now(),
      contact_name    = COALESCE(EXCLUDED.contact_name, conversations.contact_name),
      unread_count    = conversations.unread_count + 1
    RETURNING *
  `
  return conv
}

// Asesor a cargo de una conversación al llegar un mensaje del cliente:
//   * si ya tiene asesor, sigue con él;
//   * si no, y el número tiene UN solo asesor, se le asigna a él;
//   * si el número tiene varios, queda "Sin asignar" (lo ven todos; el primero
//     que lo toma o responde se queda con él).
// Devuelve el id del asesor a cargo (o null).
export async function autoAssignConversation(conv) {
  if (!conv || conv.assigned_member_id || conv.is_group) return conv?.assigned_member_id ?? null
  const mt = conv.account_type === 'sms' ? 'sms_account_members' : 'whatsapp_account_members'
  const miembros = await sql`SELECT member_id FROM ${sql(mt)} WHERE account_id = ${conv.account_id} LIMIT 2`
  if (miembros.length !== 1) return null
  const [upd] = await sql`
    UPDATE conversations SET assigned_member_id = ${miembros[0].member_id}, assigned_at = now()
     WHERE id = ${conv.id} AND assigned_member_id IS NULL
    RETURNING assigned_member_id
  `
  if (!upd) return null
  conv.assigned_member_id = upd.assigned_member_id
  await emitAssignment(conv.client_id, conv.id, upd.assigned_member_id)
  return upd.assigned_member_id
}

// Aviso en vivo de un cambio de asesor a cargo (tomar / transferir / liberar /
// asignación automática). Lleva el nombre para pintarlo sin otra consulta.
export async function emitAssignment(clientId, conversationId, memberId, extra = {}) {
  let nombre = null
  if (memberId) {
    const [m] = await sql`SELECT name FROM client_members WHERE id = ${memberId}`
    nombre = m?.name ?? null
  }
  bus.emit(clientId, {
    type: 'conversation:assigned',
    conversation_id: conversationId,
    assigned_member_id: memberId ?? null,
    assigned_member_name: nombre,
    ...extra,
  })
}

export async function saveMessage({ clientId, conversationId, channel, direction, from, to, body, mediaUrl, mediaType, externalId, status, sentByMemberId = null, sentVia = null }) {
  const [msg] = await sql`
    INSERT INTO messages
      (client_id, conversation_id, channel, direction, from_number, to_number,
       body, media_url, media_type, external_id, status, sent_at, sent_by_member_id, sent_via)
    VALUES
      (${clientId}, ${conversationId}, ${channel}, ${direction}, ${from ?? null}, ${to ?? null},
       ${body ?? null}, ${mediaUrl ?? null}, ${mediaType ?? null}, ${externalId ?? null},
       ${status ?? 'sent'}, now(), ${sentByMemberId}, ${sentVia})
    RETURNING *
  `
  // Si el ✓✓ llegó antes que este INSERT, aplicarlo ya (y devolver el estado real).
  if (direction === 'outbound' && externalId) {
    await applyPendingStatus(clientId, externalId).catch(() => {})
    const [fresh] = await sql`SELECT status, delivered_at, read_at FROM messages WHERE id = ${msg.id}`
    if (fresh) Object.assign(msg, fresh)
  }
  return msg
}

export async function processIncoming({ clientId, channel, accountId, accountType, contactPhone, contactName, body, mediaUrl, mediaType, externalId, isGroup = false, to = null }) {
  // Dedup por external_id (id global del mensaje de WhatsApp). Si el MISMO mensaje
  // llega a varias sesiones Baileys que comparten la cuenta (mismo número vinculado
  // en varios chips), sin esto se duplicaría en la conversación de cada chip.
  // No incrementa no-leídos ni bumpea la conversación en el duplicado.
  if (externalId) {
    const [exist] = await sql`SELECT id FROM messages WHERE client_id = ${clientId} AND external_id = ${externalId} LIMIT 1`
    if (exist) return null
  }

  const conv = await upsertConversation({ clientId, channel, contactPhone, contactName, accountId, accountType, isGroup })

  // Un mensaje entrante REABRE una conversación cerrada: "cerrado" es solo un
  // estado visual (bandeja sin actividad pendiente), no un archivo permanente. Si
  // no se reabre, el chat revivido queda oculto en la pestaña "Cerradas" mientras
  // el Inbox muestra "Abiertas" por defecto — y la IA respondería a un chat que el
  // usuario no ve.
  if (conv.status === 'closed') {
    await sql`UPDATE conversations SET status = 'open', closed_reason = NULL, closed_at = NULL WHERE id = ${conv.id}`
    conv.status = 'open'
  }

  // Asesor a cargo (antes del aviso en vivo, para que el Inbox lo pinte bien).
  await autoAssignConversation(conv)

  const msg  = await saveMessage({
    clientId, conversationId: conv.id, channel,
    direction: 'inbound', from: contactPhone, to,
    body, mediaUrl, mediaType, externalId, status: 'received',
  })

  await dispatchWebhook(clientId, 'message.received', {
    channel, conversation_id: conv.id, message_id: msg.id,
    contact_phone: contactPhone, contact_name: contactName,
    body, media_url: mediaUrl, received_at: msg.created_at,
  })

  // Push en vivo al Inbox (SSE).
  bus.emit(clientId, {
    type:            'message:new',
    conversation_id: conv.id,
    message:         msg,
    channel,
    assigned_member_id: conv.assigned_member_id ?? null,
  })

  return { conv, msg }
}

// Guarda un mensaje SALIENTE que el usuario escribió desde el CELULAR (no desde
// la plataforma). Dedup por external_id (evita duplicar los enviados desde la
// plataforma, que llegan con el mismo id). NO incrementa no-leídos (es nuestro).
export async function processOutgoingFromDevice({ clientId, channel, accountId, accountType, contactPhone, contactName, body, mediaUrl, mediaType, externalId, isGroup = false }) {
  if (externalId) {
    const [exist] = await sql`SELECT id FROM messages WHERE client_id = ${clientId} AND external_id = ${externalId} LIMIT 1`
    if (exist) return null   // ya guardado (enviado desde la plataforma)
  }

  const cp = isGroup ? contactPhone : canonicalPhone(contactPhone)
  const [conv] = await sql`
    INSERT INTO conversations
      (client_id, channel, contact_phone, contact_name, account_id, account_type, is_group, last_message_at)
    VALUES
      (${clientId}, ${channel}, ${cp}, ${contactName ?? null}, ${accountId}, ${accountType}, ${isGroup}, now())
    ON CONFLICT (client_id, channel, contact_phone, account_id)
    DO UPDATE SET
      last_message_at = now(),
      contact_name    = COALESCE(EXCLUDED.contact_name, conversations.contact_name)
    RETURNING *
  `
  const msg = await saveMessage({
    clientId, conversationId: conv.id, channel,
    direction: 'outbound', to: cp,
    body, mediaUrl, mediaType, externalId, status: 'sent', sentVia: 'device',
  })

  bus.emit(clientId, { type: 'message:new', conversation_id: conv.id, message: msg, channel })
  return { conv, msg }
}

// Acuses que llegaron ANTES de que el mensaje exista en BD (el ✓✓ de WhatsApp puede
// llegar mientras /reply aún no hizo el INSERT). Se guardan unos minutos y se
// aplican cuando el mensaje se registra (applyPendingStatus). Clave client|external.
const ESTADO_RANK = { sent: 1, delivered: 2, read: 3 }
const pendingStatus = new Map()
const PENDING_TTL_MS = 5 * 60 * 1000

function guardarPendiente(clientId, externalId, status) {
  const key = `${clientId}|${externalId}`
  const prev = pendingStatus.get(key)
  if (prev && (ESTADO_RANK[prev.status] ?? 0) >= (ESTADO_RANK[status] ?? 0)) return
  pendingStatus.set(key, { status, at: Date.now() })
  // Limpieza perezosa de entradas vencidas.
  if (pendingStatus.size > 500) {
    const limite = Date.now() - PENDING_TTL_MS
    for (const [k, v] of pendingStatus) if (v.at < limite) pendingStatus.delete(k)
  }
}

// Aplica el acuse pendiente (si llegó antes que el INSERT). Llamar justo después de
// guardar un mensaje saliente con external_id.
export async function applyPendingStatus(clientId, externalId) {
  if (!externalId) return
  const key = `${clientId}|${externalId}`
  const p = pendingStatus.get(key)
  if (!p) return
  pendingStatus.delete(key)
  if (Date.now() - p.at > PENDING_TTL_MS) return
  await updateMessageStatus(clientId, externalId, p.status)
}

// Marca un saliente como FALLIDO (SMS rechazado por el operador/teléfono) y lo
// avisa en vivo. No pisa un mensaje que ya figura como entregado/leído.
export async function markMessageFailed(clientId, externalId, reason = 'No se pudo entregar') {
  const [updated] = await sql`
    UPDATE messages SET status = 'failed', error_message = ${reason}
    WHERE external_id = ${externalId} AND client_id = ${clientId}
      AND status NOT IN ('delivered', 'read')
    RETURNING id, conversation_id, status
  `
  if (updated) {
    bus.emit(clientId, {
      type: 'message:status', conversation_id: updated.conversation_id,
      message_id: updated.id, status: 'failed', error_message: reason,
    })
  }
}

export async function updateMessageStatus(clientId, externalId, status) {
  // Los acuses de WhatsApp llegan DESORDENADOS: un SERVER_ACK ('sent') puede llegar
  // DESPUÉS de un DELIVERY_ACK ('delivered'). Solo AVANZAMOS el estado (sent<delivered
  // <read), nunca lo degradamos; y las fechas se fijan una vez (COALESCE).
  const rank = ESTADO_RANK[status] ?? 0
  const setDelivered = status === 'delivered' || status === 'read'
  const setRead      = status === 'read'

  const [updated] = await sql`
    UPDATE messages
    SET status = CASE
          WHEN ${rank} > (CASE status WHEN 'read' THEN 3 WHEN 'delivered' THEN 2 WHEN 'sent' THEN 1 ELSE 0 END)
            THEN ${status}
          ELSE status
        END,
        delivered_at = ${setDelivered ? sql`COALESCE(delivered_at, now())` : sql`delivered_at`},
        read_at      = ${setRead ? sql`COALESCE(read_at, now())` : sql`read_at`}
    WHERE external_id = ${externalId} AND client_id = ${clientId}
    RETURNING id, conversation_id, status, delivered_at, read_at
  `

  // El mensaje aún no está en BD → guardar el acuse para aplicarlo al registrarlo.
  if (!updated) { guardarPendiente(clientId, externalId, status); return }

  // Push del cambio de check para que el frontend lo pinte sin polling.
  if (updated) {
    bus.emit(clientId, {
      type:            'message:status',
      conversation_id: updated.conversation_id,
      message_id:      updated.id,
      status:          updated.status,
      delivered_at:    updated.delivered_at,
      read_at:         updated.read_at,
    })
  }
}
