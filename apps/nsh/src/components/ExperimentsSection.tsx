import { Text, View } from "nsh";
import { t } from "../i18n";
import { EXPERIMENT_IDS, EXPERIMENTS } from "../lib/experiment-list";
import { experimentOn, setExperiment } from "../store/experiments";
import { SettingsGroup, SettingsRow } from "../ui/primitives";
import { ToggleSwitch } from "../ui/settings-parts";

export function ExperimentsSection() {
  return (
    <View testID="experiments-section" class="gap-3">
      <Text class="px-3.5 text-[13px] text-muted-foreground">{t("experiments.note")}</Text>
      <SettingsGroup>
        <Each of={EXPERIMENT_IDS} key={(id) => id}>
          {(id) => (
            <SettingsRow label={t(EXPERIMENTS[id()].title)} description={t(EXPERIMENTS[id()].detail)}>
              <ToggleSwitch
                testID={`experiment-${id()}`}
                accessibilityLabel={t(EXPERIMENTS[id()].title)}
                checked={experimentOn(id())}
                onChange={(on) => setExperiment(id(), on)}
              />
            </SettingsRow>
          )}
        </Each>
      </SettingsGroup>
    </View>
  );
}
