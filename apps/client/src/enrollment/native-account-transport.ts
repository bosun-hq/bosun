import { accountHttp } from "bosun/native";
import { platform } from "nsh";
import { appleAccountFetch } from "./native-account-http";

export const nativeAccountFetch = platform.os === "macos" || platform.os === "ios"
  ? appleAccountFetch(accountHttp)
  : fetch;
