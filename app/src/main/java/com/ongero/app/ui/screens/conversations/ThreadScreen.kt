package com.ongero.app.ui.screens.conversations

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.ongero.app.data.api.ConversationListRules.State
import com.ongero.app.data.api.ThreadCopy
import com.ongero.app.data.api.ThreadRules
import com.ongero.app.data.network.ChatMessage
import com.ongero.app.ui.screens.call.MessageBubble

/**
 * One conversation, outside a call.
 *
 * Takes a state and callbacks and nothing else, for the same reason
 * [ConversationListScreen] does: every judgement is made by [ThreadRules] before it
 * arrives, so this file has nothing left to get wrong and the decisions stay testable on
 * the JVM.
 *
 * It honours the promise the list screen makes about a closed conversation — "the row
 * still opens; what it opens is a read-only view, which is the screen's job to honour"
 * — by asking [ThreadRules.composer] rather than by checking the state itself.
 *
 * WHAT THIS SCREEN DOES NOT DECIDE: where the messages came from. The transcript is
 * passed in. Today a call's transcript lives in memory for the length of the call
 * (CallManager.clearChat) and D6's pending-keep file is deleted on the keep decision, so
 * a kept conversation opened later has no history to show yet. That is a storage
 * question with a retention promise attached, and it is answered behind this screen
 * rather than inside it.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ThreadScreen(
    peerLabel: String,
    state: State,
    messages: List<ChatMessage>,
    draft: String,
    onDraftChange: (String) -> Unit,
    onSend: () -> Unit,
    onRetry: (ChatMessage) -> Unit = {},
    onBack: () -> Unit = {},
    /**
     * Turns a mediaId into something loadable, or null when this screen cannot.
     *
     * Passed through to the bubble rather than resolved here: the url is authenticated,
     * so only a host holding the conversation id and a token can build one. Defaults to
     * null so previews and screenshots render the placeholder instead of reaching for a
     * network they do not have.
     */
    imageModelFor: (String) -> Any? = { null },
) {
    val composer = ThreadRules.composer(state)

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background),
    ) {
        TopAppBar(
            title = { Text(peerLabel, fontWeight = FontWeight.SemiBold) },
            navigationIcon = {
                IconButton(onClick = onBack) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = ThreadCopy.BACK)
                }
            },
            // NO CALL ICON, and this is the second answer to that question rather than
            // an omission. One was added here and then removed: there is no way to call
            // a specific person in this product. Calls arrive from anonymous matching
            // (SignalingClient's matchMade), and nothing in the client, the
            // conversations API or the Go signalling server can ring a known peer --
            // searched for startCall/callUser/requestCall/initiateCall and found none.
            //
            // CallEscalation's icon is a DIFFERENT thing: it escalates a LIVE Quiet Mode
            // call to voice, and its canRequest requires callState == CONNECTED and an
            // open data channel. Neither holds here, where there is no call at all.
            //
            // Putting one back means building a direct-call path, which is a product
            // decision before it is an engineering one: a button that rings a specific
            // anonymous person is a channel for pressure, on a product whose users chose
            // text precisely because speaking was not available to them.
        )

        Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = androidx.compose.foundation.layout.PaddingValues(
                    horizontal = 16.dp,
                    vertical = 12.dp,
                ),
                // Bottom-aligned, copying QuietCallContent rather than inventing a
                // second mechanism. `reverseLayout = true` was tried here first and
                // rendered the transcript against the HEADER with a half screen of dead
                // space above the composer — the exact defect 6122a42 fixed in the
                // in-call view, reproduced by reaching for a different tool to do the
                // same job. Caught by looking at the screenshot, not by a test.
                verticalArrangement = Arrangement.spacedBy(6.dp, Alignment.Bottom),
            ) {
                items(messages, key = { it.id }) { message ->
                    // Named, because onRetry is no longer the last parameter: a photo
                    // model resolver follows it, and a trailing lambda would silently
                    // bind to that instead.
                    MessageBubble(
                        message = message,
                        onRetry = { onRetry(message) },
                        imageModelFor = imageModelFor,
                    )
                }
            }
        }

        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

        when (composer) {
            is ThreadRules.Composer.Enabled -> ComposerRow(
                draft = draft,
                onDraftChange = onDraftChange,
                onSend = onSend,
            )

            is ThreadRules.Composer.Disabled -> Text(
                composer.notice,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 24.dp, vertical = 18.dp),
            )
        }
    }
}

@Composable
private fun ComposerRow(
    draft: String,
    onDraftChange: (String) -> Unit,
    onSend: () -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.Bottom,
    ) {
        // NO ATTACH BUTTON, and like the call icon this is the second answer rather
        // than an omission. One was added here and removed: a photo cannot be SHOWN
        // yet, by either side. MessageBubble renders text only, ChatMessage carries no
        // mediaId, and the project has no image-loading dependency at all. MediaApi
        // would happily upload the bytes and the recipient would receive a bubble
        // saying nothing, having paid for the data.
        //
        // Building it is a feature, not a wiring change: an image loader that can send
        // a bearer token (the media URL is authenticated), a mediaId on ChatMessage, an
        // image case in MessageBubble with its own loading and failed states, and a way
        // to carry the id on BOTH paths — REST for a thread, and a new ChatWire frame
        // for a live call, which has no media frame today. D8's refusal copy is already
        // written and tested; it is the display half that does not exist.
        OutlinedTextField(
            value = draft,
            onValueChange = onDraftChange,
            placeholder = { Text(ThreadCopy.COMPOSER_PLACEHOLDER) },
            modifier = Modifier.weight(1f).heightIn(max = 160.dp),
        )
        Spacer(Modifier.size(4.dp))
        // Sending nothing is not a thing the person can mean, and an enabled send on an
        // empty box produces an empty bubble the server then refuses.
        IconButton(onClick = onSend, enabled = draft.isNotBlank()) {
            Icon(Icons.AutoMirrored.Filled.Send, contentDescription = ThreadCopy.SEND)
        }
    }
}
