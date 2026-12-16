// Tests run from type-stripped sources, so decorators are applied as calls here, the way the compiler applies them to src/.
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inject, injectable } from 'tsyringe';
import { Scope, token } from '#src/runtime/container.js';

const nameToken = token<string>('test.name');
const numberToken = token<number>('test.number');
const externalToken = token<{ dispose(): void }>('test.external');
const logToken = token<object>('test.log');
const storeToken = token<object>('test.store');
const apiToken = token<object>('test.api');

test('a scope builds a class with the values injected into its constructor', () => {
  const scope = new Scope();
  scope.value(nameToken, 'orders');
  class Repository {
    readonly name: string;
    constructor(name: string) {
      this.name = name;
    }
  }
  inject(nameToken)(Repository, undefined, 0);
  injectable()(Repository);
  scope.singleton(Repository);
  assert.equal(scope.resolve(Repository).name, 'orders');
  assert.equal(scope.resolve(Repository), scope.resolve(Repository));
});

test('a scope disposes its services newest first, so a dependent goes down before its dependency', async () => {
  const events: string[] = [];
  const scope = new Scope();
  class Log {
    dispose() {
      events.push('dispose log');
    }
  }
  class Store {
    constructor(_log: object) {
      events.push('build store');
    }
    dispose() {
      events.push('dispose store');
    }
  }
  class Api {
    constructor(_store: object) {
      events.push('build api');
    }
    dispose() {
      events.push('dispose api');
    }
  }
  // The provided services are chained by hand; the decorators are only needed for the class built by the container.
  scope.provide(logToken, () => new Log());
  scope.provide(storeToken, (s) => new Store(s.resolve(logToken)));
  scope.provide(apiToken, (s) => new Api(s.resolve(storeToken)));
  scope.resolve(apiToken);
  await scope.dispose();
  assert.deepEqual(events, ['build store', 'build api', 'dispose api', 'dispose store', 'dispose log']);
});

test('a value the scope was given is never disposed by the scope', async () => {
  const scope = new Scope();
  let disposed = false;
  scope.value(externalToken, {
    dispose() {
      disposed = true;
    },
  });
  scope.resolve(externalToken);
  await scope.dispose();
  assert.equal(disposed, false);
});

test('a failing dispose is logged and the other services still go down', async () => {
  const logged: unknown[][] = [];
  const scope = new Scope();
  const disposed: string[] = [];
  const first = token<{ dispose(): void }>('test.first');
  const broken = token<{ dispose(): void }>('test.broken');
  const last = token<{ dispose(): void }>('test.last');
  scope.provide(first, () => ({
    dispose() {
      disposed.push('first');
    },
  }));
  scope.provide(broken, () => ({
    dispose() {
      throw new Error('socket already closed');
    },
  }));
  scope.provide(last, () => ({
    dispose() {
      disposed.push('last');
    },
  }));
  scope.resolve(first);
  scope.resolve(broken);
  scope.resolve(last);
  await scope.dispose({ error: (...args: unknown[]) => logged.push(args) });
  assert.deepEqual(disposed, ['last', 'first']);
  assert.equal(logged.length, 1);
});

test('a provided service is built once and disposed once', async () => {
  const scope = new Scope();
  const key = token<{ dispose(): void }>('test.provided');
  let built = 0;
  let disposed = 0;
  scope.provide(key, () => {
    built += 1;
    return {
      dispose() {
        disposed += 1;
      },
    };
  });
  const first = scope.resolve(key);
  assert.equal(scope.resolve(key), first);
  assert.equal(built, 1);
  await scope.dispose();
  await scope.dispose();
  assert.equal(disposed, 1);
});

test('a token resolves to the type it was declared with, and a wrong use does not compile', () => {
  const scope = new Scope();
  scope.value(numberToken, 3);
  const count: number = scope.resolve(numberToken);
  assert.equal(count, 3);
  // @ts-expect-error a number token is not a string
  const wrong: string = scope.resolve(numberToken);
  assert.equal(typeof wrong, 'number');
});

test('a class the container builds for another class is disposed in the same order as its dependents', async () => {
  const events: string[] = [];
  const scope = new Scope();
  class Log {
    dispose() {
      events.push('dispose log');
    }
  }
  class Store {
    constructor(_log: Log) {
      events.push('build store');
    }
    dispose() {
      events.push('dispose store');
    }
  }
  class Api {
    constructor(_store: Store) {
      events.push('build api');
    }
    dispose() {
      events.push('dispose api');
    }
  }
  inject(Log)(Store, undefined, 0);
  injectable()(Store);
  inject(Store)(Api, undefined, 0);
  injectable()(Api);
  scope.singleton(Log);
  scope.singleton(Store);
  scope.singleton(Api);
  scope.resolve(Api);
  scope.resolve(Api);
  await scope.dispose();
  assert.deepEqual(events, ['build store', 'build api', 'dispose api', 'dispose store', 'dispose log']);
});

test('a value registered again replaces the earlier one, as the entry point does for tracing', () => {
  const scope = new Scope();
  scope.value(numberToken, 1);
  scope.value(numberToken, 2);
  assert.equal(scope.resolve(numberToken), 2);
});
