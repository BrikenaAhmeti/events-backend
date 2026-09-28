import type { AuthenticatedActor } from '../../../common/types/request.types';
import { AuthorizationService } from '../../memberships/application/authorization.service';
import { Permission } from '../../memberships/domain/permission';
import { EventLifecycleService } from './event-lifecycle.service';
import { EventMutationPolicyService } from './event-mutation-policy.service';

const actor: AuthenticatedActor = {
  userId: 'creator', supabaseUserId: 'identity', email: 'creator@example.test',
  firstName: 'Event', lastName: 'Creator', platformRole: null,
  memberships: [{
    clientId: 'client-a', role: 'CLIENT_STAFF', status: 'ACTIVE',
    permissions: [Permission.EVENT_EDIT],
  }],
};

describe('EventMutationPolicyService schedule changes', () => {
  const policy = new EventMutationPolicyService(new AuthorizationService(), new EventLifecycleService());
  const event = {
    clientId: 'client-a', createdByUserId: actor.userId, status: 'PUBLISHED' as const,
    startAt: new Date(Date.now() - 60_000), endAt: new Date(Date.now() + 60_000),
  };

  it('allows the creator to change an ongoing schedule while other event changes are closed', () => {
    expect(policy.canMutateSchedule(actor, event)).toBe(true);
    expect(policy.canMutate(actor, event, Permission.EVENT_EDIT)).toBe(false);
    expect(() => policy.assertScheduleMutable(actor, event)).not.toThrow();
  });

  it('closes schedule changes after the event ends or is cancelled', () => {
    for (const closed of [
      { ...event, endAt: new Date(Date.now() - 60_000) },
      { ...event, status: 'CANCELLED' as const },
    ]) {
      expect(policy.canMutateSchedule(actor, closed)).toBe(false);
      expect(() => policy.assertScheduleMutable(actor, closed)).toThrow('The event schedule can no longer be changed.');
    }
  });

  it('keeps event ownership checks for schedule changes', () => {
    const anotherStaffEvent = { ...event, createdByUserId: 'other-staff' };
    expect(policy.canMutateSchedule(actor, anotherStaffEvent)).toBe(false);
    expect(() => policy.assertScheduleMutable(actor, anotherStaffEvent)).toThrow('Staff can change only events they created.');
  });
});
