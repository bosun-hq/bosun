import { Image, token, View } from "nsh";
import { Icon, type IconName } from "../kit";
import bell from "./assets/bell.svg";
import chat from "./assets/chat.svg";
import chevrons from "./assets/chevrons.svg";
import contrast from "./assets/contrast.svg";
import info from "./assets/info.svg";
import phone from "./assets/phone.svg";
import privacy from "./assets/privacy.svg";
import runtimes from "./assets/runtimes.svg";
import server from "./assets/server.svg";
import user from "./assets/user.svg";

// Glyphs of the Settings-Sidebar board that the shared kit does not have.
const icons = { bell, chat, chevrons, contrast, info, phone, privacy, runtimes, server, user };
export type SettingsIconName = IconName | keyof typeof icons;
/** `color` follows the row text on the sidebar (the board draws every glyph with currentColor). */
export function SettingsIcon(props: { name: SettingsIconName; size?: number; color?: string }) {
  const size = props.size ?? 16;
  return <If when={props.name in icons} else={<View class="shrink-0"><Icon name={props.name as IconName} size={size} color={props.color} /></View>}>
    <Image src={icons[props.name as keyof typeof icons]} style={{ width: size, height: size, flexShrink: 0, tintColor: props.color ?? token("description") }} />
  </If>;
}
