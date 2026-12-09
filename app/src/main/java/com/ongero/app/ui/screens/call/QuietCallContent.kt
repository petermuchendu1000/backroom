package com.ongero.app.ui.screens.call

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.CallEnd
import androidx.compose.material.icons.outlined.Call
import androidx.compose.material.icons.outlined.Warning
import androidx.compose.material3.Icon
import androidx.compose.material3.Button
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.ongero.app.data.chat.ChatCodec
import coil.compose.AsyncImage
import com.ongero.app.data.network.CallManager
import com.ongero.app.data.network.ChatMessage
import com.ongero.app.data.network.Delivery

/**
 * Quiet Mode: the in-call screen for a typed conversation.
 *
 * A separate composable rather than a branch inside the voice screen's body, for one
 * concrete reason: the transcript is a LazyColumn, and a lazily scrolling list inside
 * the voice screen's `verticalScroll` Column is measured with an infinite maximum
 * height and crashes. Beyond that, almost nothing here is shared — there is no voice
 * wave, no mute button and no anonymisation slider, because there is no microphone.
 *
 * The call's lifecycle — ending, the emergency exit dialog — stays in InCallScreen and
 * is identical for both modes. The countdown is not: a chat is untimed, so this screen
 * takes no remaining-seconds and shows no clock. CallClock holds that rule.
 */
@Composable
fun QuietCallContent(
    callInfo: CallInfo,
    callState: CallState,
    onEndCall: () -> Unit,
    onEmergencyExit: () -> Unit,
    // How long the connection has been gone, so the banner can stop claiming it is
    // reconnecting once that stops being true. Defaulted for previews and screenshots.
    outageSeconds: Int = 0,
    // Escalation to voice. Defaulted to Idle and a no-op so every existing caller,
    // preview and screenshot keeps working, and so the icon can be rendered in each
    // of its states without a second phone. The DECISION lives in CallEscalation;
    // this screen only draws it.
    escalation: CallEscalation.Escalation = CallEscalation.Escalation.Idle,
    onRequestVoice: () -> Unit = {},
    onAcceptVoice: () -> Unit = {},
    onDeclineVoice: () -> Unit = {},
    // The conversation itself arrives as parameters, defaulted to the live
    // CallManager so the call site stays one argument list. Reading the singleton
    // inside the body instead would make this screen unrenderable anywhere but a
    // real call: no preview, no screenshot, and no way to see an empty transcript
    // beside a full one without two phones.
    messages: List<ChatMessage> = CallManager.chatMessages.collectAsState().value,
    remoteTyping: Boolean = CallManager.remoteTyping.collectAsState().value,
    chatReady: Boolean = CallManager.chatReady.collectAsState().value,
    onSend: (String) -> Unit = { CallManager.sendChatMessage(it) },
    onTypingChange: (Boolean) -> Unit = { CallManager.setTyping(it) },
    onRetry: (ChatMessage) -> Unit = { CallManager.retryChatMessage(it) },
) {
    var draft by remember { mutableStateOf("") }
    val listState = rememberLazyListState()

    // Follow the conversation down as it grows. Keyed on the count rather than the
    // list so that nothing re-scrolls when a message is only marked undelivered.
    LaunchedEffect(messages.size, remoteTyping) {
        val lastIndex = messages.lastIndex
        if (lastIndex >= 0) listState.animateScrollToItem(lastIndex)
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            // Without this the composer sits behind the keyboard, which on a text
            // call is the whole interface.
            .imePadding()
            .padding(horizontal = 20.dp),
    ) {
        Spacer(modifier = Modifier.height(32.dp))

        // No clock. A chat is untimed, and a 48sp countdown over a conversation someone
        // is having at 3am was the single loudest thing on the screen.
        Column {
            Text(
                text = if (callInfo.isListener) "Caller #${callInfo.participantId}"
                else "Listener #${callInfo.participantId}",
                style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Bold),
                color = MaterialTheme.colorScheme.onBackground,
            )
            Text(
                // Same words as the incoming-preview chip, deliberately: this is the
                // one promise the mode makes, and it should read identically wherever
                // it appears.
                text = "Chat · no voice",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        Spacer(modifier = Modifier.height(16.dp))

        when (callState) {
            CallState.CONNECTING -> ConnectionStatusBanner(isReconnecting = false)
            CallState.RECONNECTING -> ConnectionStatusBanner(
                isReconnecting = true,
                isDoubtful = CallClock.isOutageDoubtful(outageSeconds),
            )
            else -> Unit
        }

        Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
            if (messages.isEmpty()) {
                // The opening silence of a text conversation is longer than a voice
                // one and reads as nothing happening. Say what the screen is for.
                Text(
                    text = if (callInfo.isListener) {
                        "They may take a moment to find the words.\nYou could say hello."
                    } else {
                        "Take your time. Start with one sentence."
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.align(Alignment.Center).padding(32.dp),
                )
            }

            LazyColumn(
                state = listState,
                modifier = Modifier.fillMaxSize(),
                // Bottom-aligned, which only shows when the conversation is shorter
                // than the screen. Left on the default Top, the first few lines of a
                // conversation sat against the header with a third of a screen of
                // empty space between them and the composer — the opposite of every
                // chat interface anyone has used, and worst exactly at the opening,
                // where the screen already risks reading as nothing happening.
                verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.Bottom),
            ) {
                items(messages, key = { it.id }) { message ->
                    MessageBubble(message, onRetry = { onRetry(message) })
                }
            }
        }

        // The substitute for hearing someone breathe. The consistent criticism of
        // text-based support is the absence of the cues a voice call gives away for
        // free; without this, thirty seconds spent composing a hard sentence is
        // indistinguishable from the other person having left.
        Text(
            text = if (remoteTyping) "typing…" else " ",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            // Top padding because the transcript is bottom-aligned: without it the
            // last bubble and this line touch.
            modifier = Modifier.padding(start = 4.dp, top = 6.dp, bottom = 4.dp),
        )

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.Bottom,
        ) {
            OutlinedTextField(
                value = draft,
                onValueChange = { updated ->
                    draft = updated.take(ChatCodec.MAX_MESSAGE_CHARS)
                    // Only a change is actually sent — CallManager filters — so this
                    // is not a frame per keystroke.
                    onTypingChange(draft.isNotBlank())
                },
                modifier = Modifier.weight(1f).heightIn(max = 160.dp),
                placeholder = { Text("Type what you want to say") },
                // Deliberately NOT ImeAction.Send. Enter inserts a newline, and
                // sending is a separate deliberate tap: people write several lines
                // when something is hard to say, and a keyboard that fires off half
                // a thought is the wrong instrument for this conversation.
                enabled = chatReady,
                maxLines = 6,
            )

            Spacer(modifier = Modifier.size(8.dp))

            val canSend = chatReady && draft.isNotBlank()
            IconButton(
                onClick = {
                    onSend(draft)
                    draft = ""
                },
                enabled = canSend,
                modifier = Modifier
                    .size(52.dp)
                    .semantics { contentDescription = "Send message" },
                colors = IconButtonDefaults.filledIconButtonColors(
                    containerColor = MaterialTheme.colorScheme.primary,
                    contentColor = MaterialTheme.colorScheme.onPrimary,
                ),
            ) {
                Icon(Icons.AutoMirrored.Filled.Send, contentDescription = null)
            }
        }

        if (!chatReady && callState == CallState.CONNECTED) {
            // Connected but the channel is not open. Said plainly, because a
            // disabled send button with no explanation reads as the app being broken.
            Text(
                text = "Still opening the connection…",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(top = 4.dp),
            )
        }

        // We asked. Our own microphone is still closed, and the copy says "asked"
        // rather than "switching" so it cannot read as though they had agreed.
        if (escalation is CallEscalation.Escalation.Requested) {
            Text(
                text = CallEscalationCopy.WAITING,
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(top = 8.dp),
            )
        }

        // They asked us. NOTHING has happened on this device yet. The body and the
        // accept button both name the microphone, because this person chose text for
        // a reason and tapping is how that reason gets overridden.
        if (escalation is CallEscalation.Escalation.Invited) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 12.dp)
                    .background(
                        MaterialTheme.colorScheme.surfaceVariant,
                        RoundedCornerShape(16.dp),
                    )
                    .padding(16.dp),
            ) {
                Text(
                    CallEscalationCopy.INVITED_TITLE,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                )
                Spacer(modifier = Modifier.height(4.dp))
                Text(
                    CallEscalationCopy.INVITED_BODY,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Spacer(modifier = Modifier.height(12.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    // Declining is listed FIRST and as a full button, not a dismiss.
                    // Staying on text is not the lesser option here.
                    OutlinedButton(onClick = onDeclineVoice) {
                        Text(CallEscalationCopy.INVITED_DECLINE)
                    }
                    Button(onClick = onAcceptVoice) {
                        Text(CallEscalationCopy.INVITED_ACCEPT)
                    }
                }
            }
        }

        Spacer(modifier = Modifier.height(12.dp))

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterHorizontally),
        ) {
            // The call icon appears ONLY when CallEscalation says a request can
            // actually be sent. A permanently visible button that silently does
            // nothing while reconnecting is worse than no button: it teaches the
            // person that tapping does not work.
            if (CallEscalation.canRequest(
                    isTextMode = true,
                    callState = callState,
                    chatReady = chatReady,
                    escalation = escalation,
                )
            ) {
                IconButton(
                    onClick = onRequestVoice,
                    modifier = Modifier
                        .size(52.dp)
                        .semantics { contentDescription = CallEscalationCopy.ICON_DESCRIPTION },
                    colors = IconButtonDefaults.filledIconButtonColors(
                        containerColor = MaterialTheme.colorScheme.surfaceVariant,
                        contentColor = MaterialTheme.colorScheme.onSurfaceVariant,
                    ),
                ) {
                    Icon(Icons.Outlined.Call, contentDescription = null)
                }
            }

            IconButton(
                onClick = onEmergencyExit,
                modifier = Modifier
                    .size(52.dp)
                    .semantics { contentDescription = "Leave this conversation and report it" },
                colors = IconButtonDefaults.filledIconButtonColors(
                    containerColor = MaterialTheme.colorScheme.surfaceVariant,
                    contentColor = MaterialTheme.colorScheme.onSurfaceVariant,
                ),
            ) {
                Icon(Icons.Outlined.Warning, contentDescription = null)
            }

            IconButton(
                onClick = onEndCall,
                modifier = Modifier
                    .size(52.dp)
                    .semantics { contentDescription = "End this conversation" },
                colors = IconButtonDefaults.filledIconButtonColors(
                    containerColor = MaterialTheme.colorScheme.error,
                    contentColor = MaterialTheme.colorScheme.onError,
                ),
            ) {
                Icon(Icons.Default.CallEnd, contentDescription = null)
            }
        }

        Spacer(modifier = Modifier.height(16.dp))
    }
}

/** Stands in for a photo this screen holds but cannot load. */
private const val PHOTO_PLACEHOLDER = "Photo"

@Composable
// internal, not private: ThreadScreen renders the same transcript outside a call, and a
// second bubble would be a second answer to "what does a refused photo look like". D8's
// distinction between NOT_SENT and REFUSED is drawn here and must be drawn once.
internal fun MessageBubble(
    message: ChatMessage,
    onRetry: () -> Unit,
    /**
     * Turns a mediaId into something Coil can load, or null when this screen cannot.
     *
     * A lambda rather than a url on the message, because the url is AUTHENTICATED:
     * building it needs a conversation id and a bearer token that only the host has.
     * Returning null is a real answer — before the token is known, or in a preview —
     * and renders a labelled placeholder rather than a broken image or a blank bubble.
     */
    imageModelFor: (String) -> Any? = { null },
) {
    val mine = message.fromMe
    // D8: a REFUSED attachment is not retryable. The server looked at the bytes and
    // said no, so the same file will be refused identically, and a tap target here
    // would be a lie with a button on it. Only a transport failure is worth tapping.
    val canRetry = mine && message.delivery == Delivery.NOT_SENT

    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = if (mine) Arrangement.End else Arrangement.Start,
    ) {
        Column(horizontalAlignment = if (mine) Alignment.End else Alignment.Start) {
            Box(
                modifier = Modifier
                    .widthIn(max = 280.dp)
                    .clip(
                        RoundedCornerShape(
                            topStart = 16.dp,
                            topEnd = 16.dp,
                            bottomStart = if (mine) 16.dp else 4.dp,
                            bottomEnd = if (mine) 4.dp else 16.dp,
                        ),
                    )
                    .background(
                        if (mine) MaterialTheme.colorScheme.primaryContainer
                        else MaterialTheme.colorScheme.surfaceVariant,
                    )
                    // The whole bubble is the retry target, not the small red line
                    // under it. Only when there is something to retry, so an
                    // ordinary message is not a silent button.
                    .then(
                        if (canRetry) {
                            Modifier
                                .clickable(onClick = onRetry)
                                .semantics { contentDescription = "Send this message again" }
                        } else {
                            Modifier
                        },
                    )
                    .padding(horizontal = 14.dp, vertical = 10.dp),
            ) {
                Column {
                    // A photo, when there is one. 007's CHECK allows a message with a
                    // media id and NO body, so neither half may assume the other is
                    // present.
                    message.mediaId?.let { id ->
                        val model = imageModelFor(id)
                        if (model == null) {
                            // Honest rather than broken: we have a photo and cannot
                            // show it here. A spinner would promise it is coming and a
                            // broken-image glyph would say it is damaged, and neither
                            // is what happened.
                            Text(
                                text = PHOTO_PLACEHOLDER,
                                style = MaterialTheme.typography.bodyLarge,
                                color = if (mine) MaterialTheme.colorScheme.onPrimaryContainer
                                else MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        } else {
                            AsyncImage(
                                model = model,
                                contentDescription = PHOTO_PLACEHOLDER,
                                contentScale = ContentScale.Fit,
                                modifier = Modifier
                                    .heightIn(max = 220.dp)
                                    .clip(RoundedCornerShape(10.dp)),
                            )
                        }
                        if (message.text.isNotBlank()) Spacer(Modifier.height(6.dp))
                    }

                    if (message.text.isNotBlank()) {
                        Text(
                            text = message.text,
                            style = MaterialTheme.typography.bodyLarge,
                            color = if (mine) MaterialTheme.colorScheme.onPrimaryContainer
                            else MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }

            // A message that did not arrive says so. Showing it as sent would let
            // someone believe they had said the hardest thing they had to say.
            //
            // Three states, three sentences. The refusal names the photo rather than
            // the message, and does NOT say "try again": D8 chose to make the refusal
            // visible, and a visible refusal that invites the same file back is worse
            // than silence, because the person tries twice and learns nothing.
            when (message.delivery) {
                Delivery.NOT_SENT -> Text(
                    text = "Not sent — tap and try again",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.error,
                    modifier = Modifier.padding(top = 2.dp, end = 4.dp),
                )

                Delivery.REFUSED -> Text(
                    text = QuietChatCopy.photoRefused(message.refusedReason),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.error,
                    modifier = Modifier.padding(top = 2.dp, end = 4.dp),
                )

                Delivery.SENT -> Unit
            }
        }
    }
}

/** The chat's own words, asserted in tests rather than only rendered. */
object QuietChatCopy {
    /**
     * What a refused photo says.
     *
     * The server's reason is used when it gave one — "too large", "not a photo we can
     * send" — because a specific reason is actionable and a generic one is not. It
     * never ends in "try again": the bytes were judged, and sending them back changes
     * nothing. D8 made this refusal visible on purpose; making it visible AND useless
     * would have been worse than leaving it silent.
     */
    fun photoRefused(reason: String?): String =
        if (reason.isNullOrBlank()) "Photo could not be sent" else "Photo could not be sent — $reason"
}
