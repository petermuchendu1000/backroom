package com.ongero.app.data.audio

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Nothing in the shipped app may capture audio to a file.
 *
 * This is a SOURCE SCAN, not a behaviour test, because the defect it guards against
 * was not a behaviour: VoiceAnonymizationTestUtil.kt sat in app/src/main with ZERO
 * callers and no BuildConfig.DEBUG gate, so it compiled into the release APK — an
 * ungated microphone-to-disk recorder inside a mental-health app whose privacy page
 * says "calls are never recorded or stored".
 *
 * Measured before the move: app/build/tmp/kotlin-classes/release/com/ongero/app/
 * data/audio/VoiceAnonymizationTestUtil.class existed. It recorded from
 * MediaRecorder.AudioSource.VOICE_COMMUNICATION and wrote raw_recording.wav and
 * anonymized_recording.wav into context.filesDir.
 *
 * The published claim was TRUE the whole time, because nothing called it. That is
 * exactly why no behaviour test could have caught this: there was no behaviour. The
 * file is now in app/src/androidTest, which never reaches a release build.
 *
 * WHAT THIS DOES NOT COVER, said rather than implied: a release APK could still gain
 * a recorder through a dependency, through reflection, or through NDK code. This scan
 * sees first-party Kotlin source only.
 */
class NoRecorderInReleaseTest {

    private val mainSources: List<File> =
        File("src/main/java").walkTopDown().filter { it.isFile && it.extension == "kt" }.toList()

    @Test
    fun `the source set under test is the real one`() {
        // Without this the two scans below pass against an empty list, which is the
        // vacuous green this project keeps finding. If the working directory or the
        // layout ever moves, this fails first and says so.
        assertTrue(
            "found ${mainSources.size} Kotlin files under src/main/java; the scan is looking in the wrong place",
            mainSources.size > 50,
        )
    }

    @Test
    fun `no shipped source constructs an audio recorder`() {
        // AudioRecord( is the constructor call, not the import or a type reference, so
        // a file that merely names the class in a comment does not trip this.
        val offenders = mainSources.filter { it.readText().contains("AudioRecord(") }
            .map { it.name }
        assertEquals(
            "a release-shipped file constructs AudioRecord: $offenders",
            emptyList<String>(), offenders,
        )
    }

    @Test
    fun `no shipped source writes an audio file`() {
        val offenders = mainSources
            .filter { f ->
                val t = f.readText()
                t.contains(".wav") || t.contains("MediaRecorder.AudioSource")
            }
            .map { it.name }
        assertEquals(
            "a release-shipped file writes or captures audio: $offenders",
            emptyList<String>(), offenders,
        )
    }
}
