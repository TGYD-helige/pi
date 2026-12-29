/**
 * Fetches the latest dws skills from GitHub and writes them to the skills/ directory.
 */
import { execSync } from 'node:child_process';
import { existsSync, globSync, mkdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = join(__dirname, '..', 'skills');
const REPO = 'DingTalk-Real-AI/dingtalk-workspace-cli';
const REMOTE_PATH = 'skills/multi';

export function replaceSkills(source, destination) {
  const backup = destination + '.previous';
  if (existsSync(destination)) renameSync(destination, backup);
  try {
    renameSync(source, destination);
  } catch (error) {
    if (existsSync(backup)) renameSync(backup, destination);
    throw error;
  }
  rmSync(backup, { recursive: true, force: true });
}

async function fetchSkills() {
  console.log('[pi-dingtalk] Fetching skills from github.com/%s ...', REPO);

  const tmpDir = join(__dirname, '..', '.tmp-skills-fetch');
  if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
  mkdirSync(tmpDir, { recursive: true });

  try {
    execSync(
      `git clone --depth 1 --filter=blob:none --sparse https://github.com/${REPO}.git .`,
      { cwd: tmpDir, stdio: 'pipe' },
    );
    execSync(`git sparse-checkout set ${REMOTE_PATH}`, { cwd: tmpDir, stdio: 'pipe' });

    const srcSkills = join(tmpDir, REMOTE_PATH);
    if (!globSync('dingtalk-*/SKILL.md', { cwd: srcSkills }).length) {
      throw new Error(`Skills directory not found at ${srcSkills}`);
    }

    replaceSkills(srcSkills, SKILLS_DIR);
    console.log('[pi-dingtalk] Skills fetched successfully.');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  fetchSkills().catch(() => {
    const cached = globSync('dingtalk-*/SKILL.md', { cwd: SKILLS_DIR }).length > 0;
    console.warn('[pi-dingtalk] Skill refresh failed.', cached ? 'Using cached skills.' : 'No cached skills.');
    if (!cached) process.exitCode = 1;
  });
}
