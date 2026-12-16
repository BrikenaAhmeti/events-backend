import { Body, Controller, Get, Header, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { z } from 'zod';
import { Public } from '../../../common/decorators/public.decorator';
import type { RequestContext } from '../../../common/types/request.types';
import { GuestAccessService } from '../application/guest-access.service';
import { GuestSessionGuard } from './guest-session.guard';

const guestUpdateCursorSchema = z.union([z.literal('start'), z.uuid()]).optional();

@Public()
@ApiTags('Guest access')
@Controller()
export class GuestAccessController {
  constructor(private readonly access: GuestAccessService) {}

  @Get('public/events/:slug')
  @Header('Cache-Control', 'private, no-store')
  publicEvent(@Param('slug') slug: string, @Req() request: RequestContext) {
    return this.access.publicEvent(slug, request.cookies);
  }

  @Get('public/event-links/:eventId')
  publicEventLink(@Param('eventId') eventId: string) {
    return this.access.publicEventLink(eventId);
  }

  @Post('public/events/:slug/access')
  identify(
    @Param('slug') slug: string,
    @Body() body: unknown,
    @Req() request: RequestContext,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.access.identify(slug, body, request.ip, response);
  }

  @Post('public/invitations/exchange')
  exchange(
    @Body() body: unknown,
    @Req() request: RequestContext,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.access.exchange(body, request.ip, response);
  }

  @Post('public/invitations/preview')
  preview(@Body() body: unknown, @Req() request: RequestContext) {
    return this.access.invitationPreview(body, request.ip);
  }

  @UseGuards(GuestSessionGuard)
  @Get('guest/events/:eventId')
  @Header('Cache-Control', 'private, no-store')
  guestEvent(@Param('eventId') eventId: string, @Req() request: RequestContext) {
    return this.access.guestEvent(eventId, request.guestActor?.guestId ?? '', request.cookies);
  }

  @UseGuards(GuestSessionGuard)
  @Get('guest/events/:eventId/updates')
  @Header('Cache-Control', 'private, no-store')
  guestEventUpdates(@Param('eventId') eventId: string, @Req() request: RequestContext, @Query('after') after: unknown) {
    return this.access.guestEventUpdates(eventId, request.guestActor?.guestId ?? '', guestUpdateCursorSchema.parse(after));
  }
}
