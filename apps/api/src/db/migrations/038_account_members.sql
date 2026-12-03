-- Un número (WhatsApp / SMS) puede estar asignado a VARIOS asesores: todos ven y
-- responden las mismas conversaciones de ese número.
--
-- Antes la asignación era una sola columna (assigned_member_id → un asesor por
-- número). Esa columna se CONSERVA por compatibilidad (la app la mantiene igual
-- al primer asesor de la lista), pero la fuente de verdad pasa a ser estas tablas.

CREATE TABLE IF NOT EXISTS whatsapp_account_members (
  account_id  UUID NOT NULL REFERENCES whatsapp_accounts(id) ON DELETE CASCADE,
  member_id   UUID NOT NULL REFERENCES client_members(id)   ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, member_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_account_members_member ON whatsapp_account_members(member_id);

CREATE TABLE IF NOT EXISTS sms_account_members (
  account_id  UUID NOT NULL REFERENCES sms_accounts(id)    ON DELETE CASCADE,
  member_id   UUID NOT NULL REFERENCES client_members(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, member_id)
);
CREATE INDEX IF NOT EXISTS idx_sms_account_members_member ON sms_account_members(member_id);

-- Traspasar las asignaciones actuales (nadie pierde acceso).
INSERT INTO whatsapp_account_members (account_id, member_id)
SELECT id, assigned_member_id FROM whatsapp_accounts WHERE assigned_member_id IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO sms_account_members (account_id, member_id)
SELECT id, assigned_member_id FROM sms_accounts WHERE assigned_member_id IS NOT NULL
ON CONFLICT DO NOTHING;
