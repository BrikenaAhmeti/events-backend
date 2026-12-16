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
import { ScheduleItemsService } from '../../src/modules/events/application/schedule-items.service';
import { GuestAccessService } from '../../src/modules/guest-access/application/guest-access.service';
import { TokenService } from '../../src/common/security/token.service';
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
      expect(deliveries[2]).toMatchObject({ to: recipient, type: 'text' });
      expect(deliveries[2]).not.toHaveProperty('context');
      expect(JSON.stringify(deliveries[2])).toContain('The venue is now West Hall.');

      // The guest can open a particular invitation or start by typing a question.
      const latest = () => (deliveries.at(-1) as { text: { body: string } }).text.body;
      await sendInbound('Start chat', 'wamid.start', messageIdFor(1));
      expect(latest()).toContain('Welcome!');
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
      expect(latest()).toContain('Για ποιες εκδηλώσεις');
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

      // A shared edit in a different event from the last chat is visible on
      // the web and in WhatsApp. Unquoted follow-ups must use that event.
      const schedule = new ScheduleItemsService(prisma, policy, outbox);
      const web = new GuestAccessService(prisma, new TokenService(), new RateLimitService(), config, access);
      const session = await prisma.scheduleItem.create({ data: {
        eventId: event.id, title: 'Dinner', startAt: event.startAt!, location: 'Old Hall',
      } });
      await prisma.invitation.updateMany({ where: { guestId: guest.id }, data: { status: 'SENT', sentAt: new Date() } });
      const edited = await schedule.update(actor, 'move-dinner', event.id, session.id, { location: 'River Lounge' });
      expect(edited.guestUpdateEmailsQueued).toBe(1);
      await outbox.dispatchBatch();
      await expect(worker.tick()).resolves.toBe(true);
      const announcement = 'Dinner has moved to River Lounge.';
      expect(latest()).toContain(announcement);
      expect(latest()).toContain(event.name);
      const webUpdate = (await web.guestEvent(event.id, guest.id)).latestUpdate;
      expect(webUpdate?.details[0].text).toBe(announcement);
      expect(JSON.stringify(webUpdate)).not.toContain('Old Hall');
      await sendInbound('What changed?', 'wamid.update-question');
      expect(latest()).toBe(announcement);
      const webAnswer = await concierge.askGuest({ eventId: event.id, guestId: guest.id }, 'Any schedule updates?', 'web-ask');
      expect(webAnswer.message.content).toBe(announcement);
      const webHistory = await concierge.historyGuest({ eventId: event.id, guestId: guest.id, sessionId: 'test' });
      expect(webHistory.messages.at(-1)?.content).toBe(announcement);

      // No service window for this event. An approved template is required.
      const outside = await prisma.scheduleItem.create({ data: {
        eventId: second.id, title: 'Registration', startAt: second.startAt!, location: 'East gate',
      } });
      const recentReply = await prisma.whatsAppDelivery.findFirstOrThrow({ where: { kind: WHATSAPP_REPLY, senderId,
        invitation: { is: { eventId: second.id } } }, orderBy: { createdAt: 'desc' } });
      // A delayed response to an old inbound message does not reopen the window.
      await prisma.backgroundJob.update({ where: { id: recentReply.id },
        data: { payload: { senderId, timestamp: Date.now() - 25 * 3_600_000 } } });
      await schedule.update(actor, 'doors-move', second.id, outside.id, { location: 'North gate' });
      await outbox.dispatchBatch();
      await expect(worker.tick()).resolves.toBe(true);
      expect(deliveries.at(-1)).toMatchObject({ to: recipient, template: { name: 'feliam_event_update_v2' } });
      expect(JSON.stringify(deliveries.at(-1))).toContain('Registration has moved to North gate.');
      const quoteId = messageIdFor(deliveries.length);
      await sendInbound('What changed?', 'wamid.quoted-update', quoteId);
      expect(latest()).toBe('Registration has moved to North gate.');

      await sendInbound('Where are both events?', 'wamid.both');
      expect(latest()).toContain('Riverside Forum');
      expect(latest()).toContain('B Festival');
      expect(reply.mock.calls.slice(-2).map(call => (call[0] as { eventName: string }).eventName).sort())
        .toEqual(['B Festival', 'Riverside Forum']);
      const partner = await prisma.client.create({ data: { name: 'Partner', slug: 'partner-' + fixture } });
      const extra: string[] = [];
      for (const index of [3, 4, 5]) {
        const upcoming = await prisma.event.create({ data: {
          clientId: index === 5 ? partner.id : client.id, createdByUserId: user.id,
          name: 'Conference ' + index, slug: 'event-' + index + '-' + fixture, category: 'conference',
          status: 'PUBLISHED', organizerName: index === 5 ? 'Guest Events' : 'Avery Hart',
          venue: 'Hall ' + index, timezone: 'Europe/Athens',
          startAt: new Date(Date.now() + index * 86_400_000), endAt: new Date(Date.now() + index * 86_400_000 + 7_200_000),
        } });
        extra.push(upcoming.id);
        await prisma.guest.create({ data: { eventId: upcoming.id, fullName: guest.fullName, email: guest.email,
          normalizedEmail: guest.normalizedEmail, whatsappNumber: recipient } });
        await invitations.send(actor, 'extra-' + index, upcoming.id);
        await worker.tick();
      }
      const original = 'When do the doors open?';
      await sendInbound(original, 'wamid.five');
      expect(latest()).toContain('5. Conference 5');
      // An update between the chooser and a numeric answer cannot change
      // the original numbering, discard the question or change its recipients.
      await schedule.update(actor, 'move-again', event.id, session.id, { location: 'Terrace' });
      await outbox.dispatchBatch();
      await expect(worker.tick()).resolves.toBe(true);
      expect(latest()).toContain('Dinner has moved to Terrace.');
      const beforeMulti = reply.mock.calls.length;
      await sendInbound('1, 3, 5', 'wamid.choose-three');
      expect(reply).toHaveBeenCalledTimes(beforeMulti + 3);
      expect(latest()).toContain('Conference 3');
      expect(latest()).toContain('Conference 5');
      expect(latest()).not.toMatch(/B Festival|Conference 4/);
      for (const call of reply.mock.calls.slice(-3)) expect(call[0]).toMatchObject({ question: original });
      await sendInbound('EVENTS', 'wamid.switch');
      await sendInbound('ALL', 'wamid.all');
      await sendInbound('Where is registration?', 'wamid.everywhere');
      expect(reply).toHaveBeenCalledTimes(beforeMulti + 8);
      for (const name of ['Riverside Forum', 'B Festival', 'Conference 3', 'Conference 4', 'Conference 5'])
        expect(latest()).toContain(name);
      await sendInbound('EVENTS', 'wamid.switch-again');
      await prisma.event.updateMany({ where: { id: { in: extra } }, data: {
        startAt: new Date(Date.now() - 8 * 3_600_000), endAt: new Date(Date.now() - 4 * 3_600_000),
      } });
      await sendInbound('3', 'wamid.closed-while-choosing');
      expect(latest()).toContain('This event has ended');
      expect(reply).toHaveBeenCalledTimes(beforeMulti + 8);
      const other = await prisma.guest.create({ data: {
        eventId: second.id, fullName: 'Another Guest', email: 'second@example.test',
        normalizedEmail: 'second@example.test', whatsappNumber: recipient,
      } });
      // A duplicate number on an uninvited guest must not block an invited one.
      await sendInbound('Where is B Festival?', 'wamid.duplicate');
      expect(latest()).toBe(answer);
      await invitations.send(actor, 'request-shared', second.id, [other.id]);
      await worker.tick();
      await sendInbound('Where is B Festival?', 'wamid.shared');
      expect(latest()).toContain('Start chat');
      expect(latest()).not.toMatch(/full name|email|https?:/i);
      const callsBeforeVerification = reply.mock.calls.length;
      await sendInbound('Start chat', 'wamid.select-invitation', festivalQuote);
      expect(reply.mock.calls.at(-1)?.[0]).toMatchObject({ question: 'Where is B Festival?' });
      expect(latest()).toBe(answer);
      reply.mockResolvedValueOnce({ answer: 'Δίπλα στην είσοδο.' });
      await sendInbound(question, 'wamid.match');
      expect(latest()).toBe('Δίπλα στην είσοδο.');
      expect(reply.mock.calls.at(-1)?.[0]).toMatchObject({ question, responseLanguage: 'Greek' });
      expect(JSON.stringify(reply.mock.calls)).not.toContain('casey@example.test');
      const chat = await concierge.historyGuest({ guestId: other.id, eventId: second.id, sessionId: 'test' });
      expect(chat.messages).toHaveLength(0);
      await prisma.invitation.updateMany({ where: { guestId: other.id }, data: { revokedAt: new Date() } });
      await prisma.invitation.updateMany({ where: { guestId: secondGuest.id }, data: { revokedAt: new Date() } });
      await sendInbound('Start chat', 'wamid.revoked', festivalQuote);
      expect(latest()).toContain('couldn’t find an active invitation');
      expect(reply).toHaveBeenCalledTimes(callsBeforeVerification + 2);

      await prisma.event.update({ where: { id: event.id }, data: {
        startAt: new Date(Date.now() - 6 * 3_600_000), endAt: new Date(Date.now() - 4 * 3_600_000 + 30_000),
      } });
      await sendInbound('Start chat', 'wamid.before-cutoff', messageIdFor(1));
      expect(latest()).toContain('Welcome!');
      await prisma.event.update({ where: { id: event.id }, data: { endAt: new Date(Date.now() - 4 * 3_600_000) } });
      await sendInbound('Where is the forum?', 'wamid.cutoff', messageIdFor(1));
      expect(latest()).toContain('This event has ended');
      expect(latest()).not.toMatch(/full name|registration email|https?:/i);
      await sendInbound('Πού είναι η είσοδος;', 'wamid.closed-no-quote');
      expect(latest()).toContain('Η εκδήλωση ολοκληρώθηκε');
      expect(reply).toHaveBeenCalledTimes(callsBeforeVerification + 2);
      await prisma.event.update({ where: { id: event.id }, data: { startAt: event.startAt, endAt: newEnd } });
      const cancellation = new CancelEventHandler(prisma, policy, outbox);
      await cancellation.execute(new CancelEventCommand(actor, 'request-4', event.id));
      await outbox.dispatchBatch();
      await expect(worker.tick()).resolves.toBe(true);
      expect(JSON.stringify(deliveries.at(-1))).toContain('The event has been cancelled.');
      expect(JSON.stringify(deliveries[2])).not.toMatch(/button|https?:/);
      await sendInbound('Where is the forum?', 'wamid.cancelled', messageIdFor(1));
      expect(latest()).toContain('This event has been cancelled');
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
