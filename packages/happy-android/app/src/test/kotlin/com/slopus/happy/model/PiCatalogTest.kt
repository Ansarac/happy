package com.slopus.happy.model

import com.slopus.happy.R
import com.slopus.happy.model.HomeModelFixtures.metadata
import com.slopus.happy.model.HomeModelFixtures.rigMetadata
import com.slopus.happy.model.HomeModelFixtures.session
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** What pi published, from its most recently active session on any computer. */
class PiCatalogTest {
    private val translate: (Int) -> String = { id -> "string:$id" }

    private fun pi(id: String, activeAt: Long, machine: String = "m1", extra: JsonObjectBuilder.() -> Unit = {}) = session(
        id,
        metadata("/code") {
            put("flavor", "pi"); put("machineId", machine)
            extra()
        },
        activeAt = activeAt,
    )

    private fun JsonObjectBuilder.models(vararg entries: Pair<String, List<String>?>) = putJsonArray("models") {
        for ((code, levels) in entries) addJsonObject {
            put("code", code); put("value", code.replaceFirstChar { it.uppercase() })
            if (levels != null) putJsonArray("thinkingLevels") { levels.forEach(::add) }
        }
    }

    @Test fun theNewestPiSessionWithAModelCatalogWins() {
        val old = pi("old", 10) { models("a" to listOf("low")) }
        val new = pi("new", 30, machine = "m2") { models("b" to listOf("high"), "c" to emptyList()) }
        val bare = pi("bare", 50)
        val claude = session("claude", metadata("/code") { put("flavor", "claude"); models("z" to listOf("low")) }, activeAt = 90)
        val rig = session("rig", rigMetadata(path = "/code", machineId = "r1", projectId = "p"), activeAt = 99)
        val catalog = PiCatalog.of(listOf(old, bare, new, claude, rig))
        assertNotNull(catalog)
        assertEquals(listOf("b", "c"), catalog!!.models.map { it.key })
        assertEquals(listOf("B", "C"), catalog.models.map { it.name })
        assertNull(PiCatalog.of(listOf(bare, claude, rig)))
        assertNull(PiCatalog.of(emptyList()))
    }

    @Test fun aModelsLevelsAreItsOwnAndTheUnionWhenNoneIsChosen() {
        val catalog = PiCatalog.of(
            listOf(pi("p", 1) { models("fast" to emptyList(), "deep" to listOf("low", "high", "max"), "mid" to listOf("minimal", "low", "xhigh", "weird")) }),
        )!!
        assertEquals(emptyList<String>(), catalog.thinkingLevels("fast", translate).map { it.key })
        assertEquals(listOf("low", "high", "max"), catalog.thinkingLevels("deep", translate).map { it.key })
        assertEquals(listOf(R.string.effort_low, R.string.effort_high, R.string.effort_picker_max).map(translate), catalog.thinkingLevels("deep", translate).map { it.name })
        // Every level any model takes, pi's order first (xhigh keeps its spelling).
        assertEquals(listOf("minimal", "low", "high", "xhigh", "max", "weird"), catalog.thinkingLevels(null, translate).map { it.key })
        assertEquals(translate(R.string.effort_picker_xhigh), catalog.thinkingLevels(null, translate).first { it.key == "xhigh" }.name)
        assertEquals(PiCatalog.THINKING_LEVELS, listOf("off", "minimal", "low", "medium", "high", "xhigh", "max"))
    }

    @Test fun aLevelIsAcceptedWhereTheCatalogDoesNotRuleItOut() {
        val catalog = PiCatalog.of(listOf(pi("p", 1) { models("fast" to emptyList(), "deep" to listOf("low", "high")) }))!!
        assertTrue(catalog.accepts("deep", "high"))
        assertFalse(catalog.accepts("deep", "max"))
        assertFalse(catalog.accepts("fast", "low"))
        // A model it doesn't list, or whose levels it doesn't say, is not ruled out by it.
        assertTrue(catalog.accepts("gone", "max"))
        assertTrue(catalog.hasModel("deep"))
        assertFalse(catalog.hasModel("gone"))
        assertFalse(catalog.hasModel(null))
    }
}
