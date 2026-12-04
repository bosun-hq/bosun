import { Text, View } from "nsh";

/** The line under the right panel's tabs (Desktop-Split): `来自 <parent> › machine · path · model`. */
export function SplitBreadcrumb(props: { parent?: string | undefined; detail: string }) {
  return (
    <View testID="split-breadcrumb" class="min-h-8 flex-row items-center gap-1.5 border-b border-hairline px-3">
      <If when={props.parent}>
        {(parent) => (
          <>
            <Text class="shrink-0 text-xs text-description">来自</Text>
            <Text class="min-w-0 max-w-[40%] shrink truncate text-xs font-medium text-title">{parent()}</Text>
            <Text class="shrink-0 text-xs text-helper">›</Text>
          </>
        )}
      </If>
      <Text class="min-w-0 flex-1 truncate text-xs text-description">{props.detail}</Text>
    </View>
  );
}
