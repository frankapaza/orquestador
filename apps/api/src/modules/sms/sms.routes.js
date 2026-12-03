import { z } from 'zod'
import { sql } from '../../lib/db.js'
import { env } from '../../config/env.js'
import { AndroidSmsAdapter, normalizeGatewayUrl } from '../channels/adapters/android-sms.adapter.js'
import { accountScope, assignedMembersColumns, memberIdsFromBody, membersBelongToClient, setAccountMembers } from '../../lib/member-scope.js'

// URL pública a la que el gateway debe reenviar los SMS entrantes de esta cuenta.
function webhookUrlFor(accountId) {
  return `${env.TRACKING_BASE_URL.replace(/\/$/, '')}/webhooks/sms/${accountId}`
}

// Eventos que registramos en el gateway para CADA cuenta SMS (automático al
// crear/editar). 'received' = SMS entrantes; 'sent'/'delivered'/'failed' = estado
// de entrega real → así el inbox muestra si el SMS se entregó o falló en el operador.
const SMS_WEBHOOK_EVENTS = ['sms:received', 'sms:sent', 'sms:delivered', 'sms:failed']

// Registra (best-effort) los webhooks de SMS en el gateway de la cuenta.
// No lanza: si el gateway está offline o falla, solo se loguea — el alta/edición
// de la cuenta no debe romperse por esto. registerWebhook es idempotente.
async function syncIncomingWebhook(fastify, account) {
  try {
    const adapter = new AndroidSmsAdapter(account)
    for (const ev of SMS_WEBHOOK_EVENTS) {
      await adapter.registerWebhook(webhookUrlFor(account.id), ev)
    }
    fastify.log.info(`[SMS] Webhooks (entrante + estado de entrega) registrados en gateway para cuenta ${account.id}`)
  } catch (err) {
    fastify.log.warn({ err }, `[SMS] No se pudieron registrar los webhooks para cuenta ${account.id}`)
  }
}

// Borra (best-effort) el webhook de SMS entrante del gateway de la cuenta.
async function removeIncomingWebhook(fastify, account) {
  try {
    const adapter = new AndroidSmsAdapter(account)
    await adapter.deleteWebhookByUrl(webhookUrlFor(account.id))
    fastify.log.info(`[SMS] Webhook entrante eliminado del gateway para cuenta ${account.id}`)
  } catch (err) {
    fastify.log.warn({ err }, `[SMS] No se pudo eliminar el webhook entrante para cuenta ${account.id}`)
  }
}

// Teléfono E.164 de la SIM. Perú (+51): celular de 9 dígitos que empieza con 9.
// Otros países: 8 a 15 dígitos en total. Devuelve el mensaje de error o null.
function errorTelefono(phone) {
  const s = String(phone ?? '').trim()
  if (!s || /^\+\d{1,4}$/.test(s)) return 'Ingresa el número de teléfono'
  if (!/^\+\d+$/.test(s)) return 'Solo se permiten dígitos, sin espacios ni símbolos'
  if (s.startsWith('+51')) {
    const n = s.slice(3)
    if (n.length !== 9) return 'El número de Perú debe tener 9 dígitos'
    if (!n.startsWith('9')) return 'Los celulares de Perú empiezan con 9'
    return null
  }
  const total = s.length - 1
  if (total < 8 || total > 15) return 'Número de teléfono inválido para el país seleccionado'
  return null
}

const HORA = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/
const entero = (campo, min) => z.coerce.number({ invalid_type_error: `${campo} debe ser un número` })
  .int(`${campo} debe ser un número entero`)
  .min(min, min === 1 ? `${campo} debe ser mayor a 0` : `${campo} no puede ser negativo`)

const createSchema = z.object({
  name:               z.string({ required_error: 'Ingresa un nombre' }).trim().min(1, 'Ingresa un nombre').max(80, 'Máximo 80 caracteres'),
  phone_number:       z.string({ required_error: 'Ingresa el número de teléfono' }).trim()
                        .superRefine((v, ctx) => { const e = errorTelefono(v); if (e) ctx.addIssue({ code: 'custom', message: e }) }),
  // Se completa el esquema (https:// / http://) antes de validar y guardar: z.url()
  // aceptaba "api.sms-gate.app:443" (lo toma como esquema "api.sms-gate.app:").
  gateway_url:        z.preprocess(normalizeGatewayUrl, z.string({ required_error: 'Ingresa la URL del gateway' })
                        .min(1, 'Ingresa la URL del gateway')
                        .regex(/^https?:\/\/[a-z0-9.-]+(:\d{1,5})?(\/\S*)?$/i, 'URL inválida. Ej: https://api.sms-gate.app o http://192.168.1.50:8080')),
  api_key:            z.string().optional(),
  // Tipo de número (como WhatsApp): campaign = campañas masivas, advisor = Individual (Inbox 1 a 1).
  role:               z.enum(['advisor', 'campaign'], { errorMap: () => ({ message: 'Elige el tipo de número' }) }).default('campaign'),
  daily_limit:        entero('El límite diario', 1).default(100),
  delay_min:          entero('El delay mínimo', 0).default(5),
  delay_max:          entero('El delay máximo', 0).default(15),
  active_hours_start: z.string().regex(HORA, 'Hora inválida').default('08:00'),
  active_hours_end:   z.string().regex(HORA, 'Hora inválida').default('20:00'),
  // Asesores asignados (un número puede tener varios). `assigned_member_id` (uno
  // solo) se acepta por compatibilidad.
  assigned_member_ids: z.array(z.string().uuid()).max(100).optional(),
  assigned_member_id: z.string().uuid().nullable().optional(),
})

// Convierte un ZodError en { campo: 'mensaje' } (primer error de cada campo).
function erroresPorCampo(zerr) {
  const fields = {}
  for (const i of zerr.issues) {
    const k = i.path[0] ?? '_'
    if (!fields[k]) fields[k] = i.message
  }
  return fields
}

// Reglas entre campos + número duplicado. `v` = valores finales (en edición,
// los actuales mezclados con los nuevos). Devuelve { campo: 'mensaje' }.
async function validarReglasCuenta(clientId, v, excludeId = null) {
  const fields = {}
  if (Number(v.delay_max) < Number(v.delay_min)) fields.delay_max = 'Debe ser mayor o igual al delay mínimo'
  const ini = String(v.active_hours_start ?? '').slice(0, 5)
  const fin = String(v.active_hours_end ?? '').slice(0, 5)
  if (ini && fin && fin <= ini) fields.active_hours_end = 'Debe ser posterior a la hora de inicio'
  // La nube de SMS Gate autentica con "usuario:contraseña".
  if (v.api_key && /sms-gate\.app/i.test(v.gateway_url ?? '') && !v.api_key.includes(':')) {
    fields.api_key = 'Para la nube de SMS Gate usa el formato usuario:contraseña'
  }
  if (v.phone_number && !fields.phone_number) {
    const [dup] = await sql`
      SELECT name FROM sms_accounts
      WHERE client_id = ${clientId} AND phone_number = ${v.phone_number}
        ${excludeId ? sql`AND id <> ${excludeId}` : sql``}
      LIMIT 1
    `
    if (dup) fields.phone_number = `Este número ya está registrado en "${dup.name}"`
  }
  return fields
}

function responderErrores(reply, fields) {
  return reply.code(400).send({ error: 'Revisa los campos marcados', fields })
}

export async function smsRoutes(fastify) {
  const pre = [fastify.authenticate]

  // Listar cuentas — asesores solo ven la suya
  fastify.get('/sms/accounts', { onRequest: pre }, async (req) => {
    // Filtro opcional por tipo: ?role=advisor (Individual) | ?role=campaign
    const roleParam = req.query?.role
    const roleFilter = (roleParam === 'advisor' || roleParam === 'campaign')
      ? sql`AND COALESCE(sa.role, 'campaign') = ${roleParam}` : sql``
    const rows = req.user.member_id
      ? await sql`
          SELECT sa.id, sa.name, sa.phone_number, sa.gateway_url, sa.api_key,
                 sa.daily_limit, sa.sent_today, sa.delay_min, sa.delay_max,
                 sa.active_hours_start, sa.active_hours_end,
                 sa.is_online, sa.is_active, sa.last_used_at, sa.created_at, sa.role,
                 sa.assigned_member_id
          FROM sms_accounts sa
          WHERE sa.client_id = ${req.user.sub}
            ${accountScope(req, 'sms_accounts', 'sa')}
            ${roleFilter}
          ORDER BY sa.created_at DESC
        `
      : await sql`
          SELECT sa.id, sa.name, sa.phone_number, sa.gateway_url, sa.api_key,
                 sa.daily_limit, sa.sent_today, sa.delay_min, sa.delay_max,
                 sa.active_hours_start, sa.active_hours_end,
                 sa.is_online, sa.is_active, sa.last_used_at, sa.created_at, sa.role,
                 sa.assigned_member_id,
                 cm.name  AS assigned_member_name,
                 cm.email AS assigned_member_email,
                 ${assignedMembersColumns('sms_accounts', 'sa')}
          FROM sms_accounts sa
          LEFT JOIN client_members cm ON cm.id = sa.assigned_member_id
          WHERE sa.client_id = ${req.user.sub}
            ${roleFilter}
          ORDER BY sa.created_at DESC
        `

    // Alerta de credenciales duplicadas: varias cuentas con la MISMA api_key (+gateway)
    // apuntan al MISMO teléfono físico → todas envían desde el mismo SIM (fuente de
    // confusión: el SMS sale de otro número). Se marca para avisarlo en la UI.
    // La api_key NUNCA se expone en la respuesta.
    const byKey = new Map()
    for (const a of rows) {
      if (!a.api_key) continue
      const k = `${a.gateway_url}::${a.api_key}`
      if (!byKey.has(k)) byKey.set(k, [])
      byKey.get(k).push(a)
    }
    return rows.map(a => {
      const group = a.api_key ? byKey.get(`${a.gateway_url}::${a.api_key}`) : null
      const shares_with = group && group.length > 1 ? group.filter(x => x.id !== a.id).map(x => x.name) : []
      const { api_key, ...rest } = a
      return { ...rest, shares_apikey: shares_with.length > 0, shares_with }
    })
  })

  // Crear cuenta
  fastify.post('/sms/accounts', { onRequest: pre }, async (req, reply) => {
    if (req.user.member_id) return reply.code(403).send({ error: 'Solo el administrador puede crear cuentas' })
    const parsed = createSchema.safeParse(req.body ?? {})
    if (!parsed.success) return responderErrores(reply, erroresPorCampo(parsed.error))
    const body = parsed.data
    const reglas = await validarReglasCuenta(req.user.sub, body)
    if (Object.keys(reglas).length) return responderErrores(reply, reglas)
    const memberIds = memberIdsFromBody(body) ?? []
    if (!(await membersBelongToClient(req.user.sub, memberIds))) {
      return responderErrores(reply, { assigned_member_ids: 'Algún asesor seleccionado no existe' })
    }

    // Intentar ping al gateway antes de guardar
    const adapter = new AndroidSmsAdapter(body)
    let isOnline = false
    try { await adapter.ping(); isOnline = true } catch {}

    const account = await sql.begin(async (tx) => {
      const [acc] = await tx`
        INSERT INTO sms_accounts
          (client_id, name, phone_number, gateway_url, api_key,
           daily_limit, delay_min, delay_max, active_hours_start, active_hours_end,
           is_online, role)
        VALUES
          (${req.user.sub}, ${body.name}, ${body.phone_number}, ${body.gateway_url},
           ${body.api_key ?? null}, ${body.daily_limit}, ${body.delay_min}, ${body.delay_max},
           ${body.active_hours_start}, ${body.active_hours_end},
           ${isOnline}, ${body.role})
        RETURNING id, name, phone_number, gateway_url, role, daily_limit, delay_min, delay_max,
                  active_hours_start, active_hours_end, is_online, is_active, created_at
      `
      const r = await setAccountMembers('sms_accounts', req.user.sub, acc.id, memberIds, tx)
      if (r.error) throw Object.assign(new Error('Algún asesor seleccionado no existe'), { statusCode: 400 })
      return { ...acc, assigned_member_id: r.member_ids[0] ?? null, assigned_member_ids: r.member_ids }
    })

    // Registrar el webhook de SMS entrante en el gateway automáticamente.
    await syncIncomingWebhook(fastify, { id: account.id, gateway_url: body.gateway_url, api_key: body.api_key ?? null })

    return reply.code(201).send(account)
  })

  // Editar configuración técnica (solo admin)
  fastify.patch('/sms/accounts/:id', { onRequest: pre }, async (req, reply) => {
    if (req.user.member_id) return reply.code(403).send({ error: 'Solo el administrador puede editar cuentas' })
    // partial() conserva los .default() → sin limpiar, un PATCH parcial pisaría
    // límites/horarios con los valores por defecto. Solo se toman las claves enviadas.
    const parsed = createSchema.omit({ assigned_member_id: true, assigned_member_ids: true }).partial().safeParse(req.body ?? {})
    if (!parsed.success) return responderErrores(reply, erroresPorCampo(parsed.error))
    const enviados = new Set(Object.keys(req.body ?? {}))
    const body = Object.fromEntries(Object.entries(parsed.data).filter(([k]) => enviados.has(k)))

    const [actual] = await sql`
      SELECT * FROM sms_accounts WHERE id = ${req.params.id} AND client_id = ${req.user.sub}
    `
    if (!actual) return reply.code(404).send({ error: 'Cuenta no encontrada' })
    const reglas = await validarReglasCuenta(
      req.user.sub,
      { ...actual, ...body, api_key: body.api_key || null },
      req.params.id,
    )
    if (Object.keys(reglas).length) return responderErrores(reply, reglas)
    // api_key = '' (cadena vacía explícita) → limpiar la credencial (cuenta sin auth).
    // Nota: omitirla del body = "no tocar" (conserva la actual); esto es lo contrario.
    if (body.api_key === '') body.api_key = null
    if (Object.keys(body).length === 0) return reply.code(400).send({ error: 'Nada que actualizar' })

    // Si se está LIMPIANDO la api_key, primero borrar el webhook del gateway usando la
    // credencial VIEJA — después de nulificarla ya no podríamos autenticarnos para
    // eliminarlo, y quedaría una registración huérfana disparando SMS entrantes
    // duplicados (caso: dos cuentas compartían la misma api_key/teléfono físico).
    if (body.api_key === null) {
      const [old] = await sql`
        SELECT id, gateway_url, api_key FROM sms_accounts
        WHERE id = ${req.params.id} AND client_id = ${req.user.sub}
      `
      if (old?.api_key) await removeIncomingWebhook(fastify, old)
    }

    const [account] = await sql`
      UPDATE sms_accounts
      SET ${sql(body, ...Object.keys(body))}
      WHERE id = ${req.params.id} AND client_id = ${req.user.sub}
      RETURNING id, name, phone_number, gateway_url, role, daily_limit, delay_min, delay_max,
                active_hours_start, active_hours_end, is_online, is_active, assigned_member_id
    `
    if (!account) return reply.code(404).send({ error: 'Cuenta no encontrada' })

    // Si cambió la conexión al gateway (URL o credenciales): volver a verificarla
    // (antes quedaba "Offline" hasta pulsar Verificar) y re-registrar el webhook.
    if (body.gateway_url !== undefined || body.api_key !== undefined) {
      const [full] = await sql`
        SELECT id, gateway_url, api_key FROM sms_accounts WHERE id = ${req.params.id}
      `
      if (full) {
        let isOnline = false
        try { await new AndroidSmsAdapter(full).ping(); isOnline = true } catch {}
        await sql`UPDATE sms_accounts SET is_online = ${isOnline} WHERE id = ${full.id}`
        account.is_online = isOnline
        await syncIncomingWebhook(fastify, full)
      }
    }

    return account
  })

  // Asignar cuenta a un miembro (solo admin)
  fastify.patch('/sms/accounts/:id/assign', { onRequest: pre }, async (req, reply) => {
    if (req.user.member_id) return reply.code(403).send({ error: 'Solo el administrador puede asignar cuentas' })
    // Nuevo: { member_ids: [uuid, ...] } (varios asesores; [] = sin asesor).
    // Anterior (compatibilidad): { member_id: uuid | null }.
    const body = z.object({
      member_ids: z.array(z.string().uuid()).max(100).optional(),
      member_id:  z.string().uuid().nullable().optional(),
    }).refine(b => b.member_ids !== undefined || b.member_id !== undefined, {
      message: 'Indica member_ids (lista de asesores)', path: ['member_ids'],
    }).parse(req.body ?? {})
    const r = await setAccountMembers('sms_accounts', req.user.sub, req.params.id, memberIdsFromBody(body))
    if (r.error === 'not_found') return reply.code(404).send({ error: 'Cuenta no encontrada' })
    if (r.error) return reply.code(400).send({ error: 'Algún asesor seleccionado no existe' })
    return { id: req.params.id, assigned_member_id: r.member_ids[0] ?? null, assigned_member_ids: r.member_ids }
  })

  // Eliminar cuenta (solo admin)
  fastify.delete('/sms/accounts/:id', { onRequest: pre }, async (req, reply) => {
    if (req.user.member_id) return reply.code(403).send({ error: 'Solo el administrador puede eliminar cuentas' })

    // Leer la cuenta antes de borrarla para poder limpiar su webhook en el gateway.
    const [account] = await sql`
      SELECT id, gateway_url, api_key FROM sms_accounts
      WHERE id = ${req.params.id} AND client_id = ${req.user.sub}
    `
    if (!account) return reply.code(404).send({ error: 'Cuenta no encontrada' })

    await removeIncomingWebhook(fastify, account)

    await sql`
      DELETE FROM sms_accounts
      WHERE id = ${req.params.id} AND client_id = ${req.user.sub}
    `
    return { ok: true }
  })

  // Verificar gateway (admin y asesor asignado)
  fastify.get('/sms/accounts/:id/ping', { onRequest: pre }, async (req, reply) => {
    const memberFilter = accountScope(req, 'sms_accounts')

    const [account] = await sql`
      SELECT * FROM sms_accounts
      WHERE id = ${req.params.id} AND client_id = ${req.user.sub} ${memberFilter}
    `
    if (!account) return reply.code(404).send({ error: 'Cuenta no encontrada' })

    const adapter = new AndroidSmsAdapter(account)
    try {
      await adapter.ping()
      await sql`UPDATE sms_accounts SET is_online = true WHERE id = ${req.params.id}`
      return { online: true }
    } catch {
      await sql`UPDATE sms_accounts SET is_online = false WHERE id = ${req.params.id}`
      return { online: false }
    }
  })

  // Registrar / reintentar el webhook de SMS entrante en el gateway (NO silencioso,
  // a diferencia del registro automático al crear/editar). Devuelve la URL que quedó
  // registrada y el listado actual del gateway → sirve para diagnosticar por qué no
  // llegan SMS entrantes (URL apuntando a localhost, gateway offline, credenciales, etc.).
  fastify.post('/sms/accounts/:id/webhook/register', { onRequest: pre }, async (req, reply) => {
    if (req.user.member_id) return reply.code(403).send({ error: 'Solo el administrador puede registrar el webhook' })

    const [account] = await sql`
      SELECT id, gateway_url, api_key FROM sms_accounts
      WHERE id = ${req.params.id} AND client_id = ${req.user.sub}
    `
    if (!account) return reply.code(404).send({ error: 'Cuenta no encontrada' })

    const url = webhookUrlFor(account.id)
    const adapter = new AndroidSmsAdapter(account)
    try {
      for (const ev of SMS_WEBHOOK_EVENTS) await adapter.registerWebhook(url, ev)
      const registered = await adapter.listWebhooks().catch(() => [])
      return { ok: true, url, events: SMS_WEBHOOK_EVENTS, registered }
    } catch (err) {
      return reply.code(502).send({ ok: false, url, error: err.message, status: err.status ?? null })
    }
  })

  // Purgar webhooks HUÉRFANOS del gateway (solo admin). Caso: dos cuentas
  // compartían api_key (mismo teléfono en sms-gate.app); al limpiar/eliminar una,
  // su webhook `/webhooks/sms/<accountId>` quedó registrado en el gateway y sigue
  // disparando SMS entrantes duplicados. Este endpoint usa las credenciales de la
  // cuenta :id (que SÍ tiene api_key) para listar los webhooks de ESE teléfono y
  // borrar los que apunten a un accountId sin credencial (cuenta limpiada/borrada).
  fastify.post('/sms/accounts/:id/webhook/purge-orphans', { onRequest: pre }, async (req, reply) => {
    if (req.user.member_id) return reply.code(403).send({ error: 'Solo el administrador puede purgar webhooks' })

    const [account] = await sql`
      SELECT id, gateway_url, api_key FROM sms_accounts
      WHERE id = ${req.params.id} AND client_id = ${req.user.sub}
    `
    if (!account) return reply.code(404).send({ error: 'Cuenta no encontrada' })
    if (!account.api_key) return reply.code(400).send({ error: 'Esta cuenta no tiene api_key; usa una cuenta con credencial válida del mismo teléfono' })

    // accountIds con credencial vigente → sus webhooks son legítimos, NO se tocan.
    const alive = await sql`
      SELECT id FROM sms_accounts
      WHERE client_id = ${req.user.sub} AND api_key IS NOT NULL
    `
    const aliveIds = new Set(alive.map(a => a.id))

    // Extrae el accountId de una URL `.../webhooks/sms/<accountId>`.
    const idFromUrl = (url) => {
      const m = /\/webhooks\/sms\/([0-9a-fA-F-]{36})/.exec(url || '')
      return m ? m[1] : null
    }

    const adapter = new AndroidSmsAdapter(account)
    let webhooks
    try {
      webhooks = await adapter.listWebhooks()
    } catch (err) {
      return reply.code(502).send({ ok: false, error: err.message, status: err.status ?? null })
    }
    if (!Array.isArray(webhooks)) webhooks = []

    const purged = []
    for (const w of webhooks) {
      const wAccountId = idFromUrl(w.url)
      // Huérfano: apunta a un `/webhooks/sms/<uuid>` NUESTRO cuyo accountId ya no
      // tiene credencial (cuenta limpiada o eliminada). Los que no matchean el
      // patrón (webhooks ajenos) se dejan intactos.
      if (wAccountId && !aliveIds.has(wAccountId)) {
        try {
          await adapter.deleteWebhookById(w.id)
          purged.push({ id: w.id, url: w.url, event: w.event, accountId: wAccountId })
        } catch (err) {
          req.log.warn({ err }, `[SMS] No se pudo borrar webhook huérfano ${w.id}`)
        }
      }
    }

    const remaining = await adapter.listWebhooks().catch(() => [])
    return { ok: true, purged, purged_count: purged.length, remaining }
  })

  // Enviar SMS puntual
  fastify.post('/sms/send', { onRequest: pre }, async (req, reply) => {
    const body = z.object({
      account_id: z.string().uuid(),
      to:         z.string().min(1),
      body:       z.string().min(1),
    }).parse(req.body)

    const [account] = await sql`
      SELECT * FROM sms_accounts
      WHERE id = ${body.account_id} AND client_id = ${req.user.sub} AND is_active = true
        ${accountScope(req, 'sms_accounts')}
    `
    if (!account) return reply.code(404).send({ error: 'Cuenta no encontrada' })

    const adapter = new AndroidSmsAdapter(account)
    const result = await adapter.send({ to: body.to, body: body.body })
    await sql`UPDATE sms_accounts SET last_used_at = now() WHERE id = ${body.account_id}`
    return result
  })
}
