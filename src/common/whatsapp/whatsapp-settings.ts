import type { ConfigService } from '@nestjs/config';
import type { Environment } from '../config/environment';
import { internationalWhatsAppNumber } from './whatsapp-number';

export function whatsappSender(config: ConfigService<Environment, true>) {
  const mode = config.get('WHATSAPP_MODE', { infer: true });
  if (mode !== 'test' && mode !== 'live') return null;
  const id = config.get('WHATSAPP_PHONE_NUMBER_ID', { infer: true });
  const accountId = config.get('WHATSAPP_BUSINESS_ACCOUNT_ID', { infer: true });
  const recipients = mode === 'test'
    ? new Set(config.get('WHATSAPP_TEST_RECIPIENTS', { infer: true }).split(',').flatMap((value) => {
      const number = internationalWhatsAppNumber(value);
      return number ? [number] : [];
    }))
    : null;
  return { id, accountId, recipients };
}

export type WhatsAppSender = NonNullable<ReturnType<typeof whatsappSender>>;
