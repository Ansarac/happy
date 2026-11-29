package com.slopus.happy.ui.chat

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.flow.MutableStateFlow
import com.slopus.happy.AppGraph
import com.slopus.happy.R
import com.slopus.happy.dictation.DictationController
import com.slopus.happy.dictation.DictationProblem
import com.slopus.happy.dictation.DictationState
import com.slopus.happy.dictation.LEVEL_SAMPLES
import com.slopus.happy.dictation.MediaClipRecorder
import com.slopus.happy.sync.TranscribeResult
import com.slopus.happy.text.Words
import com.slopus.happy.text.wordsResource
import com.slopus.happy.ui.call.rememberMicrophonePermission
import com.slopus.happy.ui.components.Alert
import com.slopus.happy.ui.components.AlertButton
import com.slopus.happy.ui.components.HappyAlert
import com.slopus.happy.ui.components.Icon
import com.slopus.happy.ui.components.Ionicon
import com.slopus.happy.ui.components.Octicon
import com.slopus.happy.ui.components.PageProgressIndicator
import com.slopus.happy.ui.theme.HappyTheme
import com.slopus.happy.ui.theme.happyTextStyle

object DictationTags {
    /** The mic: the same 42 box idle, recording (the stop) and transcribing (the spinner). */
    const val BUTTON = "composer.dictation"
    const val CANCEL = "composer.dictation.cancel"
    const val ELAPSED = "composer.dictation.elapsed"
    const val METER = "composer.dictation.meter"
    const val PROGRESS = "composer.dictation.progress"
}

/** The dictation controls in the composer's action row, in the 42-high row's terms. */
object DictationSpec {
    /** The button's box: the primary button's size. */
    val button = 42.dp
    val icon = 20.dp
    val stopIcon = 16.dp
    val progress = 20.dp
    val progressStroke = 2.dp
    val elapsed = happyTextStyle(fontSize = 14)

    /** The gap between the meter, the elapsed time, the cancel and the mic. */
    val gap = 2.dp

    /** The level meter: [LEVEL_SAMPLES] bars, 3 wide and 2 apart, from a 4 stub to the full 20, centred. */
    val meterBar = 3.dp
    val meterPitch = 5.dp
    val meterHeight = 20.dp
    val meterMinBar = 4.dp
    val meterWidth = meterPitch * (LEVEL_SAMPLES - 1) + meterBar
}

/**
 * The microphone's recent loudness while recording (newest right), so a
 * person sees it hears them before the transcript comes back: round-ended
 * bars in status.error, the stop button's red.
 */
@Composable
fun LevelMeter(levels: List<Float>, color: Color, modifier: Modifier = Modifier) {
    Canvas(modifier.testTag(DictationTags.METER).size(DictationSpec.meterWidth, DictationSpec.meterHeight)) {
        val bar = DictationSpec.meterBar.toPx()
        val pitch = DictationSpec.meterPitch.toPx()
        val min = DictationSpec.meterMinBar.toPx()
        levels.forEachIndexed { index, level ->
            val h = min + (size.height - min) * level.coerceIn(0f, 1f)
            drawRoundRect(color, Offset(index * pitch, (size.height - h) / 2), Size(bar, h), CornerRadius(bar / 2))
        }
    }
}

/** Where a dictation clip goes: a running pi session (`<sessionId>:transcribe`) or a computer's daemon (`<machineId>:transcribe`). */
sealed interface DictationTarget {
    data class Session(val sessionId: String) : DictationTarget
    data class Machine(val machineId: String) : DictationTarget
}

/** The composer's dictation (a pi session, or a new pi compose chat), or null where there is none. */
val LocalComposerDictation = staticCompositionLocalOf<DictationController?> { null }

private val NoProblem = MutableStateFlow<DictationProblem?>(null)

/** "m:ss". */
fun elapsedLabel(seconds: Int): String = "${seconds / 60}:${(seconds % 60).toString().padStart(2, '0')}"

/**
 * [content] with [LocalComposerDictation] provided for [target] (an existing pi session or a
 * compose chat's computer): its controller on the account's `transcribe`, the microphone
 * permission through the activity, and its problems told once as an alert. Recording stops when
 * the app leaves the screen.
 */
@Composable
fun ProvideComposerDictation(graph: AppGraph, target: DictationTarget?, content: @Composable () -> Unit) {
    // The same composition either way, so a chat that turns out to be pi's keeps its state.
    val microphone = rememberMicrophonePermission()
    val scope = rememberCoroutineScope()
    val context = LocalContext.current.applicationContext
    val account by graph.account.collectAsStateWithLifecycle()
    val latestAccount by rememberUpdatedState(account)
    val controller = remember(target, scope) {
        if (target == null) null else DictationController(
            scope = scope,
            newRecorder = { MediaClipRecorder(context) },
            microphone = { microphone.request() },
            transcribe = { bytes, mimeType ->
                when (target) {
                    is DictationTarget.Session -> latestAccount?.sessionOps?.transcribe(target.sessionId, bytes, mimeType)
                    is DictationTarget.Machine -> latestAccount?.machineOps?.transcribe(target.machineId, bytes, mimeType)
                } ?: TranscribeResult.Failed("")
            },
        )
    }
    DisposableEffect(controller) { onDispose { controller?.dispose() } }
    // A recording off screen is silenced by the system from Android 11 on: drop it rather than keep a dead clip.
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { controller?.cancel() }
    CompositionLocalProvider(LocalComposerDictation provides controller, content = content)
    val problem by (controller?.problem ?: NoProblem).collectAsStateWithLifecycle()
    problem?.let { shown ->
        val ok = AlertButton(stringResource(R.string.common_ok))
        // Blocked for good: only Settings can turn the microphone back on.
        val buttons = if (shown is DictationProblem.MicrophoneDenied && !shown.canAskAgain) {
            listOf(ok, AlertButton(stringResource(R.string.call_open_settings), onClick = microphone::openSettings))
        } else {
            listOf(ok)
        }
        HappyAlert(
            Alert(stringResource(R.string.common_error), wordsResource(dictationWords(shown, machine = target is DictationTarget.Machine)), buttons),
            onDismiss = { controller?.problemShown() },
        )
    }
}

/** What each problem says: ours as a string resource, the computer's as it said it. */
fun dictationWords(problem: DictationProblem, machine: Boolean = false): Words = when (problem) {
    is DictationProblem.MicrophoneDenied ->
        Words.ours(if (problem.canAskAgain) R.string.dictation_microphone_denied else R.string.dictation_microphone_blocked)
    DictationProblem.RecorderFailed -> Words.ours(R.string.dictation_recorder_failed)
    DictationProblem.TooLarge -> Words.ours(R.string.dictation_too_large)
    DictationProblem.NeedsUpdate -> Words.ours(if (machine) R.string.dictation_needs_cli_update else R.string.dictation_needs_update)
    DictationProblem.NoSpeech -> Words.ours(R.string.dictation_no_speech)
    is DictationProblem.Failed -> Words.said(problem.message, R.string.dictation_failed)
}

/**
 * The mic in the composer's action row, between the chips and send. Spec: the
 * primary button's 42 box. Idle: mic-outline 20 in the secondary button tint
 * on no fill. Recording: the level meter ([LevelMeter], 23x20), the elapsed time (m:ss, 14), a 42 cancel (close 20,
 * secondary text), and the same box filled status.error with stop 16 in
 * white, which stops and transcribes. Transcribing: a 20 spinner in the box,
 * which takes no taps.
 */
@Composable
fun DictationControls(controller: DictationController, modifier: Modifier = Modifier) {
    val state by controller.state.collectAsStateWithLifecycle()
    val colors = HappyTheme.colors
    Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(DictationSpec.gap)) {
        val recording = state as? DictationState.Recording
        if (recording != null) {
            val levels by controller.levels.collectAsStateWithLifecycle()
            LevelMeter(levels, colors.status.error)
            Text(
                elapsedLabel(recording.seconds),
                style = DictationSpec.elapsed,
                color = colors.text,
                modifier = Modifier.testTag(DictationTags.ELAPSED),
            )
            val cancel = stringResource(R.string.dictation_cancel)
            Box(
                modifier = Modifier
                    .testTag(DictationTags.CANCEL)
                    .size(DictationSpec.button)
                    .clip(CircleShape)
                    .clickable(role = Role.Button, onClick = controller::cancel)
                    .semantics { contentDescription = cancel },
                contentAlignment = Alignment.Center,
            ) {
                Icon(Ionicon.Close, DictationSpec.icon, colors.textSecondary)
            }
        }
        val label = when (state) {
            DictationState.Idle -> stringResource(R.string.dictation_start)
            is DictationState.Recording -> stringResource(R.string.dictation_stop)
            DictationState.Transcribing -> stringResource(R.string.dictation_transcribing)
        }
        Box(
            modifier = Modifier
                .testTag(DictationTags.BUTTON)
                .size(DictationSpec.button)
                .clip(CircleShape)
                .background(if (recording != null) colors.status.error else Color.Transparent)
                .clickable(enabled = state != DictationState.Transcribing, role = Role.Button, onClick = controller::toggle)
                .semantics { contentDescription = label },
            contentAlignment = Alignment.Center,
        ) {
            when (state) {
                DictationState.Idle -> Icon(Ionicon.MicOutline, DictationSpec.icon, colors.button.secondaryTint)
                is DictationState.Recording -> Icon(Octicon.Stop, DictationSpec.stopIcon, Color.White)
                DictationState.Transcribing -> PageProgressIndicator(
                    Modifier.size(DictationSpec.progress).testTag(DictationTags.PROGRESS),
                    color = colors.textSecondary,
                    strokeWidth = DictationSpec.progressStroke,
                )
            }
        }
    }
}
