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
  it('verifies in WhatsApp, answers in the guest conversation and sends updates without web redirects', async () => {
    if (!databaseUrl || !['127.0.0.1', 'localhost'].includes(new URL(databaseUrl).hostname))
      throw new Error('Use an isolated local database for this test.');
    const prisma = new PrismaService({ datasources: { db: { url: databaseUrl } } });
    const recipient = '12025550101';
    const userId = 'US.12345';
    const senderId = String(Math.floor(10_000_000 + Math.random() * 89_999_999));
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
    const messageIdFor = (index: number) => `wamid.${senderId}.${index}`;
    const fetch = vi.fn((url: string, request: RequestInit) => {
      expect(url).toMatch(`/${senderId}/messages`);
      deliveries.push(JSON.parse(request.body as string) as unknown);
      return Promise.resolve(Response.json({ messages: [{ id: messageIdFor(deliveries.length) }], contacts: [{ user_id: userId }] }));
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
      const reply = vi.fn().mockResolvedValue({ answer });
      const ai = {
        answer: reply, embed: () => Promise.resolve([]),
      } as unknown as AiProvider;
      const concierge = new ConciergeService(prisma, ai, {} as EventKnowledgeRepository, authorization, encryption);
      const worker = new WhatsAppWorker(prisma, jobs, new WhatsAppCloudClient(config), config, access,
        concierge, encryption, new RateLimitService(), { warn: vi.fn() } as unknown as PinoLogger);
      const invitations = new InvitationsService(prisma, authorization, outbox, qr, config, access, policy);
      await expect(invitations.send(actor, 'request-1', event.id)).resolves.toEqual({ queued: 3 });
      expect(await prisma.backgroundJob.count({ where: { eventId: event.id, type: WHATSAPP_INVITATION } })).toBe(1);
      fetch.mockResolvedValueOnce(Response.json({ error: { code: 132001 } }, { status: 400 }));
      await expect(worker.tick()).resolves.toBe(true);
      const waiting = await prisma.backgroundJob.findFirstOrThrow({ where: { eventId: event.id, type: WHATSAPP_INVITATION } });
      expect(waiting.status).toBe('PENDING');
      expect(waiting.availableAt.getTime()).toBeGreaterThan(Date.now());
      expect((await invitations.list(actor, event.id)).items.find(item => item.guest?.id === guest.id)?.whatsappStatus)
        .toBe('SENDING');
      expect(deliveries).toHaveLength(0);
      await prisma.backgroundJob.update({ where: { id: waiting.id }, data: { availableAt: new Date() } });
      await expect(worker.tick()).resolves.toBe(true);
      expect(deliveries[0]).toMatchObject({
        to: recipient, type: 'template', template: { name: 'feliam_event_invitation_v2', components: [
          { type: 'body', parameters: [
            { text: 'Casey' }, { text: 'Riverside Forum' }, { text: 'Avery Hart' },
            { type: 'text' }, { text: 'East Hall' },
          ] },
          { type: 'button', sub_type: 'quick_reply', parameters: [{ type: 'payload', payload: 'feliam_start_chat' }] },
        ] },
      });
      expect(JSON.stringify(deliveries[0])).not.toMatch(/header|url|https?:/);
      await expect(invitations.sendWhatsApp(actor, 'request-2', event.id)).resolves.toEqual({ queued: 0 });
      const foreignJob = await jobs.enqueue({
        type: WHATSAPP_INVITATION, idempotencyKey: `${fixture}:other-sender`, payload: { senderId: '22222222' },
      });
      await expect(worker.tick()).resolves.toBe(false);
      expect(await prisma.backgroundJob.findUnique({ where: { id: foreignJob.id }, select: { status: true } }))
        .toEqual({ status: 'PENDING' });
      const sendInbound = async (text: string, messageId: string, quotedId?: string) => {
        await jobs.enqueue({ type: WHATSAPP_REPLY, idempotencyKey: `${fixture}:${messageId}`, payload: {
          senderId, userId, messageId, quotedId, timestamp: Date.now(), encryptedText: encryption.encrypt(text),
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
      const newEnd = new Date(Date.now() + 120_000_000);
      await edits.execute(new UpdateEventDetailsCommand(actor, 'request-3', event.id, {
        venue: 'West Hall', endAt: newEnd.toISOString(),
      }));
      expect((await prisma.invitation.findFirstOrThrow({ where: { guestId: guest.id } })).expiresAt)
        .toEqual(new Date(newEnd.getTime() + 4 * 3_600_000));
      await outbox.dispatchBatch();
      await expect(worker.tick()).resolves.toBe(true);
      expect(deliveries[2]).toMatchObject({ to: recipient, template: { name: 'feliam_event_update_v2' } });
      expect(JSON.stringify(deliveries[2])).toContain('The venue is now West Hall.');

      // The guest can open a particular invitation or start by typing a question.
      const latest = () => (deliveries.at(-1) as { text: { body: string } }).text.body;
      await sendInbound('Start chat', 'wamid.start', messageIdFor(1));
      expect(latest()).toContain('Your invitation is verified');
      expect(latest()).not.toMatch(/https?:|\*|website|QR/);
      await sendInbound('Βοήθεια', 'wamid.help');
      expect(latest()).toContain('διοργανωτές');
      expect(reply).toHaveBeenCalledTimes(1);

      const second = await prisma.event.create({ data: {
        clientId: client.id, createdByUserId: user.id, name: 'B Festival', slug: `festival-${fixture}`,
        category: 'conference', status: 'PUBLISHED', venue: 'Warehouse D', timezone: 'Europe/Athens',
        startAt: new Date(Date.now() + 172_800_000), endAt: new Date(Date.now() + 180_000_000),
      } });
      const secondGuest = await prisma.guest.create({ data: {
        eventId: second.id, fullName: 'Casey Rivers', email: guest.email, normalizedEmail: guest.normalizedEmail,
        whatsappNumber: recipient,
      } });
      await invitations.send(actor, 'request-festival', second.id);
      await worker.tick();
      const festivalQuote = messageIdFor(deliveries.length);
      const question = 'Πού είναι οι τουαλέτες στην Αποθήκη Δ;';
      await sendInbound(question, 'wamid.greek');
      expect(latest()).toContain('Για ποια εκδήλωση');
      expect(latest()).toContain('1. Riverside Forum');
      expect(latest()).toContain('2. B Festival');
      expect(reply).toHaveBeenCalledTimes(1);
      reply.mockResolvedValueOnce({ answer: 'Στην **Αποθήκη Δ**.' });
      await sendInbound('2', 'wamid.select');
      expect(latest()).toBe('Στην Αποθήκη Δ.');
      expect(reply.mock.calls.at(-1)?.[0]).toMatchObject({
        eventName: 'B Festival', question, responseLanguage: 'Greek', whatsapp: true,
      });
      reply.mockResolvedValueOnce({ answer: 'Coffee is served in **River Lounge** at **20:15**.' });
      await sendInbound('Where can I go for a coffee', 'wamid.coffee');
      expect(reply.mock.calls.at(-1)?.[0]).toMatchObject({ eventName: 'B Festival', responseLanguage: 'English' });
      expect(latest()).toBe('Coffee is served in River Lounge at 20:15.');
      await sendInbound('Where is the Riverside Forum?', 'wamid.named');
      expect(reply.mock.calls.at(-1)?.[0]).toMatchObject({ eventName: event.name });
      await sendInbound('I’m asking about the B Festival toilets?', 'wamid.named2');
      expect(reply.mock.calls.at(-1)?.[0]).toMatchObject({ eventName: second.name });

      await prisma.guest.create({ data: {
        eventId: second.id, fullName: 'Another Guest', email: 'second@example.test',
        normalizedEmail: 'second@example.test', whatsappNumber: recipient,
      } });
      await sendInbound(question, 'wamid.shared', festivalQuote);
      expect(latest()).toContain('ονοματεπώνυμό');
      const callsBeforeVerification = reply.mock.calls.length;
      await sendInbound('Somebody Else, casey@example.test', 'wamid.mismatch');
      expect(latest()).toContain('Δεν μπόρεσα');
      expect(reply).toHaveBeenCalledTimes(callsBeforeVerification);
      reply.mockResolvedValueOnce({ answer: 'Δίπλα στην είσοδο.' });
      await sendInbound('Casey Rivers, casey@example.test', 'wamid.match');
      expect(latest()).toBe('Δίπλα στην είσοδο.');
      expect(reply.mock.calls.at(-1)?.[0]).toMatchObject({ question, responseLanguage: 'Greek' });
      expect(JSON.stringify(reply.mock.calls)).not.toContain('casey@example.test');
      const chat = await concierge.historyGuest({ guestId: secondGuest.id, eventId: second.id, sessionId: 'test' });
      expect(JSON.stringify(chat.messages)).not.toContain('casey@example.test');
      await prisma.invitation.updateMany({ where: { guestId: secondGuest.id }, data: { revokedAt: new Date() } });
      await sendInbound('Start chat', 'wamid.revoked', festivalQuote);
      expect(latest()).toContain('couldn’t find an active invitation');
      expect(reply).toHaveBeenCalledTimes(callsBeforeVerification + 1);

      await prisma.event.update({ where: { id: event.id }, data: {
        startAt: new Date(Date.now() - 6 * 3_600_000), endAt: new Date(Date.now() - 4 * 3_600_000 + 30_000),
      } });
      await sendInbound('Start chat', 'wamid.before-cutoff', messageIdFor(1));
      expect(latest()).toContain('Your invitation is verified');
      await prisma.event.update({ where: { id: event.id }, data: { endAt: new Date(Date.now() - 4 * 3_600_000) } });
      await sendInbound('Where is the forum?', 'wamid.cutoff', messageIdFor(1));
      expect(latest()).toContain('couldn’t find an active invitation');
      expect(reply).toHaveBeenCalledTimes(callsBeforeVerification + 1);
      await prisma.event.update({ where: { id: event.id }, data: { startAt: event.startAt, endAt: newEnd } });
      const cancellation = new CancelEventHandler(prisma, policy, outbox);
      await cancellation.execute(new CancelEventCommand(actor, 'request-4', event.id));
      await outbox.dispatchBatch();
      await expect(worker.tick()).resolves.toBe(true);
      expect(JSON.stringify(deliveries.at(-1))).toContain('The event has been cancelled.');
      expect(JSON.stringify(deliveries[2])).not.toMatch(/button|https?:/);
      await sendInbound('STOP', 'wamid.stop');
      expect(await prisma.guest.findUnique({ where: { id: guest.id }, select: { whatsappNumber: true } }))
        .toEqual({ whatsappNumber: null });
      expect(latest()).toContain('unsubscribed');
    } finally {
      vi.unstubAllGlobals();
      await prisma.$disconnect();
    }
  }, 15_000);
});
