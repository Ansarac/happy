package com.slopus.happy.ui.chat

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInputSelection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.width
import androidx.compose.ui.unit.height
import androidx.compose.ui.text.TextRange
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.slopus.happy.R
import com.slopus.happy.chat.ChatSessionInfo
import com.slopus.happy.chat.ChatSnapshot
import com.slopus.happy.chat.ChatState
import com.slopus.happy.data.SessionRecord
import com.slopus.happy.dictation.ClipRecorder
import com.slopus.happy.dictation.DictationController
import com.slopus.happy.dictation.DictationProblem
import com.slopus.happy.dictation.DictationState
import com.slopus.happy.model.AgentAttention
import com.slopus.happy.model.Session
import com.slopus.happy.sync.TranscribeResult
import com.slopus.happy.text.Words
import com.slopus.happy.ui.PHONE
import com.slopus.happy.ui.assertDp
import com.slopus.happy.ui.bounds
import com.slopus.happy.ui.call.MicrophoneAccess
import com.slopus.happy.ui.node
import com.slopus.happy.ui.setHappyContent
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.nio.file.Files

/**
 * The pi composer's mic ([DictationControls]): in the action row between the
 * chips and send, send's 42 box, 10 clear of it (the row's 2 + 6 + 2). Idle it
 * is the mic glyph alone; recording, the elapsed time and a 42 cancel stand
 * 2 before it and it is the stop; transcribing, a spinner and no taps. Only a
 * pi session that is online has it.
 */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(AndroidJUnit4::class)
@Config(qualifiers = PHONE)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ComposerDictationLayoutTest {
    @get:Rule
    val rule = createComposeRule()

    private val dir: File = Files.createTempDirectory("dictation-ui").toFile()
    private val pi = """{"path":"/p","host":"h","flavor":"pi","summary":{"text":"Pi","updatedAt":1}}"""
    private val claude = """{"path":"/p","host":"h","flavor":"claude","summary":{"text":"Claude","updatedAt":1}}"""
    private val rig =
        """{"path":"/p","host":"h","flavor":"pi","client":{"id":"rig","name":"Happy Agent","version":"1"},"rigMetadataVersion":1,"summary":{"text":"Rig","updatedAt":1}}"""

    @After
    fun tearDown() {
        dir.deleteRecursively()
    }

    private fun state(metadata: String, online: Boolean = true) = ChatState(
        ChatSnapshot(loaded = true),
        ChatSessionInfo.from(SessionRecord("s", 0, 0, 1, true, 0, metadata, 1, null, 1, "", null)),
        sessionLoaded = true,
        online = online,
    )

    private val recorder = object : ClipRecorder {
        var file: File? = null
        override fun start() {
            file = File.createTempFile("clip", ".m4a", dir).also { it.writeBytes(ByteArray(100)) }
        }
        override fun stop(): File? = file
        override fun cancel() {
            file?.delete()
        }
    }

    private fun controller(transcribe: suspend (ByteArray, String) -> TranscribeResult = { _, _ -> TranscribeResult.Text("", null, null) }) =
        DictationController(
            scope = CoroutineScope(UnconfinedTestDispatcher()),
            newRecorder = { object : ClipRecorder by recorder {} },
            microphone = { MicrophoneAccess(true, true) },
            transcribe = transcribe,
        )

    private fun show(
        state: ChatState,
        dictation: DictationController? = controller(),
        draft: String = "",
        onDraft: (String) -> Unit = {},
    ) = rule.setHappyContent {
        CompositionLocalProvider(LocalComposerDictation provides dictation) {
            ChatScreen(state, draft = draft, bubbleColor = "gray", actions = ChatScreenActions(onDraftChange = onDraft))
        }
    }

    private fun hasMic() = rule.onAllNodesWithTag(DictationTags.BUTTON, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()

    @Test
    fun idleItIsSendsBoxTenBeforeIt() {
        show(state(pi))
        val mic = rule.node(DictationTags.BUTTON).bounds
        val send = rule.node(ComposerTags.PRIMARY).bounds
        assertDp("mic width", 42, mic.width)
        assertDp("mic height", 42, mic.height)
        assertDp("mic top is send's", send.top, mic.top)
        assertDp("10 clear of send", send.left - 10.dp, mic.right)
        // The row is not taller for it.
        assertDp("action row height", 42, rule.node(ComposerTags.ACTION_ROW).bounds.height)
        rule.node(DictationTags.BUTTON).assert(hasContentDescription("Dictate")).assertIsEnabled()
        rule.onAllNodesWithTag(DictationTags.CANCEL, useUnmergedTree = true).assertCountEquals(0)
        rule.onAllNodesWithTag(DictationTags.ELAPSED, useUnmergedTree = true).assertCountEquals(0)
    }

    @Test
    fun onlyAnOnlinePiSessionHasIt() {
        show(state(claude))
        assertTrue("claude", !hasMic())
    }

    @Test
    fun anOfflinePiSessionHasNone() {
        show(state(pi, online = false))
        assertTrue("offline", !hasMic())
    }

    @Test
    fun aHappyAgentSessionHasNone() {
        show(state(rig))
        assertTrue("rig", !hasMic())
    }

    @Test
    fun withoutADictationNoneShows() {
        show(state(pi), dictation = null)
        assertTrue("no controller", !hasMic())
    }

    @Test
    fun goingOfflineWhileRecordingDropsTheRecording() {
        var online by mutableStateOf(true)
        val dictation = controller()
        rule.setHappyContent {
            CompositionLocalProvider(LocalComposerDictation provides dictation) {
                ChatScreen(state(pi, online), draft = "", bubbleColor = "gray", actions = ChatScreenActions())
            }
        }
        rule.node(DictationTags.BUTTON).performClick()
        rule.waitForIdle()
        assertTrue(dictation.state.value is DictationState.Recording)
        online = false
        rule.waitForIdle()
        assertEquals(DictationState.Idle, dictation.state.value)
        assertTrue(!hasMic())
    }

    @Test
    fun recordingShowsTheElapsedTimeACancelAndTheStop() {
        val dictation = controller()
        show(state(pi), dictation)
        rule.node(DictationTags.BUTTON).performClick()
        rule.waitForIdle()
        val mic = rule.node(DictationTags.BUTTON).bounds
        val cancel = rule.node(DictationTags.CANCEL).bounds
        val elapsed = rule.node(DictationTags.ELAPSED).bounds
        val send = rule.node(ComposerTags.PRIMARY).bounds
        assertDp("mic still 42", 42, mic.width)
        assertDp("mic height", 42, mic.height)
        assertDp("10 clear of send", send.left - 10.dp, mic.right)
        assertDp("cancel width", 42, cancel.width)
        assertDp("cancel height", 42, cancel.height)
        assertDp("cancel 2 before the stop", mic.left - 2.dp, cancel.right)
        assertDp("time 2 before the cancel", cancel.left - 2.dp, elapsed.right)
        val meter = rule.node(DictationTags.METER).bounds
        assertDp("meter width", 23, meter.width)
        assertDp("meter height", 20, meter.height)
        assertDp("meter 2 before the time", elapsed.left - 2.dp, meter.right)
        assertDp("meter centred on the row", mic.top + (mic.height - 20.dp) / 2, meter.top)
        assertDp("cancel centred on the row", mic.top, cancel.top)
        rule.node(DictationTags.ELAPSED).assert(androidx.compose.ui.test.hasText("0:00"))
        rule.node(DictationTags.BUTTON).assert(hasContentDescription("Stop and transcribe"))
        rule.node(DictationTags.CANCEL).assert(hasContentDescription("Cancel recording"))
        // The chips give way: the row never grows past the card.
        assertTrue(rule.node(ComposerTags.ACTION_ROW).bounds.right <= rule.node(ComposerTags.PANEL).bounds.right)
        rule.node(DictationTags.CANCEL).performClick()
        rule.waitForIdle()
        assertEquals(DictationState.Idle, dictation.state.value)
        rule.onAllNodesWithTag(DictationTags.CANCEL, useUnmergedTree = true).assertCountEquals(0)
    }

    @Test
    fun transcribingShowsAProgressSpinnerInTheBoxAndTakesNoTaps() {
        val answer = CompletableDeferred<TranscribeResult>()
        val dictation = controller(transcribe = { _, _ -> answer.await() })
        show(state(pi), dictation)
        rule.node(DictationTags.BUTTON).performClick()
        rule.waitForIdle()
        rule.node(DictationTags.BUTTON).performClick()
        rule.waitForIdle()
        assertEquals(DictationState.Transcribing, dictation.state.value)
        val mic = rule.node(DictationTags.BUTTON).bounds
        val progress = rule.node(DictationTags.PROGRESS).bounds
        assertDp("spinner width", 20, progress.width)
        assertDp("spinner centred", mic.left + (mic.width - 20.dp) / 2, progress.left)
        rule.node(DictationTags.BUTTON).assert(hasContentDescription("Transcribing")).assertIsNotEnabled()
        rule.onAllNodesWithTag(DictationTags.CANCEL, useUnmergedTree = true).assertCountEquals(0)
        answer.complete(TranscribeResult.Text("", null, null))
        rule.waitForIdle()
        rule.node(DictationTags.BUTTON).assert(hasContentDescription("Dictate")).assertIsEnabled()
    }

    @Test
    fun theTranscriptGoesInAtTheCursorWithASpace() {
        var draft by mutableStateOf("fix bug")
        val dictation = controller(transcribe = { _, _ -> TranscribeResult.Text(" the ", "m", null) })
        rule.setHappyContent {
            CompositionLocalProvider(LocalComposerDictation provides dictation) {
                ChatScreen(state(pi), draft = draft, bubbleColor = "gray", actions = ChatScreenActions(onDraftChange = { draft = it }))
            }
        }
        rule.node(ComposerTags.INPUT).performTextInputSelection(TextRange(3))
        rule.waitForIdle()
        rule.node(DictationTags.BUTTON).performClick()
        rule.waitForIdle()
        rule.node(DictationTags.BUTTON).performClick()
        rule.waitForIdle()
        assertEquals("fix the bug", draft)
    }

    @Test
    fun sendWhileRecordingStopsAndSendsTheWordsOnceTheyAreIn() {
        var draft by mutableStateOf("fix")
        val sent = mutableListOf<String>()
        val dictation = controller(transcribe = { _, _ -> TranscribeResult.Text(" the bug ", "m", null) })
        rule.setHappyContent {
            CompositionLocalProvider(LocalComposerDictation provides dictation) {
                ChatScreen(
                    state(pi),
                    draft = draft,
                    bubbleColor = "gray",
                    actions = ChatScreenActions(
                        onDraftChange = { draft = it },
                        // As the chat does: a send clears the draft.
                        onSend = { sent += it; draft = "" },
                    ),
                )
            }
        }
        rule.node(DictationTags.BUTTON).performClick()
        rule.waitForIdle()
        assertTrue(dictation.state.value is DictationState.Recording)
        // Send is live while recording, even with nothing typed.
        rule.node(ComposerTags.PRIMARY).assertIsEnabled().performClick()
        rule.waitForIdle()
        assertEquals(listOf("fix the bug"), sent)
        assertEquals(DictationState.Idle, dictation.state.value)
        // The field's echo of the insert does not bring the words back.
        rule.waitForIdle()
        assertEquals("", draft)
    }

    @Test
    fun sendWhileRecordingWithAnEmptyDraftSendsTheWordsAlone() {
        var draft by mutableStateOf("")
        val sent = mutableListOf<String>()
        val dictation = controller(transcribe = { _, _ -> TranscribeResult.Text("hello", "m", null) })
        rule.setHappyContent {
            CompositionLocalProvider(LocalComposerDictation provides dictation) {
                ChatScreen(state(pi), draft = draft, bubbleColor = "gray", actions = ChatScreenActions(onDraftChange = { draft = it }, onSend = { sent += it; draft = "" }))
            }
        }
        rule.node(DictationTags.BUTTON).performClick()
        rule.waitForIdle()
        rule.node(ComposerTags.PRIMARY).performClick()
        rule.waitForIdle()
        assertEquals(listOf("hello"), sent)
        assertEquals("", draft)
    }

    @Test
    fun anEmptyInputSaysWhatSendDoesWhileRecordingAndThatWordsAreComing() {
        val answer = CompletableDeferred<TranscribeResult>()
        val dictation = controller(transcribe = { _, _ -> answer.await() })
        show(state(pi), dictation)
        rule.onAllNodes(androidx.compose.ui.test.hasText("Listening… Send sends it right away"), useUnmergedTree = true).assertCountEquals(0)
        rule.node(DictationTags.BUTTON).performClick()
        rule.waitForIdle()
        rule.onAllNodes(androidx.compose.ui.test.hasText("Listening… Send sends it right away"), useUnmergedTree = true).assertCountEquals(1)
        rule.node(DictationTags.BUTTON).performClick()
        rule.waitForIdle()
        rule.onAllNodes(androidx.compose.ui.test.hasText("Transcribing…"), useUnmergedTree = true).assertCountEquals(1)
        answer.complete(TranscribeResult.Text("", null, null))
        rule.waitForIdle()
        rule.onAllNodes(androidx.compose.ui.test.hasText("Transcribing…"), useUnmergedTree = true).assertCountEquals(0)
    }

    @Test
    fun typedWordsHideTheHint() {
        val dictation = controller()
        show(state(pi), dictation, draft = "fix")
        rule.node(DictationTags.BUTTON).performClick()
        rule.waitForIdle()
        rule.onAllNodes(androidx.compose.ui.test.hasText("Listening… Send sends it right away"), useUnmergedTree = true).assertCountEquals(0)
    }

    @Test
    fun aPendingComposeChatShowsTheMicOnlyWhenAllowedAndDropsRecordingWhenTurnedOff() {
        val anchor = ChatSessionInfo(
            Session(
                id = "compose-chat:1", seq = 0, createdAt = 0, updatedAt = 0, active = false, activeAt = 0, projectId = null,
                metadata = null, metadataVersion = 0, attention = AgentAttention.None, agentStateVersion = 0,
            ),
            null,
        )
        var allowed by mutableStateOf(false)
        var draft by mutableStateOf("")
        val sent = mutableListOf<String>()
        val dictation = controller(transcribe = { _, _ -> TranscribeResult.Text("open brand new dir", "m", null) })
        rule.setHappyContent {
            CompositionLocalProvider(LocalComposerDictation provides dictation) {
                ChatScreen(
                    ChatState(sessionLoaded = true),
                    draft = draft,
                    bubbleColor = "gray",
                    actions = ChatScreenActions(onDraftChange = { draft = it }, onSend = { sent += it; draft = "" }),
                    slots = ChatScreenSlots(pending = ChatPendingSlot(anchor, allowsDictation = allowed) {}),
                )
            }
        }
        assertTrue("hidden while disallowed", !hasMic())
        allowed = true
        rule.waitForIdle()
        assertTrue("shown when allowed", hasMic())
        // Recording is dropped if dictation is turned off (e.g. switching away from Pi, going offline, or starting).
        rule.node(DictationTags.BUTTON).performClick()
        rule.waitForIdle()
        assertTrue(dictation.state.value is DictationState.Recording)
        allowed = false
        rule.waitForIdle()
        assertEquals(DictationState.Idle, dictation.state.value)
        assertTrue(!hasMic())
        // Re-enabled: Send while recording stops, inserts and sends the first prompt.
        allowed = true
        rule.waitForIdle()
        rule.node(DictationTags.BUTTON).performClick()
        rule.waitForIdle()
        rule.node(ComposerTags.PRIMARY).assertIsEnabled().performClick()
        rule.waitForIdle()
        assertEquals(listOf("open brand new dir"), sent)
    }

    @Test
    fun needsUpdateNamesHappyCliForMachineDictationAndPiHappyForSessionDictation() {
        assertEquals(Words.ours(R.string.dictation_needs_update), dictationWords(DictationProblem.NeedsUpdate, machine = false))
        assertEquals(Words.ours(R.string.dictation_needs_cli_update), dictationWords(DictationProblem.NeedsUpdate, machine = true))
    }
}
