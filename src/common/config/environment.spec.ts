import { validateEnvironment } from './environment';

describe('environment validation', () => {
  it('keeps credential-free local test execution available', () => {
    expect(validateEnvironment({ NODE_ENV: 'test' })).toMatchObject({
      NODE_ENV: 'test',
      PORT: 3000,
    });
  });

  it('fails closed when production providers and secrets are absent', () => {
    expect(() => validateEnvironment({ NODE_ENV: 'production' })).toThrow();
  });

  it('keeps the API available when optional email, AI, and migration settings are absent', () => {
    expect(validateEnvironment({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://database.example/app',
      SUPABASE_URL: 'https://project.supabase.co',
      SUPABASE_SECRET_KEY: 'secret-key',
      COOKIE_SECRET: 'a-production-cookie-secret-with-more-than-32-characters',
      DATA_ENCRYPTION_KEY: 'a-production-data-encryption-key',
    })).toMatchObject({
      DIRECT_DATABASE_URL: '',
      OPENAI_API_KEY: '',
      EMAIL_FROM: '',
    });
  });

  it('keeps the API available when a cron secret is too short for scheduled jobs', () => {
    expect(validateEnvironment({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://database.example/app',
      SUPABASE_URL: 'https://project.supabase.co',
      SUPABASE_SECRET_KEY: 'secret-key',
      COOKIE_SECRET: 'a-production-cookie-secret-with-more-than-32-characters',
      DATA_ENCRYPTION_KEY: 'a-production-data-encryption-key',
      CRON_SECRET: 'openssl rand -hex 32',
    }).CRON_SECRET).toBe('openssl rand -hex 32');
  });

  it('parses provider-neutral SMTP settings without treating false as true', () => {
    expect(
      validateEnvironment({
        NODE_ENV: 'test',
        EMAIL_PROVIDER: 'smtp',
        SMTP_SECURE: 'false',
      }),
    ).toMatchObject({
      EMAIL_PROVIDER: 'smtp',
      SMTP_PORT: 587,
      SMTP_SECURE: false,
      COOKIE_SAME_SITE: 'lax',
    });
  });

  it('accepts a fully configured SMTP production environment', () => {
    expect(
      validateEnvironment({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://database.example/app',
        DIRECT_DATABASE_URL: 'postgresql://database.example/app',
        SUPABASE_URL: 'https://project.supabase.co',
        SUPABASE_SECRET_KEY: 'secret-key',
        SUPABASE_STORAGE_BUCKET: 'event-documents',
        OPENAI_API_KEY: 'openai-key',
        EMAIL_PROVIDER: 'smtp',
        EMAIL_FROM: 'Feliam <concierge@example.com>',
        SMTP_HOST: 'smtp.example.com',
        SMTP_USER: 'smtp-user',
        SMTP_PASSWORD: 'smtp-password',
        COOKIE_SECRET: 'a-production-cookie-secret-with-more-than-32-characters',
        COOKIE_SAME_SITE: 'none',
        DATA_ENCRYPTION_KEY: 'a-production-data-encryption-key',
      }),
    ).toMatchObject({
      EMAIL_PROVIDER: 'smtp',
      RESEND_API_KEY: '',
      SMTP_PORT: 587,
      COOKIE_SAME_SITE: 'none',
    });
  });

  const whatsappEnvironment = {
    PUBLIC_APP_URL: 'https://app.example.com',
    DATA_ENCRYPTION_KEY: 'data-encryption-key',
    WHATSAPP_TEST_BUSINESS_ACCOUNT_ID: '111',
    WHATSAPP_TEST_PHONE_NUMBER_ID: '222',
    WHATSAPP_TEST_ACCESS_TOKEN: 'sandbox-token',
    WHATSAPP_TEST_APP_SECRET: 'sandbox-app-secret',
    WHATSAPP_TEST_VERIFY_TOKEN: 'sandbox-verification-token-at-least-32-characters',
    WHATSAPP_TEST_RECIPIENTS: '+15550000001,+15550000002',
    WHATSAPP_LIVE_BUSINESS_ACCOUNT_ID: '333',
    WHATSAPP_LIVE_PHONE_NUMBER_ID: '444',
    WHATSAPP_LIVE_ACCESS_TOKEN: 'production-token',
    WHATSAPP_LIVE_APP_SECRET: 'production-app-secret',
    WHATSAPP_LIVE_VERIFY_TOKEN: 'production-verification-token-at-least-32-characters',
  };

  it.each([
    ['test', '111', '222', 'sandbox'],
    ['live', '333', '444', 'production'],
  ])('loads the complete %s sender selected by the mode', (mode, accountId, phoneId, prefix) => {
    expect(validateEnvironment({ ...whatsappEnvironment, WHATSAPP_MODE: mode })).toMatchObject({
      WHATSAPP_BUSINESS_ACCOUNT_ID: accountId,
      WHATSAPP_PHONE_NUMBER_ID: phoneId,
      WHATSAPP_ACCESS_TOKEN: `${prefix}-token`,
      WHATSAPP_APP_SECRET: `${prefix}-app-secret`,
      WHATSAPP_VERIFY_TOKEN: `${prefix}-verification-token-at-least-32-characters`,
    });
  });

  it.each(['v1', 'test_v1'])('upgrades legacy %s template names to the in-chat layout', suffix => {
    expect(validateEnvironment({
      ...whatsappEnvironment, WHATSAPP_MODE: 'test',
      WHATSAPP_INVITATION_TEMPLATE: `feliam_event_invitation_${suffix}`,
      WHATSAPP_UPDATE_TEMPLATE: `feliam_event_update_${suffix}`,
    })).toMatchObject({
      WHATSAPP_INVITATION_TEMPLATE: 'feliam_event_invitation_v2',
      WHATSAPP_UPDATE_TEMPLATE: 'feliam_event_update_v2',
    });
  });

  it('requires the active sender credentials when both environments are configured', () => {
    expect(() => validateEnvironment({
      ...whatsappEnvironment,
      WHATSAPP_MODE: 'live',
      WHATSAPP_LIVE_ACCESS_TOKEN: '',
      WHATSAPP_ACCESS_TOKEN: 'old-token',
    })).toThrow(/WHATSAPP_ACCESS_TOKEN/);
  });
});
