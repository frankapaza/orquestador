# Pendientes del Orquestador

Registro de todo lo que falta para que el orquestador funcione bien. Ordenado por prioridad.
Última actualización: 2026-12-02.

Estado: ⬜ pendiente · 🟡 en curso · ✅ hecho · ⏸️ en pausa

---

## 0. Subir a producción lo ya trabajado ⬜

Todo lo hecho en Inbox, SMS y diseño está **sin commit**.

- ⬜ Revisar y probar en local.
- ⬜ Commit y push a `main`. El push despliega al VPS y corre las migraciones:
  - `036_sms_account_role.sql`: rol Individual o Campaña en las cuentas SMS.
  - `037_messages_conversation_page_index.sql`: índice para paginar mensajes.
- ⬜ Verificar en producción: Inbox, envío de SMS y estados de SMS.

---

## 1. Seguridad: permisos por rol ⬜ (hacer antes de dar acceso a asesores)

Hoy el backend no valida los roles (asesor, editor, visor). Todo se debe validar en el **backend**, no solo ocultar botones en la web.

- ✅ Un asesor solo ve las conversaciones de sus números asignados, en la lista, al abrir, responder, cerrar o marcar leído un chat, y en el canal en vivo (SSE). Hecho el 2026-12-02 (`lib/member-scope.js`).
- ⬜ Solo el dueño o administrador puede crear, editar y eliminar miembros del equipo.
- ⬜ Nadie puede cambiar su propio rol.
- ⬜ Revisar `POST /auth/register`: hoy es público y no tiene pantalla. Cerrarlo o protegerlo.
- ⬜ Revisar el resto de rutas: campañas, contactos, cuentas, asistentes y API keys, con lo que cada rol puede hacer.
- ⬜ Pantalla para cambiar el rol de un miembro. Hoy no existe.
- ⬜ Webhook de SMS entrante (`POST /webhooks/sms/:accountId`): no valida firma. Quien conozca el id de la cuenta podría meter SMS falsos. SMS Gate firma con HMAC-SHA256 (cabeceras `X-Signature` y `X-Timestamp`, sobre `cuerpo + timestamp`, con la *Signing Key* de la app). Falta una columna para guardar esa clave por cuenta y validar contra el cuerpo crudo.
- ⬜ El webhook de Evolution (`/webhooks/evolution/:instance`) tampoco valida nada. Hoy se usa Baileys, así que solo importa si se vuelve a usar Evolution.

---

## 2. Un número con uno o más asesores 🟡 (WhatsApp y SMS hechos el 2026-12-02, sin commit)

**Decisión:** un número (WhatsApp, SMS o email) puede estar asignado a **uno o más** asesores.

| Asesores del número | Qué pasa cuando un cliente escribe |
|---|---|
| 1 asesor | El chat le llega directo a él. |
| Varios | El chat entra a **"Sin asignar"**. El primero que pulsa **Tomar** (o responde) queda como el que lo atiende y se muestra "Ana tomó este chat". **No bloquea:** todos los asesores del número siguen viendo el chat y pueden escribir; cada mensaje dice quién lo envió. |

### Base de datos
- ✅ Migración 038: tablas `whatsapp_account_members` / `sms_account_members`. Pasan ahí el asesor que cada número tenía, así que nadie pierde acceso. `assigned_member_id` del número se conserva igual al primer asesor, por compatibilidad.
- ✅ Migración 039: `conversations.assigned_member_id` (quién tiene el chat; NULL = "Sin asignar") y `messages.sent_by_member_id` (qué asesor envió cada mensaje). Los números con un solo asesor dejan sus chats a cargo de ese asesor.
- ⬜ Email: sigue con un solo asesor (`email_accounts.assigned_member_id`).

### Backend
- ✅ Mensaje entrante: con un solo asesor se le asigna a él; con varios queda "Sin asignar"; si ya tiene dueño, sigue con él.
- ✅ Un asesor que responde o escribe a un chat sin dueño queda como el que lo atiende (solo si el mensaje salió). Si el chat ya lo tiene otro, responde igual y el chat sigue a cargo de quien lo tenía.
- ✅ Endpoint `POST /conversations/:id/take`: siempre se puede tomar, aunque lo tenga otro asesor (la marca pasa al último que lo tomó). Sin Transferir ni Liberar (quitados a pedido: "están de más").
- ✅ `GET /conversations?assigned=mine|unassigned` queda en la API (útil para MCOB), pero el Inbox ya no lo usa. El administrador ve todo; no "toma" chats y responder no le quita el chat al asesor.
- ✅ Quitar a un asesor de un número devuelve sus chats a "Sin asignar".
- ✅ MCOB (API key o administrador) puede enviar a nombre de un asesor: `member_id` en `POST /messages/send` y `POST /conversations/:id/reply`. Aplica las mismas reglas (toma el chat si está libre; si lo atiende otro, envía igual sin cambiarlo; 400 si el asesor no es del número). Un asesor no puede enviar a nombre de otro (403). La relación asesor ↔ `member_id` la guarda MSEG (ver sección 4, "Accesos desde MSEG").
- ✅ Ficha 360° (`/contacts/:id/360`): historial completo del cliente, de todos los asesores, con `sent_by_name` (quién respondió).
- ✅ Tiempo real: `conversation:assigned` (cambió quién atiende el chat) y `account:members` (cambiaron los asesores del número) llegan a los asesores del número.
- ⬜ Rol **Supervisor**: ve todos los chats y reasigna. Hoy solo el administrador.

### Pantallas
- ✅ Cuentas WhatsApp y SMS: elegir uno o varios asesores (selector múltiple). `PATCH /…/assign` acepta `{member_ids: [...]}` y también el formato anterior `{member_id}`.
- ✅ Inbox: sin pestañas Míos / Sin asignar / Todos (quitadas a pedido). Franja bajo la cabecera con quién tomó el chat ("Ana tomó este chat · Igual puedes escribir") y botón Tomar; etiqueta "Sin asignar" o nombre del asesor en la lista de chats; nombre del asesor en cada mensaje enviado.
- ⬜ Cuentas email: elegir varios asesores.
- ⬜ (Opcional) Contador de no leídos por asesor: hoy el "no leído" es del chat (lo ve en cero quien lo abra).

---

## 2b. Contactos (`/dashboard/contacts`) 🟡 (arreglos hechos el 2026-12-02, sin commit)

**Ya funciona:**
- Identidad por documento, sin duplicados.
- Varios teléfonos y correos por contacto, cada uno con su principal.
- Listas muchos-a-muchos e importación desde Excel.
- Buscador global (documento, nombre, teléfono o correo) y "Nuevo contacto" global.
- Ficha 360°: historial de WhatsApp, SMS y email, y envío directo desde la ficha.
- Inbox → Contactos: el panel del chat busca el contacto por teléfono y enlaza a la ficha 360°.

**Hecho:**
- ✅ **Editar el contacto:** botón "Editar" en la ficha 360° y `PATCH /contacts/:id` (documento, nombre, apellido). Rechaza un documento que ya tiene otro contacto.
- ✅ **Textos de confirmación corregidos:** "Quitar de la lista" y "Eliminar lista" aclaran que los contactos no se borran.
- ✅ **Buscador dentro de una lista:** ahora busca en el servidor, en toda la lista (`GET /lists/:id/contacts?q=`).
- ✅ **"Agregar a contactos" desde el Inbox:** abre "Nuevo contacto" con el teléfono (y su país) y el nombre ya puestos.
- ✅ **"Abrir chat" desde la ficha 360°:** lleva al chat en el Inbox (`/dashboard/inbox?c=<id>`).
- ✅ **Ficha 360°, mensajes por canal:**
  - Los mensajes WA/SMS se emparejan por la conversación del teléfono normalizado. Antes se comparaba el número tal como se guardó y se perdían mensajes guardados como `51...`, `+51 9..` o sin código de país.
  - Las campañas de WhatsApp/SMS ya no aparecen como "Email". Antes también inflaban el contador de emails enviados.
  - Ahora se ven los envíos de campañas WhatsApp/SMS sin asistente IA. Antes no aparecían en la ficha. También los que no salieron, con su motivo (ej. "El número no tiene WhatsApp").
  - El saludo de una campaña con IA sale una sola vez y con el nombre de la campaña.
  - Adjuntos (imagen, audio, documento) y números mostrados en un solo formato.
- ✅ Probado en local con un contacto de prueba (documento `99999901`, nombre "PRUEBA360").

**Falta:**
- ⬜ Permisos por rol (depende del punto 1): definir si un asesor puede ver, crear o eliminar contactos e importar listas.
- ⬜ El texto de los mensajes de campañas WhatsApp/SMS sin IA no se guarda (se arma con las variables al enviar). La ficha muestra campaña, número y estado, pero no el texto. Guardar el texto final en `campaign_jobs` para mostrarlo.
- ⬜ Las campañas de WhatsApp sin IA y las de SMS no crean conversación: si el cliente responde, el chat empieza con su respuesta, sin el mensaje de la campaña. Evaluar registrarlas también como mensaje de la conversación.
- ✅ (Global) Manejador de errores común en `app.js`: los errores de validación (zod) y los ids mal formados responden 400 con un mensaje claro, ya no 500.

**Con MCOB:** Contactos no se usa para los clientes de MCOB (MCOB manda sobre los clientes). Sirve para el uso propio del orquestador: campañas, listas y datos para el asistente IA.

---

## 2c. Chat WhatsApp / SMS (Inbox) 🟡 (revisado y probado el 2026-12-02, sin commit)

**Probado en local:** 54 pruebas automáticas, todas OK. Se usaron gateways simulados de SMS (SMS Gate) y de WhatsApp (Evolution), sin envíos reales. Script en el scratchpad de la sesión: `chat-tests.mjs`.

**Corregido:**
- ✅ Webhook SMS: leía `payload.id` y `payload.phoneNumber`, pero SMS Gate manda `payload.messageId` y `payload.sender`. Por eso los avisos de **entregado/fallido** por webhook nunca se aplicaban. Ahora acepta los dos formatos.
- ✅ Webhook SMS: los **reintentos** del gateway duplicaban mensajes y no-leídos. Ahora no.
- ✅ SMS o WhatsApp entrante en un chat **cerrado** lo reabre. Antes el SMS quedaba oculto en "Cerradas".
- ✅ Responder o escribir a un chat cerrado lo reabre.
- ✅ Un chat **nuevo** nacía con 0 no leídos (sin globito). Ahora nace con 1.
- ✅ Un SMS que el gateway aceptó y luego el **operador no entregó** ahora queda en el historial con "!" y el motivo al pasar el mouse. Antes desaparecía al refrescar.
- ✅ SMS vacío o solo con adjunto: responde 400 con un mensaje claro (antes 502).
- ✅ Números: un celular peruano **sin +51** (`966000333`, como los guarda MCOB) se completa como `+51966000333`. Antes se leía como +966 (Arabia Saudita). "Nuevo mensaje" envía y guarda siempre el número homologado.
- ✅ WhatsApp (Baileys): chats que llegan como **LID** usan el número real (`remoteJidAlt`). Así el chat no se guarda con un número falso.
- ✅ WhatsApp (Baileys): los documentos se envían con su tipo (PDF, Word…) y extensión. Antes salían como "archivo" sin tipo.
- ✅ WhatsApp (Evolution): los adjuntos se enviaban como texto vacío. Corregido.
- ✅ Permisos de asesor y errores 400/404 (ver puntos 1 y 2b).

**Falta / a tener en cuenta:**
- ⬜ Probar con teléfonos reales en producción, con un número de prueba: envío y recepción por WhatsApp (Baileys) y por SMS, y los checks ✓✓. Baileys no se puede simular en local.
- ⬜ Firma del webhook SMS (punto 1).
- ⬜ La lista del Inbox muestra el teléfono y no el nombre del contacto cuando el chat no trae nombre (los SMS nunca lo traen). El panel derecho sí reconoce el contacto. Mostrar el nombre de Contactos en la lista.
- ⬜ El mismo cliente tiene un chat por cada número nuestro que le escribe (por diseño). Con MCOB se decidió "un chat por teléfono del cliente": ver punto 4.
- ✅ El contador diario `sent_today` de WhatsApp y SMS no se reiniciaba nunca (solo el de email). Las campañas dejaban de usar el número al llegar a su límite. Ahora se reinicia a medianoche.
- ⬜ El canal en vivo (SSE) recibe el token por la URL. Está documentado como mejora futura.

---

## 3. Chatbot con IA (asistentes) ⏸️ en pausa

**Ya funciona:**
- asistentes por número o campaña, con prompt y variables del Excel;
- horario y días activos;
- reglas para no inventar datos;
- el cliente lo apaga escribiendo "baja" o "stop";
- cierre por inactividad y puesta al día de los mensajes que llegaron mientras estaba apagado.

**Falta para que funcione bien:**
- ⬜ **Derivación a asesor:** los campos de la pantalla (número de derivación, palabras que piden asesor, timeout) se guardan pero **el código no los usa**. Si el cliente escribe "asesor", el bot sigue respondiendo.
- ⬜ Cuando el cliente pide un asesor, o el bot no sabe la respuesta:
  - el bot se calla;
  - el chat pasa a **"Sin asignar"** (depende del punto 2);
  - si nadie lo toma en X minutos, se alerta al supervisor.
- ⬜ Si un asesor escribe desde el Inbox, pausar la IA en ese chat. Hoy el bot sigue respondiendo a la par del asesor.
- ⬜ Botón **Pausar IA / Reanudar IA** por chat en el Inbox. El campo `conversations.ai_enabled` ya existe, pero no hay botón.
- ⬜ (Opcional) Bot en SMS. Hoy solo funciona en WhatsApp.
- ⬜ (Opcional) Menús fijos, por ejemplo "1) Ver deuda 2) Pagar 3) Hablar con asesor".
- ⬜ (Opcional) Base de preguntas frecuentes y consulta de datos en vivo (por ejemplo, el saldo actualizado en el CRM).

---

## 4. Integración con MCOB (CRM de Cobranzas) ⏸️ para más adelante

### Accesos desde MSEG ✅ (orquestador + MSEG; MCOB pendiente)
- Los accesos (qué números atiende cada asesor) se dan **en el orquestador**. MSEG solo vincula "usuario MSEG ↔ asesor".
- Migración 042: `api_keys.scope` (`full` | `integracion`) y tabla `integracion_vinculos` (empresa + canal whatsapp|sms + usuario externo → asesor; un asesor por usuario y canal).
- La clave de tipo `integracion` solo sirve en rutas con `config.integracion = true` (403 en el resto y en `/events`).
- Rutas `/integracion/*`: `estado` (probar conexión), `asesores?canal=` (con sus números de ese canal), `vinculos/:canal/:usuarioExterno` (GET / PUT / DELETE).
- MSEG (repo `Interactiva/seguridad`): proveedor "KUBO ORQUESTADOR", la clave se guarda cifrada y "Probar conexión"; en WhatsApp/SMS Usuario se elige el asesor y sus números del canal se ven en solo lectura. Script: `MSEG/docs/sql_integracion_kubo_orquestador.sql` + appSetting `WSP_ID_PROVEEDOR_KUBO`.
- ⬜ MCOB: leer `WSP_MEMBER_ID_VC` en `SP_LOGIN_OBTENER_WSP`, quitar `switch (10)`, chat embebido con token corto (`/embed/sessions`, todavía no existe), enviar con `member_id`.

Diseño completo en el doc: [Integración Orquestador ↔ CRM de Cobranzas (MCOB)](https://claude.ai/artifact/MPcTNvEDqErpqKTYKyYPNd).

Resumen:
- El orquestador guarda y transporta los mensajes. **MCOB decide** quién ve el chat, a quién se avisa y quién responde.
- **Chat embebido** en la pestaña "Multicanalidad" de la pantalla de gestión del cliente:
  - página `/embed/chat` dentro de un iframe;
  - token de 15 minutos emitido por `POST /api/v1/embed/sessions` con una API key;
  - el token va limitado a un usuario de MCOB, un cliente, sus permisos y los números que puede usar.
- **Un chat por teléfono del cliente**, sin separar por proveedor ni cartera (decisión aceptada).
- Formas de asignación en MCOB:
  - **directa al cliente:** ve el chat y siempre recibe el aviso;
  - **por supervisor y cartera:** ve el chat y recibe el aviso solo si fue el último que le escribió;
  - **supervisor:** ve todo y recibe las respuestas que nadie tomó;
  - **jefe:** ve el chat, sin avisos.
- Orden de avisos:
  1. asesor directo;
  2. último que escribió en 7 días;
  3. bandeja "Respuestas pendientes" con Tomar;
  4. alerta al supervisor tras X minutos.

**Clientes de MCOB que no están en Contactos:** no es problema. El chat se identifica por el **teléfono**, no por el contacto, así que no hay que copiar los clientes de MCOB a Contactos (serían dos fuentes de verdad).
- ⬜ Normalizar los teléfonos que vienen de MCOB (`CARGA.TBL_TELEFONO.DES_TEL_VC`, texto libre) al formato del orquestador (`+51999111222`). Si llega `999 111 222` sin código de país, se debe completar con `+51`. Si no, no encontraría el chat o crearía uno duplicado.
- ⬜ Que el token del chat embebido lleve el nombre y documento del cliente de MCOB, para mostrarlos en el chat aunque no exista en Contactos.
- ⬜ Si en el futuro hay varios números de envío: hoy cada número tiene su propio chat con el cliente. La vista de MCOB debe juntar todos los chats de ese teléfono en una sola línea de tiempo.

**Preguntas abiertas** (confirmar con el equipo de MCOB):
- ⬜ ¿En qué tabla y SP guarda MCOB la asignación por supervisor y cartera?
- ⬜ ¿Cuántos días cuenta "el último que escribió" (propuesta: 7) y cuántos minutos espera la bandeja antes de alertar al supervisor?
- ⬜ Las demás preguntas abiertas del doc.

**Huecos de seguridad encontrados en MCOB** (los tiene que arreglar el equipo de MCOB):
- validación de acceso al cliente comentada (`GCC.BL/BL_DATOS_GESTION.cs:36-43`);
- `VALIDA_SESSION` siempre devuelve true;
- SignalR toma el `userId` de la URL sin validarlo;
- endpoints externos sin autenticación.

---

## Notas de entorno local

- Docker: `kubo_postgres` (5433) y `kubo_redis` (6380). Choca con los contenedores de `contactai`, así que hay que detenerlos antes.
- `apps/api/.env` debe apuntar a la BD **local**. Nunca migrar ni hacer seed contra producción sin confirmarlo.
- `DISABLE_WORKERS=true` en local: no corren campañas ni crons.
- `BAILEYS_AUTOSTART=true` reconecta los teléfonos vinculados. Ojo: el bot responde de verdad si hay un asistente activo en ese número.
