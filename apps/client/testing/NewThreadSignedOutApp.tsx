// Headless: `nsh test NewThreadFirstRun.test.tsx`. One machine whose only runtime reports its CLI as signed out:
// the runtime is still offered (a login probe never hides one, #788); a real auth failure surfaces from the run.
import { mount } from "nsh";
import { FirstRun } from "./firstRun";
import type { Machine } from "../src/data/types";

const machines: Machine[] = [
  { id: "out", name: "Signed out", online: true, lastSeen: "", runtimes: [
    { id: "claude", version: "2.1.0", login: "logged_out", accountCount: 0, limits: [] },
  ] },
];

mount(() => <FirstRun machines={machines} />);
