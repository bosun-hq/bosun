import React from "react";
import { changedSettings, changeNote, changeSummary, formatClock, SETTING_NAMES, settingText, type ChangedSetting, type ModelCatalog, type NoticeItem, type ThreadSettings } from "@bosun/client-core";
import { CALM, ChangeArrow, ChangeDivider } from "./ChangeDivider.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";

const LEVELS = ["low", "medium", "high", "xhigh", "max"];
/** How high the wave goes for a level. Nothing is known about one that nobody picked. */
const waveOf = (effort: string | null | undefined) => {
  const at = LEVELS.indexOf(effort ?? "");
  return at < 0 ? CALM : 1 + at;
};

/** What changed between two messages: another runtime, or other settings of the same one. */
export function ThreadChangeRow({ item, catalogs = [] }: { item: NoticeItem; catalogs?: readonly ModelCatalog[] }) {
  const change = item.change!;
  const { from, to } = change;
  const time = formatClock(item.ts);
  const valueText = (setting: ChangedSetting, value: ThreadSettings) => {
    const models = catalogs.filter(catalog => change.kind !== "runtime" || catalog.runtime === to.runtime).flatMap(catalog => catalog.models);
    return (setting === "model" && models.find(entry => entry.id === value.model)?.name) || settingText(setting, value);
  };
  const summary = `${changeSummary(change, valueText)}，${time}`;
  if (change.kind === "runtime") {
    const target = [to.model ? valueText("model", to) : "", to.effort ? `强度${valueText("effort", to)}` : ""].filter(Boolean).join(" ");
    return (
      <ChangeDivider testId={`change:runtime:${item.id}`} summary={summary} after={waveOf(to.effort)} before={waveOf(from.effort)}
        note={[target, changeNote(change), time].filter(Boolean).join(" · ")}>
        <span className="change-divider__part">
          <span className="change-divider__old"><RuntimeLogo runtime={from.runtime!} size={16} />{from.runtime}</span>
          <ChangeArrow />
          <b><RuntimeLogo runtime={to.runtime!} size={16} />{to.runtime}</b>
        </span>
      </ChangeDivider>
    );
  }
  const settings = changedSettings(change);
  const effort = settings.includes("effort");
  return (
    <ChangeDivider testId={`change:settings:${item.id}`} summary={summary} before={effort ? waveOf(from.effort) : CALM} after={effort ? waveOf(to.effort) : CALM}
      note={`${changeNote(change)} · ${time}`}>
      {settings.map(setting => (
        <span key={setting} className="change-divider__part">
          {setting !== "model" && <span>{SETTING_NAMES[setting]}</span>}
          <span className="change-divider__old">{valueText(setting, from)}</span>
          <ChangeArrow />
          <b>{valueText(setting, to)}</b>
        </span>
      ))}
    </ChangeDivider>
  );
}
