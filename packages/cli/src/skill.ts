import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { skillManifest } from './skill-manifest.js';

export interface SkillInstallOptions {
  claude?: boolean;
  agents?: boolean;
  readOnly?: boolean;
  dryRun?: boolean;
}

export async function installSkill(
  home: string,
  options: SkillInstallOptions,
): Promise<{ targets: string[]; manifest: string; dryRun: boolean }> {
  let claude = options.claude ?? false;
  let agents = options.agents ?? false;
  if (!claude && !agents) {
    claude = await exists(join(home, '.claude'));
    agents = !claude;
  }

  const targets = [
    ...(claude ? [join(home, '.claude', 'skills', 'predictefy-cli', 'SKILL.md')] : []),
    ...(agents ? [join(home, '.agents', 'skills', 'predictefy-cli', 'SKILL.md')] : []),
  ];
  const manifest = skillManifest(options.readOnly ?? false);

  if (!options.dryRun) {
    for (const target of targets) {
      await mkdir(join(target, '..'), { recursive: true });
      await writeFile(target, manifest, { encoding: 'utf8', mode: 0o644 });
    }
  }
  return { targets, manifest, dryRun: options.dryRun ?? false };
}

function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}
