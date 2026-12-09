import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type { PinoLogger } from 'nestjs-pino';
import { validateEnvironment, type Environment } from '../../src/common/config/environment';
import { FieldEncryptionService } from '../../src/common/security/field-encryption.service';
import { RateLimitService } from '../../src/common/security/rate-limit.service';
import { PrismaService } from '../../src/infrastructure/database/prisma.service';
import { JobQueue } from '../../src/infrastructure/jobs/job-queue';
import { OutboxService } from '../../src/infrastructure/jobs/outbox.service';
import type { AiProvider } from '../../src/infrastructure/openai/ai.provider';
import { ConciergeService } from '../../src/modules/concierge/application/concierge.service';
import { CancelEventHandler, UpdateEventDetailsHandler } from '../../src/modules/events/application/event.handlers';
import { CancelEventCommand, UpdateEventDetailsCommand } from '../../src/modules/events/application/event.messages';
import { EventCompletenessService } from '../../src/modules/events/domain/event-completeness.service';
import { EventLifecycleService } from '../../src/modules/events/domain/event-lifecycle.service';
import { EventMutationPolicyService } from '../../src/modules/events/domain/event-mutation-policy.service';
import { GuestAccessWindowService } from '../../src/modules/guest-access/application/guest-access-window.service';
import { InvitationsService } from '../../src/modules/invitations/application/invitations.service';
import { QrCodeService } from '../../src/modules/invitations/application/qr-code.service';
import type { EventKnowledgeRepository } from '../../src/modules/knowledge/infrastructure/event-knowledge.repository';
import { AuthorizationService } from '../../src/modules/memberships/application/authorization.service';
import { WhatsAppCloudClient } from '../../src/modules/whatsapp/whatsapp-cloud.client';
import { WHATSAPP_INVITATION, WHATSAPP_REPLY } from '../../src/modules/whatsapp/whatsapp-jobs';
import { WhatsAppWorker } from '../../src/modules/whatsapp/whatsapp.worker';

const databaseUrl = process.env.WHATSAPP_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)('WhatsApp guest delivery on a scratch database', () => {
  it('sends a QR invitation, answers in the web conversation and notifies the guest of event changes', async () => {
    if (!databaseUrl || !['127.0.0.1', 'localhost'].includes(new URL(databaseUrl).hostname))
      throw new Error('Use an isolated local database for this test.');
    const prisma = new PrismaService({ datasources: { db: { url: databaseUrl } } });
    const recipient = '12025550101';
    const userId = 'US.12345';
    const senderId = '11111111';
    const config = new ConfigService<Environment, true>(validateEnvironment({
      NODE_ENV: 'test',
      WHATSAPP_MODE: 'test',
      WHATSAPP_BUSINESS_ACCOUNT_ID: '123456789',
      WHATSAPP_PHONE_NUMBER_ID: senderId,
      WHATSAPP_TEST_RECIPIENTS: `+${recipient}`,
      WHATSAPP_ACCESS_TOKEN: 'fixture-token',
      WHATSAPP_APP_SECRET: 'fixture-app-secret',
      WHATSAPP_VERIFY_TOKEN: 'fixture-webhook-token-with-32-characters',
      DATA_ENCRYPTION_KEY: 'fixture-key',
      PUBLIC_APP_URL: 'https://guest.example.test',
    }));
    const deliveries: unknown[] = [];
    const images: Buffer[] = [];
    const fetch = vi.fn(async (url: string, request: RequestInit) => {
      expect(url).toMatch(/^https:\/\/graph.facebook.com\//);
      if (url.endsWith('/media')) {
        const file = (request.body as FormData).get('file') as File;
        expect(file.type).toBe('image/png');
        images.push(Buffer.from(await file.arrayBuffer()));
        return Response.json({ id: 'qr-image' });
      }
      deliveries.push(JSON.parse(request.body as string) as unknown);
      return Response.json({ messages: [{ id: `wamid.${deliveries.length}` }], contacts: [{ user_id: userId }] });
    });
    vi.stubGlobal('fetch', fetch);
    try {
      const fixture = randomUUID();
      const user = await prisma.user.create({ data: {
        email: `${fixture}@example.test`, supabaseUserId: randomUUID(), firstName: 'Avery', lastName: 'Hart',
      } });
      const client = await prisma.client.create({ data: { name: 'Riverfront Events', slug: fixture } });
      const event = await prisma.event.create({ data: {
        clientId: client.id, createdByUserId: user.id, name: 'Riverside Forum', slug: `forum-${fixture}`,
        category: 'conference', status: 'PUBLISHED', organizerName: 'Avery Hart', venue: 'East Hall', timezone: 'Europe/Athens',
        startAt: new Date(Date.now() + 86_400_000), endAt: new Date(Date.now() + 108_000_000),
      } });
      const guest = await prisma.guest.create({ data: {
        eventId: event.id, firstName: 'Casey', fullName: 'Casey Rivers', email: 'casey@example.test', normalizedEmail: 'casey@example.test',
        phone: `+${recipient}`, whatsappNumber: recipient,
      } });
      await prisma.guest.createMany({ data: [
        { eventId: event.id, fullName: 'Morgan Bell', email: 'morgan@example.test', normalizedEmail: 'morgan@example.test', whatsappNumber: '12025550102' },
        { eventId: event.id, fullName: 'Taylor Finch', email: 'taylor@example.test', normalizedEmail: 'taylor@example.test', phone: `+${recipient}` },
      ] });
      const actor = { ...user, userId: user.id, platformRole: 'SUPER_ADMIN' as const, memberships: [] };
      const authorization = new AuthorizationService();
      const policy = new EventMutationPolicyService(authorization, new EventLifecycleService());
      const qr = new QrCodeService();
      const access = new GuestAccessWindowService();
      const jobs = new JobQueue(prisma);
      const outbox = new OutboxService(prisma);
      const encryption = new FieldEncryptionService(config);
      const answer = 'The forum is in East Hall.';
      const ai = {
        answer: () => Promise.resolve({ answer }), embed: () => Promise.resolve([]),
      } as unknown as AiProvider;
      const concierge = new ConciergeService(prisma, ai, {} as EventKnowledgeRepository, authorization, encryption);
      const worker = new WhatsAppWorker(prisma, jobs, new WhatsAppCloudClient(config), config, qr, access,
        concierge, encryption, new RateLimitService(), { warn: vi.fn() } as unknown as PinoLogger);
      const invitations = new InvitationsService(prisma, authorization, outbox, qr, config, access, policy);
      await expect(invitations.send(actor, 'request-1', event.id)).resolves.toEqual({ queued: 3 });
      expect(await prisma.backgroundJob.count({ where: { eventId: event.id, type: WHATSAPP_INVITATION } })).toBe(1);
      await expect(worker.tick()).resolves.toBe(true);
      expect(deliveries[0]).toMatchObject({
        to: recipient, type: 'template', template: { name: 'feliam_event_invitation_v1', components: [
          { type: 'header', parameters: [{ image: { id: 'qr-image' } }] },
          { type: 'body', parameters: [
            { text: 'Casey' }, { text: 'Avery Hart' }, { text: 'Riverside Forum' },
            { type: 'text' }, { text: 'East Hall' },
          ] },
          { type: 'button', sub_type: 'url', parameters: [{ text: event.slug }] },
        ] },
      });
      const sampleButtonUrl = `https://guest.example.test/e/${encodeURIComponent(event.slug)}`;
      expect(images).toEqual([await qr.toPng(sampleButtonUrl)]);
      await expect(invitations.sendWhatsApp(actor, 'request-2', event.id)).resolves.toEqual({ queued: 0 });
      const foreignJob = await jobs.enqueue({
        type: WHATSAPP_INVITATION, idempotencyKey: `${fixture}:other-sender`, payload: { senderId: '22222222' },
      });
      await expect(worker.tick()).resolves.toBe(false);
      expect(await prisma.backgroundJob.findUnique({ where: { id: foreignJob.id }, select: { status: true } }))
        .toEqual({ status: 'PENDING' });
      const sendInbound = async (text: string, messageId: string) => {
        await jobs.enqueue({ type: WHATSAPP_REPLY, idempotencyKey: `${fixture}:${messageId}`, payload: {
          senderId, userId, messageId, quotedId: 'wamid.1', timestamp: Date.now(), encryptedText: encryption.encrypt(text),
        } });
        await worker.tick();
      };
      await sendInbound('Where is the forum?', 'wamid.question');
      expect(deliveries[1]).toMatchObject({ recipient: userId, type: 'text', text: { body: answer } });
      const history = await concierge.historyGuest({ guestId: guest.id, eventId: event.id, sessionId: 'fixture' });
      expect(history.messages.map(({ content }) => content)).toEqual(['Where is the forum?', answer]);
      await sendInbound('Where is the forum?', 'wamid.question');
      expect(deliveries).toHaveLength(2);

      const edits = new UpdateEventDetailsHandler(prisma, new EventCompletenessService(), policy, outbox);
      await edits.execute(new UpdateEventDetailsCommand(actor, 'request-3', event.id, { venue: 'West Hall' }));
      await outbox.dispatchBatch();
      await expect(worker.tick()).resolves.toBe(true);
      expect(deliveries[2]).toMatchObject({ to: recipient, template: { name: 'feliam_event_update_v1' } });
      expect(JSON.stringify(deliveries[2])).toContain('The venue is now West Hall.');

      const cancellation = new CancelEventHandler(prisma, policy, outbox);
      await cancellation.execute(new CancelEventCommand(actor, 'request-4', event.id));
      await outbox.dispatchBatch();
      await expect(worker.tick()).resolves.toBe(true);
      expect(JSON.stringify(deliveries[3])).toContain('The event has been cancelled.');
      await sendInbound('STOP', 'wamid.stop');
      expect(await prisma.guest.findUnique({ where: { id: guest.id }, select: { whatsappNumber: true } }))
        .toEqual({ whatsappNumber: null });
      expect(JSON.stringify(deliveries[4])).toContain('unsubscribed');
    } finally {
      vi.unstubAllGlobals();
      await prisma.$disconnect();
    }
  }, 15_000);
});
