-- Integración con otros sistemas (por ejemplo, el módulo de seguridad de Kubo).
--
-- 1) Tipo de API key ("scope"):
--      full        → acceso completo a la API (la que ya existía).
--      integracion → solo las rutas /integracion/* (vincular asesores con
--                    usuarios de otro sistema).
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS scope VARCHAR(20) NOT NULL DEFAULT 'full';

-- 2) Vínculo "usuario de otro sistema ↔ asesor", POR CANAL (whatsapp | sms).
--    Un sistema externo puede vincular a su usuario con un asesor para WhatsApp y
--    con otro (o el mismo) para SMS, sin que uno pise al otro. No es un secreto:
--    los accesos (qué números atiende cada asesor) se siguen dando aquí, en
--    whatsapp_account_members / sms_account_members.
CREATE TABLE IF NOT EXISTS integracion_vinculos (
  client_id           UUID         NOT NULL REFERENCES clients(id)        ON DELETE CASCADE,
  canal               VARCHAR(20)  NOT NULL CHECK (canal IN ('whatsapp', 'sms')),
  usuario_externo_id  INTEGER      NOT NULL,       -- id del usuario en el otro sistema
  usuario_externo     VARCHAR(100) NOT NULL,       -- su login (para mostrar)
  member_id           UUID         NOT NULL REFERENCES client_members(id) ON DELETE CASCADE,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, canal, usuario_externo_id)
);

-- Un asesor solo puede estar vinculado a un usuario externo por canal.
CREATE UNIQUE INDEX IF NOT EXISTS uq_integracion_vinculos_member
  ON integracion_vinculos (client_id, canal, member_id);
