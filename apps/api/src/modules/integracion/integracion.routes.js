import { z } from 'zod'
import { sql } from '../../lib/db.js'
import { env } from '../../config/env.js'
import { canonicalPhone } from '../../lib/phone.js'
import { firmarCodigo, CODIGO_TTL_SEGUNDOS } from '../../lib/embed-codigos.js'

// Integración con otros sistemas (por ejemplo, el módulo de seguridad de Kubo).
//
// El otro sistema llama a estas rutas desde su servidor con una API key de tipo
// 'integracion' (Configuración → API Keys → "Integración").
//
//   GET    /integracion/estado                              → "Probar conexión": a qué empresa pertenece la clave
//   GET    /integracion/asesores?canal=whatsapp|sms         → asesores con sus números DE ESE CANAL
//   GET    /integracion/vinculos/:canal/:usuarioExterno     → a qué asesor está vinculado un usuario externo
//   PUT    /integracion/vinculos/:canal/:usuarioExterno     → vincular (o cambiar) su asesor
//   DELETE /integracion/vinculos/:canal/:usuarioExterno     → desvincular
//   POST   /integracion/sesiones                            → código para abrir el chat embebido
//   GET    /integracion/mensajes/:id?canal&usuario_externo_id → mensaje que envió su asesor (para registrarlo allá)
//   GET    /integracion/pendientes?canal&usuario_externo_id    → chats con mensajes sin leer de su asesor (campana)
//
// El vínculo es POR CANAL: un usuario externo puede tener un asesor para WhatsApp
// y otro para SMS. Los ACCESOS (qué números atiende cada asesor) se dan siempre
// aquí, en el orquestador; el otro sistema nunca escribe números ni contraseñas.
//
// También aceptan el token del administrador (JWT sin member_id) y una API key
// completa, para poder probarlas. Un asesor no puede usarlas.

const CANALES = ['whatsapp', 'sms']

const opciones = (fastify) => ({
  onRequest: [fastify.authenticate, soloEmpresa],
  config: { integracion: true },
})

async function soloEmpresa(req, reply) {
  if (req.user?.member_id) {
    return reply.code(403).send({ error: 'Solo el administrador o la integración pueden usar estas rutas' })
  }
}

const canalSchema = z.enum(CANALES, { errorMap: () => ({ message: 'El canal debe ser whatsapp o sms' }) })

const vinculoParams = z.object({
  canal: canalSchema,
  usuarioExterno: z.coerce.number({ invalid_type_error: 'El id del usuario externo debe ser un número' })
    .int().positive('El id del usuario externo debe ser un número positivo'),
})

// Números asignados a cada asesor en UN canal, agrupados por asesor.
async function numerosPorAsesor(clientId, canal, memberIds) {
  if (!memberIds.length) return new Map()
  const filas = canal === 'whatsapp'
    ? await sql`
        SELECT am.member_id, wa.id, wa.name, wa.phone_number, wa.is_connected AS conectado
          FROM whatsapp_account_members am
          JOIN whatsapp_accounts wa ON wa.id = am.account_id
         WHERE wa.client_id = ${clientId} AND wa.is_active = true AND am.member_id IN ${sql(memberIds)}
         ORDER BY wa.name`
    : await sql`
        SELECT am.member_id, sa.id, sa.name, sa.phone_number, true AS conectado
          FROM sms_account_members am
          JOIN sms_accounts sa ON sa.id = am.account_id
         WHERE sa.client_id = ${clientId} AND sa.is_active = true AND am.member_id IN ${sql(memberIds)}
         ORDER BY sa.name`
  const mapa = new Map()
  for (const f of filas) {
    if (!mapa.has(f.member_id)) mapa.set(f.member_id, [])
    mapa.get(f.member_id).push({
      id: f.id, canal, nombre: f.name, telefono: f.phone_number, conectado: !!f.conectado,
    })
  }
  return mapa
}

function asesorDto(m, numeros) {
  return {
    id:                 m.id,
    nombre:             m.name,
    usuario:            m.username,
    rol:                m.role,
    activo:             !!m.is_active,
    usuario_externo_id: m.usuario_externo_id ?? null,
    usuario_externo:    m.usuario_externo ?? null,
    vinculado_at:       m.vinculado_at ?? null,
    numeros:            numeros ?? [],
  }
}

// Asesor + su vínculo en el canal (si tiene).
async function asesorConVinculo(clientId, canal, memberId) {
  const [m] = await sql`
    SELECT cm.id, cm.name, cm.username, cm.role, cm.is_active,
           iv.usuario_externo_id, iv.usuario_externo, iv.updated_at AS vinculado_at
      FROM client_members cm
      LEFT JOIN integracion_vinculos iv
        ON iv.member_id = cm.id AND iv.client_id = cm.client_id AND iv.canal = ${canal}
     WHERE cm.id = ${memberId} AND cm.client_id = ${clientId}
  `
  if (!m) return null
  const numeros = await numerosPorAsesor(clientId, canal, [m.id])
  return asesorDto(m, numeros.get(m.id))
}

export async function integracionRoutes(fastify) {
  const opts = opciones(fastify)

  // "Probar conexión".
  fastify.get('/integracion/estado', opts, async (req) => {
    const [c] = await sql`SELECT name FROM clients WHERE id = ${req.user.sub}`
    const [{ total }] = await sql`
      SELECT count(*)::int AS total FROM client_members WHERE client_id = ${req.user.sub} AND is_active = true
    `
    return { conectado: true, empresa: c?.name ?? null, asesores_activos: total }
  })

  // Asesores activos con sus números del canal pedido (para el combo del otro sistema).
  fastify.get('/integracion/asesores', opts, async (req) => {
    const { canal } = z.object({ canal: canalSchema.default('whatsapp') }).parse(req.query ?? {})
    const miembros = await sql`
      SELECT cm.id, cm.name, cm.username, cm.role, cm.is_active,
             iv.usuario_externo_id, iv.usuario_externo, iv.updated_at AS vinculado_at
        FROM client_members cm
        LEFT JOIN integracion_vinculos iv
          ON iv.member_id = cm.id AND iv.client_id = cm.client_id AND iv.canal = ${canal}
       WHERE cm.client_id = ${req.user.sub} AND cm.is_active = true
       ORDER BY lower(cm.name)
    `
    const numeros = await numerosPorAsesor(req.user.sub, canal, miembros.map(m => m.id))
    return miembros.map(m => asesorDto(m, numeros.get(m.id)))
  })

  // Asesor vinculado a un usuario externo en un canal (o vinculado: false).
  fastify.get('/integracion/vinculos/:canal/:usuarioExterno', opts, async (req) => {
    const { canal, usuarioExterno } = vinculoParams.parse(req.params)
    const [v] = await sql`
      SELECT member_id FROM integracion_vinculos
       WHERE client_id = ${req.user.sub} AND canal = ${canal} AND usuario_externo_id = ${usuarioExterno}
    `
    if (!v) return { vinculado: false, asesor: null }
    return { vinculado: true, asesor: await asesorConVinculo(req.user.sub, canal, v.member_id) }
  })

  // Vincular un usuario externo con un asesor en un canal. Si el usuario ya tenía
  // otro asesor en ese canal, se cambia (es "editar" en el otro sistema). Si el
  // asesor ya es de OTRO usuario en ese canal, se rechaza: primero hay que desvincularlo.
  fastify.put('/integracion/vinculos/:canal/:usuarioExterno', opts, async (req, reply) => {
    const { canal, usuarioExterno } = vinculoParams.parse(req.params)
    const body = z.object({
      asesor_id:       z.string().uuid('Asesor inválido'),
      usuario_externo: z.string().trim().min(1, 'Falta el login del usuario externo').max(100),
    }).parse(req.body)

    const resultado = await sql.begin(async tx => {
      const [asesor] = await tx`
        SELECT id, name, is_active FROM client_members
         WHERE id = ${body.asesor_id} AND client_id = ${req.user.sub}
         FOR UPDATE
      `
      if (!asesor) return { code: 404, error: 'El asesor no existe en esta empresa' }
      if (!asesor.is_active) return { code: 400, error: `El asesor ${asesor.name} está desactivado en el orquestador` }

      const [ocupado] = await tx`
        SELECT usuario_externo_id, usuario_externo FROM integracion_vinculos
         WHERE client_id = ${req.user.sub} AND canal = ${canal} AND member_id = ${asesor.id}
           AND usuario_externo_id <> ${usuarioExterno}
      `
      if (ocupado) {
        return {
          code: 409,
          error: `El asesor ${asesor.name} ya está vinculado al usuario ${ocupado.usuario_externo}. Desvincúlalo primero.`,
        }
      }

      await tx`
        INSERT INTO integracion_vinculos (client_id, canal, usuario_externo_id, usuario_externo, member_id)
        VALUES (${req.user.sub}, ${canal}, ${usuarioExterno}, ${body.usuario_externo}, ${asesor.id})
        ON CONFLICT (client_id, canal, usuario_externo_id)
        DO UPDATE SET member_id = EXCLUDED.member_id, usuario_externo = EXCLUDED.usuario_externo, updated_at = now()
      `
      return { memberId: asesor.id }
    })

    if (resultado.error) return reply.code(resultado.code).send({ error: resultado.error })
    return { vinculado: true, asesor: await asesorConVinculo(req.user.sub, canal, resultado.memberId) }
  })

  // Chat embebido: código de un solo uso (2 min) para abrir el chat del asesor
  // vinculado a un usuario externo dentro de un iframe del otro sistema.
  // El servidor del otro sistema lo pide con su API key y solo pasa el código
  // al navegador: /embed/<canal>?codigo=...
  fastify.post('/integracion/sesiones', opts, async (req, reply) => {
    const body = z.object({
      canal:              canalSchema,
      usuario_externo_id: z.coerce.number({ invalid_type_error: 'El id del usuario externo debe ser un número' })
        .int().positive('El id del usuario externo debe ser un número positivo'),
      telefono:           z.string().trim().max(30).optional(),
    }).parse(req.body ?? {})

    let telefono = null
    if (body.telefono) {
      telefono = canonicalPhone(body.telefono)
      if (!/^\+\d{8,15}$/.test(telefono)) return reply.code(400).send({ error: 'El teléfono del cliente no es válido' })
    }

    const [asesor] = await sql`
      SELECT cm.id, cm.name, cm.email, cm.role, cm.is_active
        FROM integracion_vinculos iv
        JOIN client_members cm ON cm.id = iv.member_id
       WHERE iv.client_id = ${req.user.sub} AND iv.canal = ${body.canal}
         AND iv.usuario_externo_id = ${body.usuario_externo_id}
    `
    if (!asesor) {
      return reply.code(404).send({
        error: `El usuario no está vinculado a un asesor del orquestador para ${body.canal === 'sms' ? 'SMS' : 'WhatsApp'}.`,
      })
    }
    if (!asesor.is_active) {
      return reply.code(400).send({ error: `El asesor ${asesor.name} está desactivado en el orquestador` })
    }

    const codigo = firmarCodigo(fastify, {
      sub: req.user.sub, member_id: asesor.id, canal: body.canal, telefono,
    })
    const ruta = `/embed/${body.canal}?codigo=${encodeURIComponent(codigo)}`
    return {
      codigo,
      expira_en: CODIGO_TTL_SEGUNDOS,
      ruta,
      url: env.WEB_URL ? env.WEB_URL + ruta : null,
      asesor: { id: asesor.id, nombre: asesor.name },
    }
  })

  // Un mensaje que el asesor vinculado envió desde el chat embebido. El otro
  // sistema lo pide para registrarlo de su lado (MCOB lo guarda como gestión del
  // cliente): así no tiene que creerle al navegador qué se envió ni a quién.
  // Solo devuelve mensajes SALIENTES de ese canal enviados por el asesor
  // vinculado a ese usuario externo; cualquier otro caso responde 404.
  fastify.get('/integracion/mensajes/:id', opts, async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid('El id del mensaje no es válido') }).parse(req.params)
    const q = z.object({
      canal:              canalSchema,
      usuario_externo_id: z.coerce.number({ invalid_type_error: 'El id del usuario externo debe ser un número' })
        .int().positive('El id del usuario externo debe ser un número positivo'),
    }).parse(req.query ?? {})

    const [m] = await sql`
      SELECT m.id, m.channel, m.body, m.media_type, m.media_caption, m.status,
             COALESCE(m.sent_at, m.created_at) AS enviado_at, c.contact_phone
        FROM messages m
        JOIN conversations c ON c.id = m.conversation_id
        JOIN integracion_vinculos iv
          ON iv.client_id = m.client_id AND iv.canal = m.channel
         AND iv.usuario_externo_id = ${q.usuario_externo_id}
         AND iv.member_id = m.sent_by_member_id
       WHERE m.id = ${id} AND m.client_id = ${req.user.sub}
         AND m.channel = ${q.canal} AND m.direction = 'outbound'
    `
    if (!m) return reply.code(404).send({ error: 'El mensaje no existe o no lo envió el asesor vinculado a este usuario.' })

    return {
      id:           m.id,
      canal:        m.channel,
      telefono:     m.contact_phone,
      texto:        m.body ?? m.media_caption ?? null,
      tipo_adjunto: m.media_type ?? null,
      estado:       m.status,
      enviado_at:   m.enviado_at,
    }
  })

  // Chats con mensajes SIN LEER del asesor vinculado a un usuario externo (la
  // campana de MCOB). Mismo criterio que su Inbox: chats de sus números que están
  // a su cargo o "Sin asignar" (los que tomó otro asesor no le avisan). Se limpian
  // solos cuando el asesor abre el chat (unread_count vuelve a 0).
  // Si el usuario no está vinculado responde vinculado: false (no es un error:
  // el otro sistema pregunta cada cierto tiempo).
  fastify.get('/integracion/pendientes', opts, async (req) => {
    const q = z.object({
      canal:              canalSchema,
      usuario_externo_id: z.coerce.number({ invalid_type_error: 'El id del usuario externo debe ser un número' })
        .int().positive('El id del usuario externo debe ser un número positivo'),
    }).parse(req.query ?? {})

    const vacio = { canal: q.canal, vinculado: false, total_chats: 0, total_mensajes: 0, chats: [] }
    const [asesor] = await sql`
      SELECT cm.id, cm.is_active
        FROM integracion_vinculos iv
        JOIN client_members cm ON cm.id = iv.member_id
       WHERE iv.client_id = ${req.user.sub} AND iv.canal = ${q.canal}
         AND iv.usuario_externo_id = ${q.usuario_externo_id}
    `
    if (!asesor || !asesor.is_active) return vacio

    // Lista cerrada: el nombre de la tabla nunca sale del request.
    const cuentas  = q.canal === 'sms' ? 'sms_accounts' : 'whatsapp_accounts'
    const miembros = q.canal === 'sms' ? 'sms_account_members' : 'whatsapp_account_members'

    const filas = await sql`
      SELECT c.id, c.contact_phone, c.contact_name, c.unread_count, c.last_message_at,
             a.name AS numero_nombre, a.phone_number AS numero_telefono,
             u.body, u.media_type, u.media_caption, u.created_at AS ultimo_at,
             count(*) OVER ()::int                  AS total_chats,
             sum(c.unread_count) OVER ()::int       AS total_mensajes
        FROM conversations c
        JOIN ${sql(cuentas)} a   ON a.id = c.account_id AND a.client_id = c.client_id AND a.is_active = true
        JOIN ${sql(miembros)} am ON am.account_id = a.id AND am.member_id = ${asesor.id}
        LEFT JOIN LATERAL (
          SELECT body, media_type, media_caption, created_at
            FROM messages
           WHERE conversation_id = c.id AND direction = 'inbound'
           ORDER BY created_at DESC
           LIMIT 1
        ) u ON true
       WHERE c.client_id = ${req.user.sub} AND c.channel = ${q.canal}
         AND c.unread_count > 0 AND NOT c.is_group
         AND (c.assigned_member_id IS NULL OR c.assigned_member_id = ${asesor.id})
       ORDER BY c.last_message_at DESC NULLS LAST
       LIMIT 50
    `

    const vistaPrevia = (f) => {
      const texto = (f.body ?? f.media_caption ?? '').trim()
      if (texto) return texto.length > 120 ? texto.slice(0, 117) + '...' : texto
      return f.media_type ? `[${f.media_type}]` : ''
    }

    return {
      canal:          q.canal,
      vinculado:      true,
      total_chats:    filas[0]?.total_chats ?? 0,
      total_mensajes: filas[0]?.total_mensajes ?? 0,
      chats: filas.map(f => ({
        conversacion_id: f.id,
        telefono:        f.contact_phone,
        nombre:          f.contact_name ?? null,
        sin_leer:        f.unread_count,
        ultimo_at:       f.ultimo_at ?? f.last_message_at,
        ultimo_texto:    vistaPrevia(f),
        numero:          { nombre: f.numero_nombre, telefono: f.numero_telefono },
      })),
    }
  })

  // Desvincular (idempotente: si no estaba vinculado, igual responde ok).
  fastify.delete('/integracion/vinculos/:canal/:usuarioExterno', opts, async (req) => {
    const { canal, usuarioExterno } = vinculoParams.parse(req.params)
    const filas = await sql`
      DELETE FROM integracion_vinculos
       WHERE client_id = ${req.user.sub} AND canal = ${canal} AND usuario_externo_id = ${usuarioExterno}
      RETURNING member_id
    `
    return { desvinculado: filas.length > 0 }
  })
}
