import { Module } from '@nestjs/common';
import { ClockModule } from '../clock.js';
import { OutboxModule } from '../outbox/outbox.module.js';
import { OrderIntakeService } from './order-intake.service.js';

/** Without the website's endpoints, so that the worker can use it without an API key. */
@Module({
  imports: [ClockModule, OutboxModule],
  providers: [OrderIntakeService],
  exports: [OrderIntakeService],
})
export class OrdersModule {}
