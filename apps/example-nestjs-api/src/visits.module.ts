import { Module } from '@nestjs/common';
import { LocalStorageService } from './storage.service.js';
import { VisitsController } from './visits.controller.js';
import { VisitsService } from './visits.service.js';

@Module({
  controllers: [VisitsController],
  providers: [VisitsService, LocalStorageService],
  exports: [VisitsService, LocalStorageService],
})
export class VisitsModule {}
