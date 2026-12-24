import { Module, type OnModuleInit } from '@nestjs/common';
import { APP_GUARD, DiscoveryModule, HttpAdapterHost } from '@nestjs/core';
import type { ExpressAdapter } from '@nestjs/platform-express';
import { AuditModule } from '../audit/audit.module.js';
import { trustedProxies } from '../config.js';
import { AdminRouteCheck } from './admin-route-check.js';
import { AuthController } from './auth.controller.js';
import { SessionGuard } from './session.guard.js';
import { SessionService } from './session.service.js';
import { UsersController } from './users.controller.js';
import { UsersService } from './users.service.js';

/** For the API only. */
@Module({
  imports: [DiscoveryModule, AuditModule],
  controllers: [AuthController, UsersController],
  providers: [
    SessionService,
    UsersService,
    AdminRouteCheck,
    { provide: APP_GUARD, useClass: SessionGuard },
  ],
})
export class AuthModule implements OnModuleInit {
  constructor(private readonly host: HttpAdapterHost<ExpressAdapter>) {}

  onModuleInit(): void {
    // Logins are counted per address. Believing the header without a proxy lets anyone choose theirs.
    this.host.httpAdapter.set('trust proxy', trustedProxies());
  }
}
