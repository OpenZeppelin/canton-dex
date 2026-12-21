import { useState } from 'react';
import type { AsyncRead } from '../../app/async';
import { isAccessRefused } from './helpers';

/**
 * The read without the data that the venue refused: once a read fails because the venue refused the session or access,
 * the data read before stays hidden, also after a later failure of another kind, until a later read succeeds.
 */
export function usePermittedRead<T>(read: AsyncRead<T>): AsyncRead<T> {
  const [refusedData, setRefusedData] = useState<T>();
  const refused = read.error !== undefined && isAccessRefused(read.error);
  if (refused && read.data !== undefined && read.data !== refusedData) setRefusedData(read.data);
  return refused || read.data === refusedData ? { ...read, data: undefined } : read;
}
