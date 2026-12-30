package com.slopus.happy.ui.settings

import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import com.slopus.happy.R
import com.slopus.happy.model.AgentType
import com.slopus.happy.model.Machine
import com.slopus.happy.model.MachineChoice
import com.slopus.happy.model.PiCatalog
import com.slopus.happy.model.settings.AgentDefaultField
import com.slopus.happy.model.settings.AgentDefaultOverrides
import com.slopus.happy.model.settings.AgentDefaults
import com.slopus.happy.model.settings.AgentKey
import com.slopus.happy.model.settings.ModeOption
import com.slopus.happy.model.settings.ModeOptions
import com.slopus.happy.ui.components.Icon
import com.slopus.happy.ui.components.Ionicon
import com.slopus.happy.ui.components.Item
import com.slopus.happy.ui.components.ItemGroup
import com.slopus.happy.ui.components.ItemList
import com.slopus.happy.ui.components.Prompt
import com.slopus.happy.ui.components.PromptModal
import com.slopus.happy.ui.components.Screen
import com.slopus.happy.ui.components.StackHeader
import com.slopus.happy.ui.theme.HappyTheme
import androidx.compose.ui.unit.dp

object AgentsTags {
    const val CHECK = "agents.check"
    const val PI_HINT = "agents.piHint"
}

/** settings/agents.tsx: field icons are #5856D6, Clear Overrides #FF9500, checkmarks 20. */
object AgentsSpec {
    val fieldIcon = Color(0xFF5856D6)
    val clearIcon = Color(0xFFFF9500)
    val check = 20.dp
}

/**
 * A retired harness keeps its stored defaults, but there is nothing to configure for it. Pi is its
 * own group, with a model and a thinking level from what it published, not from the code's lists.
 */
private val configurableAgents = AgentKey.entries.filter { it != AgentKey.Pi && AgentType.fromWire(it.wire)?.retired != true }

/**
 * Pi is listed where a computer reports it (`cliAvailability.pi`, as the harness picker offers it),
 * where a pi session has published a catalog, or where a default is already stored (so it can be
 * changed back). Everywhere else it would be a group for a harness the person doesn't have.
 */
fun showsPiDefaults(machines: List<MachineChoice>, overrides: AgentDefaultOverrides, catalog: PiCatalog?): Boolean =
    catalog != null ||
        overrides.agents.containsKey(AgentKey.Pi) ||
        machines.any { choice -> choice.happyMachine?.metadata?.cliAvailability?.pi == true }

/** What pi's two defaults offer: its published models and the thinking levels of the one chosen, plus a saved value that left the catalog. */
private fun piOptions(catalog: PiCatalog?, field: AgentDefaultField, model: String?, saved: String?, translate: (Int) -> String): List<ModeOption> {
    val published = when (field) {
        AgentDefaultField.ModelMode -> catalog?.models.orEmpty()
        else -> catalog?.thinkingLevels(model, translate).orEmpty()
    }
    return if (saved.isNullOrEmpty() || published.any { it.key == saved }) published else published + ModeOption(saved, optionLabel(field, saved, translate))
}

private fun optionLabel(field: AgentDefaultField, key: String, translate: (Int) -> String): String =
    if (field == AgentDefaultField.EffortLevel) ModeOptions.effortDisplayName(key, translate) else key

/** optionName: the option's name, the raw key when unlisted, "none" without one. */
private fun optionName(options: List<ModeOption>, key: String?): String =
    if (key.isNullOrEmpty()) "none" else options.find { it.key == key }?.name ?: key

/** The machines group's order: online first, then most recently active. */
fun sortAgentMachines(choices: List<MachineChoice>): List<MachineChoice> =
    choices.sortedWith(compareByDescending<MachineChoice> { it.online }.thenByDescending { it.activeAt })

/** The CLI version code defaults are described for: the first listed computer with Happy CLI. */
fun agentDefaultsCliVersion(sorted: List<MachineChoice>): String? =
    sorted.firstNotNullOfOrNull { it.happyMachine }?.metadata?.happyCliVersion

private data class FieldConfig(
    val field: AgentDefaultField,
    val title: String,
    val icon: Ionicon,
    val options: List<ModeOption>,
    val codeDefaultKey: String?,
)

/**
 * Settings > Agents (settings/agents.tsx).
 *
 * Machines: one row per computer ([machines], already sorted by
 * [sortAgentMachines]), a desktop icon in the connected or disconnected
 * colour, "platform • online" under the name, offline rows at 50%; tapping
 * opens the online daemon's machine, else the computer's own. With none, a
 * disabled "No connected machines" row. Defaults: Clear Overrides, disabled
 * while nothing is overridden. Then a group per configurable agent, titled
 * with its harness name: Permission, Model (when the agent has models) and
 * Effort (when the effective model has levels). A field's detail is the
 * override's name or "Default (code default)"; tapping expands it, one at a
 * time, into "Use code default" and every option, the chosen one with a 20
 * checkmark in the header tint. Codex models end with "Custom model…", which
 * asks for an exact model ID. Strings are happy-app's, untranslated.
 *
 * Pi (the fork's harness, [showsPiDefaults]) comes last with a Model and an
 * Effort, the thinking level: both from [piCatalog], the models and levels the
 * most recent pi session on any computer published (the levels are the chosen
 * model's, else every level any model takes). Before a pi session has run
 * there is a hint saying so. Unset is "Pi's own choice": nothing is sent.
 */
@Composable
fun AgentsScreen(
    machines: List<MachineChoice>,
    overrides: AgentDefaultOverrides,
    onOverridesChange: (AgentDefaultOverrides) -> Unit,
    onMachine: (Machine) -> Unit,
    onBack: () -> Unit,
    piCatalog: PiCatalog? = null,
) {
    val colors = HappyTheme.colors
    val resources = LocalResources.current
    var expanded by remember { mutableStateOf<Pair<AgentKey, AgentDefaultField>?>(null) }
    var customModel by remember { mutableStateOf<String?>(null) }
    val cliVersion = agentDefaultsCliVersion(machines)
    val online = stringResource(R.string.status_online)
    val offline = stringResource(R.string.status_offline)

    fun update(agent: AgentKey, field: AgentDefaultField, value: String?) =
        onOverridesChange(AgentDefaults.set(overrides, agent.wire, field, value))

    val check: @Composable () -> Unit = { Icon(Ionicon.Checkmark, AgentsSpec.check, colors.header.tint, Modifier.testTag(AgentsTags.CHECK)) }

    @Composable
    fun Option(title: String, subtitle: String?, selected: Boolean, onClick: () -> Unit) {
        Item(
            title = title,
            subtitle = subtitle,
            onClick = onClick,
            showChevron = false,
            rightElement = if (selected) check else null,
        )
    }

    @Composable
    fun Field(agent: AgentKey, config: FieldConfig) {
        val effective = AgentDefaults.resolve(overrides, agent.wire, cliVersion)
        val effectiveValue = when (config.field) {
            AgentDefaultField.PermissionMode -> effective.permissionMode
            AgentDefaultField.ModelMode -> effective.modelMode
            AgentDefaultField.EffortLevel -> effective.effortLevel
        }
        val overrideValue = AgentDefaults.overrideValue(overrides, agent.wire, config.field)
        val hasOverride = AgentDefaults.hasOverride(overrides, agent.wire, config.field)
        val isExpanded = expanded == agent to config.field
        val pi = agent == AgentKey.Pi
        val piUnset = stringResource(R.string.settings_agents_pi_unset)
        val detail = when {
            hasOverride -> optionName(config.options, overrideValue)
            pi -> piUnset
            else -> stringResource(R.string.settings_agents_default, optionName(config.options, effectiveValue))
        }
        val isCustomCodexModel = agent == AgentKey.Codex && config.field == AgentDefaultField.ModelMode &&
            !overrideValue.isNullOrEmpty() && config.options.none { it.key == overrideValue }

        Item(
            title = config.title,
            detail = detail,
            icon = { ItemIcon(config.icon, AgentsSpec.fieldIcon) },
            onClick = { expanded = if (isExpanded) null else agent to config.field },
        )
        if (isExpanded) {
            if (pi) {
                Option(piUnset, null, !hasOverride) { update(agent, config.field, null) }
            } else {
                Option(stringResource(R.string.settings_agents_use_code_default), optionName(config.options, config.codeDefaultKey), !hasOverride) { update(agent, config.field, null) }
            }
            for (option in config.options) {
                Option(option.name, option.description, hasOverride && overrideValue == option.key) { update(agent, config.field, option.key) }
            }
            if (agent == AgentKey.Codex && config.field == AgentDefaultField.ModelMode) {
                Option(stringResource(R.string.settings_agents_custom_model), if (isCustomCodexModel) overrideValue else stringResource(R.string.settings_agents_enter_model_id), isCustomCodexModel) {
                    customModel = if (isCustomCodexModel) overrideValue else ""
                }
            }
        }
    }

    Screen(header = { StackHeader(stringResource(R.string.settings_agents_title), onBack) }) {
        ItemList {
            ItemGroup(title = stringResource(R.string.settings_machines)) {
                if (machines.isEmpty()) {
                    Item(
                        title = stringResource(R.string.settings_agents_no_machines),
                        subtitle = stringResource(R.string.settings_agents_no_machines_subtitle),
                        icon = { ItemIcon(Ionicon.DesktopOutline, colors.textSecondary) },
                        enabled = false,
                        showChevron = false,
                    )
                }
                for (choice in machines) {
                    val machine = choice.happyMachine ?: choice.rigMachine
                    val platform = machine?.metadata?.platform?.trim()
                    val subtitle = listOfNotNull(platform?.takeIf { it.isNotEmpty() }, if (choice.online) online else offline).joinToString(" • ")
                    val target = listOfNotNull(choice.happyMachine, choice.rigMachine).find { it.isOnline } ?: machine
                    Item(
                        title = choice.name,
                        subtitle = subtitle,
                        icon = { ItemIcon(Ionicon.DesktopOutline, if (choice.online) colors.status.connected else colors.status.disconnected) },
                        onClick = target?.let { { onMachine(it) } },
                        modifier = Modifier.alpha(if (choice.online) 1f else 0.5f),
                    )
                }
            }

            ItemGroup(title = stringResource(R.string.settings_agents_defaults)) {
                Item(
                    title = stringResource(R.string.settings_agents_clear_overrides),
                    subtitle = stringResource(R.string.settings_agents_clear_overrides_subtitle),
                    icon = { ItemIcon(Ionicon.RefreshOutline, AgentsSpec.clearIcon) },
                    onClick = { onOverridesChange(AgentDefaultOverrides()) },
                    enabled = overrides.agents.isNotEmpty() || overrides.unknown.isNotEmpty(),
                    showChevron = false,
                )
            }

            for (agent in configurableAgents) {
                val code = AgentDefaults.codeDefaults(agent.wire, cliVersion)
                val effective = AgentDefaults.resolve(overrides, agent.wire, cliVersion)
                val models = ModeOptions.includeConfiguredModel(agent.wire, ModeOptions.modelModes(agent.wire, resources::getString), effective.modelMode, resources::getString)
                    .filter { it.key != "default" }
                val efforts = ModeOptions.effortLevelsForModel(agent.wire, effective.modelMode, resources::getString)
                val fields = buildList {
                    add(FieldConfig(AgentDefaultField.PermissionMode, stringResource(R.string.settings_agents_permission), Ionicon.ShieldCheckmarkOutline, ModeOptions.permissionModes(agent.wire, resources::getString), code.permissionMode))
                    if (models.isNotEmpty()) add(FieldConfig(AgentDefaultField.ModelMode, stringResource(R.string.settings_agents_model), Ionicon.HardwareChipOutline, models, code.modelMode))
                    if (efforts.isNotEmpty()) add(FieldConfig(AgentDefaultField.EffortLevel, stringResource(R.string.settings_agents_effort), Ionicon.SpeedometerOutline, efforts, code.effortLevel))
                }
                ItemGroup(title = AgentType.harnessName(agent.wire)) {
                    Column {
                        for (field in fields) Field(agent, field)
                    }
                }
            }

            if (showsPiDefaults(machines, overrides, piCatalog)) {
                val saved = AgentDefaults.override(overrides, AgentKey.Pi.wire)
                val models = piOptions(piCatalog, AgentDefaultField.ModelMode, null, saved.modelMode, resources::getString)
                val efforts = piOptions(piCatalog, AgentDefaultField.EffortLevel, saved.modelMode, saved.effortLevel, resources::getString)
                ItemGroup(title = AgentType.harnessName(AgentKey.Pi.wire)) {
                    Column {
                        if (piCatalog == null) {
                            Item(
                                title = stringResource(R.string.settings_agents_pi_hint),
                                icon = { ItemIcon(Ionicon.InformationCircleOutline, colors.textSecondary) },
                                enabled = false,
                                showChevron = false,
                                modifier = Modifier.testTag(AgentsTags.PI_HINT),
                            )
                        }
                        if (models.isNotEmpty()) Field(AgentKey.Pi, FieldConfig(AgentDefaultField.ModelMode, stringResource(R.string.settings_agents_model), Ionicon.HardwareChipOutline, models, null))
                        if (efforts.isNotEmpty()) Field(AgentKey.Pi, FieldConfig(AgentDefaultField.EffortLevel, stringResource(R.string.settings_agents_effort), Ionicon.SpeedometerOutline, efforts, null))
                    }
                }
            }
        }
    }

    customModel?.let { current ->
        PromptModal(
            prompt = Prompt(
                title = stringResource(R.string.settings_agents_custom_codex_title),
                message = stringResource(R.string.settings_agents_custom_codex_message),
                placeholder = "model-id",
                defaultValue = current,
                confirmText = stringResource(R.string.common_save),
                onResult = { value ->
                    val model = value?.trim()
                    if (!model.isNullOrEmpty()) update(AgentKey.Codex, AgentDefaultField.ModelMode, model)
                },
            ),
            onDismiss = { customModel = null },
        )
    }
}
