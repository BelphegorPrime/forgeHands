import type { InitRequirement } from './requirements.ts';

export interface InitFile {
  path: string;
  content: string;
}

// The init pull request carries exactly the files that are missing, each with ForgeHands' own template text. Nothing else is
// added, and a missing template is an error rather than an empty file.
export function initPullRequestFiles(
  missing: readonly InitRequirement[],
  templates: ReadonlyMap<string, string>,
): InitFile[] {
  return missing.map((requirement) => {
    const content = templates.get(requirement.template);
    if (content === undefined) throw new Error('no init template for ' + requirement.path);
    return { path: requirement.path, content };
  });
}
