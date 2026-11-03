import type { ConfigService } from '@nestjs/config';
import type { PinoLogger } from 'nestjs-pino';
import type { Environment } from '../../../common/config/environment';
import type { FieldEncryptionService } from '../../../common/security/field-encryption.service';
import { TokenService } from '../../../common/security/token.service';
import type { PrismaService } from '../../../infrastructure/database/prisma.service';
import type { EmailMessage } from '../../../infrastructure/email/email.provider';
import type { JobQueue } from '../../../infrastructure/jobs/job-queue';
import type { BackgroundJob } from '@prisma/client';
import type { EventGateway } from '../../../infrastructure/websocket/event.gateway';
import type { SupabaseAuthProvider } from '../../auth/infrastructure/supabase-auth.provider';
import { CommunicationWorker } from './communication.worker';
import { QrCodeService } from './qr-code.service';

describe('CommunicationWorker guest invitations', () => {
  it.each(['PUBLISHED', 'CANCELLED'] as const)('handles a queued invitation for a %s event', async (status) => {
    const invitation = {
      id: 'invitation-a', eventId: 'event-a', status: 'QUEUED', sentAt: null,
      tokenEncrypted: null, tokenHash: null, expiresAt: new Date(Date.now() + 86_400_000),
      guest: { fullName: 'Avery Stone', email: 'avery@example.test', notesEncrypted: null },
      event: {
        status, name: 'Leadership Forum', description: 'A leadership gathering.',
        client: { name: 'Northstar Events' }, venue: 'Riverside Hall', destination: 'Lisbon',
        startAt: new Date(Date.now() + 3_600_000), endAt: new Date(Date.now() + 7_200_000), timezone: 'Europe/Lisbon',
      },
    };
    const update = vi.fn<(input: { data: Record<string, unknown> }) => Promise<void>>().mockResolvedValue();
    const send = vi.fn<(message: EmailMessage) => Promise<{ id: string }>>().mockResolvedValue({ id: 'mail-a' });
    const complete = vi.fn();
    const fail = vi.fn();
    const qr = new QrCodeService();
    const qrPng = vi.spyOn(qr, 'toPng');
    const config = { get: (key: string) => ({
      PUBLIC_APP_URL: 'https://events.example.test', PRODUCT_NAME: 'Feliam',
      EMAIL_WEBSITE_URL: 'https://feliam.com', EMAIL_REPLY_TO: 'info@feliam.com',
    })[key] } as unknown as ConfigService<Environment, true>;
    const worker = new CommunicationWorker(
      { invitation: { findUnique: vi.fn().mockResolvedValue(invitation), update } } as unknown as PrismaService,
      { claim: vi.fn().mockResolvedValue({ id: 'job-a', type: 'INVITATION_SEND', payload: { invitationId: invitation.id } }), complete, fail } as unknown as JobQueue,
      new TokenService(), { encrypt: (value: string) => `encrypted:${value}`, decrypt: () => null } as unknown as FieldEncryptionService,
      { send }, {} as SupabaseAuthProvider, config,
      { emitEvent: vi.fn() } as unknown as EventGateway, { warn: vi.fn() } as unknown as PinoLogger, qr,
    );
    await worker.tick();
    expect(fail).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledWith('job-a');
    if (status === 'CANCELLED') {
      expect(send).not.toHaveBeenCalled();
      expect(update.mock.calls[0]?.[0].data.status).toBe('REVOKED');
      return;
    }
    const url = qrPng.mock.calls[0][0];
    expect(url).toMatch(/^https:\/\/events.example.test\/i\/[A-Za-z0-9_-]{43}$/);
    expect(update.mock.calls[0]?.[0].data.tokenHash).toBe(new TokenService().hash(url.split('/').at(-1)!));
    const message = send.mock.calls[0]?.[0];
    expect(message?.to).toBe('avery@example.test');
    expect(message?.idempotencyKey).toBe('invitation-invitation-a');
    expect(message?.html).toContain(`href="${url}"`);
    expect(message?.text).toContain(url);
    expect(Buffer.isBuffer(message?.attachments?.find(({ contentId }) => contentId === 'feliam-guest-qr')?.content)).toBe(true);
    expect(update.mock.calls.at(-1)?.[0].data).toMatchObject({ status: 'SENT', tokenEncrypted: null });
  });
});

describe('CommunicationWorker event updates', () => {
  function setup(status = 'PUBLISHED', recipientPresent = true) {
    const job = {
      id: 'update-job-a', type: 'EVENT_UPDATE_EMAIL', eventId: 'event-a', attempts: 1, maxAttempts: 5,
      payload: { eventId: 'event-a', guestId: 'guest-a', eventName: 'Leadership Forum',
        changes: [{ label: 'Venue', before: 'Old hall', after: 'New hall' }] },
    } as unknown as BackgroundJob;
    const findFirst = vi.fn().mockResolvedValue(recipientPresent ? {
      fullName: 'Avery Stone', email: 'avery@example.test',
      event: {
        status, slug: 'leadership-forum', client: { name: 'Northstar Events' },
        createdBy: { firstName: 'Confidential', lastName: 'Editor', email: 'editor@internal.test' },
      },
    } : null);
    const send = vi.fn<(message: EmailMessage) => Promise<{ id: string }>>().mockResolvedValue({ id: 'mail-a' });
    const claim = vi.fn().mockImplementation((type: string) => Promise.resolve(type === 'EVENT_UPDATE_EMAIL' ? job : null));
    const complete = vi.fn();
    const fail = vi.fn();
    const updateInvitation = vi.fn();
    const worker = new CommunicationWorker(
      { guest: { findFirst }, invitation: { updateMany: updateInvitation } } as unknown as PrismaService,
      { claim, complete, fail } as unknown as JobQueue,
      new TokenService(), {} as FieldEncryptionService, { send }, {} as SupabaseAuthProvider,
      { get: (key: string) => ({ PUBLIC_APP_URL: 'https://events.example.test', PRODUCT_NAME: 'Feliam',
        EMAIL_WEBSITE_URL: 'https://feliam.com', EMAIL_REPLY_TO: 'info@feliam.com' })[key] } as unknown as ConfigService<Environment, true>,
      { emitEvent: vi.fn() } as unknown as EventGateway,
      { warn: vi.fn() } as unknown as PinoLogger, new QrCodeService(),
    );
    return { worker, send, findFirst, complete, fail, updateInvitation, job };
  }

  it('emails the guest privately with a stable retry key and the saved change summary', async () => {
    const { worker, send, findFirst, complete, fail } = setup();
    await worker.tick();
    expect(fail).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledWith('update-job-a');
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      to: 'avery@example.test', subject: 'Northstar Events: an update to Leadership Forum',
      idempotencyKey: 'event-update-update-job-a',
      text: expect.stringContaining('Previously:\nOld hall\n\nUpdated:\nNew hall') as string,
      html: expect.stringContaining('https://events.example.test/e/leadership-forum') as string,
    }));
    const message = send.mock.calls[0][0];
    for (const content of [message.subject, message.html, message.text]) {
      expect(content).not.toContain('Confidential');
      expect(content).not.toContain('Editor');
      expect(content).not.toContain('editor@internal.test');
    }
    expect(message.text).toContain('The event creator has updated the details for Leadership Forum.');
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: {
      id: 'guest-a', eventId: 'event-a', invitations: { some: {
        type: 'PERSONALIZED', status: { in: ['SENT', 'ACCEPTED'] }, sentAt: { not: null }, revokedAt: null,
      } },
    } }));
    // A repeated worker execution uses the same provider idempotency key.
    await worker.tick();
    expect(send.mock.calls[1][0].idempotencyKey).toBe(send.mock.calls[0][0].idempotencyKey);
  });

  it.each(['CANCELLED', 'ARCHIVED', 'READY'])('skips a queued update when the event is now %s', async (status) => {
    const { worker, send, complete } = setup(status);
    await worker.tick();
    expect(send).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledWith('update-job-a');
  });

  it('skips guests who were removed or whose invitation was revoked before sending', async () => {
    const { worker, send, complete } = setup('PUBLISHED', false);
    await worker.tick();
    expect(send).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalled();
  });

  it('retries email failures without changing invitation delivery status', async () => {
    const { worker, send, complete, fail, job, updateInvitation } = setup();
    const error = new Error('Email unavailable');
    send.mockRejectedValueOnce(error);
    await worker.tick();
    expect(fail).toHaveBeenCalledWith(job, error);
    expect(complete).not.toHaveBeenCalled();
    expect(updateInvitation).not.toHaveBeenCalled();
    await worker.tick();
    expect(complete).toHaveBeenCalledWith(job.id);
    expect(send.mock.calls[0][0].idempotencyKey).toBe(send.mock.calls[1][0].idempotencyKey);
  });
});
