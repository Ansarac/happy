package com.slopus.happy.chat

import com.slopus.happy.R
import com.slopus.happy.model.SessionMetadata
import com.slopus.happy.model.settings.ModeOption
import com.slopus.happy.model.settings.ModeOptions
import com.slopus.happy.model.settings.AgentDefaultOverrides
import com.slopus.happy.sync.AgentModeField
import com.slopus.happy.sync.MessageMetaResolver
import com.slopus.happy.sync.Present
import com.slopus.happy.sync.ComposerMirror
import com.slopus.happy.sync.SessionComposerTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Ports modelModeOptions.test.ts and useComposerModes' resolution order. */
class ComposerModesTest {
    private val translate: (Int) -> String = { "tr:$it" }

    private val rigJson = Json.parseToJsonElement(SessionComposerTest.RIG_METADATA_FIXTURE).jsonObject
    private fun rig(change: (MutableMap<String, kotlinx.serialization.json.JsonElement>) -> Unit = {}): SessionMetadata {
        val map = rigJson.toMutableMap()
        change(map)
        return requireNotNull(SessionMetadata.parse(JsonObject(map)))
    }

    private fun plain(flavor: String, extra: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit = {}): SessionMetadata =
        requireNotNull(SessionMetadata.parse(buildJsonObject {
            put("path", "/repo"); put("host", "h"); put("flavor", flavor); extra()
        }))

    @Test
    fun rigSessionsListTheirOwnModelsAndRankedModes() {
        val models = ModeOptions.availableModels("codex", rig(), translate)
        assertEquals(
            listOf(
                Triple("codex:shared-model", "GPT Shared", "OpenAI Codex"),
                Triple("claude:shared-model", "Claude Shared", "Anthropic Claude"),
            ),
            models.map { Triple(it.key, it.name, it.providerName) },
        )
        val modes = ModeOptions.availablePermissionModes("codex", rig(), translate)
        assertEquals(
            listOf("auto" to "safe-yolo", "full_access" to "yolo"),
            modes.map { it.key to it.semanticKind },
        )
    }

    /** An older computer still lists Read only and Workspace write and may be on one: neither is offered, and it reads as Auto. */
    @Test
    fun aRigSessionsRetiredPermissionModesAreNotOfferedAndReadAsAuto() {
        val retired = buildJsonObject { put("code", "read_only"); put("value", "Read only"); put("kind", "read-only") }
        val write = buildJsonObject { put("code", "workspace_write"); put("value", "Workspace write"); put("kind", "default") }
        val metadata = rig {
            it["operatingModes"] = JsonArray(rigJson["operatingModes"]!!.jsonArray + listOf(write, retired))
            it["currentOperatingModeCode"] = JsonPrimitive("read_only")
            it["permissionMode"] = JsonPrimitive("read_only")
        }
        assertEquals(listOf("auto", "full_access"), ModeOptions.availablePermissionModes("codex", metadata, translate).map { it.key })
        assertEquals("auto", ComposerModeResolver.resolve(metadata, ComposerMirror(), null, translate).permissionMode?.key)
        val picked = ComposerModeResolver.resolve(metadata, ComposerMirror(permissionMode = "workspace_write"), null, translate)
        assertEquals("auto", picked.permissionMode?.key)
        assertEquals(listOf("auto", "full_access"), picked.availableModes.map { it.key })
    }

    @Test
    fun astraLeadsItsProviderAndMissingModelsAreDisabledRows() {
        val base = rigJson["models"]!!.jsonArray
        val sol = JsonObject(base[0].jsonObject + mapOf("id" to JsonPrimitive("openai/gpt-5.6-sol"), "name" to JsonPrimitive("GPT-5.6 Sol")))
        val astra = JsonObject(base[0].jsonObject + mapOf("id" to JsonPrimitive("openai/gpt-6-astra"), "name" to JsonPrimitive("GPT-6 Astra")))
        val metadata = rig { it["models"] = JsonArray(listOf(sol, base[1], astra)); it["currentModelCode"] = JsonPrimitive("openai/gpt-5.6-sol") }
        assertEquals(
            listOf("codex:openai/gpt-6-astra", "codex:openai/gpt-5.6-sol", "claude:shared-model"),
            ModeOptions.availableModels("codex", metadata, translate).map { it.key },
        )

        val missing = rig {
            it["currentModelProviderId"] = JsonPrimitive("custom-provider")
            it["currentModelCode"] = JsonPrimitive("temporarily-missing")
            it.remove("model")
        }
        val last = ModeOptions.availableModels("codex", missing, translate, selectedKey = "other:local").takeLast(2)
        assertEquals(listOf("custom-provider:temporarily-missing", "other:local"), last.map { it.key })
        assertTrue(last.all { it.disabled })
        assertEquals(translate(R.string.model_desc_unavailable).format("other"), last[1].description)
    }

    @Test
    fun anUnknownCurrentRigModeLeadsDisabled() {
        val modes = ModeOptions.availablePermissionModes("codex", rig(), translate, selectedKey = "plan_only")
        assertEquals("plan_only", modes.first().key)
        assertTrue(modes.first().disabled)
        assertEquals(translate(R.string.mode_unavailable_in_catalog), modes.first().description)
    }

    @Test
    fun hardcodedListsDropModesTheCliCannotParse() {
        val old = ModeOptions.availablePermissionModes("claude", plain("claude") { put("version", "0.1.0") }, translate)
        assertFalse(old.any { it.key == "auto" })
        val unknown = ModeOptions.availablePermissionModes("claude", plain("claude"), translate)
        assertEquals("auto", unknown.first().key)
        val mangled = ModeOptions.availablePermissionModes("codex", plain("codex") { put("version", "nonsense") }, translate)
        assertFalse(mangled.any { it.key == "auto" })
    }

    @Test
    fun publishedCatalogsAreHackedAndRanked() {
        val metadata = plain("opencode") {
            put("operatingModes", Json.parseToJsonElement("""[{"code":"build","value":"build, build"},{"code":"plan","value":"plan/plan"},{"code":"x","value":"Default"}]"""))
        }
        val modes = ModeOptions.availablePermissionModes("opencode", metadata, translate)
        assertEquals(listOf("Plan", "Build", "Default"), modes.map { it.name })
        assertEquals("Workspace", ModeOptions.permissionModeShortLabel(ModeOption("w", "Workspace write")))
        assertNull(ModeOptions.permissionModeShortLabel(null))
    }

    @Test
    fun codexMetadataModelsGetADefaultRow() {
        val metadata = plain("codex") { put("models", Json.parseToJsonElement("""[{"code":"m1","value":"Model one"}]""")) }
        assertEquals(listOf("default", "m1"), ModeOptions.availableModels("codex", metadata, translate).map { it.key })
        // No published models: the hardcoded list keeps a custom pick.
        val hardcoded = ModeOptions.availableModels("codex", plain("codex"), translate, selectedKey = "my-model")
        assertEquals("my-model", hardcoded.last().key)
    }

    @Test
    fun aSessionsCliGatesFable52() {
        fun keys(version: String?, selected: String? = null) =
            ModeOptions.availableModels("claude", plain("claude") { version?.let { put("version", it) } }, translate, selected).map { it.key }
        assertFalse("claude-fable-5-2" in keys("1.2.6"))
        assertEquals(6, keys("1.2.6").size)
        assertEquals("claude-fable-5-2", keys("1.2.7-beta.0").first())
        assertEquals("claude-fable-5-2", keys(null).first())
        // A saved pick keeps its own row on an older CLI.
        val saved = ModeOptions.availableModels("claude", plain("claude") { put("version", "1.2.6") }, translate, "claude-fable-5-2")
        assertEquals(ModeOptions.modelModes("claude", translate).filter { it.key != "claude-opus-5-6" && it.key != "claude-sonnet-5-6" }, saved)
    }

    @Test
    fun groupsKeepFirstSeenProviderOrder() {
        val groups = ModeOptions.groupModelsByProvider(
            listOf(
                ModeOption("codex:sol", "Sol", providerId = "codex", providerName = "OpenAI Codex"),
                ModeOption("claude:opus", "Opus", providerId = "claude", providerName = "Anthropic Claude"),
                ModeOption("codex:terra", "Terra", providerId = "codex", providerName = "OpenAI Codex"),
                ModeOption("bare", "Bare"),
            ),
        )
        assertEquals(listOf("codex", "claude", "__models__"), groups.map { it.key })
        assertEquals(listOf("codex:sol", "codex:terra"), groups[0].models.map { it.key })
        assertNull(groups[2].title)
    }

    @Test
    fun theSessionsPickWinsThenWhatTheAgentReports() {
        val reported = ComposerModeResolver.resolve(rig(), ComposerMirror(), null, translate)
        assertEquals("auto", reported.permissionMode?.key)
        assertEquals("codex:shared-model", reported.modelMode?.key)
        assertEquals(listOf("low", "medium", "high"), reported.availableEffortLevels.map { it.key })
        assertEquals("high", reported.effortLevel?.key)
        assertTrue(reported.canChangeModel && reported.canChangePermission && reported.canChangeEffort)

        val picked = ComposerModeResolver.resolve(
            rig(),
            ComposerMirror(permissionMode = "full_access", modelMode = "claude:shared-model", effortLevel = "max"),
            null,
            translate,
        )
        assertEquals("full_access", picked.permissionMode?.key)
        assertEquals("claude:shared-model", picked.modelMode?.key)
        assertEquals(listOf("low", "high", "max"), picked.availableEffortLevels.map { it.key })
        assertEquals("max", picked.effortLevel?.key)
    }

    @Test
    fun aPlainSessionFallsBackToTheAgentDefaults() {
        val modes = ComposerModeResolver.resolve(plain("claude"), ComposerMirror(), null, translate)
        assertEquals(ModeOptions.availablePermissionModes("claude", plain("claude"), translate), modes.availableModes)
        // Claude's code defaults name a row in each list.
        assertTrue(modes.permissionMode != null)
        assertTrue(modes.modelMode != null)
        assertEquals(listOf("low", "medium", "high", "xhigh", "max"), modes.availableEffortLevels.map { it.key })
    }

    /**
     * A Claude session started from the terminal has no pick. Its chip names
     * the model its next message sends.
     */
    @Test
    fun aClaudeSessionsChipNamesTheModelItsNextMessageRuns() {
        fun claude(reported: String?) = plain("claude") {
            put("version", "1.2.7")
            reported?.let { put("currentModelCode", it) }
        }
        fun check(metadata: SessionMetadata, mirror: ComposerMirror, overrides: AgentDefaultOverrides?, chip: String, sent: String?) {
            assertEquals(chip, ComposerModeResolver.resolve(metadata, mirror, overrides, translate).modelMode?.key)
            assertEquals(sent, MessageMetaResolver.mode(metadata, mirror, overrides).model?.value)
        }
        val haiku = AgentDefaultOverrides.parse(Json.parseToJsonElement("""{"claude":{"modelMode":"claude-haiku-5-5"}}"""))

        // Nothing reported yet: the chip's default goes out with the message, or Claude Code would pick its own.
        check(claude(null), ComposerMirror(), null, chip = "claude-opus-5-5", sent = "claude-opus-5-5")
        // The CLI reports what it runs: the chip shows that and the message sends it.
        check(claude("claude-sonnet-5-5"), ComposerMirror(), null, chip = "claude-sonnet-5-5", sent = "claude-sonnet-5-5")
        // A reported [1m] model shows the row that runs it and is sent as reported.
        check(claude("claude-opus-5[1m]"), ComposerMirror(), null, chip = "claude-opus-5", sent = "claude-opus-5[1m]")
        // A model Claude was configured with that the list lacks gets its own row.
        check(claude("opusplan"), ComposerMirror(), null, chip = "opusplan", sent = "opusplan")
        // The user's default and the session's pick are sent, so they win.
        check(claude("claude-sonnet-5-5"), ComposerMirror(), haiku, chip = "claude-haiku-5-5", sent = "claude-haiku-5-5")
        check(claude("claude-sonnet-5-5"), ComposerMirror(modelMode = "claude-fable-5-2"), haiku, chip = "claude-fable-5-2", sent = "claude-fable-5-2")
    }

    @Test
    fun claudesOwnDefaultAliasIsShownAndSentAsItself() {
        val session = plain("claude") { put("version", "1.2.7"); put("currentModelCode", "default") }
        // Started with `happy --model default`: the chip has a row for it, and messages
        // and resume keep `--model default` rather than dropping the model.
        val chip = ComposerModeResolver.resolve(session, ComposerMirror(), null, translate).modelMode
        assertEquals("default" to translate(R.string.model_default), chip?.key to chip?.name)
        assertEquals(Present("default"), MessageMetaResolver.mode(session, ComposerMirror(), null).model)

        // The app's own `default` pick is its reset: still sent as null.
        assertEquals(Present(null), MessageMetaResolver.mode(session, ComposerMirror(modelMode = "default"), null).model)
    }

    @Test
    fun otherHarnessesKeepTheirDefaultsAheadOfWhatTheyReport() {
        val agy = plain("agy") { put("version", "1.2.7"); put("currentModelCode", "Gemini 4 Neon") }
        assertEquals("Gemini 4 Hydrogen", ComposerModeResolver.resolve(agy, ComposerMirror(), null, translate).modelMode?.key)
        assertEquals("Gemini 4 Hydrogen", MessageMetaResolver.mode(agy, ComposerMirror(), null).model?.value)
    }

    @Test
    fun aLockedRigSessionCannotChangeItsModel() {
        val locked = rig {
            it["session"] = Json.parseToJsonElement("""{"status":"running","permissionMode":"auto","modelLocked":true,"serviceTier":"fast"}""")
        }
        val modes = ComposerModeResolver.resolve(locked, ComposerMirror(), null, translate)
        assertFalse(modes.canChangeModel)
        assertTrue(modes.canChangeEffort)
    }

    @Test
    fun aModelWithoutTheEffortPickResetsItToItsDefault() {
        val claude = ModeOption("claude:shared-model", "Claude Shared", defaultThinkingLevel = "max")
        assertEquals(
            mapOf(AgentModeField.MODEL_MODE to "claude:shared-model", AgentModeField.EFFORT_LEVEL to "max"),
            ComposerModeResolver.patch(AgentModeField.MODEL_MODE, claude, rig(), ComposerMirror(effortLevel = "medium")),
        )
        assertEquals(
            mapOf(AgentModeField.MODEL_MODE to "claude:shared-model"),
            ComposerModeResolver.patch(AgentModeField.MODEL_MODE, claude, rig(), ComposerMirror(effortLevel = "high")),
        )
        assertEquals(
            mapOf(AgentModeField.MODEL_MODE to "claude:shared-model"),
            ComposerModeResolver.patch(AgentModeField.MODEL_MODE, claude, rig(), ComposerMirror()),
        )
        assertEquals(
            mapOf(AgentModeField.EFFORT_LEVEL to "low"),
            ComposerModeResolver.patch(AgentModeField.EFFORT_LEVEL, ModeOption("low", "Low"), rig(), ComposerMirror()),
        )
    }


    private fun pi(extra: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit = {}) = plain("pi") { put("version", "0.1.0"); extra() }

    private val claudeOverrides = AgentDefaultOverrides.parse(
        Json.parseToJsonElement("""{"claude":{"permissionMode":"auto","modelMode":"claude-haiku-5-5","effortLevel":"max"}}"""),
    )

    @Test
    fun aPiSessionWithNoCatalogsOffersNoPickers() {
        val modes = ComposerModeResolver.resolve(pi(), ComposerMirror(), claudeOverrides, translate)
        assertEquals(ComposerModes(), modes)
        assertFalse(modes.canChangePermission || modes.canChangeModel || modes.canChangeEffort)
        // A stale Claude-looking pick in the mirror shows nothing either.
        val stale = ComposerModeResolver.resolve(pi(), ComposerMirror(permissionMode = "auto", modelMode = "claude-opus-5-5", effortLevel = "high"), claudeOverrides, translate)
        assertEquals(ComposerModes(), stale)
    }

    @Test
    fun aPiSessionGatesModelsAndModesIndependently() {
        val models = Json.parseToJsonElement("""[{"code":"m1","value":"Model one"},{"code":"m2","value":"Model two"}]""")
        val operating = Json.parseToJsonElement("""[{"code":"plan","value":"Plan"},{"code":"edit","value":"Edit"}]""")

        val modelsOnly = ComposerModeResolver.resolve(pi { put("models", models); put("currentModelCode", "m2") }, ComposerMirror(), claudeOverrides, translate)
        assertTrue(modelsOnly.canChangeModel)
        assertFalse(modelsOnly.canChangePermission)
        assertTrue(modelsOnly.availableModes.isEmpty())
        assertEquals("m2", modelsOnly.modelMode?.key)
        assertTrue(modelsOnly.availableEffortLevels.isEmpty() && !modelsOnly.canChangeEffort)

        val modesOnly = ComposerModeResolver.resolve(
            pi { put("operatingModes", operating); put("currentOperatingModeCode", "plan") }, ComposerMirror(permissionMode = "edit"), claudeOverrides, translate,
        )
        assertTrue(modesOnly.canChangePermission)
        assertFalse(modesOnly.canChangeModel)
        assertTrue(modesOnly.availableModels.isEmpty())
        assertEquals("edit", modesOnly.permissionMode?.key)
        assertEquals(listOf("plan", "edit"), modesOnly.availableModes.map { it.key }.sorted().reversed())
        // A pick outside the catalog is not shown.
        assertNull(ComposerModeResolver.resolve(pi { put("operatingModes", operating) }, ComposerMirror(permissionMode = "auto"), claudeOverrides, translate).permissionMode)
    }

    @Test
    fun otherFlavorsKeepTheirPickersWhenCatalogsAreEmpty() {
        for (flavor in listOf("claude", "codex", "gemini", "agy", "openclaw")) {
            val modes = ComposerModeResolver.resolve(plain(flavor), ComposerMirror(), null, translate)
            assertTrue(flavor, modes.canChangeModel && modes.canChangePermission && modes.canChangeEffort)
            assertTrue(flavor, modes.availableModels.isNotEmpty() && modes.availableModes.isNotEmpty())
        }
    }

    private fun piThinking(extra: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit = {}) = pi {
        put(
            "models",
            Json.parseToJsonElement(
                """[{"code":"m1","value":"M1","thinkingLevels":["off","low","high"],"defaultThinkingLevel":"low"},""" +
                    """{"code":"m2","value":"M2","thinkingLevels":["low","medium","xhigh","max"],"defaultThinkingLevel":"medium"},{"code":"m3","value":"M3"}]""",
            ),
        )
        put("thoughtLevels", Json.parseToJsonElement("""[{"code":"off","value":"Off"},{"code":"minimal","value":"Minimal"}]"""))
        put("currentModelCode", "m1")
        put("currentThoughtLevelCode", "off")
        extra()
    }

    @Test
    fun aPiSessionOffersTheSelectedModelsThinkingLevels() {
        val current = ComposerModeResolver.resolve(piThinking(), ComposerMirror(), claudeOverrides, translate)
        assertTrue(current.canChangeEffort)
        assertEquals(listOf("off", "low", "high"), current.availableEffortLevels.map { it.key })
        assertEquals(listOf("Off") + listOf(R.string.effort_low, R.string.effort_high).map(translate), current.availableEffortLevels.map { it.name })
        // The session's own level shows until something is picked.
        assertEquals("off", current.effortLevel?.key)

        val picked = ComposerModeResolver.resolve(piThinking(), ComposerMirror(modelMode = "m2", effortLevel = "xhigh"), claudeOverrides, translate)
        assertEquals(listOf("low", "medium", "xhigh", "max"), picked.availableEffortLevels.map { it.key })
        assertEquals(listOf(R.string.effort_low, R.string.effort_medium, R.string.effort_picker_xhigh, R.string.effort_picker_max).map(translate), picked.availableEffortLevels.map { it.name })
        assertEquals("xhigh", picked.effortLevel?.key)

        // A pick the model's levels lack is not shown; the session's level (when offered) is.
        val stale = ComposerModeResolver.resolve(piThinking(), ComposerMirror(modelMode = "m2", effortLevel = "off"), claudeOverrides, translate)
        assertNull(stale.effortLevel)

        // A model with no levels of its own uses the session's list.
        val bare = ComposerModeResolver.resolve(piThinking(), ComposerMirror(modelMode = "m3"), claudeOverrides, translate)
        assertEquals(listOf("off", "minimal"), bare.availableEffortLevels.map { it.key })
        assertEquals(translate(R.string.effort_minimal), bare.availableEffortLevels.last().name)
        assertEquals("off", bare.effortLevel?.key)

        // No levels anywhere: no picker, and none borrowed from Claude (whose overrides say max).
        val none = ComposerModeResolver.resolve(pi { put("models", Json.parseToJsonElement("""[{"code":"m1","value":"M1"}]""")) }, ComposerMirror(effortLevel = "max"), claudeOverrides, translate)
        assertTrue(none.availableEffortLevels.isEmpty())
        assertFalse(none.canChangeEffort)
        assertNull(none.effortLevel)
    }

    @Test
    fun aPiModelChangeKeepsALevelItOffersAndElseTakesTheModelsDefault() {
        val metadata = piThinking()
        val m2 = ModeOptions.availableModels("pi", metadata, translate).first { it.key == "m2" }
        assertEquals("medium", m2.defaultThinkingLevel)
        // "low" is on both: kept, nothing else written.
        assertEquals(mapOf(AgentModeField.MODEL_MODE to "m2"), ComposerModeResolver.patch(AgentModeField.MODEL_MODE, m2, metadata, ComposerMirror(effortLevel = "low")))
        // "high" is not on m2: reset to m2's default.
        assertEquals(
            mapOf(AgentModeField.MODEL_MODE to "m2", AgentModeField.EFFORT_LEVEL to "medium"),
            ComposerModeResolver.patch(AgentModeField.MODEL_MODE, m2, metadata, ComposerMirror(effortLevel = "high")),
        )
        // A model with no default clears the pick.
        val m3 = ModeOptions.availableModels("pi", metadata, translate).first { it.key == "m3" }
        assertEquals(
            mapOf(AgentModeField.MODEL_MODE to "m3", AgentModeField.EFFORT_LEVEL to null),
            ComposerModeResolver.patch(AgentModeField.MODEL_MODE, m3, piThinking { put("thoughtLevels", Json.parseToJsonElement("""[{"code":"off","value":"Off"}]""")) }, ComposerMirror(effortLevel = "high")),
        )
        // No effort pick: only the model.
        assertEquals(mapOf(AgentModeField.MODEL_MODE to "m2"), ComposerModeResolver.patch(AgentModeField.MODEL_MODE, m2, metadata, ComposerMirror()))
        assertEquals(mapOf(AgentModeField.EFFORT_LEVEL to "high"), ComposerModeResolver.patch(AgentModeField.EFFORT_LEVEL, ModeOption("high", "High"), metadata, ComposerMirror()))
    }

    @Test
    fun aPublishedCatalogShowsTheModelChipAndItsPicksAreTheSessionsOwn() {
        val modes = ComposerModeResolver.resolve(piThinking(), ComposerMirror(modelMode = "m2"), claudeOverrides, translate)
        assertTrue(modes.canChangeModel)
        assertEquals(listOf("m1", "m2", "m3"), modes.availableModels.map { it.key })
        assertEquals("M2", modes.modelMode?.name)
        // The same catalog resolves the same way for a message: the pick is sent as meta.model.
        assertEquals(Present("m2"), MessageMetaResolver.mode(piThinking(), ComposerMirror(modelMode = "m2"), claudeOverrides).model)
    }

    @Test
    fun aModelChangeWritesOnlyADefaultTheComposerOffersElseClearsTheEffort() {
        fun patch(flavor: String, model: ModeOption, effort: String, metadata: SessionMetadata = plain(flavor)) =
            ComposerModeResolver.patch(AgentModeField.MODEL_MODE, model, metadata, ComposerMirror(effortLevel = effort))
        // Codex: a default outside the hardcoded list is not written; the pick is cleared as before.
        assertEquals(
            mapOf(AgentModeField.MODEL_MODE to "gpt-6-luna", AgentModeField.EFFORT_LEVEL to null),
            patch("codex", ModeOption("gpt-6-luna", "Luna", defaultThinkingLevel = "ultra"), "ultra"),
        )
        // Agy likewise, and a model with no levels at all.
        assertEquals(
            mapOf(AgentModeField.MODEL_MODE to "Gemini 3.8 Flash", AgentModeField.EFFORT_LEVEL to null),
            patch("agy", ModeOption("Gemini 3.8 Flash", "Flash", defaultThinkingLevel = "xhigh"), "xhigh"),
        )
        // Codex: a default the model offers is written.
        assertEquals(
            mapOf(AgentModeField.MODEL_MODE to "gpt-6-luna", AgentModeField.EFFORT_LEVEL to "medium"),
            patch("codex", ModeOption("gpt-6-luna", "Luna", defaultThinkingLevel = "medium"), "ultra"),
        )
        // Pi: a default outside the model's thinkingLevels is not written; a valid one is.
        val metadata = piThinking()
        assertEquals(
            mapOf(AgentModeField.MODEL_MODE to "m2", AgentModeField.EFFORT_LEVEL to null),
            patch("pi", ModeOption("m2", "M2", defaultThinkingLevel = "off"), "high", metadata),
        )
        assertEquals(
            mapOf(AgentModeField.MODEL_MODE to "m2", AgentModeField.EFFORT_LEVEL to "medium"),
            patch("pi", ModeOption("m2", "M2", defaultThinkingLevel = "medium"), "high", metadata),
        )
    }

    @Test
    fun aPiModelWithEmptyThinkingLevelsOffersNoEffortEvenWithSessionLevels() {
        val metadata = piThinking {
            put("models", Json.parseToJsonElement("""[{"code":"m1","value":"M1","thinkingLevels":[],"defaultThinkingLevel":"low"}]"""))
        }
        val modes = ComposerModeResolver.resolve(metadata, ComposerMirror(effortLevel = "off"), claudeOverrides, translate)
        assertTrue(modes.availableEffortLevels.isEmpty())
        assertFalse(modes.canChangeEffort)
        assertNull(modes.effortLevel)
        // A switch to it clears the pick and writes no default.
        val m1 = ModeOptions.availableModels("pi", metadata, translate).single()
        assertEquals(
            mapOf(AgentModeField.MODEL_MODE to "m1", AgentModeField.EFFORT_LEVEL to null),
            ComposerModeResolver.patch(AgentModeField.MODEL_MODE, m1, metadata, ComposerMirror(effortLevel = "off")),
        )
    }
}
