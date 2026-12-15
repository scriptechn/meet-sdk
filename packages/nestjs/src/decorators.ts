import { Inject } from '@nestjs/common';
import { MEETING_SERVER } from './tokens.js';

/**
 * Injects the configured `MeetingServer` instance into a NestJS provider or controller.
 */
export const InjectMeetingServer = (): ParameterDecorator & PropertyDecorator =>
  Inject(MEETING_SERVER);
