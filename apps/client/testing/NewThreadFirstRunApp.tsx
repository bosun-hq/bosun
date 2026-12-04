// Headless: `nsh test NewThreadFirstRun.test.tsx`. One healthy machine, nothing registered.
import { mount } from "nsh";
import { FirstRun, healthyMachine } from "./firstRun";

mount(() => <FirstRun machines={[healthyMachine]} />);
