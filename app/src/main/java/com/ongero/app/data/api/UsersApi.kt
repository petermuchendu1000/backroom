package com.ongero.app.data.api

/**
 * The account itself: deleting it, and the last-seen switch that goes with it.
 *
 * Separate from [PaymentsApi] for the same reason that one is separate from the
 * screens: the thing that must be right here is the WIRE — the verb, the path, the
 * bearer — and that is only testable against a server.
 *
 * Every call goes through [SessionManager.withToken], so a 401 is refreshed and
 * retried in one place rather than at each call site.
 */
class UsersApi(
    private val api: ApiClient,
    private val session: SessionManager,
) {
    /**
     * Delete Account, server side.
     *
     * The id is NEVER sent. `DELETE /users/me` reads it from the bearer
     * (users.controller.ts `@Delete('me')`, `req.user.id`), so there is no shape of
     * this request that deletes somebody else — and nothing here has to be trusted to
     * get an id right.
     *
     * Returns [Unit] on success rather than the server's `{"deleted":true}`: see
     * [ApiClient.delete] for why the body is not read.
     */
    suspend fun deleteAccount(): ApiResult<Unit> =
        session.withToken { token -> api.delete(PATH_ME, token) }

    /**
     * Turn the delete into the yes/no answer [AccountWipe] needs, with the retry
     * decision made ONCE, here, where the failure is still distinguishable.
     *
     * `retryable` is the whole point: [AccountWipe.wipe] stops the local wipe when the
     * server step fails retryably, so that the credential the retry needs is still on
     * the device. Getting this mapping wrong in either direction is a real harm:
     *
     *  - marking a timeout non-retryable wipes the token, and no device can ever
     *    delete that row again;
     *  - marking a 401 retryable leaves the person stuck being told to try again
     *    forever against a refusal that will be repeated identically.
     *
     * [ApiFailure.MALFORMED] cannot reach here, because [ApiClient.delete] never
     * parses a body. It is mapped anyway, as non-retryable, so that adding a parsed
     * delete later cannot silently fall through to the retryable branch.
     */
    suspend fun deleteAccountStep(): StepResult = when (val result = deleteAccount()) {
        is ApiResult.Ok -> StepResult.Ok
        is ApiResult.Err -> StepResult.Failed(
            retryable = when (result.failure) {
                ApiFailure.NETWORK, ApiFailure.SERVER -> true
                ApiFailure.UNAUTHORIZED, ApiFailure.CLIENT, ApiFailure.MALFORMED -> false
            },
            message = result.message,
        )
    }

    private companion object {
        /**
         * No leading slash: ApiClient.url trims one either way, but NetworkConfig's
         * REST_API_URL already ends in `/api/v1`, so the prefix is not repeated here.
         */
        const val PATH_ME = "users/me"
    }
}
