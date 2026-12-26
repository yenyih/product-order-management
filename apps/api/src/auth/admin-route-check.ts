import { Injectable, type OnModuleInit, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { isOpenAdminPath, normalPath } from './admin-paths.js';
import { ACCESS, type Access } from './session.guard.js';

/**
 * Keeps the app from starting while an `/admin` route is open to everyone by mistake. SessionGuard
 * checks each request too, for routes whose path doesn't say `/admin`, such as `/:area/users`.
 */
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
      const method = RequestMethod[this.reflector.get<RequestMethod>(METHOD_METADATA, handler)]!;
      const access = this.reflector.getAllAndOverride<Access | undefined>(ACCESS, [
        handler,
        controller,
      ]);
      return pathsOf(this.reflector.get<Path>(PATH_METADATA, controller))
        .flatMap((prefix) => pathsOf(path).map((rest) => normalPath(`${prefix}/${rest}`)))
        .filter((full) => isOpenAdminPath(method, full, access))
        .map((full) => `${method} ${full}`);
    });
  }
}

type Path = string | string[] | undefined;
interface Controller {
  new (...args: never[]): object;
  prototype: Record<string, unknown>;
}

const pathsOf = (path: Path): string[] => [path ?? ''].flat();
