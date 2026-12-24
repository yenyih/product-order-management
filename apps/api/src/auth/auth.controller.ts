import type { IncomingMessage, ServerResponse } from 'node:http';
import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { z } from 'zod';
import type { Role } from '../generated/prisma/client.js';
import { parseInput } from '../http/api-error.js';
import { type Permission, permissionsOf } from './permissions.js';
import {
  AllowAnyone,
  AllowSignedIn,
  CurrentUser,
  sessionTokenOf,
  setSessionCookie,
} from './session.guard.js';
import { type CurrentStaff, SESSION_SECONDS, SessionService } from './session.service.js';

/** Stored in lower case, so it is compared so too. */
export const staffEmail = z.email().max(254).toLowerCase();

const loginInput = z.strictObject({ email: staffEmail, password: z.string().min(1).max(200) });

interface StaffView {
  id: string;
  email: string;
  name: string;
  role: Role;
  permissions: Permission[];
}

const viewOf = ({ id, email, name, role }: Omit<CurrentStaff, 'sessionId'>): StaffView => ({
  id,
  email,
  name,
  role,
  permissions: permissionsOf(role),
});

@Controller('admin/auth')
export class AuthController {
  constructor(private readonly sessions: SessionService) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @AllowAnyone()
  async login(
    @Body() body: unknown,
    @Req() request: IncomingMessage & { ip: string },
    @Res({ passthrough: true }) response: ServerResponse,
  ): Promise<StaffView> {
    const { email, password } = parseInput(loginInput, body);
    // One address, however the connection writes it.
    const ip = request.ip.replace(/^::ffff:/i, '');
    const { token, user } = await this.sessions.login(email, password, ip);
    setSessionCookie(response, token, SESSION_SECONDS);
    return viewOf(user);
  }

  /** Works without a session too, as when it has just expired. */
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @AllowAnyone()
  async logout(
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
  ): Promise<void> {
    const token = sessionTokenOf(request);
    if (token) await this.sessions.logout(token);
    setSessionCookie(response, '', 0);
  }

  @Get('me')
  @AllowSignedIn()
  me(@CurrentUser() staff: CurrentStaff): StaffView {
    return viewOf(staff);
  }
}
