// The one place that maps FORGE to what the core may ask of it. A leaf module (no connection, no forge code), so any layer may import it.

import type { ForgeTraits } from '../types/forge.ts';
import type { Config } from '../types.ts';
import { forgejoTraits } from './forgejo/traits.ts';
import { giteaTraits } from './gitea/traits.ts';
import { githubTraits } from './github/traits.ts';
import { gitlabTraits } from './gitlab/traits.ts';

export function forgeTraits(config: Pick<Config, 'forge'>): ForgeTraits {
  return config.forge === 'gitlab'
    ? gitlabTraits
    : config.forge === 'gitea'
      ? giteaTraits
      : config.forge === 'github'
        ? githubTraits
        : forgejoTraits;
}
