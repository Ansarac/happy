package com.slopus.happy.ui.home

import com.slopus.happy.R
import com.slopus.happy.text.Words
import com.slopus.happy.model.GitRepo
import com.slopus.happy.model.GitWorktree
import com.slopus.happy.model.WorktreeReading
import com.slopus.happy.model.Session
import com.slopus.happy.model.WorktreePaths
import com.slopus.happy.sync.BashResult
import kotlin.random.Random

sealed interface WorktreeOutcome {
    data class Created(val path: String, val branch: String) : WorktreeOutcome
    /** git's words, or ours where it gave none. */
    data class Failed(val message: Words) : WorktreeOutcome
}

private val adjectives = listOf(
    "clever", "happy", "swift", "bright", "calm", "bold", "quiet", "brave", "wise", "eager",
    "gentle", "quick", "sharp", "smooth", "fresh",
)
private val nouns = listOf(
    "ocean", "forest", "cloud", "star", "river", "mountain", "valley", "bridge", "beacon", "harbor",
    "garden", "meadow", "canyon", "island", "desert",
)

/**
 * utils/worktree.ts createWorktree: a new `adjective-noun` branch checked
 * out under `.dev/worktree/` of [basePath], through the daemon's shell
 * ([bash] runs a command in [basePath]). A taken name is retried as
 * `-2` to `-4`. A failed shell call (exit -1) is reported as itself, not
 * as "Not a Git repository".
 */
suspend fun createWorktree(basePath: String, random: Random = Random, bash: suspend (command: String) -> BashResult): WorktreeOutcome {
    val name = "${adjectives.random(random)}-${nouns.random(random)}"
    val check = bash("git rev-parse --git-dir")
    if (!check.success) {
        return WorktreeOutcome.Failed(
            if (check.exitCode == -1) Words.said(check.stderr, R.string.home_worktree_unreachable) else Words.ours(R.string.home_worktree_not_git),
        )
    }
    suspend fun add(branch: String): BashResult = bash("git worktree add -b $branch ${WorktreePaths.DIR}/$branch")
    var result = add(name)
    if (result.success) return WorktreeOutcome.Created("$basePath/${WorktreePaths.DIR}/$name", name)
    if (result.stderr.contains("already exists")) {
        for (suffix in 2..4) {
            val branch = "$name-$suffix"
            result = add(branch)
            if (result.success) return WorktreeOutcome.Created("$basePath/${WorktreePaths.DIR}/$branch", branch)
        }
    }
    return WorktreeOutcome.Failed(Words.said(result.stderr, R.string.home_worktree_failed))
}

/**
 * utils/worktree.ts listWorktrees: `git worktree list --porcelain` in
 * [basePath], the main checkout left out. A worktree without a branch is
 * named by its path; any failure is no worktrees. The failure also says
 * whether the directory is a repository: git's fatal exit (128, "not a git
 * repository", which also covers a repository git refuses to read) is
 * [GitRepo.No]; a failed shell call or any other exit says nothing
 * ([GitRepo.Unknown]), as does not having asked.
 */
suspend fun listWorktrees(bash: suspend (command: String) -> BashResult): WorktreeReading {
    val result = bash("git worktree list --porcelain")
    if (!result.success) {
        val notRepository = result.exitCode != -1 &&
            (result.exitCode == GIT_FATAL || result.stderr.contains("not a git repository", ignoreCase = true))
        return WorktreeReading(emptyList(), if (notRepository) GitRepo.No else GitRepo.Unknown)
    }
    return WorktreeReading(parseWorktrees(result.stdout), GitRepo.Yes)
}

/** git's exit status for a fatal error, such as running outside a repository. */
private const val GIT_FATAL = 128

internal fun parseWorktrees(porcelain: String): List<GitWorktree> {
    return porcelain.split("\n\n").drop(1).mapNotNull { block ->
        var path = ""
        var branch = ""
        for (line in block.split("\n")) {
            when {
                line.startsWith("worktree ") -> path = line.removePrefix("worktree ")
                line.startsWith("branch refs/heads/") -> branch = line.removePrefix("branch refs/heads/")
            }
        }
        path.takeIf { it.isNotEmpty() }?.let { GitWorktree(it, branch.ifEmpty { it }) }
    }
}

/** utils/worktree.ts removeWorktree: `git worktree remove` from the main checkout, forced. */
suspend fun removeWorktree(worktreePath: String, bash: suspend (command: String, cwd: String) -> BashResult): BashResult {
    val index = worktreePath.indexOf(WorktreePaths.MARKER)
    if (index == -1) return BashResult(success = false, stderr = "Not a worktree path")
    return bash("git worktree remove $worktreePath --force", worktreePath.substring(0, index))
}

/**
 * useWorktreeCleanup.ts maybeCleanupWorktree, before an archive or delete:
 * for a chat in a Happy worktree that no other active chat shares and whose
 * `git status --porcelain` is clean, [confirm] asks "Delete Worktree?" and,
 * on yes, the worktree is removed (best effort). A failed status (machine
 * offline, not a repository) or any change skips the prompt.
 */
suspend fun maybeCleanupWorktree(
    sessionId: String,
    sessionPath: String?,
    machineId: String?,
    activeSessions: Collection<Session>,
    bash: suspend (machineId: String, command: String, cwd: String) -> BashResult,
    confirm: suspend () -> Boolean,
) {
    if (sessionPath.isNullOrEmpty() || machineId.isNullOrEmpty() || !WorktreePaths.isWorktree(sessionPath)) return
    if (activeSessions.any { it.id != sessionId && it.metadata?.path == sessionPath }) return
    val status = bash(machineId, "git status --porcelain", sessionPath)
    if (!status.success || status.stdout.trim().isNotEmpty()) return
    if (confirm()) removeWorktree(sessionPath) { command, cwd -> bash(machineId, command, cwd) }
}
