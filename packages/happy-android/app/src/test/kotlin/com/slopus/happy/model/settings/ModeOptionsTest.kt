package com.slopus.happy.model.settings

import com.slopus.happy.R
import com.slopus.happy.model.SessionMetadata
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * happy-app components/modelModeOptions.ts: the hardcoded catalogs, in
 * order, with Happy's one-word mode names and agentInput.* descriptions;
 * includeConfiguredModel appending a saved model the list lacks; per-model
 * effort levels.
 */
class ModeOptionsTest {
    private val translate: (Int) -> String = { id -> "string:$id" }

    @Test
    fun permissionModesPerHarness() {
        val claude = ModeOptions.permissionModes("claude", translate)
        assertEquals(listOf("auto", "acceptEdits", "plan", "bypassPermissions", "default"), claude.map { it.key })
        assertEquals(listOf("Auto", "Edits", "Plan", "Yolo", "Default"), claude.map { it.name })
        assertEquals("string:${R.string.agent_input_permission_mode_plan}", claude[2].description)
        assertEquals(AgentDefaults.CLI_VERSION_WITH_AUTO, claude[0].sinceCliVersion)
        assertNull(claude[1].sinceCliVersion)

        val codex = ModeOptions.permissionModes("codex", translate)
        assertEquals(listOf("auto", "safe-yolo", "read-only", "yolo", "default"), codex.map { it.key })
        assertEquals(listOf("Auto", "Workspace", "Read", "Yolo", "Default"), codex.map { it.name })
        assertEquals("string:${R.string.agent_input_codex_permission_mode_safe_yolo_description}", codex[1].description)

        assertEquals(listOf("yolo", "default"), ModeOptions.permissionModes("gemini", translate).map { it.key })
        assertEquals(listOf("bypassPermissions", "default"), ModeOptions.permissionModes("openclaw", translate).map { it.key })
        // agy's sandboxed default leads.
        val agy = ModeOptions.permissionModes("agy", translate)
        assertEquals(listOf("default", "bypassPermissions"), agy.map { it.key })
        assertEquals("string:${R.string.agent_input_permission_mode_agy_default}", agy[0].description)
        // An unknown flavor gets Claude's.
        assertEquals(claude, ModeOptions.permissionModes(null, translate))
    }

    @Test
    fun modelModesPerHarness() {
        assertEquals(
            listOf("claude-fable-5-2", "claude-fable-5-1", "claude-fable-5", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-haiku-5-5"),
            ModeOptions.modelModes("claude").map { it.key },
        )
        assertEquals("1M context", ModeOptions.modelModes("claude")[0].description)
        assertEquals(AgentDefaults.CLI_VERSION_WITH_FABLE_5_2, ModeOptions.modelModes("claude")[0].sinceCliVersion)
        assertTrue(ModeOptions.modelModes("claude").drop(1).all { it.sinceCliVersion == null })
        assertEquals(
            listOf(
                "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-luna",
                "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
            ),
            ModeOptions.modelModes("codex").map { it.key },
        )
        assertEquals("most capable", ModeOptions.modelModes("codex")[0].description)
        assertNull("GPT-6 Astra is no longer the most capable", ModeOptions.modelModes("codex")[2].description)
        assertEquals(6, ModeOptions.modelModes("gemini").size)
        assertEquals(listOf("default"), ModeOptions.modelModes("openclaw").map { it.key })
        assertEquals("Gemini 4 Neon", ModeOptions.modelModes("agy")[0].name)
    }

    @Test
    fun includeConfiguredModelAppendsSavedModels() {
        val codex = ModeOptions.modelModes("codex")
        assertEquals(ModeOption("my-model", "my-model", "custom model"), ModeOptions.includeConfiguredModel("codex", codex, "my-model").last())
        assertEquals(codex, ModeOptions.includeConfiguredModel("codex", codex, "gpt-6-sol"))
        assertEquals(codex, ModeOptions.includeConfiguredModel("codex", codex, "default"))
        assertEquals(codex, ModeOptions.includeConfiguredModel("codex", codex, null))

        val claude = ModeOptions.modelModes("claude")
        assertEquals(ModeOption("claude-sonnet-5", "Sonnet 5", "saved model"), ModeOptions.includeConfiguredModel("claude", claude, "claude-sonnet-5").last())
        // A saved [1m] key is its 1M-native row.
        assertEquals(claude, ModeOptions.includeConfiguredModel("claude", claude, "claude-opus-5-5[1m]"))

        val agy = ModeOptions.modelModes("agy")
        assertEquals(ModeOption("Other", "Other", "saved model"), ModeOptions.includeConfiguredModel("agy", agy, "Other").last())

        val gemini = ModeOptions.modelModes("gemini")
        assertEquals(gemini, ModeOptions.includeConfiguredModel("gemini", gemini, "gemini-1"))
    }

    @Test
    fun fable52OnlyForACliThatRunsIt() {
        val claude = ModeOptions.modelModes("claude")
        assertFalse(ModeOptions.filterModelModesForCli(claude, "1.2.6").any { it.key == "claude-fable-5-2" })
        assertFalse(ModeOptions.filterModelModesForCli(claude, "garbage").any { it.key == "claude-fable-5-2" })
        assertEquals(claude, ModeOptions.filterModelModesForCli(claude, "1.2.7-beta.0"))
        assertEquals("an unknown CLI is not gated", claude, ModeOptions.filterModelModesForCli(claude, null))
        assertEquals("a saved pick stays", claude, ModeOptions.filterModelModesForCli(claude, "1.2.6", keeping = "claude-fable-5-2"))
    }

    @Test
    fun effortLevelsPerModel() {
        assertEquals("xHigh", ModeOptions.effortDisplayName("xhigh"))
        assertEquals("Ultra", ModeOptions.effortDisplayName("ultra"))

        assertEquals(listOf("Low", "Medium", "High", "xHigh", "Max"), ModeOptions.effortLevelsForModel("claude", "claude-haiku-5-5").map { it.name })
        assertEquals(listOf("low", "medium", "high", "xhigh", "max", "ultra"), ModeOptions.effortLevelsForModel("codex", "gpt-6.2-astra").map { it.key })
        assertEquals(listOf("low", "medium", "high", "xhigh", "max", "ultra"), ModeOptions.effortLevelsForModel("codex", "gpt-6.2-sol").map { it.key })
        assertEquals(listOf("low", "medium", "high", "xhigh", "max", "ultra"), ModeOptions.effortLevelsForModel("codex", "gpt-6.1-sol").map { it.key })
        assertEquals(listOf("low", "medium", "high", "xhigh", "max", "ultra"), ModeOptions.effortLevelsForModel("codex", "gpt-6.1-terra").map { it.key })
        assertEquals(listOf("low", "medium", "high", "xhigh", "max"), ModeOptions.effortLevelsForModel("codex", "gpt-6-luna").map { it.key })
        assertEquals(listOf("low", "medium", "high", "xhigh"), ModeOptions.effortLevelsForModel("codex", "my-model").map { it.key })
        assertEquals(listOf("low", "medium", "high", "xhigh"), ModeOptions.effortLevelsForModel("agy", "Gemini 4 Neon").map { it.key })
        assertEquals(listOf("low", "medium", "high"), ModeOptions.effortLevelsForModel("agy", "Gemini 4 Carbon").map { it.key })
        assertEquals(listOf("low", "medium", "high"), ModeOptions.effortLevelsForModel("agy", "Gemini 4 Argon").map { it.key })
        assertEquals(listOf("low", "medium", "high", "xhigh"), ModeOptions.effortLevelsForModel("agy", "Gemini 4 Hydrogen").map { it.key })
        assertEquals(listOf("low", "medium", "high"), ModeOptions.effortLevelsForModel("agy", "Gemini 3.8 Flash").map { it.key })
        assertEquals(emptyList<ModeOption>(), ModeOptions.effortLevelsForModel("agy", "Orchestrator (Neon)"))
        assertEquals(emptyList<ModeOption>(), ModeOptions.effortLevelsForModel("agy", "Orchestrator (Carbon)"))
        assertEquals(emptyList<ModeOption>(), ModeOptions.effortLevelsForModel("agy", "GPT-OSS 120B (Medium)"))
        assertEquals(emptyList<ModeOption>(), ModeOptions.effortLevelsForModel("gemini", "gemini-2.5-pro"))
    }


    private fun pi(extra: JsonObjectBuilder.() -> Unit = {}) =
        requireNotNull(
            SessionMetadata.parse(
                buildJsonObject {
                    put("path", "/repo"); put("host", "h"); put("flavor", "pi"); put("version", "0.1.0"); extra()
                },
            ),
        )

    private fun JsonObjectBuilder.putJson(key: String, json: String) = put(key, Json.parseToJsonElement(json))

    @Test
    fun piListsOnlyWhatItPublishesAndEachCatalogOnItsOwn() {
        val bare = pi()
        assertTrue(ModeOptions.availablePermissionModes("pi", bare, translate).isEmpty())
        assertTrue(ModeOptions.availableModels("pi", bare, translate).isEmpty())
        // A saved or selected key does not conjure a Claude row.
        assertTrue(ModeOptions.availableModels("pi", bare, translate, "claude-opus-5-5").isEmpty())

        val modelsOnly = pi { putJson("models", """[{"code":"m1","value":"Model one"}]""") }
        assertEquals(listOf("m1"), ModeOptions.availableModels("pi", modelsOnly, translate).map { it.key })
        assertTrue(ModeOptions.availablePermissionModes("pi", modelsOnly, translate).isEmpty())

        val modesOnly = pi { putJson("operatingModes", """[{"code":"plan","value":"plan"},{"code":"x","value":"Default"}]""") }
        assertEquals(listOf("plan", "x"), ModeOptions.availablePermissionModes("pi", modesOnly, translate).map { it.key })
        assertTrue(ModeOptions.availableModels("pi", modesOnly, translate).isEmpty())
        // No CLI-version filter: 0.1.0 is the extension's version.
        val auto = pi { putJson("operatingModes", """[{"code":"auto","value":"Auto"}]""") }
        assertEquals(listOf("auto"), ModeOptions.availablePermissionModes("pi", auto, translate).map { it.key })
        assertTrue(ModeOptions.effortLevelsForModel("pi", "m1", modelsOnly).isEmpty())
    }

    @Test
    fun piThinkingLevelsComeFromTheModelThenTheSessionAndNeverClaude() {
        val metadata = pi {
            putJson("models", """[{"code":"m1","value":"M1","thinkingLevels":["off","minimal","low","medium","high","xhigh","max"],"defaultThinkingLevel":"medium"},{"code":"m2","value":"M2"}]""")
            putJson("thoughtLevels", """[{"code":"off","value":"Off"},{"code":"high","value":"High"}]""")
        }
        assertEquals(listOf("off", "minimal", "low", "medium", "high", "xhigh", "max"), ModeOptions.effortLevelsForModel("pi", "m1", metadata).map { it.key })
        assertEquals(
            listOf("Off", "Minimal", "Low", "Medium", "High", "xHigh", "Max"),
            ModeOptions.effortLevelsForModel("pi", "m1", metadata).map { it.name },
        )
        assertEquals(listOf("off", "high"), ModeOptions.effortLevelsForModel("pi", "m2", metadata).map { it.key })
        assertEquals(listOf("off", "high"), ModeOptions.effortLevelsForModel("pi", null, metadata).map { it.key })
        // The published default rides on the model row, so a model change can reset to it.
        assertEquals("medium", ModeOptions.availableModels("pi", metadata, translate).first { it.key == "m1" }.defaultThinkingLevel)
        // Without any level list, none; the flavor alone (no session) gives Claude's none for pi too.
        assertTrue(ModeOptions.effortLevelsForModel("pi", "m1", pi { putJson("models", """[{"code":"m1","value":"M1"}]""") }).isEmpty())
        assertTrue(ModeOptions.effortLevelsForModel("pi", "m1").isEmpty())
    }

    /** `thinkingLevels: []` is the model saying it has no levels; only an absent list leans on the session's. */
    @Test
    fun anEmptyPiThinkingLevelsListMeansNoLevels() {
        val metadata = pi {
            putJson("models", """[{"code":"m1","value":"M1","thinkingLevels":[]},{"code":"m3","value":"M3"}]""")
            putJson("thoughtLevels", """[{"code":"off","value":"Off"},{"code":"high","value":"High"}]""")
        }
        assertTrue(ModeOptions.effortLevelsForModel("pi", "m1", metadata).isEmpty())
        assertEquals(listOf("off", "high"), ModeOptions.effortLevelsForModel("pi", "m3", metadata).map { it.key })
    }

    private fun published(flavor: String): SessionMetadata = requireNotNull(
        SessionMetadata.parse(
            buildJsonObject {
                put("path", "/repo"); put("host", "h"); put("flavor", flavor); put("version", "0.1.0")
                putJson("models", """[{"code":"m1","value":"M1","defaultThinkingLevel":"high"}]""")
            },
        ),
    )

    /** Only pi's published models carry a default thinking level; every other flavor's rows are as before it existed. */
    @Test
    fun onlyPiModelsCarryTheirPublishedDefaultThinkingLevel() {
        assertEquals("high", ModeOptions.availableModels("pi", published("pi"), translate).single().defaultThinkingLevel)
        for (flavor in listOf("claude", "codex", "agy")) {
            val models = ModeOptions.availableModels(flavor, published(flavor), translate)
            assertTrue(flavor, models.isNotEmpty() && models.all { it.defaultThinkingLevel == null })
        }
    }
}
