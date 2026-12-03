import { sql } from './db.js'

// Usuario de inicio de sesión: 3–30 caracteres, minúsculas, números, punto,
// guion y guion bajo. Se guarda en minúsculas.
export const USERNAME_RE = /^[a-z0-9._-]{3,30}$/
export const USERNAME_MSG = 'El usuario debe tener de 3 a 30 caracteres: letras minúsculas, números, punto, guion o guion bajo (sin espacios ni @)'

export function normalizarUsername(u) {
  return String(u ?? '').trim().toLowerCase()
}

// ¿Lo usa ya alguien (administrador o asesor)? Se puede excluir el propio registro
// al editar.
export async function usernameEnUso(username, { exceptClientId = null, exceptMemberId = null } = {}) {
  const u = normalizarUsername(username)
  const [c] = await sql`
    SELECT 1 FROM clients WHERE lower(username) = ${u}
      ${exceptClientId ? sql`AND id <> ${exceptClientId}` : sql``} LIMIT 1`
  if (c) return true
  const [m] = await sql`
    SELECT 1 FROM client_members WHERE lower(username) = ${u}
      ${exceptMemberId ? sql`AND id <> ${exceptMemberId}` : sql``} LIMIT 1`
  return !!m
}

// Usuario libre a partir del correo (jose@x.com → jose, jose2, …). Para altas que
// no traen usuario (p. ej. /auth/register).
export async function usernameDesdeEmail(email) {
  let base = normalizarUsername(String(email ?? '').split('@')[0]).replace(/[^a-z0-9._-]/g, '').slice(0, 26)
  if (base.length < 3) base = 'usuario'
  let cand = base
  for (let n = 2; await usernameEnUso(cand); n++) cand = `${base}${n}`
  return cand
}
