import { createHash } from 'node:crypto';
import { documentationCheck } from '../agent/documentation-check.ts';
import type { CheckSelection, PinnedCheck } from '../types/factory.ts';
import type { Forge } from '../types/forge.ts';

// The capabilities a trusted check may declare. The closed list is the contract: a check cannot ask for anything the list does not name.
export const CHECK_CAPABILITIES = ['forge-read'] as const;
export type CheckCapability = (typeof CHECK_CAPABILITIES)[number];

/** What `forge-read` gives a check: reads only, never the whole forge client. */
export type ForgeReads = Pick<Forge, 'getPull' | 'readFile'> & {
  /** The files a pull request changes, both names of a rename; it fails when the list is cut off. */
  changedFiles(repository: string, number: number): Promise<string[]>;
};
/** The access behind each capability. A check gets only the ones it declares. */
export type CheckPorts = { 'forge-read'?: ForgeReads };

/**
 * A deterministic check built into the application. A check names its inputs and outputs and validates its own input; the registry
 * bounds the time it may take and passes it an abort signal that fires at the bound, and the ports of the capabilities it declares.
 */
export type WorkflowCheck = {
  readonly id: string;
  readonly version: number;
  readonly inputs: readonly string[];
  readonly outputs: readonly string[];
  readonly capabilities: readonly CheckCapability[];
  readonly timeoutMs: number;
  run(input: unknown, signal: AbortSignal, ports: CheckPorts): Promise<unknown>;
};

/** Only operator configuration (the trusted file and env) is an operator source; a repository's own files never are. */
export type SelectionSource = 'operator' | 'repository';

const ID = /^[a-z][a-z0-9-]{0,62}$/;

function revisionOf(check: WorkflowCheck): string {
  const canonical = JSON.stringify([
    check.id,
    check.version,
    [...check.inputs],
    [...check.outputs],
    [...check.capabilities].sort(),
    check.timeoutMs,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * The registry of built-in workflow checks, created by the composition root. A check is registered once by its id; operator
 * configuration selects it by id and version; a selection that names an unknown id or version, asks for a capability the operator
 * did not grant, or comes from a repository is refused. Nothing is imported or loaded dynamically.
 */
export class CheckRegistry {
  readonly #checks = new Map<string, WorkflowCheck>();
  readonly #granted: ReadonlySet<CheckCapability>;

  constructor(options: { checks?: readonly WorkflowCheck[]; grantedCapabilities?: readonly CheckCapability[] } = {}) {
    this.#granted = new Set(options.grantedCapabilities ?? []);
    for (const check of options.checks ?? []) this.register(check);
  }

  /** Adds a built-in check. An id can be registered once, so two checks cannot share a name. */
  register(check: WorkflowCheck): void {
    if (!ID.test(check.id))
      throw new Error('workflow check id must be lowercase letters, digits and dashes: ' + check.id);
    if (!Number.isSafeInteger(check.version) || check.version < 1)
      throw new Error('workflow check ' + check.id + ' needs a version that is a whole number of at least 1');
    if (!Number.isSafeInteger(check.timeoutMs) || check.timeoutMs < 1 || check.timeoutMs > 600000)
      throw new Error('workflow check ' + check.id + ' needs a timeoutMs between 1 and 600000');
    for (const capability of check.capabilities) {
      if (!(CHECK_CAPABILITIES as readonly string[]).includes(capability))
        throw new Error('workflow check ' + check.id + ' declares an unknown capability: ' + String(capability));
    }
    if (this.#checks.has(check.id)) throw new Error('workflow check ' + check.id + ' is already registered');
    this.#checks.set(check.id, check);
  }

  /** The ids of the registered checks, in registration order. */
  ids(): string[] {
    return [...this.#checks.keys()];
  }

  /** Resolves an operator selection to a pinned check. Refuses any other source, an unknown id or version, and an ungranted capability. */
  select(selection: CheckSelection, source: SelectionSource): PinnedCheck {
    if (source !== 'operator') throw new Error('only operator configuration can select a workflow check');
    const check = this.#checks.get(selection.id);
    if (!check) throw new Error('workflow check ' + selection.id + ' is not registered');
    if (selection.version !== check.version)
      throw new Error(
        'workflow check ' +
          selection.id +
          ' version ' +
          selection.version +
          ' is not registered (registered: ' +
          check.version +
          ')',
      );
    for (const capability of check.capabilities) {
      if (!this.#granted.has(capability))
        throw new Error(
          'workflow check ' + selection.id + ' needs capability ' + capability + ', which the operator did not grant',
        );
    }
    return { id: check.id, version: check.version, revision: revisionOf(check) };
  }

  /**
   * Runs a pinned check. The check must still be registered at the revision it was pinned to; otherwise the caller selects again.
   * The run is bounded by the check's timeoutMs: at the bound the signal aborts and the run rejects.
   */
  async run(pinned: PinnedCheck, input: unknown, ports: CheckPorts = {}): Promise<unknown> {
    const check = this.#checks.get(pinned.id);
    if (!check || revisionOf(check) !== pinned.revision)
      throw new Error('workflow check ' + pinned.id + ' changed since it was pinned; select it again');
    const declared: CheckPorts = Object.fromEntries(
      check.capabilities.filter((name) => this.#granted.has(name) && ports[name]).map((name) => [name, ports[name]]),
    );
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('workflow check ' + pinned.id + ' timed out after ' + check.timeoutMs + ' ms'));
      }, check.timeoutMs);
    });
    try {
      return await Promise.race([check.run(input, controller.signal, declared), bound]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** The built-in checks the composition root registers. An operator selects from them and cannot add one. */
export const builtinWorkflowChecks: readonly WorkflowCheck[] = [documentationCheck];

/** The registry the application uses: the built-in checks, which may read the forge. No other capability exists, so none of them can write. */
export function createCheckRegistry(): CheckRegistry {
  return new CheckRegistry({ checks: builtinWorkflowChecks, grantedCapabilities: ['forge-read'] });
}
