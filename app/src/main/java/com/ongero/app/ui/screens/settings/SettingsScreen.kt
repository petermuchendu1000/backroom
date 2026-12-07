package com.ongero.app.ui.screens.settings

import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Block
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.GraphicEq
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material.icons.filled.Star
import androidx.compose.material.icons.filled.Tune
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import com.ongero.app.data.PreferencesManager
import com.ongero.app.data.api.AccountWipe
import com.ongero.app.data.api.DeviceState
import com.ongero.app.data.api.Outcome
import com.ongero.app.data.api.SharedPrefsTokenStore
import com.ongero.app.data.api.StepResult
import com.ongero.app.data.api.WipeReport
import com.ongero.app.data.api.WipeStep
import com.ongero.app.ui.theme.OngeroTheme

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(
    preferencesManager: PreferencesManager,
    onBack: () -> Unit = {},
    onNavigateToBoundaries: () -> Unit = {},
    onNavigateToBlockedUsers: () -> Unit = {},
    onNavigateToSubscription: () -> Unit = {},
    /**
     * Delete the server's account row, with the bearer this device still holds.
     *
     * Supplied by the host because this screen has no API client, and because the
     * default cannot do it: ApiClient has `get` and `post` only
     * (ApiClient.kt:66-81), and `DELETE /users/me` needs a DELETE. Until something
     * passes a real one, the step reports itself as retryably failed and
     * [AccountWipe] therefore stops before it destroys anything — which is why the
     * person is told to try again rather than told their data is gone.
     */
    deleteServerAccount: suspend () -> StepResult = { SERVER_DELETE_UNAVAILABLE },
    /** D6's pending-keep plaintext transcript, if this build has written one. */
    pendingTranscript: () -> java.io.File? = { null },
) {
    val context = LocalContext.current
    val incomingPreviewsEnabled by preferencesManager.incomingPreviewsFlow.collectAsState()
    val tipsRemindersEnabled by preferencesManager.tipsRemindersFlow.collectAsState()
    val lastSeenEnabled by preferencesManager.lastSeenFlow.collectAsState()

    val scope = rememberCoroutineScope()
    var showDeleteDialog by remember { mutableStateOf(false) }
    var showExportDialog by remember { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
    ) {
        TopAppBar(
            title = {
                Text(
                    text = "Settings",
                    style = MaterialTheme.typography.titleLarge
                )
            },
            navigationIcon = {
                IconButton(onClick = onBack) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Filled.ArrowBack,
                        contentDescription = "Back"
                    )
                }
            },
            colors = TopAppBarDefaults.topAppBarColors(
                containerColor = MaterialTheme.colorScheme.background
            )
        )

        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp)
        ) {
            // ── PRIVACY & SAFETY ───────────────────────────────
            SettingsSectionHeader(title = "PRIVACY & SAFETY")

            SettingsItem(
                icon = Icons.Filled.GraphicEq,
                title = "Voice Anonymization",
                subtitle = "Basic (mandatory)",
                onClick = {
                    Toast.makeText(context, "Voice anonymization is always on for your safety", Toast.LENGTH_SHORT).show()
                }
            )
            SettingsItem(
                icon = Icons.Filled.Block,
                title = "Blocked Users",
                subtitle = "${preferencesManager.blockedUsers.size} blocked",
                onClick = onNavigateToBlockedUsers
            )
            SettingsToggleItem(
                icon = Icons.Filled.Schedule,
                title = SettingsCopy.LAST_SEEN_TITLE,
                subtitle = SettingsCopy.LAST_SEEN_SUBTITLE,
                isChecked = lastSeenEnabled,
                onCheckedChange = { enabled -> preferencesManager.lastSeenEnabled = enabled }
            )

            Spacer(modifier = Modifier.height(24.dp))

            // ── LISTENING PREFERENCES ──────────────────────────
            SettingsSectionHeader(title = "LISTENING PREFERENCES")

            SettingsItem(
                icon = Icons.Filled.Tune,
                title = "My Boundaries",
                subtitle = "Topics, intensity, duration",
                onClick = onNavigateToBoundaries
            )

            Spacer(modifier = Modifier.height(24.dp))

            // ── NOTIFICATIONS ──────────────────────────────────
            SettingsSectionHeader(title = "NOTIFICATIONS")

            SettingsToggleItem(
                icon = Icons.Filled.Notifications,
                title = "Incoming Previews",
                subtitle = "Get notified when someone needs to talk",
                isChecked = incomingPreviewsEnabled,
                onCheckedChange = { enabled ->
                    preferencesManager.incomingPreviewsEnabled = enabled
                    Toast.makeText(
                        context,
                        if (enabled) "Preview notifications enabled" else "Preview notifications disabled",
                        Toast.LENGTH_SHORT
                    ).show()
                }
            )
            SettingsToggleItem(
                icon = Icons.Filled.Notifications,
                title = "Tips & Reminders",
                subtitle = "Helpful tips and occasional reminders",
                isChecked = tipsRemindersEnabled,
                onCheckedChange = { enabled ->
                    preferencesManager.tipsRemindersEnabled = enabled
                    Toast.makeText(context, if (enabled) "Tips enabled" else "Tips disabled", Toast.LENGTH_SHORT).show()
                }
            )

            Spacer(modifier = Modifier.height(24.dp))

            // ── APP ────────────────────────────────────────────
            SettingsSectionHeader(title = "APP")

            SettingsItem(
                icon = Icons.Filled.Star,
                title = "Ongero Plus",
                subtitle = if (preferencesManager.isSubscriptionActive())
                    "Active — ${preferencesManager.subscriptionTier}" else "Unlock more features",
                onClick = onNavigateToSubscription
            )

            Spacer(modifier = Modifier.height(24.dp))

            // ── ACCOUNT ────────────────────────────────────────
            SettingsSectionHeader(title = "ACCOUNT")

            SettingsItem(
                icon = Icons.Filled.Download,
                title = "Export My Data",
                subtitle = "Download your data",
                onClick = { showExportDialog = true }
            )
            SettingsItem(
                icon = Icons.Filled.Delete,
                title = "Delete Account",
                // Not "all data": a report made about you outlives the account (D7).
                subtitle = "Delete your account and your data",
                onClick = { showDeleteDialog = true },
                isDestructive = true
            )

            Spacer(modifier = Modifier.height(32.dp))

            // Version
            Text(
                text = "Version 1.0.0",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.fillMaxWidth(),
                textAlign = TextAlign.Center
            )

            Spacer(modifier = Modifier.height(32.dp))
        }
    }

    if (showExportDialog) {
        ExportDataDialog(
            onDismiss = { showExportDialog = false },
            onExport = {
                showExportDialog = false
                val data = preferencesManager.exportUserData()
                Toast.makeText(context, "Data exported: ${data.size} items", Toast.LENGTH_LONG).show()
            }
        )
    }

    if (showDeleteDialog) {
        DeleteAccountDialog(
            onDismiss = { showDeleteDialog = false },
            onDelete = {
                showDeleteDialog = false
                // Off the main thread, and in a scope tied to this composition. The
                // wipe is all I/O — one HTTPS request, a file delete and two
                // SharedPreferences commits — and it used to run inline in this click
                // handler, which was only survivable because the server step could
                // not actually reach the network. Now that it can, running it here
                // would block the UI thread on a request with a 30s timeout.
                scope.launch {
                    val report = withContext(Dispatchers.IO) {
                        runAccountWipe(
                            preferencesManager = preferencesManager,
                            tokenStore = SharedPrefsTokenStore(context),
                            deleteServerAccount = deleteServerAccount,
                            pendingTranscript = pendingTranscript(),
                        )
                    }
                    Toast.makeText(context, SettingsCopy.wipeResult(report), Toast.LENGTH_LONG).show()
                }
            }
        )
    }
}

/**
 * The doing, as a thin shell over [AccountWipe]'s decision.
 *
 * Nothing here chooses an order or decides what the person is told: the step list and
 * the [Outcome] come out of AccountWipe, which AccountWipeTest exercises on the JVM.
 * This function only performs each step and reports whether it worked.
 */
private suspend fun runAccountWipe(
    preferencesManager: PreferencesManager,
    tokenStore: SharedPrefsTokenStore,
    deleteServerAccount: suspend () -> StepResult,
    pendingTranscript: java.io.File?,
): WipeReport {
    val state = DeviceState(
        hasServerAccount = tokenStore.serverUserId != null,
        hasAuthToken = tokenStore.accessToken != null,
        hasPendingTranscriptFile = pendingTranscript?.exists() == true,
    )

    return AccountWipe.wipe(state) { step ->
        when (step) {
            WipeStep.DELETE_SERVER_ACCOUNT -> deleteServerAccount()

            WipeStep.DELETE_PENDING_TRANSCRIPT -> {
                // delete() is false for a file that is already gone, which is success
                // here, so the test is existence afterwards rather than the return.
                pendingTranscript?.delete()
                if (pendingTranscript?.exists() == true) {
                    StepResult.Failed(retryable = true, message = "Could not delete the saved transcript.")
                } else {
                    StepResult.Ok
                }
            }

            // This step used to return Ok unconditionally while CLEAR_SESSION below
            // was verified — and this is the step that destroys `anonymous_user_id`,
            // the key SharedPrefsTokenStore.legacyId() (SessionManager.kt:61-63)
            // would otherwise adopt to authenticate straight back into the deleted
            // account. So the one step nobody checked was the one guarding the
            // resurrection path. Now commit()'s verdict is read, and the key's
            // absence is confirmed independently of it.
            WipeStep.CLEAR_APP_PREFERENCES -> {
                val committed = preferencesManager.clear()
                if (!committed || preferencesManager.anonymousUserId != null) {
                    StepResult.Failed(
                        retryable = true,
                        message = "Could not clear this phone's saved settings.",
                    )
                } else {
                    StepResult.Ok
                }
            }

            WipeStep.CLEAR_SESSION -> {
                val committed = tokenStore.clear()
                if (!committed || tokenStore.accessToken != null) {
                    StepResult.Failed(retryable = true, message = "Could not clear the session.")
                } else {
                    StepResult.Ok
                }
            }
        }
    }
}

private val SERVER_DELETE_UNAVAILABLE = StepResult.Failed(
    retryable = true,
    message = "This build cannot reach the server to delete the account.",
)

// ═══════════════════════════════════════════════════════════════
// COPY
//
// Here, as plain strings, rather than inside the composables, because
// the words are the product and belong under test as words — not because
// Robolectric is unavailable (build.gradle.kts:223-225 excludes the screenshot
// package, not Robolectric). So a
// sentence written inside a @Composable is a sentence no test in this project can
// read. These three are the ones that make a promise, and SettingsCopyTest holds
// each of them to what the owner actually decided.
// ═══════════════════════════════════════════════════════════════

object SettingsCopy {

    const val LAST_SEEN_TITLE = "Last Seen"

    /**
     * Owner decision D4: `users.last_seen_enabled` gates both directions — a query by
     * a user whose flag is false returns nobody else's last seen either. A subtitle
     * that only mentions hiding yours describes half the switch, and the person finds
     * out about the other half by noticing something has gone missing.
     */
    const val LAST_SEEN_SUBTITLE = "Show when you were last online. Turn it off and you stop seeing everyone else's too."

    /**
     * Owner decision D7: `report_evidence` keeps a 90-day pairing envelope that
     * survives both accounts. While that is true, "permanently delete all your data"
     * is not, and this dialog is the last thing a person reads before deciding.
     */
    /**
     * "One thing stays" was false, and measurably so.
     *
     * Three kinds of row outlive a deletion, not one. 005_delete_account_fks.sql
     * repoints calls.sharer_id/listener_id to a tombstone user and nulls
     * feedbacks.by_user_id and audit_logs.user_id — all ON DELETE SET DEFAULT or
     * SET NULL, none of them CASCADE — and 006 nulls calls.share_id so the call row
     * survives the share going with its owner. Measured on PostgreSQL 15.20:
     * deleting a user who had a call, a feedback and an audit entry leaves all three
     * rows present, with the leaver anonymised. deploy/test-migrations.sh case 9b
     * asserts each of those survivals by name.
     *
     * That is deliberate — D9 keeps a call row because it names TWO people, and
     * destroying it would erase the other person's history as a side effect of your
     * deletion. But a dialog that enumerates what goes and then says "one thing
     * stays" is counting wrong, and this is the last thing a person reads before an
     * irreversible choice.
     *
     * Audit logs are not named here on purpose: they record moderation actions, not
     * the person's own activity, and naming them invites a reading ("you keep logs
     * of me") that overstates what is in them. The privacy page enumerates them;
     * this dialog names what the person would recognise as theirs.
     */
    const val DELETE_ACCOUNT_BODY = "This deletes your account, your preferences, your blocked list and your " +
        "subscription status. It cannot be undone.\n\n" +
        "Two things stay. Records of your calls and any feedback you left remain, with nothing linking " +
        "them to you — a call is shared with someone else, and erasing your side would erase theirs. " +
        "And if someone has reported you, that report's evidence is kept for 90 days. " +
        "Deleting your account does not remove it."

    const val DELETE_ACCOUNT_CONFIRM = "Delete Account"

    /**
     * What the person is told afterwards. Only [Outcome.COMPLETE] is allowed to
     * describe anything as removed.
     */
    fun wipeResult(report: WipeReport): String = when (report.outcome) {
        Outcome.COMPLETE ->
            "Account deleted. Your data has been removed from this phone and from our servers."

        Outcome.LOCAL_ONLY ->
            "Deleted from this phone. The server would not accept the request, so your account there " +
                "may still exist. Contact us and we will remove it."

        // "some of your data is still here" was wrong in the state the shipped app
        // actually reaches. The server step runs first, and until ApiClient can issue
        // the DELETE it always fails retryably, so the wipe stops with ZERO steps
        // succeeded — and "some" implies the rest went. It had not. So this branches
        // on what actually succeeded rather than asserting one of the two shapes.
        Outcome.INCOMPLETE ->
            if (report.succeeded.isEmpty()) {
                "That did not finish, and nothing was deleted. Try again when you have a connection."
            } else {
                "That did not finish, and some of your data is still here. " +
                    "Try again when you have a connection."
            }
    }
}

// ═══════════════════════════════════════════════════════════════
// COMPONENTS
// ═══════════════════════════════════════════════════════════════

@Composable
private fun SettingsSectionHeader(title: String) {
    Text(
        text = title,
        style = MaterialTheme.typography.labelMedium.copy(
            fontWeight = FontWeight.Bold,
            letterSpacing = MaterialTheme.typography.labelMedium.letterSpacing
        ),
        color = MaterialTheme.colorScheme.primary,
        modifier = Modifier.padding(vertical = 12.dp)
    )
}

@Composable
private fun SettingsItem(
    icon: ImageVector,
    title: String,
    subtitle: String,
    onClick: () -> Unit,
    isDestructive: Boolean = false
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .clickable(onClick = onClick)
            .padding(vertical = 14.dp, horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp)
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = if (isDestructive) MaterialTheme.colorScheme.error
            else MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(24.dp)
        )
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = title,
                style = MaterialTheme.typography.bodyLarge,
                color = if (isDestructive) MaterialTheme.colorScheme.error
                else MaterialTheme.colorScheme.onBackground
            )
            Text(
                text = subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
        if (!isDestructive) {
            Icon(
                imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight,
                contentDescription = "Navigate",
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(20.dp)
            )
        }
    }
    HorizontalDivider(
        modifier = Modifier.padding(start = 44.dp),
        color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f)
    )
}

@Composable
private fun SettingsToggleItem(
    icon: ImageVector,
    title: String,
    subtitle: String,
    isChecked: Boolean,
    onCheckedChange: (Boolean) -> Unit
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .clickable { onCheckedChange(!isChecked) }
            .padding(vertical = 14.dp, horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp)
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(24.dp)
        )
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = title,
                style = MaterialTheme.typography.bodyLarge,
                color = MaterialTheme.colorScheme.onBackground
            )
            Text(
                text = subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
        Switch(
            checked = isChecked,
            onCheckedChange = onCheckedChange,
            colors = SwitchDefaults.colors(
                checkedTrackColor = MaterialTheme.colorScheme.primary,
                checkedThumbColor = MaterialTheme.colorScheme.onPrimary
            )
        )
    }
    HorizontalDivider(
        modifier = Modifier.padding(start = 44.dp),
        color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f)
    )
}

@Composable
private fun ExportDataDialog(
    onDismiss: () -> Unit,
    onExport: () -> Unit
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(text = "Export Your Data", style = MaterialTheme.typography.titleLarge)
        },
        text = {
            Text(
                text = "This will export your preferences and settings. No call content is stored, so there's nothing else to export.",
                style = MaterialTheme.typography.bodyMedium
            )
        },
        confirmButton = {
            Button(onClick = onExport, shape = RoundedCornerShape(12.dp)) { Text("Export") }
        },
        dismissButton = {
            OutlinedButton(onClick = onDismiss, shape = RoundedCornerShape(12.dp)) { Text("Cancel") }
        },
        shape = RoundedCornerShape(20.dp)
    )
}

@Composable
private fun DeleteAccountDialog(
    onDismiss: () -> Unit,
    onDelete: () -> Unit
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(text = "Delete Account?", style = MaterialTheme.typography.titleLarge)
        },
        text = {
            Text(
                text = SettingsCopy.DELETE_ACCOUNT_BODY,
                style = MaterialTheme.typography.bodyMedium
            )
        },
        confirmButton = {
            Button(
                onClick = onDelete,
                shape = RoundedCornerShape(12.dp),
                colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error)
            ) { Text(SettingsCopy.DELETE_ACCOUNT_CONFIRM) }
        },
        dismissButton = {
            OutlinedButton(onClick = onDismiss, shape = RoundedCornerShape(12.dp)) { Text("Cancel") }
        },
        shape = RoundedCornerShape(20.dp)
    )
}

// ═══════════════════════════════════════════════════════════════
// PREVIEWS
// ═══════════════════════════════════════════════════════════════

@Preview(showBackground = true, showSystemUi = true)
@Composable
fun SettingsScreenPreview() {
    OngeroTheme {
        val context = LocalContext.current
        SettingsScreen(preferencesManager = PreferencesManager(context))
    }
}

@Preview(showBackground = true, showSystemUi = true, uiMode = android.content.res.Configuration.UI_MODE_NIGHT_YES)
@Composable
fun SettingsScreenDarkPreview() {
    OngeroTheme(darkTheme = true) {
        val context = LocalContext.current
        SettingsScreen(preferencesManager = PreferencesManager(context))
    }
}

