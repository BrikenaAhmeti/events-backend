import type { AuthenticatedActor } from '../../../common/types/request.types';
import type { PrismaService } from '../../../infrastructure/database/prisma.service';
import { AuthorizationService } from '../../memberships/application/authorization.service';
import { Permission } from '../../memberships/domain/permission';
import type { FieldEncryptionService } from '../../../common/security/field-encryption.service';
import { GuestsService } from './guests.service';
import { EventMutationPolicyService } from '../../events/domain/event-mutation-policy.service';
import { EventLifecycleService } from '../../events/domain/event-lifecycle.service';

const actor: AuthenticatedActor = {
  userId: 'user-a',
  supabaseUserId: 'identity-a',
  email: 'operator@example.test',
  firstName: 'Event',
  lastName: 'Operator',
  platformRole: null,
  memberships: [
    {
      clientId: 'client-a',
      role: 'CLIENT_STAFF',
      status: 'ACTIVE',
      permissions: [Permission.GUEST_MANAGE],
    },
  ],
};

describe('GuestsService', () => {
  it('returns saved private guest details to an authorized editor', async () => {
    const event = { id: 'event-a', clientId: 'client-a', createdByUserId: actor.userId, status: 'READY', startAt: null, endAt: null };
    const decrypt = vi.fn((value: string | null) => value?.replace('encrypted:', '') ?? null);
    const service = new GuestsService({
      event: { findUnique: vi.fn().mockResolvedValue(event) },
      guest: { findFirst: vi.fn().mockResolvedValue({
        id: 'guest-a', eventId: event.id, fullName: 'Avery Stone', email: 'avery@example.test',
        metadata: { seatNumberEncrypted: 'encrypted:B12', hotelRoomEncrypted: 'encrypted:406' }, notesEncrypted: 'encrypted:Enter west door',
        dietaryEncrypted: null, accessibilityEncrypted: null, accommodationEncrypted: null, travelEncrypted: null,
      }) },
    } as unknown as PrismaService, new AuthorizationService(), { decrypt } as unknown as FieldEncryptionService,
    new EventMutationPolicyService(new AuthorizationService(), new EventLifecycleService()));

    await expect(service.get(actor, event.id, 'guest-a')).resolves.toMatchObject({
      notes: 'Enter west door', seatNumber: 'B12', hotelRoom: '406',
    });
  });

  it('allows active event readers to list guests without a separate guest-read grant', async () => {
    const reader: AuthenticatedActor = {
      ...actor,
      memberships: [{ ...actor.memberships[0], permissions: [Permission.EVENT_READ] }],
    };
    const event = { id: 'event-a', clientId: 'client-a', createdByUserId: 'staff-b', status: 'PUBLISHED', startAt: new Date(Date.now() - 86_400_000), endAt: new Date(Date.now() + 86_400_000) };
    const authorization = new AuthorizationService();
    const assert = vi.spyOn(authorization, 'assert');
    const prisma = {
      event: { findUnique: vi.fn().mockResolvedValue(event) },
      guest: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;
    const service = new GuestsService(prisma, authorization, {} as FieldEncryptionService,
      new EventMutationPolicyService(authorization, new EventLifecycleService()));

    await expect(service.list(reader, event.id)).resolves.toMatchObject({ items: [] });
    expect(assert).toHaveBeenCalledWith(reader, event.clientId, Permission.EVENT_READ);
  });

  it.each([
    { createdByUserId: 'staff-b', startAt: new Date(Date.now() + 86_400_000), code: 'EVENT_OWNERSHIP_REQUIRED' },
    { createdByUserId: actor.userId, startAt: new Date(Date.now() - 1), code: 'EVENT_CHANGES_CLOSED' },
  ])('rejects guest mutations when the event policy denies access: $code', async ({ createdByUserId, startAt, code }) => {
    const create = vi.fn();
    const prisma = {
      event: { findUnique: vi.fn().mockResolvedValue({ id: 'event-a', clientId: 'client-a', status: 'PUBLISHED', createdByUserId, startAt, endAt: new Date(Date.now() + 86_400_000) }) },
      guest: { create },
    } as unknown as PrismaService;
    const service = new GuestsService(prisma, new AuthorizationService(), {} as FieldEncryptionService,
      new EventMutationPolicyService(new AuthorizationService(), new EventLifecycleService()));
    await expect(service.add(actor, 'request-a', 'event-a', { fullName: 'Test Guest', email: 'guest@example.test' }))
      .rejects.toMatchObject({ code });
    expect(create).not.toHaveBeenCalled();
  });
  it('scopes a guest update to the exact event relationship', async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const prisma = {
      event: { findUnique: vi.fn().mockResolvedValue({ id: 'event-a', clientId: 'client-a', createdByUserId: actor.userId, status: 'READY', startAt: null, endAt: null }) },
      guest: { findFirst },
    } as unknown as PrismaService;
    const service = new GuestsService(prisma, new AuthorizationService(), {
      encrypt: vi.fn(),
    } as unknown as FieldEncryptionService, new EventMutationPolicyService(new AuthorizationService(), new EventLifecycleService()));

    await expect(
      service.update(actor, 'request-a', 'event-a', 'guest-b', { fullName: 'Updated Guest' }),
    ).rejects.toMatchObject({ code: 'GUEST_NOT_FOUND' });
    expect(findFirst).toHaveBeenCalledWith({ where: { id: 'guest-b', eventId: 'event-a' } });
  });

  it('normalizes a WhatsApp number provided when adding a guest', async () => {
    const event = { id: 'event-a', clientId: 'client-a', createdByUserId: actor.userId, status: 'READY', startAt: null, endAt: null };
    const create = vi.fn().mockResolvedValue({ id: 'guest-a' });
    const service = new GuestsService({
      event: { findUnique: vi.fn().mockResolvedValue(event) },
      guest: { create }, auditLog: { create: vi.fn() },
    } as unknown as PrismaService, new AuthorizationService(), { encrypt: vi.fn() } as unknown as FieldEncryptionService,
    new EventMutationPolicyService(new AuthorizationService(), new EventLifecycleService()));

    await service.add(actor, 'request-a', event.id, {
      fullName: 'Avery Stone', email: 'avery@example.test', whatsappNumber: '+30 690 000 0000',
    });
    expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({
      phone: '+30 690 000 0000', whatsappNumber: '306900000000',
    }) });
  });

  it('preserves an unsubscribe during other edits and registers an explicitly entered number', async () => {
    const event = { id: 'event-a', clientId: 'client-a', createdByUserId: actor.userId, status: 'READY', startAt: null, endAt: null };
    const guest = { id: 'guest-a', phone: '+30 690 000 0000', whatsappNumber: null, metadata: {} };
    const update = vi.fn().mockResolvedValue(guest);
    const transaction = { guest: { update }, auditLog: { create: vi.fn() } };
    const service = new GuestsService({
      event: { findUnique: vi.fn().mockResolvedValue(event) },
      guest: { findFirst: vi.fn().mockResolvedValue(guest) },
      $transaction: (work: (value: typeof transaction) => unknown) => work(transaction),
    } as unknown as PrismaService, new AuthorizationService(), {} as FieldEncryptionService,
    new EventMutationPolicyService(new AuthorizationService(), new EventLifecycleService()));

    await service.update(actor, 'request-a', event.id, guest.id, { fullName: 'Avery Rivers' });
    expect(update).toHaveBeenLastCalledWith({
      where: { id: guest.id, eventId: event.id },
      data: expect.objectContaining({ whatsappNumber: undefined }),
    });
    await service.update(actor, 'request-b', event.id, guest.id, { whatsappNumber: guest.phone });
    expect(update).toHaveBeenLastCalledWith({
      where: { id: guest.id, eventId: event.id, whatsappNumber: null },
      data: expect.objectContaining({ whatsappNumber: '306900000000' }),
    });
  });

  it('deletes only a guest belonging to the event and records the deletion', async () => {
    const event = { id: 'event-a', clientId: 'client-a', createdByUserId: actor.userId, status: 'READY', startAt: null, endAt: null };
    const remove = vi.fn().mockResolvedValue({ id: 'guest-a' });
    const audit = vi.fn().mockResolvedValue({});
    const transaction = { guest: { delete: remove }, auditLog: { create: audit } };
    const prisma = {
      event: { findUnique: vi.fn().mockResolvedValue(event) },
      guest: { findFirst: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'guest-a' }) },
      $transaction: vi.fn((work: (value: typeof transaction) => unknown) => work(transaction)),
    } as unknown as PrismaService;
    const service = new GuestsService(prisma, new AuthorizationService(), {} as FieldEncryptionService,
      new EventMutationPolicyService(new AuthorizationService(), new EventLifecycleService()));

    await expect(service.delete(actor, 'request-a', event.id, 'guest-b'))
      .rejects.toMatchObject({ code: 'GUEST_NOT_FOUND' });
    expect(remove).not.toHaveBeenCalled();
    await service.delete(actor, 'request-a', event.id, 'guest-a');
    expect(remove).toHaveBeenCalledWith({ where: { id: 'guest-a' } });
    const auditInput = audit.mock.calls[0]?.[0] as unknown as { data: { action: string; eventId: string; entityId: string } };
    expect(auditInput.data.action).toBe('GUEST_DELETED');
    expect(auditInput.data.eventId).toBe(event.id);
    expect(auditInput.data.entityId).toBe('guest-a');
  });
});
