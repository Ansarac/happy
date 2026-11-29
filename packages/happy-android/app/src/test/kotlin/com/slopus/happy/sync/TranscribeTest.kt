package com.slopus.happy.sync

import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList

/** docs/plans/pi-happy-dictation.md: the `<sessionId>:transcribe` request, its 3 MB limit and how each answer reads. */
@RunWith(AndroidJUnit4::class)
class TranscribeTest {
    private lateinit var h: AccountHarness
    private val server get() = h.server
    private val ops get() = h.account.sessionOps
    private val machineOps get() = h.account.machineOps

    @Before
    fun setUp() {
        h = AccountHarness()
        server.addSession("pi", updatedAt = 100, metadata = buildJsonObject { put("path", "/repo"); put("host", "mac"); put("flavor", "pi") })
        server.addMachine("m1")
    }

    @After
    fun tearDown() = h.close()

    private fun respond(answer: JsonElement?): List<JsonElement> {
        val calls = CopyOnWriteArrayList<JsonElement>()
        server.rpc["pi:transcribe"] = { params ->
            calls += server.openRpc("pi", params)
            if (answer == null) JsonNull else server.sealRpc("pi", answer)
        }
        return calls
    }

    private fun rpcCalls() = server.socketEvents.count { it.first == "rpc-call" }

    @Test
    fun theRequestIsStandardBase64WithoutLineBreaksAndTheMimeType() {
        // 0xfb 0xff 0xfe: '+' and '/' in standard base64 (not the URL alphabet), and long enough for a MIME encoder to wrap.
        val bytes = ByteArray(300) { (0xfb + it % 3).toByte() }
        val request = Transcribe.request(bytes, "audio/mp4")
        assertEquals(setOf("audio", "mimeType"), request.keys)
        assertEquals("audio/mp4", (request["mimeType"] as JsonPrimitive).content)
        val audio = (request["audio"] as JsonPrimitive).content
        assertFalse(audio.contains('\n') || audio.contains('\r'))
        assertTrue(audio.contains('+') || audio.contains('/'))
        assertTrue(audio.endsWith("=") || audio.length % 4 == 0)
        assertEquals(bytes.toList(), Base64.getDecoder().decode(audio).toList())
    }

    @Test
    fun theLimitIsThreeMegabytesOfDecodedAudio() {
        assertEquals(3 * 1024 * 1024, Transcribe.MAX_AUDIO_BYTES)
        assertEquals(35_000L, Transcribe.ACK_TIMEOUT_MS)
    }

    @Test
    fun aSuccessAnswerIsTheTextTheModelAndTheNote() {
        val answer = buildJsonObject { put("success", true); put("text", "hello"); put("model", "carbon"); put("note", "fell back") }
        assertEquals(TranscribeResult.Text("hello", "carbon", "fell back"), Transcribe.parse(answer))
        assertEquals(TranscribeResult.Text("", null, null), Transcribe.parse(buildJsonObject { put("success", true); put("text", "") }))
        assertEquals(TranscribeResult.Text("", null, null), Transcribe.parse(buildJsonObject { put("success", true) }))
    }

    @Test
    fun aRefusalIsTheComputersOwnWords() {
        assertEquals(
            TranscribeResult.Failed("DATABRICKS_TOKEN is not set on the computer"),
            Transcribe.parse(buildJsonObject { put("success", false); put("error", "DATABRICKS_TOKEN is not set on the computer") }),
        )
        assertEquals(TranscribeResult.Failed(""), Transcribe.parse(buildJsonObject { put("success", false) }))
        assertEquals(TranscribeResult.Failed(""), Transcribe.parse(null))
        assertEquals(TranscribeResult.Failed(""), Transcribe.parse(JsonPrimitive("what")))
    }

    @Test
    fun methodNotFoundIsNotSupportedButAFailedAnswerWithThatTextIsNot() {
        assertEquals(TranscribeResult.NotSupported, Transcribe.parse(buildJsonObject { put("error", "Method not found") }))
        assertEquals(TranscribeResult.Failed("Method not found"), Transcribe.parse(buildJsonObject { put("success", false); put("error", "Method not found") }))
        assertEquals(TranscribeResult.NotSupported, Transcribe.parseFailure("RPC method not available"))
        assertEquals(TranscribeResult.Failed("The computer did not respond"), Transcribe.parseFailure("The computer did not respond"))
    }

    @Test
    fun transcribeSendsTheRequestSealedAndReadsTheAnswer() = runBlocking {
        h.startAndSync()
        val calls = respond(buildJsonObject { put("success", true); put("text", "ship it"); put("model", "m") })
        val bytes = ByteArray(2_000) { it.toByte() }
        assertEquals(TranscribeResult.Text("ship it", "m", null), ops.transcribe("pi", bytes, "audio/mp4"))
        assertEquals(Transcribe.request(bytes, "audio/mp4"), calls.single())
    }

    @Test
    fun aClipOverTheLimitIsNeverSent() = runBlocking {
        h.startAndSync()
        val calls = respond(buildJsonObject { put("success", true); put("text", "x") })
        assertEquals(TranscribeResult.TooLarge, ops.transcribe("pi", ByteArray(Transcribe.MAX_AUDIO_BYTES + 1), "audio/mp4"))
        assertEquals(0, rpcCalls())
        assertTrue(calls.isEmpty())
        // Exactly at the limit goes.
        assertTrue(ops.transcribe("pi", ByteArray(Transcribe.MAX_AUDIO_BYTES), "audio/mp4") is TranscribeResult.Text)
    }

    @Test
    fun anOldPiHappyIsNotSupportedWhicheverWayTheLayerSaysIt() = runBlocking {
        h.startAndSync()
        // The server has nobody registered for the method.
        assertEquals(TranscribeResult.NotSupported, ops.transcribe("pi", ByteArray(10), "audio/mp4"))
        // A handler manager that answers for a method it lacks.
        respond(buildJsonObject { put("error", "Method not found") })
        assertEquals(TranscribeResult.NotSupported, ops.transcribe("pi", ByteArray(10), "audio/mp4"))
    }

    @Test
    fun aSessionWithoutAKeyFailsWithoutThrowing() = runBlocking {
        h.startAndSync()
        val result = ops.transcribe("nope", ByteArray(10), "audio/mp4")
        assertEquals(TranscribeResult.Failed("Session encryption not found for nope"), result)
    }

    @Test
    fun machineTranscribeSendsTheRequestSealedAndReadsTheAnswer() = runBlocking {
        h.startAndSync()
        val calls = CopyOnWriteArrayList<JsonElement>()
        server.rpc["m1:transcribe"] = { params ->
            calls += server.openRpc("m1", params)
            server.sealRpc("m1", buildJsonObject { put("success", true); put("text", "new dir prompt"); put("model", "m") })
        }
        val bytes = ByteArray(1_000) { it.toByte() }
        assertEquals(TranscribeResult.Text("new dir prompt", "m", null), machineOps.transcribe("m1", bytes, "audio/mp4"))
        assertEquals(Transcribe.request(bytes, "audio/mp4"), calls.single())
    }

    @Test
    fun machineTranscribeEnforcesTheLimitAndHandlesOldDaemonAndMissingKey() = runBlocking {
        h.startAndSync()
        assertEquals(TranscribeResult.TooLarge, machineOps.transcribe("m1", ByteArray(Transcribe.MAX_AUDIO_BYTES + 1), "audio/mp4"))
        assertEquals(0, rpcCalls())
        // No handler registered on an older daemon.
        assertEquals(TranscribeResult.NotSupported, machineOps.transcribe("m1", ByteArray(10), "audio/mp4"))
        // Missing machine encryption key.
        assertEquals(TranscribeResult.Failed("Machine encryption not found for nope"), machineOps.transcribe("nope", ByteArray(10), "audio/mp4"))
    }
}
