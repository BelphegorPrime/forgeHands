import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SyntaxKind } from 'typescript/ast';
import {
  isBindingElement,
  isCallExpression,
  isElementAccessExpression,
  isExportDeclaration,
  isImportDeclaration,
  isInterfaceDeclaration,
  isPropertyAccessExpression,
  isStringLiteral,
} from 'typescript/ast/is';
import { API } from 'typescript/sync';

// TypeScript 7's installed checker resolves both interface calls and concrete implementations.
function report(cwd) {
  const names = (file) => relative(cwd, file).split(sep).join('/');
  const local = (file) => {
    const name = names(file);
    return name && !isAbsolute(name) && !name.startsWith('../') && !name.split('/').includes('node_modules');
  };
  const entry = resolve(cwd, 'src/index.ts');
  const config = resolve(cwd, 'tsconfig.json');
  const api = new API({ cwd });
  try {
    using snapshot = api.createSnapshot({ openProjects: [config] });
    const project = snapshot.getProject(config);
    if (!project) throw new Error('TypeScript could not open tsconfig.json');
    const { program, checker } = project;

    // Follow compiler-resolved runtime module edges, not every file the tsconfig includes.
    const reachable = new Set();
    const pending = [entry];
    while (pending.length) {
      const file = pending.pop();
      if (reachable.has(file)) continue;
      const source = program.getSourceFile(file);
      if (!source) throw new Error(`TypeScript could not open ${names(file)}`);
      reachable.add(file);
      const specifiers = [];
      function visit(node) {
        if (isImportDeclaration(node) && !node.importClause?.isTypeOnly) specifiers.push(node.moduleSpecifier);
        if (isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier)
          specifiers.push(node.moduleSpecifier);
        if (isCallExpression(node) && node.expression.kind === SyntaxKind.ImportKeyword) {
          if (node.arguments[0] && isStringLiteral(node.arguments[0])) specifiers.push(node.arguments[0]);
        }
        node.forEachChild(visit);
      }
      visit(source);
      if (!specifiers.length) continue;
      const resolved = checker.getSymbolAtLocation(specifiers);
      for (const [index, symbol] of resolved.entries()) {
        const destinations = symbol?.declarations.filter(
          ({ path, kind }) => kind === SyntaxKind.SourceFile && local(path),
        );
        if (!destinations?.length && isStringLiteral(specifiers[index]) && specifiers[index].text.startsWith('.')) {
          throw new Error(`Unresolved runtime import ${specifiers[index].text} in ${names(file)}`);
        }
        for (const destination of destinations ?? []) pending.push(destination.path);
      }
    }

    const declarations = program.getSourceFile(resolve(cwd, 'src/types/forge.ts'))?.statements;
    const forge = declarations?.find((node) => isInterfaceDeclaration(node) && node.name.text === 'Forge');
    const methods = forge?.members.filter((member) => member.kind === SyntaxKind.MethodSignature);
    if (!methods?.length) throw new Error('TypeScript could not find Forge method declarations');
    return {
      entry: names(entry),
      methods: methods
        .map((method) => {
          const tally = { production: 0, test: 0, outsideEntry: 0, directProductionCalls: 0 };
          const locations = [];
          const seen = new Set();
          for (const { name } of project.languageService.getSignatureUsage(method)) {
            if (!local(name.path)) continue;
            const node = name.resolve();
            const parent = node?.parent;
            if (
              !parent ||
              !(
                (isPropertyAccessExpression(parent) && parent.name === node) ||
                (isElementAccessExpression(parent) && parent.argumentExpression === node) ||
                (isBindingElement(parent) && (parent.propertyName ?? parent.name) === node)
              )
            ) {
              continue;
            }
            const identity = JSON.stringify([name.path, node.pos, node.end]);
            if (seen.has(identity)) continue;
            seen.add(identity);
            const file = names(name.path);
            const scope = reachable.has(name.path) ? 'production' : file.startsWith('test/') ? 'test' : 'outsideEntry';
            tally[scope]++;
            const directCall = parent.parent && isCallExpression(parent.parent) && parent.parent.expression === parent;
            if (scope === 'production' && directCall) tally.directProductionCalls++;
            const source = program.getSourceFile(name.path);
            if (source) {
              const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
              locations.push({ file, line: line + 1, scope, directCall: Boolean(directCall) });
            }
          }
          locations.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line);
          return { name: method.name.text, ...tally, locations };
        })
        .sort((left, right) => left.name.localeCompare(right.name)),
    };
  } finally {
    api.close();
  }
}

try {
  const repo = process.argv[2] ?? resolve(dirname(fileURLToPath(import.meta.url)), '..');
  console.log(JSON.stringify(report(resolve(repo)), null, 2));
} catch (error) {
  console.error(`Cannot audit Forge usage: ${error.message}`);
  process.exitCode = 2;
}
