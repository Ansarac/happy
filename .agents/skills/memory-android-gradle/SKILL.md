---
name: memory-android-gradle
description: Read before running ./gradlew in packages/happy-android outside Android Studio, or when it fails with "SDK location not found" or "Could not generate test report … Malformed input or input contains unmappable characters".
---

# Android Gradle from a shell

- No `local.properties` in a fresh checkout or worktree (it is gitignored):
  Gradle stops with "SDK location not found". Set `ANDROID_HOME` to the SDK
  (on the Linux dev box: `$HOME/Android/Sdk`).
- Under the `POSIX` locale the JVM encodes file names as ASCII. Some test
  names contain `·`, so `testDebugUnitTest` runs the whole suite (~20 min)
  and then fails writing the report, with no XML results and no pass/fail
  count. Export `LC_ALL=C.UTF-8` first, and `./gradlew --stop` a daemon that
  was started without it.
