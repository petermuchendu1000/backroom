package com.ongero.app.ui.screens.call

import com.ongero.app.data.api.UploadOutcome
import com.ongero.app.data.network.ChatMessage

/**
 * What happens to the bubble when an upload comes back.
 *
 * One function, so there is a single answer to "did that photo go?" rather than one
 * per call site, and so the answer is testable without a camera, a gallery or a server.
 *
 * The mapping turns on ONE question — can sending this again unchanged work? — because
 * that is the only thing the bubble's tap target should depend on. Who refused it, and
 * why, belongs in the sentence underneath, not in the decision.
 */
object ChatAttachment {

    /**
     * Fold an [UploadOutcome] into the message the person sees.
     *
     * [pending] is the optimistic bubble that was drawn the moment they chose a photo.
     * It is updated in place rather than replaced, so the transcript does not reorder
     * under them while they are watching it.
     */
    fun resolve(pending: ChatMessage, outcome: UploadOutcome): Resolution = when (outcome) {
        // The bytes are on the server. The bubble is NOT sent yet: the message that
        // carries the mediaId is a separate call, and its verdict is what decides.
        // Claiming SENT here would mark a photo delivered on the strength of an upload
        // the recipient has never been told about.
        is UploadOutcome.Stored -> Resolution.Send(
            mediaId = outcome.media.mediaId,
            message = pending.copy(delivered = false, refusedReason = null),
        )

        // Judged. Retrying changes nothing, so the bubble carries a reason and no tap
        // target.
        is UploadOutcome.Refused -> Resolution.Stop(
            pending.copy(delivered = false, refusedReason = outcome.message),
        )

        is UploadOutcome.Failed ->
            if (outcome.retryable) {
                // The moment failed, not the photo. "Not sent - tap and try again".
                Resolution.Stop(pending.copy(delivered = false, refusedReason = null))
            } else {
                // The file went away, or something else that this phone cannot fix by
                // repeating itself. Not the server's judgement, same consequence.
                Resolution.Stop(pending.copy(delivered = false, refusedReason = outcome.message))
            }
    }

    sealed interface Resolution {
        /** The upload worked; now send the message that references it. */
        data class Send(val mediaId: String, val message: ChatMessage) : Resolution

        /** Nothing more to do. The bubble says what happened. */
        data class Stop(val message: ChatMessage) : Resolution
    }
}
