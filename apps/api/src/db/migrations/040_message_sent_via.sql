-- Origen de cada mensaje saliente, para mostrar en el chat quién lo envió:
--   member    = un asesor desde la plataforma (ver sent_by_member_id)
--   admin     = el administrador desde la plataforma
--   api       = un sistema externo con API key (p. ej. MCOB sin member_id)
--   device    = escrito directamente en el celular / gateway, fuera de la plataforma
--   assistant = respuesta automática del asistente IA
--   campaign  = saludo de una campaña
-- NULL = mensajes anteriores a esta migración (origen desconocido).
ALTER TABLE messages ADD COLUMN IF NOT EXISTS sent_via VARCHAR(20);

UPDATE messages SET sent_via = 'member'
 WHERE sent_via IS NULL AND sent_by_member_id IS NOT NULL;

UPDATE messages SET sent_via = 'campaign'
 WHERE sent_via IS NULL AND direction = 'outbound' AND campaign_id IS NOT NULL;
