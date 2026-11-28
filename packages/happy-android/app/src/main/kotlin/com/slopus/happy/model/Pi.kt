package com.slopus.happy.model

/**
 * The pi coding agent, as its `pi-happy` extension reports itself: session
 * metadata `flavor` `pi`, and a `version` that is the extension's, not a
 * happy-cli's. Such a session takes plain user text. The app neither starts
 * nor resumes it, and it publishes no catalogs unless it says so
 * (`metadata.models`, `metadata.operatingModes`); nothing here borrows
 * Claude's defaults, lists or CLI version gates for it.
 */
const val PI_FLAVOR = "pi"

/** The name a person reads for it (a brand name, so not a string resource). */
const val PI_DISPLAY_NAME = "Pi"

/** The one place a flavor is told to be pi's. */
fun isPiFlavor(flavor: String?): Boolean = flavor == PI_FLAVOR

/** A pi session. A Happy Agent (Rig) session is never one, whatever flavor it names. */
fun SessionMetadata?.isPi(): Boolean = this != null && !isRig() && isPiFlavor(flavor)
