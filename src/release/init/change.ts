import type { InitRequirement } from './requirements.ts';
import { renderInitTemplate } from './template.ts';
import { verifierPin } from './verifier-pin.ts';

export interface InitFile {
  path: string;
  content: string;
}

// The init pull request carries exactly the files that are missing, each with ForgeHands' template text and the pinned verifier
// commit filled in. Nothing else is added, and a missing template is an error rather than an empty file. The pin is refused while
// it is still PENDING.
export function initPullRequestFiles(
  missing: readonly InitRequirement[],
  templates: ReadonlyMap<string, string>,
  pin: string = verifierPin,
): InitFile[] {
  return missing.map((requirement) => {
    const template = templates.get(requirement.template);
    if (template === undefined) throw new Error('no init template for ' + requirement.path);
    return { path: requirement.path, content: renderInitTemplate(template, pin) };
  });
}
