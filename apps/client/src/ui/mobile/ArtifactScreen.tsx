// iPhone pushed screen for viewing one internal E2E encrypted Artifact (`MobileRoute { kind: "artifact" }`).
import { View } from "nsh";
import type { ThreadId } from "../../data/types";
import { ArtifactPanel } from "../ArtifactPanel";
import type { MobileEnv } from "./env";
import { NavHeader } from "./kit";

export function ArtifactScreen(props: { env: MobileEnv; thread: ThreadId; artifactId: string }) {
  const { store, nav } = props.env;
  const title = () => store.artifact(props.artifactId)?.title ?? "产物";

  return (
    <View testID="artifact-screen" class="min-h-0 flex-1 bg-background" style={{ paddingBottom: props.env.bottomInset() }}>
      <NavHeader title={title()} onBack={nav.pop} />
      <ArtifactPanel
        store={store}
        threadId={props.thread}
        artifactId={props.artifactId}
        mobile
        onClose={nav.pop}
      />
    </View>
  );
}
