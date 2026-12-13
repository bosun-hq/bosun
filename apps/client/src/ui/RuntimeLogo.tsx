import { Image, token } from "nsh";
import { runtimeByLabel, runtimeMark } from "../data/runtime-registry";
import { Icon } from "./kit";
import antigravityLogo from "../../assets/brand/runtimes/antigravity-color.svg";
import claudeLogo from "../../assets/brand/runtimes/claude-color.svg";
import codexLogo from "../../assets/brand/runtimes/codex-color.svg";
import cursorLogo from "../../assets/brand/runtimes/cursor.svg";
import openCodeLogo from "../../assets/brand/runtimes/opencode.svg";

const logos = {
  antigravityLogo: { src: antigravityLogo, mono: false },
  claudeLogo: { src: claudeLogo, mono: false },
  codexLogo: { src: codexLogo, mono: false },
  cursorLogo: { src: cursorLogo, mono: true },
  openCodeLogo: { src: openCodeLogo, mono: true },
};

/** Decorative mark beside a runtime name in the model picker and quota bar. */
export function RuntimeLogo(props: { runtime: string; size: number; testID?: string }) {
  const mark = () => runtimeMark(props.runtime);
  const logo = () => {
    const key = runtimeByLabel(props.runtime)?.statusLogo;
    return key && logos[key];
  };
  return <If when={logo()} else={<Icon decorative name={mark().icon} size={props.size} color={token(mark().color)} />}>
    {asset => <Image testID={props.testID} accessibilityElementsHidden importantForAccessibility="no"
      src={asset().src} style={{ width: props.size, height: props.size, tintColor: asset().mono ? token("body") : undefined }} />}
  </If>;
}
