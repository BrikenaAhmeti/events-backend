import { VersioningType, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { Prisma } from '@prisma/client';
import cookieParser from 'cookie-parser';
import { createHmac } from 'node:crypto';
import type { Server } from 'node:http';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { validateEnvironment } from '../src/common/config/environment';
import { PrismaService } from '../src/infrastructure/database/prisma.service';
import { WhatsAppWorker } from '../src/modules/whatsapp/whatsapp.worker';

describe('HTTP application boundary', () => {
  let app: INestApplication;
  const whatsapp = {
    WHATSAPP_MODE: 'test',
    WHATSAPP_BUSINESS_ACCOUNT_ID: '1234567890',
    WHATSAPP_PHONE_NUMBER_ID: '11111111',
    WHATSAPP_ACCESS_TOKEN: 'fixture-access-token',
    WHATSAPP_APP_SECRET: 'fixture-app-secret',
    WHATSAPP_VERIFY_TOKEN: 'fixture-webhook-token-with-32-characters',
    WHATSAPP_TEST_RECIPIENTS: '+1 202 555 0101',
  };
  const upsert = vi.fn<(args: Prisma.BackgroundJobUpsertArgs) => Promise<unknown>>().mockResolvedValue({});
  const updateDelivery = vi.fn().mockResolvedValue({ count: 1 });
  const webhookPath = '/api/v1/webhooks/whatsapp';

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue({
        $connect: () => Promise.resolve(),
        $disconnect: () => Promise.resolve(),
        $queryRaw: () => Promise.resolve([{ result: 1 }]),
        backgroundJob: { upsert },
        whatsAppDelivery: { updateMany: updateDelivery },
      })
      .overrideProvider(ConfigService)
      .useValue(new ConfigService(validateEnvironment({
        NODE_ENV: 'test', DATA_ENCRYPTION_KEY: 'fixture-data-key', PUBLIC_APP_URL: 'https://guest.example.test', ...whatsapp,
      })))
      .overrideProvider(WhatsAppWorker)
      .useValue({ tick: () => Promise.resolve(false) })
      .compile();

    app = module.createNestApplication({ rawBody: true });
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('reports application and database readiness', async () => {
    const server = app.getHttpServer() as Server;
    const response = await request(server).get('/api/v1/health').expect(200);
    const body = JSON.parse(response.text) as unknown;
    expect(body).toMatchObject({
      status: 'ready',
      checks: { application: 'up', database: 'up' },
    });
    expect(response.headers['x-request-id']).toBeTypeOf('string');
  });

  it('requires guest access before serving event notifications', async () => {
    const response = await request(app.getHttpServer() as Server)
      .get('/api/v1/guest/events/event-a/updates').expect(401);
    expect(JSON.parse(response.text) as unknown).toMatchObject({ code: 'GUEST_SESSION_REQUIRED' });
  });

  it('rejects state changes without a valid CSRF token', async () => {
    const server = app.getHttpServer() as Server;
    const response = await request(server)
      .post('/api/v1/auth/logout')
      .set('origin', 'http://localhost:5173')
      .expect(403);
    const body = JSON.parse(response.text) as unknown;
    expect(body).toMatchObject({
      statusCode: 403,
      code: 'CSRF_VALIDATION_FAILED',
    });
  });

  it('rejects a valid CSRF token presented from another origin', async () => {
    const server = app.getHttpServer() as Server;
    const agent = request.agent(server);
    const csrfResponse = await agent.get('/api/v1/auth/csrf').expect(200);
    const csrf = JSON.parse(csrfResponse.text) as { csrfToken: string };
    const response = await agent
      .post('/api/v1/auth/logout')
      .set('origin', 'https://attacker.example')
      .set('x-csrf-token', csrf.csrfToken)
      .expect(403);
    const body = JSON.parse(response.text) as unknown;
    expect(body).toMatchObject({ statusCode: 403, code: 'ORIGIN_NOT_ALLOWED' });
  });

  it('verifies the callback and requires an authentic signature for message events', async () => {
    const http = request(app.getHttpServer() as Server);
    await http.get(webhookPath).query({
      'hub.mode': 'subscribe', 'hub.verify_token': whatsapp.WHATSAPP_VERIFY_TOKEN, 'hub.challenge': '1234567',
    }).expect(200, '1234567');
    await http.get(webhookPath).query({
      'hub.mode': 'subscribe', 'hub.verify_token': 'wrong-token', 'hub.challenge': '1234567',
    }).expect(403);
    const response = await http.post(webhookPath).send({ object: 'whatsapp_business_account' }).expect(401);
    expect(JSON.parse(response.text) as unknown).toMatchObject({ code: 'WHATSAPP_INVALID_SIGNATURE' });
  });

  it('accepts Start chat only with a signed button payload and message context', async () => {
    const button = {
      id: 'wamid.start', from: '12025550101', timestamp: String(Math.floor(Date.now() / 1000)),
      type: 'button', button: { text: 'Start chat', payload: 'feliam_start_chat' }, context: { id: 'wamid.invitation' },
    };
    const body = JSON.stringify({
      object: 'whatsapp_business_account', entry: [{
        id: whatsapp.WHATSAPP_BUSINESS_ACCOUNT_ID, changes: [{ field: 'messages', value: {
          messaging_product: 'whatsapp', metadata: { phone_number_id: whatsapp.WHATSAPP_PHONE_NUMBER_ID },
          messages: [button, { ...button, id: 'other', button: { payload: 'other' } },
            { ...button, id: 'no-quote', context: undefined }],
        } }],
      }],
    });
    await request(app.getHttpServer() as Server).post(webhookPath).set('Content-Type', 'application/json')
      .set('x-hub-signature-256', `sha256=${createHmac('sha256', whatsapp.WHATSAPP_APP_SECRET).update(body).digest('hex')}`)
      .send(body).expect(200);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert.mock.calls[0]?.[0].create.payload).toMatchObject({
      messageId: button.id, quotedId: button.context.id, encryptedText: expect.any(String) as unknown,
    });
    upsert.mockClear();
  });

  it('deduplicates signed test messages and ignores other senders and recipients', async () => {
    const http = request(app.getHttpServer() as Server);
    const send = (id: string, sender: string) => {
      const question = {
        id: 'wamid.question', from: '12025550101', timestamp: String(Math.floor(Date.now() / 1000)),
        type: 'text', text: { body: ' Where is dinner? ' }, context: { id: 'wamid.invitation' },
      };
      const body = JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [{ id, changes: [{ field: 'messages', value: {
          messaging_product: 'whatsapp', metadata: { phone_number_id: sender },
          messages: [question, { ...question, id: 'wamid.other', from: '12025550102' }],
          statuses: [{ id: 'wamid.invitation', status: 'delivered', recipient_user_id: 'US.12345' }],
        } }] }],
      }, null, 2);
      return http.post(webhookPath).set('Content-Type', 'application/json')
        .set('x-hub-signature-256', `sha256=${createHmac('sha256', whatsapp.WHATSAPP_APP_SECRET).update(body).digest('hex')}`)
        .send(body).expect(200);
    };
    await send('wrong-business', whatsapp.WHATSAPP_PHONE_NUMBER_ID);
    await send(whatsapp.WHATSAPP_BUSINESS_ACCOUNT_ID, 'wrong-sender');
    expect(upsert).not.toHaveBeenCalled();
    expect(updateDelivery).not.toHaveBeenCalled();
    await send(whatsapp.WHATSAPP_BUSINESS_ACCOUNT_ID, whatsapp.WHATSAPP_PHONE_NUMBER_ID);
    await send(whatsapp.WHATSAPP_BUSINESS_ACCOUNT_ID, whatsapp.WHATSAPP_PHONE_NUMBER_ID);
    expect(upsert).toHaveBeenCalledTimes(2);
    const job = upsert.mock.calls[1]?.[0];
    expect(job).toMatchObject({
      where: { idempotencyKey: 'whatsapp-inbound:11111111:wamid.question' },
      update: {},
      create: {
        type: 'WHATSAPP_REPLY',
        payload: { quotedId: 'wamid.invitation' },
      },
    });
    expect(job?.create.payload).toHaveProperty('encryptedText');
    expect(JSON.stringify(upsert.mock.calls)).not.toContain('Where is dinner?');
    expect(updateDelivery).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: 'DELIVERED', messageId: 'wamid.invitation' },
    }));
  });
});
