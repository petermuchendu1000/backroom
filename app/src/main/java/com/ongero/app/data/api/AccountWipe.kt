package com.ongero.app.data.api

/**
 * What a Delete Account must erase, in what order, and what the person may be told
 * when a step does not work.
 *
 * A pure decision, with no Android and no network in it, so the rule can be read and
 * tested as a rule. An earlier version of this comment justified that by claiming
 * app/build.gradle.kts "filters Robolectric out of testDebugUnitTest", and that is
 * FALSE: the exclusion there (app/build.gradle.kts:223-225) excludes the
 * com.ongero.app.screenshot PACKAGE, not Robolectric, which is an ordinary
 * testImplementation (:297) with isIncludeAndroidResources = true (:190). A Robolectric
 * test anywhere outside `com.ongero.app.screenshot` runs in the default suite — and
 * AccountWipeStorageTest does exactly that, over the two SharedPreferences clears this
 * rule orders. Keeping the decision pure is still worth it, but on its own merits.
 *
 * (Note for anyone adding a non-Robolectric test over SharedPreferences here:
 * `isReturnDefaultValues = true` at :188 would make it pass for the wrong reason.)
 *
 * The two failures this exists to prevent:
 *
 *  - **Success with the token still on the device.** SettingsScreen used to call
 *    `PreferencesManager.clear()` and say "All data has been removed." That clears
 *    `ongero_prefs` only. The bearer token, its expiry, the server's user id and the
 *    device id live in a second file, `ongero_session`
 *    (SharedPrefsTokenStore.PREFS, SessionManager.kt:88), which that call never
 *    touched. The handset could still authenticate as the deleted account.
 *
 *  - **Clearing the credential before the server call.** The token is the only thing
 *    that can delete the server row — the id comes from the bearer, never from the
 *    body (users.controller.ts `@Delete('me')`). Destroy it first and a failed
 *    request leaves a row no retry from this device, or any device, can ever reach.
 */
object AccountWipe {

    /**
     * The steps this device actually has to take, in the only order that is safe.
     *
     * [WipeStep.CLEAR_APP_PREFERENCES] before [WipeStep.CLEAR_SESSION] is not
     * cosmetic. `ongero_prefs` holds `anonymous_user_id`, which
     * SharedPrefsTokenStore.legacyId() (SessionManager.kt:61-63) adopts as the device
     * id when `ongero_session` has none. Clear the session first and the next launch
     * regenerates the *same* device id from the preference that is still there, and
     * authenticates straight back into the account that was just deleted.
     */
    fun plan(state: DeviceState): List<WipeStep> = buildList {
        // Either side of the `||` is sufficient, and both are load-bearing:
        //   hasAuthToken without hasServerAccount — a token is on the device but the id
        //     has not been stored yet; the id is written one statement after the token
        //     (SessionManager.kt:200-201), so a row may exist with no id to show it.
        //   hasServerAccount without hasAuthToken — the id is known but the token has
        //     expired or been dropped. There is certainly a row; the attempt must still
        //     be made, and it will fail non-retryably, which is LOCAL_ONLY and is told
        //     to the person honestly rather than silently skipped.
        // Narrowing this to `hasAuthToken` alone survived the suite until
        // AccountWipeTest covered the second case.
        if (state.hasServerAccount || state.hasAuthToken) add(WipeStep.DELETE_SERVER_ACCOUNT)
        if (state.hasPendingTranscriptFile) add(WipeStep.DELETE_PENDING_TRANSCRIPT)
        add(WipeStep.CLEAR_APP_PREFERENCES)
        add(WipeStep.CLEAR_SESSION)
    }

    /**
     * Walk the plan, and decide what the person is allowed to be told.
     *
     * [execute] does one step and says whether it worked. `retryable` means the same
     * request could succeed later — a timeout or a 5xx (ApiFailure.NETWORK,
     * ApiFailure.SERVER). A 401 or other 4xx is not retryable: the request was
     * refused, and sending it again unchanged will be refused again
     * (ApiClient.kt:24, :132-137).
     */
    suspend fun wipe(
        state: DeviceState,
        execute: suspend (WipeStep) -> StepResult,
    ): WipeReport {
        val plan = plan(state)
        val attempted = mutableListOf<WipeStep>()
        val failed = LinkedHashMap<WipeStep, StepResult.Failed>()
        var serverUnreachable = false

        for (step in plan) {
            // A server call that may yet succeed stops the local wipe, with one
            // exception below. Carrying on would clear the credential the retry needs,
            // and would also strip the blocked-users list off an account that still
            // exists — which would quietly let blocked people reach this person again.
            if (serverUnreachable && step != WipeStep.DELETE_PENDING_TRANSCRIPT) continue

            attempted += step
            when (val result = execute(step)) {
                is StepResult.Ok -> Unit
                is StepResult.Failed -> {
                    failed[step] = result
                    if (step == WipeStep.DELETE_SERVER_ACCOUNT && result.retryable) {
                        serverUnreachable = true
                    }
                }
            }
        }

        return WipeReport(attempted, failed, outcomeOf(plan, attempted, failed))
    }

    /**
     * What the person may be told, given what was planned, reached and refused.
     *
     * Internal rather than private so AccountWipeTest can hand it a triple that
     * [wipe] cannot currently produce — a plan with a step missing and nothing
     * failed. Two mutation survivors said this was worth doing: deleting either the
     * `attempted == plan` clause below or the `retryable` clause left every test
     * passing, because today those states are unreachable through `wipe` and the
     * guards are only load-bearing against the next change to the step list.
     */
    internal fun outcomeOf(
        plan: List<WipeStep>,
        attempted: List<WipeStep>,
        failed: Map<WipeStep, StepResult.Failed>,
    ): Outcome = when {
        // Only this reaches COMPLETE, and it requires that every planned step was
        // reached and none of them failed. A skipped step is not a clean wipe.
        failed.isEmpty() && attempted == plan -> Outcome.COMPLETE

        // The server refused us for good. Everything local went; the row may not have.
        attempted == plan &&
            failed.keys == setOf(WipeStep.DELETE_SERVER_ACCOUNT) &&
            failed.getValue(WipeStep.DELETE_SERVER_ACCOUNT).retryable.not() -> Outcome.LOCAL_ONLY

        else -> Outcome.INCOMPLETE
    }
}

/**
 * What the caller found on the device, before anything is erased.
 *
 * Defaults describe the ordinary case: an install that has authenticated at least once
 * and is not holding a pending-keep transcript.
 */
data class DeviceState(
    /** The server's user id is known, so there is certainly a row to delete. */
    val hasServerAccount: Boolean = true,
    /** A bearer token is on the device, so a row may exist even without the id. */
    val hasAuthToken: Boolean = true,
    /** D6: a pending-keep Quiet Mode transcript is sitting in filesDir as plaintext. */
    val hasPendingTranscriptFile: Boolean = false,
)

enum class WipeStep {
    /** DELETE /users/me, with the bearer we still have. */
    DELETE_SERVER_ACCOUNT,

    /**
     * D6's plaintext transcript. Local, so no network failure excuses leaving it —
     * the owner was shown the encrypted and memory-only options and chose plaintext
     * on the understanding that the file is deleted. It is the whole of that risk.
     */
    DELETE_PENDING_TRANSCRIPT,

    /** `ongero_prefs`: boundaries, blocked list, subscription, the legacy user id. */
    CLEAR_APP_PREFERENCES,

    /** `ongero_session`: the bearer token, its expiry, the server id, the device id. */
    CLEAR_SESSION,
}

sealed interface StepResult {
    data object Ok : StepResult

    /**
     * @param retryable the same request could work later (timeout, 5xx). False for a
     *   refusal that will be repeated identically (401, other 4xx).
     */
    data class Failed(val retryable: Boolean, val message: String) : StepResult
}

enum class Outcome {
    /** Every planned step ran and worked. The only state that may claim a deletion. */
    COMPLETE,

    /** The device is clean; the server refused, so its copy may remain. */
    LOCAL_ONLY,

    /** Something is still here. Nothing may be described as removed. */
    INCOMPLETE,
}

data class WipeReport(
    /** Steps that were reached, in order. Shorter than the plan if the wipe stopped. */
    val attempted: List<WipeStep>,
    val failed: Map<WipeStep, StepResult.Failed>,
    val outcome: Outcome,
) {
    /**
     * The steps that were reached AND worked, in order.
     *
     * The copy needs this: "some of your data is still here" and "nothing was deleted"
     * are different sentences, and on an INCOMPLETE wipe only this tells them apart.
     * In the shipped app today the answer is empty — the server step runs first and
     * always fails retryably until ApiClient can issue a DELETE — so the difference is
     * not hypothetical.
     */
    val succeeded: List<WipeStep> get() = attempted.filterNot { it in failed }
}
