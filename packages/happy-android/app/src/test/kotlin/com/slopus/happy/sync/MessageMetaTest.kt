package com.slopus.happy.sync

import com.slopus.happy.model.SessionMetadata
import com.slopus.happy.model.settings.AgentDefaultOverrides
import com.slopus.happy.net.HappyJson
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** messageMeta.ts: a port of messageMeta.test.ts. */
class MessageMetaTest {
    private fun metadata(flavor: String? = null, version: String? = null, currentModelCode: String? = null): SessionMetadata = SessionMetadata.parse(buildJsonObject {
        put("path", "/repo")
        put("host", "mac")
        flavor?.let { put("flavor", it) }
        version?.let { put("version", it) }
        currentModelCode?.let { put("currentModelCode", it) }
    })!!

    private val rig: SessionMetadata = SessionMetadata.parse(
        HappyJson.parseToJsonElement(SessionComposerTest.RIG_METADATA_FIXTURE).jsonObject,
    )!!

    private val receipts: SessionMetadata = run {
        val json = HappyJson.parseToJsonElement(SessionComposerTest.RIG_METADATA_FIXTURE).jsonObject
        val capabilities = JsonObject(json["capabilities"]!!.jsonObject + ("messageReceipts" to JsonPrimitive(true)))
        SessionMetadata.parse(JsonObject(json + ("capabilities" to capabilities)))!!
    }

    private fun overrides(json: String) = AgentDefaultOverrides.parse(HappyJson.parseToJsonElement(json))

    private fun mode(
        metadata: SessionMetadata,
        permissionMode: String? = null,
        modelMode: String? = null,
        effortLevel: String? = null,
        overrides: AgentDefaultOverrides? = null,
    ) = MessageMetaResolver.mode(metadata, ComposerMirror(permissionMode = permissionMode, modelMode = modelMode, effortLevel = effortLevel), overrides)

    private fun meta(permissionMode: String? = null, model: String? = null, effort: String? = null) =
        MessageModeMeta(permissionMode = permissionMode, model = model?.let { Present(it) }, effort = effort?.let { Present(it) })

    // resolveMessageDeliveryMeta

    private fun delivery(
        metadata: SessionMetadata = receipts,
        thinking: Boolean = false,
        agentState: String? = null,
        isNewSession: Boolean = false,
        pending: Boolean = false,
    ) = MessageMetaResolver.delivery(metadata, agentState, thinking, isNewSession, pending)

    @Test
    fun anIdleAgentTracksAcceptanceWithoutAQueueStatus() {
        assertEquals(MessageDeliveryMeta(expectsAcceptance = true, queuedWhileBusy = false), delivery())
    }

    @Test
    fun sendingDuringATurnOrBehindAPendingMessageIsQueued() {
        assertEquals(MessageDeliveryMeta(true, true), delivery(thinking = true))
        assertEquals(MessageDeliveryMeta(true, true), delivery(pending = true))
    }

    @Test
    fun aBlockedPermissionRequestIsBusyButAnOpenQuestionIsNot() {
        assertEquals(true, delivery(agentState = """{"requests":{"permission":{"tool":"Bash","arguments":{}}}}""").queuedWhileBusy)
        val question = """{"requests":{},"communications":{"question":{"kind":"form","form":{"questions":[
            {"id":"choice","header":"Choice","question":"Pick one","options":[{"label":"One"}]}]}}}}"""
        assertEquals(false, delivery(thinking = true, agentState = question).queuedWhileBusy)
    }

    @Test
    fun theFirstMessageIsNeverQueuedDuringStartup() {
        for (thinking in listOf(false, true)) {
            assertEquals(MessageDeliveryMeta(true, false), delivery(thinking = thinking, isNewSession = true))
        }
    }

    @Test
    fun aSessionThatCannotAcknowledgeIsNotMarked() {
        assertEquals(MessageDeliveryMeta(), delivery(metadata = rig, thinking = true))
        assertEquals(MessageDeliveryMeta(), delivery(metadata = metadata("claude"), thinking = true))
    }

    // resolveMessageModeMeta

    @Test
    fun codexAndAgyAlwaysSendTheDisplayedDefaults() {
        assertEquals(meta("auto", "gpt-6.1-sol", "medium"), mode(metadata("codex")))
        assertEquals(meta("default", "Gemini 3.8 Flash", "medium"), mode(metadata("agy")))
    }

    @Test
    fun theCodexCodeDefaultFollowsTheCliVersion() {
        assertEquals("default", mode(metadata("codex", "1.2.0")).permissionMode)
        assertEquals("auto", mode(metadata("codex", "1.2.1-beta.2")).permissionMode)
        assertEquals("yolo", mode(metadata("codex", "1.2.0"), overrides = overrides("""{"codex":{"permissionMode":"yolo"}}""")).permissionMode)
    }

    @Test
    fun aRetiredDontAskIsSentAsAcceptEdits() {
        assertEquals("acceptEdits", mode(metadata("claude"), permissionMode = "dontAsk").permissionMode)
        assertEquals("acceptEdits", mode(metadata("claude"), overrides = overrides("""{"claude":{"permissionMode":"dontAsk"}}""")).permissionMode)
    }

    @Test
    fun autoOnACliTooOldForItIsRefusedNotSubstituted() {
        assertThrows(UnsupportedPermissionModeException::class.java) {
            mode(metadata("claude", "1.2.1-beta.1"), permissionMode = "auto")
        }
        assertThrows(UnsupportedPermissionModeException::class.java) {
            mode(metadata("codex", "1.2.0"), overrides = overrides("""{"codex":{"permissionMode":"auto"}}"""))
        }
        assertThrows(UnsupportedPermissionModeException::class.java) {
            mode(metadata("claude", "1.2.0"), overrides = overrides("""{"claude":{"permissionMode":"auto"}}"""))
        }
        val refusal = assertThrows(UnsupportedPermissionModeException::class.java) {
            mode(metadata("claude", "1.2.0"), permissionMode = "auto")
        }
        assertTrue(refusal.message!!.contains("'auto'"))
        assertTrue(refusal.message!!.contains("1.2.0"))
    }

    @Test
    fun autoGoesOutOnANewCliOrWhenNoVersionIsReported() {
        assertEquals("auto", mode(metadata("claude", "1.2.1-beta.2"), permissionMode = "auto").permissionMode)
        assertEquals("auto", mode(metadata("claude"), permissionMode = "auto").permissionMode)
    }

    @Test
    fun sessionPicksBeatSettingsWhichBeatNothing() {
        assertEquals(meta("read-only", "gpt-5.6-terra", "high"), mode(metadata("codex"), "read-only", "gpt-5.6-terra", "high"))
        assertEquals(
            meta("bypassPermissions", "opus", "medium"),
            mode(metadata("claude"), overrides = overrides("""{"claude":{"permissionMode":"bypassPermissions","modelMode":"opus","effortLevel":"medium"}}""")),
        )
        assertEquals(
            meta("default", "gpt-5.6-terra", "xhigh"),
            mode(metadata("codex"), "default", "gpt-5.6-terra", "xhigh",
                overrides("""{"codex":{"permissionMode":"yolo","modelMode":"gpt-5.6-luna","effortLevel":"medium"}}""")),
        )
        assertEquals(
            meta("read-only", "gpt-5.6-terra", "high"),
            mode(metadata("codex"), permissionMode = "read-only",
                overrides = overrides("""{"codex":{"permissionMode":"auto","modelMode":"gpt-5.6-terra","effortLevel":"high"}}""")),
        )
    }

    @Test
    fun aCustomCodexModelPassesThrough() {
        assertEquals(meta("auto", "my-workspace-model", "medium"), mode(metadata("codex"), modelMode = "my-workspace-model"))
        assertEquals(meta("auto", "my-workspace-model", "medium"), mode(metadata("codex"), overrides = overrides("""{"codex":{"modelMode":"my-workspace-model"}}""")))
    }

    @Test
    fun claudeModelPicks() {
        // An explicit default is a reset: model null on the wire.
        assertEquals(MessageModeMeta(model = Present(null)), mode(metadata("claude"), modelMode = "default"))
        // With no pick, the model the chip shows always goes out: left out,
        // Claude Code would run its own account default under that chip.
        assertEquals(meta(model = "claude-opus-5-5"), mode(metadata("claude", "1.2.7"), overrides = overrides("{}")))
        assertEquals(meta(model = "claude-opus-5"), mode(metadata(null, "1.2.5")))
        // The model the CLI reports, as it reports it: the same model, so a no-op for the running session.
        assertEquals(meta(model = "claude-sonnet-5-5"), mode(metadata("claude", "1.2.7", currentModelCode = "claude-sonnet-5-5")))
        assertEquals(meta(model = "claude-opus-5[1m]"), mode(metadata("claude", currentModelCode = "claude-opus-5[1m]")))
        // Other harnesses that send nothing by default still send nothing.
        assertEquals(MessageModeMeta(), mode(metadata("gemini")))
        assertEquals(MessageModeMeta(), mode(metadata("openclaw")))
        assertEquals(meta(model = "claude-sonnet-5-5[1m]"), mode(metadata("claude"), modelMode = "claude-sonnet-5-5[1m]"))
        assertEquals(meta(model = "claude-opus-5"), mode(metadata("claude"), overrides = overrides("""{"claude":{"modelMode":"claude-opus-5[1m]"}}""")))
    }

    @Test
    fun happyAgentSendsItsModeCodeAndQualifiedModel() {
        assertEquals(
            MessageModeMeta(
                permissionMode = "auto", model = Present("shared-model"), modelProviderId = "claude", effort = Present("max"),
            ),
            mode(rig, "auto", "claude:shared-model", "max"),
        )
        // An effort the new model does not offer falls back to the session's.
        assertEquals(Present("high"), mode(rig, modelMode = "claude:shared-model", effortLevel = "medium").effort)
    }


    private fun pi(models: String? = null, operatingModes: String? = null, version: String? = "0.1.0"): SessionMetadata = SessionMetadata.parse(buildJsonObject {
        put("path", "/repo")
        put("host", "mac")
        put("flavor", "pi")
        version?.let { put("version", it) }
        models?.let { put("models", HappyJson.parseToJsonElement(it)) }
        operatingModes?.let { put("operatingModes", HappyJson.parseToJsonElement(it)) }
    })!!

    private val claudeOverrides = overrides(
        """{"claude":{"permissionMode":"auto","modelMode":"claude-haiku-5-5","effortLevel":"max"}}""",
    )

    @Test
    fun aPiSessionSendsPlainMessages() {
        for (version in listOf("0.1.0", "0.10.0", null, "nonsense")) {
            assertEquals(MessageModeMeta(), mode(pi(version = version), overrides = claudeOverrides))
            // Picks made for another harness, or outside any catalog, never go out, and never throw.
            assertEquals(MessageModeMeta(), mode(pi(version = version), "auto", "claude-opus-5-5", "high", claudeOverrides))
        }
    }

    @Test
    fun aPiSessionSendsOnlyPicksFromItsOwnCatalogs() {
        val models = """[{"code":"m1","value":"Model one"}]"""
        val modes = """[{"code":"plan","value":"Plan"},{"code":"auto","value":"Auto"}]"""
        assertEquals(meta(model = "m1"), mode(pi(models = models), "plan", "m1", "high", claudeOverrides))
        assertEquals(meta(permissionMode = "plan"), mode(pi(operatingModes = modes), "plan", "m1", "high", claudeOverrides))
        assertEquals(
            meta(permissionMode = "auto", model = "m1"),
            mode(pi(models = models, operatingModes = modes), "auto", "m1", "high", claudeOverrides),
        )
        assertEquals(MessageModeMeta(), mode(pi(models = models, operatingModes = modes), "yolo", "other"))
    }

    @Test
    fun otherFlavorsAreUnchanged() {
        assertThrows(UnsupportedPermissionModeException::class.java) { mode(metadata("claude", "1.2.0"), "auto") }
        assertEquals(meta(permissionMode = "auto", model = "claude-haiku-5-5", effort = "max"), mode(metadata("claude", "1.3.0"), overrides = claudeOverrides))
    }

    /** A pi session's catalogs as pi-happy publishes them: models with their own thinking levels, and the session's current ones. */
    private fun piThinking(
        models: String = """[{"code":"m1","value":"M1","thinkingLevels":["off","low","high"],"defaultThinkingLevel":"low"},{"code":"m2","value":"M2","thinkingLevels":["low","medium","xhigh"],"defaultThinkingLevel":"medium"},{"code":"m3","value":"M3"}]""",
        thoughtLevels: String? = """[{"code":"off","value":"Off"},{"code":"minimal","value":"Minimal"},{"code":"max","value":"Max"}]""",
        currentModelCode: String? = "m1",
        currentThoughtLevelCode: String? = "off",
    ): SessionMetadata = SessionMetadata.parse(buildJsonObject {
        put("path", "/repo"); put("host", "mac"); put("flavor", "pi"); put("version", "0.1.0")
        put("models", HappyJson.parseToJsonElement(models))
        thoughtLevels?.let { put("thoughtLevels", HappyJson.parseToJsonElement(it)) }
        currentModelCode?.let { put("currentModelCode", it) }
        currentThoughtLevelCode?.let { put("currentThoughtLevelCode", it) }
    })!!

    @Test
    fun aPiSessionSendsAThinkingLevelOfTheModelItRunsOn() {
        // The picked model's own levels decide.
        assertEquals(meta(model = "m2", effort = "xhigh"), mode(piThinking(), modelMode = "m2", effortLevel = "xhigh", overrides = claudeOverrides))
        assertEquals(meta(model = "m2"), mode(piThinking(), modelMode = "m2", effortLevel = "high"))
        // No model pick: the session's current model's levels.
        assertEquals(meta(effort = "off"), mode(piThinking(), effortLevel = "off"))
        assertEquals(MessageModeMeta(), mode(piThinking(), effortLevel = "xhigh"))
        // A model that publishes none leans on the session's thoughtLevels.
        assertEquals(meta(model = "m3", effort = "minimal"), mode(piThinking(), modelMode = "m3", effortLevel = "minimal"))
        assertEquals(meta(model = "m3"), mode(piThinking(thoughtLevels = null, currentThoughtLevelCode = null), modelMode = "m3", effortLevel = "minimal"))
        // Another harness's or an unknown level never goes out; neither does a pick without any level list.
        assertEquals(meta(model = "m1"), mode(piThinking(), modelMode = "m1", effortLevel = "ultra"))
        assertEquals(MessageModeMeta(), mode(pi(), effortLevel = "high"))
        // Nothing is sent that was not picked: the session's current level is not a pick.
        assertEquals(MessageModeMeta(), mode(piThinking()))
    }

    @Test
    fun aPiModelWithEmptyThinkingLevelsSendsNoEffortWhateverTheSessionOffers() {
        val metadata = piThinking(models = """[{"code":"m1","value":"M1","thinkingLevels":[]},{"code":"m3","value":"M3"}]""")
        assertEquals(meta(model = "m1"), mode(metadata, modelMode = "m1", effortLevel = "off"))
        assertEquals(MessageModeMeta(), mode(metadata, effortLevel = "off"))
        // A model that publishes no list at all still leans on the session's.
        assertEquals(meta(model = "m3", effort = "off"), mode(metadata, modelMode = "m3", effortLevel = "off"))
    }
}
