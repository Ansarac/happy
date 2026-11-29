package com.slopus.happy.dictation

import com.slopus.happy.sync.Transcribe
import com.slopus.happy.sync.TranscribeResult
import com.slopus.happy.ui.call.MicrophoneAccess
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.launch
import kotlin.math.log10

/** Where a dictation is: Idle → Recording → Transcribing → Idle. */
sealed interface DictationState {
    data object Idle : DictationState

    /** [seconds] recorded so far. */
    data class Recording(val seconds: Int) : DictationState

    data object Transcribing : DictationState
}

/** How many recent loudness samples the meter shows, newest last. */
const val LEVEL_SAMPLES = 5

/** Silence at the meter's foot: quieter than this reads 0. */
private const val LEVEL_FLOOR_DB = 45.0

/** A [ClipRecorder.amplitude] as 0..1 on a decibel scale, so speech moves the meter and room noise barely does. */
fun levelOf(amplitude: Int): Float {
    if (amplitude <= 0) return 0f
    val db = 20 * log10(amplitude / 32767.0)
    return ((db + LEVEL_FLOOR_DB) / LEVEL_FLOOR_DB).coerceIn(0.0, 1.0).toFloat()
}

/** A transcript for the composer; [send] asks it to be sent once it is in (the send button pressed while dictating). */
data class Transcript(val text: String, val send: Boolean = false)

/**
 * Why a dictation did not put words in the composer: typed, so the screen
 * words it in the person's language ([Failed] carries the computer's own).
 */
sealed interface DictationProblem {
    /** RECORD_AUDIO was refused; [canAskAgain] false means only Settings can change it. */
    data class MicrophoneDenied(val canAskAgain: Boolean) : DictationProblem

    /** The microphone could not be opened, or nothing was recorded. */
    data object RecorderFailed : DictationProblem

    /** The clip is over the 3 MB the computer takes; it was not sent. */
    data object TooLarge : DictationProblem

    /** An older pi-happy without `transcribe`: update it on the computer. */
    data object NeedsUpdate : DictationProblem

    /** The clip was transcribed and held no speech. */
    data object NoSpeech : DictationProblem

    /** The computer or the link failed; [message] as said, blank when nothing was. */
    data class Failed(val message: String) : DictationProblem
}

/**
 * The dictation flow of one pi session's composer (docs/plans/pi-happy-dictation.md):
 * [toggle] asks the microphone and records, then stops and transcribes;
 * [stopAndSend] does the same and asks for the result to be sent (the send
 * button while dictating, as enter in pi's dictate); [cancel] drops a
 * recording. The text comes out of [transcripts], an empty one never. A problem stands in [problem] until [problemShown], so
 * it is told once. Recording stops by itself at [limitMillis]. The clip's
 * file is gone however the flow ends, [dispose] included.
 *
 * Driven from one thread (the main one): [scope] is its scope, [transcribe]
 * is the RPC, [microphone] the permission, [newRecorder] one recorder per clip.
 */
class DictationController(
    private val scope: CoroutineScope,
    private val newRecorder: () -> ClipRecorder,
    private val microphone: suspend () -> MicrophoneAccess,
    private val transcribe: suspend (bytes: ByteArray, mimeType: String) -> TranscribeResult,
    private val limitMillis: Long = ClipFormat.MAX_MILLIS,
    private val tickMillis: Long = 1_000,
    private val readClip: suspend (java.io.File) -> ByteArray = { it.readBytes() },
    private val levelMillis: Long = 100,
) {
    private val mutableState = MutableStateFlow<DictationState>(DictationState.Idle)
    val state: StateFlow<DictationState> = mutableState.asStateFlow()

    private val mutableProblem = MutableStateFlow<DictationProblem?>(null)
    val problem: StateFlow<DictationProblem?> = mutableProblem.asStateFlow()

    private val silence = List(LEVEL_SAMPLES) { 0f }
    private val mutableLevels = MutableStateFlow(silence)

    /** The microphone's last [LEVEL_SAMPLES] loudness samples (0..1, newest last) while recording; all 0 otherwise. */
    val levels: StateFlow<List<Float>> = mutableLevels.asStateFlow()

    private val words = Channel<Transcript>(Channel.UNLIMITED)

    /** Each transcript, trimmed and not empty, once. */
    val transcripts: Flow<Transcript> = words.receiveAsFlow()

    /** Send was pressed during this dictation: the transcript goes out with [Transcript.send]. */
    private var sendWhenDone = false

    private var recorder: ClipRecorder? = null
    private var starting: Job? = null
    private var ticking: Job? = null
    private var metering: Job? = null
    private var transcribing: Job? = null

    /** The button: record, or stop and transcribe; nothing while the microphone is being asked or the clip transcribed. */
    fun toggle() {
        when (state.value) {
            DictationState.Idle -> if (starting == null) start()
            is DictationState.Recording -> finish()
            DictationState.Transcribing -> Unit
        }
    }

    /** The send button while dictating: stop and transcribe if recording, and send the words once they are in. */
    fun stopAndSend() {
        when (state.value) {
            DictationState.Idle -> Unit
            is DictationState.Recording -> {
                sendWhenDone = true
                finish()
            }
            DictationState.Transcribing -> sendWhenDone = true
        }
    }

    /** Drops the clip being recorded. */
    fun cancel() {
        if (state.value !is DictationState.Recording) return
        sendWhenDone = false
        ticking?.cancel()
        ticking = null
        stopMetering()
        recorder?.cancel()
        recorder = null
        mutableState.value = DictationState.Idle
    }

    /** The problem on show was seen. */
    fun problemShown() {
        mutableProblem.value = null
    }

    /** The composer is gone: stop everything and delete what was recorded. */
    fun dispose() {
        starting?.cancel()
        starting = null
        ticking?.cancel()
        ticking = null
        stopMetering()
        recorder?.cancel()
        recorder = null
        transcribing?.cancel()
        transcribing = null
        sendWhenDone = false
        mutableState.value = DictationState.Idle
    }

    private fun start() {
        sendWhenDone = false
        val job = scope.launch {
            val access = microphone()
            if (!access.granted) return@launch report(DictationProblem.MicrophoneDenied(access.canAskAgain))
            val next = newRecorder()
            try {
                next.start()
            } catch (_: RecorderException) {
                next.cancel()
                return@launch report(DictationProblem.RecorderFailed)
            }
            recorder = next
            mutableState.value = DictationState.Recording(0)
            ticking = scope.launch { tick() }
            metering = scope.launch { meter() }
        }
        starting = job
        job.invokeOnCompletion { if (starting === job) starting = null }
    }

    private suspend fun meter() {
        while (true) {
            delay(levelMillis)
            val level = levelOf(recorder?.amplitude() ?: 0)
            mutableLevels.value = mutableLevels.value.drop(1) + level
        }
    }

    private fun stopMetering() {
        metering?.cancel()
        metering = null
        mutableLevels.value = silence
    }

    private suspend fun tick() {
        var elapsed = 0L
        while (true) {
            delay(tickMillis)
            elapsed += tickMillis
            if (elapsed >= limitMillis) return finish()
            mutableState.value = DictationState.Recording((elapsed / 1_000).toInt())
        }
    }

    private fun finish() {
        val clip = recorder
        recorder = null
        // From the ticker itself the job is left to end on its own.
        ticking?.takeIf { it.isActive }?.cancel()
        ticking = null
        stopMetering()
        val file = clip?.stop()
        if (file == null) {
            mutableState.value = DictationState.Idle
            return report(DictationProblem.RecorderFailed)
        }
        mutableState.value = DictationState.Transcribing
        transcribing = scope.launch {
            try {
                val bytes = readClip(file)
                when (val result = if (bytes.size > Transcribe.MAX_AUDIO_BYTES) TranscribeResult.TooLarge else transcribe(bytes, ClipFormat.MIME_TYPE)) {
                    is TranscribeResult.Text -> {
                        val text = result.text.trim()
                        if (text.isEmpty()) report(DictationProblem.NoSpeech) else words.trySend(Transcript(text, send = sendWhenDone))
                    }
                    is TranscribeResult.Failed -> report(DictationProblem.Failed(result.message))
                    TranscribeResult.NotSupported -> report(DictationProblem.NeedsUpdate)
                    TranscribeResult.TooLarge -> report(DictationProblem.TooLarge)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                report(DictationProblem.Failed(e.message.orEmpty()))
            } finally {
                sendWhenDone = false
                file.delete()
                if (state.value == DictationState.Transcribing) mutableState.value = DictationState.Idle
            }
        }
    }

    private fun report(problem: DictationProblem) {
        mutableProblem.value = problem
    }
}
