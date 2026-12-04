// A control of the iPhone screens registers its frame under its test id, so a headless test can check the 44pt minimum.
import { measured } from "../measure";

/** `ref={touch(testID)}` on a view that takes a press: nothing happens in the app, tests read the frame (`testing/touch.ts`). */
export const touch = (testID?: string) => testID ? measured(`touch:${testID}`) : undefined;
