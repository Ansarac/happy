package com.slopus.happy.model

import com.slopus.happy.model.settings.ModeOption
import com.slopus.happy.model.settings.ModeOptions

/**
 * What pi has published about itself: the models it can run (`metadata.models`)
 * and each one's thinking levels, as the most recently active pi session on any
 * computer reported them. Nothing is known before a pi session has run, and
 * nothing here borrows Claude's lists.
 */
class PiCatalog private constructor(private val metadata: SessionMetadata) {
    /** The models by their code, as the pi session names them. */
    val models: List<ModeOption> = metadata.models.orEmpty().map { ModeOption(it.code, it.value, it.description) }

    /** Whether the catalog lists [model]. */
    fun hasModel(model: String?): Boolean = model != null && models.any { it.key == model }

    /**
     * The thinking levels [model] takes (empty: none); with no model, every
     * level any model takes, pi's own order first. A model the catalog doesn't
     * list gets the session's own levels.
     */
    fun thinkingLevels(model: String?, translate: (Int) -> String): List<ModeOption> {
        if (model != null) return ModeOptions.effortLevelsForModel(PI_FLAVOR, model, metadata, translate)
        val seen = LinkedHashSet<String>()
        metadata.models.orEmpty().forEach { entry -> entry.thinkingLevels?.let(seen::addAll) }
        metadata.thoughtLevels.orEmpty().forEach { seen += it.code }
        val ordered = THINKING_LEVELS.filter { it in seen } + seen.filter { it !in THINKING_LEVELS }
        return ordered.map { ModeOption(it, ModeOptions.effortDisplayName(it, translate)) }
    }

    /** Whether [level] is one [model] takes, as far as the catalog knows: a model it doesn't list takes anything. */
    fun accepts(model: String, level: String): Boolean = !hasModel(model) || thinkingLevels(model) { "" }.any { it.key == level }

    companion object {
        /** pi's thinking levels in its order. */
        val THINKING_LEVELS = listOf("off", "minimal", "low", "medium", "high", "xhigh", "max")

        /** The newest catalog among pi [sessions] (a Happy Agent session never counts); null while none has published models. */
        fun of(sessions: Collection<Session>): PiCatalog? = sessions
            .filter { it.metadata.isPi() && !it.metadata?.models.isNullOrEmpty() }
            .maxWithOrNull(compareBy<Session> { it.activeAt }.thenBy { it.updatedAt })
            ?.metadata
            ?.let(::PiCatalog)
    }
}
