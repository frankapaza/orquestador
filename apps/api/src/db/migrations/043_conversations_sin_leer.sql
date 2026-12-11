-- Índice parcial para la campana de MCOB (GET /integracion/pendientes): solo guarda
-- las conversaciones con mensajes sin leer, que son pocas aunque la tabla tenga
-- decenas de miles de chats de campañas. Así la consulta no recorre todo el cliente.
CREATE INDEX IF NOT EXISTS idx_conversations_sin_leer
  ON conversations (account_id, last_message_at DESC)
  WHERE unread_count > 0;
