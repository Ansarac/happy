package com.slopus.happy.dictation

import com.slopus.happy.sync.Transcribe
import com.slopus.happy.sync.TranscribeResult
import com.slopus.happy.ui.call.MicrophoneAccess
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

/** A recorder that writes [bytes] to a real temp file, so what the controller deletes can be checked. */
private class FakeRecorder(private val dir: File, private val bytes: ByteArray, private val opens: Boolean = true, private val empty: Boolean = false) : ClipRecorder {
    var started = false
    var stopped = false
    var cancelled = false
    var file: File? = null
    var loudness = 0

    override fun amplitude(): Int = loudness

    override fun start() {
        if (!opens) throw RecorderException("no microphone")
        started = true
        file = File.createTempFile("clip", ".m4a", dir).also { it.writeBytes(bytes) }
    }

    override fun stop(): File? {
        stopped = true
        if (empty) {
            file?.delete()
            return null
        }
        return file
    }

    override fun cancel() {
        cancelled = true
        file?.delete()
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class DictationControllerTest {
    private val dir: File = Files.createTempDirectory("dictation-test").toFile()
    private val recorders = mutableListOf<FakeRecorder>()
    private val sent = mutableListOf<Pair<Int, String>>()

    @After
    fun tearDown() {
        dir.deleteRecursively()
    }

    private fun TestScope.controller(
        access: MicrophoneAccess = MicrophoneAccess(true, true),
        clip: ByteArray = ByteArray(1_000),
        opens: Boolean = true,
        empty: Boolean = false,
        limitMillis: Long = ClipFormat.MAX_MILLIS,
        transcribe: suspend (ByteArray, String) -> TranscribeResult = { _, _ -> TranscribeResult.Text("hello", "m", null) },
        microphone: suspend () -> MicrophoneAccess = { access },
    ) = DictationController(
        scope = this,
        newRecorder = { FakeRecorder(dir, clip, opens, empty).also(recorders::add) },
        microphone = microphone,
        transcribe = { bytes, mime ->
            sent += bytes.size to mime
            transcribe(bytes, mime)
        },
        limitMillis = limitMillis,
    )

    private fun leftBehind() = dir.listFiles().orEmpty().toList()

    @Test
    fun aDictationRunsIdleRecordingTranscribingIdleAndHandsOverTheText() = runTest {
        val c = controller()
        val words = mutableListOf<String>()
        backgroundScope.launch { c.transcripts.collect { words += it.text } }
        assertEquals(DictationState.Idle, c.state.value)
        c.toggle()
        runCurrent()
        assertEquals(DictationState.Recording(0), c.state.value)
        advanceTimeBy(3_100)
        assertEquals(DictationState.Recording(3), c.state.value)
        c.toggle()
        // The clip went to the computer as AAC in MPEG-4 and is gone at once.
        runCurrent()
        assertEquals(listOf(1_000 to "audio/mp4"), sent)
        assertEquals(DictationState.Idle, c.state.value)
        assertEquals(listOf("hello"), words)
        assertNull(c.problem.value)
        assertEquals(emptyList<File>(), leftBehind())
    }

    @Test
    fun sendWhileRecordingStopsTranscribesAndAsksForTheWordsToBeSent() = runTest {
        val c = controller()
        val got = mutableListOf<Transcript>()
        backgroundScope.launch { c.transcripts.collect { got += it } }
        c.toggle()
        runCurrent()
        c.stopAndSend()
        runCurrent()
        assertEquals(listOf(Transcript("hello", send = true)), got)
        assertEquals(DictationState.Idle, c.state.value)
        // The next dictation, stopped with the button, only inserts.
        c.toggle()
        runCurrent()
        c.toggle()
        runCurrent()
        assertEquals(Transcript("hello", send = false), got.last())
    }

    @Test
    fun sendWhileTranscribingSendsOnceTheWordsArrive() = runTest {
        val answer = CompletableDeferred<TranscribeResult>()
        val c = controller(transcribe = { _, _ -> answer.await() })
        val got = mutableListOf<Transcript>()
        backgroundScope.launch { c.transcripts.collect { got += it } }
        c.toggle()
        runCurrent()
        c.toggle()
        runCurrent()
        assertEquals(DictationState.Transcribing, c.state.value)
        c.stopAndSend()
        answer.complete(TranscribeResult.Text("later", "m", null))
        runCurrent()
        assertEquals(listOf(Transcript("later", send = true)), got)
    }

    @Test
    fun sendWithNoSpeechOrWhenIdleSendsNothing() = runTest {
        val c = controller(transcribe = { _, _ -> TranscribeResult.Text(" ", null, null) })
        val got = mutableListOf<Transcript>()
        backgroundScope.launch { c.transcripts.collect { got += it } }
        c.stopAndSend()
        runCurrent()
        assertEquals(DictationState.Idle, c.state.value)
        c.toggle()
        runCurrent()
        c.stopAndSend()
        runCurrent()
        assertTrue(got.isEmpty())
        assertEquals(DictationProblem.NoSpeech, c.problem.value)
    }

    @Test
    fun levelsAreOnADecibelScaleFromFortyFiveDbDownToFullScale() {
        assertEquals(0f, levelOf(0), 0f)
        assertEquals(0f, levelOf(-3), 0f)
        assertEquals(1f, levelOf(32767), 0.0001f)
        // -45 dB and quieter is the foot; halfway up is about -22.5 dB.
        assertEquals(0f, levelOf(184), 0.01f)
        assertEquals(0.5f, levelOf(2460), 0.01f)
    }

    @Test
    fun theMeterSamplesTheMicrophoneWhileRecordingAndFallsSilentAfter() = runTest {
        val c = controller()
        assertEquals(List(LEVEL_SAMPLES) { 0f }, c.levels.value)
        c.toggle()
        runCurrent()
        recorders.single().loudness = 32767
        advanceTimeBy(150)
        // Newest last: one loud sample has come in at the right.
        assertEquals(List(LEVEL_SAMPLES - 1) { 0f } + 1f, c.levels.value)
        advanceTimeBy(1_000)
        assertEquals(List(LEVEL_SAMPLES) { 1f }, c.levels.value)
        c.toggle()
        runCurrent()
        assertEquals(List(LEVEL_SAMPLES) { 0f }, c.levels.value)
    }

    @Test
    fun cancellingSilencesTheMeter() = runTest {
        val c = controller()
        c.toggle()
        runCurrent()
        recorders.single().loudness = 32767
        advanceTimeBy(250)
        c.cancel()
        assertEquals(List(LEVEL_SAMPLES) { 0f }, c.levels.value)
        advanceTimeBy(500)
        assertEquals(List(LEVEL_SAMPLES) { 0f }, c.levels.value)
    }

    @Test
    fun whileTranscribingTheButtonDoesNothing() = runTest {
        val answer = CompletableDeferred<TranscribeResult>()
        val c = controller(transcribe = { _, _ -> answer.await() })
        c.toggle()
        runCurrent()
        c.toggle()
        runCurrent()
        assertEquals(DictationState.Transcribing, c.state.value)
        c.toggle()
        c.cancel()
        runCurrent()
        assertEquals(DictationState.Transcribing, c.state.value)
        assertEquals(1, sent.size)
        answer.complete(TranscribeResult.Text("done", null, null))
        runCurrent()
        assertEquals(DictationState.Idle, c.state.value)
    }

    @Test
    fun cancellingARecordingDropsTheClip() = runTest {
        val c = controller()
        c.toggle()
        runCurrent()
        advanceTimeBy(2_000)
        c.cancel()
        runCurrent()
        assertEquals(DictationState.Idle, c.state.value)
        assertTrue(recorders.single().cancelled)
        assertEquals(emptyList<File>(), leftBehind())
        assertTrue(sent.isEmpty())
        assertNull(c.problem.value)
        // Its clock is stopped: nothing comes back to life.
        advanceTimeBy(10_000)
        assertEquals(DictationState.Idle, c.state.value)
    }

    @Test
    fun recordingStopsByItselfAtTheLimitAndIsTranscribed() = runTest {
        val c = controller(limitMillis = 5_000)
        c.toggle()
        runCurrent()
        advanceTimeBy(4_999)
        assertEquals(DictationState.Recording(4), c.state.value)
        advanceTimeBy(1)
        runCurrent()
        assertTrue(recorders.single().stopped)
        assertEquals(1, sent.size)
        assertEquals(DictationState.Idle, c.state.value)
        assertEquals(emptyList<File>(), leftBehind())
    }

    @Test
    fun theFiveMinuteLimitIsTheDefault() {
        assertEquals(120_000L, ClipFormat.MAX_MILLIS)
        assertEquals("audio/mp4", ClipFormat.MIME_TYPE)
        assertEquals(16_000, ClipFormat.SAMPLE_RATE_HZ)
        assertEquals(32_000, ClipFormat.BIT_RATE)
        assertEquals(1, ClipFormat.CHANNELS)
    }

    @Test
    fun aRefusedMicrophoneIsToldOnceAndNothingRecords() = runTest {
        val c = controller(access = MicrophoneAccess(false, canAskAgain = false))
        c.toggle()
        runCurrent()
        assertEquals(DictationProblem.MicrophoneDenied(canAskAgain = false), c.problem.value)
        assertEquals(DictationState.Idle, c.state.value)
        assertTrue(recorders.isEmpty())
        c.problemShown()
        assertNull(c.problem.value)
    }

    @Test
    fun theButtonIsDeafWhileThePermissionIsBeingAsked() = runTest {
        val answer = CompletableDeferred<MicrophoneAccess>()
        val c = controller(microphone = { answer.await() })
        c.toggle()
        runCurrent()
        c.toggle()
        runCurrent()
        answer.complete(MicrophoneAccess(true, true))
        runCurrent()
        assertEquals(1, recorders.size)
        assertEquals(DictationState.Recording(0), c.state.value)
    }

    @Test
    fun aMicrophoneThatWontOpenIsAProblemAndLeavesNoFile() = runTest {
        val c = controller(opens = false)
        c.toggle()
        runCurrent()
        assertEquals(DictationProblem.RecorderFailed, c.problem.value)
        assertEquals(DictationState.Idle, c.state.value)
        assertEquals(emptyList<File>(), leftBehind())
    }

    @Test
    fun aRecordingThatHoldsNothingIsAProblem() = runTest {
        val c = controller(empty = true)
        c.toggle()
        runCurrent()
        c.toggle()
        runCurrent()
        assertEquals(DictationProblem.RecorderFailed, c.problem.value)
        assertEquals(DictationState.Idle, c.state.value)
        assertTrue(sent.isEmpty())
    }

    @Test
    fun aClipOverThreeMegabytesIsNotSent() = runTest {
        val c = controller(clip = ByteArray(Transcribe.MAX_AUDIO_BYTES + 1))
        c.toggle()
        runCurrent()
        c.toggle()
        runCurrent()
        assertEquals(DictationProblem.TooLarge, c.problem.value)
        assertTrue(sent.isEmpty())
        assertEquals(DictationState.Idle, c.state.value)
        assertEquals(emptyList<File>(), leftBehind())
    }

    @Test
    fun theRpcsAnswersBecomeProblems() = runTest {
        suspend fun answer(result: TranscribeResult): DictationProblem? {
            val c = controller(transcribe = { _, _ -> result })
            c.toggle()
            runCurrent()
            c.toggle()
            runCurrent()
            assertEquals(DictationState.Idle, c.state.value)
            return c.problem.value
        }
        assertEquals(DictationProblem.NeedsUpdate, answer(TranscribeResult.NotSupported))
        assertEquals(DictationProblem.Failed("DATABRICKS_TOKEN is not set on the computer"), answer(TranscribeResult.Failed("DATABRICKS_TOKEN is not set on the computer")))
        assertEquals(DictationProblem.TooLarge, answer(TranscribeResult.TooLarge))
        assertEquals(DictationProblem.NoSpeech, answer(TranscribeResult.Text("  ", "m", null)))
        assertEquals(emptyList<File>(), leftBehind())
    }

    @Test
    fun aThrowingRpcIsAProblemToo() = runTest {
        val c = controller(transcribe = { _, _ -> error("boom") })
        c.toggle()
        runCurrent()
        c.toggle()
        runCurrent()
        assertEquals(DictationProblem.Failed("boom"), c.problem.value)
        assertEquals(DictationState.Idle, c.state.value)
        assertEquals(emptyList<File>(), leftBehind())
    }

    @Test
    fun noSpeechInsertsNothing() = runTest {
        val c = controller(transcribe = { _, _ -> TranscribeResult.Text("", null, null) })
        val words = mutableListOf<String>()
        backgroundScope.launch { c.transcripts.collect { words += it.text } }
        c.toggle()
        runCurrent()
        c.toggle()
        runCurrent()
        assertTrue(words.isEmpty())
    }

    @Test
    fun theTranscriptIsTrimmed() = runTest {
        val c = controller(transcribe = { _, _ -> TranscribeResult.Text("  hi there \n", null, null) })
        val words = mutableListOf<String>()
        backgroundScope.launch { c.transcripts.collect { words += it.text } }
        c.toggle()
        runCurrent()
        c.toggle()
        runCurrent()
        assertEquals(listOf("hi there"), words)
    }

    @Test
    fun disposingWhileRecordingDeletesTheClip() = runTest {
        val c = controller()
        c.toggle()
        runCurrent()
        c.dispose()
        assertEquals(DictationState.Idle, c.state.value)
        assertTrue(recorders.single().cancelled)
        assertEquals(emptyList<File>(), leftBehind())
        advanceUntilIdle()
        assertEquals(DictationState.Idle, c.state.value)
    }

    @Test
    fun disposingWhileTranscribingDeletesTheClipAndSaysNothing() = runTest {
        val answer = CompletableDeferred<TranscribeResult>()
        val c = controller(transcribe = { _, _ -> answer.await() })
        c.toggle()
        runCurrent()
        c.toggle()
        runCurrent()
        assertEquals(1, leftBehind().size)
        c.dispose()
        runCurrent()
        assertEquals(emptyList<File>(), leftBehind())
        assertEquals(DictationState.Idle, c.state.value)
        assertNull(c.problem.value)
    }

    @Test
    fun aSecondDictationWorksAfterAFirst() = runTest {
        val c = controller()
        repeat(2) {
            c.toggle()
            runCurrent()
            c.toggle()
            runCurrent()
        }
        assertEquals(2, sent.size)
        assertEquals(2, recorders.size)
        assertFalse(recorders.any { it.cancelled })
    }
}
