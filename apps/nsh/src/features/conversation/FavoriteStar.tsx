import { Button } from "nsh/base";
import { t } from "../../i18n";
import { isFavoriteModel } from "../../lib/model-settings";
import { bootstrapData, toggleFavoriteModelResult } from "../../store/app-store";
import { useFallibleAction } from "../../ui/fallible-action";
import { Icon } from "../../ui/icons";
import { NativeTooltip } from "../../ui/native-tooltip";
import { FILL } from "../../ui/surface-tokens";

export function FavoriteStar(props: {
  testID: string;
  model: { provider: string; modelId: string; label: string };
  alwaysVisible?: boolean;
  onToggle?: () => void;
  onError?: (message: string | null) => void;
}) {
  const action = useFallibleAction();
  const starred = () => isFavoriteModel(bootstrapData()?.topModels?.models, props.model.provider, props.model.modelId);

  const toggle = async () => {
    if (action.pending()) return;
    props.onToggle?.();
    props.onError?.(null);
    const ok = await action.run(
      () => toggleFavoriteModelResult(props.model.provider, props.model.modelId),
      { fallbackError: t("storeModels.favNotSaved") },
    );
    if (!ok) props.onError?.(action.error());
  };

  return (
    <NativeTooltip text={starred() ? t("favorite.remove") : t("favorite.add")}>
      <Button
        testID={props.testID}
        accessibilityLabel={starred() ? t("favorite.removeNamed", { name: props.model.label }) : t("favorite.addNamed", { name: props.model.label })}
        selected={starred()}
        disabled={action.pending()}
        onPress={() => void toggle()}
        class={`h-6 w-6 shrink-0 items-center justify-center rounded-[6px] ${FILL.idle} ${
          starred() || props.alwaysVisible ? "" : "opacity-0 group-hover:opacity-100"
        }`}
      >
        <Icon name={starred() ? "star-fill" : "star"} size={16} tone="muted" />
      </Button>
    </NativeTooltip>
  );
}
