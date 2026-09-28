import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ApplicationError } from '../../../common/errors/application.error';
import type { AuthenticatedActor } from '../../../common/types/request.types';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { AiProvider, type EventExtractionAttachment, type EventExtractionCandidate } from '../../../infrastructure/openai/ai.provider';
import { FileStorage } from '../../../infrastructure/storage/file-storage';
import { DocumentTextExtractorService } from '../../documents/application/document-text-extractor.service';
import { FileValidationService } from '../../documents/application/file-validation.service';
import {
  eventFactInputSchema,
  scheduleItemSchema,
  updateEventSchema,
} from '../../events/application/event.contracts';
import {
  type EventCompleteness,
  EventCompletenessService,
} from '../../events/domain/event-completeness.service';
import { AuthorizationService } from '../../memberships/application/authorization.service';
import { Permission } from '../../memberships/domain/permission';
import { chatGuestSchema, validChatGuests } from '../../guests/application/guest.contracts';
import { eventLocalTimeToUtc, eventTimeForReview } from './event-local-time';

const setupSchema = z.object({
  clientId: z.uuid(),
  sessionId: z.uuid(),
  text: z.string().trim().max(80_000).optional(),
  startAt: z.iso.datetime().optional(),
  endAt: z.iso.datetime().optional(),
  timezone: z.string().trim().min(3).max(100).optional(),
  nameDecision: z.enum(['accept', 'reject']).optional(),
  eventName: z.string().trim().min(2).max(160).optional(),
});
const setupStartSchema = z.object({
  clientId: z.uuid(),
  restart: z.boolean().optional().default(false),
});
const dateHintsSchema = z.object({
  startDate: z.iso.date().or(z.literal('')),
  endDate: z.iso.date().or(z.literal('')),
  startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).or(z.literal('')).default(''),
  endTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).or(z.literal('')).default(''),
});
const setupDraftSchema = z.object({
  event: updateEventSchema.default({}),
  dateHints: dateHintsSchema.default({ startDate: '', endDate: '', startTime: '', endTime: '' }),
  facts: z.array(eventFactInputSchema).max(200).default([]),
  schedule: z.array(scheduleItemSchema).max(200).default([]),
  guests: z.array(chatGuestSchema).max(500).default([]),
  suggestedName: z.string().max(160).default(''),
  nameSuggestions: z.array(z.string().min(2).max(160)).max(3).default([]),
  nameWasProvided: z.boolean().default(false),
  nameSuggestionRejected: z.boolean().default(false),
  documentReviewPending: z.boolean().default(false),
  documentReviewBaseline: z.object({
    event: updateEventSchema.default({}),
    dateHints: dateHintsSchema.default({ startDate: '', endDate: '', startTime: '', endTime: '' }),
    facts: z.array(eventFactInputSchema).max(200).default([]),
    schedule: z.array(scheduleItemSchema).max(200).default([]),
    guests: z.array(chatGuestSchema).max(500).default([]),
  }).nullable().default(null),
  pendingDocumentNames: z.array(z.string().max(255)).max(100).default([]),
});

type SetupDraft = z.infer<typeof setupDraftSchema>;

const categoryLabels: Record<string, string> = {
  CORPORATE_INCENTIVE: 'Incentive Experience',
  CONFERENCE: 'Conference',
  CORPORATE_RETREAT: 'Leadership Retreat',
  WEDDING: 'Wedding Celebration',
  SPORTS_TRAVEL: 'Sports Journey',
  GROUP_TOUR: 'Group Journey',
  MEETING: 'Meeting',
  MEMORIAL: 'Memorial',
  OTHER: 'Special Event',
};

const missingLabels: Record<string, string> = {
  name: 'the event name',
  category: 'the event type',
  description: 'the event purpose and description',
  location: 'the destination or venue',
  startAt: 'the event start date and time',
  endAt: 'the event end date and time',
  timezone: 'the event timezone',
  organizerName: 'the organizer name',
  organizerEmail: 'the organizer email',
};

@Injectable()
export class EventSetupAnalysisService {
  private readonly logger = new Logger(EventSetupAnalysisService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly authorization: AuthorizationService,
    private readonly validation: FileValidationService,
    private readonly extractor: DocumentTextExtractorService,
    private readonly ai: AiProvider,
    private readonly completeness: EventCompletenessService,
    private readonly storage: FileStorage,
  ) {}

  async assertUploadAccess(actor: AuthenticatedActor, clientId: string, sessionId: string): Promise<void> {
    this.authorization.assert(actor, clientId, Permission.EVENT_CREATE);
    const session = await this.prisma.conversation.findFirst({
      where: { id: sessionId, clientId, userId: actor.userId, type: 'EVENT_SETUP', state: 'ACTIVE', eventId: null },
      select: { id: true },
    });
    if (!session) throw new ApplicationError(404, 'EVENT_SETUP_NOT_FOUND', 'This event setup is no longer active.');
  }

  async start(actor: AuthenticatedActor, body: unknown) {
    const input = setupStartSchema.parse(body);
    this.authorization.assert(actor, input.clientId, Permission.EVENT_CREATE);
    const client = await this.prisma.client.findUnique({
      where: { id: input.clientId },
      select: { id: true, name: true },
    });
    if (!client) throw new ApplicationError(404, 'CLIENT_NOT_FOUND', 'Client not found.');

    if (input.restart) {
      await this.prisma.conversation.updateMany({
        where: {
          clientId: client.id,
          userId: actor.userId,
          type: 'EVENT_SETUP',
          state: 'ACTIVE',
          eventId: null,
        },
        data: { state: 'ARCHIVED', completedAt: new Date() },
      });
    }

    let session = input.restart
      ? null
      : await this.prisma.conversation.findFirst({
          where: {
            clientId: client.id,
            userId: actor.userId,
            type: 'EVENT_SETUP',
            state: 'ACTIVE',
            eventId: null,
          },
          orderBy: { updatedAt: 'desc' },
          include: {
            messages: { orderBy: { createdAt: 'asc' }, take: 100 },
            setupDocuments: {
              orderBy: { createdAt: 'asc' },
              select: { id: true, originalName: true, size: true },
            },
          },
        });
    const resumed = Boolean(session);
    const welcome = `Let’s set up a new event for ${client.name}. Tell me the event goal, and I’ll work out its type. If you do not have a name, I’ll suggest a few you can choose from or replace with your own. You can also add the location, organizer, and guest names and email addresses, or attach a file. After the basics, I’ll show a separate date step with a calendar and time controls.`;
    if (!session) {
      session = await this.prisma.conversation.create({
        data: {
          clientId: client.id,
          userId: actor.userId,
          type: 'EVENT_SETUP',
          messages: {
            create: { role: 'CONCIERGE', content: welcome, status: 'COMPLETE' },
          },
        },
        include: {
          messages: { orderBy: { createdAt: 'asc' }, take: 100 },
          setupDocuments: {
            orderBy: { createdAt: 'asc' },
            select: { id: true, originalName: true, size: true },
          },
        },
      });
    }
    return {
      sessionId: session.id,
      clientId: client.id,
      clientName: client.name,
      resumed,
      messages: session.messages.map((message, index) => ({
        id: message.id,
        role: message.role,
        content: index === 0 && message.role === 'CONCIERGE' &&
          message.content.startsWith(`Let’s set up a new event for ${client.name}. Tell me what you know about its purpose, dates, location, and organizer.`)
          ? welcome : message.content,
        metadata: message.metadata,
        createdAt: message.createdAt,
      })),
      documents: session.setupDocuments,
      draft: this.readDraft(session.draft),
    };
  }

  async analyze(
    actor: AuthenticatedActor,
    body: unknown,
    file: Express.Multer.File | undefined,
    requestId: string,
  ) {
    const input = setupSchema.parse(body);
    this.authorization.assert(actor, input.clientId, Permission.EVENT_CREATE);
    const session = await this.prisma.conversation.findFirst({
      where: {
        id: input.sessionId,
        clientId: input.clientId,
        userId: actor.userId,
        type: 'EVENT_SETUP',
        state: 'ACTIVE',
        eventId: null,
      },
      include: {
        setupDocuments: { include: { extraction: true } },
        messages: { orderBy: { createdAt: 'desc' }, take: 20 },
      },
    });
    if (!session)
      throw new ApplicationError(
        404,
        'EVENT_SETUP_NOT_FOUND',
        'This event setup is no longer active. Start a new conversation to continue.',
      );
    const client = await this.prisma.client.findUnique({
      where: { id: input.clientId },
      select: { name: true },
    });
    if (!client) throw new ApplicationError(404, 'CLIENT_NOT_FOUND', 'Client not found.');
    const previous = this.readDraft(session.draft);

    if (input.nameDecision || input.eventName) {
      if (previous.documentReviewPending)
        throw new ApplicationError(409, 'EVENT_DOCUMENT_REVIEW_REQUIRED', 'Confirm the document details before choosing an event name.');
      return this.resolveEventName(session.id, previous, input);
    }

    if (!file && input.text && previous.documentReviewPending &&
      this.confirmsDocumentReview(input.text)) {
      return this.resolveDocumentReview(session.id, previous, input.text, true);
    }
    if (!file && input.text && previous.documentReviewPending &&
      this.rejectsDocumentReview(input.text)) {
      return this.resolveDocumentReview(session.id, previous, input.text, false);
    }

    if (!file && input.text && !previous.documentReviewPending &&
      /^(?:no|nope|not yet|that(?:'s| is) (?:wrong|incorrect)|something (?:is|needs) (?:wrong|changing|to change))[.!]?$/i.test(input.text.trim()) &&
      Object.keys(previous.event).length) {
      return this.askForCorrection(session.id, previous, input.text);
    }

    if (!file && input.text && this.requestsTemplate(input.text)) {
      const userMessage = await this.prisma.conversationMessage.create({
        data: {
          conversationId: session.id,
          role: 'USER',
          content: input.text,
          status: 'COMPLETE',
        },
      });
      const message =
        'Download the event brief template below, fill in everything you know, and attach it here when you are ready. You can leave unknown details blank.';
      const assistantMessage = await this.prisma.conversationMessage.create({
        data: {
          conversationId: session.id,
          role: 'CONCIERGE',
          content: message,
          status: 'COMPLETE',
          metadata: { setupTemplate: 'EVENT_BRIEF' },
        },
      });
      return {
        sessionId: session.id,
        message,
        messages: [userMessage, assistantMessage],
        event: { ...previous.event, name: previous.event.name ?? undefined },
        dateHints: previous.dateHints,
        suggestedName: previous.suggestedName,
        nameSuggestions: previous.nameSuggestions,
        nameWasProvided: Boolean(previous.event.name),
        nameSuggestionRejected: previous.nameSuggestionRejected,
        completeness: this.setupCompleteness(previous.event),
        facts: previous.facts,
        schedule: previous.schedule,
        guests: previous.guests,
        documentReviewPending: previous.documentReviewPending,
        extractedFacts: previous.facts.length,
        extractedScheduleItems: previous.schedule.length,
        file: null,
        template: { kind: 'EVENT_BRIEF', fileName: 'feliam-event-brief-template.docx' },
      };
    }

    let fileText = '';
    let savedFile: { id: string; name: string; size: number } | null = null;
    let fileExtension = '';
    let extractedFile: { text: string; metadata: Record<string, number | string> } | undefined;
    if (file) {
      fileExtension = this.validation.validate(file);
      extractedFile = await this.extractor.extract(fileExtension, file.buffer);
      fileText = extractedFile.text;
    }
    const meaningfulSource = [input.text, fileText].filter(Boolean).join('').trim();
    if (!meaningfulSource && fileExtension !== 'pdf') {
      throw new ApplicationError(
        400,
        'EVENT_SOURCE_REQUIRED',
        file
          ? 'I could not read any text from that file. Try a text-based PDF, DOCX, TXT, CSV, or XLSX file, or describe its details in chat.'
          : 'Describe the event or attach an event file to continue.',
      );
    }
    const fileNeedsOriginal = Boolean(file && (fileExtension === 'pdf' && !fileText ||
      fileText.length > 60_000));
    const attachment: EventExtractionAttachment | undefined = file && fileNeedsOriginal
      ? { filename: file.originalname, mimeType: this.analysisMimeType(fileExtension), content: file.buffer }
      : undefined;
    const fileTextForPrompt = fileText.length > 60_000
      ? `${fileText.slice(0, 35_000)}\n[Middle sections are in the attached original file]\n${fileText.slice(-15_000)}`
      : fileText;
    if (file && extractedFile) {
      savedFile = await this.saveSetupDocument(
        actor,
        session.id,
        input.clientId,
        file,
        fileExtension,
        extractedFile,
        requestId,
      );
    }

    const userMessage = await this.prisma.conversationMessage.create({
      data: {
        conversationId: session.id,
        role: 'USER',
        content: input.text || `Attached event file: ${file?.originalname ?? 'event document'}`,
        status: 'COMPLETE',
        metadata: savedFile ? { documentId: savedFile.id, fileName: savedFile.name } : {},
      },
    });
    const recentConversation = [...(session.messages ?? [])]
      .reverse()
      .map(
        (message) =>
          `${message.role === 'USER' ? 'Event creator' : 'Concierge'}: ${message.content}`,
      )
      .join('\n');
    const priorContext = [
      `Current event setup draft (document details may be unconfirmed):\n${JSON.stringify({
        event: previous.event, dateHints: previous.dateHints, facts: previous.facts,
        schedule: previous.schedule, guests: previous.guests,
      })}`,
      recentConversation ? `Recent setup conversation:\n${recentConversation}` : '',
    ]
      .filter(Boolean)
      .join('\n\n')
      .slice(0, 18_000);
    const source = [
      priorContext,
      input.text ? `Latest event creator message:\n${input.text}` : '',
      fileTextForPrompt ? `Attached event file content:\n${fileTextForPrompt}` :
        file ? `Attached event file: ${file.originalname}` : '',
    ].filter(Boolean).join('\n\n');
    let extracted = await this.ai.extractEventInformation(source, requestId, [], attachment);
    if (file) {
      const focusFields = this.missingDocumentFields(extracted.event);
      if (focusFields.length) {
        try {
          const verification = await this.ai.extractEventInformation(
            [input.text ? `Latest event creator message:\n${input.text}` : '',
              fileTextForPrompt
                ? `Attached event file content:\n${fileTextForPrompt}`
                : `Attached event file: ${file.originalname}`].filter(Boolean).join('\n\n'),
            requestId,
            focusFields,
            fileExtension === 'pdf' || fileNeedsOriginal
              ? { filename: file.originalname, mimeType: this.analysisMimeType(fileExtension), content: file.buffer }
              : undefined,
          );
          extracted = this.combineDocumentReadings(extracted, verification);
        } catch {
          this.logger.warn({ requestId }, 'Focused event document verification failed');
        }
      }
    }
    const extractedEvent = extracted.event ?? {};
    const recentMessages = [...(session.messages ?? [])].reverse();
    const latestOrganizerPrompt = [...recentMessages].reverse().find((message) => message.role === 'CONCIERGE');
    const directOrganizerContact = input.text && !file &&
      (this.isOrganizerContactPrompt(latestOrganizerPrompt?.content) ||
        /^(?:the )?organizer\b/i.test(input.text.trim()))
      ? this.parseNameEmailPair(input.text) : null;
    if (directOrganizerContact) {
      extractedEvent.organizerName = directOrganizerContact.name;
      extractedEvent.organizerEmail = directOrganizerContact.email;
      extracted.reply = `I’ve added ${directOrganizerContact.name} as the organizer.`;
    }
    const recoveredOrganizerContact = !directOrganizerContact && !previous.event.organizerEmail &&
      input.text && /\borganizer\b/i.test(input.text) && extractedEvent.organizerName
      ? this.findPriorOrganizerContact(recentMessages, extractedEvent.organizerName) : null;
    if (recoveredOrganizerContact) {
      extractedEvent.organizerEmail = recoveredOrganizerContact.email;
      extracted.reply = `I’ve confirmed ${recoveredOrganizerContact.name} and ${recoveredOrganizerContact.email} as the organizer.`;
    }
    const dateHints = {
      startDate: extractedEvent.startDate ?? previous.dateHints.startDate,
      endDate: extractedEvent.endDate ?? previous.dateHints.endDate,
      startTime: extractedEvent.startTime ?? previous.dateHints.startTime,
      endTime: extractedEvent.endTime ?? previous.dateHints.endTime,
    };
    if (!dateHints.endDate && dateHints.startDate && dateHints.startTime && dateHints.endTime)
      dateHints.endDate = dateHints.startDate;
    const validEventFields = Object.fromEntries(
      Object.entries(updateEventSchema.shape).flatMap(([key, schema]) => {
        const value = extractedEvent[key as keyof typeof extractedEvent];
        if (value === undefined) return [];
        const parsed = schema.safeParse(value);
        return parsed.success ? [[key, parsed.data]] : [];
      }),
    ) as SetupDraft['event'];
    const event = this.mergeEvent(
      this.mergeEvent(previous.event, validEventFields),
      {
        startAt: input.startAt,
        endAt: input.endAt,
        timezone: input.timezone,
      },
    );
    if (event.timezone) {
      const startAt = eventLocalTimeToUtc(dateHints.startDate, dateHints.startTime, event.timezone);
      const endAt = eventLocalTimeToUtc(dateHints.endDate, dateHints.endTime, event.timezone);
      if (startAt && (!event.startAt || (!extractedEvent.startAt &&
        (extractedEvent.startDate || extractedEvent.startTime || extractedEvent.timezone || input.timezone))))
        event.startAt = startAt;
      if (endAt && (!event.endAt || (!extractedEvent.endAt &&
        (extractedEvent.endDate || extractedEvent.endTime || extractedEvent.timezone || input.timezone))))
        event.endAt = endAt;
    }
    const extractedFacts = extracted.facts.flatMap((fact) => {
      const result = eventFactInputSchema.safeParse(fact);
      return result.success ? [result.data] : [];
    });
    const extractedSchedule = extracted.schedule.flatMap((item) => {
      const result = scheduleItemSchema.safeParse(item);
      return result.success ? [result.data] : [];
    });
    const facts = this.mergeFacts(previous.facts, extractedFacts);
    const schedule = this.mergeSchedule(previous.schedule, extractedSchedule);
    const organizerContact = directOrganizerContact ?? recoveredOrganizerContact;
    const parsedGuests = validChatGuests((extracted.guests ?? []).filter((guest) =>
      !organizerContact || (guest.email
        ? guest.email.toLowerCase() !== organizerContact.email.toLowerCase()
        : guest.fullName.trim().toLocaleLowerCase() !== organizerContact.name.toLocaleLowerCase()),
    ));
    const mayManageGuests = this.authorization.can(actor, input.clientId, Permission.GUEST_MANAGE) ||
      this.authorization.can(actor, input.clientId, Permission.EVENT_CREATE);
    const guests = mayManageGuests
      ? validChatGuests([
          ...previous.guests.filter((guest) =>
            !recoveredOrganizerContact || guest.email.toLowerCase() !== recoveredOrganizerContact.email.toLowerCase(),
          ),
          ...parsedGuests.guests,
        ]).guests
      : [];
    if (guests.length > 500) {
      throw new ApplicationError(
        400, 'SETUP_GUEST_LIMIT_EXCEEDED',
        'The setup chat supports up to 500 guests. Create the event workspace, then import the full guest list from Guests.',
      );
    }
    const nameSuggestions = event.name ? [] : this.nameSuggestions(
      extracted.nameSuggestions ?? [], event, previous, client.name,
    );
    const suggestedName = event.name ?? nameSuggestions[0] ?? '';
    const completeness = this.setupCompleteness(event);
    const documentReviewPending = previous.documentReviewPending || Boolean(file);
    const draft: SetupDraft = {
      event,
      dateHints,
      suggestedName,
      nameSuggestions,
      nameWasProvided: Boolean(event.name),
      nameSuggestionRejected: !event.name && previous.nameSuggestionRejected && !(extracted.nameSuggestions?.length),
      facts,
      schedule,
      guests,
      documentReviewPending,
      documentReviewBaseline: previous.documentReviewBaseline ?? (file ? {
        event: previous.event,
        dateHints: previous.dateHints,
        facts: previous.facts,
        schedule: previous.schedule,
        guests: previous.guests,
      } : null),
      pendingDocumentNames: file
        ? [...previous.pendingDocumentNames, file.originalname.slice(0, 255)].slice(0, 100)
        : previous.pendingDocumentNames,
    };
    const message = (documentReviewPending
      ? this.buildDocumentReviewReply(draft, file?.originalname)
      : this.buildReply(extracted.reply, completeness, nameSuggestions, draft.dateHints)) +
      (parsedGuests.missingEmails.length
        ? ` I still need email addresses before I can add these guests: ${parsedGuests.missingEmails.join(', ')}.`
        : '') +
      (parsedGuests.guests.length && !mayManageGuests
        ? ' A team member with guest management access will need to add these guests.'
        : '');
    const assistantMessage = await this.prisma.$transaction(async (transaction) => {
      await transaction.conversation.update({
        where: { id: session.id },
        data: { draft: JSON.parse(JSON.stringify(draft)) as Prisma.InputJsonValue },
      });
      return transaction.conversationMessage.create({
        data: {
          conversationId: session.id,
          role: 'CONCIERGE',
          content: message,
          status: 'COMPLETE',
        },
      });
    });
    return {
      sessionId: session.id,
      message,
      messages: [userMessage, assistantMessage],
      event: { ...event, name: event.name ?? undefined },
      dateHints: draft.dateHints,
      suggestedName,
      nameSuggestions,
      nameWasProvided: Boolean(event.name),
      nameSuggestionRejected: draft.nameSuggestionRejected,
      completeness,
      facts,
      schedule,
      guests,
      documentReviewPending,
      extractedFacts: facts.length,
      extractedScheduleItems: schedule.length,
      file: savedFile,
    };
  }

  private readDraft(value: unknown): SetupDraft {
    const parsed = setupDraftSchema.safeParse(value);
    return parsed.success
      ? parsed.data
      : {
          event: {}, dateHints: { startDate: '', endDate: '', startTime: '', endTime: '' },
          facts: [], schedule: [], guests: [], suggestedName: '',
          nameSuggestions: [],
          nameWasProvided: false, nameSuggestionRejected: false, documentReviewPending: false,
          documentReviewBaseline: null, pendingDocumentNames: [],
        };
  }

  private parseNameEmailPair(text: string): { name: string; email: string } | null {
    const match = /^(?:(?:the )?organizer(?: is|:)?\s*)?([^,\n]{2,160}),\s*([^\s,]+?@[^\s,]+?)(?:\.)?$/i.exec(text.trim());
    if (!match) return null;
    const name = match[1]?.trim();
    const email = match[2]?.trim();
    if (!name || !email || !z.string().min(2).max(160).safeParse(name).success ||
      !z.email().safeParse(email).success ||
      /^(?:guest|attendee|participant)\s*:/i.test(name)) return null;
    return { name, email };
  }

  private isOrganizerContactPrompt(text: string | undefined): boolean {
    return Boolean(text && /organizer.{0,100}(?:name and email|email in one message)/i.test(text));
  }

  private findPriorOrganizerContact(
    messages: Array<{ role: string; content: string }>,
    organizerName: string,
  ): { name: string; email: string } | null {
    for (let index = messages.length - 1; index > 0; index--) {
      if (messages[index]?.role !== 'USER' ||
        !this.isOrganizerContactPrompt(messages[index - 1]?.content)) continue;
      const contact = this.parseNameEmailPair(messages[index]?.content ?? '');
      if (contact?.name.toLocaleLowerCase() === organizerName.trim().toLocaleLowerCase())
        return contact;
    }
    return null;
  }

  private missingDocumentFields(event: EventExtractionCandidate['event']): string[] {
    const fields: string[] = [];
    const addIfMissing = (key: 'name' | 'category' | 'description' | 'timezone' |
      'organizerName' | 'organizerEmail') => {
      if (!event?.[key]) fields.push(key);
    };
    for (const key of ['name', 'category', 'description', 'timezone',
      'organizerName', 'organizerEmail'] as const) addIfMissing(key);
    if (!event?.destination && !event?.venue) fields.push('destination or venue');
    if (!event?.startAt && !event?.startDate) fields.push('startDate');
    if (!event?.endAt && !event?.endDate) fields.push('endDate');
    if (!event?.startAt && !event?.startTime) fields.push('startTime');
    if (!event?.endAt && !event?.endTime) fields.push('endTime');
    return fields;
  }

  private analysisMimeType(extension: string): string {
    return ({
      pdf: 'application/pdf',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      csv: 'text/csv',
      txt: 'text/plain',
    } as Record<string, string>)[extension] ?? 'application/octet-stream';
  }

  private combineDocumentReadings(
    first: EventExtractionCandidate,
    verification: EventExtractionCandidate,
  ): EventExtractionCandidate {
    const event = { ...first.event };
    for (const [key, value] of Object.entries(verification.event ?? {})) {
      if (value && !event[key as keyof typeof event])
        Object.assign(event, { [key]: value });
    }
    return {
      reply: first.reply || verification.reply,
      nameSuggestions: first.nameSuggestions?.length
        ? first.nameSuggestions : verification.nameSuggestions,
      event,
      facts: [...first.facts, ...verification.facts],
      schedule: [...first.schedule, ...verification.schedule],
      guests: [...(first.guests ?? []), ...(verification.guests ?? [])],
    };
  }

  private async resolveEventName(
    sessionId: string,
    previous: SetupDraft,
    input: { nameDecision?: 'accept' | 'reject'; eventName?: string },
  ) {
    const rejected = input.nameDecision === 'reject';
    const name = rejected ? undefined : input.eventName ?? previous.suggestedName;
    if (!rejected && !name)
      throw new ApplicationError(400, 'EVENT_NAME_REQUIRED', 'Provide an event name to continue.');
    const draft: SetupDraft = {
      ...previous,
      event: { ...previous.event, name },
      nameWasProvided: Boolean(name),
      nameSuggestionRejected: rejected,
      nameSuggestions: rejected ? [] : previous.nameSuggestions,
    };
    const completeness = this.setupCompleteness(draft.event);
    const message = rejected
      ? 'What should this event be called? Enter the event name below.'
      : `The event name is ${name}. ${this.buildReply(undefined, completeness, [], draft.dateHints)}`;
    const messages = await this.prisma.$transaction(async (transaction) => {
      const userMessage = await transaction.conversationMessage.create({
        data: {
          conversationId: sessionId, role: 'USER', status: 'COMPLETE',
          content: rejected ? 'I would like to choose a different event name.' : `Use this event name: ${name}`,
        },
      });
      await transaction.conversation.update({
        where: { id: sessionId },
        data: { draft: JSON.parse(JSON.stringify(draft)) as Prisma.InputJsonValue },
      });
      const assistantMessage = await transaction.conversationMessage.create({
        data: { conversationId: sessionId, role: 'CONCIERGE', content: message, status: 'COMPLETE' },
      });
      return [userMessage, assistantMessage];
    });
    return {
      sessionId, message, messages, event: draft.event, dateHints: draft.dateHints,
      suggestedName: draft.suggestedName, nameWasProvided: draft.nameWasProvided,
      nameSuggestions: draft.nameSuggestions,
      nameSuggestionRejected: draft.nameSuggestionRejected,
      completeness, facts: draft.facts, schedule: draft.schedule, guests: draft.guests,
      extractedFacts: draft.facts.length, extractedScheduleItems: draft.schedule.length,
      documentReviewPending: false, file: null,
    };
  }

  private confirmsDocumentReview(text: string): boolean {
    return /^(confirm(?:ed)?(?: (?:details|information|info))?|yes|looks good|all correct|that'?s correct|approved)[.!]?$/i.test(text.trim());
  }

  private async askForCorrection(sessionId: string, draft: SetupDraft, text: string) {
    const message = 'What should I change? For example, tell me “Change the location to Prishtina” or “The start date should be 12 June.” I’ll update the draft and show it again.';
    const messages = await this.prisma.$transaction(async (transaction) => {
      const userMessage = await transaction.conversationMessage.create({
        data: { conversationId: sessionId, role: 'USER', content: text, status: 'COMPLETE' },
      });
      const assistantMessage = await transaction.conversationMessage.create({
        data: { conversationId: sessionId, role: 'CONCIERGE', content: message, status: 'COMPLETE' },
      });
      return [userMessage, assistantMessage];
    });
    return {
      sessionId, message, messages, event: draft.event, dateHints: draft.dateHints,
      suggestedName: draft.suggestedName, nameSuggestions: draft.nameSuggestions,
      nameWasProvided: draft.nameWasProvided,
      nameSuggestionRejected: draft.nameSuggestionRejected,
      completeness: this.setupCompleteness(draft.event),
      facts: draft.facts, schedule: draft.schedule, guests: draft.guests,
      extractedFacts: draft.facts.length, extractedScheduleItems: draft.schedule.length,
      documentReviewPending: false, file: null,
    };
  }

  private rejectsDocumentReview(text: string): boolean {
    return /^(reject|ignore|discard)(?: (?:the |that )?(?:document|extracted (?:details|information)))?[.!]?$/i.test(text.trim());
  }

  private async resolveDocumentReview(
    sessionId: string,
    previous: SetupDraft,
    text: string,
    confirmed: boolean,
  ) {
    const baseline = previous.documentReviewBaseline;
    const draft: SetupDraft = {
      ...previous,
      ...(confirmed || !baseline ? {} : baseline),
      suggestedName: !confirmed && baseline ? baseline.event.name ?? '' : previous.suggestedName,
      nameSuggestions: !confirmed && baseline ? [] : previous.nameSuggestions,
      nameWasProvided: !confirmed && baseline ? Boolean(baseline.event.name) : previous.nameWasProvided,
      documentReviewPending: false,
      documentReviewBaseline: null,
      pendingDocumentNames: [],
    };
    const completeness = this.setupCompleteness(draft.event);
    const message = confirmed
      ? `Thanks, I’ll use those confirmed details. ${this.buildReply(undefined, completeness, [], draft.dateHints)}`
      : `I set aside the extracted event details. The document is still saved as reference material. ${this.buildReply(undefined, completeness, [], draft.dateHints)}`;
    const messages = await this.prisma.$transaction(async (transaction) => {
      const userMessage = await transaction.conversationMessage.create({
        data: { conversationId: sessionId, role: 'USER', content: text, status: 'COMPLETE' },
      });
      await transaction.conversation.update({
        where: { id: sessionId },
        data: { draft: JSON.parse(JSON.stringify(draft)) as Prisma.InputJsonValue },
      });
      const assistantMessage = await transaction.conversationMessage.create({
        data: { conversationId: sessionId, role: 'CONCIERGE', content: message, status: 'COMPLETE' },
      });
      return [userMessage, assistantMessage];
    });
    return {
      sessionId, message, messages, event: draft.event, dateHints: draft.dateHints,
      suggestedName: draft.suggestedName,
      nameSuggestions: draft.nameSuggestions,
      nameWasProvided: Boolean(draft.event.name),
      nameSuggestionRejected: draft.nameSuggestionRejected,
      completeness, facts: draft.facts, schedule: draft.schedule, guests: draft.guests,
      extractedFacts: draft.facts.length,
      extractedScheduleItems: draft.schedule.length,
      documentReviewPending: false,
      file: null,
    };
  }

  private buildDocumentReviewReply(
    draft: SetupDraft,
    latestFileName: string | undefined,
  ): string {
    const labels: Record<string, string> = {
      name: 'Event name', category: 'Type', description: 'Purpose',
      destination: 'Destination', venue: 'Venue', venueAddress: 'Venue address',
      startAt: 'Start', endAt: 'End', timezone: 'Timezone',
      organizerName: 'Organizer', organizerEmail: 'Organizer email',
    };
    const details = Object.entries(draft.event).flatMap(([key, value]) =>
      typeof value === 'string' && value.trim()
        ? [`${labels[key] ?? key}: ${key === 'startAt' || key === 'endAt'
          ? eventTimeForReview(value, draft.event.timezone ?? 'UTC')
          : value.slice(0, 300)}`]
        : [],
    );
    if (!draft.event.startAt && (draft.dateHints.startDate || draft.dateHints.startTime))
      details.push(`Start: ${[draft.dateHints.startDate, draft.dateHints.startTime].filter(Boolean).join(' at ')}${draft.event.timezone ? ` (${draft.event.timezone})` : ' (timezone to confirm)'}`);
    if (!draft.event.endAt && (draft.dateHints.endDate || draft.dateHints.endTime))
      details.push(`End: ${[draft.dateHints.endDate, draft.dateHints.endTime].filter(Boolean).join(' at ')}${draft.event.timezone ? ` (${draft.event.timezone})` : ' (timezone to confirm)'}`);
    const lines = [
      latestFileName
        ? `I read ${latestFileName}. It can be any event document; it does not need to use our template.`
        : `Here is the current draft from ${draft.pendingDocumentNames.join(', ')} with your latest corrections.`,
      details.length ? `Current draft event details to confirm:\n${details.join('\n')}` : 'I could not identify new required event fields from it.',
      draft.facts.length ? `Additional details: ${draft.facts.map((fact) => `${fact.key}: ${fact.value.slice(0, 200)}`).join('; ')}` : '',
      draft.schedule.length ? `Schedule: ${draft.schedule.map((item) => `${item.title} (${item.startAt})`).join('; ')}` : '',
      draft.guests.length ? `Guests: ${draft.guests.map((guest) =>
        `${guest.fullName} <${guest.email}>${guest.seatNumber ? ` · seat ${guest.seatNumber}` : ''}${guest.hotelRoom ? ` · room ${guest.hotelRoom}` : ''}${guest.notes ? ` — ${guest.notes.slice(0, 200)}` : ''}`,
      ).join('; ')}` : '',
      'Please confirm these extracted details, or tell me what to correct. You can also attach another document. I will ask for missing information after you confirm.',
    ];
    return lines.filter(Boolean).join('\n\n');
  }

  private requestsTemplate(text: string): boolean {
    const normalized = text.toLowerCase().trim();
    if (normalized.length > 160) return false;
    return /\btemplate\b|\b(?:blank|sample|download)\s+(?:file|document|spreadsheet)\b/.test(normalized);
  }

  private projectEvent(event: SetupDraft['event']) {
    return {
      name: event.name ?? null,
      category: event.category ?? null,
      description: event.description ?? null,
      destination: event.destination ?? null,
      venue: event.venue ?? null,
      venueAddress: event.venueAddress ?? null,
      venueDetails: event.venueDetails ?? null,
      restroomInformation: event.restroomInformation ?? null,
      accessibilityInformation: event.accessibilityInformation ?? null,
      startAt: event.startAt ? new Date(event.startAt) : null,
      endAt: event.endAt ? new Date(event.endAt) : null,
      timezone: event.timezone ?? null,
      organizerName: event.organizerName ?? null,
      organizerEmail: event.organizerEmail ?? null,
    };
  }

  private setupCompleteness(event: SetupDraft['event']): EventCompleteness {
    return this.completeness.evaluate(this.projectEvent(event), { requireFutureStart: true });
  }

  private buildReply(
    reply: string | undefined,
    completeness: EventCompleteness,
    nameSuggestions: string[] = [],
    dateHints?: SetupDraft['dateHints'],
  ): string {
    const acknowledgement = (reply ?? '')
      .split(/(?<=[.!?])\s+/)
      .filter((sentence) => !sentence.includes('?'))
      .join(' ')
      .trim();
    if (completeness.ready) {
      return `${acknowledgement || 'I captured the event details.'} Please review the event name, type, purpose, dates, location, and organizer in the summary below. Tell me anything to change, or confirm the details to create the event workspace.`;
    }
    const missing = new Set(completeness.missing);
    let question: string;
    if (missing.has('name') && nameSuggestions.length) {
      question = 'Here are some names based on the event goal. Choose one below or write your own. You can also tell me what to change about the suggestions.';
    } else if (missing.has('description') || missing.has('category')) {
      const basics = ['description', 'category'].filter((field) => missing.has(field)).map((field) => missingLabels[field]);
      question = `Tell me ${basics.join(' and ')} in one message.${missing.has('name') ? ' You can choose the suggested event name below or provide your own.' : ''}`;
    } else if (missing.has('name')) {
      question = 'Tell me the event goal so I can suggest a few names, or write your own name below.';
    } else if (
      ['startAt', 'endAt', 'timezone'].some((field) => missing.has(field)) ||
      completeness.warnings.some((warning) =>
        ['endBeforeStart', 'invalidTimezone', 'startInPast'].includes(warning),
      )
    ) {
      const hasDatesAndTimes = Boolean(dateHints?.startDate && dateHints?.endDate &&
        dateHints?.startTime && dateHints?.endTime);
      question = completeness.warnings.includes('startInPast')
        ? 'The start time is in the past. Choose a future date and time in the date step below.'
        : hasDatesAndTimes
          ? 'I found the event dates and times. Please check them and choose the event timezone in the date step below.'
          : 'Next, check the known event dates and times, and fill in anything missing in the date step below.';
    } else if (missing.has('location')) {
      question =
        'Send the destination or city, venue, and venue address in one message, separated by commas. Add “not decided” for anything you do not know yet.';
    } else if (missing.has('organizerName') || missing.has('organizerEmail')) {
      question = missing.has('organizerName') && missing.has('organizerEmail')
        ? 'Send the organizer’s name and email in one message, separated by a comma. For example: Morgan Reed, morgan@example.com.'
        : missing.has('organizerEmail')
          ? 'What is the organizer’s email address?'
          : 'What is the organizer’s name?';
    } else {
      const next = missingLabels[completeness.missing[0] ?? ''] ?? 'the next event detail';
      question = `What should I add for ${next}?`;
    }
    return `${acknowledgement || 'Thanks, I’m ready for the next step.'} ${question}`;
  }

  private mergeEvent(previous: SetupDraft['event'], next: SetupDraft['event']) {
    const merged = { ...previous };
    for (const [key, value] of Object.entries(next)) {
      if (value !== undefined && value !== null && value !== '')
        Object.assign(merged, { [key]: value });
    }
    return merged;
  }

  private mergeFacts(previous: SetupDraft['facts'], next: SetupDraft['facts']) {
    const facts = new Map(previous.map((fact) => [fact.key.toLowerCase(), fact]));
    for (const fact of next) facts.set(fact.key.toLowerCase(), fact);
    return [...facts.values()].slice(0, 200);
  }

  private mergeSchedule(previous: SetupDraft['schedule'], next: SetupDraft['schedule']) {
    const schedule = new Map(
      previous.map((item) => [`${item.title.toLowerCase()}|${item.startAt}`, item]),
    );
    for (const item of next) schedule.set(`${item.title.toLowerCase()}|${item.startAt}`, item);
    return [...schedule.values()].slice(0, 200);
  }

  private async saveSetupDocument(
    actor: AuthenticatedActor,
    sessionId: string,
    clientId: string,
    file: Express.Multer.File,
    extension: string,
    extracted: { text: string; metadata: Record<string, number | string> },
    requestId: string,
  ) {
    const checksum = createHash('sha256').update(file.buffer).digest('hex');
    const duplicate = await this.prisma.document.findUnique({
      where: { setupConversationId_checksum: { setupConversationId: sessionId, checksum } },
    });
    if (duplicate)
      return { id: duplicate.id, name: duplicate.originalName, size: duplicate.size };

    const objectKey = `clients/${clientId}/event-setups/${sessionId}/documents/${randomUUID()}.${extension}`;
    const stored = await this.storage.upload(objectKey, file.buffer, file.mimetype);
    try {
      const document = await this.prisma.$transaction(async (transaction) => {
        const created = await transaction.document.create({
          data: {
            clientId,
            setupConversationId: sessionId,
            uploadedByUserId: actor.userId,
            originalName: file.originalname.slice(0, 255),
            objectKey: stored.objectKey,
            bucket: stored.bucket,
            mimeType: file.mimetype,
            size: file.size,
            checksum,
            processingStatus: 'PENDING',
            extraction: {
              create: {
                extractedText: extracted.text,
                parserVersion: '1.0.0',
                extractionMetadata: extracted.metadata,
              },
            },
          },
        });
        await transaction.auditLog.create({
          data: {
            actorUserId: actor.userId,
            clientId,
            action: 'EVENT_SETUP_DOCUMENT_SAVED',
            entityType: 'Document',
            entityId: created.id,
            requestId,
            metadata: { sessionId },
          },
        });
        return created;
      });
      return { id: document.id, name: document.originalName, size: document.size };
    } catch (error) {
      await this.storage.delete(objectKey).catch(() => undefined);
      throw error;
    }
  }

  private suggestName(event: Record<string, unknown>, clientName: string): string {
    const category =
      typeof event.category === 'string'
        ? (categoryLabels[event.category] ?? 'Special Event')
        : 'Special Event';
    const place =
      typeof event.destination === 'string'
        ? event.destination.split(',')[0]
        : typeof event.venue === 'string'
          ? event.venue
          : clientName;
    const year =
      typeof event.startAt === 'string' && !Number.isNaN(new Date(event.startAt).getTime())
        ? ` ${new Date(event.startAt).getUTCFullYear()}`
        : '';
    return `${place} ${category}${year}`.slice(0, 160);
  }

  private nameSuggestions(
    proposed: string[], event: SetupDraft['event'], previous: SetupDraft, clientName: string,
  ): string[] {
    const names = proposed.map((name) => name.trim()).filter((name) => name.length >= 2 && name.length <= 160);
    if (!names.length && !previous.nameSuggestionRejected) names.push(...previous.nameSuggestions);
    if (!names.length && (event.description || event.category)) {
      const base = this.suggestName(event, clientName);
      const category = categoryLabels[event.category ?? 'OTHER'] ?? 'Special Event';
      if (event.category === 'MEMORIAL') {
        const place = event.destination?.split(',')[0] ?? event.venue ?? clientName;
        names.push(`${place} Remembers`, 'In Memory of Those We Lost', 'Remembrance and Freedom');
      } else {
        names.push(base, `The ${category} in ${event.destination ?? clientName}`, `${category}: Coming Together`);
      }
    }
    return [...new Set(names)].slice(0, 3);
  }
}
