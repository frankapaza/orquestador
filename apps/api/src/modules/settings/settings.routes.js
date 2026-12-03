import { z } from 'zod'
import bcrypt from 'bcryptjs'
import crypto from 'node:crypto'
import { sql } from '../../lib/db.js'
import { accountScope } from '../../lib/member-scope.js'
import { USERNAME_RE, USERNAME_MSG, normalizarUsername, usernameEnUso } from '../../lib/username.js'

const ROLES = ['owner', 'asesor', 'editor', 'viewer']

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex')
}

function generateApiKey() {
  const rand = crypto.randomBytes(30).toString('base64url').slice(0, 40)
  return `kubo_${rand}`
}

function maskKey(prefix) {
  return `${prefix}••••••••`
}

export async function settingsRoutes(fastify) {
  const auth = { onRequest: [fastify.authenticate] }

  // ── PERFIL ────────────────────────────────────────────────────────────────

  fastify.patch('/settings/profile', auth, async (req, reply) => {
    // Es el perfil del administrador (tabla clients); un asesor no puede cambiarlo.
    if (req.user.member_id) return reply.code(403).send({ error: 'Solo el administrador puede editar este perfil' })
    const body = z.object({
      name:     z.string().min(2).optional(),
      email:    z.string().email().optional(),
      username: z.string().optional(),
    }).parse(req.body)

    let username = null
    if (body.username !== undefined) {
      username = normalizarUsername(body.username)
      if (!USERNAME_RE.test(username)) return reply.code(400).send({ error: USERNAME_MSG })
      if (await usernameEnUso(username, { exceptClientId: req.user.sub })) return reply.code(409).send({ error: 'Ese usuario ya está en uso' })
    }

    if (body.email) {
      const [conflict] = await sql`SELECT id FROM clients WHERE email = ${body.email} AND id != ${req.user.sub}`
      if (conflict) return reply.code(409).send({ error: 'Email ya en uso' })
    }

    const [client] = await sql`
      UPDATE clients
      SET name  = COALESCE(${body.name  ?? null}, name),
          email = COALESCE(${body.email ?? null}, email),
          username = COALESCE(${username}, username),
          updated_at = now()
      WHERE id = ${req.user.sub}
      RETURNING id, name, email, username, plan, is_admin, created_at
    `
    return client
  })

  fastify.patch('/settings/password', auth, async (req, reply) => {
    const body = z.object({
      current_password: z.string().min(1),
      new_password:     z.string().min(8),
    }).parse(req.body)

    // Cada uno cambia SU contraseña: el asesor la suya (client_members), el
    // administrador la de la cuenta (clients).
    const memberId = req.user.member_id
    const [row] = memberId
      ? await sql`SELECT password FROM client_members WHERE id = ${memberId} AND client_id = ${req.user.sub}`
      : await sql`SELECT password FROM clients WHERE id = ${req.user.sub}`
    if (!row) return reply.code(404).send({ error: 'Usuario no encontrado' })
    const valid = await bcrypt.compare(body.current_password, row.password)
    if (!valid) return reply.code(400).send({ error: 'Contraseña actual incorrecta' })

    const hashed = await bcrypt.hash(body.new_password, 10)
    if (memberId) await sql`UPDATE client_members SET password = ${hashed} WHERE id = ${memberId}`
    else          await sql`UPDATE clients SET password = ${hashed}, updated_at = now() WHERE id = ${req.user.sub}`
    return { ok: true }
  })

  // ── CANALES ASIGNADOS AL ASESOR LOGUEADO ─────────────────────────────────

  fastify.get('/settings/my-channels', auth, async (req) => {
    const clientId = req.user.sub

    const [waAccount] = req.user.member_id ? await sql`
      SELECT id, name, phone_number, instance_name, provider,
             is_connected, role, daily_limit, sent_today,
             active_hours_start, active_hours_end
      FROM whatsapp_accounts
      WHERE client_id = ${clientId} ${accountScope(req, 'whatsapp_accounts')} AND is_active = true
      ORDER BY created_at
      LIMIT 1
    ` : []

    const [smsAccount] = req.user.member_id ? await sql`
      SELECT id, name, phone_number, gateway_url,
             is_online, daily_limit, sent_today,
             active_hours_start, active_hours_end
      FROM sms_accounts
      WHERE client_id = ${clientId} ${accountScope(req, 'sms_accounts')} AND is_active = true
      ORDER BY created_at
      LIMIT 1
    ` : []

    const [emailAccount] = req.user.member_id ? await sql`
      SELECT ea.id, ea.email, ea.smtp_host, ea.smtp_port, ea.use_tls,
             ea.daily_limit, ea.sent_today, ea.is_active,
             d.domain
      FROM email_accounts ea
      JOIN domains d ON d.id = ea.domain_id
      WHERE ea.client_id = ${clientId} AND ea.assigned_member_id = ${req.user.member_id} AND ea.is_active = true
      LIMIT 1
    ` : []

    return {
      whatsapp: waAccount  ?? null,
      sms:      smsAccount ?? null,
      email:    emailAccount ?? null,
    }
  })

  // ── EQUIPO ────────────────────────────────────────────────────────────────

  fastify.get('/settings/team', auth, async (req) => {
    const members = await sql`
      SELECT id, name, email, username, role, is_active, created_at,
             -- Vínculos con usuarios de sistemas integrados (por canal), ver migración 042.
             (SELECT coalesce(json_agg(json_build_object('canal', iv.canal, 'usuario', iv.usuario_externo) ORDER BY iv.canal), '[]')
                FROM integracion_vinculos iv WHERE iv.member_id = client_members.id) AS vinculos
      FROM client_members
      WHERE client_id = ${req.user.sub}
      ORDER BY created_at ASC
    `
    // Incluir el dueño al inicio
    const [owner] = await sql`SELECT id, name, email, username FROM clients WHERE id = ${req.user.sub}`
    return [
      { ...owner, role: 'owner', is_active: true, is_owner: true },
      ...members,
    ]
  })

  fastify.post('/settings/team', auth, async (req, reply) => {
    if (req.user.member_id) return reply.code(403).send({ error: 'Solo el administrador gestiona el equipo' })
    const body = z.object({
      name:     z.string().min(2),
      email:    z.string().email(),
      username: z.string(),
      password: z.string().min(8),
      role:     z.enum(['asesor', 'editor', 'viewer']).default('asesor'),
    }).parse(req.body)

    const username = normalizarUsername(body.username)
    if (!USERNAME_RE.test(username)) return reply.code(400).send({ error: USERNAME_MSG })
    if (await usernameEnUso(username)) return reply.code(409).send({ error: 'Ese usuario ya está en uso' })

    // Verificar que el email no exista en clientes ni en miembros
    const [clientConflict] = await sql`SELECT id FROM clients WHERE email = ${body.email}`
    if (clientConflict) return reply.code(409).send({ error: 'Email ya registrado como cliente' })

    const [memberConflict] = await sql`SELECT id FROM client_members WHERE email = ${body.email}`
    if (memberConflict) return reply.code(409).send({ error: 'Email ya registrado como miembro' })

    const hashed = await bcrypt.hash(body.password, 10)
    const [member] = await sql`
      INSERT INTO client_members (client_id, name, email, username, password, role)
      VALUES (${req.user.sub}, ${body.name}, ${body.email}, ${username}, ${hashed}, ${body.role})
      RETURNING id, name, email, username, role, is_active, created_at
    `
    return reply.code(201).send(member)
  })

  fastify.patch('/settings/team/:id', auth, async (req, reply) => {
    if (req.user.member_id) return reply.code(403).send({ error: 'Solo el administrador gestiona el equipo' })
    const body = z.object({
      role:      z.enum(['asesor', 'editor', 'viewer']).optional(),
      is_active: z.boolean().optional(),
      username:  z.string().optional(),
    }).parse(req.body)

    let username = null
    if (body.username !== undefined) {
      username = normalizarUsername(body.username)
      if (!USERNAME_RE.test(username)) return reply.code(400).send({ error: USERNAME_MSG })
      if (await usernameEnUso(username, { exceptMemberId: req.params.id })) return reply.code(409).send({ error: 'Ese usuario ya está en uso' })
    }

    const [member] = await sql`
      UPDATE client_members
      SET role      = COALESCE(${body.role ?? null}, role),
          is_active = COALESCE(${body.is_active ?? null}, is_active),
          username  = COALESCE(${username}, username)
      WHERE id = ${req.params.id} AND client_id = ${req.user.sub}
      RETURNING id, name, email, username, role, is_active
    `
    if (!member) return reply.code(404).send({ error: 'Miembro no encontrado' })
    return member
  })

  fastify.delete('/settings/team/:id', auth, async (req, reply) => {
    if (req.user.member_id) return reply.code(403).send({ error: 'Solo el administrador gestiona el equipo' })
    const [member] = await sql`
      DELETE FROM client_members WHERE id = ${req.params.id} AND client_id = ${req.user.sub}
      RETURNING id
    `
    if (!member) return reply.code(404).send({ error: 'Miembro no encontrado' })
    return { deleted: true }
  })

  // ── PROXIES (anti-baneo) ────────────────────────────────────────────────────
  // Proveedores habilitados + configuración de proxy por celular Baileys.

  fastify.get('/settings/proxies', auth, async (req, reply) => {
    if (req.user.member_id) return reply.code(403).send({ error: 'Solo el administrador' })
    const [c] = await sql`
      SELECT proxy_iproxy_enabled, proxy_proxidize_enabled FROM clients WHERE id = ${req.user.sub}
    `
    const accounts = await sql`
      SELECT id, name, phone_number, proxy_provider, proxy_url, is_connected
      FROM whatsapp_accounts
      WHERE client_id = ${req.user.sub} AND provider = 'baileys'
      ORDER BY created_at DESC
    `
    return {
      iproxy_enabled:    !!c?.proxy_iproxy_enabled,
      proxidize_enabled: !!c?.proxy_proxidize_enabled,
      accounts,
    }
  })

  fastify.put('/settings/proxies', auth, async (req, reply) => {
    if (req.user.member_id) return reply.code(403).send({ error: 'Solo el administrador' })
    const body = z.object({
      iproxy_enabled:    z.boolean().optional(),
      proxidize_enabled: z.boolean().optional(),
    }).parse(req.body)

    const [c] = await sql`
      UPDATE clients SET
        proxy_iproxy_enabled    = COALESCE(${body.iproxy_enabled    ?? null}, proxy_iproxy_enabled),
        proxy_proxidize_enabled = COALESCE(${body.proxidize_enabled ?? null}, proxy_proxidize_enabled),
        updated_at = now()
      WHERE id = ${req.user.sub}
      RETURNING proxy_iproxy_enabled, proxy_proxidize_enabled
    `
    return { iproxy_enabled: !!c.proxy_iproxy_enabled, proxidize_enabled: !!c.proxy_proxidize_enabled }
  })

  // ── API KEYS ──────────────────────────────────────────────────────────────

  // Tipos de API key: 'full' (toda la API) o 'integracion' (solo MSEG, ver
  // migración 042 y modules/integracion). Las API keys son cosa del administrador.
  const soloAdmin = (req, reply) => {
    if (req.user.member_id) { reply.code(403).send({ error: 'Solo el administrador puede gestionar las API keys' }); return false }
    return true
  }

  fastify.get('/settings/api-keys', auth, async (req, reply) => {
    if (!soloAdmin(req, reply)) return
    return sql`
      SELECT id, name, key_prefix, scope, last_used_at, is_active, created_at
      FROM api_keys
      WHERE client_id = ${req.user.sub}
      ORDER BY created_at DESC
    `
  })

  fastify.post('/settings/api-keys', auth, async (req, reply) => {
    if (!soloAdmin(req, reply)) return
    const body = z.object({
      name:  z.string().trim().min(2, 'El nombre debe tener al menos 2 caracteres').max(100),
      scope: z.enum(['full', 'integracion']).default('full'),
    }).parse(req.body)

    const rawKey    = generateApiKey()
    const keyHash   = sha256(rawKey)
    const keyPrefix = rawKey.slice(0, 13) // "kubo_" + 8 chars

    const [apiKey] = await sql`
      INSERT INTO api_keys (client_id, name, key_hash, key_prefix, scope)
      VALUES (${req.user.sub}, ${body.name}, ${keyHash}, ${keyPrefix}, ${body.scope})
      RETURNING id, name, key_prefix, scope, created_at
    `

    // Devolver la clave completa UNA SOLA VEZ
    return reply.code(201).send({ ...apiKey, raw_key: rawKey })
  })

  fastify.delete('/settings/api-keys/:id', auth, async (req, reply) => {
    if (!soloAdmin(req, reply)) return
    const [key] = await sql`
      DELETE FROM api_keys WHERE id = ${req.params.id} AND client_id = ${req.user.sub}
      RETURNING id
    `
    if (!key) return reply.code(404).send({ error: 'API Key no encontrada' })
    return { deleted: true }
  })
}
