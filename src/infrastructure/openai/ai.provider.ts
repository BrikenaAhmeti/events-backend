export type EventExtractionCandidate = {
  reply?: string;
  nameSuggestions?: string[];
  event?: {
    name?: string;
    category?: string;
    description?: string;
    destination?: string;
    venue?: string;
    venueAddress?: string;
    venueDetails?: string;
    restroomInformation?: string;
    accessibilityInformation?: string;
    parkingInformation?: string;
    wifiInformation?: string;
    startAt?: string;
    endAt?: string;
    startDate?: string;
    endDate?: string;
    startTime?: string;
    endTime?: string;
    timezone?: string;
    organizerName?: string;
    organizerEmail?: string;
  };
  facts: Array<{ key: string; value: string; confidence: number }>;
  schedule: Array<{
    title: string;
    startAt?: string;
    endAt?: string;
    location?: string;
    description?: string;
    category?: string;
  }>;
  guests?: Array<{
    fullName: string;
    email: string | null;
    company?: string | null;
    guestGroup?: string | null;
    notes?: string | null;
    seatNumber?: string | null;
    hotelRoom?: string | null;
    accommodation?: string | null;
    travelInformation?: string | null;
    dietaryInformation?: string | null;
    accessibilityInformation?: string | null;
  }>;
};

export type EventExtractionAttachment = {
  filename: string;
  mimeType: string;
  content: Buffer;
};

export type GroundedAnswerInput = {
  audience: 'SUPER_ADMIN' | 'CLIENT_ADMIN' | 'CLIENT_STAFF' | 'GUEST';
  question: string;
  eventName: string;
  timezone: string;
  structuredContext: string;
  untrustedDocumentContext: string;
  privateGuestContext?: string;
  recentMessages?: Array<{ role: 'user' | 'assistant'; content: string }>;
  requestId: string;
  responseLanguage?: string;
  fallbackLanguage?: string;
  whatsapp?: boolean;
  openingGreeting?: boolean;
};

export abstract class AiProvider {
  abstract extractEventInformation(
    text: string,
    requestId: string,
    focusFields?: string[],
    attachment?: EventExtractionAttachment,
  ): Promise<EventExtractionCandidate>;
  abstract translateGuestNotice(text: string, language: string): Promise<string>;
  abstract answer(
    input: GroundedAnswerInput,
  ): Promise<{ answer: string; language?: string; usage?: Record<string, number> }>;
  async answerStream(
    input: GroundedAnswerInput,
    onDelta: (delta: string) => void,
  ): Promise<{ answer: string; usage?: Record<string, number> }> {
    const response = await this.answer(input);
    onDelta(response.answer);
    return response;
  }
  abstract embed(texts: string[]): Promise<number[][]>;
}
