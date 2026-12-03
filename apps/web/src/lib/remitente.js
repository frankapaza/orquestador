// Quién envió un mensaje saliente, según su origen (messages.sent_via).
// Solo presentación: el origen lo decide y guarda el backend.
//   tipo   → member | admin | api | device | assistant | campaign
//   nombre → lo que se muestra (nombre de la persona o del origen)
//   rol    → texto secundario al lado del nombre (Asesor, Administrador…)
//   texto  → versión en una línea (ficha 360)
//   clave  → para agrupar mensajes seguidos del mismo remitente
const ORIGENES = {
  api:       { nombre: 'Sistema externo',  rol: 'API' },
  device:    { nombre: 'Desde el celular', rol: null },
  assistant: { nombre: 'Asistente IA',     rol: 'Respuesta automática' },
  campaign:  { nombre: 'Campaña',          rol: null },
}

// Devuelve { tipo, nombre, rol, texto, clave } o null si no se sabe (mensajes antiguos).
export function remitenteMensaje(msg) {
  if (!msg || msg.direction !== 'outbound') return null
  let r = null
  if (msg.sent_via === 'admin') {
    r = { tipo: 'admin', nombre: msg.sent_by_name ?? 'Administrador', rol: 'Administrador' }
  } else if (msg.sent_by_name) {
    r = { tipo: 'member', nombre: msg.sent_by_name, rol: 'Asesor' }
  } else if (ORIGENES[msg.sent_via]) {
    r = { tipo: msg.sent_via, ...ORIGENES[msg.sent_via] }
  }
  if (!r) return null
  r.texto = r.tipo === 'admin' ? `${r.nombre} · Administrador` : r.nombre
  r.clave = `${r.tipo}:${msg.sent_by_member_id ?? ''}`
  return r
}

// ¿Lo envió quien está mirando? Asesor: sus mensajes. Administrador: los
// enviados como administrador.
export function esMensajeMio(msg, myMemberId) {
  if (!msg || msg.direction !== 'outbound') return false
  return myMemberId ? msg.sent_by_member_id === myMemberId : msg.sent_via === 'admin'
}
