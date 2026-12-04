import { mountClient } from "../ClientApp";

// Exercise the shared entry without contacting an account service.
mountClient("invalid endpoint", undefined, true);
