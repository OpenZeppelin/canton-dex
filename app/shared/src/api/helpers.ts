import { Type } from '@sinclair/typebox';

export const createNonBlank = (maxLength: number) => Type.String({ maxLength, pattern: '\\S' });
