-- Atención compartida de un número con varios asesores:
--   * conversations.assigned_member_id: el asesor que TIENE el chat ("Tomar").
--     NULL = "Sin asignar": lo ven todos los asesores del número.
--   * messages.sent_by_member_id: qué asesor envió cada mensaje (NULL = admin,
--     campaña, bot, API o el propio celular).
-- Si se borra un asesor, sus chats vuelven a "Sin asignar" y sus mensajes quedan
-- sin autor (ON DELETE SET NULL); nada se pierde.

ALTER TABLE conversations ADD COLUMN IF NOT EXISTS assigned_member_id UUID REFERENCES client_members(id) ON DELETE SET NULL;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS assigned_at        TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_conversations_assigned_member
  ON conversations(assigned_member_id) WHERE assigned_member_id IS NOT NULL;

ALTER TABLE messages ADD COLUMN IF NOT EXISTS sent_by_member_id UUID REFERENCES client_members(id) ON DELETE SET NULL;

-- Números con UN solo asesor: sus chats quedan con ese asesor (igual que hoy).
-- Con varios asesores, los chats existentes quedan "Sin asignar".
UPDATE conversations c
   SET assigned_member_id = x.member_id, assigned_at = now()
  FROM (
    SELECT account_id, (array_agg(member_id))[1] AS member_id
      FROM (
        SELECT account_id, member_id FROM whatsapp_account_members
        UNION ALL
        SELECT account_id, member_id FROM sms_account_members
      ) t
     GROUP BY account_id
    HAVING count(*) = 1
  ) x
 WHERE c.account_id = x.account_id
   AND c.assigned_member_id IS NULL
   AND NOT c.is_group; -- los grupos no tienen asesor a cargo
