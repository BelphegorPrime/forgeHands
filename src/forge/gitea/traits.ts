import type { ForgeTraits } from '../../types/forge.ts';
import { forgejoTraits } from '../forgejo/traits.ts';

// Gitea answers like Forgejo, except that the completeness of a hand-back read is not established for it yet.
export const giteaTraits: ForgeTraits = { ...forgejoTraits, kind: 'gitea', scopeHandback: false };
