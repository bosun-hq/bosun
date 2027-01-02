import en from "./en.json";
import zh from "./zh.json";

export const dataTableTranslations = { en, zh } as const;

export type DataTableLocale = keyof typeof dataTableTranslations;
