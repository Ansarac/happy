package com.slopus.happy.sync

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.Base64

/** How a dictation clip was transcribed by the computer behind a pi session. */
sealed interface TranscribeResult {
    /** [text] may be empty: no speech. [note] says why the fallback model answered, when it did. */
    data class Text(val text: String, val model: String?, val note: String?) : TranscribeResult

    /** The computer refused or could not be reached; [message] is its own words (or the RPC layer's), blank when it gave none. */
    data class Failed(val message: String) : TranscribeResult

    /** An older pi-happy without the `transcribe` handler. */
    data object NotSupported : TranscribeResult

    /** The clip is over [Transcribe.MAX_AUDIO_BYTES]; it was not sent. */
    data object TooLarge : TranscribeResult
}

/**
 * The `<sessionId>:transcribe` contract (docs/plans/pi-happy-dictation.md):
 * `{ audio: base64, mimeType }` in, `{ success, text?, model?, note?, error? }` out.
 */
object Transcribe {
    const val METHOD = "transcribe"

    /** Decoded audio at most this; the sealed request grows ~1.8x and the server's socket buffer is 8 MB. */
    const val MAX_AUDIO_BYTES = 3 * 1024 * 1024

    /**
     * How long the call waits for the answer. pi-happy finishes within 27 s and happy-server
     * ends an RPC call at 30 s with its own error, so waiting longer would only hide that error.
     */
    const val ACK_TIMEOUT_MS = 35_000L

    /** What the RPC layer and the handler manager say for a method nobody answers. */
    private val METHOD_MISSING = setOf("Method not found", "RPC method not available")

    /** Standard base64 with no line breaks. */
    fun request(bytes: ByteArray, mimeType: String): JsonObject = buildJsonObject {
        put("audio", Base64.getEncoder().encodeToString(bytes))
        put("mimeType", mimeType)
    }

    fun parse(answer: JsonElement?): TranscribeResult {
        val body = answer as? JsonObject ?: return TranscribeResult.Failed("")
        val success = (body["success"] as? JsonPrimitive)?.booleanOrNull
        val error = body.string("error")
        if (success == null && error in METHOD_MISSING) return TranscribeResult.NotSupported
        if (success != true) return TranscribeResult.Failed(error.orEmpty())
        return TranscribeResult.Text(body.string("text").orEmpty(), body.string("model"), body.string("note"))
    }

    /** The RPC layer's refusal for a method nobody registered: the same as a handler that is not there. */
    fun parseFailure(message: String?): TranscribeResult =
        if (message in METHOD_MISSING) TranscribeResult.NotSupported else TranscribeResult.Failed(message.orEmpty())
}
