import { Global, Injectable, Module } from '@nestjs/common';

/** Where services take the time from, so that tests can move it instead of waiting. */
@Injectable()
export class Clock {
  now(): Date {
    return new Date();
  }
}

/** Global, so that a process has one clock. */
@Global()
@Module({ providers: [Clock], exports: [Clock] })
export class ClockModule {}
