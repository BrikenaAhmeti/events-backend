import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { ApplicationError } from '../../../common/errors/application.error';
import { FieldEncryptionService } from '../../../common/security/field-encryption.service';
import type { AuthenticatedActor } from '../../../common/types/request.types';
import { internationalWhatsAppNumber } from '../../../common/whatsapp/whatsapp-number';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { AuthorizationService } from '../../memberships/application/authorization.service';
import { Permission } from '../../memberships/domain/permission';
import type { GuestInput, UpdateGuestInput } from './guest.contracts';
import { EventMutationPolicyService } from '../../events/domain/event-mutation-policy.service';

@Injectable()
export class GuestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authorization: AuthorizationService,
    private readonly encryption: FieldEncryptionService,
    private readonly policy: EventMutationPolicyService,
  ) {}

  async list(actor: AuthenticatedActor, eventId: string, cursor?: string) {
    const event = await this.authorizeEvent(actor, eventId, Permission.GUEST_READ);
    const records = await this.prisma.guest.findMany({
      where: { eventId: event.id },
      take: 51,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      orderBy: { id: 'asc' },
      select: {
        id: true,
        fullName: true,
        firstName: true,
        lastName: true,
        email: true,
        company: true,
        jobTitle: true,
        phone: true,
        guestGroup: true,
        invitations: {
          orderBy: { createdAt: 'desc' }, take: 1,
          select: { id: true, status: true, sentAt: true },
        },
        createdAt: true,
      },
    });
    const items = records.slice(0, 50).map(({ invitations, ...guest }) => ({
      ...guest, latestInvitation: invitations?.[0] ?? null,
    }));
    return {
      items,
      pageInfo: {
        hasNextPage: records.length > 50,
        endCursor: records.length > 50 ? items.at(-1)?.id : null,
      },
    };
  }

  async add(actor: AuthenticatedActor, requestId: string, eventId: string, input: GuestInput) {
    const event = await this.authorizeEvent(actor, eventId, Permission.GUEST_MANAGE);
    try {
      const guest = await this.prisma.guest.create({ data: this.toCreateData(eventId, input) });
      await this.prisma.auditLog.create({
        data: {
          actorUserId: actor.userId,
          clientId: event.clientId,
          eventId,
          action: 'GUEST_ADDED',
          entityType: 'Guest',
          entityId: guest.id,
          requestId,
        },
      });
      return this.toSafeGuest(guest);
    } catch (error) {
      if (typeof error === 'object' && error && 'code' in error && error.code === 'P2002')
        throw new ApplicationError(
          409,
          'GUEST_ALREADY_EXISTS',
          'A guest with this email already exists for the event.',
        );
      throw error;
    }
  }

  async get(actor: AuthenticatedActor, eventId: string, guestId: string) {
    await this.authorizeEvent(actor, eventId, Permission.GUEST_MANAGE);
    const guest = await this.prisma.guest.findFirst({ where: { id: guestId, eventId } });
    if (!guest) throw new ApplicationError(404, 'GUEST_NOT_FOUND', 'Guest not found.');
    const metadata = guest.metadata && typeof guest.metadata === 'object' &&
      !Array.isArray(guest.metadata) ? guest.metadata as Record<string, unknown> : {};
    return {
      id: guest.id,
      fullName: guest.fullName,
      email: guest.email,
      firstName: guest.firstName,
      lastName: guest.lastName,
      company: guest.company,
      jobTitle: guest.jobTitle,
      phone: guest.phone,
      whatsappNumber: guest.whatsappNumber && (
        internationalWhatsAppNumber(guest.phone) === guest.whatsappNumber ? guest.phone : `+${guest.whatsappNumber}`
      ),
      whatsappOptIn: Boolean(guest.whatsappNumber),
      guestGroup: guest.guestGroup,
      notes: this.encryption.decrypt(guest.notesEncrypted),
      dietaryInformation: this.encryption.decrypt(guest.dietaryEncrypted),
      accessibilityInformation: this.encryption.decrypt(guest.accessibilityEncrypted),
      accommodation: this.encryption.decrypt(guest.accommodationEncrypted),
      travelInformation: this.encryption.decrypt(guest.travelEncrypted),
      seatNumber: typeof metadata.seatNumberEncrypted === 'string'
        ? this.encryption.decrypt(metadata.seatNumberEncrypted) ?? ''
        : typeof metadata.seatNumber === 'string' ? metadata.seatNumber : '',
      hotelRoom: typeof metadata.hotelRoomEncrypted === 'string'
        ? this.encryption.decrypt(metadata.hotelRoomEncrypted) ?? ''
        : typeof metadata.hotelRoom === 'string' ? metadata.hotelRoom : '',
    };
  }

  async import(actor: AuthenticatedActor, requestId: string, eventId: string, rows: GuestInput[]) {
    const event = await this.authorizeEvent(actor, eventId, Permission.GUEST_IMPORT);
    const existing = new Set(
      (
        await this.prisma.guest.findMany({
          where: { eventId, normalizedEmail: { in: rows.map(({ email }) => email.toLowerCase()) } },
          select: { normalizedEmail: true },
        })
      ).map(({ normalizedEmail }) => normalizedEmail),
    );
    const accepted: GuestInput[] = [];
    for (const row of rows) {
      const normalizedEmail = row.email.toLowerCase();
      if (existing.has(normalizedEmail)) continue;
      existing.add(normalizedEmail);
      accepted.push(row);
    }
    const guestIds = await this.prisma.$transaction(async (transaction) => {
      const ids: string[] = [];
      for (const row of accepted) {
        const guest = await transaction.guest.create({ data: this.toCreateData(eventId, row) });
        ids.push(guest.id);
      }
      await transaction.auditLog.create({
        data: {
          actorUserId: actor.userId,
          clientId: event.clientId,
          eventId,
          action: 'GUESTS_IMPORTED',
          entityType: 'Guest',
          entityId: eventId,
          requestId,
          metadata: { accepted: accepted.length, duplicates: rows.length - accepted.length },
        },
      });
      return ids;
    });
    return { accepted: accepted.length, duplicates: rows.length - accepted.length, rejected: 0, guestIds };
  }

  async update(
    actor: AuthenticatedActor,
    requestId: string,
    eventId: string,
    guestId: string,
    input: UpdateGuestInput,
  ) {
    const event = await this.authorizeEvent(actor, eventId, Permission.GUEST_MANAGE);
    const existing = await this.prisma.guest.findFirst({ where: { id: guestId, eventId } });
    if (!existing) throw new ApplicationError(404, 'GUEST_NOT_FOUND', 'Guest not found.');
    const phoneIsWhatsAppNumber = existing.whatsappNumber !== null &&
      internationalWhatsAppNumber(existing.phone) === existing.whatsappNumber;
    const phone = input.phone ?? (!existing.phone || phoneIsWhatsAppNumber ? input.whatsappNumber || undefined : undefined);
    let whatsappNumber: string | null | undefined;
    if (input.whatsappNumber !== undefined) {
      whatsappNumber = internationalWhatsAppNumber(input.whatsappNumber);
    } else if (input.whatsappOptIn) {
      whatsappNumber = internationalWhatsAppNumber(phone ?? existing.phone);
      if (!whatsappNumber)
        throw new ApplicationError(400, 'INVALID_WHATSAPP_NUMBER', 'Enter a WhatsApp number with its international country code.');
    } else if (input.whatsappOptIn === false || (input.phone !== undefined && phoneIsWhatsAppNumber &&
      internationalWhatsAppNumber(input.phone) !== existing.whatsappNumber)) {
      whatsappNumber = null;
    }
    try {
      const guest = await this.prisma.$transaction(async (transaction) => {
        const updated = await transaction.guest.update({
          where: {
            id: guestId, eventId,
            ...(phone !== undefined || input.whatsappOptIn ? { phone: existing.phone } : {}),
            ...(whatsappNumber !== undefined ? { whatsappNumber: existing.whatsappNumber } : {}),
          },
          data: { ...this.toUpdateData(input, existing.metadata), phone, whatsappNumber },
        });
        await transaction.auditLog.create({
          data: {
            actorUserId: actor.userId,
            clientId: event.clientId,
            eventId,
            action: 'GUEST_UPDATED',
            entityType: 'Guest',
            entityId: guestId,
            requestId,
            metadata: { fields: Object.keys(input) },
          },
        });
        return updated;
      });
      return this.toSafeGuest(guest);
    } catch (error) {
      if (typeof error === 'object' && error && 'code' in error && error.code === 'P2002')
        throw new ApplicationError(
          409,
          'GUEST_ALREADY_EXISTS',
          'A guest with this email already exists for the event.',
        );
      if (typeof error === 'object' && error && 'code' in error && error.code === 'P2025')
        throw new ApplicationError(409, 'GUEST_CHANGED', 'The guest details changed. Reopen them and try again.');
      throw error;
    }
  }

  async delete(actor: AuthenticatedActor, requestId: string, eventId: string, guestId: string) {
    const event = await this.authorizeEvent(actor, eventId, Permission.GUEST_MANAGE);
    const existing = await this.prisma.guest.findFirst({ where: { id: guestId, eventId }, select: { id: true } });
    if (!existing) throw new ApplicationError(404, 'GUEST_NOT_FOUND', 'Guest not found.');
    await this.prisma.$transaction(async (transaction) => {
      await transaction.guest.delete({ where: { id: guestId } });
      await transaction.auditLog.create({
        data: {
          actorUserId: actor.userId, clientId: event.clientId, eventId,
          action: 'GUEST_DELETED', entityType: 'Guest', entityId: guestId, requestId,
        },
      });
    });
  }

  async assertImportAccess(actor: AuthenticatedActor, eventId: string): Promise<void> {
    await this.authorizeEvent(actor, eventId, Permission.GUEST_IMPORT);
  }

  private async authorizeEvent(actor: AuthenticatedActor, eventId: string, permission: Permission) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, clientId: true, createdByUserId: true, status: true, startAt: true, endAt: true },
    });
    if (!event) throw new ApplicationError(404, 'EVENT_NOT_FOUND', 'Event not found.');
    if (permission === Permission.GUEST_READ) this.authorization.assert(actor, event.clientId, Permission.EVENT_READ);
    else this.policy.assertMutable(actor, event, permission);
    return event;
  }

  private toCreateData(eventId: string, input: GuestInput): Prisma.GuestUncheckedCreateInput {
    return {
      eventId,
      fullName: input.fullName,
      firstName: input.firstName,
      lastName: input.lastName,
      email: input.email,
      normalizedEmail: input.email.toLowerCase(),
      company: input.company,
      jobTitle: input.jobTitle,
      phone: input.phone || input.whatsappNumber || undefined,
      whatsappNumber: input.whatsappNumber !== undefined ? internationalWhatsAppNumber(input.whatsappNumber)
        : input.whatsappOptIn ? internationalWhatsAppNumber(input.phone) : undefined,
      guestGroup: input.guestGroup,
      notesEncrypted: this.encryption.encrypt(input.notes),
      dietaryEncrypted: this.encryption.encrypt(input.dietaryInformation),
      accessibilityEncrypted: this.encryption.encrypt(input.accessibilityInformation),
      accommodationEncrypted: this.encryption.encrypt(input.accommodation),
      travelEncrypted: this.encryption.encrypt(input.travelInformation),
      metadata: {
        ...Object.fromEntries(Object.entries(input.metadata ?? {}).filter(([key]) =>
          key !== 'seatNumber' && key !== 'hotelRoom')),
        seatNumberEncrypted: this.encryption.encrypt(input.seatNumber),
        hotelRoomEncrypted: this.encryption.encrypt(input.hotelRoom),
      },
    };
  }

  private toUpdateData(input: UpdateGuestInput, existingMetadata: Prisma.JsonValue): Prisma.GuestUncheckedUpdateInput {
    const metadata = existingMetadata && typeof existingMetadata === 'object' &&
      !Array.isArray(existingMetadata) ? existingMetadata as Record<string, Prisma.JsonValue> : {};
    return {
      fullName: input.fullName,
      firstName: input.firstName,
      lastName: input.lastName,
      email: input.email,
      normalizedEmail: input.email?.toLowerCase(),
      company: input.company,
      jobTitle: input.jobTitle,
      guestGroup: input.guestGroup,
      notesEncrypted: input.notes === undefined ? undefined : this.encryption.encrypt(input.notes),
      dietaryEncrypted:
        input.dietaryInformation === undefined
          ? undefined
          : this.encryption.encrypt(input.dietaryInformation),
      accessibilityEncrypted:
        input.accessibilityInformation === undefined
          ? undefined
          : this.encryption.encrypt(input.accessibilityInformation),
      accommodationEncrypted:
        input.accommodation === undefined
          ? undefined
          : this.encryption.encrypt(input.accommodation),
      travelEncrypted:
        input.travelInformation === undefined
          ? undefined
          : this.encryption.encrypt(input.travelInformation),
      metadata: input.metadata || input.seatNumber !== undefined || input.hotelRoom !== undefined
        ? {
            ...metadata,
            ...Object.fromEntries(Object.entries(input.metadata ?? {}).filter(([key]) =>
              key !== 'seatNumber' && key !== 'hotelRoom')),
            ...(input.seatNumber !== undefined ? { seatNumberEncrypted: this.encryption.encrypt(input.seatNumber), seatNumber: null } : {}),
            ...(input.hotelRoom !== undefined ? { hotelRoomEncrypted: this.encryption.encrypt(input.hotelRoom), hotelRoom: null } : {}),
          }
        : undefined,
    };
  }

  private toSafeGuest(guest: {
    id: string;
    eventId: string;
    fullName: string;
    email: string;
    company: string | null;
    guestGroup: string | null;
    createdAt: Date;
  }) {
    return {
      id: guest.id,
      eventId: guest.eventId,
      fullName: guest.fullName,
      email: guest.email,
      company: guest.company,
      guestGroup: guest.guestGroup,
      createdAt: guest.createdAt,
    };
  }
}
