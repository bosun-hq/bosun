import { Image, token } from "nsh";
import { runtimeByLabel } from "../data/runtime-registry";
import prompt from "../../assets/icons/prompt.svg";
import antigravityLogo from "../../assets/brand/runtimes/antigravity-color.svg";
import claudeLogo from "../../assets/brand/runtimes/claude-color.svg";
import codexLogo from "../../assets/brand/runtimes/codex-color.svg";
import cursorLogo from "../../assets/brand/runtimes/cursor.svg";
import deepSeekLogo from "../../assets/brand/runtimes/deepseek-color.svg";
import grokLogo from "../../assets/brand/runtimes/grok.svg";
import kiroLogo from "../../assets/brand/runtimes/kiro-color.svg";
import museLogo from "../../assets/brand/runtimes/muse-color.svg";
import openCodeLogo from "../../assets/brand/runtimes/opencode.svg";
import piLogo from "../../assets/brand/runtimes/pi.svg";

const logos = {
  antigravityLogo: { src: antigravityLogo, mono: false },
  claudeLogo: { src: claudeLogo, mono: false },
  codexLogo: { src: codexLogo, mono: false },
  cursorLogo: { src: cursorLogo, mono: true },
  deepSeekLogo: { src: deepSeekLogo, mono: false },
  grokLogo: { src: grokLogo, mono: true },
  kiroLogo: { src: kiroLogo, mono: false },
  museLogo: { src: museLogo, mono: false },
  openCodeLogo: { src: openCodeLogo, mono: true },
  piLogo: { src: piLogo, mono: true },
};
const fallback = { src: prompt, mono: true };

/** Decorative beside a name. Pass a label when the image alone identifies a runtime. */
export function RuntimeLogo(props: { runtime: string; size: number; testID?: string; label?: string | undefined }) {
  const logo = () => {
    const key = runtimeByLabel(props.runtime)?.statusLogo;
    return key ? logos[key] : fallback;
  };
  return <Image testID={props.testID} accessibilityLabel={props.label}
    accessibilityElementsHidden={!props.label} importantForAccessibility={props.label ? undefined : "no"}
    src={logo().src} style={{ width: props.size, height: props.size, tintColor: logo().mono ? token("body") : undefined }} />;
}
