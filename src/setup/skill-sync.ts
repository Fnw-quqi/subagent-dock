import { lstat, readFile } from 'node:fs/promises';
import { SadockError } from '../shared/errors.js';
import type { FilePlanAction, SetupTargetHost } from './contracts.js';

const VERSION_LINE = /^[ \t]*<!--[ \t]*sadock-skill-version:[^\r\n]*-->[ \t]*$/;

export function stampSkillMarkdown(rawSkill: string, version: string): string {
  if (/[\r\n]|-->/.test(version)) {
    throw new SadockError('INVALID_REQUEST', 'Invalid single-line skill version.');
  }

  const eol = rawSkill.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawSkill.split(/\r?\n/).filter((line) => !VERSION_LINE.test(line));
  if (lines.at(-1) === '') lines.pop(); // The final newline is not another line.

  // Reserve one of the 25–45 lines for the stamp, never truncate skill text.
  while (lines.length > 44 && !lines.at(-1)?.trim()) lines.pop();
  if (lines.length > 44) {
    throw new SadockError('INVALID_REQUEST', 'SKILL.md has no room for a version stamp within 45 lines.');
  }
  while (lines.length < 24) lines.push('');
  lines.push(`<!-- sadock-skill-version: ${version} -->`);
  return lines.join(eol) + eol;
}

/** Plan a wholly managed file (skill or plugin asset). Only null requests removal. */
export async function planManagedFile(
  host: SetupTargetHost,
  path: string,
  nextContent: string | null,
  removeDirIfEmpty?: string,
): Promise<FilePlanAction> {
  const current = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (current && !current.isFile() && !current.isSymbolicLink()) {
    throw new SadockError('INVALID_REQUEST', `Expected a file or symlink at ${path}.`);
  }

  if (nextContent === null) {
    const kind = current ? 'remove' : 'noop';
    return { host, path, kind, removeDirIfEmpty, previewDiff: `${kind} ${path}` };
  }

  // Do not follow a symlink, even when it points at an identical file.
  if (current?.isFile() && (await readFile(path, 'utf8')) === nextContent) {
    return { host, path, kind: 'noop', previewDiff: `unchanged ${path}` };
  }
  const kind = current ? 'update' : 'create';
  return {
    host,
    path,
    kind,
    nextContent,
    preserveMode: current?.isFile() ? current.mode & 0o777 : undefined,
    previewDiff: `${kind} ${path}${current?.isSymbolicLink() ? ' (replace symlink)' : ''}`,
  };
}

export async function planSkillCopy(
  host: SetupTargetHost,
  skillSourcePath: string,
  targetSkillPath: string,
  version: string,
): Promise<FilePlanAction> {
  const content = stampSkillMarkdown(await readFile(skillSourcePath, 'utf8'), version);
  return planManagedFile(host, targetSkillPath, content);
}

export function planSkillRemoval(
  host: SetupTargetHost,
  targetSkillPath: string,
  removeDirIfEmpty?: string,
): Promise<FilePlanAction> {
  return planManagedFile(host, targetSkillPath, null, removeDirIfEmpty);
}
