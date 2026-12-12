package com.ongero.app.navigation

import android.util.Log
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.runtime.rememberCoroutineScope
import com.ongero.app.data.api.ApiClient
import com.ongero.app.data.api.ApiResult
import com.ongero.app.data.api.ConversationListRules
import com.ongero.app.data.api.ConversationsApi
import com.ongero.app.data.api.SessionManager
import com.ongero.app.data.api.SharedPrefsTokenStore
import com.ongero.app.data.api.ThreadCopy
import com.ongero.app.data.api.ThreadRules
import com.ongero.app.data.api.UsersApi
import com.ongero.app.data.network.ChatMessage
import com.ongero.app.ui.screens.conversations.ConversationItem
import com.ongero.app.ui.screens.conversations.ConversationListMapper
import com.ongero.app.ui.screens.conversations.ConversationListScreen
import com.ongero.app.ui.screens.conversations.ConversationListState
import com.ongero.app.ui.screens.conversations.ThreadScreen
import java.time.LocalDate
import kotlinx.coroutines.launch
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NavHostController
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.navArgument
import com.ongero.app.data.PreferencesManager
import com.ongero.app.data.network.CallManager
import com.ongero.app.BuildConfig
import com.ongero.app.ui.payment.PaymentDialog
import com.ongero.app.ui.payment.PlusPaymentViewModel
import com.ongero.app.ui.redesign.flow.RedesignHome
import com.ongero.app.ui.redesign.flow.RedesignInCall
import com.ongero.app.ui.redesign.flow.RedesignOnboarding
import com.ongero.app.ui.redesign.flow.RedesignBlockedPeople
import com.ongero.app.ui.redesign.flow.RedesignBoundaries
import com.ongero.app.ui.redesign.flow.RedesignHelp
import com.ongero.app.ui.redesign.flow.RedesignPlus
import com.ongero.app.ui.redesign.flow.RedesignSettings
import com.ongero.app.ui.redesign.flow.RedesignSharerFlow
import com.ongero.app.ui.redesign.screens.AfterCallScreen
import com.ongero.app.ui.redesign.screens.CallFeeling
import com.ongero.app.ui.redesign.screens.RecognitionCheckScreen as RedesignRecognitionCheckScreen
import com.ongero.app.ui.redesign.screens.ReportScreen
import com.ongero.app.ui.redesign.screens.SplashScreen as RedesignSplashScreen
import com.ongero.app.ui.redesign.theme.RedesignTheme
import com.ongero.app.ui.screens.call.CallInfo
import com.ongero.app.ui.screens.call.InCallScreen
import com.ongero.app.ui.screens.feedback.PostCallFeedbackScreen
import com.ongero.app.ui.screens.feedback.RecognitionCheckScreen
import com.ongero.app.ui.screens.feedback.ReportProblemScreen
import com.ongero.app.ui.screens.help.HelpResourcesScreen
import com.ongero.app.ui.screens.home.HomeScreen
import com.ongero.app.ui.screens.listener.SetBoundariesScreen
import com.ongero.app.ui.screens.onboarding.OnboardingScreen
import com.ongero.app.ui.screens.settings.BlockedUsersScreen
import com.ongero.app.ui.screens.settings.SettingsScreen
import com.ongero.app.ui.screens.settings.SubscriptionPlan
import com.ongero.app.ui.screens.settings.SubscriptionScreen
import com.ongero.app.ui.screens.sharer.SharerFlowScreen
import com.ongero.app.ui.screens.sharer.Topic
import com.ongero.app.ui.screens.splash.SplashScreen

private const val TAG = "OngeroNavGraph"

/**
 * Main Navigation Graph for Ongero app
 */
@Composable
fun OngeroNavGraph(
    navController: NavHostController,
    startDestination: String = Screen.Splash.route
) {
    val context = LocalContext.current
    val preferencesManager = PreferencesManager(context)

    NavHost(
        navController = navController,
        startDestination = startDestination
    ) {
        // ============================================
        // SPLASH & ONBOARDING
        // ============================================

        composable(Screen.Splash.route) {
            if (BuildConfig.REDESIGN_UI) {
                val go: () -> Unit = {
                    val destination = if (preferencesManager.isOnboardingCompleted) {
                        Screen.Home.route
                    } else {
                        Screen.Onboarding.route
                    }
                    navController.navigate(destination) {
                        popUpTo(Screen.Splash.route) { inclusive = true }
                    }
                }
                androidx.compose.runtime.LaunchedEffect(Unit) {
                    kotlinx.coroutines.delay(2000)
                    go()
                }
                RedesignTheme { RedesignSplashScreen() }
                return@composable
            }
            SplashScreen(
                onSplashComplete = {
                    val destination = if (preferencesManager.isOnboardingCompleted) {
                        Screen.Home.route
                    } else {
                        Screen.Onboarding.route
                    }
                    navController.navigate(destination) {
                        popUpTo(Screen.Splash.route) { inclusive = true }
                    }
                }
            )
        }

        composable(Screen.Onboarding.route) {
            val complete: () -> Unit = {
                preferencesManager.isOnboardingCompleted = true
                navController.navigate(Screen.Home.route) {
                    popUpTo(Screen.Onboarding.route) { inclusive = true }
                }
            }
            if (BuildConfig.REDESIGN_UI) {
                RedesignTheme { RedesignOnboarding(onComplete = complete) }
            } else {
                OnboardingScreen(onOnboardingComplete = complete)
            }
        }

        // ============================================
        // HOME
        // ============================================

        composable(Screen.Home.route) {
            if (BuildConfig.REDESIGN_UI) {
                RedesignTheme {
                    RedesignHome(
                        onStartCall = { navController.navigate(Screen.SharerTopic.route) },
                        onSettings = { navController.navigate(Screen.Settings.route) },
                        onHelp = { navController.navigate(Screen.Help.route) },
                        onCallStarted = { callId ->
                            navController.navigate(Screen.InCall.createRoute(callId)) {
                                popUpTo(Screen.Home.route)
                            }
                        },
                    )
                }
                return@composable
            }
            HomeScreen(
                onStartCall = {
                    navController.navigate(Screen.SharerTopic.route)
                },
                onSetBoundaries = {
                    navController.navigate(Screen.Boundaries.route)
                },
                onConversationsClick = {
                    navController.navigate(Screen.Conversations.route)
                },
                onSettingsClick = {
                    navController.navigate(Screen.Settings.route)
                },
                onHelpClick = {
                    navController.navigate(Screen.Help.route)
                },
                onCallStarted = { callId ->
                    Log.d(TAG, "═══════════════════════════════════════════════════")
                    Log.d(TAG, "🚀 HomeScreen.onCallStarted CALLBACK INVOKED")
                    Log.d(TAG, "   Thread: ${Thread.currentThread().name}")
                    Log.d(TAG, "   callId: $callId")
                    Log.d(TAG, "   Current route: ${navController.currentDestination?.route}")
                    Log.d(TAG, "   Navigating to: ${Screen.InCall.createRoute(callId)}")
                    Log.d(TAG, "═══════════════════════════════════════════════════")
                    try {
                        navController.navigate(Screen.InCall.createRoute(callId)) {
                            popUpTo(Screen.Home.route)
                        }
                        Log.d(TAG, "   ✓ Navigation call completed")
                        Log.d(TAG, "   New route: ${navController.currentDestination?.route}")
                    } catch (e: Exception) {
                        Log.e(TAG, "   ❌ NAVIGATION FAILED: ${e.message}", e)
                    }
                }
            )
        }

        // ============================================
        // SHARER FLOW
        // ============================================

        composable(Screen.SharerTopic.route) {
            if (BuildConfig.REDESIGN_UI) {
                RedesignTheme {
                    RedesignSharerFlow(
                        onBack = { navController.popBackStack() },
                        onCallStarted = { callId ->
                            navController.navigate(Screen.InCall.createRoute(callId)) {
                                popUpTo(Screen.Home.route)
                            }
                        },
                    )
                }
                return@composable
            }
            SharerFlowScreen(
                onBack = { navController.popBackStack() },
                onCallStarted = { callId ->
                    Log.d(TAG, "🚀 SharerFlowScreen.onCallStarted called with callId=$callId - navigating to InCall")
                    navController.navigate(Screen.InCall.createRoute(callId)) {
                        popUpTo(Screen.Home.route)
                    }
                }
            )
        }

        // ============================================
        // LISTENER FLOW
        // ============================================

        composable(Screen.ListenerBoundaries.route) {
            if (BuildConfig.REDESIGN_UI) {
                RedesignTheme {
                    RedesignBoundaries(
                        preferencesManager = preferencesManager,
                        onBack = { navController.popBackStack() },
                        onSaved = { navController.popBackStack() },
                    )
                }
                return@composable
            }
            SetBoundariesScreen(
                onBackClick = { navController.popBackStack() },
                onSave = { navController.popBackStack() }
            )
        }

        composable(Screen.Boundaries.route) {
            if (BuildConfig.REDESIGN_UI) {
                RedesignTheme {
                    RedesignBoundaries(
                        preferencesManager = preferencesManager,
                        onBack = { navController.popBackStack() },
                        onSaved = { navController.popBackStack() },
                    )
                }
                return@composable
            }
            SetBoundariesScreen(
                onBackClick = { navController.popBackStack() },
                onSave = { navController.popBackStack() }
            )
        }

        // ============================================
        // IN-CALL
        // ============================================

        composable(
            route = Screen.InCall.route,
            arguments = listOf(navArgument("callId") { type = NavType.StringType })
        ) { backStackEntry ->
            val callId = backStackEntry.arguments?.getString("callId") ?: ""
            Log.d(TAG, "📞 InCallScreen composable entered with callId=$callId")

            if (BuildConfig.REDESIGN_UI) {
                RedesignTheme(night = true) {
                    RedesignInCall(
                        onEndCall = { elapsedSeconds ->
                            navController.navigate(
                                Screen.PostCallFeedback.createRoute(callId, elapsedSeconds)
                            ) { popUpTo(Screen.Home.route) }
                        },
                        onEmergencyExit = {
                            navController.navigate(Screen.ReportProblem.createRoute(callId)) {
                                popUpTo(Screen.Home.route)
                            }
                        },
                    )
                }
                return@composable
            }

            // Get call info from CallManager
            val currentRole by CallManager.currentRole.collectAsState()
            val callDuration by CallManager.currentCallDuration.collectAsState()
            val callTopic by CallManager.currentCallTopic.collectAsState()
            val callIntent by CallManager.currentCallIntent.collectAsState()
            val matchInfo by CallManager.matchInfo.collectAsState()

            Log.d(TAG, "📞 InCallScreen: role=$currentRole, duration=$callDuration, topic=$callTopic")

            // Determine topic enum from string
            val topic = try {
                Topic.valueOf(callTopic?.uppercase()?.replace(" ", "_") ?: "JUST_TALKING")
            } catch (e: Exception) {
                Topic.JUST_TALKING
            }

            InCallScreen(
                callInfo = CallInfo(
                    callId = callId,
                    participantId = matchInfo?.callId?.takeLast(4) ?: "0000",
                    topic = topic,
                    intent = callIntent ?: "Just need someone to talk to",
                    durationMinutes = callDuration,
                    isListener = currentRole == "listener"
                ),
                onEndCall = { elapsedSeconds ->
                    navController.navigate(Screen.PostCallFeedback.createRoute(callId, elapsedSeconds)) {
                        popUpTo(Screen.Home.route)
                    }
                },
                onEmergencyExit = { elapsedSeconds ->
                    // CRITICAL: End the call first before navigating
                    CallManager.endCall()
                    navController.navigate(Screen.ReportProblem.createRoute(callId)) {
                        popUpTo(Screen.Home.route)
                    }
                }
            )
        }

        // ============================================
        // POST-CALL FEEDBACK
        // ============================================

        composable(
            route = Screen.PostCallFeedback.route,
            arguments = listOf(
                navArgument("callId") { type = NavType.StringType },
                navArgument("durationSeconds") { type = NavType.IntType }
            )
        ) { backStackEntry ->
            val callId = backStackEntry.arguments?.getString("callId") ?: ""
            val durationSeconds = backStackEntry.arguments?.getInt("durationSeconds") ?: 0

            if (BuildConfig.REDESIGN_UI) {
                val home: () -> Unit = {
                    navController.navigate(Screen.Home.route) {
                        popUpTo(Screen.Home.route) { inclusive = true }
                    }
                }
                RedesignTheme {
                    AfterCallScreen(
                        onAnswer = { feeling ->
                            if (feeling == CallFeeling.WRONG) {
                                navController.navigate(Screen.ReportProblem.createRoute(callId))
                            } else {
                                home()
                            }
                        },
                        onSkip = home,
                    )
                }
                return@composable
            }

            PostCallFeedbackScreen(
                callDurationSeconds = durationSeconds,
                onSendThanks = {
                    // Send thanks via API
                },
                onReportProblem = {
                    navController.navigate(Screen.ReportProblem.createRoute(callId))
                },
                onDone = { sentiment ->
                    // Optionally show recognition check
                    navController.navigate(Screen.Home.route) {
                        popUpTo(Screen.Home.route) { inclusive = true }
                    }
                }
            )
        }

        composable(Screen.RecognitionCheck.route) {
            if (BuildConfig.REDESIGN_UI) {
                RedesignTheme {
                    RedesignRecognitionCheckScreen(
                        onAnswer = {
                            navController.navigate(Screen.Home.route) {
                                popUpTo(Screen.Home.route) { inclusive = true }
                            }
                        },
                    )
                }
                return@composable
            }
            RecognitionCheckScreen(
                onResponse = { response ->
                    // Log response for analytics
                    navController.navigate(Screen.Home.route) {
                        popUpTo(Screen.Home.route) { inclusive = true }
                    }
                }
            )
        }

        composable(
            route = Screen.ReportProblem.route,
            arguments = listOf(navArgument("callId") { type = NavType.StringType })
        ) { backStackEntry ->
            val callId = backStackEntry.arguments?.getString("callId") ?: ""

            if (BuildConfig.REDESIGN_UI) {
                val home: () -> Unit = {
                    navController.navigate(Screen.Home.route) {
                        popUpTo(Screen.Home.route) { inclusive = true }
                    }
                }
                RedesignTheme {
                    ReportScreen(
                        onBack = home,
                        onSubmit = { reportData ->
                            CallManager.submitReport(
                                callId = callId,
                                reason = reportData.reason.name,
                                details = reportData.details,
                                blockUser = reportData.blockUser,
                            )
                            home()
                        },
                    )
                }
                return@composable
            }

            ReportProblemScreen(
                onBack = {
                    // Navigate to home since the call has already ended
                    navController.navigate(Screen.Home.route) {
                        popUpTo(Screen.Home.route) { inclusive = true }
                    }
                },
                onSubmit = { reportData ->
                    // Submit report via WebSocket signaling
                    CallManager.submitReport(
                        callId = callId,
                        reason = reportData.reason.name,
                        details = reportData.details,
                        blockUser = reportData.blockUser
                    )

                    navController.navigate(Screen.Home.route) {
                        popUpTo(Screen.Home.route) { inclusive = true }
                    }
                }
            )
        }

        // ============================================
        // CONVERSATIONS
        // ============================================
        //
        // Until these two blocks existed, ConversationListScreen was reachable only from
        // its own screenshot test: nothing in this file mentioned it, so a kept
        // conversation had nowhere to be opened from.

        composable(Screen.Conversations.route) {
            // Built here for the reason given on the Settings route: this codebase has
            // no DI container and constructs the pair at the point of use.
            val listContext = LocalContext.current
            val listDeps = remember(listContext) {
                val api = ApiClient()
                val session = SessionManager(api, SharedPrefsTokenStore(listContext))
                session to ConversationsApi(api, session)
            }
            var listState by remember {
                mutableStateOf<ConversationListState>(ConversationListState.Loading)
            }
            // Bumped by the retry button. Keyed into the effect so a retry re-runs the
            // load instead of needing a second code path that could drift from the first.
            var reloads by remember { mutableStateOf(0) }

            LaunchedEffect(reloads) {
                listState = ConversationListMapper.toState(
                    result = listDeps.second.list(),
                    myUserId = listDeps.first.serverUserId,
                    today = LocalDate.now(),
                )
            }

            ConversationListScreen(
                state = listState,
                onBack = { navController.popBackStack() },
                onOpen = { row -> navController.navigate(Screen.Thread.createRoute(row.id)) },
                onRetry = {
                    listState = ConversationListState.Loading
                    reloads++
                },
            )
        }

        composable(
            route = Screen.Thread.route,
            arguments = listOf(navArgument("conversationId") { type = NavType.StringType }),
        ) { backStackEntry ->
            val conversationId = backStackEntry.arguments?.getString("conversationId") ?: ""
            val threadContext = LocalContext.current
            val threadDeps = remember(threadContext) {
                val api = ApiClient()
                val session = SessionManager(api, SharedPrefsTokenStore(threadContext))
                session to ConversationsApi(api, session)
            }
            val scope = rememberCoroutineScope()

            // The row carries both the label and the state, and it is fetched rather
            // than passed through the route: someone can leave while this screen is
            // open, and a state baked into a URL would outlive the conversation it
            // describes. Null until it arrives, which renders as UNKNOWN — no composer,
            // which is the right way to be wrong while loading.
            var item by remember { mutableStateOf<ConversationItem?>(null) }
            var nextN by remember { mutableStateOf(1L) }
            var messages by remember { mutableStateOf(emptyList<ChatMessage>()) }
            var draft by remember { mutableStateOf("") }

            LaunchedEffect(conversationId) {
                when (val loaded = threadDeps.second.list()) {
                    is ApiResult.Ok -> {
                        val row = loaded.value.firstOrNull { it.id == conversationId }
                        item = row?.let {
                            ConversationListMapper.toItem(
                                it, threadDeps.first.serverUserId, LocalDate.now(),
                            )
                        }
                        // The server's own counter, so the first send is sent_n + 1
                        // rather than a guess that earns OUT_OF_ORDER.
                        nextN = (row?.mySentN ?: 0L) + 1
                    }

                    is ApiResult.Err -> Unit
                }
            }

            // One send path, used by both the composer and a retry tap, so the two
            // cannot drift. The bubble is drawn undelivered FIRST and corrected by the
            // verdict: drawing it as sent and downgrading later would show a delivered
            // message that never arrived.
            // Takes a mediaId as well as words, because POST /messages has carried one
            // since 007 and a photo on this path needs no new transport — only a
            // picker, which is the rest of task 41. Null for an ordinary message.
            val sendText: (Long, String, String?) -> Unit = { n, body, mediaId ->
                scope.launch {
                    when (val sent = threadDeps.second.send(conversationId, n, body, mediaId)) {
                        is ApiResult.Ok -> {
                            val outcome = ThreadRules.afterSend(sent.value.verdict)
                            messages = messages.map { existing ->
                                if (existing.id == n) {
                                    existing.copy(
                                        delivered = outcome.delivered,
                                        refusedReason = outcome.refusedReason,
                                    )
                                } else {
                                    existing
                                }
                            }
                            // Reseed from the server rather than incrementing blindly.
                            // SendOutcome.serverSentN exists precisely so an
                            // out_of_order does not wedge the thread.
                            nextN = if (outcome.delivered) n + 1 else sent.value.serverSentN + 1
                        }

                        // The transport failed. The bubble is already undelivered with
                        // no reason, which is what renders "Not sent - tap and try
                        // again", so there is nothing to change.
                        is ApiResult.Err -> Unit
                    }
                }
            }

            ThreadScreen(
                peerLabel = item?.peerLabel ?: ThreadCopy.UNNAMED,
                state = item?.state ?: ConversationListRules.State.UNKNOWN,
                messages = messages,
                draft = draft,
                onDraftChange = { draft = it },
                onSend = {
                    val body = draft.trim()
                    if (body.isNotEmpty()) {
                        val n = nextN
                        messages = messages + ChatMessage(
                            id = n,
                            text = body,
                            fromMe = true,
                            atMillis = System.currentTimeMillis(),
                            delivered = false,
                        )
                        draft = ""
                        sendText(n, body, null)
                    }
                },
                onRetry = { message ->
                    // A retry re-sends the same words under the CURRENT counter, not the
                    // one that failed: the thread may have moved on while it sat there.
                    val n = nextN
                    messages = messages.map {
                        if (it.id == message.id) {
                            it.copy(id = n, delivered = false, refusedReason = null)
                        } else {
                            it
                        }
                    }
                    // Carries the mediaId through, so retrying a photo re-sends the
                    // photo rather than silently degrading it to its caption.
                    sendText(n, message.text, message.mediaId)
                },
                onBack = { navController.popBackStack() },
            )
        }

        // ============================================
        // SETTINGS
        // ============================================

        composable(Screen.Settings.route) {
            if (BuildConfig.REDESIGN_UI) {
                RedesignTheme {
                    RedesignSettings(
                        preferencesManager = preferencesManager,
                        onBack = { navController.popBackStack() },
                        onBoundaries = { navController.navigate(Screen.Boundaries.route) },
                        onBlockedUsers = { navController.navigate(Screen.BlockedUsers.route) },
                        onSubscription = { navController.navigate(Screen.Subscription.route) },
                    )
                }
                return@composable
            }
            // Built here rather than injected: this codebase has no DI container, and
            // PlusPaymentViewModel.kt:133-136 and CallManager.kt:302 construct the same
            // pair the same way at their point of use.
            val settingsContext = LocalContext.current
            val usersApi = remember(settingsContext) {
                val api = ApiClient()
                UsersApi(api, SessionManager(api, SharedPrefsTokenStore(settingsContext)))
            }
            SettingsScreen(
                preferencesManager = preferencesManager,
                onBack = { navController.popBackStack() },
                onNavigateToBoundaries = {
                    navController.navigate(Screen.Boundaries.route)
                },
                onNavigateToBlockedUsers = {
                    navController.navigate(Screen.BlockedUsers.route)
                },
                onNavigateToSubscription = {
                    navController.navigate(Screen.Subscription.route)
                },
                // Until this line existed, Delete Account could not reach the server at
                // all: ApiClient had get and post only, so the step reported itself
                // retryably failed and AccountWipe correctly stopped before destroying
                // anything local. The default in SettingsScreen is still that refusal,
                // so a caller that forgets to pass this fails closed rather than
                // silently wiping the device and leaving the row.
                deleteServerAccount = { usersApi.deleteAccountStep() }
            )
        }

        composable(Screen.BlockedUsers.route) {
            if (BuildConfig.REDESIGN_UI) {
                RedesignTheme {
                    RedesignBlockedPeople(
                        preferencesManager = preferencesManager,
                        onBack = { navController.popBackStack() },
                    )
                }
                return@composable
            }
            BlockedUsersScreen(
                preferencesManager = preferencesManager,
                onBack = { navController.popBackStack() }
            )
        }

        composable(Screen.Subscription.route) {
            if (BuildConfig.REDESIGN_UI) {
                RedesignTheme {
                    // RedesignPlus owns its own PlusPaymentViewModel: paying takes
                    // over the whole screen there, so the state belongs to it.
                    RedesignPlus(
                        preferencesManager = preferencesManager,
                        onBack = { navController.popBackStack() },
                    )
                }
                return@composable
            }

            // The original screen has no room for a payment flow, so the same
            // ViewModel drives a dialog over the top of it. Scoped to this nav entry,
            // so it survives rotation but not leaving the screen.
            val paymentViewModel: PlusPaymentViewModel = viewModel(
                factory = PlusPaymentViewModel.factory(LocalContext.current),
            )
            val payment by paymentViewModel.state.collectAsState()
            var chosenPlan by remember { mutableStateOf(SubscriptionPlan.MONTHLY) }

            SubscriptionScreen(
                preferencesManager = preferencesManager,
                onBack = { navController.popBackStack() },
                onSubscribe = { plan ->
                    chosenPlan = plan
                    paymentViewModel.begin()
                }
            )
            PaymentDialog(
                state = payment,
                onPay = { number -> paymentViewModel.pay(chosenPlan, number) },
                onDismiss = { paymentViewModel.cancel() },
            )
        }

        // ============================================
        // HELP
        // ============================================

        composable(Screen.Help.route) {
            if (BuildConfig.REDESIGN_UI) {
                RedesignTheme { RedesignHelp(onBack = { navController.popBackStack() }) }
                return@composable
            }
            HelpResourcesScreen(
                onBack = { navController.popBackStack() }
            )
        }
    }
}

