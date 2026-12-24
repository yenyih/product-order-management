import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  HttpStatus,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { webOrigin } from '../config.js';
import { ApiError } from '../http/api-error.js';
import { can, type Permission } from './permissions.js';
import { type CurrentStaff, SessionService } from './session.service.js';

/** Who may call a route. Only login, logout and "who am I" have one of the first two. */
export type Access = 'ANYONE' | 'SIGNED_IN' | Permission;
export const ACCESS = 'admin:access';

/** Every `/admin` route needs it: the app doesn't start otherwise. */
export const RequirePermission = (permission: Permission) => SetMetadata(ACCESS, permission);
export const AllowAnyone = () => SetMetadata(ACCESS, 'ANYONE' satisfies Access);
export const AllowSignedIn = () => SetMetadata(ACCESS, 'SIGNED_IN' satisfies Access);

type StaffRequest = IncomingMessage & { staff?: CurrentStaff };

/** The member of staff who sent the request. */
export const CurrentUser = createParamDecorator(
  (_: unknown, context: ExecutionContext) =>
    context.switchToHttp().getRequest<StaffRequest>().staff!,
);

const COOKIE = 'session';
const TOKEN = new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]{43})(?:;|$)`);

export const sessionTokenOf = (request: IncomingMessage): string | undefined =>
  TOKEN.exec(request.headers.cookie ?? '')?.[1];

export function setSessionCookie(response: ServerResponse, token: string, seconds: number): void {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  response.setHeader(
    'Set-Cookie',
    `${COOKIE}=${token}; Max-Age=${seconds}; Path=/; HttpOnly; SameSite=Lax${secure}`,
  );
}

/**
 * Guards every route that has an `Access`, before anything about the request is looked up: someone
 * who may not call it learns nothing from the answer.
 */
@Injectable()
export class SessionGuard implements CanActivate {
  private readonly webOrigin = webOrigin();

  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const access = this.reflector.getAllAndOverride<Access | undefined>(ACCESS, targets);
    // Not a route for staff. `AdminRouteCheck` makes sure of that.
    if (!access) return true;

    const http = context.switchToHttp();
    const request = http.getRequest<StaffRequest>();
    http.getResponse<ServerResponse>().setHeader('Cache-Control', 'no-store');
    // Browsers send it with every write. It keeps other sites from using the cookie.
    const isRead = request.method === 'GET' || request.method === 'HEAD';
    if (!isRead && request.headers.origin !== this.webOrigin) {
      throw new ApiError(HttpStatus.FORBIDDEN, {
        code: 'WRONG_ORIGIN',
        message: 'This is only allowed from the back office',
      });
    }
    if (access === 'ANYONE') return true;

    const token = sessionTokenOf(request);
    const staff = token ? await this.sessions.find(token) : null;
    if (!staff) {
      throw new ApiError(HttpStatus.UNAUTHORIZED, {
        code: 'UNAUTHORIZED',
        message: 'Log in first',
      });
    }
    if (access !== 'SIGNED_IN' && !can(staff.role, access)) {
      throw new ApiError(HttpStatus.FORBIDDEN, {
        code: 'FORBIDDEN',
        message: 'Your role does not allow this',
      });
    }
    request.staff = staff;
    return true;
  }
}
