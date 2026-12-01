import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** `env` is the one Claude runs with: `--claude-env` can point CLAUDE_CONFIG_DIR elsewhere. */
function getProjectsRoot(env: NodeJS.ProcessEnv = process.env) {
    const claudeConfigDir = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    return join(claudeConfigDir, 'projects');
}

/** `env` is the one Claude runs with: `--claude-env` can point CLAUDE_CONFIG_DIR elsewhere. */
export function getProjectPath(workingDirectory: string, env: NodeJS.ProcessEnv = process.env) {
    const projectId = resolve(workingDirectory).replace(/[^a-zA-Z0-9-]/g, '-');
    return join(getProjectsRoot(env), projectId);
}

/**
 * Locate a session's transcript file.
 *
 * Claude Code keys transcripts by the session's cwd, but the cwd can change
 * mid-session: EnterWorktree moves the transcript into the worktree's project
 * directory and appends a `relocated` record. Session ids are UUIDs, so when
 * the file is not under the starting directory we look for it under every
 * project directory. Falls back to the starting directory's path, which is
 * where a transcript that does not exist yet will be created.
 */
export function resolveSessionFile(workingDirectory: string, sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
    const expected = join(getProjectPath(workingDirectory, env), `${sessionId}.jsonl`);
    if (existsSync(expected)) {
        return expected;
    }
    const projectsRoot = getProjectsRoot(env);
    let entries: string[];
    try {
        entries = readdirSync(projectsRoot);
    } catch {
        return expected;
    }
    for (const entry of entries) {
        const candidate = join(projectsRoot, entry, `${sessionId}.jsonl`);
        if (existsSync(candidate)) {
            return candidate;
        }
    }
    return expected;
}

/**
 * The project directory that holds a session's transcript. A fork written
 * here sits next to its source, wherever EnterWorktree moved that.
 */
export function getSessionProjectPath(workingDirectory: string, sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
    return dirname(resolveSessionFile(workingDirectory, sessionId, env));
}
