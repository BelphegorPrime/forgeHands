// Declares the tool's exported loader for the TypeScript test; the script itself stays plain JavaScript.
export function loadTypeScriptAst(load?: () => Promise<[object, object]>): Promise<Record<string, unknown>>;
