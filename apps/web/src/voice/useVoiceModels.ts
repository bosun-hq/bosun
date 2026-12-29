import { useCallback, useEffect, useState } from "react";
import { desktopHost } from "./desktopHost.ts";
import type { VoiceLanguage } from "./engine.ts";
import { openModelStore, removeModel, SPEECH } from "./models.ts";
import { releaseRecognizer } from "./recognizer.ts";

/** Which languages' models this device keeps. Undefined until that is known. */
export function useVoiceModels(): { kept: ReadonlySet<VoiceLanguage> | undefined; remove: (language: VoiceLanguage) => Promise<void> } {
  const [kept, setKept] = useState<ReadonlySet<VoiceLanguage>>();
  const look = useCallback(async () => {
    const files = await openModelStore(desktopHost()).list();
    setKept(new Set((["zh", "en"] as const).filter(language => files.includes(SPEECH[language].sha256))));
  }, []);
  useEffect(() => void look().catch(() => {}), [look]);
  return {
    kept,
    remove: async language => {
      releaseRecognizer();
      await removeModel(openModelStore(desktopHost()), language).finally(look);
    },
  };
}
