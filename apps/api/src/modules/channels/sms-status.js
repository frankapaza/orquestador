// Seguimiento del estado de un SMS saliente consultando al gateway (SMS Gate).
//
// El gateway avisa por webhook (sms:sent / sms:delivered / sms:failed), pero ese
// webhook solo llega si la URL pública del servidor es alcanzable (en local nunca
// llega, y si el teléfono está registrado en otro entorno, llega allá). Este
// seguimiento consulta GET /message/:id unas pocas veces tras el envío y actualiza
// el check del Inbox en vivo: ✓ enviado → ✓✓ entregado, o ! fallido.
// Es best-effort y en memoria: si la API se reinicia, el webhook sigue cubriendo.
import { AndroidSmsAdapter } from './adapters/android-sms.adapter.js'
import { updateMessageStatus, markMessageFailed } from './message.service.js'

// Consultas a los 5 s, 15 s, 45 s, 2 min y 10 min del envío.
const ESPERAS_MS = [5_000, 10_000, 30_000, 75_000, 480_000]

export function seguirEstadoSms({ account, clientId, externalId }) {
  if (!externalId || !account?.gateway_url) return
  let intento = 0

  const consultar = async () => {
    try {
      const r = await new AndroidSmsAdapter(account).getStatus(externalId)
      const estado = r?.state
      if (estado === 'Delivered') {
        await updateMessageStatus(clientId, externalId, 'delivered')
        return // estado final
      }
      if (estado === 'Failed') {
        const motivo = r?.recipients?.find(x => x.error)?.error ?? 'El operador no entregó el SMS'
        await markMessageFailed(clientId, externalId, motivo)
        return // estado final
      }
      if (estado === 'Sent') await updateMessageStatus(clientId, externalId, 'sent')
    } catch { /* error transitorio: se reintenta en la siguiente consulta */ }

    intento += 1
    if (intento < ESPERAS_MS.length) programar()
  }

  const programar = () => {
    const t = setTimeout(consultar, ESPERAS_MS[intento])
    t.unref?.() // no retrasa el apagado del proceso
  }
  programar()
}
