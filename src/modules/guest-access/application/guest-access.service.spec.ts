import type { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import type { Environment } from '../../../common/config/environment';
import { RateLimitService } from '../../../common/security/rate-limit.service';
import { TokenService } from '../../../common/security/token.service';
import type { PrismaService } from '../../../infrastructure/database/prisma.service';
import { GuestAccessService } from './guest-access.service';
import { GuestAccessWindowService } from './guest-access-window.service';

const createService = (invitation: unknown) => {
  const prisma = {
    invitation: { findUnique: vi.fn().mockResolvedValue(invitation) },
  } as unknown as PrismaService;
  const config = {
    get: (key: string) => (key === 'NODE_ENV' ? 'test' : ''),
  } as unknown as ConfigService<Environment, true>;
  return new GuestAccessService(
    prisma,
    new TokenService(),
    new RateLimitService(),
    config,
    new GuestAccessWindowService(),
  );
};

describe('GuestAccessService invitation security', () => {
  it('shows only other open chats with a matching browser session and the same guest email', async () => {
    const tokens = new TokenService();
    const event = {
      id: 'a', name: 'Forum', organizerName: 'Host', status: 'PUBLISHED',
      startAt: new Date(), endAt: new Date(Date.now() + 3_600_000),
    };
    const sessions = ['a', 'b', 'c', 'd', 'e'].map(id => ({
      guestId: 'guest-' + id, tokenHash: tokens.hash('token-' + id),
      event: { ...event, id, status: id === 'd' ? 'CANCELLED' : 'PUBLISHED' },
      guest: { normalizedEmail: id === 'c' ? 'other@example.test' : 'guest@example.test' },
    }));
    const findMany = vi.fn().mockResolvedValue(sessions);
    const service = new GuestAccessService({
      event: { findFirst: vi.fn().mockResolvedValue(event) }, guestSession: { findMany },
    } as unknown as PrismaService, tokens, new RateLimitService(), {} as ConfigService<Environment, true>,
    new GuestAccessWindowService());
    const result = await service.guestEvent('a', 'guest-a', {
      event_guest_a: 'token-a', event_guest_b: 'token-b', event_guest_c: 'token-c',
      event_guest_d: 'token-d', event_guest_e: 'invalid',
    });
    expect(result.otherEvents.map(e => e.id)).toEqual(['b']);
    expect(JSON.stringify(result.otherEvents)).not.toMatch(/token|guestId|example.test/);
    expect(findMany.mock.calls[0]?.[0]).toMatchObject({ where: { revokedAt: null,
      expiresAt: { gt: expect.any(Date) as unknown } } });
  });

  it('returns an event-scoped update summary without exposing audit actors or previous values', async () => {
    const createdAt = new Date();
    const event = {
      id: 'event-a', name: 'Leadership Forum', status: 'PUBLISHED',
      startAt: new Date(Date.now() + 3_600_000), endAt: new Date(Date.now() + 7_200_000),
      schedule: [], auditLogs: [{ id: 'update-a', createdAt, actorUserId: 'private-editor-id',
        metadata: { eventName: 'Leadership Forum', actorName: 'Private Editor', actorEmail: 'private@internal.test',
          changes: [{ label: 'Venue', before: 'Old hall', after: 'New hall' }] } }],
    };
    const findFirst = vi.fn().mockResolvedValue(event);
    const service = new GuestAccessService({ event: { findFirst } } as unknown as PrismaService,
      new TokenService(), new RateLimitService(), {} as ConfigService<Environment, true>, new GuestAccessWindowService());
    const summary = { id: 'update-a', createdAt, eventName: 'Leadership Forum', fields: ['Venue'],
      details: [{ key: 'Venue', label: 'Venue', text: 'The venue is now New hall.' }] };

    await expect(service.guestEventUpdates(event.id, 'guest-a')).resolves.toEqual({ latestUpdate: summary });
    const details = await service.guestEvent(event.id, 'guest-a');
    expect(details.latestUpdate).toEqual(summary);
    expect(details).not.toHaveProperty('auditLogs');
    const output = JSON.stringify(details);
    for (const privateValue of ['private-editor-id', 'Private Editor', 'private@internal.test', 'Old hall'])
      expect(output).not.toContain(privateValue);
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'event-a', guests: { some: { id: 'guest-a' } } },
      select: { status: true, startAt: true, endAt: true, auditLogs: {
        where: { action: 'GUEST_EVENT_UPDATED' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1,
        select: { id: true, createdAt: true, metadata: true },
      } },
    }));
  });

  it('rejects update checks for another event and ignores malformed notification metadata', async () => {
    const findFirst = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({
      status: 'PUBLISHED', startAt: new Date(Date.now() + 3_600_000), endAt: new Date(Date.now() + 7_200_000),
      auditLogs: [{ id: 'update-a', createdAt: new Date(), metadata: { actorName: 'Private editor' } }],
    });
    const service = new GuestAccessService({ event: { findFirst } } as unknown as PrismaService,
      new TokenService(), new RateLimitService(), {} as ConfigService<Environment, true>, new GuestAccessWindowService());
    await expect(service.guestEventUpdates('other-event', 'guest-a')).rejects.toMatchObject({ code: 'GUEST_ACCESS_DENIED' });
    await expect(service.guestEventUpdates('event-a', 'guest-a')).resolves.toEqual({ latestUpdate: null });
  });

  it('includes each changed field when several edits arrive between guest polls', async () => {
    const createdAt = new Date();
    const baseline = { id: 'update-a', createdAt };
    const details = {
      id: 'update-b', createdAt,
      metadata: { eventName: 'Leadership Forum', changes: [{ label: 'Dress Code', before: null, after: 'Casual' }] },
    };
    const venue = {
      id: 'update-c', createdAt,
      metadata: { eventName: 'Leadership Forum', changes: [{ label: 'Venue', before: 'Old hall', after: 'New hall' }] },
    };
    const findMany = vi.fn().mockResolvedValue([details, venue]);
    const service = new GuestAccessService({
      event: { findFirst: vi.fn().mockResolvedValue({
        status: 'PUBLISHED', startAt: new Date(Date.now() + 3_600_000), endAt: new Date(Date.now() + 7_200_000),
        auditLogs: [venue],
      }) },
      auditLog: { findFirst: vi.fn().mockResolvedValue(baseline), findMany },
    } as unknown as PrismaService, new TokenService(), new RateLimitService(),
    {} as ConfigService<Environment, true>, new GuestAccessWindowService());

    await expect(service.guestEventUpdates('event-a', 'guest-a', baseline.id)).resolves.toEqual({ latestUpdate: {
      id: venue.id, createdAt, eventName: 'Leadership Forum', fields: ['Dress Code', 'Venue'],
      details: [
        { key: 'Dress Code', label: 'Dress Code', text: null },
        { key: 'Venue', label: 'Venue', text: 'The venue is now New hall.' },
      ],
    } });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
      eventId: 'event-a', action: 'GUEST_EVENT_UPDATED', OR: [
        { createdAt: { gt: baseline.createdAt } }, { createdAt: baseline.createdAt, id: { gt: baseline.id } },
      ],
    } }));
  });

  it('opens a personal link with its token alone, including on return visits, and stores only hashed session tokens', async () => {
    const token = new TokenService().issue();
    const event = {
      id: 'event-a', slug: 'event-a', status: 'PUBLISHED',
      startAt: new Date(Date.now() + 3_600_000), endAt: new Date(Date.now() + 3 * 3_600_000),
    };
    const invitation = {
      id: 'invitation-a', tokenHash: token.hash, tokenEncrypted: null,
      guestId: 'guest-a', status: 'SENT', revokedAt: null,
      expiresAt: new Date(event.endAt.getTime() + 4 * 3_600_000),
      guest: { id: 'guest-a', fullName: 'Avery Stone', normalizedEmail: 'avery@example.test' },
      event,
    };
    const create = vi.fn();
    const cookie = vi.fn();
    const update = vi.fn(({ data }: { data: Record<string, unknown> }) => {
      Object.assign(invitation, data);
      return Promise.resolve(invitation);
    });
    const prisma = {
      invitation: { findUnique: vi.fn(({ where }: { where: { tokenHash: string } }) =>
        Promise.resolve(where.tokenHash === invitation.tokenHash ? invitation : null)), update },
      guestSession: { create },
    } as unknown as PrismaService;
    const service = new GuestAccessService(prisma, new TokenService(), new RateLimitService(), {
      get: (key: string) => key === 'NODE_ENV' ? 'production' : key === 'COOKIE_SAME_SITE' ? 'lax' : '',
    } as unknown as ConfigService<Environment, true>, new GuestAccessWindowService());
    await expect(service.invitationPreview({ token: token.raw }, '127.0.0.1'))
      .resolves.toMatchObject({ event: { accessState: 'ACTIVE' }, requiresConfirmation: false });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(service.exchange({ token: token.raw }, '127.0.0.1', { cookie } as unknown as Response))
        .resolves.toEqual({ eventId: event.id, eventSlug: event.slug });
    }
    expect(invitation.tokenHash).toBe(token.hash);
    expect(invitation.status).toBe('ACCEPTED');
    expect(create).toHaveBeenCalledTimes(2);
    const rawSession = cookie.mock.calls[0]?.[1] as string;
    expect(create).toHaveBeenCalledWith({ data: {
      guestId: invitation.guestId, eventId: event.id,
      tokenHash: new TokenService().hash(rawSession), expiresAt: invitation.expiresAt,
    } });
    expect(cookie).toHaveBeenCalledWith('event_guest_event-a', rawSession,
      expect.objectContaining({ httpOnly: true, secure: true, expires: invitation.expiresAt }));
  });

  it('opens a personal link until the four-hour cutoff and blocks it at the cutoff', async () => {
    const event = {
      id: 'event-a', slug: 'forum', status: 'PUBLISHED',
      startAt: new Date('2027-06-10T10:00:00Z'), endAt: new Date('2027-06-10T18:00:00Z'),
    };
    const expiresAt = new Date('2027-06-10T22:00:00Z');
    const invitation = {
      id: 'invitation-a', guestId: 'guest-a', guest: { id: 'guest-a' }, event,
      status: 'SENT', revokedAt: null, expiresAt,
    };
    const create = vi.fn();
    const cookie = vi.fn();
    const service = new GuestAccessService({
      invitation: { findUnique: vi.fn().mockResolvedValue(invitation), update: vi.fn() },
      guestSession: { create },
    } as unknown as PrismaService, new TokenService(), new RateLimitService(),
    { get: () => '' } as unknown as ConfigService<Environment, true>, new GuestAccessWindowService());
    const exchange = () => service.exchange({ token: 'a'.repeat(43) }, '127.0.0.1', { cookie } as unknown as Response);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(expiresAt.getTime() - 1);
      await expect(exchange()).resolves.toMatchObject({ eventId: event.id });
      vi.setSystemTime(expiresAt);
      await expect(exchange()).rejects.toMatchObject({ code: 'EVENT_ENDED' });
      expect(create).toHaveBeenCalledTimes(1);
      expect(cookie).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['ENDED', 'CANCELLED'] as const)('denies both access paths when the event is %s', async (state) => {
    const event = {
      id: 'event-a', slug: 'event-a', status: state === 'CANCELLED' ? 'CANCELLED' : 'PUBLISHED',
      startAt: new Date(Date.now() - 10 * 3_600_000),
      endAt: new Date(Date.now() + (state === 'ENDED' ? -5 * 3_600_000 : 3_600_000)),
    };
    const guest = { id: 'guest-a', fullName: 'Avery Stone', normalizedEmail: 'avery@example.test' };
    const create = vi.fn();
    const service = new GuestAccessService({
      event: { findFirst: vi.fn().mockResolvedValue(event) },
      guest: { findUnique: vi.fn().mockResolvedValue(guest) },
      invitation: { findUnique: vi.fn().mockResolvedValue({
        guestId: guest.id, guest, event, status: 'SENT', revokedAt: null,
        expiresAt: new Date(Date.now() + 24 * 3_600_000),
      }) },
      guestSession: { create },
    } as unknown as PrismaService, new TokenService(), new RateLimitService(),
    {} as ConfigService<Environment, true>, new GuestAccessWindowService());
    const identity = { fullName: guest.fullName, email: guest.normalizedEmail };
    await expect(service.identify(event.slug, identity, '127.0.0.1', {} as Response))
      .rejects.toMatchObject({ code: `EVENT_${state}` });
    await expect(service.exchange({ token: 'a'.repeat(43) }, '127.0.0.1', {} as Response))
      .rejects.toMatchObject({ code: `EVENT_${state}` });
    expect(create).not.toHaveBeenCalled();
  });
  it('returns only minimal event identity before a guest confirms access', async () => {
    const findFirst = vi.fn().mockResolvedValue({
      id: 'event-a',
      slug: 'leadership-forum',
      name: 'Leadership Forum',
      category: 'CONFERENCE',
      description: 'A leadership event.',
      destination: 'Lisbon',
      venue: 'Riverside Hall',
      startAt: new Date(Date.now() - 60 * 60 * 1000),
      endAt: new Date(Date.now() + 60 * 60 * 1000),
      timezone: 'Europe/Lisbon',
      status: 'PUBLISHED',
    });
    const prisma = { event: { findFirst } } as unknown as PrismaService;
    const config = {
      get: (key: string) => (key === 'NODE_ENV' ? 'test' : ''),
    } as unknown as ConfigService<Environment, true>;
    const service = new GuestAccessService(
      prisma,
      new TokenService(),
      new RateLimitService(),
      config,
      new GuestAccessWindowService(),
    );

    await expect(service.publicEvent('leadership-forum')).resolves.toMatchObject({
      id: 'event-a',
      accessState: 'ACTIVE',
    });
    const query = findFirst.mock.calls[0]?.[0] as { select: Record<string, boolean> };
    expect(query.select).not.toHaveProperty('venueAddress');
    expect(query.select).not.toHaveProperty('venueDetails');
    expect(query.select).not.toHaveProperty('restroomInformation');
    expect(query.select).not.toHaveProperty('accessibilityInformation');
    expect(query.select).not.toHaveProperty('parkingInformation');
    expect(query.select).not.toHaveProperty('wifiInformation');
    expect(query.select).not.toHaveProperty('organizerName');
  });

  it('only skips the shared link form for an active session at the same event', async () => {
    const tokens = new TokenService();
    const token = tokens.issue();
    const event = {
      id: 'event-a', slug: 'forum', status: 'PUBLISHED',
      startAt: new Date(), endAt: new Date(Date.now() + 3_600_000),
    };
    const findFirst = vi.fn().mockResolvedValueOnce({ id: 'private-session' }).mockResolvedValueOnce(null);
    const service = new GuestAccessService({
      event: { findFirst: vi.fn().mockResolvedValue(event) }, guestSession: { findFirst },
    } as unknown as PrismaService, tokens, new RateLimitService(), {} as ConfigService<Environment, true>,
    new GuestAccessWindowService());
    const result = await service.publicEvent(event.slug, { 'event_guest_event-a': token.raw });
    expect(result.hasActiveSession).toBe(true);
    expect(JSON.stringify(result)).not.toContain('private-session');
    expect(findFirst.mock.calls[0]?.[0]).toMatchObject({
      where: { eventId: event.id, tokenHash: token.hash, revokedAt: null, expiresAt: { gt: expect.any(Date) as unknown } },
    });
    expect((await service.publicEvent(event.slug, { event_guest: 'wrong-token' })).hasActiveSession).toBe(false);
    event.endAt = new Date(Date.now() - 4 * 3_600_000);
    expect((await service.publicEvent(event.slug, { 'event_guest_event-a': token.raw })).hasActiveSession).toBe(false);
    expect(findFirst).toHaveBeenCalledTimes(2);
  });

  it('resolves a shared chat URL to the public confirmation page without exposing event details', async () => {
    const findFirst = vi.fn().mockResolvedValueOnce({ slug: 'leadership-forum' }).mockResolvedValueOnce(null);
    const service = new GuestAccessService(
      { event: { findFirst } } as unknown as PrismaService,
      new TokenService(), new RateLimitService(),
      {} as ConfigService<Environment, true>, new GuestAccessWindowService(),
    );

    await expect(service.publicEventLink('event-a')).resolves.toEqual({ slug: 'leadership-forum' });
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: 'event-a', status: { in: ['PUBLISHED', 'CANCELLED'] } },
      select: { slug: true },
    });
    await expect(service.publicEventLink('unknown')).rejects.toMatchObject({ code: 'EVENT_NOT_FOUND' });
  });

  it('lets a confirmed guest use the event link and open event details before the start', async () => {
    const event = {
      id: 'event-a', slug: 'leadership-forum', name: 'Leadership Forum', status: 'PUBLISHED',
      startAt: new Date(Date.now() + 3_600_000), endAt: new Date(Date.now() + 3 * 3_600_000),
      schedule: [],
    };
    const cookie = vi.fn();
    const service = new GuestAccessService({
      event: { findFirst: vi.fn().mockResolvedValue(event) },
      guest: { findUnique: vi.fn().mockResolvedValue({ id: 'guest-a', fullName: 'Avery Stone' }) },
      guestSession: { create: vi.fn() },
    } as unknown as PrismaService, new TokenService(), new RateLimitService(), {
      get: (key: string) => key === 'NODE_ENV' ? 'test' : '',
    } as unknown as ConfigService<Environment, true>, new GuestAccessWindowService());
    await expect(service.identify(event.slug, { fullName: 'Avery Stone', email: 'avery@example.test' }, '127.0.0.1', { cookie } as unknown as Response))
      .resolves.toEqual({ eventId: event.id, eventSlug: event.slug });
    await expect(service.guestEvent(event.id, 'guest-a'))
      .resolves.toMatchObject({ id: event.id, accessClosesAt: new Date(event.endAt.getTime() + 4 * 3_600_000) });
    expect(cookie).toHaveBeenCalledOnce();
  });

  it('denies expired invitations', async () => {
    const service = createService({
      guestId: 'guest-a',
      status: 'SENT',
      revokedAt: null,
      expiresAt: new Date(Date.now() - 1000),
      event: { id: 'event-a', slug: 'event-a', status: 'PUBLISHED' },
    });
    await expect(
      service.exchange(
        { token: 'a'.repeat(40) },
        '127.0.0.1',
        {} as Response,
      ),
    ).rejects.toMatchObject({ code: 'INVITATION_INVALID' });
  });

  it('denies revoked invitations', async () => {
    const service = createService({
      guestId: 'guest-a',
      status: 'REVOKED',
      revokedAt: new Date(),
      expiresAt: new Date(Date.now() + 1000),
      event: { id: 'event-a', slug: 'event-a', status: 'PUBLISHED' },
    });
    await expect(
      service.exchange(
        { token: 'b'.repeat(40) },
        '127.0.0.2',
        {} as Response,
      ),
    ).rejects.toMatchObject({ code: 'INVITATION_INVALID' });
  });

  it('does not preview a revoked invitation for a cancelled event', async () => {
    const service = createService({
      guestId: 'guest-a',
      status: 'REVOKED',
      revokedAt: new Date(),
      expiresAt: new Date(Date.now() + 1000),
      event: { id: 'event-a', slug: 'event-a', status: 'CANCELLED' },
    });
    await expect(
      service.invitationPreview({ token: 'd'.repeat(40) }, '127.0.0.4'),
    ).rejects.toMatchObject({ code: 'INVITATION_INVALID' });
  });

  it('enforces the exact guest and event relationship for guest views', async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const prisma = { event: { findFirst } } as unknown as PrismaService;
    const config = {
      get: (key: string) => (key === 'NODE_ENV' ? 'test' : ''),
    } as unknown as ConfigService<Environment, true>;
    const service = new GuestAccessService(
      prisma,
      new TokenService(),
      new RateLimitService(),
      config,
      new GuestAccessWindowService(),
    );

    await expect(service.guestEvent('event-b', 'guest-a')).rejects.toMatchObject({
      code: 'GUEST_ACCESS_DENIED',
    });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'event-b', guests: { some: { id: 'guest-a' } } },
      }),
    );
  });

  it('rejects a queued personal invitation before its email has been sent', async () => {
    const service = createService({
      guestId: 'guest-a',
      status: 'QUEUED',
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      guest: {
        id: 'guest-a',
        fullName: 'Avery Stone',
        normalizedEmail: 'avery@example.test',
      },
      event: {
        id: 'event-a',
        slug: 'event-a',
        status: 'PUBLISHED',
        startAt: new Date(Date.now() - 60 * 60 * 1000),
        endAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });

    await expect(
      service.exchange(
        { token: 'c'.repeat(40) },
        '127.0.0.3',
        {} as Response,
      ),
    ).rejects.toMatchObject({ code: 'INVITATION_INVALID' });
  });

  it('does not exchange a token whose invitation is not linked to its guest', async () => {
    const service = createService({
      guestId: 'guest-a', guest: { id: 'guest-b' }, status: 'SENT', revokedAt: null,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      event: {
        id: 'event-a', slug: 'event-a', status: 'PUBLISHED',
        startAt: new Date(Date.now() + 60 * 60 * 1000),
        endAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
      },
    });
    await expect(service.exchange({ token: 'c'.repeat(43) }, '127.0.0.3', {} as Response))
      .rejects.toMatchObject({ code: 'INVITATION_INVALID' });
  });

  it('still requires the listed name and email for a shared event link', async () => {
    const event = {
      id: 'event-a', slug: 'event-a', status: 'PUBLISHED',
      startAt: new Date(Date.now() + 3_600_000), endAt: new Date(Date.now() + 2 * 3_600_000),
    };
    const create = vi.fn();
    const service = new GuestAccessService({
      event: { findFirst: vi.fn().mockResolvedValue(event) },
      guest: { findUnique: vi.fn().mockResolvedValue({ id: 'guest-a', fullName: 'Avery Stone' }) },
      guestSession: { create },
    } as unknown as PrismaService, new TokenService(), new RateLimitService(),
    {} as ConfigService<Environment, true>, new GuestAccessWindowService());
    await expect(service.identify(event.slug, { fullName: 'Avery Other', email: 'avery@example.test' },
      '127.0.0.4', {} as Response)).rejects.toMatchObject({ code: 'GUEST_NOT_RECOGNIZED' });
    await expect(service.identify(event.slug, { fullName: 'Avery Stone' },
      '127.0.0.4', {} as Response)).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
  });
});
