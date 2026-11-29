package com.slopus.happy.dictation

import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.ui.text.TextRange
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Where a transcript goes in the composer: at the cursor or over the selection, one space from adjacent words, the cursor after it. */
class TranscriptInsertTest {
    private fun insert(text: String, selection: TextRange, transcript: String) = insertTranscript(text, selection, transcript)

    @Test
    fun intoAnEmptyFieldItIsTheTextAlone() {
        assertEquals(Insertion("hello there", 11, "hello there", 0, 0), insert("", TextRange(0), "hello there"))
    }

    @Test
    fun atTheEndAfterWordsItIsSeparatedByASpace() {
        assertEquals("fix the bug now", insert("fix the bug", TextRange(11), "now")!!.text)
        assertEquals(15, insert("fix the bug", TextRange(11), "now")!!.cursor)
    }

    @Test
    fun afterASpaceNoSecondSpaceIsAdded() {
        assertEquals("fix the bug now", insert("fix the bug ", TextRange(12), "now")!!.text)
        assertEquals("a\nnow", insert("a\n", TextRange(2), "now")!!.text)
    }

    @Test
    fun betweenGluedWordsBothSidesGetOne() {
        val inserted = insert("ab", TextRange(1), "x")!!
        assertEquals("a x b", inserted.text)
        assertEquals(4, inserted.cursor)
    }

    @Test
    fun beforeAWordAtTheStartOnlyTheTrailingSpaceIsAdded() {
        val inserted = insert("bug", TextRange(0), "fix the")!!
        assertEquals("fix the bug", inserted.text)
        assertEquals(8, inserted.cursor)
    }

    @Test
    fun beforeASpaceNoTrailingSpaceIsAdded() {
        // "fix" | " bug": a space follows the cursor already, and "fix" needs one before.
        val inserted = insert("fix bug", TextRange(3), "the")!!
        assertEquals("fix the bug", inserted.text)
        assertEquals(7, inserted.cursor)
    }

    @Test
    fun aSelectionIsReplaced() {
        val inserted = insert("fix the bug", TextRange(4, 7), "that")!!
        assertEquals("fix that bug", inserted.text)
        assertEquals(8, inserted.cursor)
        // A backwards selection reads the same.
        assertEquals("fix that bug", insert("fix the bug", TextRange(7, 4), "that")!!.text)
    }

    @Test
    fun theTranscriptIsTrimmed() {
        assertEquals("a b", insert("a", TextRange(1), "  b \n")!!.text)
    }

    @Test
    fun anEmptyTranscriptInsertsNothing() {
        assertNull(insert("abc", TextRange(1), ""))
        assertNull(insert("abc", TextRange(1), "  \n "))
    }

    @Test
    fun aSelectionPastTheEndIsClamped() {
        assertEquals("abc d", insert("abc", TextRange(9), "d")!!.text)
    }

    @Test
    fun theFieldTakesItAtItsCursorAndMovesThatAfterIt() {
        val field = TextFieldState("fix bug", TextRange(3))
        assertTrue(field.insertTranscript("the"))
        assertEquals("fix the bug", field.text.toString())
        assertEquals(TextRange(7), field.selection)
    }

    @Test
    fun theFieldTakesItOverItsSelection() {
        val field = TextFieldState("fix the bug", TextRange(4, 7))
        assertTrue(field.insertTranscript(" that "))
        assertEquals("fix that bug", field.text.toString())
        assertEquals(TextRange(8), field.selection)
    }

    @Test
    fun theFieldIsLeftAloneByAnEmptyTranscript() {
        val field = TextFieldState("fix", TextRange(1))
        assertFalse(field.insertTranscript(""))
        assertEquals("fix", field.text.toString())
        assertEquals(TextRange(1), field.selection)
    }
}
