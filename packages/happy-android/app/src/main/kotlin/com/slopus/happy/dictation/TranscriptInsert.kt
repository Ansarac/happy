package com.slopus.happy.dictation

import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.ui.text.TextRange

/** [text] with a transcript put in, and where the cursor goes: after it. [chunk] replaced the range [start]..[end] of the old text. */
data class Insertion(val text: String, val cursor: Int, val chunk: String, val start: Int, val end: Int)

/**
 * Puts [transcript] (trimmed) over [selection] in [text], one space between
 * it and adjacent text that is not already a space, the cursor after what
 * went in. An empty transcript inserts nothing (null).
 */
fun insertTranscript(text: String, selection: TextRange, transcript: String): Insertion? {
    val words = transcript.trim()
    if (words.isEmpty()) return null
    val start = selection.min.coerceIn(0, text.length)
    val end = selection.max.coerceIn(start, text.length)
    val lead = if (start > 0 && !text[start - 1].isWhitespace()) " " else ""
    val trail = if (end < text.length && !text[end].isWhitespace()) " " else ""
    val chunk = lead + words + trail
    return Insertion(text.substring(0, start) + chunk + text.substring(end), start + chunk.length, chunk, start, end)
}

/** [insertTranscript] on a field's own text and selection; true when something went in. */
fun TextFieldState.insertTranscript(transcript: String): Boolean {
    val inserted = insertTranscript(text.toString(), selection, transcript) ?: return false
    edit {
        replace(inserted.start, inserted.end, inserted.chunk)
        selection = TextRange(inserted.cursor)
    }
    return true
}
