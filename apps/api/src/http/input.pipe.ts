import { type ArgumentMetadata, Injectable, type PipeTransform } from '@nestjs/common';
import type { ZodType } from 'zod';
import { parseInput } from './api-error.js';

/**
 * Checks what a route names a schema for, as in `@Body({ schema })`, and gives it the result. The API
 * docs show the same schema.
 */
@Injectable()
export class InputPipe implements PipeTransform {
  transform(value: unknown, { schema }: ArgumentMetadata): unknown {
    return schema ? parseInput(schema as ZodType, value) : value;
  }
}
