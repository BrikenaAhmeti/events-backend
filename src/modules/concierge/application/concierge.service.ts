import { Injectable } from '@nestjs/common';
import type { ConversationType } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { latestGuestUpdate } from '../../../common/events/guest-event-update';
import { guestUpdates } from './guest-updates';
import { ApplicationError } from '../../../common/errors/application.error';
import { FieldEncryptionService } from '../../../common/security/field-encryption.service';
import type { AuthenticatedActor, GuestActor } from '../../../common/types/request.types';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { AiProvider } from '../../../infrastructure/openai/ai.provider';
import { EventKnowledgeRepository } from '../../knowledge/infrastructure/event-knowledge.repository';
import { AuthorizationService } from '../../memberships/application/authorization.service';
import { Permission } from '../../memberships/domain/permission';
import { languageName, messageLanguage } from './guest-chat-language';
import { privacyNotice, unavailableNotice, type GuestNotice } from './guest-notices';

const answerSchema = z.string().trim().min(1).max(4_000);

export type ConciergeStreamEvent =
  | { type: 'language'; language: string }
  | { type: 'status'; messageId: string; status: 'PROCESSING' }
  | { type: 'delta'; messageId: string; delta: string }
  | {
      type: 'message';
      message: {
        id: string;
        role: 'CONCIERGE';
        content: string;
        status: 'COMPLETE';
        createdAt: Date;
      };
    }
  | { type: 'error'; messageId: string; message: string };

@Injectable()
export class ConciergeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ai: AiProvider,
    private readonly knowledge: EventKnowledgeRepository,
    private readonly authorization: AuthorizationService,
    private readonly encryption: FieldEncryptionService,
  ) {}

  async askPlatform(
    actor: AuthenticatedActor,
    eventId: string,
    question: string,
    requestId: string,
    onEvent?: (event: ConciergeStreamEvent) => void,
  ) {
    const event = await this.loadEvent(eventId);
    this.authorization.assert(actor, event.clientId, Permission.EVENT_READ);
    return this.answer({
      event,
      question,
      requestId,
      type: 'ORGANIZER',
      audience: this.platformAudience(actor, event.clientId),
      userId: actor.userId,
      onEvent,
    });
  }

  async askGuest(
    actor: Pick<GuestActor, 'guestId' | 'eventId'> & { whatsapp?: boolean },
    question: string,
    requestId: string,
    onEvent?: (event: ConciergeStreamEvent) => void,
  ) {
    const event = await this.loadEvent(actor.eventId, true);
    const guest = await this.prisma.guest.findFirst({
      where: { id: actor.guestId, eventId: actor.eventId },
    });
    if (!guest)
      throw new ApplicationError(403, 'GUEST_ACCESS_DENIED', 'Guest access is not valid.');
    const otherGuests = await this.prisma.guest.findMany({
      where: { eventId: actor.eventId, id: { not: guest.id } },
      select: { fullName: true, email: true },
    });
    const otherGuestIdentifiers = otherGuests.flatMap(({ fullName, email }) => [
      fullName, email,
      ...fullName.split(/\s+/).filter((part) => part.length >= 4),
    ]).filter((value) => value.trim().length > 0);
    if (this.asksAboutOtherGuests(question, otherGuestIdentifiers)) {
      return this.replyPrivately(event, guest.id, question, onEvent);
    }
    const privateContext = this.needsPrivateContext(question)
      ? [
          ['Seat number', guest.metadata && typeof guest.metadata === 'object' && !Array.isArray(guest.metadata)
            ? typeof guest.metadata.seatNumberEncrypted === 'string'
              ? this.encryption.decrypt(guest.metadata.seatNumberEncrypted)
              : typeof guest.metadata.seatNumber === 'string' ? guest.metadata.seatNumber : null : null],
          ['Hotel room', guest.metadata && typeof guest.metadata === 'object' && !Array.isArray(guest.metadata)
            ? typeof guest.metadata.hotelRoomEncrypted === 'string'
              ? this.encryption.decrypt(guest.metadata.hotelRoomEncrypted)
              : typeof guest.metadata.hotelRoom === 'string' ? guest.metadata.hotelRoom : null : null],
          ['Your arrangements', this.encryption.decrypt(guest.notesEncrypted)],
          ['Accommodation', this.encryption.decrypt(guest.accommodationEncrypted)],
          ['Travel', this.encryption.decrypt(guest.travelEncrypted)],
          ['Dietary', this.encryption.decrypt(guest.dietaryEncrypted)],
          ['Accessibility', this.encryption.decrypt(guest.accessibilityEncrypted)],
        ]
          .filter(([, value]) => value && !this.mentionsOtherGuest(value, otherGuestIdentifiers))
          .map(([label, value]) => `${label}: ${value}`)
          .join('\n')
      : undefined;
    return this.answer({
      event,
      question,
      requestId,
      type: 'GUEST',
      audience: 'GUEST',
      guestId: guest.id,
      whatsapp: actor.whatsapp,
      privateContext,
      otherGuestIdentifiers,
      onEvent,
    });
  }

  async historyPlatform(actor: AuthenticatedActor, eventId: string) {
    const event = await this.loadEvent(eventId);
    this.authorization.assert(actor, event.clientId, Permission.EVENT_READ);
    const organizer = await this.history(eventId, 'ORGANIZER', actor.userId);
    const setup = await this.prisma.conversation.findFirst({
      where: { eventId, type: 'EVENT_SETUP', userId: actor.userId, state: 'COMPLETED' },
      orderBy: { createdAt: 'desc' },
      select: {
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 100,
          select: { id: true, role: true, content: true, status: true, createdAt: true },
        },
      },
    });
    return {
      ...organizer,
      messages: [...(setup?.messages ?? []), ...organizer.messages]
        .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime()),
    };
  }

  async historyGuest(actor: GuestActor) {
    const conversation = await this.prisma.conversation.findFirst({
      where: { eventId: actor.eventId, type: 'GUEST', state: 'ACTIVE', userId: null, guestId: actor.guestId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        draft: true,
        messages: {
          orderBy: { createdAt: 'desc' }, take: 100,
          select: { id: true, role: true, content: true, status: true, createdAt: true },
        },
      },
    });
    if (!conversation) return { id: null, language: null, messages: [] };
    const draft = conversation.draft as { language?: string } | null;
    return {
      id: conversation.id,
      language: languageName(draft?.language) ? draft?.language : null,
      messages: [...conversation.messages].reverse(),
    };
  }

  async startGuestChat(actor: GuestActor, language: string, requestId: string) {
    const selectedLanguage = languageName(language);
    if (!selectedLanguage)
      throw new ApplicationError(400, 'INVALID_CHAT_LANGUAGE', 'Choose a valid chat language.');
    const event = await this.loadEvent(actor.eventId, true);
    const guest = await this.prisma.guest.findFirst({
      where: { id: actor.guestId, eventId: event.id }, select: { id: true },
    });
    if (!guest)
      throw new ApplicationError(403, 'GUEST_ACCESS_DENIED', 'Guest access is not valid.');
    const response = await this.ai.answer({
      audience: 'GUEST',
      question: 'Begin this new guest conversation.',
      eventName: event.name,
      timezone: event.timezone ?? 'UTC',
      structuredContext: `Event: ${event.name}`,
      untrustedDocumentContext: '',
      recentMessages: [],
      responseLanguage: selectedLanguage,
      openingGreeting: true,
      requestId,
    });
    const opening = z.string().trim().min(2).max(500).safeParse(response.answer);
    if (!opening.success)
      throw new ApplicationError(502, 'CONCIERGE_UNAVAILABLE', 'Concierge could not start the chat. Please try again.');
    return this.prisma.$transaction(async (tx) => {
      await tx.conversation.updateMany({
        where: { eventId: event.id, type: 'GUEST', state: 'ACTIVE', userId: null, guestId: guest.id },
        data: { state: 'COMPLETED', completedAt: new Date() },
      });
      const conversation = await tx.conversation.create({
        data: { clientId: event.clientId, eventId: event.id, guestId: guest.id, type: 'GUEST', draft: { language } },
        select: { id: true },
      });
      const message = await tx.conversationMessage.create({
        data: {
          conversationId: conversation.id,
          role: 'CONCIERGE',
          content: opening.data,
          status: 'COMPLETE',
          metadata: response.usage ?? {},
        },
        select: { id: true, role: true, content: true, status: true, createdAt: true },
      });
      return { id: conversation.id, language, messages: [message] };
    });
  }

  private async answer(input: {
    event: Awaited<ReturnType<ConciergeService['loadEvent']>>;
    question: string;
    requestId: string;
    type: ConversationType;
    audience: 'SUPER_ADMIN' | 'CLIENT_ADMIN' | 'CLIENT_STAFF' | 'GUEST';
    userId?: string;
    guestId?: string;
    privateContext?: string;
    whatsapp?: boolean;
    otherGuestIdentifiers?: string[];
    onEvent?: (event: ConciergeStreamEvent) => void;
  }) {
    const conversation = await this.conversation(
      input.event,
      input.type,
      input.userId,
      input.guestId,
    );
    const language = input.type === 'GUEST'
      ? await this.guestLanguage(conversation, input.question, input.onEvent)
      : undefined;
    const recentMessages = [...(conversation.messages ?? [])].reverse()
      .filter((message) => !this.mentionsOtherGuest(message.content, input.otherGuestIdentifiers))
      .map((message) => ({
        role: message.role === 'USER' ? 'user' as const : 'assistant' as const,
        content: message.content.slice(0, 2_000),
      }));
    await this.prisma.conversationMessage.create({
      data: {
        conversationId: conversation.id,
        role: 'USER',
        content: input.question,
        status: 'COMPLETE',
      },
    });
    const responseMessageId = randomUUID();
    this.publish(input, {
      type: 'status',
      messageId: responseMessageId,
      status: 'PROCESSING',
    });
    try {
      const updates = language ? guestUpdates(input.event.auditLogs ?? []) : undefined;
      const notice = updates?.answer(input.question);
      const direct = notice && !this.containsGuestRosterData(notice) &&
        !this.mentionsOtherGuest(notice, input.otherGuestIdentifiers) ? notice : undefined;
      const [embedding] = direct ? [] : await this.ai.embed([input.question]);
      const semantic = embedding
        ? await this.knowledge.semanticSearch(input.event.id, embedding)
        : [];
      const context = {
          audience: input.audience,
          question: input.question,
          eventName: input.event.name,
          timezone: input.event.timezone ?? 'UTC',
          structuredContext: this.withoutOtherGuests(
            this.structuredContext(input.event, input.question, language ? language.detected ?? 'auto' : undefined, updates?.context),
            input.otherGuestIdentifiers,
            input.audience === 'GUEST',
            [input.event.organizerEmail, ...input.event.contacts.map(({ email }) => email)].filter((value): value is string => Boolean(value)),
          ),
          untrustedDocumentContext: semantic
            .map(({ content }) => content)
            .filter((content) => !this.mentionsOtherGuest(content, input.otherGuestIdentifiers) &&
              (input.audience !== 'GUEST' || !this.containsGuestRosterData(content)))
            .join('\n---\n')
            .slice(0, 20_000),
          privateGuestContext: input.privateContext,
          recentMessages,
          requestId: input.requestId,
          whatsapp: input.whatsapp,
          responseLanguage: languageName(language?.detected) ?? undefined,
          fallbackLanguage: languageName(language?.current) ?? undefined,
        };
      const response = direct ? { answer: direct, language: 'en', usage: {} } : input.audience === 'GUEST'
        ? await this.ai.answer(context)
        : await this.ai.answerStream(context, (delta) =>
            this.publish(input, { type: 'delta', messageId: responseMessageId, delta }),
          );
      const answer = answerSchema.safeParse(response.answer);
      // A short or transliterated question may be ambiguous to the local
      // detector. Keep the language actually used for follow-ups like “2”.
      const reported = 'language' in response ? response.language : undefined;
      if (answer.success && language && typeof reported === 'string' && languageName(reported) &&
        reported !== language.current) {
        await language.remember(reported);
        language.current = reported;
      }
      const safeAnswer = answer.success && !this.mentionsOtherGuest(answer.data, input.otherGuestIdentifiers)
        ? answer.data
        : language
          ? await this.guestNotice(language.current, answer.success ? privacyNotice : unavailableNotice)
          : 'I do not have that information for this event yet.';
      if (input.audience === 'GUEST')
        this.publish(input, { type: 'delta', messageId: responseMessageId, delta: safeAnswer });
      const message = await this.prisma.conversationMessage.create({
        data: {
          id: responseMessageId,
          conversationId: conversation.id,
          role: 'CONCIERGE',
          content: safeAnswer,
          status: 'COMPLETE',
          metadata: response.usage ?? {},
        },
      });
      this.publish(input, {
        type: 'message',
        message: {
          id: message.id,
          role: 'CONCIERGE',
          content: message.content,
          status: 'COMPLETE',
          createdAt: message.createdAt,
        },
      });
      return { conversationId: conversation.id, message };
    } catch (error) {
      const failed = await this.prisma.conversationMessage.create({
        data: {
          id: responseMessageId,
          conversationId: conversation.id,
          role: 'CONCIERGE',
          content: language ? await this.guestNotice(language.current, unavailableNotice)
            : 'Concierge is temporarily unavailable. Please try again shortly.',
          status: 'FAILED',
        },
      });
      this.publish(input, {
        type: 'error',
        messageId: failed.id,
        message: failed.content,
      });
      throw error;
    }
  }

  private publish(
    input: { onEvent?: (event: ConciergeStreamEvent) => void },
    event: ConciergeStreamEvent,
  ): void {
    input.onEvent?.(event);
  }

  private async loadEvent(eventId: string, guest = false) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: {
        auditLogs: guest ? { ...latestGuestUpdate, take: 10 } : false,
        schedule: { ...(guest ? { where: { visibility: 'SHARED' } } : {}), orderBy: { startAt: 'asc' }, take: 100 },
        facts: { take: 200 },
        contacts: { take: 50 },
        locations: { take: 50 },
      },
    });
    if (!event) throw new ApplicationError(404, 'EVENT_NOT_FOUND', 'Event not found.');
    return event;
  }

  private async conversation(
    event: { id: string; clientId: string },
    type: ConversationType,
    userId?: string,
    guestId?: string,
  ) {
    const include = { messages: {
      where: { status: 'COMPLETE' as const },
      orderBy: { createdAt: 'desc' as const },
      take: 8,
      select: { role: true, content: true },
    } };
    const existing = await this.prisma.conversation.findFirst({
      where: {
        eventId: event.id,
        type,
        state: 'ACTIVE',
        userId: userId ?? null,
        guestId: guestId ?? null,
      },
      orderBy: { createdAt: 'desc' },
      include,
    });
    return (
      existing ??
      this.prisma.conversation.create({
        data: { clientId: event.clientId, eventId: event.id, type, userId, guestId,
          ...(type === 'GUEST' ? { draft: { language: 'en' } } : {}) },
        include,
      })
    );
  }

  private async history(
    eventId: string,
    type: ConversationType,
    userId?: string,
    guestId?: string,
  ) {
    const conversation = await this.prisma.conversation.findFirst({
      where: {
        eventId,
        type,
        state: 'ACTIVE',
        userId: userId ?? null,
        guestId: guestId ?? null,
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 100,
          select: { id: true, role: true, content: true, status: true, createdAt: true },
        },
      },
    });
    return conversation
      ? { ...conversation, messages: [...conversation.messages].reverse() }
      : { id: null, messages: [] };
  }

  private needsPrivateContext(question: string): boolean {
    return /(?:^|\s)(?:μου|δωμάτιο|θέση|τραπέζι|πτήση|ξενοδοχείο|μεταφορά)(?!\p{L})/iu.test(question) ||
      /\b(my|mine|room|flight|transfer|dietary|allerg|accessib|hotel|seat|table|arrangement|assignment|entry|door)\b/i.test(question);
  }

  private mentionsOtherGuest(value: string, identifiers: string[] | undefined): boolean {
    const normalized = value.toLocaleLowerCase();
    return Boolean(identifiers?.some((identifier) =>
      normalized.includes(identifier.toLocaleLowerCase()),
    ));
  }

  private withoutOtherGuests(
    value: string, identifiers: string[] | undefined, guestAudience: boolean,
    publicEmails: string[] = [],
  ): string {
    if (!guestAudience) return value;
    return value.split('\n')
      .filter((line) => !this.mentionsOtherGuest(line, identifiers) &&
        !this.containsGuestRosterData(publicEmails.reduce((text, email) => text.replaceAll(email, ''), line)))
      .join('\n');
  }

  private containsGuestRosterData(value: string): boolean {
    return /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|\b((guest|attendee|participant|delegate)\s+(list|roster|names?|emails?|contacts?)|seating chart|seat assignment|assigned seating|table assignment|room allocation|rooming list|personal details)\b/i.test(value);
  }

  private asksAboutOtherGuests(question: string, identifiers: string[]): boolean {
    return this.mentionsOtherGuest(question, identifiers) ||
      /(?:άλλ(?:οι|ους|ων) (?:καλεσμέν|επισκέπτ)|λίστα (?:καλεσμένων|συμμετεχόντων)|ποιοι (?:έρχονται|συμμετέχουν)|δίπλα μου)/iu.test(question) ||
      /\b(other guests?|another guest|guest list|attendee list|who else|who is (coming|attending|sitting)|who'?s (coming|attending|sitting)|everyone else|someone else|their (seat|room|email|phone|details)|(?:who is|who sits|who is sitting|who is seated) (?:near|next to|beside) me|my neighbou?r|my room ?mate|table ?mates?)\b|\b(all|other|another|list of|names of)\s+(the\s+)?(guests?|attendees?|participants?)\b|\b(guest|attendee|participant)\s+(names?|emails?|contacts?|seats?|rooms?)\b/i.test(question);
  }

  private async guestLanguage(
    conversation: { id: string; draft: unknown }, question: string,
    onEvent?: (event: ConciergeStreamEvent) => void,
  ) {
    const draft = conversation.draft as { language?: string } | null;
    const detected = messageLanguage(question);
    const previous = draft?.language ?? 'en';
    const remember = async (code: string) => {
      await this.prisma.conversation.update({
        where: { id: conversation.id }, data: { draft: { ...draft, language: code } },
      });
      onEvent?.({ type: 'language', language: code });
    };
    if (detected && detected !== previous) await remember(detected);
    return { detected, current: detected ?? previous, remember };
  }

  async guestNotice(code: string, notice: GuestNotice): Promise<string> {
    if (code === 'el' || code === 'en') return notice[code];
    const language = languageName(code);
    if (!language) return notice.en;
    // Only translate predefined copy. Names, verification details and the guest's
    // original question never leave the application for these notices.
    try {
      const translated = await this.ai.translateGuestNotice(notice.en, language);
      if (translated && translated.length <= 1000) return translated;
    } catch {
      // Keep guest access and privacy notices available during provider outages.
    }
    return notice.en;
  }

  private async replyPrivately(
    event: Awaited<ReturnType<ConciergeService['loadEvent']>>,
    guestId: string,
    question: string,
    onEvent?: (event: ConciergeStreamEvent) => void,
  ) {
    const conversation = await this.conversation(event, 'GUEST', undefined, guestId);
    const language = await this.guestLanguage(conversation, question, onEvent);
    const localizedReply = await this.guestNotice(language.current, privacyNotice);
    await this.prisma.conversationMessage.create({
      data: { conversationId: conversation.id, role: 'USER', content: question, status: 'COMPLETE' },
    });
    const message = await this.prisma.conversationMessage.create({
      data: { conversationId: conversation.id, role: 'CONCIERGE', content: localizedReply, status: 'COMPLETE' },
    });
    onEvent?.({
      type: 'message',
      message: {
        id: message.id, role: 'CONCIERGE', content: message.content,
        status: 'COMPLETE', createdAt: message.createdAt,
      },
    });
    return { conversationId: conversation.id, message };
  }

  private platformAudience(
    actor: AuthenticatedActor,
    clientId: string,
  ): 'SUPER_ADMIN' | 'CLIENT_ADMIN' | 'CLIENT_STAFF' {
    if (actor.platformRole === 'SUPER_ADMIN') return 'SUPER_ADMIN';
    return actor.memberships.find(
      (membership) => membership.clientId === clientId && membership.status === 'ACTIVE',
    )?.role === 'CLIENT_ADMIN'
      ? 'CLIENT_ADMIN'
      : 'CLIENT_STAFF';
  }

  private structuredContext(
    event: Awaited<ReturnType<ConciergeService['loadEvent']>>,
    question: string,
    language?: string,
    updates?: string,
  ): string {
    const terms = question
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((term) => term.length > 2);
    const matches = (...values: Array<string | null>) =>
      terms.some((term) => values.some((value) => value?.toLowerCase().includes(term)));
    // Event records and schedules may be in a different language from the guest.
    const multilingual = Boolean(language && language !== 'en');
    const scheduleIntent = multilingual ||
      /\b(when|time|today|tonight|tomorrow|where|schedule|agenda|next|room|meet|registration|speaker|dinner|lunch|breakfast|session)\b/i.test(
        question,
      );
    const contactIntent = multilingual || /\b(contact|phone|email|emergency|organizer|help)\b/i.test(question);
    const locationIntent = multilingual || /\b(where|address|location|venue|room|meet|hotel)\b/i.test(question);
    const schedule = event.schedule
      .filter(
        (item) =>
          scheduleIntent || matches(item.title, item.description, item.location, item.category),
      )
      .slice(0, 30);
    const facts = [...event.facts].sort((left, right) =>
      Number(matches(right.key, right.value)) - Number(matches(left.key, left.value)),
    );
    const contacts = event.contacts
      .filter(
        (contact) =>
          contactIntent || matches(contact.name, contact.role, contact.email, contact.phone),
      )
      .slice(0, 10);
    const locations = event.locations
      .filter(
        (location) => locationIntent || matches(location.name, location.address, location.notes),
      )
      .slice(0, 15);
    const localNow = new Intl.DateTimeFormat('en', {
      dateStyle: 'full',
      timeStyle: 'long',
      timeZone: event.timezone ?? 'UTC',
    }).format(new Date());
    return [
      `Event: ${event.name}`,
      ...(updates ? [updates] : []),
      `Description: ${event.description ?? 'Not provided'}`,
      `Destination: ${event.destination ?? 'Not provided'}`,
      `Venue: ${event.venue ?? 'Not provided'}`,
      `Venue address: ${event.venueAddress ?? 'Not provided'}`,
      `Venue details and wayfinding: ${event.venueDetails ?? 'Not provided'}`,
      `Restrooms: ${event.restroomInformation ?? 'Not provided'}`,
      `Accessibility: ${event.accessibilityInformation ?? 'Not provided'}`,
      `Parking: ${event.parkingInformation ?? 'Not provided'}`,
      `Wi-Fi: ${event.wifiInformation ?? 'Not provided'}`,
      `Organizer: ${event.organizerName ?? 'Not provided'}`,
      `Organizer email: ${event.organizerEmail ?? 'Not provided'}`,
      `Starts: ${event.startAt?.toISOString() ?? 'Not provided'}`,
      `Ends: ${event.endAt?.toISOString() ?? 'Not provided'}`,
      `Current event-local time: ${localNow}`,
      ...schedule.map(
        (item) =>
          `Schedule: ${item.title} | ${item.startAt.toISOString()} | ${item.endAt?.toISOString() ?? ''} | ${item.location ?? ''} | ${item.description ?? ''} | ${item.category ?? ''}`,
      ),
      ...facts.map((fact) => `${fact.key}: ${fact.value}`),
      ...contacts.map(
        (contact) =>
          `Contact: ${contact.name} | ${contact.role ?? ''} | ${contact.email ?? ''} | ${contact.phone ?? ''}`,
      ),
      ...locations.map((location) => `Location: ${location.name} | ${location.address ?? ''}`),
    ]
      .join('\n')
      .slice(0, 30_000);
  }
}
