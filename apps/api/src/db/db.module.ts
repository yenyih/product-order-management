import { type DynamicModule, Module } from '@nestjs/common';
import { type DbOptions, PrismaService } from './prisma.service.js';

/** Set up once by each process's root module. Every other module can then inject PrismaService. */
@Module({})
export class DbModule {
  static forRoot(options: DbOptions): DynamicModule {
    return {
      module: DbModule,
      global: true,
      providers: [{ provide: PrismaService, useFactory: () => new PrismaService(options) }],
      exports: [PrismaService],
    };
  }
}
