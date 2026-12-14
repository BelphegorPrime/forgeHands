import '../ai/reflect.ts';
import { container, instanceCachingFactory, type DependencyContainer } from 'tsyringe';
import { createFileService, type FileService } from './files.ts';

const fileService = Symbol('forgehands.files');

export function registerFileService(scope: DependencyContainer): void {
  scope.register<FileService>(fileService, { useFactory: instanceCachingFactory(createFileService) });
}

let standaloneScope: DependencyContainer | undefined;

/** Production passes its scope; standalone store callers use an isolated default scope. */
export function resolveFileService(scope?: DependencyContainer): FileService {
  if (!scope) {
    if (!standaloneScope) {
      standaloneScope = container.createChildContainer();
      registerFileService(standaloneScope);
    }
    scope = standaloneScope;
  }
  return scope.resolve<FileService>(fileService);
}
