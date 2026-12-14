// The release process sets this to the commit of the public ForgeHands mirror that carries the generic hotfix verifier. Until then
// it stays PENDING, and the init change refuses to render the stage workflow, so no pull request can open a workflow that cannot run.
export const verifierPin = 'PENDING';
