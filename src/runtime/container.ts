import 'reflect-metadata';
import { type DependencyContainer, container as root } from 'tsyringe';
import type { Logger } from '../types.ts';

// A class the container builds. Parameters are typed by the constructor; the container injects them (see the @inject decorators).
// Same shape as tsyringe's own constructor type; a narrower argument list does not match it.
type Constructor<T> = new (...args: any[]) => T;

// A token names one value and carries its type, so resolving it needs no cast at the call site.
declare const tokenType: unique symbol;
export type Token<T> = symbol & { readonly [tokenType]?: T };

// The one place a token is made. Its type comes from the declaration, which is checked where the token is registered and resolved.
export function token<T>(name: string): Token<T> {
  return Symbol(name) as Token<T>;
}

export interface Disposable {
  dispose(): void | Promise<void>;
}

function isDisposable(value: unknown): value is Disposable {
  return typeof (value as Partial<Disposable> | null)?.dispose === 'function';
}

// A scope builds the services it is given and disposes the ones it built. A value registered from outside (a config, a logger) is
// not owned by the scope and is never disposed by it. Services are disposed in the reverse order of their construction, so a
// service goes down before the services it was built from.
export class Scope {
  readonly #container: DependencyContainer;
  readonly #owned: Disposable[] = [];

  constructor(parent: DependencyContainer = root) {
    this.#container = parent.createChildContainer();
  }

  /** Registers a value that the scope does not own. */
  value<T>(key: Token<T>, value: T): void {
    this.#container.register<T>(key, { useValue: value });
  }

  /** Registers a lazily built, cached value. The scope owns it when it is disposable. */
  provide<T>(key: Token<T>, make: (scope: Scope) => T): void {
    let built = false;
    let instance: T | undefined;
    this.#container.register<T>(key, {
      useFactory: () => {
        if (!built) {
          instance = make(this);
          built = true;
        }
        return instance as T;
      },
    });
    this.#own(key);
  }

  /** Registers a class as a singleton. The container builds it with its constructor parameters injected. */
  singleton<T>(ctor: Constructor<T>): void {
    this.#container.registerSingleton(ctor);
    this.#own(ctor);
  }

  resolve<T>(key: Token<T> | Constructor<T>): T {
    return this.#container.resolve<T>(key);
  }

  /** Disposes the owned services, newest first. A failure is logged and the rest still go down. */
  async dispose(logger: Logger = console): Promise<void> {
    for (const service of this.#owned.splice(0).reverse()) {
      try {
        await service.dispose();
      } catch (error) {
        logger.error('dispose failed:', (error as Error).message);
      }
    }
  }

  // Every resolution of the token passes this hook, including the ones the container makes for a parameter of another class. The
  // first resolution comes after the service's own dependencies, so the order of the list is the order of construction.
  #own(key: Token<unknown> | Constructor<unknown>): void {
    this.#container.afterResolution(
      key,
      (_token, instance) => {
        if (isDisposable(instance)) this.#owned.push(instance);
      },
      { frequency: 'Once' },
    );
  }
}
