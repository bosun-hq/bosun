// Headless: `nsh test NewThreadFirstRun.test.tsx`. Two machines, so the palette has a machine filter;
// alt+p lets only the first machine's inventory arrive.
import { mount } from "nsh";
import { FirstRun, healthyMachine } from "./firstRun";
import type { Machine } from "../src/data/types";

const dock: Machine = { ...healthyMachine, id: "dock", name: "Dock", inventorySeq: 1, runtimes: null };

mount(() => <FirstRun machines={[healthyMachine, dock]} />);
