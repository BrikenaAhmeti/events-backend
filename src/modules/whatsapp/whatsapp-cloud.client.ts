import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import type { Environment } from '../../common/config/environment';
import { START_CHAT_PAYLOAD } from './whatsapp-jobs';

type TemplateComponent =
  | { type: 'body'; parameters: Array<{ type: 'text'; text: string }> }
  | { type: 'button'; sub_type: 'quick_reply'; index: '0'; parameters: [{ type: 'payload'; payload: string }] };

const messageResponse = z.object({
  messages: z.array(z.object({ id: z.string().min(1) })).min(1),
  contacts: z.array(z.object({ user_id: z.string().optional() })).optional(),
});
const graphError = z.object({ error: z.object({ code: z.number().int() }) });

export class WhatsAppApiError extends Error {
  constructor(readonly rejected: boolean, readonly code?: number) {
    super(rejected ? 'WhatsApp rejected the request.' : 'WhatsApp did not confirm the request.');
    this.name = rejected ? `WhatsAppRejected${code === undefined ? '' : `_${code}`}` : 'WhatsAppRequestUncertain';
  }
}

@Injectable()
export class WhatsAppCloudClient {
  constructor(private readonly config: ConfigService<Environment, true>) {}

  sendTemplate(
    delivery: { id: string; senderId: string; recipient: string },
    template: { name: string; body: string[]; invitation: boolean },
  ) {
    const components: TemplateComponent[] = [
      { type: 'body', parameters: template.body.map((text) => ({ type: 'text', text })) },
    ];
    if (template.invitation) components.push({
      type: 'button', sub_type: 'quick_reply', index: '0',
      parameters: [{ type: 'payload', payload: START_CHAT_PAYLOAD }],
    });
    return this.send(delivery, {
      to: delivery.recipient,
      type: 'template',
      template: {
        name: template.name,
        language: { code: this.config.get('WHATSAPP_TEMPLATE_LANGUAGE', { infer: true }) },
        components,
      },
    });
  }

  sendReply(
    delivery: { id: string; senderId: string; recipient: string },
    reply: { messageId?: string; body: string; userId?: string },
  ) {
    return this.send(delivery, {
      ...(reply.userId ? { recipient: reply.userId } : { to: delivery.recipient }),
      ...(reply.messageId && { context: { message_id: reply.messageId } }),
      type: 'text',
      text: { body: reply.body, preview_url: false },
    });
  }

  private async send(delivery: { id: string; senderId: string }, message: Record<string, unknown>) {
    const response = messageResponse.safeParse(await this.post(delivery.senderId, {
      messaging_product: 'whatsapp', recipient_type: 'individual',
      biz_opaque_callback_data: delivery.id, ...message,
    }));
    if (!response.success) throw new WhatsAppApiError(false);
    return { messageId: response.data.messages[0].id, userId: response.data.contacts?.[0]?.user_id };
  }

  private async post(senderId: string, body: object): Promise<unknown> {
    const version = this.config.get('WHATSAPP_GRAPH_API_VERSION', { infer: true });
    const token = this.config.get('WHATSAPP_ACCESS_TOKEN', { infer: true });
    const response = await fetch(`https://graph.facebook.com/${version}/${senderId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
    }).catch(() => { throw new WhatsAppApiError(false); });
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const error = graphError.safeParse(data);
      throw new WhatsAppApiError(response.status < 500 && response.status !== 408, error.data?.error.code);
    }
    return data;
  }
}
