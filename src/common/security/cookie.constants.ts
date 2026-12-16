export const PLATFORM_ACCESS_COOKIE = 'event_access';
export const PLATFORM_REFRESH_COOKIE = 'event_refresh';
export const GUEST_SESSION_COOKIE = 'event_guest';
export const guestCookieName = (eventId: string) => `${GUEST_SESSION_COOKIE}_${eventId}`;
export type GuestCookies = Record<string, unknown>;

export function guestToken(cookies: GuestCookies | undefined, eventId: string): string | undefined {
  // Existing invitations may still have the original single-event cookie.
  const value = cookies?.[guestCookieName(eventId)] ?? cookies?.[GUEST_SESSION_COOKIE];
  return typeof value === 'string' && value ? value : undefined;
}
export const CSRF_COOKIE = 'event_csrf';
