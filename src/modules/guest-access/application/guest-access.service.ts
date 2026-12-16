import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { CookieOptions, Response } from 'express';
import { z } from 'zod';
import type { Environment } from '../../../common/config/environment';
import { ApplicationError } from '../../../common/errors/application.error';
import { GUEST_SESSION_COOKIE, guestCookieName, guestToken, type GuestCookies } from '../../../common/security/cookie.constants';
import { RateLimitService } from '../../../common/security/rate-limit.service';
import { TokenService } from '../../../common/security/token.service';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { guestNamesMatch } from './guest-names-match';
import { GuestAccessWindowService } from './guest-access-window.service';
import { GUEST_EVENT_UPDATE_ACTION, guestEventUpdateSummary } from '../../../common/events/guest-event-update';

const guestUpdateFields = { id: true, createdAt: true, metadata: true } as const;
const latestGuestUpdate = {
  where: { action: GUEST_EVENT_UPDATE_ACTION },
  orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
  take: 1,
  select: guestUpdateFields,
};

export const identifyGuestSchema = z.object({
  fullName: z.string().trim().min(2).max(200),
  email: z.string().trim().email().transform((value) => value.toLowerCase()),
});

export const invitationTokenSchema = z.object({ token: z.string().min(32).max(200) });

@Injectable()
export class GuestAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokenService,
    private readonly rateLimits: RateLimitService,
    private readonly config: ConfigService<Environment, true>,
    private readonly accessWindow: GuestAccessWindowService,
  ) {}

  async publicEvent(slug: string, cookies?: GuestCookies) {
    const event = await this.prisma.event.findFirst({
      where: { slug, status: { in: ['PUBLISHED', 'CANCELLED'] } },
      select: {
        id: true,
        slug: true,
        name: true,
        category: true,
        description: true,
        destination: true,
        venue: true,
        startAt: true,
        endAt: true,
        timezone: true,
        status: true,
      },
    });
    if (!event) throw new ApplicationError(404, 'EVENT_NOT_FOUND', 'This event is not available.');
    const accessState = this.accessWindow.state(event);
    const sessionToken = guestToken(cookies, event.id);
    const session = accessState === 'ACTIVE' && sessionToken
      ? await this.prisma.guestSession.findFirst({
        where: {
          eventId: event.id, tokenHash: this.tokens.hash(sessionToken), revokedAt: null, expiresAt: { gt: new Date() },
        },
        select: { id: true },
      })
      : null;
    return { ...event, accessState, hasActiveSession: Boolean(session) };
  }

  async publicEventLink(eventId: string) {
    const event = await this.prisma.event.findFirst({
      where: { id: eventId, status: { in: ['PUBLISHED', 'CANCELLED'] } },
      select: { slug: true },
    });
    if (!event) throw new ApplicationError(404, 'EVENT_NOT_FOUND', 'This event is not available.');
    return { slug: event.slug };
  }

  async identify(slug: string, body: unknown, ip: string | undefined, response: Response) {
    this.rateLimits.assert(`guest-identify:${ip ?? 'unknown'}:${slug}`, 8, 15 * 60 * 1000);
    const input = identifyGuestSchema.parse(body);
    const event = await this.prisma.event.findFirst({
      where: { slug, status: { in: ['PUBLISHED', 'CANCELLED'] } },
      select: { id: true, slug: true, status: true, startAt: true, endAt: true },
    });
    if (!event) throw this.notOnList();
    this.accessWindow.assertActive(event);
    const guest = await this.prisma.guest.findUnique({
      where: { eventId_normalizedEmail: { eventId: event.id, normalizedEmail: input.email } },
    });
    if (!guest || !guestNamesMatch(input.fullName, guest.fullName)) throw this.notOnList();
    await this.createSession(guest.id, event, response);
    return { eventId: event.id, eventSlug: event.slug };
  }

  async invitationPreview(body: unknown, ip: string | undefined) {
    this.rateLimits.assert(`invitation-preview:${ip ?? 'unknown'}`, 30, 15 * 60 * 1000);
    const { token } = invitationTokenSchema.parse(body);
    const invitation = await this.invitationForToken(token);
    if (!invitation) throw this.invalidInvitation();
    return {
      event: {
        id: invitation.event.id,
        name: invitation.event.name,
        category: invitation.event.category,
        description: invitation.event.description,
        destination: invitation.event.destination,
        venue: invitation.event.venue,
        startAt: invitation.event.startAt,
        endAt: invitation.event.endAt,
        timezone: invitation.event.timezone,
        accessState: this.accessWindow.state(invitation.event),
      },
      requiresConfirmation: false,
    };
  }

  async exchange(body: unknown, ip: string | undefined, response: Response) {
    this.rateLimits.assert(`invitation-exchange:${ip ?? 'unknown'}`, 15, 15 * 60 * 1000);
    const { token } = invitationTokenSchema.parse(body);
    const invitation = await this.invitationForToken(token);
    if (!invitation?.guestId || !invitation.guest || invitation.guest.id !== invitation.guestId)
      throw this.invalidInvitation();
    this.accessWindow.assertActive(invitation.event);
    await this.createSession(invitation.guestId, invitation.event, response);
    await this.prisma.invitation.update({
      where: { id: invitation.id },
      data: {
        status: 'ACCEPTED',
        acceptedAt: new Date(),
        tokenEncrypted: null,
      },
    });
    return { eventId: invitation.event.id, eventSlug: invitation.event.slug };
  }

  async guestEvent(eventId: string, guestId: string, cookies?: GuestCookies) {
    const event = await this.prisma.event.findFirst({
      where: { id: eventId, guests: { some: { id: guestId } } },
      relationLoadStrategy: 'join',
      select: {
        id: true,
        name: true,
        category: true,
        description: true,
        destination: true,
        venue: true,
        venueAddress: true,
        venueDetails: true,
        restroomInformation: true,
        accessibilityInformation: true,
        parkingInformation: true,
        wifiInformation: true,
        startAt: true,
        endAt: true,
        timezone: true,
        organizerName: true,
        status: true,
        auditLogs: latestGuestUpdate,
        schedule: {
          where: { visibility: 'SHARED' },
          orderBy: { startAt: 'asc' },
          take: 50,
          select: {
            id: true,
            title: true,
            description: true,
            startAt: true,
            endAt: true,
            location: true,
            category: true,
          },
        },
      },
    });
    if (!event)
      throw new ApplicationError(403, 'GUEST_ACCESS_DENIED', 'Guest access is not valid.');
    this.accessWindow.assertActive(event);
    const { auditLogs, ...details } = event;
    const otherEvents = await this.otherGuestEvents(eventId, guestId, cookies);
    return { ...details, otherEvents, accessClosesAt: this.accessWindow.closesAt(event), latestUpdate: guestEventUpdateSummary(auditLogs?.[0]) };
  }

  private async otherGuestEvents(eventId: string, guestId: string, cookies?: GuestCookies) {
    // A shared email or organizer alone never authorizes another event.
    // Each listed chat needs its own valid session in this browser.
    const hashes = Object.entries(cookies ?? {}).flatMap(([name, token]) =>
      (name === GUEST_SESSION_COOKIE || name.startsWith(GUEST_SESSION_COOKIE + '_')) && typeof token === 'string'
        ? [this.tokens.hash(token)] : []);
    if (hashes.length < 2) return [];
    const sessions = await this.prisma.guestSession.findMany({
      where: { tokenHash: { in: hashes }, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { event: { startAt: 'asc' } },
      select: {
        tokenHash: true, guestId: true, guest: { select: { normalizedEmail: true } },
        event: { select: {
          id: true, name: true, startAt: true, endAt: true, timezone: true, status: true, venue: true, organizerName: true,
        } },
      },
    });
    const current = sessions.find(session => session.event.id === eventId && session.guestId === guestId);
    if (!current) return [];
    return sessions.flatMap(({ event, guest, tokenHash }) => {
      const token = guestToken(cookies, event.id);
      if (!token || this.tokens.hash(token) !== tokenHash || event.id === eventId ||
        guest.normalizedEmail !== current.guest.normalizedEmail || this.accessWindow.state(event) !== 'ACTIVE') return [];
      return [{ id: event.id, name: event.name, startAt: event.startAt, timezone: event.timezone,
        venue: event.venue, organizerName: event.organizerName, accessClosesAt: this.accessWindow.closesAt(event) }];
    });
  }

  async guestEventUpdates(eventId: string, guestId: string, after?: string) {
    const event = await this.prisma.event.findFirst({
      where: { id: eventId, guests: { some: { id: guestId } } },
      relationLoadStrategy: 'join',
      select: { status: true, startAt: true, endAt: true, auditLogs: latestGuestUpdate },
    });
    if (!event) throw new ApplicationError(403, 'GUEST_ACCESS_DENIED', 'Guest access is not valid.');
    this.accessWindow.assertActive(event);
    const latestUpdate = guestEventUpdateSummary(event.auditLogs[0]);
    if (!latestUpdate || !after || latestUpdate.id === after) return { latestUpdate };

    const updateScope = { eventId, action: GUEST_EVENT_UPDATE_ACTION };
    const baseline = after === 'start' ? null : await this.prisma.auditLog.findFirst({
      where: { ...updateScope, id: after },
      select: { id: true, createdAt: true },
    });
    if (after !== 'start' && !baseline) return { latestUpdate };

    const records = await this.prisma.auditLog.findMany({
      where: {
        ...updateScope,
        ...(baseline && { OR: [
          { createdAt: { gt: baseline.createdAt } },
          { createdAt: baseline.createdAt, id: { gt: baseline.id } },
        ] }),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: guestUpdateFields,
      take: 50,
    });
    const updates = records.flatMap((record) => {
      const summary = guestEventUpdateSummary(record);
      return summary ? [summary] : [];
    });
    const lastUpdate = updates.at(-1);
    if (!lastUpdate) return { latestUpdate };
    return { latestUpdate: {
      ...lastUpdate,
      fields: [...new Set(updates.flatMap(({ fields }) => fields))],
    } };
  }

  private async createSession(
    guestId: string,
    event: { id: string; endAt: Date | null },
    response: Response,
  ): Promise<void> {
    const token = this.tokens.issue();
    const expiresAt = this.accessWindow.closesAt(event);
    await this.prisma.guestSession.create({
      data: { guestId, eventId: event.id, tokenHash: token.hash, expiresAt },
    });
    response.cookie(guestCookieName(event.id), token.raw, {
      ...this.cookieOptions(),
      expires: expiresAt,
    });
  }

  private cookieOptions(): CookieOptions {
    const production = this.config.get('NODE_ENV', { infer: true }) === 'production';
    const domain = this.config.get('COOKIE_DOMAIN', { infer: true });
    const sameSite = this.config.get('COOKIE_SAME_SITE', { infer: true });
    return {
      httpOnly: true,
      secure: production,
      sameSite,
      path: '/',
      ...(domain ? { domain } : {}),
    };
  }

  private notOnList(): ApplicationError {
    return new ApplicationError(
      403,
      'GUEST_NOT_RECOGNIZED',
      'We could not confirm access with those details.',
    );
  }

  private invalidInvitation(): ApplicationError {
    return new ApplicationError(
      410,
      'INVITATION_INVALID',
      'This invitation is invalid, expired, or could not be confirmed.',
    );
  }

  private async invitationForToken(token: string) {
    const invitation = await this.prisma.invitation.findUnique({
      where: { tokenHash: this.tokens.hash(token) },
      include: {
        guest: { select: { id: true } },
        event: {
          select: {
            id: true,
            slug: true,
            name: true,
            category: true,
            description: true,
            destination: true,
            venue: true,
            startAt: true,
            endAt: true,
            timezone: true,
            status: true,
          },
        },
      },
    });
    if (!invitation?.guestId || !invitation.expiresAt || invitation.revokedAt ||
      !['SENT', 'ACCEPTED'].includes(invitation.status)) return null;
    // When the event window itself has closed, let assertActive report
    // EVENT_ENDED. A separately expired invitation remains invalid.
    if (invitation.expiresAt <= new Date() &&
      (invitation.expiresAt < this.accessWindow.closesAt(invitation.event) ||
        this.accessWindow.state(invitation.event) !== 'ENDED')) return null;
    return invitation;
  }
}
