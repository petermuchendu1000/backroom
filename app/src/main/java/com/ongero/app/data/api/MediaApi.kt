package com.ongero.app.data.api

import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody
import java.io.IOException

/**
 * What the server did with a photo.
 *
 * The two fields are the server's answers, NOT echoes of what we sent, and the
 * difference is the point:
 *
 *  - [contentType] is the type SNIFFED FROM THE BYTES. A file named .png that is
 *    really a JPEG comes back as image/jpeg, and a client that keeps its own guess
 *    would label it wrongly forever.
 *  - [byteSize] is the size AFTER metadata was stripped, so it is smaller than the
 *    file on disk — the GPS coordinates, the camera model and the timestamp are gone.
 *    Showing the local file's size would overstate what we hold.
 */
data class StoredMedia(
    val mediaId: String,
    val contentType: String,
    val byteSize: Long,
    /** When the server will delete the bytes. The published promise is 30 days. */
    val purgeAt: String?,
)

/** Why an upload did not produce a [StoredMedia]. */
sealed interface UploadOutcome {
    data class Stored(val media: StoredMedia) : UploadOutcome

    /**
     * D8. The server looked at the bytes and refused them: too big, not an image, or
     * malformed. SENDING THE SAME FILE AGAIN WILL FAIL IDENTICALLY, so the copy says
     * "Photo could not be sent" and offers a different photo, never a blind retry.
     */
    data class Refused(val message: String) : UploadOutcome

    /**
     * Something went wrong at our end or on the way. NOT the same as [Refused], and
     * the distinction is load-bearing: the server's own controller refuses to report a
     * database error as bad_media, because "that would make a client drop the photo and
     * tell the person to take another one". The photo is still good; the moment was not.
     */
    data class Failed(val message: String, val retryable: Boolean) : UploadOutcome
}

/**
 * Chat photos.
 *
 * Upload, then send the returned [StoredMedia.mediaId] as `mediaId` on
 * POST /conversations/:id/messages. The two are deliberately separate calls: the bytes
 * are the slow part, and a message that carried them would have to be retried whole.
 */
class MediaApi(
    private val baseUrl: String = com.ongero.app.data.network.NetworkConfig.REST_API_URL,
    private val http: OkHttpClient = ApiClient.defaultHttpClient(),
    private val session: SessionManager,
    private val gson: com.google.gson.Gson = com.google.gson.Gson(),
) {
    /**
     * Send a file.
     *
     * The size is checked HERE as well as on the server. Not because the local check is
     * trusted — the server's is the one that counts, and a client check is bypassable —
     * but because uploading five megabytes over a Kenyan mobile connection only to be
     * told 413 costs the person data they paid for.
     */
    suspend fun upload(conversationId: String, file: File): UploadOutcome {
        if (!file.isFile) {
            return UploadOutcome.Failed("That file is no longer on this phone.", retryable = false)
        }
        if (file.length() <= 0L) {
            return UploadOutcome.Refused("That photo is empty.")
        }
        if (file.length() > MAX_UPLOAD_BYTES) {
            return UploadOutcome.Refused("That photo is too large. The limit is 5 MB.")
        }

        val result = session.withToken { token ->
            post(conversationId, file, token)
        }

        return when (result) {
            is ApiResult.Ok -> UploadOutcome.Stored(result.value)
            is ApiResult.Err -> when {
                // 400, 413, 415 and 403 all carry verdict:'bad_media' or a membership
                // refusal. None of them is fixed by sending the same bytes again.
                result.httpStatus != null && result.httpStatus in 400..499 ->
                    UploadOutcome.Refused(result.message)

                result.failure == ApiFailure.NETWORK || result.failure == ApiFailure.SERVER ->
                    UploadOutcome.Failed(result.message, retryable = true)

                else -> UploadOutcome.Failed(result.message, retryable = false)
            }
        }
    }

    /** Where the bytes are, for a member of the conversation holding a bearer. */
    fun urlFor(conversationId: String, mediaId: String): String =
        baseUrl.trimEnd('/') + "/conversations/" + conversationId + "/media/" + mediaId

    private suspend fun post(
        conversationId: String,
        file: File,
        token: String,
    ): ApiResult<StoredMedia> = withContext(Dispatchers.IO) {
        // The raw bytes, not multipart. The server reads the request stream directly
        // and sniffs the type from the content, so a part name and a filename would be
        // two more things the client could get wrong and the server must ignore.
        val body = file.asRequestBody(OCTET)
        val request = Request.Builder()
            .url(urlFor(conversationId, "").trimEnd('/'))
            .header("Authorization", "Bearer $token")
            .header("Accept", "application/json")
            .post(body)
            .build()

        try {
            http.newCall(request).execute().use { response ->
                val text = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    return@withContext ApiResult.Err(
                        failureFor(response.code),
                        describe(response.code, text),
                        response.code,
                    )
                }
                val parsed = try {
                    gson.fromJson(text, UploadResponse::class.java)
                } catch (_: com.google.gson.JsonSyntaxException) {
                    null
                }
                val id = parsed?.mediaId
                if (id.isNullOrBlank()) {
                    // A 201 we cannot read is NOT a success: without a mediaId there is
                    // nothing to attach to a message, and claiming the photo was sent
                    // would leave a bubble pointing at nothing.
                    return@withContext ApiResult.Err(
                        ApiFailure.MALFORMED,
                        "The photo was sent but we could not read the reply.",
                        response.code,
                    )
                }
                ApiResult.Ok(
                    StoredMedia(
                        mediaId = id,
                        // Fall back to what we sent ONLY if the server said nothing;
                        // its answer always wins when present.
                        contentType = parsed.contentType ?: "application/octet-stream",
                        byteSize = parsed.byteSize ?: 0L,
                        purgeAt = parsed.purgeAt,
                    ),
                )
            }
        } catch (e: IOException) {
            ApiResult.Err(ApiFailure.NETWORK, "No connection. Check your network and try again.")
        }
    }

    private fun failureFor(code: Int): ApiFailure = when {
        code == 401 -> ApiFailure.UNAUTHORIZED
        code in 500..599 -> ApiFailure.SERVER
        else -> ApiFailure.CLIENT
    }

    private fun describe(code: Int, text: String): String {
        val fallback = when {
            code == 413 -> "That photo is too large. The limit is 5 MB."
            code == 415 -> "That file is not a photo we can send."
            code == 403 -> "That conversation is not yours."
            code in 500..599 -> "Something went wrong at our end. Try again shortly."
            else -> "Photo could not be sent."
        }
        if (text.isBlank()) return fallback
        return try {
            val body = gson.fromJson(text, ApiErrorBody::class.java)
            when (val m = body?.message) {
                is String -> m.ifBlank { fallback }
                is List<*> -> m.filterIsInstance<String>().firstOrNull() ?: fallback
                else -> fallback
            }
        } catch (_: com.google.gson.JsonSyntaxException) {
            fallback
        }
    }

    internal data class UploadResponse(
        val mediaId: String?,
        val contentType: String?,
        val byteSize: Long?,
        val purgeAt: String?,
    )

    companion object {
        /**
         * Mirrors MAX_UPLOAD_BYTES in media.constants.ts. Duplicated deliberately and
         * said out loud: the server's ceiling is the one that counts, and this copy
         * exists only to save someone's mobile data before the request is made. If the
         * two ever disagree the server wins and the person sees its refusal.
         */
        const val MAX_UPLOAD_BYTES = 5L * 1024 * 1024

        private val OCTET = "application/octet-stream".toMediaTypeOrNull()
    }
}
