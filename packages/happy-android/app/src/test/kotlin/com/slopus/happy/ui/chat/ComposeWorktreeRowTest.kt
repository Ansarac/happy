package com.slopus.happy.ui.chat

import com.slopus.happy.model.GitRepo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** When the compose chat draws its Worktree row, and the rows its block keeps room for. */
class ComposeWorktreeRowTest {
    @Test fun theRowWaitsForGitToSayRepository() {
        assertTrue(showsWorktreeRow(offers = true, repo = GitRepo.Yes, picked = false))
        assertFalse("not listed yet", showsWorktreeRow(offers = true, repo = GitRepo.Unknown, picked = false))
        assertFalse("no repository", showsWorktreeRow(offers = true, repo = GitRepo.No, picked = false))
        assertFalse("nothing to choose", showsWorktreeRow(offers = false, repo = GitRepo.Yes, picked = false))
    }

    @Test fun aPickLeftOnTheDraftIsSeenUntilGitSaysNoRepository() {
        assertTrue("listing still to come", showsWorktreeRow(offers = true, repo = GitRepo.Unknown, picked = true))
        assertTrue(showsWorktreeRow(offers = true, repo = GitRepo.Yes, picked = true))
        assertFalse("the pick is dropped there", showsWorktreeRow(offers = true, repo = GitRepo.No, picked = true))
        assertFalse(showsWorktreeRow(offers = false, repo = GitRepo.Unknown, picked = true))
    }

    @Test fun theReservedHeightDoesNotFollowTheListing() {
        // A choice of kind where worktrees apply keeps four rows, whatever git has said.
        assertEquals(4, composeReservedRows(choosesKind = true, supportsWorktree = true))
        assertEquals(3, composeReservedRows(choosesKind = true, supportsWorktree = false))
        assertEquals(0, composeReservedRows(choosesKind = false, supportsWorktree = true))
    }
}
