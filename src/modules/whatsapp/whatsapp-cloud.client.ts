import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import type { Environment } from '../../common/config/environment';

type TemplateComponent =
  | { type: 'header'; parameters: [{ type: 'image'; image: { id: string } }] }
  | { type: 'body'; parameters: Array<{ type: 'text'; text: string }> }
  | { type: 'button'; sub_type: 'url'; index: '0'; parameters: [{ type: 'text'; text: string }] };

const messageResponse = z.object({
  messages: z.array(z.object({ id: z.string().min(1) })).min(1),
  contacts: z.array(z.object({ user_id: z.string().optional() })).optional(),
});
const graphError = z.object({ error: z.object({ code: z.number().int() }) });

export class WhatsAppApiError extends Error {
  constructor(readonly rejected: boolean, code?: number) {
    super(rejected ? 'WhatsApp rejected the request.' : 'WhatsApp did not confirm the request.');
    this.name = rejected ? `WhatsAppRejected${code === undefined ? '' : `_${code}`}` : 'WhatsAppRequestUncertain';
  }
}

@Injectable()
export class WhatsAppCloudClient {
  constructor(private readonly config: ConfigService<Environment, true>) {}

  async uploadQrImage(senderId: string, png: Buffer): Promise<string> {
    const form = new FormData();
    form.set('messaging_product', 'whatsapp');
    form.set('type', 'image/png');
    form.set('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'event-qr.png');
    const data = z.object({ id: z.string().min(1) }).parse(await this.post(senderId, 'media', form));
    return data.id;
  }

  sendTemplate(
    delivery: { id: string; senderId: string; recipient: string },
    template: { name: string; body: string[]; slug: string; imageId?: string },
  ) {
    const components: TemplateComponent[] = [];
    if (template.imageId) components.push({
      type: 'header', parameters: [{ type: 'image', image: { id: template.imageId } }],
    });
    components.push(
      { type: 'body', parameters: template.body.map((text) => ({ type: 'text', text })) },
      { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: template.slug }] },
    );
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
    reply: { messageId: string; body: string; userId?: string },
  ) {
    return this.send(delivery, {
      ...(reply.userId ? { recipient: reply.userId } : { to: delivery.recipient }),
      context: { message_id: reply.messageId },
      type: 'text',
      text: { body: reply.body, preview_url: false },
    });
  }

  private async send(delivery: { id: string; senderId: string }, message: Record<string, unknown>) {
    const response = messageResponse.safeParse(await this.post(delivery.senderId, 'messages', {
      messaging_product: 'whatsapp', recipient_type: 'individual',
      biz_opaque_callback_data: delivery.id, ...message,
    }));
    if (!response.success) throw new WhatsAppApiError(false);
    return { messageId: response.data.messages[0].id, userId: response.data.contacts?.[0]?.user_id };
  }

  private async post(senderId: string, resource: 'media' | 'messages', body: FormData | object): Promise<unknown> {
    const version = this.config.get('WHATSAPP_GRAPH_API_VERSION', { infer: true });
    const token = this.config.get('WHATSAPP_ACCESS_TOKEN', { infer: true });
    const multipart = body instanceof FormData;
    const response = await fetch(`https://graph.facebook.com/${version}/${senderId}/${resource}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, ...(multipart ? {} : { 'Content-Type': 'application/json' }) },
      body: multipart ? body : JSON.stringify(body),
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
