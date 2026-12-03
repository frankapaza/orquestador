-- Tipo de número SMS, espejo de whatsapp_accounts.role:
--   'campaign' → envíos masivos (campañas SMS)
--   'advisor'  → conversaciones 1 a 1 (Individual) en el Inbox
-- Las cuentas existentes quedan como 'campaign' para que las campañas SMS en curso
-- sigan encontrando gateway (pickSmsAccount filtrará por este rol).
ALTER TABLE sms_accounts ADD COLUMN IF NOT EXISTS role VARCHAR(50) DEFAULT 'campaign';
UPDATE sms_accounts SET role = 'campaign' WHERE role IS NULL;
