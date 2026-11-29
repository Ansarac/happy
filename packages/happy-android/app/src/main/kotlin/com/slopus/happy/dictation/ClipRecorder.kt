package com.slopus.happy.dictation

import android.content.Context
import android.media.MediaRecorder
import android.os.Build
import java.io.File
import java.io.IOException

/** The microphone could not be opened or the clip could not be written. */
class RecorderException(message: String, cause: Throwable? = null) : IOException(message, cause)

/**
 * One dictation clip, as [DictationController] sees the recorder: a fake in
 * tests, [MediaClipRecorder] on a phone. A recorder is used for one clip.
 */
interface ClipRecorder {
    /** Starts recording to a new file; throws [RecorderException] when it cannot. */
    fun start()

    /** Stops recording and hands over the clip's file (the caller deletes it), or null when nothing usable was recorded. */
    fun stop(): File?

    /** Stops recording and deletes the file. Safe at any time, more than once. */
    fun cancel()

    /** The loudest sample since the last call, 0 to 32767 ([MediaRecorder.getMaxAmplitude]); 0 when not recording. */
    fun amplitude(): Int = 0
}

/** What the phone records and what the computer is told it is (`mimeType` in the transcribe request). */
object ClipFormat {
    const val MIME_TYPE = "audio/mp4"
    const val SAMPLE_RATE_HZ = 16_000
    const val BIT_RATE = 32_000
    const val CHANNELS = 1

    /**
     * The phone stops recording here. The whole transcription must finish within
     * happy-server's 30 s RPC limit; a 5-minute clip already took ~13 s before any text.
     */
    const val MAX_MILLIS = 2 * 60 * 1000L
}

/** [ClipRecorder] over [MediaRecorder]: AAC in MPEG-4, mono, 16 kHz, 32 kbit/s, in the cache directory. */
class MediaClipRecorder(private val context: Context) : ClipRecorder {
    private var recorder: MediaRecorder? = null
    private var file: File? = null

    override fun start() {
        check(recorder == null) { "A recorder records one clip" }
        val target = try {
            File.createTempFile("dictation-", ".m4a", context.cacheDir)
        } catch (e: IOException) {
            throw RecorderException("No room for the clip", e)
        }
        file = target
        val media = if (Build.VERSION.SDK_INT >= 31) MediaRecorder(context) else @Suppress("DEPRECATION") MediaRecorder()
        recorder = media
        try {
            media.setAudioSource(MediaRecorder.AudioSource.MIC)
            media.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            media.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            media.setAudioChannels(ClipFormat.CHANNELS)
            media.setAudioSamplingRate(ClipFormat.SAMPLE_RATE_HZ)
            media.setAudioEncodingBitRate(ClipFormat.BIT_RATE)
            // A backstop: the controller stops at the limit itself.
            media.setMaxDuration((ClipFormat.MAX_MILLIS + 5_000).toInt())
            media.setOutputFile(target.path)
            media.prepare()
            media.start()
        } catch (e: Exception) {
            cancel()
            throw RecorderException("The microphone could not be opened", e)
        }
    }

    override fun stop(): File? {
        val media = recorder ?: return null
        val target = file
        recorder = null
        file = null
        val recorded = try {
            media.stop()
            true
        } catch (_: RuntimeException) {
            // Stopped before any sound reached the encoder: no valid file.
            false
        } finally {
            media.release()
        }
        if (!recorded || target == null || target.length() == 0L) {
            target?.delete()
            return null
        }
        return target
    }

    override fun amplitude(): Int = recorder?.let { runCatching { it.maxAmplitude }.getOrNull() } ?: 0

    override fun cancel() {
        val media = recorder
        val target = file
        recorder = null
        file = null
        if (media != null) {
            runCatching { media.stop() }
            runCatching { media.release() }
        }
        target?.delete()
    }
}
