import React from "react";
import { changedSettings, changeNote, changeSummary, formatClock, SETTING_NAMES, settingText, type ChangedSetting, type ModelCatalog, type NoticeItem, type ThreadSettings } from "@bosun/client-core";
import { Icon } from "./Icon.tsx";
import { RuntimeTile } from "./RuntimeLogo.tsx";

const ICONS: Readonly<Record<ChangedSetting, string>> = { model: "cpu", effort: "bulb", fast: "gauge", mode: "shield" };
const LEVELS = ["low", "medium", "high", "xhigh", "max"];

function Level({ id }: { id: string }) {
  const level = LEVELS.indexOf(id) + 1;
  if (!level) return null;
  return <span className="change-level" data-level={level} aria-hidden="true">{LEVELS.map((name, index) => <i key={name} data-on={index < level || undefined} />)}</span>;
}

/** An old or a new value. It is text, not a control. */
function Value({ setting, value, old, name }: { setting: ChangedSetting; value: ThreadSettings; old?: boolean; name: (model: string) => string }) {
  const text = setting === "model" && value.model ? name(value.model) : settingText(setting, value);
  return (
    <span className="change-value" data-old={old || undefined}>
      {setting === "effort" && value.effort && <Level id={value.effort} />}
      {old ? <s>{text}</s> : <span>{text}</span>}
    </span>
  );
}

/** What changed between two messages: a card for another runtime, and one line for other settings of the same one. */
export function ThreadChangeRow({ item, catalogs = [] }: { item: NoticeItem; catalogs?: readonly ModelCatalog[] }) {
  const change = item.change!;
  const time = formatClock(item.ts);
  const name = (model: string) => {
    const models = catalogs.filter(catalog => change.kind !== "runtime" || catalog.runtime === change.to.runtime).flatMap(catalog => catalog.models);
    return models.find(entry => entry.id === model)?.name ?? settingText("model", { model });
  };
  // The row reads as one sentence. What is drawn would be read as loose words.
  const words = <span className="sr-only">{`${changeSummary(change)}，${time}`}</span>;
  if (change.kind === "runtime") {
    const { from, to } = change;
    return (
      <div className="change-card" data-testid={`change:runtime:${item.id}`} data-delivered={change.delivered || undefined}>
        {words}
        <span className="change-card__marks" aria-hidden="true">
          <RuntimeTile runtime={from.runtime!} size={32} mark={18} />
          <Icon name="arrow-right" size={14} color="var(--helper)" />
          <RuntimeTile runtime={to.runtime!} size={32} mark={18} />
        </span>
        <div className="change-card__text" aria-hidden="true">
          <b>{item.title}</b>
          <p>{changeNote(change)}</p>
          {(to.model || to.effort) && (
            <p className="change-card__target">
              {to.model && <Value setting="model" value={to} name={name} />}
              {to.effort && <Value setting="effort" value={to} name={name} />}
            </p>
          )}
        </div>
        <time aria-hidden="true">{time}</time>
      </div>
    );
  }
  const settings = changedSettings(change);
  return (
    <div className="change-line" data-testid={`change:settings:${item.id}`}>
      {words}
      {settings.map(setting => (
        <span key={setting} className="change-line__part" aria-hidden="true">
          <span className="change-line__icon"><Icon name={ICONS[setting]} size={15} /></span>
          <b>{SETTING_NAMES[setting]}</b>
          <Value setting={setting} value={change.from} old name={name} />
          <Icon name="arrow-right" size={14} color="var(--helper)" />
          <Value setting={setting} value={change.to} name={name} />
        </span>
      ))}
      <span className="change-line__note" aria-hidden="true">{changeNote(change)}</span>
      <time aria-hidden="true">{time}</time>
    </div>
  );
}
