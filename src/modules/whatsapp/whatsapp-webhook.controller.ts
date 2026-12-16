import { Controller, Get, Header, HttpCode, Post, Query, Req, type RawBodyRequest } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { WhatsAppDeliveryStatus } from '@prisma/client';
import type { Request } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Environment } from '../../common/config/environment';
import { Public } from '../../common/decorators/public.decorator';
import { ApplicationError } from '../../common/errors/application.error';
import { FieldEncryptionService } from '../../common/security/field-encryption.service';
import { whatsappSender } from '../../common/whatsapp/whatsapp-settings';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { JobQueue } from '../../infrastructure/jobs/job-queue';
import { START_CHAT_PAYLOAD, WHATSAPP_REPLY, type WhatsAppReplyJob } from './whatsapp-jobs';

export const WHATSAPP_WEBHOOK_PATH = 'webhooks/whatsapp';

const webhookId = z.string().min(1).max(256);
const phoneNumber = z.string().regex(/^[1-9]\d{6,14}$/);
const incoming = z.object({
  id: webhookId,
  from: phoneNumber.optional(),
  from_user_id: webhookId.optional(),
  timestamp: z.string().regex(/^\d{1,12}$/).transform((value) => Number(value) * 1_000),
  context: z.object({ id: webhookId }).optional(),
});
const message = z.discriminatedUnion('type', [
  incoming.extend({ type: z.literal('text'), text: z.object({ body: z.string().trim().min(1).max(4_000) }) }),
  incoming.extend({
    type: z.literal('button'), button: z.object({ payload: z.literal(START_CHAT_PAYLOAD) }),
    context: z.object({ id: webhookId }),
  }),
]);
const statusEvent = z.object({
  id: webhookId,
  status: z.enum(['sent', 'delivered', 'read', 'failed']),
  recipient_user_id: webhookId.optional(),
  biz_opaque_callback_data: z.uuid().optional().catch(undefined),
});
const value = z.object({
  messaging_product: z.literal('whatsapp'),
  metadata: z.object({ phone_number_id: z.string() }),
  messages: z.array(z.unknown()).default([]),
  statuses: z.array(z.unknown()).default([]),
});
const notification = z.object({
  object: z.literal('whatsapp_business_account'),
  entry: z.array(z.object({
    id: z.string(), changes: z.array(z.object({ field: z.string(), value: z.unknown() })),
  })),
});
const transitions = {
  sent: { previous: ['SENDING'], next: 'ACCEPTED' },
  delivered: { previous: ['SENDING', 'ACCEPTED'], next: 'DELIVERED' },
  read: { previous: ['SENDING', 'ACCEPTED', 'DELIVERED'], next: 'READ' },
  failed: { previous: ['SENDING', 'ACCEPTED'], next: 'FAILED' },
} satisfies Record<z.infer<typeof statusEvent>['status'], {
  previous: WhatsAppDeliveryStatus[]; next: WhatsAppDeliveryStatus;
}>;

function secureEqual(supplied: string, expected: string): boolean {
  const value = Buffer.from(supplied);
  const target = Buffer.from(expected);
  return value.length === target.length && timingSafeEqual(value, target);
}

@Public()
@Controller(WHATSAPP_WEBHOOK_PATH)
export class WhatsAppWebhookController {
  constructor(
    private readonly config: ConfigService<Environment, true>,
    private readonly encryption: FieldEncryptionService,
    private readonly jobs: JobQueue,
    private readonly prisma: PrismaService,
  ) {}

  @Get()
  @Header('Content-Type', 'text/plain; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  verify(
    @Query('hub.mode') mode: unknown,
    @Query('hub.verify_token') token: unknown,
    @Query('hub.challenge') challenge: unknown,
  ): string {
    this.requireSender();
    if (mode !== 'subscribe' || typeof token !== 'string' ||
      !secureEqual(token, this.config.get('WHATSAPP_VERIFY_TOKEN', { infer: true })) ||
      typeof challenge !== 'string' || !challenge.length || challenge.length > 256)
      throw new ApplicationError(403, 'WHATSAPP_VERIFICATION_FAILED', 'Webhook verification failed.');
    return challenge;
  }

  @Post()
  @HttpCode(200)
  async receive(@Req() request: RawBodyRequest<Request>) {
    const sender = this.requireSender();
    const signature = request.header('x-hub-signature-256');
    if (!request.rawBody || !signature ||
      !secureEqual(signature, `sha256=${createHmac('sha256', this.config.get('WHATSAPP_APP_SECRET', { infer: true }))
        .update(request.rawBody).digest('hex')}`))
      throw new ApplicationError(401, 'WHATSAPP_INVALID_SIGNATURE', 'Invalid webhook signature.');

    const envelope = notification.safeParse(request.body);
    if (!envelope.success) return { received: true };
    for (const entry of envelope.data.entry) {
      if (entry.id !== sender.accountId) continue;
      for (const change of entry.changes) {
        if (change.field !== 'messages') continue;
        const parsed = value.safeParse(change.value);
        if (!parsed.success || parsed.data.metadata.phone_number_id !== sender.id) continue;
        for (const candidate of parsed.data.statuses) {
          const status = statusEvent.safeParse(candidate);
          if (status.success) await this.saveStatus(sender.id, status.data);
        }
        for (const candidate of parsed.data.messages) {
          const inbound = message.safeParse(candidate);
          if (!inbound.success) continue;
          const { data } = inbound;
          if ((!data.from && !data.from_user_id) || data.timestamp > Date.now() + 60_000 ||
            (data.from && sender.recipients && !sender.recipients.has(data.from))) continue;
          const encryptedText = this.encryption.encrypt(data.type === 'button' ? 'Start chat' : data.text.body);
          if (!encryptedText) continue;
          const payload: WhatsAppReplyJob = {
            senderId: sender.id, messageId: data.id, encryptedText, timestamp: data.timestamp,
            ...(data.from ? { from: data.from } : {}),
            ...(data.from_user_id ? { userId: data.from_user_id } : {}),
            ...(data.context ? { quotedId: data.context.id } : {}),
          };
          await this.jobs.enqueue({
            type: WHATSAPP_REPLY, idempotencyKey: `whatsapp-inbound:${sender.id}:${data.id}`, payload, maxAttempts: 1,
          });
        }
      }
    }
    return { received: true };
  }

  private requireSender() {
    const sender = whatsappSender(this.config);
    if (!sender) throw new ApplicationError(404, 'WHATSAPP_DISABLED', 'Webhook is unavailable.');
    return sender;
  }

  private async saveStatus(senderId: string, receipt: z.infer<typeof statusEvent>) {
    const { previous, next } = transitions[receipt.status];
    const { id, biz_opaque_callback_data: deliveryId, recipient_user_id: userId } = receipt;
    const match = { senderId, OR: [
      { messageId: id },
      ...(deliveryId ? [{ id: deliveryId, messageId: null }] : []),
    ] };
    await this.prisma.whatsAppDelivery.updateMany({
      where: { ...match, status: { in: previous } },
      data: { messageId: id, status: next },
    });
    if (userId) await this.prisma.whatsAppDelivery.updateMany({
      where: { senderId, messageId: id, recipientUserId: null }, data: { recipientUserId: userId },
    });
  }
}
