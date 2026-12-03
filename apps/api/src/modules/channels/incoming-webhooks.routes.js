import { sql } from '../../lib/db.js'
import { dispatchWebhook } from '../webhook-subscriptions/dispatcher.js'
import { canonicalPhone } from '../../lib/phone.js'
import { processIncoming, saveMessage, updateMessageStatus, markMessageFailed } from './message.service.js'

// Los entrantes usan el MISMO servicio que Baileys (processIncoming): teléfono
// homologado a +E.164, dedup por external_id (los gateways REINTENTAN el webhook
// si no responde 2xx a tiempo), reapertura de chats cerrados, aviso en vivo al
// Inbox (SSE) y webhook message.received a sistemas externos.

export async function incomingWebhooksRoutes(fastify) {

  // Evolution API webhook (WhatsApp entrante)
  fastify.post('/webhooks/evolution/:instanceName', async (req, reply) => {
    const { instanceName } = req.params
    const event = req.body

    const [account] = await sql`
      SELECT * FROM whatsapp_accounts
      WHERE instance_name = ${instanceName} AND is_active = true
    `
    if (!account) return reply.code(404).send({ error: 'Instancia no encontrada' })

    const eventType = event?.event ?? event?.type

    // Mensaje recibido
    if (eventType === 'messages.upsert' || eventType === 'MESSAGES_UPSERT') {
      const msgs = event?.data?.messages ?? event?.messages ?? []
      for (const m of msgs) {
        if (m.key?.fromMe) continue // ignorar mensajes propios
        const jid = m.key?.remoteJid ?? ''
        // Solo chats 1-a-1 (grupos, estados y difusiones no son conversaciones del Inbox).
        if (!jid.endsWith('@s.whatsapp.net')) continue

        const mm = m.message ?? {}
        await processIncoming({
          clientId:     account.client_id,
          channel:      'whatsapp',
          accountId:    account.id,
          accountType:  'whatsapp',
          contactPhone: jid.replace('@s.whatsapp.net', ''),
          contactName:  m.pushName ?? null,
          body:         mm.conversation ?? mm.extendedTextMessage?.text
                     ?? mm.imageMessage?.caption ?? mm.videoMessage?.caption ?? mm.documentMessage?.caption ?? null,
          mediaUrl:     mm.imageMessage?.url ?? mm.documentMessage?.url ?? mm.audioMessage?.url ?? mm.videoMessage?.url ?? null,
          mediaType:    mm.imageMessage ? 'image' : mm.documentMessage ? 'document'
                     : mm.audioMessage ? 'audio' : mm.videoMessage ? 'video' : null,
          externalId:   m.key?.id ?? null,
          to:           account.phone_number,
        })
      }
      await sql`UPDATE whatsapp_accounts SET is_connected = true WHERE id = ${account.id}`
    }

    // Actualización de estado (enviado, entregado, leído). Solo avanza el estado.
    if (eventType === 'messages.update' || eventType === 'MESSAGES_UPDATE') {
      const updates = event?.data?.updates ?? event?.updates ?? []
      const statusMap = { 2: 'sent', 3: 'delivered', 4: 'read', 5: 'read' }
      for (const u of updates) {
        const newStatus = statusMap[u.update?.status]
        if (!newStatus || !u.key?.id) continue
        await updateMessageStatus(account.client_id, u.key.id, newStatus)
        if (newStatus === 'read') {
          await dispatchWebhook(account.client_id, 'message.read', { channel: 'whatsapp', external_id: u.key.id })
        }
      }
    }

    // Evento de conexión/desconexión
    if (eventType === 'connection.update' || eventType === 'CONNECTION_UPDATE') {
      const state = event?.data?.state ?? event?.state
      await sql`UPDATE whatsapp_accounts SET is_connected = ${state === 'open'} WHERE id = ${account.id}`
    }

    return reply.code(200).send({ ok: true })
  })

  // Android SMS Gateway (SMS Gate) webhook.
  // Formato documentado: { id, event, deviceId, webhookId, payload: { messageId,
  // message, sender, recipient, phoneNumber?, reason?, ... } }. Se aceptan también
  // los nombres de versiones anteriores (phoneNumber / id).
  fastify.post('/webhooks/sms/:accountId', async (req, reply) => {
    const { accountId } = req.params
    const event = req.body ?? {}

    // Un id que no es UUID no puede ser una cuenta: 404 sin tocar la BD.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(accountId)) {
      return reply.code(404).send({ error: 'Cuenta no encontrada' })
    }

    const [account] = await sql`
      SELECT * FROM sms_accounts
      WHERE id = ${accountId} AND is_active = true
    `
    if (!account) return reply.code(404).send({ error: 'Cuenta no encontrada' })

    // Cuenta con credencial LIMPIADA (api_key vacía) = desactivada a propósito. Si
    // aún llega un webhook es porque quedó una registración huérfana en el gateway
    // (p. ej. cuando dos cuentas compartían la MISMA api_key/teléfono). Ignorar sin
    // registrar, para no duplicar la conversación en la cuenta equivocada.
    if (!account.api_key) {
      req.log.warn(`[SMS] Webhook entrante ignorado: cuenta ${accountId} sin api_key (credencial limpiada)`)
      return reply.code(200).send({ ok: true, ignored: 'cuenta sin credencial' })
    }

    const tipo       = event.event ?? event.type ?? null
    const payload    = event.payload ?? event
    const messageId  = payload?.messageId ?? payload?.id ?? null

    // ── SMS recibido ─────────────────────────────────────────────────────────
    if (tipo === 'sms:received' || tipo === 'received') {
      const contactPhone = payload?.sender ?? payload?.phoneNumber ?? payload?.from ?? null
      const body         = payload?.message ?? payload?.body ?? null
      if (!contactPhone || !canonicalPhone(contactPhone)) {
        req.log.warn({ accountId }, '[SMS] Webhook entrante sin número de origen — ignorado')
        return reply.code(200).send({ ok: true, ignored: 'sin número de origen' })
      }

      await processIncoming({
        clientId:    account.client_id,
        channel:     'sms',
        accountId:   account.id,
        accountType: 'sms',
        contactPhone,
        contactName: null,
        body,
        // Dedup de reintentos: id del SMS en el gateway; si no viene, el id del
        // envío del webhook (el gateway lo reutiliza tal cual en cada reintento).
        externalId:  messageId ? String(messageId) : (event.id ? `smsevt:${event.id}` : null),
        to:          account.phone_number,
      })
      await sql`UPDATE sms_accounts SET is_online = true WHERE id = ${accountId}`
    }

    // ── SMS enviado (confirmación del teléfono) ──────────────────────────────
    if (tipo === 'sms:sent' || event?.state === 'Sent') {
      if (messageId) {
        const [existing] = await sql`
          SELECT id FROM messages
          WHERE external_id = ${String(messageId)} AND client_id = ${account.client_id}
        `
        if (existing) {
          // Enviado desde la plataforma: solo avanzar el estado (no baja un ✓✓).
          await updateMessageStatus(account.client_id, String(messageId), 'sent')
        } else {
          // Enviado por la API del gateway desde otro sistema: registrarlo si trae texto.
          const body   = payload?.message ?? payload?.body ?? null
          const phones = payload?.phoneNumbers ?? [payload?.recipient ?? payload?.phoneNumber].filter(Boolean)
          if (body) {
            for (const contactPhone of phones) {
              const cp = canonicalPhone(contactPhone)
              if (!cp) continue
              const [conv] = await sql`
                INSERT INTO conversations (client_id, channel, contact_phone, account_id, account_type, last_message_at)
                VALUES (${account.client_id}, 'sms', ${cp}, ${account.id}, 'sms', now())
                ON CONFLICT (client_id, channel, contact_phone, account_id)
                DO UPDATE SET last_message_at = now()
                RETURNING *
              `
              await saveMessage({
                clientId: account.client_id, conversationId: conv.id, channel: 'sms',
                direction: 'outbound', from: account.phone_number, to: cp,
                body, externalId: String(messageId), status: 'sent', sentVia: 'device',
              })
              await sql`UPDATE sms_accounts SET last_used_at = now() WHERE id = ${accountId}`
              await dispatchWebhook(account.client_id, 'message.sent', {
                channel: 'sms', conversation_id: conv.id, contact_phone: cp, body,
              })
            }
          }
        }
      }
    }

    // ── Entregado por el operador ────────────────────────────────────────────
    if (tipo === 'sms:delivered' || event?.state === 'Delivered') {
      if (messageId) await updateMessageStatus(account.client_id, String(messageId), 'delivered')
    }

    // ── Falló en el operador/teléfono ────────────────────────────────────────
    if (tipo === 'sms:failed' || event?.state === 'Failed') {
      const reason = payload?.reason ?? payload?.error ?? 'Falló en el operador'
      if (messageId) await markMessageFailed(account.client_id, String(messageId), String(reason))
    }

    return reply.code(200).send({ ok: true })
  })
}
