import { Injectable, type OnModuleInit, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { ACCESS, type Access } from './session.guard.js';

/** The only routes that need no permission. */
const WITHOUT_PERMISSION: Record<string, Access> = {
  'POST /admin/auth/login': 'ANYONE',
  'POST /admin/auth/logout': 'ANYONE',
  'GET /admin/auth/me': 'SIGNED_IN',
};

/** Keeps the app from starting while an `/admin` route is open to everyone by mistake. */
@Injectable()
export class AdminRouteCheck implements OnModuleInit {
  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
    private readonly reflector: Reflector,
  ) {}

  onModuleInit(): void {
    const open = this.discovery
      .getControllers()
      .flatMap(({ metatype }) => (metatype ? this.openRoutes(metatype as Controller) : []));
    if (open.length > 0) {
      throw new Error(`Admin routes without @RequirePermission: ${open.join(', ')}`);
    }
  }

  private openRoutes(controller: Controller): string[] {
    return this.scanner.getAllMethodNames(controller.prototype).flatMap((name) => {
      const handler = controller.prototype[name] as () => unknown;
      const path = this.reflector.get<Path>(PATH_METADATA, handler);
      if (path === undefined) return [];
      const method = RequestMethod[this.reflector.get<RequestMethod>(METHOD_METADATA, handler)];
      const access = this.reflector.getAllAndOverride<Access | undefined>(ACCESS, [
        handler,
        controller,
      ]);
      return pathsOf(this.reflector.get<Path>(PATH_METADATA, controller))
        .flatMap((prefix) => pathsOf(path).map((rest) => `/${prefix}/${rest}`))
        // As the router compares them: in any letter case, with or without a slash at the end.
        .map((full) => full.replace(/\/{2,}/g, '/').replace(/(?!^)\/$/, '').toLowerCase())
        .filter((full) => full === '/admin' || full.startsWith('/admin/'))
        .map((full) => `${method} ${full}`)
        .filter(
          (route) =>
            access === undefined ||
            ((access === 'ANYONE' || access === 'SIGNED_IN') && WITHOUT_PERMISSION[route] !== access),
        );
    });
  }
}

type Path = string | string[] | undefined;
interface Controller {
  new (...args: never[]): object;
  prototype: Record<string, unknown>;
}

const pathsOf = (path: Path): string[] => [path ?? ''].flat();
