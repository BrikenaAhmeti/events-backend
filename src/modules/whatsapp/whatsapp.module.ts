import { Module } from '@nestjs/common';
import { ConciergeModule } from '../concierge/concierge.module';
import { GuestAccessModule } from '../guest-access/guest-access.module';
import { WhatsAppCloudClient } from './whatsapp-cloud.client';
import { WhatsAppWebhookController } from './whatsapp-webhook.controller';
import { WhatsAppWorker } from './whatsapp.worker';

@Module({
  imports: [ConciergeModule, GuestAccessModule],
  controllers: [WhatsAppWebhookController],
  providers: [WhatsAppCloudClient, WhatsAppWorker],
  exports: [WhatsAppWorker],
})
export class WhatsAppModule {}
