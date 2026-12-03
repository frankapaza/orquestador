import { z } from 'zod'
import { sql } from '../../lib/db.js'
import { parseFile } from './import.service.js'
import { pickEmailAccount } from '../sending/smtp.sender.js'
import { splitPhone, fullPhone, canonicalPhone } from '../../lib/phone.js'
import nodemailer from 'nodemailer'

// Convierte el HTML de un correo a texto plano corto para mostrar en el timeline.
function emailSnippet(html) {
  const txt = String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ').trim()
  // Cap generoso: suficiente para "Ver más" sin mandar correos gigantes al timeline.
  return txt.length > 4000 ? txt.slice(0, 4000) + '…' : txt
}

const listSchema = z.object({
  name: z.string().min(2),
  description: z.string().optional(),
})

const contactSchema = z.object({
  document:      z.string().min(3).optional(),       // DNI/RUC — identidad del contacto
  email:         z.string().email().optional().or(z.literal('')),
  phone:         z.string().min(4).optional(),       // número nacional (sin código)
  phone_dial:    z.string().optional(),              // '+51'
  phone_country: z.string().length(2).optional(),    // 'PE'
  first_name:    z.string().optional(),
  last_name:     z.string().optional(),
  metadata:      z.record(z.any()).optional().default({}),
}).refine(d => d.email || d.phone, { message: 'Debe ingresar al menos email o teléfono' })

const bulkImportSchema = z.object({
  contacts: z.array(contactSchema).min(1).max(50000),
})

// Upsert de contactos deduplicando por email usando contact_emails como fuente única
// (ya no existe contacts.email). Reimportar el mismo correo actualiza, no duplica.
async function upsertContactsByEmail(clientId, listId, rows) {
  // Dedup dentro del propio lote por email (la última fila gana)
  const map = new Map()
  for (const r of rows) if (r.email) map.set(r.email, r)
  const deduped = [...map.values()]
  if (!deduped.length) return 0

  const emails = deduped.map(r => r.email)
  // Dedup por email a nivel CLIENTE (no por lista): un correo = un contacto.
  const existing = await sql`
    SELECT ce.email, ce.contact_id
    FROM contact_emails ce
    JOIN contacts c ON c.id = ce.contact_id
    WHERE c.client_id = ${clientId} AND ce.email IN ${sql(emails)}
  `
  const byEmail = new Map(existing.map(e => [e.email, e.contact_id]))

  for (const r of deduped) {
    let contactId = byEmail.get(r.email) ?? null
    if (contactId) {
      await sql`
        UPDATE contacts
        SET first_name = COALESCE(${r.first_name ?? null}, first_name),
            last_name  = COALESCE(${r.last_name ?? null}, last_name),
            document   = COALESCE(document, ${r.document ?? null}),
            metadata   = COALESCE(metadata, '{}'::jsonb) || ${sql.json(r.metadata ?? {})}
        WHERE id = ${contactId}
      `
    } else {
      const [c] = await sql`
        INSERT INTO contacts (client_id, document, first_name, last_name, metadata)
        VALUES (${clientId}, ${r.document ?? null}, ${r.first_name ?? null}, ${r.last_name ?? null}, ${sql.json(r.metadata ?? {})})
        RETURNING id
      `
      contactId = c.id
      await sql`
        INSERT INTO contact_emails (contact_id, client_id, email, label, is_primary)
        VALUES (${contactId}, ${clientId}, ${r.email}, 'Principal', true)
        ON CONFLICT (contact_id, email) DO NOTHING
      `
    }
    // Membresía a la lista (sin duplicar el contacto).
    await sql`INSERT INTO list_members (list_id, contact_id) VALUES (${listId}, ${contactId}) ON CONFLICT DO NOTHING`
  }
  return deduped.length
}

// Filtro de búsqueda de contactos por documento / nombre / teléfono / correo.
// Lo usan el hub global y la vista de una lista (búsqueda en el servidor, sobre
// TODOS los contactos y no solo la página cargada). Espera el alias "c" = contacts.
function contactSearchFilter(rawQ) {
  const q = String(rawQ ?? '').trim()
  if (!q) return sql``
  const term   = `%${q}%`
  const digits = q.replace(/\D/g, '')
  return sql`AND (
    c.document ILIKE ${term}
    OR c.first_name ILIKE ${term}
    OR c.last_name  ILIKE ${term}
    OR (COALESCE(c.first_name,'') || ' ' || COALESCE(c.last_name,'')) ILIKE ${term}
    OR EXISTS (SELECT 1 FROM contact_phones p WHERE p.contact_id = c.id
               AND (p.phone ILIKE ${term}
                    ${digits.length >= 3 ? sql`OR regexp_replace(COALESCE(p.phone_dial,'') || p.phone, '\D', '', 'g') ILIKE ${'%' + digits + '%'}` : sql``}))
    OR EXISTS (SELECT 1 FROM contact_emails e WHERE e.contact_id = c.id AND e.email ILIKE ${term})
  )`
}

export async function contactsRoutes(fastify) {
  const auth = { onRequest: [fastify.authenticate] }

  // --- Listas ---

  fastify.get('/lists', auth, async (req) => {
    return sql`SELECT * FROM contact_lists WHERE client_id = ${req.user.sub} ORDER BY created_at DESC`
  })

  fastify.post('/lists', auth, async (req, reply) => {
    const body = listSchema.parse(req.body)
    const [list] = await sql`
      INSERT INTO contact_lists (client_id, name, description)
      VALUES (${req.user.sub}, ${body.name}, ${body.description ?? null})
      RETURNING *
    `
    return reply.code(201).send(list)
  })

  fastify.delete('/lists/:id', auth, async (req, reply) => {
    const [list] = await sql`
      DELETE FROM contact_lists WHERE id = ${req.params.id} AND client_id = ${req.user.sub}
      RETURNING id
    `
    if (!list) return reply.code(404).send({ error: 'Lista no encontrada' })
    return { deleted: true }
  })

  // --- Contactos ---

  // Crear contacto GLOBAL (no atado a una lista). Identidad por documento: si ya
  // existe, se reutiliza y se le suman teléfono/correo/listas (no se duplica).
  fastify.post('/contacts', auth, async (req, reply) => {
    const body = z.object({
      document:      z.string().min(3),
      first_name:    z.string().optional(),
      last_name:     z.string().optional(),
      phone:         z.string().optional(),
      phone_dial:    z.string().optional(),
      phone_country: z.string().length(2).optional(),
      email:         z.string().email().optional().or(z.literal('')),
      list_ids:      z.array(z.string().uuid()).optional().default([]),
      metadata:      z.record(z.any()).optional().default({}),
    }).parse(req.body)

    const clientId = req.user.sub
    const sp = splitPhone(body.phone, { country: body.phone_country, dial: body.phone_dial })

    let [contact] = await sql`SELECT * FROM contacts WHERE client_id = ${clientId} AND document = ${body.document} LIMIT 1`
    if (contact) {
      await sql`
        UPDATE contacts
        SET first_name = COALESCE(${body.first_name ?? null}, first_name),
            last_name  = COALESCE(${body.last_name ?? null}, last_name),
            metadata   = COALESCE(metadata, '{}'::jsonb) || ${sql.json(body.metadata)}
        WHERE id = ${contact.id}
      `
    } else {
      ;[contact] = await sql`
        INSERT INTO contacts (client_id, document, first_name, last_name, metadata)
        VALUES (${clientId}, ${body.document}, ${body.first_name ?? null}, ${body.last_name ?? null}, ${sql.json(body.metadata)})
        RETURNING *
      `
    }

    if (sp.national) {
      await sql`
        INSERT INTO contact_phones (contact_id, client_id, phone, phone_dial, phone_country, label, is_primary)
        VALUES (${contact.id}, ${clientId}, ${sp.national}, ${sp.dial || null}, ${sp.country || null}, 'Móvil',
                NOT EXISTS (SELECT 1 FROM contact_phones WHERE contact_id = ${contact.id}))
        ON CONFLICT (contact_id, phone) DO NOTHING
      `
    }
    if (body.email) {
      await sql`
        INSERT INTO contact_emails (contact_id, client_id, email, label, is_primary)
        VALUES (${contact.id}, ${clientId}, ${body.email}, 'Principal',
                NOT EXISTS (SELECT 1 FROM contact_emails WHERE contact_id = ${contact.id}))
        ON CONFLICT (contact_id, email) DO NOTHING
      `
    }
    for (const lid of body.list_ids) {
      await sql`
        INSERT INTO list_members (list_id, contact_id)
        SELECT ${lid}, ${contact.id}
        WHERE EXISTS (SELECT 1 FROM contact_lists WHERE id = ${lid} AND client_id = ${clientId})
        ON CONFLICT DO NOTHING
      `
    }
    if (body.list_ids.length) {
      await sql`UPDATE contact_lists SET total_count = (SELECT COUNT(*) FROM list_members WHERE list_id = contact_lists.id) WHERE id IN ${sql(body.list_ids)}`
    }
    return reply.code(201).send(contact)
  })

  // Editar los datos de identidad del contacto (documento, nombre, apellido).
  // Teléfonos y correos tienen sus propias rutas. El documento sigue siendo único
  // por cliente: si ya lo tiene OTRO contacto se rechaza (no se fusionan en silencio).
  fastify.patch('/contacts/:id', auth, async (req, reply) => {
    const parsed = z.object({
      document:   z.string().trim().min(3, 'El documento debe tener al menos 3 caracteres').max(30, 'El documento es demasiado largo').optional(),
      first_name: z.string().trim().max(100, 'El nombre es demasiado largo').nullable().optional(),
      last_name:  z.string().trim().max(100, 'El apellido es demasiado largo').nullable().optional(),
    }).safeParse(req.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Datos inválidos' })
    const body = parsed.data

    const clientId = req.user.sub
    const [current] = await sql`SELECT id FROM contacts WHERE id = ${req.params.id} AND client_id = ${clientId}`
    if (!current) return reply.code(404).send({ error: 'Contacto no encontrado' })

    if (body.document) {
      const [dup] = await sql`
        SELECT id FROM contacts
        WHERE client_id = ${clientId} AND document = ${body.document} AND id <> ${req.params.id}
        LIMIT 1
      `
      if (dup) return reply.code(409).send({ error: 'Ya existe otro contacto con ese documento' })
    }

    // Solo se actualizan los campos enviados; '' en nombre/apellido lo deja vacío.
    const has = k => Object.prototype.hasOwnProperty.call(body, k)
    const clean = v => (v == null || v === '' ? null : v)
    try {
      const [updated] = await sql`
        UPDATE contacts SET
          document   = ${has('document')   ? body.document : sql`document`},
          first_name = ${has('first_name') ? clean(body.first_name) : sql`first_name`},
          last_name  = ${has('last_name')  ? clean(body.last_name)  : sql`last_name`}
        WHERE id = ${req.params.id} AND client_id = ${clientId}
        RETURNING *
      `
      return updated
    } catch (err) {
      if (err.code === '23505') return reply.code(409).send({ error: 'Ya existe otro contacto con ese documento' })
      throw err
    }
  })

  // Hub GLOBAL de contactos: buscar por documento / nombre / teléfono / correo,
  // independiente de la lista. Un contacto = una fila (identidad por documento).
  fastify.get('/contacts', auth, async (req) => {
    const clientId = req.user.sub
    const q      = String(req.query.q ?? '').trim()
    const page   = Math.max(1, parseInt(req.query.page ?? '1') || 1)
    const limit  = Math.min(100, Math.max(1, parseInt(req.query.limit ?? '30') || 30))
    const offset = (page - 1) * limit

    const filter = contactSearchFilter(q)

    const contacts = await sql`
      SELECT c.id, c.document, c.first_name, c.last_name, c.created_at,
        (SELECT json_build_object('phone', p.phone, 'phone_dial', p.phone_dial, 'phone_country', p.phone_country)
         FROM contact_phones p WHERE p.contact_id = c.id ORDER BY p.is_primary DESC, p.created_at LIMIT 1) AS phone,
        (SELECT e.email FROM contact_emails e WHERE e.contact_id = c.id ORDER BY e.is_primary DESC, e.created_at LIMIT 1) AS email,
        (SELECT COUNT(*) FROM contact_phones p WHERE p.contact_id = c.id) AS phone_count,
        (SELECT COUNT(*) FROM contact_emails e WHERE e.contact_id = c.id) AS email_count,
        (SELECT COALESCE(json_agg(json_build_object('id', cl.id, 'name', cl.name) ORDER BY cl.created_at), '[]')
         FROM list_members lm JOIN contact_lists cl ON cl.id = lm.list_id WHERE lm.contact_id = c.id) AS lists
      FROM contacts c
      WHERE c.client_id = ${clientId} ${filter}
      ORDER BY c.created_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `
    const [{ count }] = await sql`SELECT COUNT(*) FROM contacts c WHERE c.client_id = ${clientId} ${filter}`
    return { contacts, total: parseInt(count), page, limit }
  })

  fastify.get('/lists/:listId/contacts', auth, async (req, reply) => {
    const page   = Math.max(1, parseInt(req.query.page ?? '1') || 1)
    const limit  = Math.min(100, Math.max(1, parseInt(req.query.limit ?? '50') || 50))
    const offset = (page - 1) * limit
    const filter = contactSearchFilter(req.query.q)

    const [list] = await sql`SELECT id FROM contact_lists WHERE id = ${req.params.listId} AND client_id = ${req.user.sub}`
    if (!list) return reply.code(404).send({ error: 'Lista no encontrada' })

    // Teléfono y correo viven en contact_phones/contact_emails; traemos los principales.
    const contacts = await sql`
      SELECT c.*, cp.phone, cp.phone_dial, cp.phone_country, ce.email
      FROM list_members lm
      JOIN contacts c ON c.id = lm.contact_id
      LEFT JOIN contact_phones cp ON cp.contact_id = c.id AND cp.is_primary = true
      LEFT JOIN contact_emails ce ON ce.contact_id = c.id AND ce.is_primary = true
      WHERE lm.list_id = ${req.params.listId} ${filter}
      ORDER BY lm.added_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `
    const [{ count }] = await sql`
      SELECT COUNT(*) FROM list_members lm JOIN contacts c ON c.id = lm.contact_id
      WHERE lm.list_id = ${req.params.listId} ${filter}
    `

    return { contacts, total: parseInt(count), page, limit }
  })

  fastify.post('/lists/:listId/contacts', auth, async (req, reply) => {
    const [list] = await sql`SELECT id FROM contact_lists WHERE id = ${req.params.listId} AND client_id = ${req.user.sub}`
    if (!list) return reply.code(404).send({ error: 'Lista no encontrada' })

    const body = contactSchema.parse(req.body)
    // Teléfono y correo van SEPARADOS a sus propias tablas (fuente única). contacts no los guarda.
    const sp = splitPhone(body.phone, { country: body.phone_country, dial: body.phone_dial })
    // Identidad por documento: si viene y ya existe, se reutiliza (no se duplica).
    let contact = null
    if (body.document) {
      const [existing] = await sql`
        SELECT * FROM contacts WHERE client_id = ${req.user.sub} AND document = ${body.document} LIMIT 1
      `
      contact = existing ?? null
    }
    if (!contact) {
      const [row] = await sql`
        INSERT INTO contacts (client_id, document, first_name, last_name, metadata)
        VALUES (
          ${req.user.sub}, ${body.document ?? null},
          ${body.first_name ?? null}, ${body.last_name ?? null},
          ${sql.json(body.metadata)}
        )
        RETURNING *
      `
      contact = row
    }
    // Membresía a la lista (sin duplicar el contacto).
    await sql`INSERT INTO list_members (list_id, contact_id) VALUES (${req.params.listId}, ${contact.id}) ON CONFLICT DO NOTHING`
    // El teléfono se registra en contact_phones como Principal.
    if (contact && sp.national) {
      await sql`
        INSERT INTO contact_phones (contact_id, client_id, phone, phone_dial, phone_country, label, is_primary)
        VALUES (${contact.id}, ${req.user.sub}, ${sp.national}, ${sp.dial || null}, ${sp.country || null}, 'Móvil',
                NOT EXISTS (SELECT 1 FROM contact_phones WHERE contact_id = ${contact.id}))
        ON CONFLICT (contact_id, phone) DO NOTHING
      `
    }
    // El correo se registra en contact_emails como Principal.
    if (contact && body.email) {
      await sql`
        INSERT INTO contact_emails (contact_id, client_id, email, label, is_primary)
        VALUES (${contact.id}, ${req.user.sub}, ${body.email}, 'Principal',
                NOT EXISTS (SELECT 1 FROM contact_emails WHERE contact_id = ${contact.id}))
        ON CONFLICT (contact_id, email) DO NOTHING
      `
    }
    await sql`UPDATE contact_lists SET total_count = (SELECT COUNT(*) FROM list_members WHERE list_id = ${req.params.listId}) WHERE id = ${req.params.listId}`
    // Devolvemos el contacto con su correo/teléfono principal (para la UI), aunque no vivan en contacts.
    return reply.code(201).send({ ...contact, email: body.email || null, phone: sp.national || null, phone_dial: sp.dial || null, phone_country: sp.country || null })
  })

  // Importacion por archivo CSV / Excel
  fastify.post('/lists/:listId/contacts/import', auth, async (req, reply) => {
    const [list] = await sql`SELECT id FROM contact_lists WHERE id = ${req.params.listId} AND client_id = ${req.user.sub}`
    if (!list) return reply.code(404).send({ error: 'Lista no encontrada' })

    const file = await req.file()
    if (!file) return reply.code(400).send({ error: 'No se recibio archivo' })

    const filename = file.filename ?? 'file.csv'
    const ext = filename.split('.').pop().toLowerCase()
    if (!['csv', 'xlsx', 'xls'].includes(ext)) {
      return reply.code(400).send({ error: 'Formato no soportado. Use .csv, .xlsx o .xls' })
    }

    const chunks = []
    for await (const chunk of file.file) chunks.push(chunk)
    const buffer = Buffer.concat(chunks)

    if (buffer.length === 0) return reply.code(400).send({ error: 'El archivo esta vacio' })
    if (buffer.length > 10 * 1024 * 1024) return reply.code(400).send({ error: 'El archivo supera el limite de 10MB' })

    let parsed
    try {
      parsed = parseFile(buffer, filename)
    } catch (err) {
      return reply.code(422).send({ error: err.message })
    }

    if (parsed.contacts.length === 0) {
      return reply.code(422).send({
        error: 'No se encontraron contactos validos',
        skipped: parsed.skipped,
      })
    }

    // Insercion por lotes de 1000, deduplicando por email vía contact_emails
    const BATCH = 1000
    let inserted = 0
    for (let i = 0; i < parsed.contacts.length; i += BATCH) {
      const batch = parsed.contacts.slice(i, i + BATCH)
      inserted += await upsertContactsByEmail(req.user.sub, req.params.listId, batch)
    }

    await sql`
      UPDATE contact_lists
      SET total_count = (SELECT COUNT(*) FROM list_members WHERE list_id = ${req.params.listId})
      WHERE id = ${req.params.listId}
    `

    return {
      imported: inserted,
      skipped:  parsed.skipped.length,
      total_in_file: parsed.total,
      skipped_detail: parsed.skipped.slice(0, 20),
    }
  })

  // Importacion masiva via JSON
  fastify.post('/lists/:listId/contacts/bulk', auth, async (req, reply) => {
    const [list] = await sql`SELECT id FROM contact_lists WHERE id = ${req.params.listId} AND client_id = ${req.user.sub}`
    if (!list) return reply.code(404).send({ error: 'Lista no encontrada' })

    const { contacts } = bulkImportSchema.parse(req.body)
    const imported = await upsertContactsByEmail(req.user.sub, req.params.listId, contacts)
    await sql`UPDATE contact_lists SET total_count = (SELECT COUNT(*) FROM list_members WHERE list_id = ${req.params.listId}) WHERE id = ${req.params.listId}`
    return { imported }
  })

  // Enviar email individual a un contacto
  fastify.post('/contacts/:id/send-email', auth, async (req, reply) => {
    const body = z.object({
      subject:      z.string().min(1),
      from_name:    z.string().min(1),
      html_content: z.string().min(1),
      text_content: z.string().optional(),
      to:           z.string().email().optional(),   // correo destino específico (uno de los del contacto)
      account_id:   z.string().uuid().optional(),     // cuenta emisora elegida; si no, se auto-selecciona
      reply_to:     z.string().email().optional(),
      cc:           z.array(z.string().email()).optional(),
      bcc:          z.array(z.string().email()).optional(),
    }).parse(req.body)

    const [contact] = await sql`
      SELECT c.*, ce.email
      FROM contacts c
      LEFT JOIN contact_emails ce ON ce.contact_id = c.id AND ce.is_primary = true
      WHERE c.id = ${req.params.id} AND c.client_id = ${req.user.sub}
    `
    if (!contact) return reply.code(404).send({ error: 'Contacto no encontrado' })
    // Destino: el correo indicado (validado contra los del contacto) o el principal.
    let recipient = contact.email
    if (body.to) {
      const [owned] = await sql`SELECT 1 FROM contact_emails WHERE contact_id = ${req.params.id} AND email = ${body.to}`
      recipient = owned ? body.to : contact.email
    }
    if (!recipient) return reply.code(400).send({ error: 'Este contacto no tiene email registrado' })

    // Cuenta emisora: la elegida (validada contra el cliente) o, si no, auto-selección.
    let account = null
    if (body.account_id) {
      const [acc] = await sql`
        SELECT ea.*
        FROM email_accounts ea
        JOIN domains d ON d.id = ea.domain_id
        WHERE ea.id = ${body.account_id} AND d.client_id = ${req.user.sub} AND ea.is_active = true
      `
      account = acc ?? null
    }
    if (!account) account = await pickEmailAccount(req.user.sub)
    if (!account) return reply.code(400).send({ error: 'No hay cuentas SMTP activas con cuota disponible' })

    const transporter = nodemailer.createTransport({
      host:   account.smtp_host,
      port:   account.smtp_port,
      secure: account.smtp_port === 465,
      auth:   { user: account.smtp_user, pass: account.smtp_pass },
      tls:    { rejectUnauthorized: false },
    })

    // Interpolar variables del contacto
    const interpolate = t => (t ?? '')
      .replace(/\{\{first_name\}\}/g, contact.first_name ?? '')
      .replace(/\{\{last_name\}\}/g,  contact.last_name  ?? '')
      .replace(/\{\{email\}\}/g,      recipient          ?? '')

    const info = await transporter.sendMail({
      from:    `"${body.from_name}" <${account.email}>`,
      to:      recipient,
      replyTo: body.reply_to ?? account.email,
      cc:      body.cc?.join(', ')  ?? undefined,
      bcc:     body.bcc?.join(', ') ?? undefined,
      subject: interpolate(body.subject),
      html:    interpolate(body.html_content),
      text:    body.text_content ? interpolate(body.text_content) : undefined,
    })

    await sql`UPDATE email_accounts SET sent_today = sent_today + 1, last_used_at = now() WHERE id = ${account.id}`

    // Registra el envío individual para que aparezca en la vista 360° del contacto.
    await sql`
      INSERT INTO transactional_emails
        (client_id, contact_id, email_account_id, from_email, from_name, recipient_email, subject, body, status, message_id, sent_at)
      VALUES
        (${req.user.sub}, ${req.params.id}, ${account.id}, ${account.email}, ${body.from_name}, ${recipient},
         ${interpolate(body.subject)}, ${interpolate(body.html_content)}, 'sent', ${info.messageId}, now())
    `

    return { ok: true, message_id: info.messageId, to: recipient }
  })

  // Vista 360° de un contacto — toda la actividad en todos los canales
  fastify.get('/contacts/:id/360', auth, async (req, reply) => {
    const clientId = req.user.sub

    // Info del contacto + sus listas (muchos-a-muchos vía list_members)
    const [contact0] = await sql`
      SELECT c.* FROM contacts c WHERE c.id = ${req.params.id} AND c.client_id = ${clientId}
    `
    if (!contact0) return reply.code(404).send({ error: 'Contacto no encontrado' })
    const listRows = await sql`
      SELECT cl.id, cl.name FROM list_members lm
      JOIN contact_lists cl ON cl.id = lm.list_id
      WHERE lm.contact_id = ${req.params.id}
      ORDER BY cl.created_at
    `

    const phones = await sql`SELECT * FROM contact_phones WHERE contact_id = ${req.params.id} ORDER BY is_primary DESC, created_at`
    const emails = await sql`SELECT * FROM contact_emails WHERE contact_id = ${req.params.id} ORDER BY is_primary DESC, created_at`

    // Los principales salen de contact_phones / contact_emails (fuente única).
    const primaryPhone = phones.find(p => p.is_primary) ?? phones[0] ?? null
    const primaryEmail = emails.find(e => e.is_primary) ?? emails[0] ?? null
    const contact = {
      ...contact0,
      phone:      primaryPhone?.phone ?? null,
      phone_dial: primaryPhone?.phone_dial ?? null,
      email:      primaryEmail?.email ?? null,
      phones,
      emails,
      lists: listRows.map(l => ({ id: l.id, name: l.name })),
    }
    // Teléfonos del contacto en formato canónico (+E.164), el MISMO con el que se
    // guardan las conversaciones (conversations.contact_phone). Los mensajes se
    // emparejan por su conversación y no por from/to_number, porque esos campos se
    // guardan con el formato que llegó (51..., +51..., con o sin espacios) y una
    // comparación exacta dejaba mensajes fuera del 360.
    // canonToDisplay: canónico → número tal como lo muestra la ficha (dial + nacional),
    // para que el filtro "ver solo este número" del front compare sin normalizar.
    const canonToDisplay = new Map()
    for (const p of phones) {
      const display = fullPhone(p)
      if (!display) continue
      canonToDisplay.set(canonicalPhone(display), display)
    }
    const phoneCanons = [...canonToDisplay.keys()]
    const hasPhones   = phoneCanons.length > 0
    const matchPhone  = raw => (raw ? canonToDisplay.get(canonicalPhone(raw)) ?? null : null)
    // TODOS los correos del contacto, para emparejar actividad de email.
    const emailAddrs = [...new Set(emails.map(e => e.email).filter(Boolean))]
    const hasEmails  = emailAddrs.length > 0

    // Estadísticas email (campañas de EMAIL + correos individuales). campaign_jobs
    // guarda también los envíos de campañas WhatsApp/SMS: se filtra por canal.
    const [emailStats] = await sql`
      SELECT
        COUNT(*)                                       AS total_sent,
        COUNT(*) FILTER (WHERE status = 'sent')        AS delivered,
        COUNT(*) FILTER (WHERE status = 'failed')      AS failed
      FROM campaign_jobs
      WHERE contact_id = ${req.params.id}
        AND COALESCE(channel, 'email') = 'email'
    `
    const [txEmailStats] = await sql`
      SELECT
        COUNT(*)                                       AS total_sent,
        COUNT(*) FILTER (WHERE status = 'sent')        AS delivered,
        COUNT(*) FILTER (WHERE status = 'failed')      AS failed
      FROM transactional_emails
      WHERE client_id = ${clientId}
        AND (
          contact_id = ${req.params.id}
          ${hasEmails ? sql`OR recipient_email IN ${sql(emailAddrs)}` : sql``}
        )
    `

    // Aperturas y clicks del contacto (de cualquiera de sus correos)
    const [trackStats] = hasEmails ? await sql`
      SELECT
        COUNT(*) FILTER (WHERE event_type = 'open')  AS opens,
        COUNT(*) FILTER (WHERE event_type = 'click') AS clicks
      FROM tracking_events
      WHERE recipient_email IN ${sql(emailAddrs)} AND campaign_id IN (
        SELECT campaign_id FROM campaign_jobs WHERE contact_id = ${req.params.id}
      )
    ` : [{ opens: 0, clicks: 0 }]

    // Mensajes WA/SMS del contacto = los de sus conversaciones (por teléfono canónico).
    const contactConvs = hasPhones
      ? sql`SELECT id FROM conversations WHERE client_id = ${clientId} AND is_group = false AND contact_phone IN ${sql(phoneCanons)}`
      : null

    // Envíos de campañas WhatsApp/SMS que NO quedaron como mensaje de conversación
    // (campañas sin asistente IA y todas las de SMS solo dejan su campaign_job). Los
    // que sí quedaron (campaña IA) se excluyen por external_id para no contarlos dos veces.
    const campaignMsgWhere = sql`
      cj.contact_id = ${req.params.id}
        AND cj.channel IN ('whatsapp', 'sms')
        AND cj.status IN ('sent', 'failed', 'invalid')
        AND NOT (cj.message_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM messages mx WHERE mx.client_id = ${clientId} AND mx.external_id = cj.message_id
        ))
    `

    // Estadísticas mensajes (WA + SMS) — de TODOS los teléfonos del contacto
    const [convStats] = hasPhones ? await sql`
      SELECT
        COUNT(*)                                              AS total,
        COUNT(*) FILTER (WHERE direction = 'outbound')        AS sent,
        COUNT(*) FILTER (WHERE direction = 'inbound')         AS received,
        COUNT(*) FILTER (WHERE channel = 'whatsapp')          AS whatsapp,
        COUNT(*) FILTER (WHERE channel = 'sms')               AS sms
      FROM messages
      WHERE client_id = ${clientId}
        AND conversation_id IN (${contactConvs})
    ` : [{ total: 0, sent: 0, received: 0, whatsapp: 0, sms: 0 }]
    // Solo los envíos efectivos de campaña suman (los fallidos se ven en el timeline).
    const [jobStats] = await sql`
      SELECT
        COUNT(*) FILTER (WHERE cj.status = 'sent')                              AS sent,
        COUNT(*) FILTER (WHERE cj.status = 'sent' AND cj.channel = 'whatsapp')  AS whatsapp,
        COUNT(*) FILTER (WHERE cj.status = 'sent' AND cj.channel = 'sms')       AS sms
      FROM campaign_jobs cj
      WHERE ${campaignMsgWhere}
    `
    const msgStats = {
      total:    Number(convStats.total)    + Number(jobStats.sent),
      sent:     Number(convStats.sent)     + Number(jobStats.sent),
      received: Number(convStats.received),
      whatsapp: Number(convStats.whatsapp) + Number(jobStats.whatsapp),
      sms:      Number(convStats.sms)      + Number(jobStats.sms),
    }

    // Timeline: emails + eventos + mensajes (cronológico)
    const emailEvents = hasEmails ? await sql`
      SELECT
        'email' AS channel,
        'outbound' AS direction,
        'email_sent' AS event_type,
        cj.sent_at AS created_at,
        camp.name AS reference,
        camp.subject AS body,
        cj.status,
        cj.recipient_email AS email
      FROM campaign_jobs cj
      JOIN campaigns camp ON camp.id = cj.campaign_id
      WHERE cj.contact_id = ${req.params.id}
        AND COALESCE(cj.channel, 'email') = 'email'
        AND cj.sent_at IS NOT NULL
    ` : []

    // Correos individuales (transaccionales) — por contacto o por cualquiera de sus correos.
    const txEmailEvents = await sql`
      SELECT
        'email' AS channel,
        'outbound' AS direction,
        'email_sent' AS event_type,
        te.sent_at AS created_at,
        'Correo individual' AS reference,
        te.body,
        te.subject,
        te.status,
        te.recipient_email AS email,
        te.from_email,
        te.from_name
      FROM transactional_emails te
      WHERE te.client_id = ${clientId}
        AND te.sent_at IS NOT NULL
        AND (
          te.contact_id = ${req.params.id}
          ${hasEmails ? sql`OR te.recipient_email IN ${sql(emailAddrs)}` : sql``}
        )
      ORDER BY te.sent_at DESC
      LIMIT 50
    `

    // Respuestas entrantes de correo (IMAP) — por contacto o por su correo remitente.
    const inboundEmailEvents = await sql`
      SELECT
        'email' AS channel,
        'inbound' AS direction,
        'email_received' AS event_type,
        ei.received_at AS created_at,
        'Respuesta de correo' AS reference,
        COALESCE(NULLIF(ei.body_html, ''), NULLIF(ei.body_text, ''), ei.subject) AS body,
        'received' AS status,
        ei.from_email AS email,
        ei.from_name,
        ei.to_email,
        ei.subject
      FROM email_inbound ei
      WHERE ei.client_id = ${clientId}
        AND (
          ei.contact_id = ${req.params.id}
          ${hasEmails ? sql`OR ei.from_email IN ${sql(emailAddrs)}` : sql``}
        )
      ORDER BY ei.received_at DESC
      LIMIT 50
    `

    const trackEvents = hasEmails ? await sql`
      SELECT
        'email' AS channel,
        'inbound' AS direction,
        te.event_type,
        te.created_at,
        camp.name AS reference,
        CASE te.event_type
          WHEN 'open'  THEN 'Abrió el correo'
          WHEN 'click' THEN 'Hizo clic en un enlace'
          WHEN 'unsub' THEN 'Se desuscribió'
          ELSE te.event_type
        END AS body,
        'tracked' AS status,
        te.recipient_email AS email
      FROM tracking_events te
      JOIN campaigns camp ON camp.id = te.campaign_id
      WHERE te.recipient_email IN ${sql(emailAddrs)}
        AND te.campaign_id IN (
          SELECT campaign_id FROM campaign_jobs WHERE contact_id = ${req.params.id}
        )
      ORDER BY te.created_at DESC
      LIMIT 50
    ` : []

    const msgEvents = hasPhones ? await sql`
      SELECT
        m.channel,
        m.direction,
        CASE m.direction WHEN 'inbound' THEN 'msg_received' ELSE 'msg_sent' END AS event_type,
        m.created_at,
        -- El saludo de una campaña IA se guarda sin campaign_id: se recupera la
        -- campaña por su campaign_job (mismo external_id).
        COALESCE(camp.name, (
          SELECT c2.name FROM campaign_jobs cj2 JOIN campaigns c2 ON c2.id = cj2.campaign_id
          WHERE m.direction = 'outbound' AND m.external_id IS NOT NULL AND cj2.message_id = m.external_id
          LIMIT 1
        )) AS reference,
        m.body,
        m.status,
        m.from_number,
        m.to_number,
        m.media_type,
        m.media_caption,
        m.campaign_id,
        conv.id                                    AS conversation_id,
        conv.contact_phone                         AS contact_phone,
        conv.account_id                            AS account_id,
        conv.account_type                          AS account_type,
        COALESCE(wa.name, sa.name)                 AS account_name,
        COALESCE(wa.phone_number, sa.phone_number) AS account_phone,
        -- Quién lo envió: el asesor (sent_by_*) o el origen (sent_via: admin, api,
        -- device, assistant, campaign).
        m.sent_by_member_id,
        COALESCE(sb.name, CASE WHEN m.sent_via = 'admin' THEN cl.name END) AS sent_by_name,
        m.sent_via
      FROM messages m
      LEFT JOIN client_members   sb   ON sb.id = m.sent_by_member_id
      LEFT JOIN clients          cl   ON cl.id = m.client_id AND m.sent_via = 'admin'
      LEFT JOIN campaigns        camp ON camp.id = m.campaign_id
      LEFT JOIN conversations    conv ON conv.id = m.conversation_id
      LEFT JOIN whatsapp_accounts wa  ON wa.id = conv.account_id AND conv.account_type = 'whatsapp'
      LEFT JOIN sms_accounts      sa  ON sa.id = conv.account_id AND conv.account_type = 'sms'
      WHERE m.client_id = ${clientId}
        AND m.conversation_id IN (${contactConvs})
      ORDER BY m.created_at DESC
      LIMIT 100
    ` : []

    // Envíos de campañas WhatsApp/SMS sin mensaje de conversación (ver campaignMsgWhere).
    // El texto final no se guarda (se resuelve con las variables al enviar), así que
    // el evento muestra la campaña, el número y el estado; si falló, el motivo.
    const campaignMsgEvents = await sql`
      SELECT
        cj.channel,
        'outbound' AS direction,
        'msg_sent' AS event_type,
        COALESCE(cj.sent_at, cj.created_at)        AS created_at,
        camp.name                                  AS reference,
        NULL                                       AS body,
        cj.status,
        cj.error_message,
        NULL                                       AS from_number,
        cj.phone_number                            AS to_number,
        cj.campaign_id,
        cj.account_id,
        cj.channel                                 AS account_type,
        COALESCE(wa.name, sa.name)                 AS account_name,
        COALESCE(wa.phone_number, sa.phone_number) AS account_phone
      FROM campaign_jobs cj
      JOIN campaigns camp ON camp.id = cj.campaign_id
      LEFT JOIN whatsapp_accounts wa ON wa.id = cj.account_id AND cj.channel = 'whatsapp'
      LEFT JOIN sms_accounts      sa ON sa.id = cj.account_id AND cj.channel = 'sms'
      WHERE ${campaignMsgWhere}
      ORDER BY 4 DESC
      LIMIT 100
    `

    // Cada evento WA/SMS lleva match_phone: el teléfono del contacto al que pertenece,
    // tal como lo muestra la ficha → el filtro por número del front es una comparación simple.
    for (const ev of msgEvents) ev.match_phone = matchPhone(ev.contact_phone)
    for (const ev of campaignMsgEvents) ev.match_phone = matchPhone(ev.to_number)

    // Unir y ordenar cronológicamente
    const timeline = [...emailEvents, ...txEmailEvents, ...inboundEmailEvents, ...trackEvents, ...msgEvents, ...campaignMsgEvents]
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))

    return {
      contact,
      stats: {
        email: {
          total_sent: Number(emailStats.total_sent) + Number(txEmailStats.total_sent),
          delivered:  Number(emailStats.delivered)  + Number(txEmailStats.delivered),
          failed:     Number(emailStats.failed)     + Number(txEmailStats.failed),
          ...trackStats,
        },
        messages: msgStats,
      },
      timeline,
    }
  })

  // Buscar contactos por nombre, email o teléfono (busca en tablas múltiples)
  fastify.get('/contacts/search', auth, async (req) => {
    const { q = '', limit = 20 } = req.query
    const term = `%${q}%`
    // Para teléfonos: comparar solo dígitos, ignorando espacios/+/guiones del término y del número.
    const digits     = q.replace(/\D/g, '')
    const digitsTerm = digits ? `%${digits}%` : null
    const phoneDigitsMatch = digitsTerm
      ? sql`OR regexp_replace(COALESCE(cp.phone_dial,'') || COALESCE(cp.phone,''), '[^0-9]', '', 'g') ILIKE ${digitsTerm}`
      : sql``
    return sql`
      SELECT DISTINCT ON (c.id)
        c.id, c.first_name, c.last_name,
        pe.email,
        pp.phone, pp.phone_dial,
        (
          SELECT json_agg(json_build_object(
            'phone', p.phone, 'phone_dial', p.phone_dial, 'phone_country', p.phone_country,
            'label', p.label, 'is_primary', p.is_primary
          ) ORDER BY p.is_primary DESC, p.created_at)
          FROM contact_phones p WHERE p.contact_id = c.id
        ) AS phones
      FROM contacts c
      LEFT JOIN contact_phones cp ON cp.contact_id = c.id
      LEFT JOIN contact_phones pp ON pp.contact_id = c.id AND pp.is_primary = true
      LEFT JOIN contact_emails ce ON ce.contact_id = c.id
      LEFT JOIN contact_emails pe ON pe.contact_id = c.id AND pe.is_primary = true
      WHERE c.client_id = ${req.user.sub}
        AND (
          c.first_name ILIKE ${term} OR
          c.last_name  ILIKE ${term} OR
          (COALESCE(c.first_name,'') || ' ' || COALESCE(c.last_name,'')) ILIKE ${term} OR
          (cp.phone_dial || cp.phone) ILIKE ${term} OR
          cp.phone ILIKE ${term} OR
          ce.email ILIKE ${term}
          ${phoneDigitsMatch}
        )
      ORDER BY c.id, c.first_name
      LIMIT ${limit}
    `
  })

  // Buscar info de un contacto por número de teléfono (busca en contact_phones también)
  fastify.get('/contacts/by-phone/:phone', auth, async (req) => {
    const phone = decodeURIComponent(req.params.phone)
    const contacts = await sql`
      SELECT DISTINCT ON (c.id)
        c.id, c.first_name, c.last_name,
        pe.email,
        pp.phone, pp.phone_dial,
        c.metadata, c.is_subscribed, c.created_at
      FROM contacts c
      JOIN contact_phones cp ON cp.contact_id = c.id
      LEFT JOIN contact_phones pp ON pp.contact_id = c.id AND pp.is_primary = true
      LEFT JOIN contact_emails pe ON pe.contact_id = c.id AND pe.is_primary = true
      WHERE c.client_id = ${req.user.sub}
        AND (cp.phone_dial || cp.phone) = ${phone}
      ORDER BY c.id
    `
    if (!contacts.length) return null
    const base = contacts[0]
    const phones = await sql`SELECT * FROM contact_phones WHERE contact_id = ${base.id} ORDER BY is_primary DESC, created_at`
    const emails = await sql`SELECT * FROM contact_emails WHERE contact_id = ${base.id} ORDER BY is_primary DESC, created_at`
    const listRows = await sql`
      SELECT cl.id, cl.name FROM list_members lm
      JOIN contact_lists cl ON cl.id = lm.list_id
      WHERE lm.contact_id = ${base.id} ORDER BY cl.created_at
    `
    return {
      id:            base.id,
      first_name:    base.first_name,
      last_name:     base.last_name,
      email:         base.email,
      phone:         base.phone,
      metadata:      base.metadata,
      is_subscribed: base.is_subscribed,
      phones,
      emails,
      lists: listRows.map(l => ({ id: l.id, name: l.name })),
    }
  })

  // ── Múltiples teléfonos ────────────────────────────────────────────────────

  fastify.post('/contacts/:id/phones', auth, async (req, reply) => {
    const body = z.object({
      phone:         z.string().min(4),
      phone_dial:    z.string().optional(),
      phone_country: z.string().length(2).optional(),
      label:         z.string().optional().default('Móvil'),
    }).parse(req.body)
    const sp = splitPhone(body.phone, { country: body.phone_country, dial: body.phone_dial })

    const [contact] = await sql`SELECT id FROM contacts WHERE id = ${req.params.id} AND client_id = ${req.user.sub}`
    if (!contact) return reply.code(404).send({ error: 'Contacto no encontrado' })

    const existing = await sql`SELECT COUNT(*) FROM contact_phones WHERE contact_id = ${req.params.id}`
    const isFirst  = parseInt(existing[0].count) === 0
    // "Principal" es EXCLUSIVO: si lo eligen (o es el primer teléfono) pasa a ser el principal y
    // reemplaza al anterior. "Principal" no se guarda como etiqueta; el principal lo define is_primary.
    const wantsPrimary = body.label === 'Principal'
    const makePrimary  = wantsPrimary || isFirst
    const storedLabel  = wantsPrimary ? 'Móvil' : body.label

    if (makePrimary) {
      await sql`UPDATE contact_phones SET is_primary = false WHERE contact_id = ${req.params.id}`
    }
    const [cp] = await sql`
      INSERT INTO contact_phones (contact_id, client_id, phone, phone_dial, phone_country, label, is_primary)
      VALUES (${req.params.id}, ${req.user.sub}, ${sp.national || null}, ${sp.dial || null}, ${sp.country || null}, ${storedLabel}, ${makePrimary})
      ON CONFLICT (contact_id, phone) DO NOTHING
      RETURNING *
    `
    return reply.code(201).send(cp)
  })

  fastify.delete('/contacts/:id/phones/:phoneId', auth, async (req, reply) => {
    const [cp] = await sql`
      SELECT * FROM contact_phones WHERE id = ${req.params.phoneId} AND contact_id = ${req.params.id} AND client_id = ${req.user.sub}
    `
    if (!cp) return reply.code(404).send({ error: 'Teléfono no encontrado' })

    await sql`DELETE FROM contact_phones WHERE id = ${req.params.phoneId}`

    // Si era el principal, el más antiguo restante toma el relevo.
    if (cp.is_primary) {
      const [next] = await sql`SELECT id FROM contact_phones WHERE contact_id = ${req.params.id} ORDER BY created_at LIMIT 1`
      if (next) await sql`UPDATE contact_phones SET is_primary = true WHERE id = ${next.id}`
    }
    return { deleted: true }
  })

  fastify.patch('/contacts/:id/phones/:phoneId/primary', auth, async (req, reply) => {
    const [cp] = await sql`
      SELECT * FROM contact_phones WHERE id = ${req.params.phoneId} AND contact_id = ${req.params.id} AND client_id = ${req.user.sub}
    `
    if (!cp) return reply.code(404).send({ error: 'Teléfono no encontrado' })

    await sql`UPDATE contact_phones SET is_primary = false WHERE contact_id = ${req.params.id}`
    await sql`UPDATE contact_phones SET is_primary = true  WHERE id = ${req.params.phoneId}`
    return { ok: true }
  })

  // ── Múltiples emails ───────────────────────────────────────────────────────

  fastify.post('/contacts/:id/emails', auth, async (req, reply) => {
    const { email, label = 'Principal' } = z.object({
      email: z.string().email(),
      label: z.string().optional().default('Principal'),
    }).parse(req.body)

    const [contact] = await sql`SELECT id FROM contacts WHERE id = ${req.params.id} AND client_id = ${req.user.sub}`
    if (!contact) return reply.code(404).send({ error: 'Contacto no encontrado' })

    const existing = await sql`SELECT COUNT(*) FROM contact_emails WHERE contact_id = ${req.params.id}`
    const isFirst  = parseInt(existing[0].count) === 0
    // "Principal" es EXCLUSIVO (igual que en teléfonos): reemplaza al principal actual.
    const wantsPrimary = label === 'Principal'
    const makePrimary  = wantsPrimary || isFirst
    const storedLabel  = wantsPrimary ? 'Otro' : label

    if (makePrimary) {
      await sql`UPDATE contact_emails SET is_primary = false WHERE contact_id = ${req.params.id}`
    }
    const [ce] = await sql`
      INSERT INTO contact_emails (contact_id, client_id, email, label, is_primary)
      VALUES (${req.params.id}, ${req.user.sub}, ${email}, ${storedLabel}, ${makePrimary})
      ON CONFLICT (contact_id, email) DO NOTHING
      RETURNING *
    `
    return reply.code(201).send(ce)
  })

  fastify.delete('/contacts/:id/emails/:emailId', auth, async (req, reply) => {
    const [ce] = await sql`
      SELECT * FROM contact_emails WHERE id = ${req.params.emailId} AND contact_id = ${req.params.id} AND client_id = ${req.user.sub}
    `
    if (!ce) return reply.code(404).send({ error: 'Email no encontrado' })

    await sql`DELETE FROM contact_emails WHERE id = ${req.params.emailId}`

    // Si era el principal, el más antiguo restante toma el relevo.
    if (ce.is_primary) {
      const [next] = await sql`SELECT id FROM contact_emails WHERE contact_id = ${req.params.id} ORDER BY created_at LIMIT 1`
      if (next) await sql`UPDATE contact_emails SET is_primary = true WHERE id = ${next.id}`
    }
    return { deleted: true }
  })

  fastify.patch('/contacts/:id/emails/:emailId/primary', auth, async (req, reply) => {
    const [ce] = await sql`
      SELECT * FROM contact_emails WHERE id = ${req.params.emailId} AND contact_id = ${req.params.id} AND client_id = ${req.user.sub}
    `
    if (!ce) return reply.code(404).send({ error: 'Email no encontrado' })

    await sql`UPDATE contact_emails SET is_primary = false WHERE contact_id = ${req.params.id}`
    await sql`UPDATE contact_emails SET is_primary = true  WHERE id = ${req.params.emailId}`
    return { ok: true }
  })

  // Quitar un contacto de una lista = eliminar la membresía. NO borra la persona
  // (sigue existiendo en Contactos y en sus otras listas).
  fastify.delete('/lists/:listId/contacts/:contactId', auth, async (req, reply) => {
    const [own] = await sql`SELECT id FROM contacts WHERE id = ${req.params.contactId} AND client_id = ${req.user.sub}`
    if (!own) return reply.code(404).send({ error: 'Contacto no encontrado' })
    await sql`DELETE FROM list_members WHERE list_id = ${req.params.listId} AND contact_id = ${req.params.contactId}`
    await sql`UPDATE contact_lists SET total_count = (SELECT COUNT(*) FROM list_members WHERE list_id = ${req.params.listId}) WHERE id = ${req.params.listId}`
    return { deleted: true }
  })
}
