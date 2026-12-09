package com.ongero.app.ui.screens.conversations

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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.ongero.app.data.api.ConversationListRules
import com.ongero.app.data.api.ConversationListRules.LastSeen
import com.ongero.app.data.api.ConversationListRules.State

/**
 * The words on this screen, apart from the ones [ConversationListRules] decides.
 *
 * Here rather than inline for the reason SettingsCopy exists: these sentences make
 * promises, and a promise that lives inside a composable can only be checked by
 * rendering it.
 */
object ConversationListCopy {
    const val TITLE = "Conversations"

    /**
     * The empty state. It says WHY the list is empty, because "No conversations" would
     * read as a failure on a screen the person has probably just been sent to.
     */
    const val EMPTY_TITLE = "Nothing kept yet"
    const val EMPTY_BODY =
        "A conversation stays here only if you both chose to keep it when the call ended."

    const val ERROR_TITLE = "Could not load your conversations"
    const val RETRY = "Try again"

    /**
     * What a closed conversation says. It REMAINS IN THE LIST on purpose: the other
     * person leaving is a thing that happened to you, and a thread that silently
     * vanished would read as your own data being lost.
     */
    const val GONE_LABEL = "Ended"

    /**
     * Shown while both people have not yet agreed to keep it. The deadline is real —
     * an unkept conversation is swept — so the copy may not imply it will wait.
     */
    const val PENDING_LABEL = "Waiting for them to keep it"
}

/** Everything the screen needs, with no API type in it, so it renders anywhere. */
sealed interface ConversationListState {
    data object Loading : ConversationListState
    /**
     * [canRetry] is false when repeating the request unchanged cannot work — a 4xx or a
     * rejected token. The button is then absent rather than disabled, for the reason
     * ConversationListRules.failure gives: an action that can only fail again is worse
     * than no action. Defaulted so a caller that has not decided still renders.
     */
    data class Failed(val message: String, val canRetry: Boolean = true) : ConversationListState
    data class Ready(val rows: List<ConversationItem>) : ConversationListState
}

/**
 * One row, already decided.
 *
 * Deliberately NOT the wire type. Every judgement — what the state means, whether a
 * last-active day may be shown at all, what the badge says — is made by
 * [ConversationListRules] before it reaches here, so the composable has nothing left to
 * get wrong and the rules stay testable on the JVM.
 */
data class ConversationItem(
    val id: String,
    val peerLabel: String,
    val state: State,
    val lastSeen: LastSeen,
    val hint: String,
    val badge: String?,
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ConversationListScreen(
    state: ConversationListState,
    onBack: () -> Unit = {},
    onOpen: (ConversationItem) -> Unit = {},
    onRetry: () -> Unit = {},
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background),
    ) {
        TopAppBar(
            title = { Text(ConversationListCopy.TITLE, fontWeight = FontWeight.SemiBold) },
            navigationIcon = {
                IconButton(onClick = onBack) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
                }
            },
        )

        when (state) {
            is ConversationListState.Loading ->
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator()
                }

            is ConversationListState.Failed ->
                Centred {
                    Text(
                        ConversationListCopy.ERROR_TITLE,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        // Explicit, because the ambient content colour inside this Box
                        // is not onSurface. Without it the heading rendered dark on a
                        // dark background and was effectively invisible, while the
                        // body underneath — which DOES set a colour — stayed legible.
                        // Caught by looking at the screenshot, not by any test.
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                    Spacer(Modifier.height(8.dp))
                    Text(
                        state.message,
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        textAlign = TextAlign.Center,
                    )
                    if (state.canRetry) {
                        Spacer(Modifier.height(20.dp))
                        OutlinedButton(onClick = onRetry) { Text(ConversationListCopy.RETRY) }
                    }
                }

            is ConversationListState.Ready ->
                if (state.rows.isEmpty()) {
                    Centred {
                        Text(
                            ConversationListCopy.EMPTY_TITLE,
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            // See the note on ERROR_TITLE: same defect, same fix.
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                        Spacer(Modifier.height(8.dp))
                        Text(
                            ConversationListCopy.EMPTY_BODY,
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            textAlign = TextAlign.Center,
                        )
                    }
                } else {
                    LazyColumn(Modifier.fillMaxSize()) {
                        items(state.rows, key = { it.id }) { row ->
                            ConversationRowView(row, onOpen)
                            HorizontalDivider(
                                modifier = Modifier.padding(start = 20.dp),
                                color = MaterialTheme.colorScheme.outlineVariant,
                            )
                        }
                    }
                }
        }
    }
}

@Composable
private fun Centred(content: @Composable () -> Unit) {
    Box(Modifier.fillMaxSize().padding(horizontal = 40.dp), contentAlignment = Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) { content() }
    }
}

@Composable
private fun ConversationRowView(row: ConversationItem, onOpen: (ConversationItem) -> Unit) {
    // A closed conversation is shown and is READABLE — the transcript is on this phone —
    // but it is not a live thread. The row still opens; what it opens is a read-only
    // view, which is the screen's job to honour, not this list's.
    val dimmed = row.state != State.KEPT

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable { onOpen(row) }
            .padding(horizontal = 20.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    row.peerLabel,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = if (dimmed) MaterialTheme.colorScheme.onSurfaceVariant
                    else MaterialTheme.colorScheme.onSurface,
                )
                if (row.state == State.GONE) {
                    Spacer(Modifier.size(8.dp))
                    Text(
                        ConversationListCopy.GONE_LABEL,
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            Spacer(Modifier.height(2.dp))
            Text(
                row.hint,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            // Last seen is rendered ONLY when the rules produced a Day. Hidden means
            // either side has it switched off (D4 is reciprocal), and there is no
            // substitute string: an "Offline" or a dash here would state something the
            // server did not say about someone who may be reading right now.
            val seen = row.lastSeen
            if (seen is LastSeen.Day) {
                Spacer(Modifier.height(2.dp))
                Text(
                    seen.label,
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (row.state == State.PENDING_KEEP) {
                Spacer(Modifier.height(2.dp))
                Text(
                    ConversationListCopy.PENDING_LABEL,
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.tertiary,
                )
            }
        }

        row.badge?.let { badge ->
            Box(
                modifier = Modifier
                    .background(MaterialTheme.colorScheme.primary, CircleShape)
                    .padding(horizontal = 8.dp, vertical = 3.dp),
            ) {
                Text(
                    badge,
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.Bold,
                    color = MaterialTheme.colorScheme.onPrimary,
                )
            }
        }
    }
}

/**
 * Turn what the server sent into what the screen shows.
 *
 * The ONLY place a wire row becomes a rendered row, so there is one answer to each
 * question rather than one per composable. Pure and tested, for the same reason
 * [ConversationListRules] is: these are decisions, and a decision inside a composable
 * can only be checked by rendering it.
 */
object ConversationListMapper {

    /**
     * @param myUserId this device's server id, used ONLY to decide whether the last
     *   message was ours. Null before the device has authenticated, in which case the
     *   hint says "New message" rather than guessing.
     */
    fun toItem(
        row: com.ongero.app.data.api.ConversationRow,
        myUserId: String?,
        today: java.time.LocalDate,
        zone: java.time.ZoneId = java.time.ZoneId.systemDefault(),
    ): ConversationItem? {
        // A row with no id cannot be keyed, opened or acked. Dropping it is better than
        // rendering a tappable thing that leads nowhere — and LazyColumn's `key` would
        // throw on a duplicate null anyway.
        val id = row.id ?: return null
        val state = ConversationListRules.stateOf(row.state)

        return ConversationItem(
            id = id,
            // The peer has no name and must not acquire one. The id is shortened for
            // reading, not for secrecy: it is already an opaque uuid.
            peerLabel = row.peerId?.let { "Listener #${it.takeLast(4)}" } ?: "Listener",
            state = state,
            lastSeen = ConversationListRules.lastSeen(row.peerLastActiveDay, today, zone),
            hint = ConversationListRules.lastMessageHint(
                lastHasMedia = row.lastHasMedia,
                lastSenderIsMe = myUserId != null && row.lastSenderId == myUserId,
            ),
            // No badge on a conversation nobody can reply to. An unread count on a
            // thread that is over is a prompt to do something that is not possible.
            badge = if (state == State.GONE) null else ConversationListRules.unreadBadge(row.unread),
        )
    }

    fun toItems(
        rows: List<com.ongero.app.data.api.ConversationRow>,
        myUserId: String?,
        today: java.time.LocalDate,
        zone: java.time.ZoneId = java.time.ZoneId.systemDefault(),
    ): List<ConversationItem> = rows.mapNotNull { toItem(it, myUserId, today, zone) }

    /**
     * Turn what the call returned into what the screen renders.
     *
     * Here rather than in the navigation graph so the screen's whole input is decided in
     * one tested place. A `when` over ApiResult inside a composable would be a judgement
     * that can only be checked by rendering it, which is the thing this object exists to
     * avoid.
     */
    fun toState(
        result: com.ongero.app.data.api.ApiResult<Array<com.ongero.app.data.api.ConversationRow>>,
        myUserId: String?,
        today: java.time.LocalDate,
        zone: java.time.ZoneId = java.time.ZoneId.systemDefault(),
    ): ConversationListState = when (result) {
        is com.ongero.app.data.api.ApiResult.Ok ->
            // An empty array is a SUCCESSFUL answer, and reaches the screen's
            // "Nothing kept yet" state through Ready. Routing it to Failed would tell
            // someone something went wrong when the server answered perfectly.
            ConversationListState.Ready(toItems(result.value.toList(), myUserId, today, zone))

        is com.ongero.app.data.api.ApiResult.Err -> {
            // The rule's sentence, NOT result.message. The raw one is safe to show but
            // describes the transport ("401", "no route to host"); the rule's describes
            // what the person can do about it, and decides whether a retry is offered
            // at all.
            val failure = ConversationListRules.failure(result.failure)
            ConversationListState.Failed(failure.message, failure.canRetry)
        }
    }
}
