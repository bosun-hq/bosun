// Headless: `nsh test NewThreadFirstRun.test.tsx`. One healthy machine, nothing registered.
import { host, mount } from "nsh";
import { FirstRun, healthyMachine } from "./firstRun";

const localDevice = host.params.local ? `dev_${"a".repeat(26)}` : undefined;
mount(() => <FirstRun machines={host.params.local === "missing" ? [] : [healthyMachine]} localDevice={localDevice} />);
