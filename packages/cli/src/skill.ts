import { constants } from 'node:fs';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { UsageError } from './args.js';
import { skillManifest } from './skill-manifest.js';

// Replace an older manifest, but never follow a symlink at SKILL.md: that would overwrite whatever
// file it points to. Windows has no O_NOFOLLOW, where the missing constant counts as 0.
const REPLACE_FILE =
  constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;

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
  // A blank or relative home would write the skill into the current directory. UsageError
  // exits 2, matching configPath.
  if (!isAbsolute(home)) throw new UsageError('the home directory must be absolute');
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
      try {
        await writeFile(target, manifest, { encoding: 'utf8', flag: REPLACE_FILE, mode: 0o644 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ELOOP') throw error;
        throw new Error(`${target} is a symbolic link; it was not changed`);
      }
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
