import { z } from 'zod'
import { sql } from '../../lib/db.js'
import { EvolutionAdapter } from '../channels/adapters/evolution.adapter.js'
import { baileysManager } from './baileys.manager.js'
import { accountScope, assignedMembersColumns, memberIdsFromBody, membersBelongToClient, setAccountMembers } from '../../lib/member-scope.js'

const createSchema = z.object({
  provider:           z.enum(['baileys', 'evolution']).default('baileys'),
  name:               z.string().min(1),
  instance_name:      z.string().min(1).regex(/^[a-z0-9_-]+$/, 'Solo letras minúsculas, números y guiones. Ej: mi-numero'),
  phone_number:       z.string().min(6).optional(),
  daily_limit:        z.number().int().positive().default(200),
  delay_min:          z.number().int().min(0).default(10),
  delay_max:          z.number().int().min(0).default(30),
  active_hours_start: z.string().default('08:00'),
  active_hours_end:   z.string().default('20:00'),
  role:               z.enum(['advisor', 'campaign']).default('campaign'),
  // Asesores asignados (un número puede tener varios). Se acepta también la forma
  // anterior `assigned_member_id` (un solo asesor) por compatibilidad.
  assigned_member_ids: z.array(z.string().uuid()).max(100).optional(),
  assigned_member_id: z.string().uuid().nullable().optional(),
  // Evolution API (opcionales, requeridos solo si provider=evolution)
  evolution_url:      z.string().url().optional(),
  evolution_api_key:  z.string().optional(),
}).refine(d => d.provider !== 'evolution' || (d.evolution_url && d.evolution_api_key), {
  message: 'Para Evolution API se requiere URL y API Key',
})

export async function whatsappRoutes(fastify) {
  const pre = [fastify.authenticate]

  // Listar cuentas
  fastify.get('/whatsapp/accounts', { onRequest: pre }, async (req) => {
    const memberFilter = accountScope(req, 'whatsapp_accounts', 'wa')

    // Filtro opcional por rol: ?role=advisor (chat individual) | ?role=campaign (campañas)
    const roleParam = req.query?.role
    const roleFilter = (roleParam === 'advisor' || roleParam === 'campaign')
      ? sql`AND wa.role = ${roleParam}`
      : sql``

    const accounts = await sql`
      SELECT wa.id, wa.name, wa.phone_number, wa.instance_name,
             wa.evolution_url, wa.provider,
             wa.daily_limit, wa.sent_today, wa.delay_min, wa.delay_max,
             wa.active_hours_start, wa.active_hours_end,
             wa.is_connected, wa.role, wa.is_active, wa.last_used_at, wa.created_at,
             wa.assigned_member_id,
             cm.name  AS assigned_member_name,
             cm.email AS assigned_member_email,
             ${assignedMembersColumns('whatsapp_accounts', 'wa')}
      FROM whatsapp_accounts wa
      LEFT JOIN client_members cm ON cm.id = wa.assigned_member_id
      WHERE wa.client_id = ${req.user.sub} ${memberFilter} ${roleFilter}
      ORDER BY wa.created_at DESC
    `

    // Para cuentas Baileys, enriquecer con estado en tiempo real
    return accounts.map(acc => {
      if (acc.provider !== 'baileys') return acc
      const status = baileysManager.getStatus(acc.instance_name)
      return {
        ...acc,
        is_connected: status === 'connected',
        baileys_status: status,
      }
    })
  })

  // Crear cuenta
  fastify.post('/whatsapp/accounts', { onRequest: pre }, async (req, reply) => {
    if (req.user.member_id) return reply.code(403).send({ error: 'Solo el administrador puede crear cuentas' })

    const body = createSchema.parse(req.body)

    const [existing] = await sql`
      SELECT id FROM whatsapp_accounts
      WHERE client_id = ${req.user.sub} AND instance_name = ${body.instance_name}
    `
    if (existing) return reply.code(409).send({ error: 'Ya existe una cuenta con ese nombre de instancia' })

    // Un número = un rol: no permitir el mismo teléfono en otra cuenta. Evita que
    // un número exista a la vez como advisor y campaign (mezclaría inbox vs campañas).
    if (body.phone_number && String(body.phone_number).trim()) {
      const digits = String(body.phone_number).replace(/\D/g, '')
      if (digits) {
        const [dup] = await sql`
          SELECT id, name, role FROM whatsapp_accounts
          WHERE client_id = ${req.user.sub}
            AND regexp_replace(COALESCE(phone_number, ''), '[^0-9]', '', 'g') = ${digits}
          LIMIT 1
        `
        if (dup) {
          const usoActual = dup.role === 'campaign' ? 'Campaña' : 'Individual'
          return reply.code(409).send({
            error: `El número ${body.phone_number} ya está en uso por «${dup.name}» (${usoActual}). Cada número de WhatsApp puede usarse en un solo lugar: para mensajes individuales o para campañas, no ambos.`,
          })
        }
      }
    }

    // Asesores: validar ANTES de crear nada (ni la instancia remota de Evolution).
    const memberIds = memberIdsFromBody(body) ?? []
    if (!(await membersBelongToClient(req.user.sub, memberIds))) {
      return reply.code(400).send({ error: 'Algún asesor seleccionado no existe' })
    }

    // Para Evolution API, crear instancia en el servidor remoto
    if (body.provider === 'evolution') {
      const adapter = new EvolutionAdapter({ ...body, instance_name: body.instance_name })
      try { await adapter.createInstance() } catch (err) {
        if (!err.message?.includes('already')) throw err
      }
    }

    const account = await sql.begin(async (tx) => {
      const [acc] = await tx`
        INSERT INTO whatsapp_accounts
          (client_id, name, instance_name, provider,
           phone_number,
           evolution_url, evolution_api_key,
           daily_limit, delay_min, delay_max,
           active_hours_start, active_hours_end,
           role)
        VALUES
          (${req.user.sub}, ${body.name}, ${body.instance_name}, ${body.provider},
           ${body.phone_number ?? null},
           ${body.evolution_url ?? null}, ${body.evolution_api_key ?? null},
           ${body.daily_limit}, ${body.delay_min}, ${body.delay_max},
           ${body.active_hours_start}, ${body.active_hours_end},
           ${body.role})
        RETURNING *
      `
      const r = await setAccountMembers('whatsapp_accounts', req.user.sub, acc.id, memberIds, tx)
      // Ya validado arriba; si un asesor se borró en medio, se revierte todo.
      if (r.error) throw Object.assign(new Error('Algún asesor seleccionado no existe'), { statusCode: 400 })
      return { ...acc, assigned_member_id: r.member_ids[0] ?? null, assigned_member_ids: r.member_ids }
    })

    // Iniciar sesión Baileys automáticamente
    if (body.provider === 'baileys') {
      baileysManager.startSession(account).catch(() => {})
    }

    return reply.code(201).send(account)
  })

  // Editar
  fastify.patch('/whatsapp/accounts/:id', { onRequest: pre }, async (req, reply) => {
    if (req.user.member_id) return reply.code(403).send({ error: 'Solo el administrador puede editar cuentas' })
    const schema = z.object({
      name:               z.string().min(1).optional(),
      daily_limit:        z.number().int().positive().optional(),
      delay_min:          z.number().int().min(0).optional(),
      delay_max:          z.number().int().min(0).optional(),
      active_hours_start: z.string().optional(),
      active_hours_end:   z.string().optional(),
      role:               z.enum(['advisor', 'campaign']).optional(),
      is_active:          z.boolean().optional(),
      proxy_provider:     z.enum(['none', 'iproxy', 'proxidize']).optional(),
      proxy_url:          z.string().max(500).optional(),
    })
    const body = schema.parse(req.body)
    if (!Object.keys(body).length) return reply.code(400).send({ error: 'Nada que actualizar' })

    const [account] = await sql`
      UPDATE whatsapp_accounts
      SET ${sql(body, ...Object.keys(body))}
      WHERE id = ${req.params.id} AND client_id = ${req.user.sub}
      RETURNING *
    `
    if (!account) return reply.code(404).send({ error: 'Cuenta no encontrada' })

    // Si cambió el proxy de una cuenta Baileys, reiniciar la sesión (sin borrar
    // credenciales) para que reconecte a través del nuevo proxy.
    if ((('proxy_url' in body) || ('proxy_provider' in body)) && account.provider === 'baileys') {
      await baileysManager.stopSession(account.instance_name).catch(() => {})
      baileysManager.startSession(account).catch(() => {})
    }
    return account
  })

  // Asignar miembro (solo admin)
  fastify.patch('/whatsapp/accounts/:id/assign', { onRequest: pre }, async (req, reply) => {
    if (req.user.member_id) return reply.code(403).send({ error: 'Solo el administrador puede asignar cuentas' })
    // Nuevo: { member_ids: [uuid, ...] } (varios asesores; [] = sin asesor).
    // Anterior (compatibilidad): { member_id: uuid | null }.
    const body = z.object({
      member_ids: z.array(z.string().uuid()).max(100).optional(),
      member_id:  z.string().uuid().nullable().optional(),
    }).refine(b => b.member_ids !== undefined || b.member_id !== undefined, {
      message: 'Indica member_ids (lista de asesores)', path: ['member_ids'],
    }).parse(req.body ?? {})
    const r = await setAccountMembers('whatsapp_accounts', req.user.sub, req.params.id, memberIdsFromBody(body))
    if (r.error === 'not_found') return reply.code(404).send({ error: 'Cuenta no encontrada' })
    if (r.error) return reply.code(400).send({ error: 'Algún asesor seleccionado no existe' })
    return { id: req.params.id, assigned_member_id: r.member_ids[0] ?? null, assigned_member_ids: r.member_ids }
  })

  // Eliminar
  fastify.delete('/whatsapp/accounts/:id', { onRequest: pre }, async (req, reply) => {
    if (req.user.member_id) return reply.code(403).send({ error: 'Solo el administrador puede eliminar cuentas' })
    const [account] = await sql`
      SELECT * FROM whatsapp_accounts
      WHERE id = ${req.params.id} AND client_id = ${req.user.sub}
    `
    if (!account) return reply.code(404).send({ error: 'Cuenta no encontrada' })

    if (account.provider === 'baileys') {
      await baileysManager.stopSession(account.instance_name)
    } else if (account.provider === 'evolution') {
      const adapter = new EvolutionAdapter(account)
      try { await adapter.deleteInstance() } catch {}
    }

    await sql`DELETE FROM whatsapp_accounts WHERE id = ${req.params.id}`
    return { ok: true }
  })

  // ── Vinculación Baileys ───────────────────────────────────────────────────────

  // Solicitar código de emparejamiento por número (alternativa al QR)
  fastify.post('/whatsapp/accounts/:id/pairing-code', { onRequest: pre }, async (req, reply) => {
    const [account] = await sql`SELECT * FROM whatsapp_accounts WHERE id = ${req.params.id} AND client_id = ${req.user.sub} ${accountScope(req, 'whatsapp_accounts')}`
    if (!account) return reply.code(404).send({ error: 'Cuenta no encontrada' })
    if (account.provider !== 'baileys') return reply.code(400).send({ error: 'Solo disponible para cuentas Baileys' })

    const { phone_number } = z.object({ phone_number: z.string().min(6) }).parse(req.body)

    // Un número = un rol: al emparejar, verificar que el número no esté ya en OTRA
    // cuenta (evita duplicar el mismo teléfono como advisor y campaign).
    const digitsPair = String(phone_number).replace(/\D/g, '')
    if (digitsPair) {
      const [dupPair] = await sql`
        SELECT id, name, role FROM whatsapp_accounts
        WHERE client_id = ${req.user.sub}
          AND id <> ${req.params.id}
          AND regexp_replace(COALESCE(phone_number, ''), '[^0-9]', '', 'g') = ${digitsPair}
        LIMIT 1
      `
      if (dupPair) {
        const usoActualPair = dupPair.role === 'campaign' ? 'Campaña' : 'Individual'
        return reply.code(409).send({
          error: `El número ${phone_number} ya está en uso por «${dupPair.name}» (${usoActualPair}). Cada número de WhatsApp puede usarse en un solo lugar: para mensajes individuales o para campañas, no ambos.`,
        })
      }
    }

    // Guardar número y limpiar sesión anterior para empezar limpio
    await sql`UPDATE whatsapp_accounts SET phone_number = ${phone_number} WHERE id = ${req.params.id}`
    await baileysManager.deleteSession(account.instance_name)

    // Iniciar sesión fresca con pairing code
    const updated = { ...account, phone_number }
    baileysManager.startSession(updated, { usePairingCode: true }).catch(() => {})

    // Esperar código hasta 30s (WhatsApp puede tardar en responder)
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 500))
      const code = baileysManager.getPairingCode(account.instance_name)
      if (code) return { pairing_code: code }
      const status = baileysManager.getStatus(account.instance_name)
      // Si llegó a QR es que falló el código, devolver lo que hay
      if (status === 'qr') {
        return reply.code(400).send({ error: 'WhatsApp no aceptó el código de emparejamiento. Intenta con el método QR.' })
      }
      if (status === 'error') {
        const err = baileysManager.getError(account.instance_name)
        return reply.code(400).send({ error: err ?? 'Error al generar código' })
      }
    }
    return reply.code(504).send({ error: 'Tiempo de espera agotado. Intenta de nuevo.' })
  })

  // Reconectar sesión Baileys sin borrar credenciales (para cuando aparece "Sin conectar")
  fastify.post('/whatsapp/accounts/:id/reconnect', { onRequest: pre }, async (req, reply) => {
    const [account] = await sql`SELECT * FROM whatsapp_accounts WHERE id = ${req.params.id} AND client_id = ${req.user.sub} ${accountScope(req, 'whatsapp_accounts')}`
    if (!account) return reply.code(404).send({ error: 'Cuenta no encontrada' })
    if (account.provider !== 'baileys') return reply.code(400).send({ error: 'Solo para cuentas Baileys' })

    // Detener sesión actual sin borrar credenciales
    await baileysManager.stopSession(account.instance_name)
    // Reiniciar — si hay credenciales guardadas reconecta automáticamente sin QR
    baileysManager.startSession(account).catch(() => {})

    return { ok: true, message: 'Reconectando... espera unos segundos y verifica el estado.' }
  })

  // Desconectar y limpiar sesión Baileys (permite re-vincular)
  fastify.post('/whatsapp/accounts/:id/disconnect', { onRequest: pre }, async (req, reply) => {
    const [account] = await sql`SELECT * FROM whatsapp_accounts WHERE id = ${req.params.id} AND client_id = ${req.user.sub} ${accountScope(req, 'whatsapp_accounts')}`
    if (!account) return reply.code(404).send({ error: 'Cuenta no encontrada' })
    if (account.provider !== 'baileys') return reply.code(400).send({ error: 'Solo para cuentas Baileys' })

    await baileysManager.deleteSession(account.instance_name)
    // Reiniciar sesión limpia para generar nuevo QR
    baileysManager.startSession(account).catch(() => {})
    return { ok: true, message: 'Sesión cerrada. Escanea el nuevo QR para vincular.' }
  })

  // ── QR ───────────────────────────────────────────────────────────────────────

  fastify.get('/whatsapp/accounts/:id/qr', { onRequest: pre }, async (req, reply) => {
    const memberFilter = accountScope(req, 'whatsapp_accounts')

    const [account] = await sql`
      SELECT * FROM whatsapp_accounts
      WHERE id = ${req.params.id} AND client_id = ${req.user.sub} ${memberFilter}
    `
    if (!account) return reply.code(404).send({ error: 'Cuenta no encontrada' })

    if (account.provider === 'baileys') {
      const status      = baileysManager.getStatus(account.instance_name)
      const qrBase64    = baileysManager.getQr(account.instance_name)
      const pairingCode = baileysManager.getPairingCode(account.instance_name)

      if (status === 'connected') return { status: 'connected', is_connected: true }
      if (status === 'not_started') {
        baileysManager.startSession(account).catch(() => {})
        return { status: 'starting', is_connected: false, qrBase64: null }
      }
      return { status, is_connected: false, qrBase64, pairingCode }
    }

    // Evolution API
    const adapter = new EvolutionAdapter(account)
    const data    = await adapter.getQr()
    return { ...data, status: 'qr', provider: 'evolution' }
  })

  // Estado de conexión
  fastify.get('/whatsapp/accounts/:id/status', { onRequest: pre }, async (req, reply) => {
    const memberFilter = accountScope(req, 'whatsapp_accounts')

    const [account] = await sql`
      SELECT * FROM whatsapp_accounts
      WHERE id = ${req.params.id} AND client_id = ${req.user.sub} ${memberFilter}
    `
    if (!account) return reply.code(404).send({ error: 'Cuenta no encontrada' })

    if (account.provider === 'baileys') {
      const status    = baileysManager.getStatus(account.instance_name)
      const connected = status === 'connected'
      await sql`UPDATE whatsapp_accounts SET is_connected = ${connected} WHERE id = ${req.params.id}`
      return { status, is_connected: connected, provider: 'baileys' }
    }

    const adapter   = new EvolutionAdapter(account)
    const data      = await adapter.getStatus()
    const connected = data?.instance?.state === 'open'
    await sql`UPDATE whatsapp_accounts SET is_connected = ${connected} WHERE id = ${req.params.id}`
    return { ...data, is_connected: connected, provider: 'evolution' }
  })

  // Envío puntual
  fastify.post('/whatsapp/send', { onRequest: pre }, async (req, reply) => {
    const body = z.object({
      account_id:    z.string().uuid(),
      to:            z.string().min(1),
      body:          z.string().optional(),
      media_url:     z.string().url().optional(),
      media_type:    z.string().optional(),
      media_caption: z.string().optional(),
    }).parse(req.body)

    const [account] = await sql`
      SELECT * FROM whatsapp_accounts
      WHERE id = ${body.account_id} AND client_id = ${req.user.sub} AND is_active = true
        ${accountScope(req, 'whatsapp_accounts')}
    `
    if (!account) return reply.code(404).send({ error: 'Cuenta no encontrada' })

    let result
    if (account.provider === 'baileys') {
      result = await baileysManager.send(account.instance_name, body)
    } else {
      const adapter = new EvolutionAdapter(account)
      result = await adapter.send(body)
    }

    await sql`UPDATE whatsapp_accounts SET last_used_at = now() WHERE id = ${body.account_id}`
    return result
  })
}
