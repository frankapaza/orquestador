// Logos de canal: WhatsApp (círculo verde con el globo y el teléfono) y SMS
// (cuadrado redondeado violeta con globo de mensaje). Se distinguen por FORMA,
// no solo por color, para que el canal se reconozca de un vistazo.
import { cn } from '@/lib/utils'

export function WhatsAppIcon({ size = 16, className, title = 'WhatsApp', decorative = false }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className={cn('shrink-0', className)}
      {...(decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': title })}>
      <circle cx="12" cy="12" r="12" fill="#25D366" />
      <path d="M12 5.2a6.8 6.8 0 0 0-5.86 10.25L5.3 18.7l3.33-.82A6.8 6.8 0 1 0 12 5.2z"
        fill="none" stroke="#fff" strokeWidth="1.5" strokeLinejoin="round" />
      <path fill="#fff" d="M9.6 9.1c.2-.4.4-.4.6-.4h.4c.1 0 .3 0 .4.3l.5 1.2c.1.2 0 .3-.1.5l-.3.4c-.1.1-.1.2 0 .4.5.8 1.1 1.4 1.9 1.8.2.1.3.1.4 0l.4-.5c.1-.2.3-.2.5-.1l1.1.5c.2.1.3.2.3.3 0 .5-.2 1-.6 1.2-.5.3-1.1.4-2.2 0-1.5-.6-2.6-1.8-3.2-2.9-.5-.9-.4-1.6-.1-1.9z" />
    </svg>
  )
}

export function SmsIcon({ size = 16, className, title = 'SMS', decorative = false }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className={cn('shrink-0', className)}
      {...(decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': title })}>
      <rect width="24" height="24" rx="6" fill="#6D28D9" />
      <path fill="#fff" d="M6.5 7h11A1.5 1.5 0 0 1 19 8.5v6.5a1.5 1.5 0 0 1-1.5 1.5H11l-3.4 2.6v-2.6H6.5A1.5 1.5 0 0 1 5 15V8.5A1.5 1.5 0 0 1 6.5 7z" />
      <circle cx="9" cy="11.8" r="1.1" fill="#6D28D9" />
      <circle cx="12" cy="11.8" r="1.1" fill="#6D28D9" />
      <circle cx="15" cy="11.8" r="1.1" fill="#6D28D9" />
    </svg>
  )
}

// Logo del canal ('whatsapp' | 'sms').
export function ChannelLogo({ channel, ...props }) {
  return channel === 'sms' ? <SmsIcon {...props} /> : <WhatsAppIcon {...props} />
}

// Insignia del canal para la esquina de un avatar (opción A del rediseño):
// círculo para WhatsApp, cuadrado redondeado para SMS, con borde del fondo.
export function ChannelAvatarBadge({ channel, size = 18, className }) {
  const frame = size + 4
  return (
    <span
      className={cn('absolute -bottom-1 -right-1 flex items-center justify-center bg-card',
        channel === 'sms' ? 'rounded-[7px]' : 'rounded-full', className)}
      style={{ width: frame, height: frame }}>
      <ChannelLogo channel={channel} size={size} />
    </span>
  )
}
