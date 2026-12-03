import { sql } from './db.js'
import { bus } from './eventBus.js'

// Alcance de un ASESOR (token con member_id): solo ve y opera los números
// (WhatsApp/SMS) que tiene asignados y sus conversaciones. Un número puede estar
// asignado a VARIOS asesores (tablas *_account_members, migración 038).
// Cada conversación puede tener un asesor a cargo (conversations.assigned_member_id,
// migración 039). Es solo INFORMATIVO ("Ana tomó el chat"): todos los asesores del
// número ven todos sus chats y pueden escribir en cualquiera. El dueño de la cuenta
// (sin member_id) ve todo lo de su client_id.

// Tabla de asignaciones por tabla de cuentas. Lista cerrada: nunca se arma el
// nombre de una tabla con datos del request.
const MEMBERS_TABLE = {
  whatsapp_accounts: 'whatsapp_account_members',
  sms_accounts:      'sms_account_members',
}

function membersTable(table) {
  const t = MEMBERS_TABLE[table]
  if (!t) throw new Error(`member-scope: tabla de cuentas no soportada: ${table}`)
  return t
}

// Ids de las cuentas activas (WA + SMS) asignadas al asesor, como subconsulta
// (para usar dentro de `... IN (${memberAccountIds(...)})`).
export function memberAccountIds(clientId, memberId) {
  return sql`
    SELECT wa.id FROM whatsapp_accounts wa
      JOIN whatsapp_account_members am ON am.account_id = wa.id
     WHERE wa.client_id = ${clientId} AND am.member_id = ${memberId} AND wa.is_active = true
    UNION ALL
    SELECT sa.id FROM sms_accounts sa
      JOIN sms_account_members am ON am.account_id = sa.id
     WHERE sa.client_id = ${clientId} AND am.member_id = ${memberId} AND sa.is_active = true
  `
}

// Fragmento para el WHERE de una consulta sobre `conversations` (alias `c` por
// defecto): chats de los números del asesor (los tenga quien los tenga).
// Dueño → fragmento vacío.
export function convScope(req, alias = 'c') {
  const memberId = req.user?.member_id
  if (!memberId) return sql``
  return sql`AND ${sql(`${alias}.account_id`)} IN (${memberAccountIds(req.user.sub, memberId)})`
}

// Fragmento para el WHERE de una consulta sobre whatsapp_accounts / sms_accounts:
// "la cuenta está asignada a este asesor". `alias` es el alias de la tabla en la
// consulta (o el nombre de la tabla si no tiene alias). Dueño → fragmento vacío.
export function accountScope(req, table, alias = table) {
  const memberId = req.user?.member_id
  if (!memberId) return sql``
  return sql`AND EXISTS (
    SELECT 1 FROM ${sql(membersTable(table))} am
     WHERE am.account_id = ${sql(`${alias}.id`)} AND am.member_id = ${memberId}
  )`
}

// Columnas para listar los asesores asignados de una cuenta (alias de la tabla de
// cuentas en la consulta). Devuelve `assigned_members` [{id,name,email}] y
// `assigned_member_ids` [uuid], ordenados por nombre.
export function assignedMembersColumns(table, alias) {
  const mt = sql(membersTable(table))
  const accId = sql(`${alias}.id`)
  return sql`
    COALESCE((
      SELECT json_agg(json_build_object('id', cm.id, 'name', cm.name, 'email', cm.email) ORDER BY cm.name)
        FROM ${mt} am JOIN client_members cm ON cm.id = am.member_id
       WHERE am.account_id = ${accId}
    ), '[]'::json) AS assigned_members,
    COALESCE((
      SELECT array_agg(am.member_id ORDER BY am.created_at)
        FROM ${mt} am WHERE am.account_id = ${accId}
    ), '{}'::uuid[]) AS assigned_member_ids
  `
}

// Normaliza el cuerpo de una asignación: acepta la forma nueva
// `member_ids: [uuid]` o la anterior `member_id: uuid|null` (compatibilidad).
// Devuelve un array (posiblemente vacío) o undefined si no vino ninguna de las dos.
export function memberIdsFromBody(body = {}) {
  if (Array.isArray(body.member_ids)) return body.member_ids
  if (Array.isArray(body.assigned_member_ids)) return body.assigned_member_ids
  if ('member_id' in body) return body.member_id ? [body.member_id] : []
  if ('assigned_member_id' in body) return body.assigned_member_id ? [body.assigned_member_id] : []
  return undefined
}

// ¿Todos los ids son asesores de este cliente? (validación previa a crear una cuenta).
export async function membersBelongToClient(clientId, memberIds) {
  const ids = [...new Set((memberIds ?? []).map(String))]
  if (!ids.length) return true
  const validos = await sql`SELECT id FROM client_members WHERE client_id = ${clientId} AND id = ANY(${ids}::uuid[])`
  return validos.length === ids.length
}

// Reemplaza la lista de asesores de una cuenta. Valida que la cuenta y TODOS los
// asesores sean del mismo cliente (antes se podía asignar un id ajeno).
// Mantiene assigned_member_id = primer asesor (compatibilidad).
// Devuelve { member_ids } | { error: 'not_found' | 'invalid_members' }.
export async function setAccountMembers(table, clientId, accountId, memberIds, tx = null) {
  const mt = membersTable(table)
  const ids = [...new Set((memberIds ?? []).map(String))]

  const run = async (q) => {
    const [acc] = await q`SELECT id FROM ${q(table)} WHERE id = ${accountId} AND client_id = ${clientId} FOR UPDATE`
    if (!acc) return { error: 'not_found' }
    if (ids.length) {
      const validos = await q`
        SELECT id FROM client_members WHERE client_id = ${clientId} AND id = ANY(${ids}::uuid[])
      `
      if (validos.length !== ids.length) return { error: 'invalid_members' }
    }
    await q`DELETE FROM ${q(mt)} WHERE account_id = ${accountId}`
    // Uno por uno para que created_at conserve el orden elegido (el primero = "principal").
    for (const memberId of ids) {
      await q`INSERT INTO ${q(mt)} (account_id, member_id, created_at)
              VALUES (${accountId}, ${memberId}, clock_timestamp())`
    }
    await q`UPDATE ${q(table)} SET assigned_member_id = ${ids[0] ?? null} WHERE id = ${accountId}`
    // Los chats que tenía un asesor que YA NO está en el número vuelven a
    // "Sin asignar" (si no, quedarían a cargo de alguien que no los puede ver).
    const liberados = await q`
      UPDATE conversations SET assigned_member_id = NULL, assigned_at = NULL
       WHERE account_id = ${accountId} AND assigned_member_id IS NOT NULL
         AND NOT (assigned_member_id = ANY(${ids}::uuid[]))
      RETURNING id
    `
    return { member_ids: ids, released: liberados.length }
  }

  const r = tx ? await run(tx) : await sql.begin(run)
  // Aviso en vivo: los Inbox abiertos recalculan qué chats ve cada asesor.
  if (!r.error) bus.emit(clientId, { type: 'account:members', account_id: accountId })
  return r
}

// ¿Puede este asesor ver la conversación? (para el canal en vivo SSE, que no
// tiene una consulta propia por evento). Dueño → siempre.
export async function memberCanSeeConversation(clientId, memberId, conversationId) {
  if (!memberId) return true
  if (!conversationId) return false
  const [row] = await sql`
    SELECT 1 FROM conversations c
    WHERE c.id = ${conversationId} AND c.client_id = ${clientId}
      AND c.account_id IN (${memberAccountIds(clientId, memberId)})
  `
  return !!row
}
