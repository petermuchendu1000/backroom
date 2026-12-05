package com.ongero.app.ui.screens.sharer

import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.Chat
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import com.ongero.app.data.network.CallMode
import com.ongero.app.ui.theme.OngeroTheme

/**
 * How the sharer wants to talk: out loud, or by typing.
 *
 * The copy names the situations rather than the feature, because someone standing on
 * a bus does not think "I would like text mode" — they think "I can't say this out
 * loud here". The evidence that this is worth offering at all is that anonymity and
 * text ease disclosure and reach people voice lines miss; the evidence does not say
 * text is better, so voice stays the default and this is a choice, not a nudge.
 */
enum class CallStyle(
    val mode: CallMode,
    val title: String,
    val description: String,
    val icon: ImageVector,
) {
    SPEAKING(
        mode = CallMode.VOICE,
        title = "Talking",
        description = "Speak out loud. Your voice is changed before it is sent.",
        icon = Icons.Outlined.Mic,
    ),
    TYPING(
        mode = CallMode.TEXT,
        title = "Typing — Quiet Mode",
        description = "Type back and forth instead. Nothing is spoken, " +
            "nothing is heard, and your microphone is never opened.",
        icon = Icons.AutoMirrored.Outlined.Chat,
    ),
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SelectModeScreen(
    onBackClick: () -> Unit = {},
    onContinue: (CallStyle) -> Unit = {},
) {
    var selected by remember { mutableStateOf(CallStyle.SPEAKING) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background),
    ) {
        TopAppBar(
            title = {
                Text(
                    text = "Start a Call",
                    style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold),
                )
            },
            navigationIcon = {
                IconButton(onClick = onBackClick) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
                }
            },
        )

        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 24.dp),
        ) {
            Spacer(modifier = Modifier.height(8.dp))

            Text(
                text = "How would you like to talk?",
                style = MaterialTheme.typography.headlineSmall.copy(fontWeight = FontWeight.Bold),
                color = MaterialTheme.colorScheme.onBackground,
            )

            Spacer(modifier = Modifier.height(8.dp))

            Text(
                text = "If you are somewhere you can't speak, or the words won't come out loud, you can type instead.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )

            Spacer(modifier = Modifier.height(24.dp))

            CallStyle.entries.forEach { style ->
                StyleOption(
                    style = style,
                    isSelected = style == selected,
                    onClick = { selected = style },
                )
                Spacer(modifier = Modifier.height(12.dp))
            }

            // Anchors Continue to the bottom, where ReviewScreen and the rest of
            // this flow put it, rather than leaving it floating mid-screen.
            Spacer(modifier = Modifier.weight(1f))

            Button(
                onClick = { onContinue(selected) },
                modifier = Modifier.fillMaxWidth().height(56.dp),
                shape = RoundedCornerShape(16.dp),
            ) {
                Text("Continue", style = MaterialTheme.typography.titleMedium)
            }

            Spacer(modifier = Modifier.height(32.dp))
        }
    }
}

@Composable
private fun StyleOption(
    style: CallStyle,
    isSelected: Boolean,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(16.dp))
            .border(
                width = if (isSelected) 2.dp else 1.dp,
                color = if (isSelected) MaterialTheme.colorScheme.primary
                else MaterialTheme.colorScheme.outlineVariant,
                shape = RoundedCornerShape(16.dp),
            )
            // On the Row, so the whole card is one target rather than a small radio
            // button someone has to aim at.
            .clickable(onClick = onClick)
            .padding(16.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Icon(
            imageVector = style.icon,
            contentDescription = null,
            modifier = Modifier.size(26.dp),
            tint = if (isSelected) MaterialTheme.colorScheme.primary
            else MaterialTheme.colorScheme.onSurfaceVariant,
        )

        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = style.title,
                style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.onBackground,
            )
            Text(
                text = style.description,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        RadioButton(selected = isSelected, onClick = onClick)
    }
}

@Preview(showBackground = true)
@Composable
fun SelectModeScreenPreview() {
    OngeroTheme { SelectModeScreen() }
}
