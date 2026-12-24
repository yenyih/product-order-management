import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Role } from '../generated/prisma/client.js';
import { parseInput } from '../http/api-error.js';
import { id, text } from '../http/input.js';
import { limit, type Page } from '../http/paging.js';
import { staffEmail } from './auth.controller.js';
import { newPassword } from './passwords.js';
import { CurrentUser, RequirePermission } from './session.guard.js';
import type { CurrentStaff } from './session.service.js';
import { UsersService, type UserView } from './users.service.js';

const role = z.enum(Role);
const listQuery = z.strictObject({ cursor: id.optional(), limit });
const createInput = z.strictObject({
  email: staffEmail,
  name: text(100),
  role,
  password: newPassword,
});
const roleInput = z.strictObject({ role });
const passwordInput = z.strictObject({ password: newPassword });

@Controller('admin/users')
@RequirePermission('users.edit')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get()
  list(@Query() query: unknown): Promise<Page<UserView>> {
    return this.users.list(parseInput(listQuery, query));
  }

  @Post()
  create(@CurrentUser() staff: CurrentStaff, @Body() body: unknown): Promise<UserView> {
    return this.users.create(staff, parseInput(createInput, body));
  }

  @Post(':id/role')
  @HttpCode(HttpStatus.OK)
  changeRole(
    @CurrentUser() staff: CurrentStaff,
    @Param('id') userId: string,
    @Body() body: unknown,
  ): Promise<UserView> {
    return this.users.changeRole(staff, parseInput(id, userId), parseInput(roleInput, body).role);
  }

  @Post(':id/disable')
  @HttpCode(HttpStatus.OK)
  disable(@CurrentUser() staff: CurrentStaff, @Param('id') userId: string): Promise<UserView> {
    return this.users.disable(staff, parseInput(id, userId));
  }

  @Post(':id/enable')
  @HttpCode(HttpStatus.OK)
  enable(@CurrentUser() staff: CurrentStaff, @Param('id') userId: string): Promise<UserView> {
    return this.users.enable(staff, parseInput(id, userId));
  }

  @Post(':id/reset-password')
  @HttpCode(HttpStatus.OK)
  resetPassword(
    @CurrentUser() staff: CurrentStaff,
    @Param('id') userId: string,
    @Body() body: unknown,
  ): Promise<UserView> {
    const { password } = parseInput(passwordInput, body);
    return this.users.resetPassword(staff, parseInput(id, userId), password);
  }
}
