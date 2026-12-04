// A theme colour of the chart (#674), without the fonts: the phone's usage page takes its colours from here too.
import { token } from "nsh";
import type { FishToken } from "./palette";
import { runtimeToken } from "./runtimes";

export const fishColor = (name: FishToken): string => token(name);

/** The identity colour of a runtime, as a value for `backgroundColor`. */
export const runtimeColor = (runtime: string): string => token(runtimeToken(runtime));
