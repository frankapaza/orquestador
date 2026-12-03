-- Índice para paginar los mensajes de una conversación (scroll hacia arriba en el
-- Inbox): "los N más recientes" y "los N anteriores a (created_at, id)" se
-- resuelven leyendo solo esa página, aunque el chat tenga miles de mensajes.
CREATE INDEX IF NOT EXISTS idx_messages_conv_created
  ON messages (conversation_id, created_at DESC, id DESC);
