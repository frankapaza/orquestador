import crypto from 'node:crypto'

// Códigos de inicio del chat embebido (MCOB u otro sistema muestra el chat del
// orquestador dentro de un iframe).
//
//   1. El servidor del otro sistema pide un código con su API key de integración
//      (POST /integracion/sesiones). El código es un JWT corto (2 min) con
//      typ = 'embed_codigo'; la API key nunca llega al navegador.
//   2. El iframe abre /embed/<canal>?codigo=... y lo canjea UNA sola vez
//      (POST /embed/canje) por una sesión del asesor.
//
// Un código ya canjeado se recuerda hasta que vence, para que no se pueda volver
// a usar (p. ej. si alguien copia la URL del iframe). Basta con memoria: el API
// corre en un solo proceso y el código vive 2 minutos.

export const CODIGO_TTL_SEGUNDOS = 120
export const SESION_EMBED_TTL = '8h'

const usados = new Map() // jti → vence (ms)

function limpiar() {
  const ahora = Date.now()
  for (const [jti, vence] of usados) if (vence <= ahora) usados.delete(jti)
}

export function firmarCodigo(fastify, datos) {
  return fastify.jwt.sign(
    { ...datos, typ: 'embed_codigo', jti: crypto.randomUUID() },
    { expiresIn: CODIGO_TTL_SEGUNDOS },
  )
}

// Devuelve el contenido del código o null si es inválido, venció o ya se usó.
export function canjearCodigo(fastify, codigo) {
  let datos
  try {
    datos = fastify.jwt.verify(codigo)
  } catch {
    return null
  }
  if (datos?.typ !== 'embed_codigo' || !datos.jti) return null
  limpiar()
  if (usados.has(datos.jti)) return null
  usados.set(datos.jti, (datos.exp ?? 0) * 1000 || Date.now() + CODIGO_TTL_SEGUNDOS * 1000)
  return datos
}
