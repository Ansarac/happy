package com.slopus.happy.model.settings

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** happy-app sync/agentDefaults.test.ts and utils/versionUtils.ts. */
class AgentDefaultsTest {
    private fun overrides(vararg agents: Pair<AgentKey, AgentDefaultOverride>) = AgentDefaultOverrides(agents.toMap())

    @Test
    fun autoIsTheCodeDefaultForClaudeAndCodex() {
        assertEquals("auto", AgentDefaults.codeDefaults("claude").permissionMode)
        assertEquals("auto", AgentDefaults.codeDefaults("codex").permissionMode)
    }

    @Test
    fun oldClisFallBackToDefault() {
        for (flavor in listOf("claude", "codex")) {
            assertEquals("default", AgentDefaults.codeDefaults(flavor, "1.2.0").permissionMode)
            assertEquals("default", AgentDefaults.resolve(AgentDefaultOverrides(), flavor, "1.2.1-beta.1").permissionMode)
            assertEquals("default", AgentDefaults.resolve(AgentDefaultOverrides(), flavor, "not-a-version").permissionMode)
            assertEquals("auto", AgentDefaults.resolve(AgentDefaultOverrides(), flavor, "1.2.1-beta.2").permissionMode)
            assertEquals("auto", AgentDefaults.resolve(AgentDefaultOverrides(), flavor, "1.3.0").permissionMode)
            assertEquals("auto", AgentDefaults.resolve(AgentDefaultOverrides(), flavor).permissionMode)
        }
    }

    @Test
    fun explicitOverridesAreNotRewritten() {
        assertEquals(
            "bypassPermissions",
            AgentDefaults.resolve(overrides(AgentKey.Claude to AgentDefaultOverride(permissionMode = "bypassPermissions")), "claude", "1.2.0").permissionMode,
        )
        assertEquals("yolo", AgentDefaults.resolve(overrides(AgentKey.Codex to AgentDefaultOverride(permissionMode = "yolo")), "codex", "1.2.0").permissionMode)
        assertEquals("auto", AgentDefaults.resolve(overrides(AgentKey.Claude to AgentDefaultOverride(permissionMode = "auto")), "claude", "1.2.0").permissionMode)
    }

    @Test
    fun claudeModelFollowsTheCliVersion() {
        for (version in listOf("1.2.6-beta.0", "1.2.6-beta.1", "1.2.6", "1.3.0")) {
            assertEquals(version, "claude-opus-5-5", AgentDefaults.codeDefaults("claude", version).modelMode)
        }
        for (version in listOf("1.2.5", "1.2.5-beta.2", "1.2.0", "not-a-version", null)) {
            assertEquals("$version", "claude-opus-5", AgentDefaults.resolve(AgentDefaultOverrides(), "claude", version).modelMode)
        }
        for (version in listOf("1.2.5", "1.2.6-beta.0", "1.3.0", null)) {
            for (model in listOf("claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-haiku-5-5")) {
                assertEquals(model, AgentDefaults.resolve(overrides(AgentKey.Claude to AgentDefaultOverride(modelMode = model)), "claude", version).modelMode)
            }
        }
    }

    @Test
    fun retiredClaudeModelsMapOntoTheirRows() {
        for ((saved, row) in listOf("claude-opus-5-5[1m]" to "claude-opus-5-5", "claude-opus-5[1m]" to "claude-opus-5", "claude-sonnet-5-5[1m]" to "claude-sonnet-5-5")) {
            val o = overrides(AgentKey.Claude to AgentDefaultOverride(modelMode = saved, effortLevel = "high"))
            assertEquals(row, AgentDefaults.retireModelMode("claude", saved))
            assertEquals(AgentDefaultOverride(modelMode = row, effortLevel = "high"), AgentDefaults.override(o, "claude"))
            assertEquals(row, AgentDefaults.overrideValue(o, "claude", AgentDefaultField.ModelMode))
            assertEquals(row, AgentDefaults.resolve(o, "claude", "1.2.6").modelMode)
        }
        assertEquals("claude-sonnet-5", AgentDefaults.retireModelMode("claude", "claude-sonnet-5"))
        assertEquals("claude-opus-5", AgentDefaults.retireModelMode(null, "claude-opus-5[1m]"))
        assertEquals("claude-opus-5[1m]", AgentDefaults.retireModelMode("codex", "claude-opus-5[1m]"))
        assertEquals("claude-opus-5[1m]", AgentDefaults.retireModelMode("agy", "claude-opus-5[1m]"))
        assertEquals("claude-opus-5[1m]", AgentDefaults.retireModelMode("rig", "claude-opus-5[1m]"))
        assertEquals(null, AgentDefaults.retireModelMode("claude", null))
        assertEquals("acceptEdits", AgentDefaults.retirePermissionMode("dontAsk"))
    }

    @Test
    fun otherAgentsAreNotGated() {
        assertEquals("gpt-6.1-sol", AgentDefaults.codeDefaults("codex", "1.2.0").modelMode)
        assertEquals("Gemini 3.8 Flash", AgentDefaults.codeDefaults("agy").modelMode)
        assertEquals("Gemini 3.8 Flash", AgentDefaults.codeDefaults("agy", "1.2.6").modelMode)
        assertEquals("Gemini 4 Hydrogen", AgentDefaults.codeDefaults("agy", "1.2.7-beta.0").modelMode)
        assertEquals("Gemini 4 Hydrogen", AgentDefaults.codeDefaults("agy", "1.2.7").modelMode)
        for (flavor in listOf("gemini", "openclaw", "agy")) assertEquals("default", AgentDefaults.resolve(null, flavor, "1.0.0").permissionMode)
        assertEquals(AgentKey.Claude, AgentKey.normalize("something-else"))
        assertEquals(AgentKey.Claude, AgentKey.normalize(null))
    }

    @Test
    fun settingAndClearingOverrides() {
        var o = AgentDefaults.set(null, "codex", AgentDefaultField.ModelMode, "gpt-5.4")
        assertEquals(overrides(AgentKey.Codex to AgentDefaultOverride(modelMode = "gpt-5.4")), o)
        assertTrue(AgentDefaults.hasOverride(o, "codex", AgentDefaultField.ModelMode))
        assertFalse(AgentDefaults.hasOverride(o, "codex", AgentDefaultField.EffortLevel))
        o = AgentDefaults.set(o, "codex", AgentDefaultField.EffortLevel, "high")
        o = AgentDefaults.set(o, "codex", AgentDefaultField.ModelMode, null)
        assertEquals(overrides(AgentKey.Codex to AgentDefaultOverride(effortLevel = "high")), o)
        o = AgentDefaults.set(o, "codex", AgentDefaultField.EffortLevel, null)
        assertEquals(AgentDefaultOverrides(), o)
    }

    @Test
    fun versionOrder() {
        assertEquals(0, Versions.compare("0.10.0-1", "0.10.0"))
        assertEquals(1, Versions.compare("1.10", "1.9.9"))
        assertEquals(1, Versions.compareWithPrerelease("1.2.1", "1.2.1-beta.2"))
        assertEquals(1, Versions.compareWithPrerelease("1.2.1-beta.10", "1.2.1-beta.9"))
        assertEquals(-1, Versions.compareWithPrerelease("1.2.1-beta", "1.2.1-beta.2"))
        assertEquals(-1, Versions.compareWithPrerelease("1.2.1-1", "1.2.1-alpha"))
        assertEquals(0, Versions.compareWithPrerelease("1.2.1+abc", "1.2.1"))
        // A fork build is the upstream version it is built on, not a prerelease of it.
        assertEquals(1, Versions.compareWithPrerelease("1.2.10-ansarac.35", "1.2.10-beta.0"))
        assertEquals(0, Versions.compareWithPrerelease("1.2.10-ansarac.local.4d1e2aa.dirty", "1.2.10"))
        assertEquals(0, Versions.compareWithPrerelease("1.2.5-beta.0.ansarac.12", "1.2.5-beta.0"))
        assertEquals(-1, Versions.compareWithPrerelease("1.2.7-ansarac.34", "1.2.10-beta.0"))
        assertTrue(Versions.isWellFormed("1.2.6-beta.0+build"))
        assertFalse(Versions.isWellFormed("1.2"))
    }

    /** Happy Agent and Happy Desktop move from 0.4.x to CalVer YYYY.M.C, previews as YYYY.M.C-preview.N: both sort above every 0.x. */
    @Test
    fun calVerSortsAboveEarlierVersions() {
        assertTrue(Versions.isWellFormed("2026.11.1"))
        assertTrue(Versions.isWellFormed("2026.11.1-preview.2"))
        assertEquals(1, Versions.compare("2026.11.1", "0.4.12"))
        assertEquals(1, Versions.compare("2026.11.1-preview.2", "0.4.12-preview.3"))
        assertEquals(1, Versions.compareWithPrerelease("2026.11.1", "0.4.12"))
        assertEquals(1, Versions.compareWithPrerelease("2026.11.1-preview.2", "0.4.12"))
        assertEquals(1, Versions.compareWithPrerelease("2026.11.1-preview.2", "0.4.12-preview.3"))
        assertEquals(1, Versions.compareWithPrerelease("2026.11.1", "0.4.12-preview.3"))
        assertEquals(-1, Versions.compareWithPrerelease("2026.11.1-preview.2", "2026.11.1"))
        assertEquals(1, Versions.compareWithPrerelease("2026.11.1-preview.10", "2026.11.1-preview.9"))
        assertEquals(-1, Versions.compareWithPrerelease("2026.11.2", "2026.11.10"))
        assertEquals(1, Versions.compareWithPrerelease("2026.12.1", "2026.9.30"))
        assertEquals(1, Versions.compareWithPrerelease("2027.1.1", "2026.12.9"))
    }


    /** A pi session is not a Claude one: no Claude default, override, version gate or retirement. */
    @Test
    fun piBorrowsNothingFromClaude() {
        val claudeOverrides = overrides(
            AgentKey.Claude to AgentDefaultOverride(permissionMode = "auto", modelMode = "claude-haiku-5-5", effortLevel = "max"),
        )
        for (version in listOf(null, "0.1.0", "0.10.0", "1.2.0", "not-a-version")) {
            assertEquals(AgentDefaultConfig("default", "default", null), AgentDefaults.codeDefaults("pi", version))
            assertEquals(AgentDefaultConfig("default", "default", null), AgentDefaults.resolve(claudeOverrides, "pi", version))
        }
        assertEquals(AgentDefaultOverride(), AgentDefaults.override(claudeOverrides, "pi"))
        for (field in AgentDefaultField.entries) {
            assertFalse(AgentDefaults.hasOverride(claudeOverrides, "pi", field))
            assertEquals(null, AgentDefaults.overrideValue(claudeOverrides, "pi", field))
        }
        assertEquals("claude-opus-5[1m]", AgentDefaults.retireModelMode("pi", "claude-opus-5[1m]"))
        assertFalse(AgentDefaults.isClaude("pi"))
        // Nothing set for pi lands in Claude's overrides; it has no permission modes to default.
        assertEquals(claudeOverrides.agents.getValue(AgentKey.Claude), AgentDefaults.set(claudeOverrides, "pi", AgentDefaultField.ModelMode, "x").agents.getValue(AgentKey.Claude))
        assertEquals(claudeOverrides, AgentDefaults.set(claudeOverrides, "pi", AgentDefaultField.PermissionMode, "auto"))
        assertEquals(AgentDefaultOverrides(), AgentDefaults.set(null, "pi", AgentDefaultField.PermissionMode, "auto"))
        // Claude is untouched.
        assertEquals("auto", AgentDefaults.resolve(claudeOverrides, "claude", "1.3.0").permissionMode)
        assertEquals("claude-haiku-5-5", AgentDefaults.resolve(claudeOverrides, "claude", "1.3.0").modelMode)
    }

    /** Pi's two defaults: its own key, a model and a thinking level, neutral without them. */
    @Test
    fun piHasItsOwnModelAndThinkingLevelDefaults() {
        val claude = AgentKey.Claude to AgentDefaultOverride(modelMode = "claude-haiku-5-5", effortLevel = "max")
        var o = AgentDefaults.set(overrides(claude), "pi", AgentDefaultField.ModelMode, "deep")
        o = AgentDefaults.set(o, "pi", AgentDefaultField.EffortLevel, "high")
        assertEquals(AgentDefaultOverride(modelMode = "deep", effortLevel = "high"), o.agents.getValue(AgentKey.Pi))
        assertEquals(AgentDefaultOverride(modelMode = "claude-haiku-5-5", effortLevel = "max"), o.agents.getValue(AgentKey.Claude))
        assertEquals("deep", AgentDefaults.overrideValue(o, "pi", AgentDefaultField.ModelMode))
        assertTrue(AgentDefaults.hasOverride(o, "pi", AgentDefaultField.EffortLevel))
        assertEquals(AgentDefaultConfig("default", "deep", "high"), AgentDefaults.resolve(o, "pi", "1.2.0"))
        // The permission mode is never pi's, even where another client stored one.
        assertEquals(null, AgentDefaults.override(overrides(AgentKey.Pi to AgentDefaultOverride(permissionMode = "plan")), "pi").permissionMode)
        // Claude's and Codex's reads never see pi's.
        assertEquals("claude-haiku-5-5", AgentDefaults.resolve(o, "claude", "1.3.0").modelMode)
        assertEquals("gpt-6.1-sol", AgentDefaults.resolve(o, "codex", "1.3.0").modelMode)
        // Clearing both drops pi's entry; it round-trips through the settings JSON beside the others.
        val cleared = AgentDefaults.set(AgentDefaults.set(o, "pi", AgentDefaultField.ModelMode, null), "pi", AgentDefaultField.EffortLevel, null)
        assertFalse(cleared.agents.containsKey(AgentKey.Pi))
        assertEquals(o, AgentDefaultOverrides.parse(o.toJson()))
    }

    @Test
    fun unknownFlavorsStillMeanClaude() {
        assertEquals(AgentKey.Pi, AgentKey.normalize("pi"))
        assertEquals(AgentKey.Claude, AgentKey.normalize("future-harness"))
        assertEquals("claude-opus-5-5", AgentDefaults.codeDefaults("future-harness", "1.3.0").modelMode)
    }
}
