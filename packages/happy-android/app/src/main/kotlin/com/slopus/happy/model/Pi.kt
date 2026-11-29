package com.slopus.happy.model

import com.slopus.happy.model.settings.Versions

/**
 * The pi coding agent, as its `pi-happy` extension reports itself: session
 * metadata `flavor` `pi`, and a `version` that is the extension's, not a
 * happy-cli's. Such a session takes plain user text (and from 0.4.0, photo
 * and file attachments). The app publishes no catalogs unless pi says so
 * (`metadata.models`, `metadata.operatingModes`); nothing here borrows
 * Claude's defaults, lists or CLI version gates for it.
 */
const val PI_FLAVOR = "pi"

/** First `pi-happy` version that downloads session-protocol `file` events. */
const val PI_VERSION_WITH_ATTACHMENTS = "0.4.0"

/** The name a person reads for it (a brand name, so not a string resource). */
const val PI_DISPLAY_NAME = "Pi"

/** The one place a flavor is told to be pi's. */
fun isPiFlavor(flavor: String?): Boolean = flavor == PI_FLAVOR

/** A pi session. A Happy Agent (Rig) session is never one, whatever flavor it names. */
fun SessionMetadata?.isPi(): Boolean = this != null && !isRig() && isPiFlavor(flavor)

/** Whether a pi session's `pi-happy` extension reads `file` attachment events. */
fun SessionMetadata?.piCanUseAttachments(): Boolean {
    if (!isPi()) return false
    val v = this?.version?.takeIf { Versions.isWellFormed(it) } ?: return false
    return Versions.compareWithPrerelease(v, PI_VERSION_WITH_ATTACHMENTS) >= 0
}

