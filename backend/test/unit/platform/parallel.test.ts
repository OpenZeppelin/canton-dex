import { describe, expect, expectTypeOf, it } from 'vitest';
import { completeTogether } from '../../../src/platform/parallel.js';

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('parallel task completion', () => {
  it('returns a typed tuple in input order when tasks finish in a different order', async () => {
    const first = Promise.withResolvers<string>();
    const second = Promise.withResolvers<number>();
    const third = Promise.withResolvers<boolean>();
    const result = completeTogether([first.promise, second.promise, third.promise]);
    expectTypeOf(result).toEqualTypeOf<Promise<[string, number, boolean]>>();
    third.resolve(true);
    second.resolve(2);
    first.resolve('first');
    expect(await result).toEqual(['first', 2, true]);
  });

  it('accepts ordinary values and an empty task list', async () => {
    expect(await completeTogether(['ready', Promise.resolve(2)])).toEqual(['ready', 2]);
    expect(await completeTogether([])).toEqual([]);
  });

  it('preserves the first rejection in input order regardless of failure completion order', async () => {
    const first = Promise.withResolvers<string>();
    const second = Promise.withResolvers<string>();
    const firstFailure = new Error('first task failed later');
    const secondFailure = new Error('second task failed earlier');
    const result = completeTogether([first.promise, second.promise]);
    const assertion = expect(result).rejects.toBe(firstFailure);
    second.reject(secondFailure);
    await nextTurn();
    first.reject(firstFailure);
    await assertion;
  });

  it('drains a slower sibling before a rejection reaches the caller and its cleanup', async () => {
    const first = Promise.withResolvers<undefined>();
    const sibling = Promise.withResolvers<undefined>();
    const failure = new Error('fixture failed');
    const completed: string[] = [];
    const slower = sibling.promise.then(() => {
      completed.push('sibling completed');
    });
    const result = completeTogether([first.promise, slower]).finally(() => {
      completed.push('lock released');
    });
    const assertion = expect(result).rejects.toBe(failure);
    try {
      first.reject(failure);
      await nextTurn();
      expect(completed).toEqual([]);
    } finally {
      sibling.resolve(undefined);
    }
    await assertion;
    expect(completed).toEqual(['sibling completed', 'lock released']);
  });

  it('waits for a chained actor after an independent actor fails', async () => {
    const dvv = Promise.withResolvers<string>();
    const issuer = Promise.withResolvers<string>();
    const operatorReady = Promise.withResolvers<string>();
    const failure = new Error('issuer failed');
    const completed: string[] = [];
    const operator = dvv.promise.then(async (party) => {
      completed.push(`operator started with ${party}`);
      const actor = await operatorReady.promise;
      completed.push('operator completed');
      return actor;
    });
    const result = completeTogether([dvv.promise, issuer.promise, operator]).finally(() => {
      completed.push('bootstrap finished');
    });
    const assertion = expect(result).rejects.toBe(failure);
    try {
      issuer.reject(failure);
      await nextTurn();
      expect(completed).toEqual([]);
      dvv.resolve('dvv-party');
      await nextTurn();
      expect(completed).toEqual(['operator started with dvv-party']);
    } finally {
      dvv.resolve('dvv-party');
      operatorReady.resolve('operator');
    }
    await assertion;
    expect(completed).toEqual(['operator started with dvv-party', 'operator completed', 'bootstrap finished']);
  });
});
