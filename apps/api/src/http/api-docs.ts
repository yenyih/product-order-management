import type { INestApplication } from '@nestjs/common';
import {
  GUARDS_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants.js';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { DocumentBuilder, type OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { z } from 'zod';
import { can } from '../auth/permissions.js';
import { ACCESS, type Access } from '../auth/session.guard.js';
import { Role } from '../generated/prisma/client.js';
import { WebsiteKeyGuard } from '../orders/website-orders.controller.js';
import { OPEN_ACCESS, type OpenAccess } from './open-access.js';

// The API describes itself. The input of a route is the zod schema that checks it, and who may call
// it is what its guards read. Nothing is said here about any one route, so nothing can be out of date.

const SESSION = 'session';
const WEBSITE_KEY = 'websiteKey';
const ERROR = { $ref: '#/components/schemas/Error' };

const OPEN_TEXTS: Record<OpenAccess, string> = {
  'signed webhook': 'Signed webhook: the signature of the sender is checked.',
  'public link': 'Public link: for whoever has the secret token in the address.',
  anyone: 'For anyone.',
};

type Controller = { name: string; prototype: Record<string, unknown> };

interface Route {
  method: string;
  isWithSchema: boolean;
  access?: Access;
  isWithKey: boolean;
  open?: OpenAccess;
}

/** What the code says about each handler, by `<controller>.<handler>`. */
function routesOf(app: INestApplication): Map<string, Omit<Route, 'method'>> {
  const scanner = app.get(MetadataScanner, { strict: false });
  const reflector = app.get(Reflector, { strict: false });
  const controllers = app
    .get(DiscoveryService, { strict: false })
    .getControllers()
    .flatMap(({ metatype }) => (metatype ? [metatype as unknown as Controller] : []));
  return new Map(
    controllers.flatMap((controller) =>
      scanner.getAllMethodNames(controller.prototype).flatMap((name) => {
        const handler = controller.prototype[name] as () => unknown;
        if (reflector.get(PATH_METADATA, handler) === undefined) return [];
        const targets = [handler, controller as unknown as () => unknown];
        const inputs = Object.values(
          (Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, name) ?? {}) as Record<
            string,
            { schema?: unknown }
          >,
        );
        const guards = targets.flatMap((target) => reflector.get<unknown[]>(GUARDS_METADATA, target) ?? []);
        const route = {
          isWithSchema: inputs.some(({ schema }) => schema !== undefined),
          access: reflector.getAllAndOverride<Access | undefined>(ACCESS, targets),
          isWithKey: guards.includes(WebsiteKeyGuard),
          open: reflector.getAllAndOverride<OpenAccess | undefined>(OPEN_ACCESS, targets),
        };
        return [[`${controller.name}.${name}`, route] as const];
      }),
    ),
  );
}

function accessText(id: string, { access, isWithKey, open }: Route): string {
  if (access === 'ANYONE') return 'For anyone, from the back office.';
  if (access === 'SIGNED_IN') return 'For every member of staff who is logged in.';
  if (access) {
    const roles = Object.values(Role).filter((role) => can(role, access));
    return `Needs the permission \`${access}\`: ${roles.join(', ')}.`;
  }
  if (isWithKey) return 'For our website, with its API key.';
  if (open) return OPEN_TEXTS[open];
  throw new Error(`Nothing says who may call ${id}: use @RequirePermission, a guard or @OpenTo`);
}

/** Those that follow from how the route is guarded and what it takes. */
function errorsOf({ method, isWithSchema, access, isWithKey, open }: Route, namesThing: boolean) {
  const isStaff = access !== undefined && access !== 'ANYONE';
  const isWrite = method !== 'get';
  const refusals = [
    ...(isStaff && access !== 'SIGNED_IN' ? ['`FORBIDDEN`: your role does not allow this'] : []),
    ...(access && isWrite ? ['`WRONG_ORIGIN`: only from the back office'] : []),
  ];
  const texts: Record<string, string | false> = {
    400: isWithSchema && '`INVALID_INPUT`: `details` says which fields are wrong, and why',
    401:
      (isStaff && '`UNAUTHORIZED`: log in first') ||
      (isWithKey && '`UNAUTHORIZED`: missing or wrong API key') ||
      (open === 'signed webhook' && '`UNAUTHORIZED`: missing or wrong signature'),
    403: refusals.length > 0 && refusals.join('. '),
    404: namesThing && 'There is no such thing',
  };
  return Object.fromEntries(
    Object.entries(texts)
      .filter((entry): entry is [string, string] => entry[1] !== false)
      .map(([status, description]) => [
        status,
        { description, content: { 'application/json': { schema: ERROR } } },
      ]),
  );
}

/** What is sent, not what comes out of it. A query sends text, whatever that is turned into. */
const toJsonSchema = (schema: z.ZodType) =>
  z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input', unrepresentable: 'any' });

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

export function apiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('eSIM orders')
    .setDescription(
      'Amounts are text, such as "17.28". Every error has the body `Error`. Besides those listed, a ' +
        'write can answer 409 if the state of things does not allow it, and anything can answer 503 ' +
        'with `BUSY` when too many ask at once: `code` says which it is.',
    )
    .addCookieAuth('session', { type: 'apiKey', in: 'cookie' }, SESSION)
    .addApiKey({ type: 'apiKey', in: 'header', name: 'x-api-key' }, WEBSITE_KEY)
    .build();
  const document = SwaggerModule.createDocument(app, config, {
    operationIdFactory: (controller, method) => `${controller}.${method}`,
    standardSchemaConverter: (schema) =>
      schema instanceof z.ZodType ? { schema: toJsonSchema(schema) } : undefined,
  });
  const routes = routesOf(app);
  for (const path of Object.values(document.paths)) {
    for (const method of METHODS) {
      const operation = path[method];
      if (!operation) continue;
      const id = operation.operationId!;
      const route = { method, ...routes.get(id)! };
      operation.description = accessText(id, route);
      if (route.access && route.access !== 'ANYONE') operation.security = [{ [SESSION]: [] }];
      else if (route.isWithKey) operation.security = [{ [WEBSITE_KEY]: [] }];
      // Of a fixed set of names, all are there, and any other is a 400.
      const namesThing = (operation.parameters ?? []).some(
        (each) => 'in' in each && each.in === 'path' && !(each.schema && 'enum' in each.schema),
      );
      operation.responses = { ...operation.responses, ...errorsOf(route, namesThing) };
    }
  }
  document.components!.schemas = {
    ...document.components!.schemas,
    Error: {
      type: 'object',
      required: ['code', 'message'],
      properties: {
        code: { type: 'string', description: 'For programs. It never changes.' },
        message: { type: 'string', description: 'For people.' },
        details: {},
      },
    },
  };
  return document;
}

/** At /docs, and as JSON at /docs-json. */
export const setUpDocs = (app: INestApplication): void =>
  SwaggerModule.setup('docs', app, apiDocument(app), { raw: ['json'] });
