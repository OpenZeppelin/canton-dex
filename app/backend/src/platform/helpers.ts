import type { FastifyReply } from 'fastify';

/** Formats PostgreSQL UTC `timestamptz` text, such as `2026-09-23 10:11:12.1234+00`, as an ISO instant. */
export function toIsoInstant(timestamptz: string): string {
  const [, date, time, fraction = ''] =
    /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?\+00$/.exec(timestamptz) ?? [];
  if (!date || !time) throw new Error(`Unexpected PostgreSQL timestamp ${timestamptz}`);
  const digits = fraction.replace(/0+$/, '');
  return `${date}T${time}${digits && `.${digits.padEnd(Math.ceil(digits.length / 3) * 3, '0')}`}Z`;
}

/** Sends the value as JSON, also `null`, for which Fastify would send an empty body. */
export const sendNullableJson = (reply: FastifyReply, value: unknown) =>
  reply.type('application/json').send(JSON.stringify(value));
