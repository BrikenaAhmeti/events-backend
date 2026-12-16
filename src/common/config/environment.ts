import { z } from 'zod';
import { internationalWhatsAppNumber } from '../whatsapp/whatsapp-number';

const optionalUrl = z.string().url().or(z.literal('')).default('');

// Both sender accounts now use the same WhatsApp-only layout. Migrate the old
// environment names too, since those templates require a QR header and a URL.
function whatsappTemplate(kind: 'invitation' | 'update') {
  const base = `feliam_event_${kind}`;
  return z.string().regex(/^[a-z0-9_]+$/).default(`${base}_v2`).transform((name) =>
    name === `${base}_v1` || name === `${base}_test_v1` ? `${base}_v2` : name);
}

export const environmentSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PRODUCT_NAME: z.string().min(1).max(100).default('Feliam'),
    PORT: z.coerce.number().int().positive().default(3000),
    FRONTEND_URL: z.string().url().default('http://localhost:5173'),
    PUBLIC_APP_URL: z.string().url().default('http://localhost:5173'),
    DATABASE_URL: z.string().default(''),
    DIRECT_DATABASE_URL: z.string().default(''),
    SUPABASE_URL: optionalUrl,
    SUPABASE_SECRET_KEY: z.string().default(''),
    SUPABASE_STORAGE_BUCKET: z.string().default('events-files'),
    OPENAI_API_KEY: z.string().default(''),
    OPENAI_MODEL: z.string().default('gpt-5.6'),
    OPENAI_EMBEDDING_MODEL: z.string().default('text-embedding-3-small'),
    EMAIL_PROVIDER: z.enum(['resend', 'smtp']).default('smtp'),
    RESEND_API_KEY: z.string().default(''),
    EMAIL_FROM: z.string().default(''),
    EMAIL_REPLY_TO: z.string().email().default('info@feliam.com'),
    EMAIL_WEBSITE_URL: z
      .string()
      .url()
      .refine((value) => new URL(value).protocol === 'https:', 'Use an HTTPS website URL')
      .default('https://feliam.com'),
    SMTP_HOST: z.string().default(''),
    SMTP_PORT: z.coerce.number().int().positive().default(587),
    SMTP_SECURE: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    SMTP_USER: z.string().default(''),
    SMTP_PASSWORD: z.string().default(''),
    WHATSAPP_MODE: z.enum(['off', 'test', 'live']).default('off'),
    WHATSAPP_GRAPH_API_VERSION: z.string().regex(/^v\d+\.\d+$/).default('v27.0'),
    WHATSAPP_BUSINESS_ACCOUNT_ID: z.string().trim().default(''),
    WHATSAPP_PHONE_NUMBER_ID: z.string().trim().default(''),
    WHATSAPP_ACCESS_TOKEN: z.string().trim().default(''),
    WHATSAPP_APP_SECRET: z.string().trim().default(''),
    WHATSAPP_VERIFY_TOKEN: z.string().trim().default(''),
    WHATSAPP_TEST_RECIPIENTS: z.string().trim().default(''),
    WHATSAPP_INVITATION_TEMPLATE: whatsappTemplate('invitation'),
    WHATSAPP_UPDATE_TEMPLATE: whatsappTemplate('update'),
    WHATSAPP_TEMPLATE_LANGUAGE: z.string().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/).default('en_US'),
    COOKIE_SECRET: z.string().min(32).default('development-only-secret-change-me-now'),
    COOKIE_DOMAIN: z.string().default(''),
    COOKIE_SAME_SITE: z.enum(['lax', 'none', 'strict']).default('lax'),
    DATA_ENCRYPTION_KEY: z.string().default(''),
    CRON_SECRET: z.string().default(''),
  })
  .superRefine((environment, context) => {
    if (environment.WHATSAPP_MODE !== 'off') {
      const requirements = {
        WHATSAPP_BUSINESS_ACCOUNT_ID: /^\d+$/.test(environment.WHATSAPP_BUSINESS_ACCOUNT_ID),
        WHATSAPP_PHONE_NUMBER_ID: /^\d+$/.test(environment.WHATSAPP_PHONE_NUMBER_ID),
        WHATSAPP_ACCESS_TOKEN: Boolean(environment.WHATSAPP_ACCESS_TOKEN),
        WHATSAPP_APP_SECRET: Boolean(environment.WHATSAPP_APP_SECRET),
        WHATSAPP_VERIFY_TOKEN: environment.WHATSAPP_VERIFY_TOKEN.length >= 32,
        DATA_ENCRYPTION_KEY: Boolean(environment.DATA_ENCRYPTION_KEY),
      };
      for (const [field, valid] of Object.entries(requirements)) {
        if (!valid) context.addIssue({ code: 'custom', path: [field], message: 'Required for WhatsApp messaging' });
      }
      if (environment.WHATSAPP_MODE === 'test' &&
        !environment.WHATSAPP_TEST_RECIPIENTS.split(',').every(internationalWhatsAppNumber))
        context.addIssue({
          code: 'custom', path: ['WHATSAPP_TEST_RECIPIENTS'],
          message: 'List the approved test recipients in international format, separated by commas',
        });
    }
    if (environment.NODE_ENV !== 'production') return;
    const required = [
      'DATABASE_URL',
      'SUPABASE_URL',
      'SUPABASE_SECRET_KEY',
      'DATA_ENCRYPTION_KEY',
    ] as const;
    for (const field of required) {
      if (!environment[field])
        context.addIssue({
          code: 'custom',
          path: [field],
          message: 'Required in production',
        });
    }
    if (environment.COOKIE_SECRET === 'development-only-secret-change-me-now')
      context.addIssue({
        code: 'custom',
        path: ['COOKIE_SECRET'],
        message: 'Replace the development cookie secret in production',
      });
  });

export type Environment = z.infer<typeof environmentSchema>;

const whatsappCredentialFields = [
  'BUSINESS_ACCOUNT_ID', 'PHONE_NUMBER_ID', 'ACCESS_TOKEN', 'APP_SECRET', 'VERIFY_TOKEN',
] as const;

export function validateEnvironment(value: Record<string, unknown>): Environment {
  const mode = value.WHATSAPP_MODE;
  const hasSeparateSenders = whatsappCredentialFields.some((field) =>
    value[`WHATSAPP_TEST_${field}`] || value[`WHATSAPP_LIVE_${field}`],
  );
  if (!hasSeparateSenders || (mode !== 'test' && mode !== 'live')) return environmentSchema.parse(value);

  const selected = Object.fromEntries(whatsappCredentialFields.map((field) => [
    `WHATSAPP_${field}`, value[`WHATSAPP_${mode.toUpperCase()}_${field}`],
  ]));
  return environmentSchema.parse({ ...value, ...selected });
}
