import { mount, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { setLocale, t } from "../../src/i18n";
import { SignInForm } from "../../src/features/shell/SignInForm";
import { CairnMark } from "../../src/ui/icons";
import { TYPE } from "../../src/ui/typography-tokens";

setLocale("zh-CN");
mount(() => (
  <Window id="desktop-signin-fixture" open title="Cairn" defaultSize={{ width: 1100, height: 760 }}>
    <View testID="desktop-signin-fixture" class="flex-1 w-full items-center justify-center bg-background px-6 pb-12">
      <View class="w-full max-w-[340px]">
        <View class="items-center gap-3 pb-3">
          <CairnMark size={36} tone="fg" />
          <Text class={`${TYPE.pageTitle} text-foreground`}>{t("pairing.connectServer")}</Text>
        </View>
        <SignInForm
          label={t("pairing.connect")}
          buttonClass="h-[34px] rounded-[13px]"
          showRunTasksHere
          defaultRunTasksHere
          onSubmit={async () => false}
        />
      </View>
    </View>
  </Window>
));
