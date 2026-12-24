import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/client";
import { emailOTPClient } from "better-auth/client/plugins";

const auth = createAuthClient({ plugins: [emailOTPClient(), passkeyClient()] });
const status = document.querySelector("[role=status]");
const email = document.querySelector<HTMLInputElement>("#email");
const code = document.querySelector<HTMLInputElement>("#code");
const destination = document.getElementById("machine-sign-in") ? "/admin/machine-sign-in" : "/admin";
const home = () => { location.href = destination; };

function action(id: string, run: () => Promise<void>) {
  document.getElementById(id)?.addEventListener("click", (event) => {
    const button = event.currentTarget as HTMLButtonElement;
    button.disabled = true;
    if (status) status.textContent = "";
    void run().catch(() => { if (status) status.textContent = "The request failed. Please try again."; })
      .finally(() => { button.disabled = false; });
  });
}

action("send-code", async () => {
  if (!email?.reportValidity()) return;
  const result = await auth.emailOtp.sendVerificationOtp({ email: email.value, type: "sign-in" });
  if (result.error) throw result.error;
  if (status) status.textContent = "Enter the code sent to your email.";
  code?.focus();
});
action("submit-code", async () => {
  if (!email?.reportValidity() || !code?.reportValidity()) return;
  const result = await auth.signIn.emailOtp({ email: email.value, otp: code.value });
  if (result.error) throw result.error;
  home();
});
action("github", async () => {
  const result = await auth.signIn.social({ provider: "github", callbackURL: destination });
  if (result.error) throw result.error;
});
action("passkey-sign-in", async () => {
  const result = await auth.signIn.passkey();
  if (result.error) throw result.error;
  home();
});
action("passkey-add", async () => {
  const result = await auth.passkey.addPasskey();
  if (result?.error) throw result.error;
  if (status) status.textContent = "Passkey added.";
});
action("sign-out", async () => {
  const result = await auth.signOut();
  if (result.error) throw result.error;
  location.href = "/admin/sign-in";
});
