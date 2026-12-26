import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants.js';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum.js';
import type { ZodType } from 'zod';
import { parseInput } from './api-error.js';

type RouteArgs = Record<string, { data?: string; schema?: unknown }>;

/**
 * Checks what a route takes from its path before anything else that was sent: Nest runs the pipes of
 * all parameters at once, and which error comes first is chance. Interceptors run after the guards,
 * so only whoever may use the route is told.
 */
@Injectable()
export class PathFirstInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const args = (Reflect.getMetadata(
      ROUTE_ARGS_METADATA,
      context.getClass(),
      context.getHandler().name,
    ) ?? {}) as RouteArgs;
    const { params } = context.switchToHttp().getRequest<{ params: Record<string, string> }>();
    for (const [key, { data, schema }] of Object.entries(args)) {
      // The keys are "<kind of parameter>:<its place>".
      const isFromPath = Number(key.split(':')[0]) === RouteParamtypes.PARAM;
      if (isFromPath && data && schema) parseInput(schema as ZodType, params[data]);
    }
    return next.handle();
  }
}
