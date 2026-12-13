import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Files the service reads at run time: migrations, the policy pack, the context configuration and ontologies,
 * and the Agent SOPs. They sit in the repository's layout, which the image copies unchanged. Both the source
 * file and the bundle are three folders below the root (`services/control-plane/src|dist`), so the default
 * root is found from the module's own location; `BOSUN_ASSETS_DIR` overrides it.
 */
export interface AssetPaths {
  readonly root: string;
  readonly migrations: string;
  readonly pack: string;
  readonly customExamples: string;
  readonly context: string;
  readonly sops: string;
  readonly caBundle: string;
}

export function assetPaths(root: string = defaultRoot()): AssetPaths {
  return {
    root,
    migrations: join(root, 'services', 'control-plane', 'migrations'),
    pack: join(root, 'policies', 'freight'),
    customExamples: join(root, 'policies', 'custom-examples'),
    context: join(root, 'context'),
    sops: join(root, 'agents', 'sops'),
    caBundle: join(root, 'services', 'control-plane', 'certs', 'rds-global-bundle.pem'),
  };
}

function defaultRoot(): string {
  return fileURLToPath(new URL('../../../', import.meta.url));
}
