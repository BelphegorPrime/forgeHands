// The ledger keys of tickets and pull requests, built and read in one place. The repository part is always lower case, so a lookup never
// misses on the spelling of an owner or repository name.

/** A ticket: "repo#n". */
export function ticketKey(repository: string, number: number | string): string {
  return repository.toLowerCase() + '#' + number;
}

/** A pull request's ledger record (hold, stuck, review round): "repo#pr<n>". */
export function prKey(repository: string, number: number | string): string {
  return repository.toLowerCase() + '#pr' + number;
}

/** A dependency bot's pull request as a ticket of its own: "repo!pr<n>". */
export function botKey(repository: string, number: number | string): string {
  return repository.toLowerCase() + '!pr' + number;
}

/** The repository of any of the three key forms. */
export function repositoryOfKey(key: string): string {
  return key.split(/[#!]/)[0] as string;
}

/** The number after the "#" of a ticket key, or 0 when the key has none (a bot pull request or a bare repository). */
export function issueOfKey(key: string): number {
  return key.includes('#') ? Number(key.slice(key.lastIndexOf('#') + 1)) : 0;
}
