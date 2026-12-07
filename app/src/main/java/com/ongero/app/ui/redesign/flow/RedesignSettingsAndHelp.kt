package com.ongero.app.ui.redesign.flow

import android.content.Intent
import android.net.Uri
import android.widget.Toast
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.platform.LocalContext
import com.ongero.app.BuildConfig
import com.ongero.app.data.PreferencesManager
import com.ongero.app.data.api.AccountWipe
import com.ongero.app.data.api.ApiClient
import com.ongero.app.data.api.DeviceState
import com.ongero.app.data.api.SessionManager
import com.ongero.app.data.api.SharedPrefsTokenStore
import com.ongero.app.data.api.StepResult
import com.ongero.app.data.api.UsersApi
import com.ongero.app.data.api.WipeStep
import com.ongero.app.ui.screens.settings.SettingsCopy
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import com.ongero.app.ui.redesign.screens.HelpScreen
import com.ongero.app.ui.redesign.screens.SettingsScreen
import com.ongero.app.ui.screens.help.OngeroFaq
import com.ongero.app.ui.screens.help.KenyaCrisisResources

/**
 * Settings, bound to [PreferencesManager].
 *
 * Export and delete keep the confirm-then-act shape of the original, including the
 * toast that reports what happened; the dialog copy is the screen's own.
 */
@Composable
fun RedesignSettings(
    preferencesManager: PreferencesManager,
    onBack: () -> Unit,
    onBoundaries: () -> Unit,
    onBlockedUsers: () -> Unit,
    onSubscription: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val previews by preferencesManager.incomingPreviewsFlow.collectAsState()
    val tips by preferencesManager.tipsRemindersFlow.collectAsState()

    SettingsScreen(
        blockedCount = preferencesManager.blockedUsers.size,
        previewsEnabled = previews,
        tipsEnabled = tips,
        subscriptionStatus = if (preferencesManager.isSubscriptionActive()) {
            preferencesManager.subscriptionTier
        } else {
            null
        },
        versionName = "Version ${BuildConfig.VERSION_NAME}",
        onBack = onBack,
        onBoundaries = onBoundaries,
        onBlockedUsers = onBlockedUsers,
        onSubscription = onSubscription,
        onPreviewsChanged = { preferencesManager.incomingPreviewsEnabled = it },
        onTipsChanged = { preferencesManager.tipsRemindersEnabled = it },
        onExportData = {
            // "Exported N items" claimed an export that never happened: the map is
            // built and dropped, and nothing leaves the device. Until there is a real
            // export, the toast describes what the person actually has.
            val data = preferencesManager.exportUserData()
            Toast.makeText(
                context,
                "Export is not ready yet. ${data.size} settings are stored on this phone.",
                Toast.LENGTH_LONG,
            ).show()
        },
        onDeleteAccount = {
            // This used to clear `ongero_prefs` and toast "Account deleted".
            //
            // It deleted almost nothing. The bearer token, its expiry, the server's
            // user id and the device id live in `ongero_session`, which that call
            // never touched (SessionManager.kt:87), so the next launch authenticated
            // straight back into the account the person had just been told was gone —
            // and no server row was ever deleted, because nothing issued a DELETE.
            //
            // It now runs the SAME AccountWipe the shipped settings screen runs, so
            // there is one deletion path and one set of words for what happened to it.
            // SettingsCopy.wipeResult only says "removed" for Outcome.COMPLETE.
            scope.launch {
                val report = withContext(Dispatchers.IO) {
                    val store = SharedPrefsTokenStore(context)
                    val api = ApiClient()
                    val users = UsersApi(api, SessionManager(api, store))
                    AccountWipe.wipe(
                        DeviceState(
                            hasServerAccount = store.serverUserId != null,
                            hasAuthToken = store.accessToken != null,
                            hasPendingTranscriptFile = false,
                        ),
                    ) { step ->
                        when (step) {
                            WipeStep.DELETE_SERVER_ACCOUNT -> users.deleteAccountStep()
                            WipeStep.DELETE_PENDING_TRANSCRIPT -> StepResult.Ok
                            WipeStep.CLEAR_APP_PREFERENCES ->
                                if (preferencesManager.clear()) StepResult.Ok
                                else StepResult.Failed(true, "Could not clear your preferences.")
                            WipeStep.CLEAR_SESSION ->
                                if (store.clear()) StepResult.Ok
                                else StepResult.Failed(true, "Could not clear your session.")
                        }
                    }
                }
                Toast.makeText(context, SettingsCopy.wipeResult(report), Toast.LENGTH_LONG).show()
            }
        },
    )
}

/**
 * Help, reading the same verified resource list as the original screen.
 *
 * ACTION_DIAL rather than ACTION_CALL, as before: it opens the dialer with the number
 * filled in, needs no CALL_PHONE permission, and leaves the last step to the person.
 */
@Composable
fun RedesignHelp(onBack: () -> Unit) {
    val context = LocalContext.current

    HelpScreen(
        crisis = KenyaCrisisResources.primaryResources,
        more = KenyaCrisisResources.specializedResources,
        faqs = OngeroFaq.allFaqs,
        onCall = { phone ->
            context.startActivity(
                Intent(Intent.ACTION_DIAL).apply { data = Uri.parse("tel:$phone") },
            )
        },
        onBack = onBack,
    )
}
