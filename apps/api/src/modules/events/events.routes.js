// SSE (Server-Sent Events): canal push del backend al frontend.
//
// El frontend abre `new EventSource('/api/v1/events?token=<jwt>')` una vez al
// montar el dashboard. Cuando el backend hace bus.emit(clientId, evento), todos
// los EventSource abiertos con ese clientId reciben "data: <json>\n\n".
//
// Auth: como EventSource nativo no permite headers personalizados, se acepta
// el token por query string. Para mayor seguridad a futuro: migrar a cookie
// httpOnly o usar event-source-polyfill.
import { bus } from '../../lib/eventBus.js'
import crypto from 'node:crypto'
import { sql } from '../../lib/db.js'
import { memberCanSeeConversation } from '../../lib/member-scope.js'

function sha256(text) { return crypto.createHash('sha256').update(text).digest('hex') }

// Resuelve { clientId, memberId } de un token (Bearer JWT o API key kubo_*).
// Devuelve null si el token es inválido.
async function resolverSesion(fastify, token) {
  if (!token) return null
  if (token.startsWith('kubo_')) {
    const hash = sha256(token)
    const [k] = await sql`
      SELECT ak.client_id
      FROM api_keys ak
      JOIN clients c ON c.id = ak.client_id
      WHERE ak.key_hash = ${hash} AND ak.is_active = true AND c.is_active = true
        AND ak.scope = 'full' -- la clave de integración (MSEG) no escucha eventos
    `
    return k?.client_id ? { clientId: k.client_id, memberId: null } : null
  }
  try {
    const payload = fastify.jwt.verify(token)
    if (payload?.typ === 'embed_codigo') return null // código del chat embebido: no es sesión
    return payload?.sub ? { clientId: payload.sub, memberId: payload.member_id ?? null } : null
  } catch {
    return null
  }
}

export default async function eventsRoutes(fastify) {
  fastify.get('/events', async (req, reply) => {
    const token = req.query?.token
    const sesion = await resolverSesion(fastify, token)
    const clientId = sesion?.clientId
    if (!clientId) {
      reply.code(401).send({ error: 'Token invalido o expirado' })
      return
    }

    // Headers SSE. writeHead sobre reply.raw se salta los headers que Fastify
    // tiene pendientes (CORS de @fastify/cors), así que se copian aquí; sin esto
    // el navegador bloquea el stream cuando web y API están en orígenes distintos.
    reply.raw.writeHead(200, {
      ...reply.getHeaders(),
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',  // desactiva buffering de nginx
    })
    // Mensaje inicial de bienvenida (sirve también para que el frontend confirme conexión)
    reply.raw.write(`: connected\n\n`)
    reply.raw.write(`event: ready\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`)

    // Suscripción al bus
    // Un ASESOR solo recibe eventos de conversaciones de sus números asignados
    // (antes recibía los mensajes de todo el cliente). Se cachea por conversación.
    const memberId = sesion.memberId
    const permitido = new Map()
    const puedeVer = async (convId) => {
      if (!memberId || !convId) return true
      // Se guarda la PROMESA (no el valor): dos eventos seguidos de la misma
      // conversación esperan la misma consulta y conservan su orden de llegada.
      if (!permitido.has(convId)) {
        permitido.set(convId, memberCanSeeConversation(clientId, memberId, convId).catch(() => false))
      }
      return permitido.get(convId)
    }

    const unsub = bus.subscribe(clientId, async (evento) => {
      try {
        const tipoEvt = evento?.type
        // Cambiaron los asesores de un número → lo cacheado ya no vale. Este aviso
        // no lleva datos del chat: solo pide recargar la lista.
        if (tipoEvt === 'account:members') permitido.clear()
        else if (!(await puedeVer(evento?.conversation_id))) return
        const tipo = evento?.type ?? 'message'
        reply.raw.write(`event: ${tipo}\n`)
        reply.raw.write(`data: ${JSON.stringify(evento)}\n\n`)
      } catch {}
    })

    // Heartbeat cada 25s (mantiene viva la conexión a través de proxies que
    // cierran sockets idle a los 30-60s; el comentario ":" no es evento, no
    // dispara nada en el cliente).
    const hb = setInterval(() => {
      try { reply.raw.write(`: ping\n\n`) }
      catch { clearInterval(hb) }
    }, 25000)

    // Cleanup al desconectar
    req.raw.on('close', () => {
      clearInterval(hb)
      unsub()
    })

    // Mantener la promesa abierta para que Fastify no cierre la respuesta.
    return new Promise(() => {})
  })

  // Endpoint diagnóstico (útil para verificar cuántos clientes están conectados)
  fastify.get('/events/stats', { onRequest: [fastify.authenticate] }, async (req) => {
    return {
      total: bus.size(),
      mine: bus.size(req.user.sub),
    }
  })
}
