import { z } from 'zod'
import { sql } from '../../lib/db.js'
import { canonicalPhone } from '../../lib/phone.js'
import { canjearCodigo, SESION_EMBED_TTL } from '../../lib/embed-codigos.js'

// Chat embebido (iframe dentro de otro sistema, p. ej. MCOB).
//
//   POST /embed/canje      { codigo }            → sesión del asesor (token de 8 h)
//   GET  /embed/contexto   ?canal&telefono       → números del asesor en ese canal
//                                                   y sus chats con ese teléfono
//
// El código lo emite POST /integracion/sesiones (servidor del otro sistema, con
// su API key de integración). La sesión que se entrega es la del ASESOR
// vinculado: ve y escribe solo en sus números, igual que si entrara al Inbox.

const CANALES = ['whatsapp', 'sms']
const TABLA_CUENTAS = { whatsapp: 'whatsapp_accounts', sms: 'sms_accounts' }
const TABLA_MIEMBROS = { whatsapp: 'whatsapp_account_members', sms: 'sms_account_members' }

export async function embedRoutes(fastify) {
  // Canje del código (público: el código ES la credencial, y sirve una sola vez).
  fastify.post('/embed/canje', async (req, reply) => {
    const { codigo } = z.object({ codigo: z.string().min(20).max(4000) }).parse(req.body ?? {})
    const datos = canjearCodigo(fastify, codigo)
    if (!datos) {
      return reply.code(401).send({ error: 'El enlace del chat venció o ya se usó. Vuelve a abrir la pestaña.' })
    }

    const [asesor] = await sql`
      SELECT m.id, m.name, m.email, m.role
        FROM client_members m
        JOIN clients c ON c.id = m.client_id
       WHERE m.id = ${datos.member_id} AND m.client_id = ${datos.sub}
         AND m.is_active = true AND c.is_active = true
    `
    if (!asesor) return reply.code(403).send({ error: 'El asesor está desactivado en el orquestador.' })

    const token = fastify.jwt.sign({
      sub:       datos.sub,
      email:     asesor.email,
      member_id: asesor.id,
      role:      asesor.role,
      is_admin:  false,
      embed:     true,
    }, { expiresIn: SESION_EMBED_TTL })

    return {
      token,
      canal:    datos.canal,
      telefono: datos.telefono ?? null,
      asesor:   { id: asesor.id, nombre: asesor.name },
    }
  })

  // Lo que necesita la vista embebida para un cliente: desde qué números puede
  // escribir el asesor y qué chats tiene ya con ese teléfono.
  fastify.get('/embed/contexto', { onRequest: [fastify.authenticate] }, async (req, reply) => {
    if (!req.user?.member_id) {
      return reply.code(403).send({ error: 'Solo disponible para la sesión de un asesor' })
    }
    const q = z.object({
      canal:    z.enum(CANALES, { errorMap: () => ({ message: 'El canal debe ser whatsapp o sms' }) }),
      telefono: z.string().trim().max(30).optional(),
    }).parse(req.query ?? {})

    let telefono = null
    if (q.telefono) {
      telefono = canonicalPhone(q.telefono)
      if (!/^\+\d{8,15}$/.test(telefono)) return reply.code(400).send({ error: 'El teléfono del cliente no es válido' })
    }

    const clientId = req.user.sub
    const memberId = req.user.member_id
    const tabla = TABLA_CUENTAS[q.canal]
    const miembros = TABLA_MIEMBROS[q.canal]
    const conectado = q.canal === 'whatsapp' ? sql`a.is_connected` : sql`true`

    const cuentas = await sql`
      SELECT a.id, a.name AS nombre, a.phone_number AS telefono, ${conectado} AS conectado,
             COALESCE(a.role, 'campaign') AS rol
        FROM ${sql(tabla)} a
        JOIN ${sql(miembros)} am ON am.account_id = a.id AND am.member_id = ${memberId}
       WHERE a.client_id = ${clientId} AND a.is_active = true
       ORDER BY (COALESCE(a.role, 'campaign') = 'advisor') DESC, a.name
    `

    const conversaciones = telefono && cuentas.length
      ? await sql`
          SELECT c.id, c.account_id, c.status, c.unread_count, c.last_message_at
            FROM conversations c
           WHERE c.client_id = ${clientId} AND c.channel = ${q.canal}
             AND c.contact_phone = ${telefono}
             AND c.account_id IN ${sql(cuentas.map(x => x.id))}
           ORDER BY c.last_message_at DESC NULLS LAST`
      : []

    const [asesor] = await sql`SELECT id, name FROM client_members WHERE id = ${memberId}`
    return {
      canal: q.canal,
      telefono,
      asesor: asesor ? { id: asesor.id, nombre: asesor.name } : null,
      cuentas,
      conversaciones,
    }
  })
}
